import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, onTestFinished } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import appCss from "~/index.css?inline";
import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvas } from "./ChatCanvas";
import { createChatCanvasStore } from "./canvasStore";
import { ThreadDetailsCard } from "./ThreadDetailsCard";

it("keeps pinned details beside the timeline and composer with the right panel open", async () => {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  onTestFinished(() => page.viewport(previous.width, previous.height));
  await page.viewport(2000, 944);
  const threadRef = {
    environmentId: EnvironmentId.make("test"),
    threadId: ThreadId.make("details-lane"),
  };
  const store = createChatCanvasStore();
  const anchor = { current: null as HTMLElement | null };
  const handle = PopoverCreateHandle();
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, true);
  onTestFinished(() => useRightPanelStore.getState().removeThread(threadRef));

  const layout = (rightPanelOpen: boolean) => (
    <>
      <style>{appCss}</style>
      <div className="flex h-screen w-screen">
        <aside className="w-[336px] shrink-0">Projects</aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <header ref={anchor}>Chat header</header>
          <ChatCanvas
            store={store}
            threadRef={threadRef}
            rightPanelOpen={rightPanelOpen}
            preview={null}
            composerOverlayElement={null}
          >
            <div className="messages-timeline-scroll">
              <div className="mx-auto max-w-(--chat-content-max-width)" data-test-lane="timeline">
                Timeline
              </div>
            </div>
            <div className="chat-composer-lane">
              <div className="mx-auto max-w-(--chat-content-max-width)" data-test-lane="composer">
                Composer
              </div>
            </div>
            <ThreadDetailsCard
              threadRef={threadRef}
              anchor={anchor}
              handle={handle}
              contentKey="lane"
            >
              {() => <p>Details</p>}
            </ThreadDetailsCard>
          </ChatCanvas>
        </div>
        {rightPanelOpen ? <aside className="w-[780px] shrink-0">Right panel</aside> : null}
      </div>
    </>
  );
  await using screen = await render(layout(false));
  const details = page.getByRole("region", { name: "Thread details" });
  await expect.element(details).toBeVisible();
  await screen.rerender(layout(true));

  const canvas = document.querySelector<HTMLElement>("[data-chat-canvas]")!;
  const expectSeparateLanes = async () => {
    await expect.element(details).toHaveAttribute("data-thread-details-panel", "inline");
    await expect
      .poll(() => {
        const left = details.element().getBoundingClientRect().left;
        return [...canvas.querySelectorAll("[data-test-lane]")].every(
          (lane) => lane.getBoundingClientRect().right <= left,
        );
      })
      .toBe(true);
  };
  await expect.poll(() => canvas.clientWidth).toBeLessThan(940);
  await expectSeparateLanes();

  await page.viewport(1600, 800);
  await expect.poll(() => canvas.clientWidth).toBeLessThan(500);
  await expect.element(details).toHaveAttribute("data-thread-details-panel", "stacked");
  await expect
    .poll(() => {
      const bottom = details.element().getBoundingClientRect().bottom;
      return [...canvas.querySelectorAll("[data-test-lane]")].every(
        (lane) => lane.getBoundingClientRect().top >= bottom,
      );
    })
    .toBe(true);

  await page.viewport(2000, 944);
  await expectSeparateLanes();
});
