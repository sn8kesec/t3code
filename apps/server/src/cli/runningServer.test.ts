// @effect-diagnostics nodeBuiltinImport:off - Finds a closed port and puts a stand-in systemctl on PATH.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { renderBootServiceUnit } from "../cloud/bootService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import * as ServerRuntimeState from "../serverRuntimeState.ts";
import * as RunningServer from "./runningServer.ts";

const closedPort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const server = NodeNet.createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    }),
);

/** Puts `directory` first on PATH and returns a function that restores the previous PATH. */
const prependPath = (directory: string) => {
  const previous = process.env.PATH;
  process.env.PATH = `${directory}${NodePath.delimiter}${previous ?? ""}`;
  return () => {
    process.env.PATH = previous;
  };
};

const environmentAuth = Layer.mock(EnvironmentAuth.EnvironmentAuth, {
  issueSession: () =>
    Effect.succeed({
      sessionId: AuthSessionId.make("cli-test"),
      token: "cli-test-token",
      method: "bearer-access-token" as const,
      scopes: [],
      subject: "cli",
      client: { deviceType: "unknown" as const },
      expiresAt: DateTime.makeUnsafe("2100-01-01T00:00:00.000Z"),
    }),
  revokeSession: () => Effect.succeed(true),
});

/** `changeState` while this process already holds the ownership lock, as the CLI's own database does. */
const changeWithLockHeld = Effect.fn("test.changeWithLockHeld")(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath);
  let ranLocally = false;
  const failure = yield* RunningServer.changeState({
    scopes: [],
    auth: environmentAuth,
    viaServer: (client) =>
      client.auth
        .revokePairingLink({ headers: {}, payload: { id: "cli-test" } })
        .pipe(Effect.as("server")),
    locally: Effect.sync(() => {
      ranLocally = true;
      return "locally";
    }),
  }).pipe(Effect.flip);
  return { failure, ranLocally };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("RunningServer", (it) => {
  const configured = Effect.fn("test.configured")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-running-server-" });
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-running-server-home-" });
    const layer = Layer.mergeAll(
      ServerConfig.layerTest(base, base),
      environmentAuth,
      Layer.succeed(HostProcess.HomeDirectory, home),
      Layer.succeed(HostProcess.Environment, {}),
    );
    const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layer));
    return { home, layer, statePath: config.serverRuntimeStatePath };
  });

  it.effect("with the lock reused, an unreachable pre-lock server still blocks the change", () =>
    Effect.gen(function* () {
      const { layer, statePath } = yield* configured();
      const state = yield* ServerRuntimeState.makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: yield* closedPort,
      });
      // A pre-lock server: no owner id, and this live PID started after this process did.
      yield* ServerRuntimeState.persistServerRuntimeState({
        path: statePath,
        state: { ...state, startedAt: "2100-01-01T00:00:00.000Z" },
      });
      const { failure, ranLocally } = yield* changeWithLockHeld().pipe(Effect.provide(layer));
      assert.equal(failure._tag, "RunningServerUnreachableError");
      assert.isFalse(ranLocally);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "with the lock reused, an older boot service on this home still blocks the change",
    () =>
      Effect.gen(function* () {
        const { home, layer, statePath } = yield* configured();
        const stateDir = NodePath.dirname(statePath);
        const baseDir = NodePath.dirname(stateDir);
        const unitPath = NodePath.join(home, ".config", "systemd", "user", "t3code.service");
        NodeFS.mkdirSync(NodePath.dirname(unitPath), { recursive: true });
        NodeFS.writeFileSync(
          unitPath,
          renderBootServiceUnit({ program: [], baseDir, logPath: "", unitPath: "" }),
        );
        const runtimeDir = NodePath.join(baseDir, "runtime");
        NodeFS.mkdirSync(runtimeDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(runtimeDir, "service-state.json"),
          JSON.stringify({ protocol: 3, activeVersion: "0.0.42" }),
        );
        NodeFS.writeFileSync(NodePath.join(runtimeDir, ".restart-pending"), "0.0.42\n");
        // The loaded service reports itself active.
        const bin = NodePath.join(home, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.writeFileSync(NodePath.join(bin, "systemctl"), "#!/bin/sh\necho active\n", {
          mode: 0o755,
        });
        const { failure, ranLocally } = yield* Effect.acquireUseRelease(
          Effect.sync(() => prependPath(bin)),
          () =>
            changeWithLockHeld().pipe(
              Effect.provide(layer),
              Effect.provideService(HostProcess.Platform, "linux"),
            ),
          (restore) => Effect.sync(restore),
        );
        assert.equal(failure._tag, "OlderBootServiceError");
        assert.isFalse(ranLocally);
      }).pipe(Effect.scoped),
  );
});
