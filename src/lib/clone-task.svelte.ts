/** 仅含目标和进度。远程地址、凭据及 Git 原始输出不进入任务列表。 */
export interface CloneProgress {
  phase: "preparing" | "receiving" | "resolving" | "checkout" | "submodules" | "opening" | "checking" | "unsupported";
  percent: number | null;
  path: string | null;
  cancelling: boolean;
}

export interface ClonePort {
  cloneTaskProgress: (taskId: string) => Promise<CloneProgress | null>;
  cancelCloneTask: (taskId: string) => Promise<boolean>;
}

const stages: Record<CloneProgress["phase"], string> = {
  preparing: "准备克隆",
  receiving: "接收对象",
  resolving: "处理差异",
  checkout: "检出文件",
  submodules: "更新子模块",
  opening: "克隆已完成，正在打开",
  checking: "核对原任务",
  unsupported: "正在克隆",
};

type Outcome = "completed" | "cancelled" | "failed" | "openFailed" | "pending";

export class CloneTask {
  readonly started = performance.now();
  progress = $state.raw<CloneProgress | null>(null);
  outcome = $state<Outcome | null>(null);
  background = $state(false);
  cancelRequested = $state(false);
  cancelError = $state("");
  message = $state("");
  openKey = $state("");
  ended = $state<number | null>(null);
  check = $state<(() => void) | null>(null);
  #timer?: number;
  #sending = false;
  #accepted = false;
  #closed = false;

  constructor(
    readonly id: string,
    readonly host: string,
    readonly directory: string,
    private readonly port: ClonePort,
  ) {
    void this.poll();
  }

  get label() {
    if (this.outcome) return {
      completed: "克隆完成", cancelled: "已取消克隆", failed: "克隆失败",
      openFailed: "克隆已完成，打开失败", pending: "结果待核对",
    }[this.outcome];
    if (this.cancelRequested && !this.cancelError && this.progress?.phase !== "unsupported") return "正在取消，等待结果";
    return stages[this.progress?.phase ?? "preparing"];
  }

  get percent() {
    const value = this.progress?.percent;
    return !this.outcome && !this.cancelRequested && value != null && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
  }

  get canCancel() {
    return !this.outcome && this.progress?.phase !== "unsupported" && this.progress?.phase !== "opening"
      && (!this.cancelRequested || Boolean(this.cancelError));
  }

  async cancel() {
    if (!this.canCancel || this.#closed) return;
    this.cancelRequested = true;
    this.cancelError = "";
    await this.sendCancel();
  }

  private async sendCancel() {
    if (this.#sending || this.#accepted || this.#closed || this.cancelError) return;
    this.#sending = true;
    try {
      // 早于后端登记时会返回 false。仅在下一次确认原任务仍运行后重试。
      this.#accepted = await this.port.cancelCloneTask(this.id);
    } catch {
      if (!this.#closed) this.cancelError = "取消请求未确认，请重试。";
    } finally {
      this.#sending = false;
    }
  }

  private async poll() {
    try {
      const next = await this.port.cloneTaskProgress(this.id);
      if (this.#closed || !next) return;
      this.progress = next;
      if (next.cancelling) {
        this.#accepted = true;
        this.cancelRequested = true;
        this.cancelError = "";
      } else if (this.cancelRequested && next.phase !== "unsupported" && next.phase !== "opening") {
        await this.sendCancel();
      }
    } catch {
      // 暂时取不到进度不代表克隆结束。终态只由原始请求或其回执确定。
      if (!this.#closed && this.progress?.percent != null) this.progress = { ...this.progress, percent: null };
    } finally {
      if (!this.#closed) this.#timer = window.setTimeout(() => void this.poll(), 500);
    }
  }

  finish(outcome: Outcome, message = "", openKey = "") {
    if (this.#closed) return;
    this.stop();
    this.outcome = outcome;
    this.ended = performance.now();
    this.cancelError = "";
    this.message = message;
    this.openKey = openKey;
  }

  fail(code: string, message: string) {
    this.finish(code === "cancelled" ? "cancelled" : code === "clone_open" ? "openFailed" : "failed", message);
  }

  stop() {
    this.#closed = true;
    window.clearTimeout(this.#timer);
  }
}

export class CloneTasks {
  items = $state.raw<CloneTask[]>([]);
  visible = $derived(this.items.filter((task) => task.background));

  start(id: string, host: string, directory: string, port: ClonePort) {
    const task = new CloneTask(id, host, directory, port);
    this.items = [task, ...this.items];
    return task;
  }

  remove(task: CloneTask) {
    task.stop();
    this.items = this.items.filter((item) => item !== task);
  }

  dispose() {
    for (const item of this.items) item.stop();
    this.items = [];
  }
}
