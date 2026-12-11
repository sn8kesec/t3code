import {
  EnvironmentId,
  ThreadId,
  type ChiefCoordinationRecord,
  ProjectId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ChiefCoordinationCards } from "./ChiefCoordinationCards";

const environmentId = EnvironmentId.make("chief-host");
const threadId = ThreadId.make("chief");
const requestId = "fixture-question";
const record = {
  originEnvironmentId: environmentId,
  originThreadId: ThreadId.make("origin"),
  leadThreadId: ThreadId.make("lead"),
  chiefThreadId: threadId,
  projectId: ProjectId.make("project"),
  requestId,
  question: {
    question: "Which test report should I use?",
    recommendation: "Use the latest",
    consequence: "Selects the report for the summary.",
    waitingOnAnswer: "The summary is waiting.",
    choices: ["Use the latest", "Use the earlier"],
  },
  decision: null,
  state: "open",
} satisfies ChiefCoordinationRecord;

const state = vi.hoisted(() => ({
  owner: false,
  inboxQuery: Symbol("inbox"),
  cardsQuery: Symbol("cards"),
  send: vi.fn(async (_: unknown) => ({ _tag: "Success" })),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      answerChiefQuestion: {
        ...actual.serverEnvironment.answerChiefQuestion,
        permissionAtom: () => allowed,
      },
      chiefInboxStatus: (() => state.inboxQuery) as never,
      chiefCoordinationCards: (() => state.cardsQuery) as never,
    },
  };
});

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => {
    if (query === state.inboxQuery) return { data: { canDesignate: state.owner } };
    if (query === state.cardsQuery) return { data: [record] };
    return { data: undefined };
  }) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.send) as never,
}));

it("shows only the owner the question and binds the choice to the origin and request", async () => {
  state.owner = false;
  await using screen = await render(
    <ChiefCoordinationCards environmentId={environmentId} threadId={threadId} />,
  );
  const recommended = page.getByRole("button", { name: /Use the latest/ });
  await expect.element(recommended).not.toBeInTheDocument();

  state.owner = true;
  await screen.rerender(
    <ChiefCoordinationCards key="owner" environmentId={environmentId} threadId={threadId} />,
  );
  await expect.element(page.getByText(record.question.question)).toBeVisible();
  await expect.element(recommended).toBeVisible();
  await recommended.click();
  expect(state.send).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { originEnvironmentId: environmentId, requestId, choice: "Use the latest" },
  });
});
