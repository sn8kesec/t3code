import { BoardRefreshError, BoardRefreshInput, BoardRefreshStatus } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

export class BoardRefresh extends Context.Service<
  BoardRefresh,
  {
    readonly registered: boolean;
    readonly job: (
      input: BoardRefreshInput,
    ) => Effect.Effect<BoardRefreshStatus, BoardRefreshError>;
  }
>()("t3/board/BoardRefresh") {}

const encodeRequest = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ schema: Schema.Literal(1), ...BoardRefreshInput.fields })),
);
const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(BoardRefreshStatus));

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const executable = environment.T3CODE_CHIEF_BOARD_EXECUTABLE;
  const registered =
    executable !== undefined && path.isAbsolute(executable) && platform !== "win32";
  const job = Effect.fn("BoardRefresh.job")(function* (input: BoardRefreshInput) {
    // Register the executable at server startup. A remote caller can supply only a job ID.
    if (!registered) {
      return yield* new BoardRefreshError({ reason: "unregistered" });
    }
    const stdin = yield* encodeRequest({ schema: 1, ...input }).pipe(
      Effect.mapError(() => new BoardRefreshError({ reason: "invalid_response" })),
    );
    const result = yield* runner
      .run({
        command: executable,
        args: ["job"],
        stdin,
        timeout: "15 seconds",
        maxOutputBytes: 128 * 1024,
      })
      .pipe(Effect.mapError(() => new BoardRefreshError({ reason: "job_unavailable" })));
    const code = Number(result.code);
    if (result.code === null || (code !== 0 && !(code === 3 && input.op === "status"))) {
      return yield* new BoardRefreshError({ reason: "job_unavailable" });
    }
    const decoded = decodeStatus(result.stdout);
    if (
      Option.isNone(decoded) ||
      decoded.value.id !== input.id ||
      (decoded.value.generation !== null && decoded.value.lineage === null) ||
      (decoded.value.state === "unknown") !== (code === 3)
    ) {
      return yield* new BoardRefreshError({ reason: "invalid_response" });
    }
    return decoded.value;
  });
  return BoardRefresh.of({ registered, job });
});

export const layer = Layer.effect(BoardRefresh, make);
