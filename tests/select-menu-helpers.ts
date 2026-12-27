import { fireEvent, screen, waitFor, within } from "@testing-library/svelte";

/** 打开 SelectMenu 下拉并点选 data-value 对应的选项（替代原生 select 的 change）。整页很大时传 container 缩小查找范围。 */
export async function pickMenu(name: string, value: string, container?: HTMLElement): Promise<void> {
  await fireEvent.click((container ? within(container) : screen).getByRole("button", { name }));
  const option = await waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>(".popover [role=option]")].find((node) => node.dataset.value === value);
    if (!found) throw new Error(`下拉 ${name} 里没有 ${value}`);
    return found;
  });
  await fireEvent.click(option);
}
