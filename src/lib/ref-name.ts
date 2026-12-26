/** Git 分支和标签共用的引用名称规则。界面只提前指出明显错误，写入前仍由 Git 复核。 */
export function refNameIssue(name: string, kind: "分支" | "标签"): string | null {
  if (name === "") return `请输入${kind}名称。`;
  if (name.startsWith("-")) return `${kind}名称不能以 - 开头。`;
  if (/\s/u.test(name)) return `${kind}名称不能包含空格或其它空白字符。`;
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(name)) return `${kind}名称不能包含控制字符。`;
  const bad = [...name].find((character) => "~^:?*[\\".includes(character));
  if (bad !== undefined) return `${kind}名称不能包含 ${bad}。`;
  if (name.includes("..")) return `${kind}名称不能包含连续的 ..。`;
  if (name.includes("@{")) return `${kind}名称不能包含 @{。`;
  if (name.endsWith(".lock")) return `${kind}名称不能以 .lock 结尾。`;
  if (name.endsWith(".")) return `${kind}名称不能以 . 结尾。`;
  if (name.startsWith("/") || name.endsWith("/")) return `${kind}名称不能以 / 开头或结尾。`;
  if (name.includes("//")) return `${kind}名称不能包含连续的 //。`;
  for (const segment of name.split("/")) {
    if (segment.startsWith(".")) return `${kind}名称中以 / 分隔的每一段都不能以 . 开头。`;
    if (segment.endsWith(".lock")) return `${kind}名称中以 / 分隔的每一段都不能以 .lock 结尾。`;
  }
  return null;
}
