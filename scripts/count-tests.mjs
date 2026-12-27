/**
 * 统计自动测试总数，达到上限、缺少某一部分或某一部分为零时以非零状态退出。
 *
 * 用法：node scripts/count-tests.mjs
 *
 * - 前端与集成：用 Vitest 载入用例但不执行。it.each 按展开后计，skip 与 todo 也计。
 *   `vitest list` 默认只做静态分析，不展开 it.each，也不列出跳过的用例，所以这里用它的 Node 接口。
 * - Rust：从仓库里的 Cargo.toml 找出全部工作区与成员，读取各测试程序的 --list，忽略的用例也计。
 *   编译参数与 `cargo test --locked --workspace` 相同，已编译过就直接复用（沿用 CARGO_TARGET_DIR）。
 *   只反映当前平台。
 * - 远端组件 v1：由 unittest 收集 tests/remote-agent，需要 Python 3（可用 PYTHON 指定程序）。
 * - 确实不需要测试的包，在自己的 Cargo.toml 写明原因：
 *     [package.metadata.count-tests]
 *     none = "只提供测试夹具"
 * - 步骤数来自源码，仅供参考，不计入总数：表格展开后的行数无法全部静态得出，也不区分平台。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createVitest } from "vitest/node";

const LIMIT = 300;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** 必须出现的清单。其余包自动发现，不在这里登记。 */
const REQUIRED_MANIFESTS = ["src-tauri/Cargo.toml", "remote-agent/v2/Cargo.toml"];
const VITEST_PARTS = [
  ["前端", "vite.config.ts"],
  ["集成", "vitest.integration.config.ts"],
];

const problems = [];

/* ---------------------------------- Vitest --------------------------------- */

async function vitestPart(name, config) {
  const vitest = await createVitest("test", { root, config: path.join(root, config), run: true, watch: false });
  try {
    const { testModules, unhandledErrors } = await vitest.collect([], { staticParse: false });
    let count = 0;
    let skipped = 0;
    let steps = 0;
    for (const module of testModules) {
      const file = path.relative(root, module.moduleId);
      for (const error of module.errors()) problems.push(`${name}：${file} 载入失败：${error.message}`);
      for (const test of module.children.allTests()) {
        count += 1;
        if (test.options.mode === "skip" || test.options.mode === "todo") skipped += 1;
      }
      steps += frontendSteps(module.moduleId);
    }
    for (const error of unhandledErrors) problems.push(`${name}：收集用例时出错：${error?.message ?? error}`);
    return { name, count, skipped, steps };
  } finally {
    await vitest.close();
  }
}

/** runSteps([...]) 的步骤数。`...[…].map()` 按数组长度计，来源不是数组字面量时只计 1。 */
function frontendSteps(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  let total = 0;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "runSteps") {
      const list = node.arguments[0];
      if (list && ts.isArrayLiteralExpression(list)) {
        for (const item of list.elements) total += ts.isSpreadElement(item) ? spreadLength(item.expression) : 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return total;
}

function spreadLength(expression) {
  let node = expression;
  for (;;) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "map") {
      node = node.expression.expression;
    } else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      node = node.expression;
    } else break;
  }
  const literal = ts.isArrayLiteralExpression(node) && !node.elements.some(ts.isSpreadElement);
  return literal ? node.elements.length : 1;
}

/* ----------------------------------- Rust ---------------------------------- */

