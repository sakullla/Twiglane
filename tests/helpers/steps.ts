import { act, cleanup } from "@testing-library/svelte";
import { onTestFinished, TestRunner } from "vitest";

/** 一个步骤：名称说明输入或操作，失败时会写进报告。timeout 为毫秒，只给原本就需要更长时间的步骤设置。 */
export type Step = readonly [name: string, run: () => unknown, timeout?: number];

/** 单个步骤的默认上限，与 Vitest 默认的单项上限相同。用例自身的上限按步骤数设置：`it(名称, …, 步骤数 * STEP_TIMEOUT)`。 */
export const STEP_TIMEOUT = 5_000;

// 步骤可能启用假定时器，这里先留住真实的。
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

type Suite = Parameters<typeof TestRunner.getSuiteHooks>[0];
type Cleanup = () => unknown;

/**
 * 在一个用例里依次执行同一流程的多个步骤。
 *
 * 步骤之间的重置与两个真实用例之间相同：执行当前用例所在各层 describe 与文件登记的 afterEach，
 * 卸载组件，再执行 beforeEach。第一步之前与最后一步（或失败的一步）之后由 Vitest 自己执行。
 * 任何一步失败都会立即结束用例，错误信息前加上步骤名，堆栈与断言差异保持原样。
 *
 * onTestFinished 与 Vitest 首次执行 beforeEach 时返回的清理函数，要到整个用例结束才执行；
 * 步骤之间需要重置的状态请放在 afterEach。
 */
export async function runSteps(steps: readonly Step[]): Promise<void> {
  const test = TestRunner.getCurrentTest();
  if (!test) throw new Error("runSteps 只能在用例内调用");
  if (steps.length === 0) throw new Error("runSteps 至少需要一个步骤");

  // 由内到外的 describe，最后是文件本身。
  const suites: Suite[] = [];
  for (let suite: Suite | undefined = test.suite ?? test.file; suite; suite = "filepath" in suite ? undefined : (suite.suite ?? suite.file)) {
    suites.push(suite);
  }
  let cleanups: Cleanup[] = [];
  const runCleanups = async () => {
    const pending = cleanups.reverse();
    cleanups = [];
    for (const run of pending) await run();
  };
  onTestFinished(runCleanups);

  const reset = async () => {
    for (const suite of suites) {
      for (const hook of [...TestRunner.getSuiteHooks(suite).afterEach].reverse()) await hook(test.context, suite);
    }
    await runCleanups();
    await act();
    cleanup();
    // 两个真实用例之间会让出事件循环，未结束的收尾回调在这里落定。
    await new Promise<void>((resolve) => { realSetTimeout(resolve, 0); });
  };
  const prepare = async () => {
    for (const suite of [...suites].reverse()) {
      for (const hook of TestRunner.getSuiteHooks(suite).beforeEach) {
        const result: unknown = await hook(test.context, suite);
        if (typeof result === "function") cleanups.push(result as Cleanup);
      }
    }
  };

  for (const [index, [name, run, timeout]] of steps.entries()) {
    if (index > 0) {
      await labelled(`步骤「${steps[index - 1][0]}」的收尾`, reset);
      await labelled(`步骤「${name}」的准备`, prepare);
    }
    await labelled(`步骤「${name}」`, () => withTimeout(run, timeout));
  }
}

async function withTimeout(run: () => unknown, timeout = STEP_TIMEOUT): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => run())(),
      new Promise((_, reject) => {
        timer = realSetTimeout(() => reject(new Error(`超过 ${timeout} 毫秒仍未完成`)), timeout);
      }),
    ]);
  } finally {
    realClearTimeout(timer);
  }
}

async function labelled(label: string, run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof Error)) throw new Error(`${label}：${describeValue(error)}`, { cause: error });
    const { message, stack } = error;
    error.message = `${label}：${message}`;
    // 部分错误（如 findBy 超时）的堆栈里没有完整信息，这时把带步骤名的信息放到堆栈最前面。
    if (stack) error.stack = message && stack.includes(message) ? stack.replace(message, () => error.message) : `${error.name}: ${error.message}\n${stack}`;
    throw error;
  }
}

function describeValue(value: unknown): string {
  try {
    return typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return String(value);
  }
}
