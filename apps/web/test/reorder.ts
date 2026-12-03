import { userEvent } from "vite-plus/test/browser";
import { act } from "./render";

export async function keyboardReorder(
  source: Element,
  direction: "ArrowUp" | "ArrowDown",
  end = "Space",
) {
  (source as HTMLElement).focus();
  await userEvent.keyboard("[Space]");
  await userEvent.keyboard(`{${direction}}`);
  await userEvent.keyboard(`[${end}]`);
}

export async function pointerReorder(source: Element, target: Element, across = false) {
  const from = source.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  const x = from.left + from.width / 2;
  const start = from.top + from.height / 2;
  const end = to.top + to.height / 2;
  const endX = across ? to.left + to.width / 2 : x;
  const pointer = (type: string, clientX: number, clientY: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX,
      clientY,
    });
  await act(() => source.dispatchEvent(pointer("pointerdown", x, start)));
  await act(() =>
    document.dispatchEvent(pointer("pointermove", x, start + Math.sign(end - start) * 8)),
  );
  await act(() => document.dispatchEvent(pointer("pointermove", endX, end)));
  await act(() => document.dispatchEvent(pointer("pointerup", endX, end)));
}
