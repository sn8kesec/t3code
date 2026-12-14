import { assert, describe, it } from "vite-plus/test";

import { pendingAgentActivityFilter } from "./pendingAgentActivityFilter";

const saved = { filter: { mode: "none" as const }, readBefore: 100 };

describe("pendingAgentActivityFilter", () => {
  it("holds the saved filter until a read after the save lands", () => {
    assert.deepEqual(
      pendingAgentActivityFilter(saved, { error: null, isPending: false, updatedAt: 100 }),
      saved.filter,
    );
    assert.deepEqual(
      pendingAgentActivityFilter(saved, { error: null, isPending: true, updatedAt: 150 }),
      saved.filter,
    );
    assert.isNull(
      pendingAgentActivityFilter(saved, { error: null, isPending: false, updatedAt: 150 }),
    );
  });

  it("releases the editor when nothing was saved or the read fails", () => {
    assert.isNull(pendingAgentActivityFilter(null, { error: null, isPending: true, updatedAt: 0 }));
    assert.isNull(
      pendingAgentActivityFilter(saved, { error: "offline", isPending: false, updatedAt: 100 }),
    );
  });
});
