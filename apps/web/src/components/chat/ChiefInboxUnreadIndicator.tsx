import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

export function ChiefInboxUnreadIndicator({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const { data } = useEnvironmentQuery(
    serverEnvironment.chiefInboxStatus({ environmentId, input: {} }),
  );
  if (data?.threadId !== threadId || data.unreadCount === 0) return null;

  return (
    <div role="status" className="self-center px-3 py-1 text-xs text-muted-foreground">
      {gt("Chief inbox · {count} unread", { count: data.unreadCount })}
    </div>
  );
}
