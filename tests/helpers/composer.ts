import { fireEvent } from "@testing-library/svelte";

/** 打开提交区「更多」并执行带有给定 data 属性的条目，例如 "data-commit-options-toggle"。返回「更多」按钮。 */
export async function useComposerItem(attribute: string): Promise<HTMLButtonElement> {
  const more = await openComposerMenu();
  const item = document.querySelector<HTMLButtonElement>(`.composer-more-menu [${attribute}]`);
  if (!item) throw new Error(`提交区「更多」里没有 ${attribute}`);
  await fireEvent.click(item);
  return more;
}

export async function openComposerMenu(): Promise<HTMLButtonElement> {
  const more = document.querySelector<HTMLButtonElement>('button[aria-label="更多提交操作"]');
  if (!more) throw new Error("没有提交区「更多」入口");
  if (more.getAttribute("aria-expanded") !== "true") await fireEvent.click(more);
  return more;
}
