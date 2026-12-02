import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { BoardPage } from "../components/board/BoardPage";

const isEnvironmentId = Schema.is(EnvironmentId);

export const Route = createFileRoute("/_chat/board")({
  validateSearch: (search: Record<string, unknown>) => ({
    environment: isEnvironmentId(search.environment) ? search.environment : undefined,
  }),
  component: BoardRoute,
});

function BoardRoute() {
  return <BoardPage requestedEnvironmentId={Route.useSearch().environment} />;
}
