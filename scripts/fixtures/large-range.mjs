#!/usr/bin/env node
// 超大区间夹具：用 git fast-import 一次性构造「起点标签 → 大量提交 → 终点标签」的仓库，
// 供变更日志导出与区间文件分页的流式路径验证（Rust 测试 large_range / 流式回归）。
//
// 用法：
//   node scripts/fixtures/large-range.mjs --out <空目录> [--commits 100000] [--files 1000000]
//
// 结构：
//   - 起点提交（README.md）打轻量标签 range-base；
//   - 其后 <commits> 个提交，每个新增 <files>/<commits> 个文件（files/<d1>/<d2>/<n>.txt，每层 ≤ 100 项，
//     避免单个大树对象在每个提交里重写）；文件内容复用少量 blob，仓库体积与提交数基本线性、很小；
//   - 提交说明按 Conventional Commits 类型轮换（含破坏性变更与普通说明），便于验证分组；
//   - 最后一个提交打轻量标签 range-head，分支为 main。
// 完成后在 stdout 输出一行 JSON：{ repo, base, head, commits, files }。
// 只用 Git 自身（参数数组、无 shell），不访问网络。
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SUBJECTS = [
  "feat: add range item",
  "fix(core): repair range item",
  "docs: describe range item",
  "chore: tidy range item",
  "perf: speed up range item",
  "plain change to range item",
  "feat(api)!: replace range item",
  "refactor: reshape range item",
];

const BLOBS = 8;
const AUTHOR = "Twiglane Fixture <fixture@twiglane.invalid>";
const START_TIME = 1_700_000_000;

export function filePath(index) {
  const d1 = String(Math.floor(index / 10_000)).padStart(3, "0");
  const d2 = String(Math.floor(index / 100) % 100).padStart(2, "0");
  return `files/${d1}/${d2}/${String(index).padStart(7, "0")}.txt`;
}

export function parseArgs(argv) {
  const options = { out: "", commits: 100_000, files: 1_000_000 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--out") options.out = value ?? "";
    else if (arg === "--commits") options.commits = Number(value);
    else if (arg === "--files") options.files = Number(value);
    else throw new Error(`未知参数：${arg}`);
    index += 1;
  }
  if (!options.out) throw new Error("需要 --out <空目录>");
  if (!Number.isInteger(options.commits) || options.commits < 1) throw new Error("--commits 必须是正整数");
  if (!Number.isInteger(options.files) || options.files < options.commits || options.files % options.commits !== 0) {
    throw new Error("--files 必须是 --commits 的整数倍");
  }
  return options;
}

function run(cwd, args, input) {
  return new Promise((resolve, reject) => {
    // 没有输入的命令（init、rev-parse）不接 stdin 管道：它们不读 stdin，进程先退出时
    // 再向已关闭的管道写空输入会抛未捕获的 EPIPE，把真正的结果盖掉。
    const piped = input !== undefined && input !== null;
    const child = spawn("git", args, { cwd, stdio: [piped ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(Buffer.concat(err).toString() || `git ${args.join(" ")} 失败`));
      else resolve(Buffer.concat(out).toString().trim());
    });
    if (piped) {
      // 命令提前退出时写 stdin 会报 EPIPE：失败原因在它的 stderr 里，由 close 统一报出。
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

function data(text) {
  return `data ${Buffer.byteLength(text)}\n${text}\n`;
}

async function streamImport(repo, { commits, files }) {
  const child = spawn("git", ["fast-import", "--quiet", "--done"], {
    cwd: repo,
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  // 只记录退出结果，不在这里 reject：写入侧先失败时，要等 fast-import 退出后把它自己的
  // stderr、退出码和信号一起报出来，否则只剩一条与原因无关的 EPIPE。
  let exit = null;
  const finished = new Promise((resolve) => {
    child.on("error", (error) => {
      exit = { spawnError: error };
      resolve();
    });
    child.on("close", (code, signal) => {
      exit = { code, signal };
      resolve();
    });
  });
  // fast-import 提前退出后 stdin 会报 EPIPE：接住它，不让 Node 直接抛未捕获异常。
  let stdinError = null;
  child.stdin.on("error", (error) => {
    stdinError = error;
  });
  let pending = "";
  const flush = async (force) => {
    if (!force && pending.length < 1 << 20) return;
    const chunk = pending;
    pending = "";
    if (exit || stdinError) return;
    // 背压时等 drain；进程已退出就等它的 close，避免永远挂住。
    if (!child.stdin.write(chunk)) await Promise.race([new Promise((resolve) => child.stdin.once("drain", resolve)), finished]);
  };
  for (let blob = 1; blob <= BLOBS; blob += 1) {
    pending += `blob\nmark :${blob}\n${data(`range fixture blob ${blob}\n`.repeat(blob))}`;
  }
  const baseMark = BLOBS + 1;
  const headMark = BLOBS + 2;
  pending += `commit refs/heads/main\nmark :${baseMark}\n`;
  pending += `author ${AUTHOR} ${START_TIME} +0000\ncommitter ${AUTHOR} ${START_TIME} +0000\n`;
  pending += data("chore: range base");
  pending += `M 100644 :1 README.md\n\n`;
  pending += `reset refs/tags/range-base\nfrom :${baseMark}\n\n`;
  const perCommit = files / commits;
  let fileIndex = 0;
  for (let commit = 0; commit < commits; commit += 1) {
    const time = START_TIME + commit + 1;
    pending += "commit refs/heads/main\n";
    if (commit === commits - 1) pending += `mark :${headMark}\n`;
    pending += `author ${AUTHOR} ${time} +0000\ncommitter ${AUTHOR} ${time} +0000\n`;
    pending += data(`${SUBJECTS[commit % SUBJECTS.length]} ${commit}`);
    for (let file = 0; file < perCommit; file += 1) {
      pending += `M 100644 :${(fileIndex % BLOBS) + 1} ${filePath(fileIndex)}\n`;
      fileIndex += 1;
    }
    pending += "\n";
    await flush(false);
  }
  pending += `reset refs/tags/range-head\nfrom :${headMark}\n\ndone\n`;
  await flush(true);
  child.stdin.end();
  await finished;
  if (exit?.spawnError) throw exit.spawnError;
  if (stdinError || exit?.code !== 0) {
    const detail = stderr.trim() || "（fast-import 没有输出 stderr）";
    throw new Error(
      `fast-import 失败（退出码 ${exit?.code ?? "未知"}，信号 ${exit?.signal ?? "无"}，stdin ${stdinError?.code ?? "正常"}）：${detail}`,
    );
  }
}

export async function createLargeRange(options) {
  const repo = path.resolve(options.out);
  mkdirSync(repo, { recursive: true });
  if (readdirSync(repo).length > 0) throw new Error(`目录不是空的：${repo}`);
  await run(repo, ["init", "-q", "-b", "main"]);
  await streamImport(repo, options);
  // fast-import 不更新工作区：检出终点仅为了让 status 干净；超大规模时跳过以免写出百万文件。
  const base = await run(repo, ["rev-parse", "range-base^{commit}"]);
  const head = await run(repo, ["rev-parse", "range-head^{commit}"]);
  return { repo, base, head, commits: options.commits, files: options.files };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const result = await createLargeRange(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
