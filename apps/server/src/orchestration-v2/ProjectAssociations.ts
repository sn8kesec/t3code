import type {
  Project,
  ProjectAssociationRequest,
  ProjectAssociationStatus,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

type AssociationState = ProjectAssociationStatus["state"];

interface AssociationRow {
  readonly requestId: ProjectAssociationRequest["requestId"];
  readonly homeEnvironmentId: ProjectAssociationRequest["home"]["environmentId"];
  readonly homeProjectId: ProjectId;
  readonly memberEnvironmentId: ProjectAssociationRequest["member"]["environmentId"];
  readonly memberProjectId: ProjectId;
  readonly state: AssociationState;
  readonly formerLeadThreadId: ProjectAssociationStatus["formerLeadThreadId"];
}

function fromRow(row: AssociationRow): ProjectAssociationStatus {
  return {
    requestId: row.requestId,
    home: { environmentId: row.homeEnvironmentId, projectId: row.homeProjectId },
    member: { environmentId: row.memberEnvironmentId, projectId: row.memberProjectId },
    state: row.state,
    formerLeadThreadId: row.formerLeadThreadId,
  };
}

function selection(sql: SqlClient.SqlClient) {
  return sql`
    request_id AS "requestId", home_environment_id AS "homeEnvironmentId",
    home_project_id AS "homeProjectId", member_environment_id AS "memberEnvironmentId",
    member_project_id AS "memberProjectId", state, former_lead_thread_id AS "formerLeadThreadId"
  `;
}

export const readProjectAssociation = Effect.fn("ProjectAssociations.read")(function* (
  sql: SqlClient.SqlClient,
  requestId: ProjectAssociationRequest["requestId"],
) {
  const [row] = yield* sql<AssociationRow>`
    SELECT ${selection(sql)} FROM project_association_requests WHERE request_id = ${requestId}
  `;
  return row === undefined ? null : fromRow(row);
});

export const readProjectMemberAssociation = Effect.fn("ProjectAssociations.readMember")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const [row] = yield* sql<AssociationRow>`
    SELECT ${selection(sql)} FROM project_association_requests
    WHERE local_project_id = ${projectId} AND side = 'member' AND state = 'attached'
  `;
  return row === undefined ? null : fromRow(row);
});

export const readProjectAssociationsForShells = Effect.fn("ProjectAssociations.readForShells")(
  function* (sql: SqlClient.SqlClient, projectIds?: ReadonlyArray<ProjectId>) {
    if (projectIds?.length === 0) return new Map<ProjectId, ProjectAssociationStatus[]>();
    const filter =
      projectIds === undefined ? sql`` : sql`AND local_project_id IN ${sql.in(projectIds)}`;
    const rows = yield* sql<AssociationRow & { readonly localProjectId: ProjectId }>`
      SELECT ${selection(sql)}, local_project_id AS "localProjectId"
      FROM project_association_requests
      WHERE state IN ('attached', 'confirmed', 'reserved') ${filter}
      ORDER BY request_id
    `;
    const associations = new Map<ProjectId, ProjectAssociationStatus[]>();
    for (const row of rows) {
      const existing = associations.get(row.localProjectId);
      if (existing === undefined) associations.set(row.localProjectId, [fromRow(row)]);
      else existing.push(fromRow(row));
    }
    return associations;
  },
);

export function projectAssociationFields(
  associations: ReadonlyArray<ProjectAssociationStatus> | undefined,
) {
  if (associations === undefined) return {};
  const confirmed = associations.filter(({ state }) => state === "confirmed");
  const pending = associations.filter(({ state }) => state === "reserved");
  const association = associations.find(({ state }) => state === "attached") ?? confirmed[0];
  const request = ({ requestId, home, member }: ProjectAssociationStatus) => ({
    requestId,
    home,
    member,
  });
  return {
    ...(association === undefined ? {} : { association }),
    ...(confirmed.length === 0 ? {} : { confirmedMembers: confirmed.map(request) }),
    ...(pending.length === 0 ? {} : { pendingMembers: pending.map(request) }),
  };
}

export function sharesProjectHome(
  first: Pick<Project, "association" | "confirmedMembers">,
  second: Pick<Project, "association" | "confirmedMembers">,
  home?: Pick<Project, "association" | "confirmedMembers">,
): boolean {
  const memberMatches = (member: typeof first, home: typeof first) =>
    member.association?.state === "attached" &&
    home.association?.state === "confirmed" &&
    home.confirmedMembers?.some(
      (receipt) =>
        member.association !== undefined && sameProjectAssociation(receipt, member.association),
    ) === true;
  return (
    memberMatches(first, second) ||
    memberMatches(second, first) ||
    (home !== undefined && memberMatches(first, home) && memberMatches(second, home))
  );
}

export function sameProjectAssociation(
  first: ProjectAssociationRequest,
  second: ProjectAssociationRequest,
): boolean {
  return (
    first.requestId === second.requestId &&
    first.home.environmentId === second.home.environmentId &&
    first.home.projectId === second.home.projectId &&
    first.member.environmentId === second.member.environmentId &&
    first.member.projectId === second.member.projectId
  );
}

export const insertProjectAssociation = Effect.fn("ProjectAssociations.insert")(function* (
  sql: SqlClient.SqlClient,
  request: ProjectAssociationRequest,
  input:
    | { readonly side: "home"; readonly state: "reserved" }
    | { readonly side: "member"; readonly state: "attached" | "cancelled" },
  formerLeadThreadId: ProjectAssociationStatus["formerLeadThreadId"] = null,
) {
  yield* sql`
    INSERT INTO project_association_requests (
      request_id, home_environment_id, home_project_id, member_environment_id,
      member_project_id, side, state, former_lead_thread_id
    ) VALUES (
      ${request.requestId}, ${request.home.environmentId}, ${request.home.projectId},
      ${request.member.environmentId}, ${request.member.projectId}, ${input.side},
      ${input.state}, ${formerLeadThreadId}
    )
  `;
  return {
    requestId: request.requestId,
    home: request.home,
    member: request.member,
    state: input.state,
    formerLeadThreadId,
  } satisfies ProjectAssociationStatus;
});

export const attachProjectMember = Effect.fn("ProjectAssociations.attachMember")(function* (
  sql: SqlClient.SqlClient,
  request: ProjectAssociationRequest,
  expectedLeadRevision: number,
) {
  const projectId = request.member.projectId;
  const [lead] = yield* sql<{ readonly threadId: ProjectAssociationStatus["formerLeadThreadId"] }>`
    SELECT lead_thread_id AS "threadId" FROM project_leads
    WHERE project_id = ${projectId} AND revision = ${expectedLeadRevision}
      AND EXISTS (
        SELECT 1 FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM project_association_requests
        WHERE local_project_id = ${projectId} AND state IN ('reserved', 'confirmed', 'attached')
      )
  `;
  if (lead === undefined) return null;

  yield* sql`
    UPDATE project_leads SET state = 'suppressed', lead_thread_id = NULL, revision = revision + 1
    WHERE project_id = ${projectId}
  `;
  return yield* insertProjectAssociation(
    sql,
    request,
    { side: "member", state: "attached" },
    lead.threadId,
  );
});
