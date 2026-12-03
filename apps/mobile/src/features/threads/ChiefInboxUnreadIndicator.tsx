import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { Text } from "react-native";

import { serverEnvironment } from "../../state/server";

export function ChiefInboxUnreadIndicator({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const inbox = useAtomValue(serverEnvironment.chiefInboxStatus({ environmentId, input: {} }));
  const data = AsyncResult.getOrElse(inbox, () => null);
  if (data?.threadId !== threadId || data.unreadCount === 0) return null;

  return (
    <Text
      accessibilityLiveRegion="polite"
      className="self-center px-3 py-1 text-xs text-muted-foreground"
    >
      {gt("Chief inbox · {count} unread", { count: data.unreadCount })}
    </Text>
  );
}
