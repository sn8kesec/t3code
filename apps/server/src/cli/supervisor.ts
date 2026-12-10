import { AuthSessionId, ProjectId, ProjectRouteStatus, ThreadId } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SupervisorRoute from "../chiefCoordination/SupervisorRoute.ts";
import { SupervisorProposal, SupervisorReport } from "../chiefCoordination/reportRecords.ts";
import * as ServerConfig from "../config.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";

const encodeRoutes = Schema.encodeEffect(fromJsonStringPretty(Schema.Array(ProjectRouteStatus)));
const encodePrincipal = Schema.encodeEffect(
  fromJsonStringPretty(
    Schema.Struct({
      sessionId: AuthSessionId,
      token: Schema.String,
      expiresAt: Schema.String,
    }),
  ),
);

const encodeComparison = Schema.encodeEffect(
  fromJsonStringPretty(
    Schema.Struct({
      reports: Schema.Array(
        Schema.Struct({ ...SupervisorReport.fields, accepted: Schema.Boolean }),
      ),
      proposals: Schema.Array(SupervisorProposal),
    }),
  ),
);

const runWithRoutes = Effect.fn("supervisor.runWithRoutes")(function* <A, E>(
  flags: CliAuthLocationFlags,
  run: Effect.Effect<A, E, SupervisorRoute.SupervisorRoute | EnvironmentAuth.EnvironmentAuth>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
  return yield* run.pipe(
    Effect.provide(
      SupervisorRoute.layerCli.pipe(
        Layer.provideMerge(EnvironmentAuth.layerRuntime),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(FeatureFlags.layer),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const printRoutes = (routes: ReadonlyArray<ProjectRouteStatus>) =>
  encodeRoutes(routes).pipe(Effect.flatMap(Console.log));

const principalIssueCommand = Command.make("issue", {
  ...authLocationFlags,
  label: Flag.String("label").pipe(Flag.withDescription("Name for this Supervisor.")),
}).pipe(
  Command.withDescription("Issue a Supervisor credential. The token is printed once."),
  Command.withHandler((flags) =>
    runWithRoutes(
      flags,
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const issued = yield* auth.issueSupervisorSession({ label: flags.label });
        yield* Console.log(
          yield* encodePrincipal({
            sessionId: issued.sessionId,
            token: issued.token,
            expiresAt: DateTime.formatIso(issued.expiresAt),
          }),
        );
      }),
    ),
  ),
);

const projectArgument = Argument.String("projectId").pipe(Argument.withSchema(ProjectId));

const routeStatusCommand = Command.make("status", {
  ...authLocationFlags,
  projectId: projectArgument.pipe(Argument.optional),
}).pipe(
  Command.withDescription("Show one project's route, or every project on a route."),
  Command.withHandler((flags) =>
    runWithRoutes(
      flags,
      Effect.gen(function* () {
        const routes = yield* SupervisorRoute.SupervisorRoute;
        yield* printRoutes(
          Option.isSome(flags.projectId)
            ? [yield* routes.status(flags.projectId.value)]
            : yield* routes.list(),
        );
      }),
    ),
  ),
);

const routeSetCommand = Command.make("set", {
  ...authLocationFlags,
  projectId: projectArgument,
  mode: Argument.Literals("mode", ["shadow", "live"]),
  lead: Flag.String("lead").pipe(
    Flag.withSchema(ThreadId),
    Flag.withDescription("The project's bound Lead thread."),
  ),
  principal: Flag.String("principal").pipe(
    Flag.withSchema(AuthSessionId),
    Flag.withDescription("Session ID from `t3 supervisor principal issue`."),
  ),
}).pipe(
  Command.withDescription("Put a project on a route."),
  Command.withHandler((flags) =>
    runWithRoutes(
      flags,
      Effect.gen(function* () {
        const routes = yield* SupervisorRoute.SupervisorRoute;
        yield* printRoutes([
          yield* routes.set({
            projectId: flags.projectId,
            mode: flags.mode,
            leadThreadId: flags.lead,
            principalSessionId: flags.principal,
          }),
        ]);
      }),
    ),
  ),
);

const routeClearCommand = Command.make("clear", {
  ...authLocationFlags,
  projectId: projectArgument,
}).pipe(
  Command.withDescription("Return a project to the existing reporting route."),
  Command.withHandler((flags) =>
    runWithRoutes(
      flags,
      Effect.gen(function* () {
        const routes = yield* SupervisorRoute.SupervisorRoute;
        yield* printRoutes([yield* routes.clear(flags.projectId)]);
      }),
    ),
  ),
);

const routeCompareCommand = Command.make("compare", {
  ...authLocationFlags,
  projectId: projectArgument,
}).pipe(
  Command.withDescription("Print what Supervisor was shown for a project, as JSON."),
  Command.withHandler((flags) =>
    runWithRoutes(
      flags,
      Effect.gen(function* () {
        const routes = yield* SupervisorRoute.SupervisorRoute;
        yield* Console.log(yield* encodeComparison(yield* routes.compare(flags.projectId)));
      }),
    ),
  ),
);

export const supervisorCommand = Command.make("supervisor").pipe(
  Command.withDescription("Manage Supervisor project reporting on this host."),
  // For the host operator setting up coordination; off for everyone else.
  Command.unlisted,
  Command.withSubcommands([
    Command.make("principal").pipe(
      Command.withDescription("Manage Supervisor credentials."),
      Command.withSubcommands([principalIssueCommand]),
    ),
    Command.make("route").pipe(
      Command.withDescription("Manage project routes."),
      Command.withSubcommands([
        routeStatusCommand,
        routeSetCommand,
        routeClearCommand,
        routeCompareCommand,
      ]),
    ),
  ]),
);
