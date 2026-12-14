import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  ProjectAssociationRequest,
  ProjectAssociationStatus,
  ProjectScript,
  ProjectTrackedFolders,
  ReceivedProjectIcon,
} from "./project.ts";

/** The bound project Lead. A new revision on every binding change, even back to the same thread. */
export const OrchestrationProjectShellLead = Schema.Struct({
  threadId: ThreadId,
  revision: NonNegativeInt,
});
export type OrchestrationProjectShellLead = typeof OrchestrationProjectShellLead.Type;

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  // Set once someone renames the project. A folder-default title can equal the
  // repository name, so grouped labels need this to tell a chosen name apart.
  hasCustomTitle: Schema.optional(Schema.Boolean),
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  association: Schema.optional(ProjectAssociationStatus),
  confirmedMembers: Schema.optional(Schema.Array(ProjectAssociationRequest)),
  pendingMembers: Schema.optional(Schema.Array(ProjectAssociationRequest)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  // Opt-in because background sync performs network I/O and may move the checkout.
  autoPull: Schema.optional(Schema.Boolean),
  faviconPath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  projectIcon: Schema.optional(Schema.NullOr(ReceivedProjectIcon)),
  scripts: Schema.Array(ProjectScript),
  // Absent from older servers; that means a single-folder project.
  trackedFolders: Schema.optional(ProjectTrackedFolders),
  // Pinned projects lead project pickers; archived ones leave them. Optional so older servers decode.
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  // Null means no Lead. Absent means the server does not publish Leads, so clients must not
  // read it as "no Lead". A new Lead's thread.created can arrive one batch before this names it.
  lead: Schema.optional(Schema.NullOr(OrchestrationProjectShellLead)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;
