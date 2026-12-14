import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { Command, Flag } from "effect/cli";

import { runServicePreflight } from "../cloud/servicePreflight.ts";

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol }) =>
    runServicePreflight({ databasePath, launcherProtocol }).pipe(
      Effect.flatMap((result) => Console.log(JSON.stringify(result))),
      Effect.asVoid,
      // The updater decodes stdout as one JSON value, so logs go to stderr.
      Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatSimple)])),
    ),
  ),
);
