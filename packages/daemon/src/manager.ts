import {
  type AgentAdapter,
  type AgentKind,
  createSlots,
  type ExecutorMark,
  type ExpectedRun,
  executeRun,
  type OrchestratorEvent,
  type PrepareOptions,
  planRerun,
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

/** 閉じられなかった実行を閉じ直す間隔 (ミリ秒)。最初の間隔から倍に延ばし、上限で止める */
export const DEFAULT_RECLOSE_MS = 1000;
const MAX_RECLOSE_MS = 30_000;

/** 閉じ直した実行の、終わっていない試行に入れる説明。結果を記録できなかったので、止められなかったプロセスの記録も失っている */
const UNRECORDED = "実行の終わりを記録できなかったため、プロセスを止め終えたかどうかの記録がありません";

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
  /** 閉じられなかった実行を、最初に閉じ直すまでの時間 (ミリ秒) */
  recloseMs?: number;
}

/** 動かし終えたのに、記録を閉じられなかった実行 */
interface UnclosedRun {
  runId: string;
  expect: ExpectedRun;
  /** 止めるよう求められたか */
  cancelling: boolean;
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

type StartOptions = Pick<PrepareOptions, "taskFile" | "runId" | "submission" | "baseCommit" | "rerunOf">;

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
  /** DB が使えずに閉じられなかった実行。閉じられるまで、間隔を空けて閉じ直す */
  private readonly left = new Set<UnclosedRun>();
  private recloseTimer: ReturnType<typeof setTimeout> | undefined;
  private recloseDelay: number;

  constructor(opts: RunManagerOptions) {
    this.opts = opts;
    this.recloseDelay = opts.recloseMs ?? DEFAULT_RECLOSE_MS;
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
    return this.register(opts.submission, () => this.start(config, opts));
  }

  /**
   * 終わった実行を、記録に残した設定でもう一度動かす (planRerun)。tasks を省略すると全部。できなければ RerunError。
   * submission の扱いは submit と同じ。送り直しには、元の実行をいまも再実行できるかによらず、前の実行 ID を返す
   */
  async rerun(
    runId: string,
    opts: { tasks?: readonly string[]; submission?: Submission } = {},
  ): Promise<Submitted> {
    const { submission } = opts;
    return this.register(submission, async () => {
      const { config, ...plan } = await planRerun(this.opts.store, this.repo, runId, opts.tasks);
      return this.start(config, { ...plan, ...(submission ? { submission } : {}) });
    });
  }

  /** start で実行を登録して動かし始める。同じ key の登録がもうあるか、いま行っていれば、start を呼ばずにその結果を返す */
  private async register(
    submission: Submission | undefined,
    start: () => Promise<string>,
  ): Promise<Submitted> {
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
    const step = start().then(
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

  private async start(config: RunConfig, opts: StartOptions): Promise<string> {
    const repo = await repoRoot(config.repo);
    if (repo !== this.repo) throw new RepoMismatchError(this.repo, repo);
    if (this.closing) throw new DaemonClosedError();
    const { store } = this.opts;
    // 照合したリポジトリを実行先に固定する (config.repo を解決し直さない)
    const prepared = await prepareRun(
      { ...config, repo },
      {
        ...opts,
        store,
        ...(this.opts.executor ? { executor: this.opts.executor } : {}),
      },
    );
    const { runId } = prepared;
    // 動かし始める権利を取れたか (取れると run.started が届く) と、終わりを記録できたか (記録できると run.finished が届く)
    let claimed = false;
    let finished = false;
    const controller = new AbortController();
    // 登録している間に停止が始まっていたら、動かさずに閉じる (タスクは interrupted になる)
    const late = this.closing;
    if (late) controller.abort();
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
      onEvent: (e) => {
        if (e.type === "run.finished") finished = true;
        if (e.type !== "run.started") return this.opts.onEvent?.(e);
        claimed = true;
        this.notify(runId, e);
        // 始まる前から止めていたことは、始まりのあとに知らせる
        if (late) this.notify(runId, { type: "run.cancelling", runId, at: now() });
      },
      // イベントの通知が失敗しても実行は続く。失敗はその実行のエラーとして伝える
      onEventError: (e: unknown) => this.reportError(runId, e),
      ...(this.opts.adapters ? { adapters: this.opts.adapters } : {}),
      ...(this.opts.killGraceMs !== undefined ? { killGraceMs: this.opts.killGraceMs } : {}),
    })
      .catch((e: unknown) => {
        const cancelling = controller.signal.aborted;
        // 残りのタスクを始めないように止め、記録が running のまま残らないように閉じる
        controller.abort();
        this.reportError(runId, e);
        // ほかの呼び出しがすでに動かしている実行は、こちらで閉じない。終わりを記録できていれば、閉じることもない
        if (e instanceof RunAlreadyStartedError || finished) return undefined;
        const run = {
          runId,
          expect: { startedAt: prepared.startedAt, pid: process.pid, claimed },
          cancelling,
        };
        try {
          this.close(run);
        } catch (closeError) {
          this.reportError(runId, closeError);
          this.left.add(run);
          this.scheduleReclose();
        }
        return undefined;
      })
      .then((record) => {
        this.runs.delete(runId);
        settle(record);
      });
    return runId;
  }