function run(program, args, cwd = root) {
  const result = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} ${args.join(" ")} 退出码 ${result.status}\n${result.stdout.slice(-2000)}`);
  return result.stdout;
}

/** 仓库里的全部工作区，成员由 cargo 给出。 */
function workspaces() {
  const manifests = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "Cargo.toml", "**/Cargo.toml"], {
    cwd: root,
    encoding: "utf8",
  }).split("\0").filter((file) => file && existsSync(path.join(root, file)));
  for (const required of REQUIRED_MANIFESTS) {
    if (!manifests.includes(required)) problems.push(`Rust：缺少 ${required}`);
  }
  const found = new Map();
  for (const manifest of manifests) {
    const metadata = JSON.parse(run("cargo", ["metadata", "--locked", "--no-deps", "--format-version", "1", "--manifest-path", manifest]));
    found.set(metadata.workspace_root, metadata.packages);
    // 清单在工作区目录里却不是成员时，cargo 可能返回别的包。
    if (!metadata.packages.some((item) => path.relative(root, item.manifest_path) === path.normalize(manifest))) {
      problems.push(`Rust：${manifest} 不属于任何工作区，没有计入`);
    }
  }
  return [...found].map(([directory, packages]) => ({ manifest: path.join(directory, "Cargo.toml"), packages }));
}

function rustParts({ manifest, packages }) {
  const executables = new Map(packages.map((item) => [item.id, new Map()]));
  const messages = run("cargo", ["test", "--locked", "--workspace", "--manifest-path", manifest, "--no-run", "--message-format=json"]);
  for (const line of messages.split("\n")) {
    if (!line.startsWith("{")) continue;
    const message = JSON.parse(line);
    if (message.reason !== "compiler-artifact" || !message.profile.test || !message.executable) continue;
    executables.get(message.package_id)?.set(targetKey(message.target), message.executable);
  }

  return packages.map((item) => {
    const part = { name: `Rust ${item.name}`, count: 0, skipped: 0, steps: 0, none: item.metadata?.["count-tests"]?.none };
    const cwd = path.dirname(item.manifest_path);
    const add = (list) => {
      part.count += listed(list([]));
      part.skipped += listed(list(["--ignored"]));
    };
    const tested = item.targets.filter((target) => target.test);
    for (const target of tested) {
      const executable = executables.get(item.id).get(targetKey(target));
      if (executable) add((extra) => run(executable, ["--list", "--format", "terse", ...extra], cwd));
      else problems.push(`${part.name}：没有找到 ${target.name}（${target.kind.join("、")}）的测试程序`);
    }
    if (item.targets.some((target) => target.doctest)) {
      const doc = ["test", "--quiet", "--locked", "--doc", "--manifest-path", manifest, "--package", item.name, "--", "--list", "--format", "terse"];
      add((extra) => run("cargo", [...doc, ...extra]));
    }
    part.steps = rustSteps(tested);
    return part;
  });
}

function targetKey(target) {
  return `${target.kind.join(",")}:${target.name}`;
}

function listed(output) {
  return output.split("\n").filter((line) => /: test\r?$/.test(line)).length;
}

/** steps![...] 的步骤数，包含其他平台的步骤。 */
function rustSteps(targets) {
  const files = new Set(targets.flatMap((target) => rustFiles(path.dirname(target.src_path))));
  let total = 0;
  for (const file of files) {
    for (const [, body] of readFileSync(file, "utf8").matchAll(/\bsteps!\s*\[([\s\S]*?)\];/g)) {
      total += body.replace(/\/\/.*$/gm, "").replace(/#\[.*\]/g, "").split(",").filter((entry) => entry.trim()).length;
    }
  }
  return total;
}

function rustFiles(directory) {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".rs"))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

/* ----------------------------- 远端组件 v1（Python） ---------------------------- */

const PYTHON_TESTS = "tests/remote-agent";
/** 只收集不执行。载入失败时 unittest 会放入一个占位用例，这里按错误处理。 */
const PYTHON_COLLECT = `
import json, sys, unittest
loader = unittest.TestLoader()
def flatten(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from flatten(item)
        else:
            yield item
tests = list(flatten(loader.discover(sys.argv[1])))
def skipped(test):
    method = getattr(test, test._testMethodName, None)
    return getattr(type(test), "__unittest_skip__", False) or getattr(method, "__unittest_skip__", False)
print(json.dumps({"count": len(tests), "skipped": sum(map(bool, map(skipped, tests))), "errors": loader.errors}))
`;

function pythonPart(name) {
  const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
  const { count, skipped, errors } = JSON.parse(run(python, ["-B", "-c", PYTHON_COLLECT, PYTHON_TESTS]));
  for (const error of errors) problems.push(`${name}：载入失败：${error.trim().split("\n").at(-1)}`);
  let steps = 0;
  for (const file of readdirSync(path.join(root, PYTHON_TESTS)).filter((entry) => entry.endsWith(".py"))) {
    for (const [, body] of readFileSync(path.join(root, PYTHON_TESTS, file), "utf8").matchAll(/self\.run_steps\(([^)]*)\)/g)) {
      steps += body.split(",").filter((entry) => entry.trim()).length;
    }
  }
  return { name, count, skipped, steps };
}

/* ----------------------------------- 汇总 ---------------------------------- */

const parts = [];
async function collect(name, read) {
  try {
    parts.push(...await read());
  } catch (error) {
    problems.push(`${name}：读取失败：${error.message}`);
  }
}

for (const [name, config] of VITEST_PARTS) await collect(name, async () => [await vitestPart(name, config)]);
await collect("Rust", async () => {
  const found = workspaces();
  for (const workspace of found) await collect(path.relative(root, workspace.manifest), async () => rustParts(workspace));
  return [];
});

const legacyAgent = "远端组件 v1（Python）";
await collect(legacyAgent, async () => [pythonPart(legacyAgent)]);

for (const part of parts) {
  if (part.count === 0 && !part.none) problems.push(`${part.name}：没有任何用例`);
}
const total = parts.reduce((sum, part) => sum + part.count, 0);
if (total >= LIMIT) problems.push(`总数 ${total}，必须少于 ${LIMIT}`);

console.log(`测试总数（${process.platform} ${process.arch}）`);
for (const part of parts) {
  const notes = [part.skipped > 0 && `含跳过或忽略 ${part.skipped}`, part.count === 0 && part.none && `无测试：${part.none}`].filter(Boolean);
  console.log(`  ${part.name}：${part.count}${notes.length > 0 ? `（${notes.join("，")}）` : ""}`);
}
console.log(`  合计：${total}，上限 ${LIMIT - 1}`);
console.log("步骤数（源码静态统计，仅供参考，不计入总数）");
console.log(`  ${parts.map((part) => `${part.name} ${part.steps}`).join("，")}`);
if (problems.length > 0) console.error(`\n未通过：\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
// Vitest 关闭后仍可能留有句柄，这里直接结束。
process.exit(problems.length > 0 ? 1 : 0);
