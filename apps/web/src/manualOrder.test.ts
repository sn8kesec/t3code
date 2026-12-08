import { expect, it } from "vite-plus/test";
import { moveManualOrder, resolveDetailsOrder, resolveFolderThreadOrder } from "./manualOrder";

it("keeps hidden thread rows in order, inserts new threads first and restores automatic order", () => {
  const full = ["visible-first", "hidden-first", "hidden-second", "visible-last"];
  const rows = full.map((id, index) => ({ id, createdAt: `2026-12-0${index + 1}` }));
  const moved = moveManualOrder(full, "visible-last", "visible-first")!;
  expect(moved).toEqual(["visible-last", "visible-first", "hidden-first", "hidden-second"]);
  expect(moveManualOrder(full, "elsewhere", "visible-first")).toBeNull();

  const arriving = [
    rows[1]!,
    { id: "newest", createdAt: "2026-12-06" },
    ...rows.filter((item) => item !== rows[1]),
    { id: "new", createdAt: "2026-12-05" },
  ];
  const key = (item: (typeof rows)[number]) => item.id;
  expect(resolveFolderThreadOrder(arriving, moved, key).map(key)).toEqual([
    "newest",
    "new",
    ...moved,
  ]);
  expect(resolveFolderThreadOrder(arriving, undefined, key)).toBe(arriving);
});

it("moves visible details sections around hidden sections and inserts a new section at its default position", () => {
  const order = moveManualOrder(["branch", "servers", "usage"], "usage", "branch")!;
  const defaults = ["branch", "tasks", "servers", "usage"].map((id) => ({ id }));
  expect(resolveDetailsOrder(defaults, order).map(({ id }) => id)).toEqual([
    "usage",
    "tasks",
    "branch",
    "servers",
  ]);
  expect(resolveDetailsOrder(defaults, [])).toBe(defaults);
});
