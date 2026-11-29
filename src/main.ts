import { mount } from "svelte";
import App from "./App.svelte";
import AppContextMenu from "./lib/components/AppContextMenu.svelte";
// 界面与等宽字体随包加载（可变字重），不依赖用户机器是否安装 Inter / JetBrains Mono。
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./app.css";
import { trackInputModality } from "./lib/input-modality";

trackInputModality();

const target = document.getElementById("app");
if (!target) {
  throw new Error("缺少应用根节点");
}
mount(App, { target });
// 全局右键兜底：单独挂在 body 上，不占用应用外壳；组件自己的右键菜单优先。
mount(AppContextMenu, { target: document.body });
