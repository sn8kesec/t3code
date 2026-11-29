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
const maxFileBytes = 65_536;
const maxEntries = 2_000;
const maxMatches = 100;

const pathProperty = { type: "string", description: "Path inside the review snapshot." };
const reviewTools = [
  {
    name: "read_file",
    description: "Read a text file from the review snapshot.",
    inputSchema: { type: "object", properties: { path: pathProperty }, required: ["path"] },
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

async function readText(path: string): Promise<string> {
  const file = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular file.");
    const buffer = Buffer.alloc(maxFileBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, Math.min(bytesRead, maxFileBytes));
    return bytesRead > maxFileBytes ? `${text}\n[Truncated]` : text;
  } finally {
    await file.close();
  }
}

async function snapshotFiles(root: string, start: string): Promise<string[]> {
  if ((await NodeFSP.stat(start)).isFile()) return [start];
  const pending = [start];
  const files: string[] = [];
  let visited = 0;
  for (const dir of pending) {
    const entries = await NodeFSP.opendir(dir);
    for await (const entry of entries) {
      if (++visited > maxEntries) return files;
      const path = resolveAcpReviewReadPath(root, NodePath.join(dir, entry.name));
      if (path === undefined) continue;
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  return files.sort();
}

async function callReviewTool(root: string, params: Record<string, unknown>): Promise<string> {
  const args = unknownRecord(params.arguments) ?? {};
  const path = resolveAcpReviewReadPath(root, args.path ?? ".");
  if (path === undefined) throw new Error("The path must exist inside the review snapshot.");
  if (params.name === "read_file") return readText(path);
  if (params.name === "list_files") {
    return (await snapshotFiles(root, path))
      .map((file) => NodePath.relative(root, file))
      .join("\n");
  }
  if (params.name !== "search_files") throw new Error("Unknown review tool.");
  if (typeof args.query !== "string" || args.query.length === 0) {
    throw new Error("Search requires a non-empty literal query.");
  }
  const matches: string[] = [];
  for (const file of await snapshotFiles(root, path)) {
    const checked = resolveAcpReviewReadPath(root, file);
    if (checked === undefined) continue;
    const lines = (await readText(checked)).split("\n");
    for (const [index, line] of lines.entries()) {
      if (!line.includes(args.query)) continue;
      matches.push(`${NodePath.relative(root, file)}:${index + 1}: ${line.slice(0, 300)}`);
      if (matches.length >= maxMatches) return matches.join("\n");
    }
  }
  return matches.join("\n");
}

async function serveReviewRequest(
  root: string,
  authorization: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): Promise<void> {
  if (request.headers.authorization !== authorization) {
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