  /**
   * 動かし終えた実行の記録を閉じ、終わりを通知する。DB が使えなければ例外を投げる。
   * 登録した時刻と pid、動かし始められていたかが同じ記録だけを閉じる。閉じるまでの間に、同じ ID で登録し直された実行や、
   * こちらが動かし始めるのに失敗したあとで、ほかの呼び出しが動かし始めた実行 (claimed が変わる) は閉じない
   */
  private close({ runId, expect }: UnclosedRun, wait = true): void {
    const { store } = this.opts;
    let status: RunRecord["status"] = "interrupted";
    // 動かし始めていなければ、プロセスは起動していない。そうでなければ、結果を記録できていないので、残ったものがないとは言えない
    const doubt = expect.claimed ? { recovered: true, unstopped: UNRECORDED } : {};
    if (!store.closeRun(runId, now(), { expect, wait, ...doubt })) {
      const run = store.getRun(runId);
      if (run?.startedAt !== expect.startedAt || run.pid !== expect.pid) return;
      if (run.status === "running") {
        this.reportError(runId, new Error("ほかの呼び出しが動かし始めた実行なので、記録は閉じません"));
        return;
      }
      // ほかが閉じていた (kantoku close など)。イベントはまだ誰も送っていないので、記録の状態で送る
      status = run.status;
    }
    this.notify(runId, { type: "run.finished", runId, status, at: now() });
  }

  /** 閉じられなかった実行を、しばらくしてから閉じ直す。停止を始めたら行わない (shutdown が最後に 1 度だけ行う) */
  private scheduleReclose(): void {
    if (this.recloseTimer !== undefined || this.closing || !this.left.size) return;
    this.recloseTimer = setTimeout(() => {
      this.recloseTimer = undefined;
      this.reclose();
    }, this.recloseDelay);
    // これだけのために、プロセスを終わらせずにおくことはしない
    this.recloseTimer.unref();
    this.recloseDelay = Math.min(this.recloseDelay * 2, MAX_RECLOSE_MS);
  }

  /**
   * 閉じられなかった実行を、1 度ずつ閉じ直す。ロックは待たない (待つ間、daemon 全体が止まるため)。
   * また失敗したら、間隔を延ばしてやり直す。最初の失敗は伝えてあるので、繰り返しては伝えない
   */
  private reclose(): void {
    for (const run of [...this.left]) {
      try {
        this.close(run, false);
        this.left.delete(run);
      } catch {
        // まだ使えない
      }
    }
    if (!this.left.size) this.recloseDelay = this.opts.recloseMs ?? DEFAULT_RECLOSE_MS;
    this.scheduleReclose();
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

  /**
   * 実行を止める。動いていなければ false。
   * 動かし終えて、記録を閉じられずにいる実行なら、すぐに閉じ直してみる (だめでも、あとで閉じ直すので true)
   */
  cancel(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run) {
      const unclosed = [...this.left].find((r) => r.runId === runId);
      if (!unclosed) return false;
      if (!unclosed.cancelling) {
        unclosed.cancelling = true;
        this.notify(runId, { type: "run.cancelling", runId, at: now() });
      }
      this.reclose();
      return true;
    }
    this.stop(runId, run);
    return true;
  }

  /** 動いている実行を止め始め、そのことを知らせる。何度呼んでも、知らせるのは 1 度だけ */
  private stop(runId: string, { controller }: ActiveRun): void {
    if (controller.signal.aborted) return;
    controller.abort();
    this.notify(runId, { type: "run.cancelling", runId, at: now() });
  }

  /** この daemon が、その実行を止めている途中か (取り消しか、停止のため)。終わっていれば false */
  cancelling(runId: string): boolean {
    const run = this.runs.get(runId);
    if (run) return run.controller.signal.aborted;
    return [...this.left].some((r) => r.runId === runId && r.cancelling);
  }

  /** この daemon が、その実行をいま動かしているか。動かし終えて、記録を閉じられずにいるものも含む (run.finished はこれから届く) */
  manages(runId: string): boolean {
    return this.runs.has(runId) || this.unclosed().includes(runId);
  }

  /** 動かし終えたのに、記録を閉じられずにいる実行の ID。shutdown のあとなら、閉じられないまま残ったもの */
  unclosed(): string[] {
    return [...this.left].map((r) => r.runId);
  }

  /** 動いている実行の ID */
  active(): string[] {
    return [...this.runs.keys()];
  }

  /** 実行が終わるのを待つ。動いていなければすぐ undefined */
  async wait(runId: string): Promise<RunRecord | undefined> {
    return this.runs.get(runId)?.done;
  }

  /** 新しい実行を断り、動いているものを止めて、終わるまで待つ。記録を閉じられなかった実行は unclosed で分かる */
  async shutdown(): Promise<void> {
    this.closing = true;
    // 登録の途中だったものは、登録が終わってから止める
    await Promise.allSettled([...this.preparing]);
    const runs = [...this.runs];
    for (const [runId, run] of runs) this.stop(runId, run);
    await Promise.all(runs.map(([, r]) => r.done));
    clearTimeout(this.recloseTimer);
    this.recloseTimer = undefined;
    // 閉じられずにいた実行を、最後にもう 1 度だけ閉じてみる。ロックを待つのは 1 度だけにする (実行の数だけ停止を遅らせない)
    let wait = true;
    for (const run of [...this.left]) {
      try {
        this.close(run, wait);
        this.left.delete(run);
      } catch {
        wait = false;
      }
    }
  }

  get closed(): boolean {
    return this.closing;
  }
}
