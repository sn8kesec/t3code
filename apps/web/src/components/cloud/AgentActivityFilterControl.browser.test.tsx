import { type AgentActivityFilter, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AgentActivityFilterControl } from "./AgentActivityFilterControl";

const host = EnvironmentId.make("host");
const chief = ThreadId.make("chief");
const worker = ThreadId.make("worker");

const state = vi.hoisted(() => ({
  chiefThreadId: null as string | null,
  changes: [] as unknown[],
}));

function topLevel(id: string, title: string, overrides: object = {}) {
  return {
    id,
    environmentId: "host",
    title,
    archivedAt: null,
    deletedAt: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShells: (() => [
    topLevel("chief", "Chief"),
    topLevel("worker", "Worker"),
    topLevel("archived", "Archived", { archivedAt: "2026-12-01T00:00:00.000Z" }),
    topLevel("elsewhere", "Elsewhere", { environmentId: "other-host" }),
    topLevel("subagent", "Subagent", {
      lineage: {
        rootThreadId: "worker",
        parentThreadId: "worker",
        relationshipToParent: "subagent",
      },
    }),
  ]) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => true) as never,
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data:
      state.chiefThreadId === null
        ? null
        : { threadId: state.chiefThreadId, canDesignate: true, unreadCount: 0 },
  })) as never,
}));

function setup(chiefThreadId: string | null) {
  state.chiefThreadId = chiefThreadId;
  state.changes = [];
}

function Harness({ initial }: { readonly initial: AgentActivityFilter }) {
  const [value, setValue] = useState(initial);
  return (
    <AgentActivityFilterControl
      environmentId={host}
      value={value}
      disabled={false}
      onChange={(next) => {
        state.changes.push(next);
        setValue(next);
      }}
    />
  );
}

it("switches modes and picks this host's live top-level threads", async () => {
  setup(null);
  await using _screen = await render(<Harness initial={{ mode: "all" }} />);

  await userEvent.click(page.getByRole("combobox", { name: "Threads to publish" }));
  await userEvent.click(page.getByRole("option", { name: "Selected threads" }));
  await expect
    .element(page.getByText("No threads selected, so nothing is published."))
    .toBeVisible();

  await userEvent.click(page.getByRole("combobox", { name: "Add a thread" }));
  await expect.element(page.getByRole("option", { name: "Chief" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "Worker" })).toBeVisible();
  for (const hidden of ["Archived", "Elsewhere", "Subagent"]) {
    await expect.element(page.getByRole("option", { name: hidden })).not.toBeInTheDocument();
  }
  await userEvent.click(page.getByRole("option", { name: "Worker" }));
  await userEvent.click(page.getByRole("button", { name: "Remove Worker" }));

  await userEvent.click(page.getByRole("combobox", { name: "Threads to publish" }));
  await userEvent.click(page.getByRole("option", { name: "None" }));

  expect(state.changes).toEqual([
    { mode: "selected", threads: [] },
    { mode: "selected", threads: [{ environmentId: host, threadId: worker }] },
    { mode: "selected", threads: [] },
    { mode: "none" },
  ]);
});

it("fills the selection with this host's Chief, and only when one is designated", async () => {
  setup(null);
  await using screen = await render(<Harness initial={{ mode: "all" }} />);
  const preset = page.getByRole("button", { name: "Chief only" });
  await expect.element(preset).toBeDisabled();
  await expect
    .element(page.getByText("Chief only needs a Chief thread designated on this host."))
    .toBeVisible();

  setup(chief);
  // A new key remounts, so the control reads the newly designated Chief.
  await screen.rerender(<Harness key="with-chief" initial={{ mode: "all" }} />);
  await expect.element(preset).toBeEnabled();
  await userEvent.click(preset);
  expect(state.changes).toEqual([
    { mode: "selected", threads: [{ environmentId: host, threadId: chief }] },
  ]);
  await expect.element(page.getByRole("button", { name: "Remove Chief" })).toBeVisible();
});
