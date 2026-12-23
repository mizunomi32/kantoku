import {
  type AgentAdapter,
  type AgentKind,
  createSlots,
  type ExecutorMark,
  executeRun,
  type OrchestratorEvent,
  prepareRun,
  RunAlreadyStartedError,
  type RunConfig,
  type RunRecord,
  repoRoot,
  type Store,
  type Submission,
  SubmissionExistsError,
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

/** 同じ Idempotency-Key が、違う内容の投入に使われた */
export class SubmissionConflictError extends Error {
  constructor(runId?: string) {
    super(
      `同じ Idempotency-Key が、違う内容の投入${runId ? ` (実行 ${runId})` : ""} に使われています。新しい投入には、新しいキーを付けてください`,
    );
    this.name = "SubmissionConflictError";
  }
}

export const DEFAULT_MAX_AGENTS = 3;

export interface RunManagerOptions {
  /** 担当するリポジトリ (repoRoot で正規化したもの) */
  repo: string;
  store: Store;
  /** 実行をまたいで同時に動かすエージェントの上限 */
  maxAgents?: number;
  onEvent?: (event: OrchestratorEvent) => unknown;
  /** 実行が想定外のエラーで終わったときに呼ぶ */
  onError?: (runId: string, error: unknown) => unknown;
  adapters?: Record<AgentKind, AgentAdapter>;
  killGraceMs?: number;
  /** 実行の記録に入れる、このプロセスを見分ける値 */
  executor?: ExecutorMark;
}

interface ActiveRun {
  controller: AbortController;
  done: Promise<RunRecord | undefined>;
}

const now = () => new Date().toISOString();

/** 前の投入と内容が同じなら、その実行 ID を返す */
function replay(existing: { runId: string; digest: string }, submission: Submission) {
  if (existing.digest !== submission.digest) throw new SubmissionConflictError(existing.runId);
  return { runId: existing.runId, replayed: true };
}

type Submitted = { runId: string; replayed?: boolean };

/** daemon の中で実行を管理する。実行はバックグラウンドで動かし、ID をすぐ返す */
export class RunManager {
  readonly repo: string;
  readonly maxAgents: number;
  private readonly opts: RunManagerOptions;
  private readonly slots;
  private readonly runs = new Map<string, ActiveRun>();
  /** 登録している途中の submit。停止のときに待つ */
  private readonly preparing = new Set<Promise<unknown>>();
  /** 登録している途中の投入のうち、Idempotency-Key の付いたもの。同じキーの投入は、この結果を待つ */
  private readonly submitting = new Map<string, { digest: string; step: Promise<Submitted> }>();
  private closing = false;

  constructor(opts: RunManagerOptions) {
    this.opts = opts;
    this.repo = opts.repo;
    this.maxAgents = opts.maxAgents ?? DEFAULT_MAX_AGENTS;
    this.slots = createSlots(this.maxAgents);
  }

  /**
   * 実行を登録し、裏で動かし始める。登録できた時点で実行 ID を返す。
   * submission の key が前の投入と同じなら、新しく登録せずに前の実行 ID を返す (replayed: true)。
   * 内容 (digest) が違えば SubmissionConflictError
   */
  async submit(
    config: RunConfig,
    opts: { taskFile: string; runId?: string; submission?: Submission },
  ): Promise<Submitted> {
    const { submission } = opts;
    if (submission) {
      // 停止中かどうかより先に確かめる。応答を受け取れなかった相手が送り直したときに、もう登録されていることを伝えられる
      const current = this.submitting.get(submission.key);
      if (current) {
        if (current.digest !== submission.digest) throw new SubmissionConflictError();
        return { runId: (await current.step).runId, replayed: true };
      }
      const existing = this.opts.store.findSubmission(submission.key);
      if (existing) return replay(existing, submission);
    }
    if (this.closing) throw new DaemonClosedError();
    // 登録から runs への追加までを 1 つにまとめ、停止のときはこれが終わるのを待つ
    const step = this.start(config, opts).then(
      (runId): Submitted => ({ runId }),
      (e: unknown) => {
        // 同じ DB を使うほかのプロセスが、先に同じキーで登録していた。この結果を待っている投入にも同じものを返す
        if (submission && e instanceof SubmissionExistsError) return replay(e, submission);
        throw e;
      },
    );
    this.preparing.add(step);
    // 上の確認からここまで待ち合わせがないので、同じキーの投入が 2 つともここに来ることはない
    if (submission) this.submitting.set(submission.key, { digest: submission.digest, step });
    try {
      return await step;
    } finally {
      this.preparing.delete(step);
      if (submission) this.submitting.delete(submission.key);
    }
  }

  private async start(
    config: RunConfig,
    opts: { taskFile: string; runId?: string; submission?: Submission },
  ): Promise<string> {
    const repo = await repoRoot(config.repo);
    if (repo !== this.repo) throw new RepoMismatchError(this.repo, repo);
    if (this.closing) throw new DaemonClosedError();
    const { store } = this.opts;
    // 照合したリポジトリを実行先に固定する (config.repo を解決し直さない)
    const prepared = await prepareRun(
      { ...config, repo },
      {
        taskFile: opts.taskFile,
        store,
        ...(opts.runId ? { runId: opts.runId } : {}),
        ...(opts.submission ? { submission: opts.submission } : {}),
        ...(this.opts.executor ? { executor: this.opts.executor } : {}),
      },
    );
    const { runId } = prepared;
    const controller = new AbortController();
    // 登録している間に停止が始まっていたら、動かさずに閉じる (タスクは interrupted になる)
    if (this.closing) controller.abort();
    // executeRun は run.started を同期的に通知する。その通知から cancel や active() が効くよう、先に登録する
    // wait() も同じ通知から使えるよう、終わりを待つ Promise も先に作る
    let settle: (record: RunRecord | undefined) => void = () => {};
    const done = new Promise<RunRecord | undefined>((resolve) => {
      settle = resolve;
    });
    this.runs.set(runId, { controller, done });

    executeRun(prepared, {
      store,
      signal: controller.signal,
      slots: this.slots,
      ...(this.opts.onEvent ? { onEvent: this.opts.onEvent } : {}),
      // イベントの通知が失敗しても実行は続く。失敗はその実行のエラーとして伝える
      onEventError: (e: unknown) => this.reportError(runId, e),
      ...(this.opts.adapters ? { adapters: this.opts.adapters } : {}),
      ...(this.opts.killGraceMs !== undefined ? { killGraceMs: this.opts.killGraceMs } : {}),
    })
      .catch((e: unknown) => {
        // 残りのタスクを始めないように止め、記録が running のまま残らないように閉じる
        controller.abort();
        this.reportError(runId, e);
        // ほかの呼び出しがすでに動かしている実行は、こちらで閉じない
        if (e instanceof RunAlreadyStartedError) return undefined;
        try {
          if (store.closeRun(runId, now())) {
            this.notify(runId, { type: "run.finished", runId, status: "interrupted", at: now() });
          }
        } catch (closeError) {
          this.reportError(runId, closeError);
        }
        return undefined;
      })
      .then((record) => {
        this.runs.delete(runId);
        settle(record);
      });
    return runId;
  }

  /** onError を呼ぶ。通知先が投げても、返した Promise が拒否されても、終了処理や停止の待機を止めない */
  private reportError(runId: string, error: unknown): void {
    try {
      Promise.resolve(this.opts.onError?.(runId, error)).catch(() => {
        // 通知先の失敗は無視する
      });
    } catch {
      // 通知先の失敗は無視する
    }
  }

  /** onEvent を呼ぶ。同期の例外も非同期の拒否も、その実行のエラーとして伝える (完了は待たない) */
  private notify(runId: string, event: OrchestratorEvent): void {
    try {
      Promise.resolve(this.opts.onEvent?.(event)).catch((e: unknown) => this.reportError(runId, e));
    } catch (e) {
      this.reportError(runId, e);
    }
  }

  /** 実行を止める。動いていなければ false */
  cancel(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  /** この daemon が、その実行をいま動かしているか */
  manages(runId: string): boolean {
    return this.runs.has(runId);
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
