import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "./config.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodePrincipal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String, token: Schema.String })),
);

// An empty environment keeps the developer's own T3 settings out of the fixture.
const isolated = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 supervisor",
  (it) => {
    it.effect("issues a principal and moves a project through shadow, live and off", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-supervisor-cli-",
        });
        const run = (...args: ReadonlyArray<string>) =>
          Command.runWith(cli, { version: "0.0.0" })([
            "supervisor",
            ...args,
            "--base-dir",
            baseDir,
          ]);
        const lastOutput = Effect.map(TestConsole.logLines, (lines) => String(lines.at(-1)));

        yield* run("principal", "issue", "--label", "Board");
        const principal = yield* decodePrincipal(yield* lastOutput);

        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir), devUrl: Option.none() },
          Option.none(),
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const epoch = "2026-01-01T00:00:00.000Z";
          yield* sql`
            INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('project', 'Project', '/fixture', '[]', ${epoch}, ${epoch})
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            ) VALUES ('lead', 'project', 'Lead', 'codex', 'auto', 'default', ${epoch}, ${epoch}, '{}')
          `;
          yield* sql`
            INSERT INTO project_leads (project_id, lead_thread_id, state)
            VALUES ('project', 'lead', 'bound')
          `;
        }).pipe(
          Effect.provide(
            EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config))),
          ),
        );

        const set = (mode: string) =>
          run(
            "route",
            "set",
            "project",
            mode,
            "--lead",
            "lead",
            "--principal",
            principal.sessionId,
          );
        // Live delivery needs both flags.
        expect((yield* Effect.exit(set("live")))._tag).toBe("Failure");
        const flagged = (flags: string) =>
          set("live").pipe(
            Effect.provideService(HostProcess.Environment, { T3CODE_FEATURE_FLAGS: flags }),
          );
        expect((yield* Effect.exit(flagged("chief_coordination")))._tag).toBe("Failure");
        yield* flagged("chief_coordination,supervisor_live_route");
        expect(yield* decodeJson(yield* lastOutput)).toMatchObject([{ mode: "live" }]);
        yield* set("shadow");
        expect(yield* decodeJson(yield* lastOutput)).toMatchObject([
          { projectId: "project", mode: "shadow", health: "healthy" },
        ]);
        yield* run("route", "status");
        expect(yield* decodeJson(yield* lastOutput)).toMatchObject([{ mode: "shadow" }]);
        yield* run("route", "compare", "project");
        expect(yield* decodeJson(yield* lastOutput)).toEqual({ reports: [], proposals: [] });
        yield* run("route", "clear", "project");
        expect(yield* decodeJson(yield* lastOutput)).toMatchObject([{ mode: "absent" }]);
      }).pipe(isolated),
    );
  },
);
