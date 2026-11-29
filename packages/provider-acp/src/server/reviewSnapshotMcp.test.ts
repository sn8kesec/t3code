import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { startReviewSnapshotMcp } from "./reviewSnapshotMcp.ts";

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
    const call = (method: string, params: object = {}, authenticated = true) =>
      Effect.promise(() =>
        fetch(broker.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(authenticated
              ? Object.fromEntries(broker.headers.map(({ name, value }) => [name, value]))
              : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      );
    assert.equal((yield* call("tools/list", {}, false)).status, 401);
    const read = (name: string, args: object) =>
      call("tools/call", { name, arguments: args }).pipe(
        Effect.flatMap((response) => Effect.promise(() => response.json())),
      );
    const catalog = yield* call("tools/list").pipe(
      Effect.flatMap((response) => Effect.promise(() => response.json())),
    );
    assert.deepEqual(
      catalog.result.tools.map((tool: { name: string }) => tool.name),
      ["read_file", "list_files", "search_files"],
    );
    assert.include(
      (yield* read("read_file", { path: "inside.txt" })).result.content[0].text,
      "review marker",
    );
    assert.isTrue((yield* read("read_file", { path: outside })).result.isError);
    assert.isTrue((yield* read("read_file", { path: "link.txt" })).result.isError);
    assert.equal((yield* read("list_files", {})).result.content[0].text, "inside.txt");
    assert.equal(
      (yield* read("search_files", { query: "marker" })).result.content[0].text,
      "inside.txt:2: review marker",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
