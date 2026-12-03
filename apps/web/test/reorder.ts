import { commands, userEvent } from "vite-plus/test/browser";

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
  await userEvent.hover(source);
  const from = source.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  const x = from.left + from.width / 2;
  const start = from.top + from.height / 2;
  const end = to.top + to.height / 2;
  const endX = across ? to.left + to.width / 2 : x;
  await commands.moveTestPointer(x, start, 1);
  await commands.pointerDown();
  try {
    await commands.moveTestPointer(endX, end, 8);
  } finally {
    await commands.pointerUp();
  }
}
