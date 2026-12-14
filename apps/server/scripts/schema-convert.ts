#!/usr/bin/env node

// Converts a disposable copy of an older database into a new file on the candidate schema.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { Argument, Command, Flag } from "effect/cli";

import { convertDatabase } from "../src/persistence/SchemaConverter.ts";

const command = Command.make(
  "schema-convert",
  {
    source: Argument.String("source"),
    destination: Argument.String("destination"),
    copiedWith: Flag.String("copied-with").pipe(
      Flag.optional,
      Flag.withDescription(
        "How the source copy was taken from the original: sqlite-backup or vacuum-into. empty-file, which the preflight takes for a zero-byte database, is refused: there is nothing to convert.",
      ),
    ),
  },
  ({ source, destination, copiedWith }) =>
    convertDatabase({ source, destination, copiedWith: Option.getOrUndefined(copiedWith) }).pipe(
      // Migration progress would share stdout with the report.
      Effect.provideService(References.MinimumLogLevel, "Warn"),
      Effect.flatMap((report) => Console.log(JSON.stringify(report, null, 2))),
    ),
).pipe(
  Command.withDescription(
    "Writes a new, verified database. Takes only a disposable copy, never a live database. SQLite reads a private copy of it.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}
