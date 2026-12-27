import { expect } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/svelte";

/**
 * 差异工具条的「更多」：单文件视图是可搜索的工具弹层（option），多文件视图是菜单（menuitem / menuitemcheckbox）。
 * 布局、换行、选行、编辑与阅读文档都从这里执行，测试不必区分是哪一种。
 */
type Name = string | RegExp;

function trigger(root: ParentNode): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>(".diff-more-btn")].filter((button) => !button.closest("[inert]"));
  if (found.length === 0) throw new Error("没有差异「更多」入口");
  return found[0];
}

const panel = (): HTMLElement | null =>
  screen.queryByRole("dialog", { name: "差异工具" }) ?? screen.queryByRole("menu", { name: "更多差异工具" });

export async function openDiffTools(root: ParentNode = document): Promise<HTMLElement> {
  await waitFor(() => expect(trigger(root)).toBeTruthy());
  // 菜单刚关闭的短时间内按钮会忽略点击（防止同一次点击关了又开），这里等到真正打开。
  await waitFor(async () => {
    if (!panel()) await fireEvent.click(trigger(root));
    expect(panel()).toBeTruthy();
  });
  return panel()!;
}

function find(host: HTMLElement, name: Name): HTMLElement | null {
  const pattern = typeof name === "string" ? new RegExp(`^${name}`) : name;
  for (const role of ["option", "menuitemcheckbox", "menuitem"]) {
    const item = within(host).queryByRole(role, { name: pattern });
    if (item) return item;
  }
  return null;
}

async function close(): Promise<void> {
  const host = panel();
  if (host) await fireEvent.keyDown(host, { key: "Escape" });
}

/** 打开「更多」并执行一项；条目随差异读取出现，所以会等。返回「更多」按钮，它是焦点归还目标。 */
export async function useDiffTool(name: Name, root: ParentNode = document): Promise<HTMLButtonElement> {
  await openDiffTools(root);
  const item = await waitFor(() => {
    const found = find(panel()!, name);
    if (!found) throw new Error(`差异「更多」里没有 ${name}`);
    return found;
  });
  // 执行后所在视图可能隐藏或被弹窗设为 inert，先记下按钮。
  const button = trigger(root);
  await fireEvent.click(item);
  return button;
}

/** 读取一项的状态后关闭菜单；没有这一项时返回 null。 */
export async function diffTool(name: Name, root: ParentNode = document): Promise<{ on: boolean; disabled: boolean; text: string } | null> {
  const item = find(await openDiffTools(root), name);
  const state = item && {
    on: (item.getAttribute("aria-selected") ?? item.getAttribute("aria-checked")) === "true",
    disabled: item.getAttribute("aria-disabled") === "true",
    text: `${item.textContent ?? ""} ${item.getAttribute("title") ?? ""}`,
  };
  await close();
  return state;
}
