import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { validateReviewSnapshot } from "./ReviewSnapshot.ts";

it.effect.each(["clean", "writable", "symlink", "hardlink", "instructions"])(
  "validates a %s review snapshot",
  (scenario) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-snapshot-" });
      const snapshot = path.join(fixture, "review");
      yield* fs.makeDirectory(snapshot);
      yield* Effect.addFinalizer(() => fs.chmod(snapshot, 0o755).pipe(Effect.ignore));
      const file = path.join(snapshot, "app.ts");
      const outside = path.join(fixture, "outside");
      yield* fs.writeFileString(outside, "synthetic", { mode: 0o444 });
      if (scenario === "symlink") yield* fs.symlink(outside, file);
      else if (scenario === "hardlink") yield* fs.link(outside, file);
      else
        yield* fs.writeFileString(file, "synthetic", {
          mode: scenario === "writable" ? 0o644 : 0o444,
        });
      if (scenario === "instructions") {
        yield* fs.writeFileString(path.join(snapshot, "AgEnTs.md"), "fixture", { mode: 0o444 });
      }
      yield* fs.chmod(snapshot, 0o555);
      if (scenario === "clean") {
        assert.equal(yield* validateReviewSnapshot(snapshot), yield* fs.realPath(snapshot));
      } else {
        yield* validateReviewSnapshot(snapshot).pipe(Effect.flip);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
