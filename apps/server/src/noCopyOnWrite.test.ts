// @effect-diagnostics nodeBuiltinImport:off -- builds paths under the OS temp directory for plain async probes.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { changeNoCopyOnWrite, readNoCopyOnWrite } from "./noCopyOnWrite.ts";

it.effect("reads the No_COW flag as unknown, and never changes it, when statfs fails", () =>
  Effect.promise(async () => {
    const missing = NodePath.join(NodeOS.tmpdir(), "t3-no-cow-missing", "directory");
    assert.equal(await readNoCopyOnWrite(missing, "linux"), "unknown");
    assert.isFalse(await changeNoCopyOnWrite(missing, true, "linux"));
  }),
);

it.effect("reads the No_COW flag as unset off Linux", () =>
  Effect.promise(async () => {
    assert.equal(await readNoCopyOnWrite(NodeOS.tmpdir(), "darwin"), "unset");
    assert.isFalse(await changeNoCopyOnWrite(NodeOS.tmpdir(), true, "darwin"));
  }),
);
