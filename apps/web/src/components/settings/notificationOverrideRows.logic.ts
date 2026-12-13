import { parseProjectKey, parseThreadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId } from "@t3tools/contracts";
import type { NotificationOverrideMode, NotificationOverrides } from "@t3tools/contracts/settings";

import type { NotificationOverrideKind } from "../../notificationOverrides";

export interface NotificationOverrideRow {
  readonly kind: NotificationOverrideKind;
  readonly key: string;
  readonly level: NotificationOverrideMode;
  /** Null while the project or thread cannot be resolved here; the entry is kept. */
  readonly name: string | null;
  readonly environmentLabel: string | null;
}

/** Names resolve live by id, so a renamed project or thread keeps its row and level. */
export function notificationOverrideRows(
  overrides: NotificationOverrides,
  lookup: {
    readonly projectTitle: (environmentId: EnvironmentId, projectId: string) => string | null;
    readonly threadTitle: (environmentId: EnvironmentId, threadId: string) => string | null;
    readonly environmentLabel: (environmentId: EnvironmentId) => string | null;
  },
): ReadonlyArray<NotificationOverrideRow> {
  const rows = (
    kind: NotificationOverrideKind,
    resolve: (key: string) => {
      readonly environmentId: EnvironmentId;
      readonly name: string | null;
    },
  ) =>
    Object.entries(overrides[kind])
      .map(([key, level]): NotificationOverrideRow => {
        let ref: { readonly environmentId: EnvironmentId; readonly name: string | null } | null;
        try {
          ref = resolve(key);
        } catch {
          ref = null;
        }
        return {
          kind,
          key,
          level,
          name: ref?.name ?? null,
          environmentLabel: ref ? lookup.environmentLabel(ref.environmentId) : null,
        };
      })
      // Unavailable entries go last.
      .toSorted((left, right) =>
        left.name === null
          ? Number(right.name !== null)
          : right.name === null
            ? -1
            : left.name.localeCompare(right.name),
      );
  return [
    ...rows("projects", (key) => {
      const { environmentId, projectId } = parseProjectKey(key);
      return { environmentId, name: lookup.projectTitle(environmentId, projectId) };
    }),
    ...rows("threads", (key) => {
      const { environmentId, threadId } = parseThreadKey(key);
      return { environmentId, name: lookup.threadTitle(environmentId, threadId) };
    }),
  ];
}
