// What the outbox rows of a project report hold. The route CLI and the report service both read them.
import { ChiefInboxStoredReport, ProjectReport, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** A `report-supervisor` row: the report, and the route mode it was submitted under. */
export const SupervisorReport = Schema.Struct({
  ...ProjectReport.fields,
  mode: Schema.Literals(["shadow", "live"]),
});

/** A `report-chief` row. `senderThreadId` is null when the host wrote the text. */
export const ChiefDelivery = Schema.Struct({
  ...ChiefInboxStoredReport.fields,
  kind: Schema.optionalKey(ProjectReport.fields.kind),
  senderThreadId: Schema.NullOr(ThreadId),
  text: ProjectReport.fields.text,
});
export type ChiefDelivery = typeof ChiefDelivery.Type;
