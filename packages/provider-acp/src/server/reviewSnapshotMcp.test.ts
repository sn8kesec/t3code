import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { startReviewSnapshotMcp } from "./reviewSnapshotMcp.ts";

const decodeCatalog = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  }),
);
const decodeToolResult = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    result: Schema.Struct({
      content: Schema.Array(Schema.Struct({ text: Schema.String })),
      isError: Schema.optional(Schema.Boolean),
    }),
  }),
);
const testLayer = Layer.merge(FetchHttpClient.layer, NodeServices.layer);
type Broker = Effect.Success<ReturnType<typeof startReviewSnapshotMcp>>;

const call = (broker: Broker, method: string, params: object = {}, authenticated = true) =>
  HttpClient.execute(
    HttpClientRequest.post(broker.url).pipe(
      HttpClientRequest.setHeaders(
        authenticated
          ? Object.fromEntries(broker.headers.map(({ name, value }) => [name, value]))
          : {},
      ),
      HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", id: 1, method, params }),
    ),
  );
const read = (broker: Broker, name: string, args: object) =>
  call(broker, "tools/call", { name, arguments: args }).pipe(
    Effect.flatMap(decodeToolResult),
    Effect.map(({ result }) => result),
  );

it.effect("exposes only authenticated read, list, and search within the snapshot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-tools-" });
    const snapshot = path.join(parent, "snapshot");
    const outside = path.join(parent, "outside.txt");
    yield* fs.makeDirectory(snapshot);
    yield* fs.writeFileString(path.join(snapshot, "inside.txt"), "one\nreview marker\n");
    yield* fs.writeFileString(outside, "outside marker\n");
    yield* fs.symlink(outside, path.join(snapshot, "link.txt"));
    const broker = yield* startReviewSnapshotMcp(yield* fs.realPath(snapshot));
    assert.equal((yield* call(broker, "tools/list", {}, false)).status, 401);
    const catalog = yield* call(broker, "tools/list").pipe(Effect.flatMap(decodeCatalog));
    assert.deepEqual(
      catalog.result.tools.map((tool) => tool.name),
      ["read_file", "list_files", "search_files"],
    );
    assert.include(
      (yield* read(broker, "read_file", { path: "inside.txt" })).content[0]?.text,
      "review marker",
    );
    assert.isTrue((yield* read(broker, "read_file", { path: outside })).isError);
    assert.isTrue((yield* read(broker, "read_file", { path: "link.txt" })).isError);
    assert.equal((yield* read(broker, "list_files", {})).content[0]?.text, "inside.txt");
    assert.equal(
      (yield* read(broker, "search_files", { query: "marker" })).content[0]?.text,
      "inside.txt:2: review marker",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("continues a large UTF-8 source file and searches beyond the first read page", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-large-" }),
    );
    const source = "large.ts";
    const lines = "export const value = 1;\n".repeat(2_700);
    const prefix = `${lines}/* `.padEnd(65_535, "x");
    const suffix = '🙂 */\nexport const marker = "after-first-page";\n';
    yield* fs.writeFileString(path.join(root, source), `${prefix}${suffix}`);
    const broker = yield* startReviewSnapshotMcp(root);

    const first = yield* read(broker, "read_file", { path: source });
    assert.equal(first.content[0]?.text, `${prefix}\n[Partial read. Continue with offset 65535.]`);
    const next = yield* read(broker, "read_file", { path: source, offset: 65_535 });
    assert.equal(next.content[0]?.text, suffix);
    assert.isTrue((yield* read(broker, "read_file", { path: source, offset: -1 })).isError);

    const search = yield* read(broker, "search_files", { path: source, query: "after-first-page" });
    assert.equal(
      search.content[0]?.text,
      'large.ts:2702: export const marker = "after-first-page";',
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("reports when search stops at a byte or match limit", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-search-" }),
    );
    yield* fs.writeFileString(path.join(root, "matches.ts"), "export const hit = 1;\n".repeat(101));
    const source = "export const padding = 1;\n".repeat(42_000);
    yield* fs.writeFileString(path.join(root, "large.ts"), `${source}\n// omitted-tail\n`);
    const manyFiles = path.join(root, "many-files");
    yield* fs.makeDirectory(manyFiles);
    yield* Effect.forEach(
      Array.from({ length: 9 }, (_, index) => index),
      (index) =>
        fs.writeFileString(path.join(manyFiles, `source-${index}.ts`), source.slice(0, 1_048_576)),
      { concurrency: 9, discard: true },
    );
    const broker = yield* startReviewSnapshotMcp(root);

    const matches = yield* read(broker, "search_files", { path: "matches.ts", query: "hit" });
    assert.include(matches.content[0]?.text, "[Stopped at 100 matching lines.");
    assert.notInclude(matches.content[0]?.text, "matches.ts:101:");
    const partial = yield* read(broker, "search_files", {
      path: "large.ts",
      query: "omitted-tail",
    });
    assert.include(partial.content[0]?.text, "[Reached the 1048576-byte per-file search limit.");
    const total = yield* read(broker, "search_files", { path: "many-files", query: "missing" });
    assert.include(total.content[0]?.text, "[Reached the 8388608-byte search limit.");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("reports an incomplete directory walk in both list and search", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-list-" }),
    );
    yield* Effect.forEach(
      Array.from({ length: 2_001 }, (_, index) => index),
      (index) => fs.writeFileString(path.join(root, `source-${index}.ts`), ""),
      { concurrency: 32, discard: true },
    );
    const broker = yield* startReviewSnapshotMcp(root);

    const list = yield* read(broker, "list_files", {});
    assert.equal(list.content[0]?.text.split("\n").length, 2_001);
    assert.include(list.content[0]?.text, "[Reached the 2000-entry limit");
    const search = yield* read(broker, "search_files", { query: "missing" });
    assert.include(search.content[0]?.text, "[Reached the 2000-entry limit");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
