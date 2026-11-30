// @effect-diagnostics nodeBuiltinImport:off -- The scoped loopback listener and bounded file reads use Node's server and file descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Acp from "effect-acp/compat";
import { resolveAcpReviewReadPath, unknownRecord } from "./clientPolicy.ts";

const maxBodyBytes = 32_768;
const maxReadBytes = 65_536;
const maxEntries = 2_000;
const maxMatches = 100;
const maxSearchFileBytes = 1_048_576;
const maxSearchBytes = 8_388_608;
const entryLimitNote = `[Reached the ${maxEntries}-entry limit before the directory walk finished. Use a narrower path.]`;

const pathProperty = { type: "string", description: "Path inside the review snapshot." };
const reviewTools = [
  {
    name: "read_file",
    description:
      "Read a page of a text file. Use the byte offset returned with a partial page to continue.",
    inputSchema: {
      type: "object",
      properties: {
        path: pathProperty,
        offset: {
          type: "integer",
          minimum: 0,
          description: "Byte offset to start reading from. Defaults to zero.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "list_files",
    description: "List files under a directory in the review snapshot.",
    inputSchema: { type: "object", properties: { path: pathProperty } },
  },
  {
    name: "search_files",
    description: "Find literal text in files under a path in the review snapshot.",
    inputSchema: {
      type: "object",
      properties: { path: pathProperty, query: { type: "string" } },
      required: ["query"],
    },
  },
];

class ReviewSnapshotMcpError extends Schema.TaggedError<ReviewSnapshotMcpError>()(
  "ReviewSnapshotMcpError",
  { cause: Schema.Defect() },
) {}

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

async function readText(path: string, offset: number, limit: number) {
  const file = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const stats = await file.stat();
    if (!stats.isFile()) throw new Error("Expected a regular file.");
    const buffer = Buffer.alloc(Math.min(limit + 1, Math.max(0, stats.size - offset)));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await file.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        offset + bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    const hasMore = bytesRead > limit;
    let end = Math.min(bytesRead, limit);
    if (hasMore) {
      // Keep a UTF-8 code point together across pages. Invalid UTF-8 keeps the regular byte limit.
      while (end > Math.max(0, limit - 3) && isUtf8Continuation(buffer[end])) end--;
      if (isUtf8Continuation(buffer[end])) end = limit;
    }
    return { text: buffer.toString("utf8", 0, end), bytesRead: end, hasMore };
  } finally {
    await file.close();
  }
}

async function snapshotFiles(root: string, start: string) {
  if ((await NodeFSP.stat(start)).isFile()) return { files: [start], reachedEntryLimit: false };
  const pending = [start];
  const files: string[] = [];
  let visited = 0;
  for (const dir of pending) {
    const entries = await NodeFSP.opendir(dir);
    for await (const entry of entries) {
      if (++visited > maxEntries) return { files: files.sort(), reachedEntryLimit: true };
      const path = resolveAcpReviewReadPath(root, NodePath.join(dir, entry.name));
      if (path === undefined) continue;
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  return { files: files.sort(), reachedEntryLimit: false };
}

async function searchSnapshot(root: string, path: string, query: string): Promise<string> {
  const { files, reachedEntryLimit } = await snapshotFiles(root, path);
  const matches: string[] = [];
  const notes = reachedEntryLimit ? [entryLimitNote] : [];
  let remaining = maxSearchBytes;
  let reachedByteLimit = false;
  let reachedFileLimit = false;
  for (const file of files) {
    if (remaining === 0) {
      reachedByteLimit = true;
      break;
    }
    const checked = resolveAcpReviewReadPath(root, file);
    if (checked === undefined) continue;
    const limit = Math.min(maxSearchFileBytes, remaining);
    const page = await readText(checked, 0, limit);
    remaining -= page.hasMore ? limit : page.bytesRead;
    if (page.hasMore) {
      if (limit === maxSearchFileBytes) reachedFileLimit = true;
      else reachedByteLimit = true;
    }
    const fileName = NodePath.relative(root, file);
    for (const [index, line] of page.text.split("\n").entries()) {
      const column = line.indexOf(query);
      if (column < 0) continue;
      const start = Math.max(0, column - 80);
      matches.push(
        `${fileName}:${index + 1}: ${start > 0 ? "…" : ""}${line.slice(start, start + 300)}`,
      );
      if (matches.length > maxMatches) break;
    }
    if (matches.length > maxMatches) {
      matches.pop();
      notes.push(`[Stopped at ${maxMatches} matching lines. Narrow the search for more results.]`);
      break;
    }
  }
  if (reachedFileLimit) {
    notes.push(
      `[Reached the ${maxSearchFileBytes}-byte per-file search limit. Use read_file with byte offsets to continue.]`,
    );
  }
  if (reachedByteLimit) {
    notes.push(`[Reached the ${maxSearchBytes}-byte search limit. Use a narrower path.]`);
  }
  return [...matches, ...notes].join("\n");
}

async function callReviewTool(root: string, params: Record<string, unknown>): Promise<string> {
  const args = unknownRecord(params.arguments) ?? {};
  const path = resolveAcpReviewReadPath(root, args.path ?? ".");
  if (path === undefined) throw new Error("The path must exist inside the review snapshot.");
  if (params.name === "read_file") {
    const offset = args.offset === undefined ? 0 : args.offset;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("Read offset must be a non-negative integer.");
    }
    const { text, bytesRead, hasMore } = await readText(path, offset, maxReadBytes);
    return hasMore ? `${text}\n[Partial read. Continue with offset ${offset + bytesRead}.]` : text;
  }
  if (params.name === "list_files") {
    const { files, reachedEntryLimit } = await snapshotFiles(root, path);
    const names = files.map((file) => NodePath.relative(root, file));
    if (reachedEntryLimit) names.push(entryLimitNote);
    return names.join("\n");
  }
  if (params.name !== "search_files") throw new Error("Unknown review tool.");
  if (typeof args.query !== "string" || args.query.length === 0) {
    throw new Error("Search requires a non-empty literal query.");
  }
  return searchSnapshot(root, path, args.query);
}

async function serveReviewRequest(
  root: string,
  authorization: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): Promise<void> {
  const provided = Buffer.from(request.headers.authorization ?? "");
  const expected = Buffer.from(authorization);
  if (provided.length !== expected.length || !NodeCrypto.timingSafeEqual(provided, expected)) {
    response.writeHead(401).end();
    return;
  }
  if (request.method !== "POST" || request.url !== "/mcp") {
    response.writeHead(405).end();
    return;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const part = Buffer.from(chunk);
    bytes += part.length;
    if (bytes > maxBodyBytes) {
      response.writeHead(413).end();
      return;
    }
    chunks.push(part);
  }
  const message = unknownRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (message === undefined || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    response.writeHead(400).end();
    return;
  }
  if (typeof message.id !== "string" && typeof message.id !== "number") {
    response.writeHead(202).end();
    return;
  }
  const params = unknownRecord(message.params) ?? {};
  let payload: Record<string, unknown>;
  switch (message.method) {
    case "initialize":
      payload = {
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "review-snapshot", version: "1.0.0" },
        },
      };
      break;
    case "ping":
      payload = { result: {} };
      break;
    case "tools/list":
      payload = { result: { tools: reviewTools } };
      break;
    case "tools/call": {
      const result = await callReviewTool(root, params).then(
        (text) => ({ content: [{ type: "text", text }] }),
        (cause: unknown) => ({
          isError: true,
          content: [
            { type: "text", text: cause instanceof Error ? cause.message : "Read failed." },
          ],
        }),
      );
      payload = { result };
      break;
    }
    default:
      payload = { error: { code: -32601, message: "Method not found." } };
  }
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload }));
}

export const startReviewSnapshotMcp = Effect.fn("startReviewSnapshotMcp")(function* (root: string) {
  const authorization = `Bearer ${NodeCrypto.randomBytes(32).toString("hex")}`;
  const server = NodeHttp.createServer((request, response) => {
    void serveReviewRequest(root, authorization, request, response).catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  const port = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<number>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address !== null && typeof address !== "string") resolve(address.port);
            else reject(new Error("Could not bind the review tool server."));
          });
        }),
      catch: (cause) => new ReviewSnapshotMcpError({ cause }),
    }),
    () =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
  return {
    type: "http",
    name: "review-snapshot",
    url: `http://127.0.0.1:${port}/mcp`,
    headers: [{ name: "Authorization", value: authorization }],
  } satisfies Acp.McpServer;
});
