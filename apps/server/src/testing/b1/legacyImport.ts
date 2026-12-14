// I1–I4 inputs. Blocked: no store in this repo is keyed by origin, request, kind and destination,
// so the December sample's schema is unknown. Coordination has to name it before a generator
// is written; these types record only what the matrix states.

export interface LegacyNativeEntry {
  readonly environmentId: string;
  readonly chiefIdentity: string;
  readonly entryId: number;
  readonly readAt: string | null;
}

export interface LegacyDecision {
  readonly disposition: "acknowledged" | "dismissed";
  readonly originalRequestId: string;
  readonly origin: string;
}

export interface LegacyOutboxRow {
  readonly origin: string;
  readonly requestId: string;
  readonly kind: string;
  readonly destination: string;
  readonly deliveredAt: string | null;
  readonly cancelledAt: string | null;
  readonly provenTarget: string | null;
}

export interface LegacyImportFixture {
  readonly entries: ReadonlyArray<LegacyNativeEntry>;
  readonly cursor: number;
  readonly decisions: ReadonlyArray<LegacyDecision>;
  readonly outbox: ReadonlyArray<LegacyOutboxRow>;
}

export const LEGACY_IMPORT_COUNTS = {
  entries: 252,
  readEntries: 250,
  unreadEntryIds: [251, 252],
  cursor: 250,
  acknowledgedDecisions: 2,
  dismissals: 1,
  outboxRows: 7,
  deliveredOutboxRows: 2,
  cancelledOutboxRows: 1,
  openOutboxRows: 4,
  provenOpenOutboxRows: 1,
  i4ExtraUnreadCopiesOfEntry: 251,
  i4Entries: 254,
  i4UnreadEntries: 4,
  i4Inboxes: 3,
} as const;

export const LEGACY_IMPORT_STATUS = {
  state: "blocked",
  reason:
    "No store in this repo matches the December sample's keys; Coordination must name its schema.",
} as const;
