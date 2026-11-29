import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as AcpSchema from "effect-acp/compat";

import { prepareGrokReviewSpawn } from "./reviewProfile.ts";

const broker = {
  type: "http",
  name: "review-snapshot",
  url: "http://127.0.0.1:3001/mcp",
  headers: [{ name: "Authorization", value: `Bearer ${"a".repeat(64)}` }],
} satisfies AcpSchema.McpServer;

const fixture = Effect.fnUntraced(function* (
  layers: ReadonlyArray<{ role: string; note?: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-test-grok-user-" });
  const userHome = path.join(root, "user");
  const userGrokHome = path.join(userHome, ".grok");
  const command = path.join(root, "grok");
  const auth = '{"scope":{"key":"sample-access-token","refresh_token":"sample-refresh-token"}}';
  yield* fs.makeDirectory(userGrokHome, { recursive: true });
  yield* fs.writeFileString(path.join(userGrokHome, "auth.json"), auth);
  const report = {
    grokVersion: "1.0.92",
    configSources: { layers },
    permissions: { managedSettingsActive: false },
    loginPolicy: { apiKeyAuthDisabled: false },
  };
  yield* fs.writeFileString(command, fakeInspectScript(report), { mode: 0o700 });
  return {
    command,
    mcpServers: [broker],
    httpMcpServers: [broker],
    environment: {
      HOME: userHome,
      GROK_HOME: userGrokHome,
      UNRELATED_TOKEN: "sample-unrelated-token",
      GROK_UNTRUSTED_MCP_ENV: "sample-unrelated-mcp-config",
    },
    auth,
  };
});

function fakeInspectScript(report: object) {
  return `#!/bin/sh\n[ "$*" = 'inspect --json' ] || exit 1\nprintf '%s\\n' '${JSON.stringify(report)}'\n`;
}

it.layer(NodeServices.layer)("Grok review profiles", (it) => {
  it.effect("uses a private workspace, auth cache, and broker-only profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = yield* fixture([{ role: "managed", note: "empty" }, { role: "user" }]);
      const spawn = yield* prepareGrokReviewSpawn(input);
      expect(spawn.env.HOME).not.toBe(input.environment.HOME);
      expect(spawn.env.GROK_HOME).not.toBe(input.environment.GROK_HOME);
      expect(spawn.extendEnv).toBe(false);
      expect(spawn.env).not.toHaveProperty("UNRELATED_TOKEN");
      expect(spawn.env).not.toHaveProperty("GROK_UNTRUSTED_MCP_ENV");
      expect(spawn.args.slice(0, 7)).toEqual([
        "--sandbox",
        "strict",
        "--disable-web-search",
        "agent",
        "--no-leader",
        "--agent-profile",
        path.join(path.dirname(spawn.cwd), "profile.md"),
      ]);
      const grokHome = spawn.env.GROK_HOME;
      const profile = yield* fs.readFileString(path.join(path.dirname(spawn.cwd), "profile.md"));
      expect(profile).toContain('"injectDefaultTools":false');
      expect(profile).toContain('"mcpInheritance":"none"');
      expect(profile).toContain('"tools":["GrokBuild:search_tool","GrokBuild:use_tool"]');
      const config = yield* fs.readFileString(path.join(grokHome, "config.toml"));
      expect(config).toContain('deny = ["Read(/**)"');
      expect(config).toContain('"MCPTool(review-snapshot__read_file)"');
      expect(yield* fs.readFileString(spawn.env.GROK_AUTH_PATH)).toBe(
        '{"scope":{"key":"sample-access-token"}}',
      );
      expect((yield* fs.stat(spawn.env.GROK_AUTH_PATH)).mode & 0o777).toBe(0o600);
      expect(yield* fs.readDirectory(spawn.cwd)).toEqual([]);
      expect(yield* fs.readFileString(path.join(input.environment.GROK_HOME, "auth.json"))).toBe(
        input.auth,
      );
    }),
  );

  it.effect.each(["system-managed", "managed", "system-requirements", "requirements", "mdm"])(
    "refuses a CLI with active %s policy",
    (role) =>
      Effect.gen(function* () {
        const input = yield* fixture([{ role }]);
        const failure = yield* prepareGrokReviewSpawn(input).pipe(Effect.flip);
        expect(failure.cause).toBe(
          "The Grok review profile cannot run with active managed settings.",
        );
      }),
  );

  it.effect.each(
    [
      [],
      [broker, broker],
      [{ ...broker, name: "other-mcp" }],
      [{ ...broker, url: "https://127.0.0.1:3001/mcp" }],
      [{ ...broker, url: "http://localhost:3001/mcp" }],
      [{ ...broker, headers: [] }],
    ].map((servers) => ({ servers })),
  )("rejects an untrusted set of MCP servers", ({ servers }) =>
    Effect.gen(function* () {
      const failure = yield* prepareGrokReviewSpawn({
        command: "should-not-spawn",
        mcpServers: servers,
      }).pipe(Effect.flip);
      expect(failure.cause).toBe("Grok reviews require exactly one authenticated snapshot broker.");
    }),
  );
});
