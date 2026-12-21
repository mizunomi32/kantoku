import {
  type AgentAdapter,
  type AgentKind,
  createSlots,
  executeRun,
  type OrchestratorEvent,
  prepareRun,
  RunAlreadyStartedError,
  type RunConfig,
  type RunRecord,
  repoRoot,
  type Store,
} from "@kantoku/core";

export class DaemonClosedError extends Error {
  constructor() {
    super("daemon は停止中のため、新しい実行を受け付けません");
    this.name = "DaemonClosedError";
  }
}

export class RepoMismatchError extends Error {
  constructor(expected: string, actual: string) {
    super(`この daemon は ${expected} の担当です。${actual} の実行は受け付けません`);
    this.name = "RepoMismatchError";
  }
}

export const DEFAULT_MAX_AGENTS = 3;

export interface RunManagerOptions {
  /** 担当するリポジトリ (repoRoot で正規化したもの) */
  repo: string;
  store: Store;
  /** 実行をまたいで同時に動かすエージェントの上限 */
  maxAgents?: number;
  onEvent?: (event: OrchestratorEvent) => void;
  /** 実行が想定外のエラーで終わったときに呼ぶ */
  onError?: (runId: string, error: unknown) => void;
  adapters?: Record<AgentKind, AgentAdapter>;
  killGraceMs?: number;
}

interface ActiveRun {
  controller: AbortController;
  done: Promise<RunRecord | undefined>;
}

const now = () => new Date().toISOString();

/** daemon の中で実行を管理する。実行はバックグラウンドで動かし、ID をすぐ返す */
export class RunManager {
  readonly repo: string;
  readonly maxAgents: number;
  private readonly opts: RunManagerOptions;
  private readonly slots;
  private readonly runs = new Map<string, ActiveRun>();
  /** 登録している途中の submit。停止のときに待つ */
  private readonly preparing = new Set<Promise<unknown>>();
  private closing = false;

  constructor(opts: RunManagerOptions) {
    this.opts = opts;
    this.repo = opts.repo;
    this.maxAgents = opts.maxAgents ?? DEFAULT_MAX_AGENTS;
    this.slots = createSlots(this.maxAgents);
  }

  /** 実行を登録し、裏で動かし始める。登録できた時点で実行 ID を返す */
  async submit(config: RunConfig, opts: { taskFile: string; runId?: string }): Promise<{ runId: string }> {
    if (this.closing) throw new DaemonClosedError();
    // 登録から runs への追加までを 1 つにまとめ、停止のときはこれが終わるのを待つ
    const step = this.start(config, opts);
    this.preparing.add(step);
    try {
      return { runId: await step };
    } finally {
      this.preparing.delete(step);
    }
  }

  private async start(config: RunConfig, opts: { taskFile: string; runId?: string }): Promise<string> {
    const repo = await repoRoot(config.repo);
    if (repo !== this.repo) throw new RepoMismatchError(this.repo, repo);
    if (this.closing) throw new DaemonClosedError();
    const { store } = this.opts;
    const prepared = await prepareRun(config, {
      taskFile: opts.taskFile,
      store,
      ...(opts.runId ? { runId: opts.runId } : {}),
    });
    const { runId } = prepared;
    const controller = new AbortController();
    // 登録している間に停止が始まっていたら、動かさずに閉じる (タスクは interrupted になる)
    if (this.closing) controller.abort();

    const done = executeRun(prepared, {
      store,
      signal: controller.signal,
      slots: this.slots,
      ...(this.opts.onEvent ? { onEvent: this.opts.onEvent } : {}),
      // イベントの通知が失敗しても実行は続く。失敗はその実行のエラーとして伝える
      onEventError: (e: unknown) => this.opts.onError?.(runId, e),
      ...(this.opts.adapters ? { adapters: this.opts.adapters } : {}),
      ...(this.opts.killGraceMs !== undefined ? { killGraceMs: this.opts.killGraceMs } : {}),
    })
      .catch((e: unknown) => {
        // 残りのタスクを始めないように止め、記録が running のまま残らないように閉じる
        controller.abort();
        this.opts.onError?.(runId, e);
        // ほかの呼び出しがすでに動かしている実行は、こちらで閉じない
        if (e instanceof RunAlreadyStartedError) return undefined;
        try {
          if (store.closeRun(runId, now())) {
            this.opts.onEvent?.({ type: "run.finished", runId, status: "interrupted", at: now() });
          }
        } catch (closeError) {
          this.opts.onError?.(runId, closeError);
        }
        return undefined;
      })
      .finally(() => this.runs.delete(runId));
    this.runs.set(runId, { controller, done });
    return runId;
  }

  /** 実行を止める。動いていなければ false */
  cancel(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  /** 動いている実行の ID */
  active(): string[] {
    return [...this.runs.keys()];
  }

  /** 実行が終わるのを待つ。動いていなければすぐ undefined */
  async wait(runId: string): Promise<RunRecord | undefined> {
    return this.runs.get(runId)?.done;
  }

  /** 新しい実行を断り、動いているものを止めて、終わるまで待つ */
  async shutdown(): Promise<void> {
    this.closing = true;
    // 登録の途中だったものは、登録が終わってから止める
    await Promise.allSettled([...this.preparing]);
    const runs = [...this.runs.values()];
    for (const run of runs) run.controller.abort();
    await Promise.all(runs.map((r) => r.done));
  }

  get closed(): boolean {
    return this.closing;
  }
}
