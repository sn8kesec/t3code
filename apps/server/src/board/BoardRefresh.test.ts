import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as BoardRefresh from "./BoardRefresh.ts";

const id = "board-fixture-id";
const response = {
  schema: 1,
  id,
  state: "done",
  lineage: "fixture",
  generation: 12,
  sources: [{ name: "fixture/repo", result: "ok" }],
};

const fixture = (
  executable: string,
  output: {
    schema: number;
    id: string;
    state: string;
    lineage: string | null;
    generation: number | null;
    sources: Array<{ name: string; result: string }>;
  } = response,
) =>
  Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const service = yield* BoardRefresh.BoardRefresh.pipe(
      Effect.provide(
        BoardRefresh.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(HostProcess.Environment, { T3CODE_CHIEF_BOARD_EXECUTABLE: executable }),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.mock(ProcessRunner.ProcessRunner)({
                run: (input) =>
                  Effect.sync(() => {
                    calls.push(input);
                    return {
                      stdout: JSON.stringify(output),
                      stderr: "",
                      code: ChildProcessSpawner.ExitCode(0),
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    };
                  }),
              }),
            ),
          ),
        ),
      ),
    );
    return { calls, service };
  });

it.effect("refuses to start a job without an absolute host registration", () =>
  Effect.gen(function* () {
    const { calls, service } = yield* fixture("chief-board");
    expect(yield* service.job({ id, op: "request" }).pipe(Effect.flip)).toMatchObject({
      reason: "unregistered",
    });
    expect(calls).toEqual([]);
  }),
);

it.effect("runs the fixed job argument and passes the ID on stdin", () =>
  Effect.gen(function* () {
    const { calls, service } = yield* fixture("/opt/chief/chief-board");
    expect(yield* service.job({ id, op: "status" })).toEqual(response);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "/opt/chief/chief-board",
      args: ["job"],
      stdin: JSON.stringify({ schema: 1, id, op: "status" }),
    });
  }),
);

it.effect("rejects an answer for another request", () =>
  Effect.gen(function* () {
    const { service } = yield* fixture("/opt/chief/chief-board", {
      ...response,
      id: "another-board-id",
    });
    expect(yield* service.job({ id, op: "request" }).pipe(Effect.flip)).toMatchObject({
      reason: "invalid_response",
    });
  }),
);

it.effect("rejects a committed generation without its lineage", () =>
  Effect.gen(function* () {
    const { service } = yield* fixture("/opt/chief/chief-board", {
      ...response,
      lineage: null,
    });
    expect(yield* service.job({ id, op: "status" }).pipe(Effect.flip)).toMatchObject({
      reason: "invalid_response",
    });
  }),
);
