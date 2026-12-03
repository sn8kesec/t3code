import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { keyboardReorder, pointerReorder } from "../../../test/reorder";
import { readPersistedState, useUiStateStore } from "../../uiStateStore";
import { ThreadDetailsOrder, type ThreadDetailsSectionEntry } from "./ThreadDetailsOrder";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

it("reorders the sections by pointer and keyboard and reloads the saved order", async () => {
  const initial = useUiStateStore.getState();
  using _order = { [Symbol.dispose]: () => useUiStateStore.setState(initial) };
  useUiStateStore.setState({ threadDetailsOrder: [] });
  const ids = ["servers", "tasks"] as const;
  const entries = ids.map((id): ThreadDetailsSectionEntry => ({
    id,
    label: id,
    content: (
      <ThreadDetailsSection title={id} headingId={id}>
        <div>{id}</div>
      </ThreadDetailsSection>
    ),
  }));
  await using screen = await render(<ThreadDetailsOrder entries={entries} />);
  const order = () =>
    Array.from(screen.container.querySelectorAll("[data-thread-details-section]"), (section) =>
      section.getAttribute("data-thread-details-section"),
    );
  const handle = (id: string) => screen.getByRole("button", { name: `Reorder ${id}` }).element();
  await pointerReorder(handle("servers"), handle("tasks"));
  await vi.waitFor(() => expect(order()).toEqual(["tasks", "servers"]));
  await keyboardReorder(handle("servers"), "ArrowUp");
  await vi.waitFor(() => expect(order()).toEqual(ids));
  await keyboardReorder(handle("servers"), "ArrowDown");
  await vi.waitFor(() => expect(order()).toEqual(["tasks", "servers"]));
  window.dispatchEvent(new Event("beforeunload"));
  const saved = readPersistedState();
  await act(() => useUiStateStore.setState({ threadDetailsOrder: [] }));
  expect(order()).toEqual(ids);
  await act(() => useUiStateStore.setState(saved));
  expect(order()).toEqual(["tasks", "servers"]);
});
