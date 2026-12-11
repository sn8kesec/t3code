import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chiefMenuAction, findPinnedChief, resolveDesignatedChief } from "./boardSidebar";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");
const thread = (id: string, environmentId = primary, title = id) => ({
  id: ThreadId.make(id),
  environmentId,
  title,
});
const chief = thread("chief-thread", primary, "Ops");

describe("findPinnedChief", () => {
  it("matches one trimmed, case-insensitive Chief title", () => {
    expect(findPinnedChief([thread("a", primary, "  CHIEF "), thread("b")])?.id).toBe("a");
    expect(findPinnedChief([thread("a", primary, "Chief"), thread("b", primary, "chief")])).toBe(
      undefined,
    );
  });
});

describe("resolveDesignatedChief", () => {
  it("leaves the title fallback when nothing is designated or the status is unknown", () => {
    expect(resolveDesignatedChief(null, [chief])).toEqual({ kind: "none" });
    expect(
      resolveDesignatedChief({ environmentId: primary, designation: undefined }, [chief]),
    ).toEqual({ kind: "none" });
    expect(
      resolveDesignatedChief({ environmentId: primary, designation: { state: "none" } }, [chief]),
    ).toEqual({ kind: "none" });
  });

  it("picks the designated thread even when it is not pinned or titled Chief", () => {
    expect(
      resolveDesignatedChief(
        {
          environmentId: primary,
          designation: { state: "active", threadId: chief.id, title: "Ops" },
        },
        [thread("Chief"), chief],
      ),
    ).toEqual({ kind: "thread", thread: chief });
  });

  it("reports an unloaded Chief from the designation instead of falling back", () => {
    expect(
      resolveDesignatedChief(
        {
          environmentId: primary,
          designation: { state: "active", threadId: chief.id, title: "Ops" },
        },
        [thread(chief.id, secondary)],
      ),
    ).toEqual({ kind: "unloaded", environmentId: primary, threadId: chief.id, title: "Ops" });
  });

  it("has no fallback for an unavailable designation", () => {
    expect(
      resolveDesignatedChief(
        {
          environmentId: primary,
          designation: { state: "unavailable", threadId: chief.id, reason: "archived" },
        },
        [thread("x", primary, "Chief")],
      ),
    ).toEqual({ kind: "unavailable", environmentId: primary });
  });
});

describe("chiefMenuAction", () => {
  const owner = {
    environmentId: primary,
    canDesignate: true,
    designation: { state: "active", threadId: chief.id, title: "Ops" },
  } as const;
  const shell = (
    overrides: Partial<{
      environmentId: EnvironmentId;
      id: string;
      archivedAt: string | null;
      linkOrigin: unknown;
    }> = {},
  ) => ({
    environmentId: primary,
    id: "other",
    archivedAt: null,
    linkOrigin: null,
    ...overrides,
  });

  it("offers Make Chief, or Stop being Chief on the current Chief", () => {
    expect(chiefMenuAction(owner, shell())).toBe("make-chief");
    expect(chiefMenuAction(owner, shell({ id: chief.id }))).toBe("stop-chief");
    expect(
      chiefMenuAction({ ...owner, designation: { state: "none" } }, shell({ id: chief.id })),
    ).toBe("make-chief");
  });

  it("hides both without the owner session or for threads that cannot be Chief", () => {
    expect(chiefMenuAction(null, shell())).toBeNull();
    expect(chiefMenuAction({ ...owner, canDesignate: false }, shell())).toBeNull();
    expect(chiefMenuAction({ ...owner, designation: undefined }, shell())).toBeNull();
    expect(chiefMenuAction(owner, shell({ environmentId: secondary }))).toBeNull();
    expect(chiefMenuAction(owner, shell({ archivedAt: "2026-01-01T00:00:00.000Z" }))).toBeNull();
    expect(chiefMenuAction(owner, shell({ linkOrigin: { sessionId: "peer" } }))).toBeNull();
  });
});
