import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type ProjectReadFileResult } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

type FileResult = AsyncResult.AsyncResult<ProjectReadFileResult, Error>;

const files = vi.hoisted(() => new Map<string, Atom.Writable<FileResult>>());

vi.mock(import("~/state/projects"), async (original) => ({
  ...(await original()),
  projectEnvironment: {
    ...(await original()).projectEnvironment,
    readFile: ({ input }: { input: { relativePath: string } }) =>
      files.get(input.relativePath.split("/").at(-1) ?? "")!,
  },
}));

vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));

import { BoardPage } from "./BoardPage";

const environmentId = EnvironmentId.make("fixture-mac");

function file(relativePath: string, contents: string, exists = true) {
  return AsyncResult.success({
    relativePath,
    contents,
    exists,
    byteLength: contents.length,
    truncated: false,
  });
}

function setup(initialView: FileResult, initialMarkdown: FileResult = AsyncResult.initial()) {
  const registry = AtomRegistry.make();
  const view = Atom.make<FileResult>(initialView).pipe(Atom.keepAlive);
  const markdown = Atom.make<FileResult>(initialMarkdown).pipe(Atom.keepAlive);
  files.clear();
  files.set("board-view.json", view);
  files.set("board.md", markdown);
  return {
    registry,
    view,
    markdown,
    [Symbol.dispose]: () => {
      registry.dispose();
      files.clear();
    },
  };
}

it("shows a failed native reload above the last published Board", async () => {
  const native = file(
    "board-view.json",
    JSON.stringify({
      schema: 1,
      lineage: "fixture",
      host: { environment: environmentId },
      generation: 1,
      written: "2026-12-01T18:00:00Z",
      sources: [],
      hidden: [],
      sections: {
        move: [
          {
            id: "review-export",
            decision: "Review the export",
            reason: "",
            who_acts_next: "you",
            blocker: null,
            lead: null,
            pr: null,
            stack: [],
            folded_under: null,
            notes: ["Check the export", "Check the export"],
            depends_on: [],
            stale: [],
          },
        ],
        stuck: [],
        working: [],
        waiting: [],
        closed: [],
      },
    }),
  );
  using fixture = setup(native);
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <BoardPage requestedEnvironmentId={environmentId} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("heading", { name: "Review the export" })).toBeVisible();

  await act(() =>
    fixture.registry.set(
      fixture.view,
      AsyncResult.fail(new Error("Native read failed"), { previousSuccess: Option.some(native) }),
    ),
  );

  const alert = screen.getByRole("alert");
  expect(screen.container.querySelector("[role=alert]")?.textContent ?? "").toContain(
    "Native read failed",
  );
  await expect.element(screen.getByRole("heading", { name: "Review the export" })).toBeVisible();
  expect(screen.container.querySelector("main")?.firstElementChild?.nextElementSibling).toBe(
    alert.element(),
  );
  await expect.element(screen.getByText("Check the export", { exact: true }).nth(1)).toBeVisible();
});

it("preserves Markdown and its scroll position during a reload and reports a failed read", async () => {
  const missing = file("board-view.json", "", false);
  const markdown = file(
    "board.md",
    [
      "# Fixture Board",
      ...Array.from({ length: 100 }, (_, index) => "Fixture row " + (index + 1)),
    ].join("\n\n"),
  );
  using fixture = setup(missing, markdown);
  await using screen = await render(
    <RegistryContext.Provider value={fixture.registry}>
      <BoardPage requestedEnvironmentId={environmentId} />
    </RegistryContext.Provider>,
  );
  const heading = screen.getByRole("heading", { name: "Fixture Board" });
  await expect.element(heading).toBeVisible();
  const title = heading.element();
  const scroll = title.closest<HTMLElement>(".overflow-y-auto")!;
  scroll.style.height = "300px";
  scroll.style.overflowY = "auto";
  scroll.scrollTop = 250;
  expect(scroll.scrollTop).toBe(250);

  await act(() => {
    fixture.registry.set(fixture.view, AsyncResult.waiting(missing));
    fixture.registry.set(fixture.markdown, AsyncResult.waiting(markdown));
  });

  expect(scroll.contains(title)).toBe(true);
  expect(scroll.isConnected).toBe(true);
  expect(scroll.scrollTop).toBe(250);

  await act(() => {
    fixture.registry.set(fixture.view, missing);
    fixture.registry.set(
      fixture.markdown,
      AsyncResult.fail(new Error("Markdown read failed"), {
        previousSuccess: Option.some(markdown),
      }),
    );
  });

  const alert = screen.getByRole("alert");
  await expect.element(alert).toHaveTextContent("Markdown read failed");
  expect(heading.element().closest(".overflow-y-auto")).toBe(scroll);
  expect(scroll.scrollTop).toBe(250);
});
