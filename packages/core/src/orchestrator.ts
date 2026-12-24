import { randomBytes, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { type AgentAdapter, adapters as defaultAdapters } from "./agents.ts";
import { type SavedWork, TaskBranch } from "./branch.ts";
import type { AgentKind, RunConfig, TaskSpec } from "./config.ts";
import { addWorktree, type DiffStat, ensureExcluded, repoRoot, resolveCommit } from "./git.ts";
import { type ExecutorMark, ownExecutorMark } from "./identity.ts";
import {
  appendLog,
  cutLogReason,
  LOG_STALL_MS,
  type LogIssue,
  type LogSink,
  type OpenLog,
  OUTPUT_CUT_REASON,
  openLogFileInNewDir,
  type ProcessResult,
  runProcess,
} from "./process.ts";
import {
  type LogStatus,
  PID_SPAWNING,
  type RunRecord,
  Store,
  type Submission,
  type TaskStatus,
} from "./store.ts";
import { discardNewBranch, discardNewWorktree, placeTaken } from "./worktree.ts";

/** イベントの中身。送るときに runId と時刻を付ける */
export type OrchestratorEventData =
  | { type: "run.started"; taskCount: number; concurrency: number }
  | { type: "task.attempt"; taskId: string; attempt: number; agent: AgentKind }
  | { type: "task.verifying"; taskId: string; attempt: number }
  | { type: "task.retry"; taskId: string; attempt: number; reason: string }
  /**
   * 試行のログが最後までそろっていないと分かった (分かった時点で送る)。
   * incomplete (書き込みの失敗) はタスクの結果を変えない。cut (出力を読むのをやめた) の試行は error になる。
   * recordError は、このことを試行の記録に書けなかったときの理由。このときはプロセスを止め、試行を error にする
   */
  | {
      type: "task.log";
      taskId: string;
      attempt: number;
      kind: LogKind;
      state: LogIssue["state"];
      reason: string;
      recordError?: string;
    }
  | { type: "task.finished"; taskId: string; status: TaskStatus; diff?: DiffStat; error?: string }
  /** 実行を止め始めた (取り消しか、daemon の停止)。daemon だけが送る。終わりは、このあとの run.finished で分かる */
  | { type: "run.cancelling" }
  | { type: "run.finished"; status: RunRecord["status"] };

export type OrchestratorEvent = OrchestratorEventData & {
  /** 複数の実行を同時に流しても区別できるように、すべてのイベントに付ける */
  runId: string;
  /** ISO 8601 の時刻 */
  at: string;
};

/**
 * エージェントを動かす枠。実行をまたいで同時に動くエージェントの数を制限するのに使う。
 * acquire は枠が空くまで待ち、解放する関数を返す。signal で中断されたら undefined を返す
 */
export interface Slots {
  acquire(signal?: AbortSignal): Promise<(() => void) | undefined>;
}

/** 同時に limit 個までの枠を、待った順に渡す */
export function createSlots(limit: number): Slots & { readonly active: number; readonly waiting: number } {
  if (!(Number.isInteger(limit) && limit > 0))
    throw new RangeError(`枠の数は 1 以上の整数にしてください: ${limit}`);
  let active = 0;
  const waiters: (() => void)[] = [];
  const releaser = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiters.shift();
      // 待っている人がいれば、枠をそのまま引き継ぐ
      if (next) next();
      else active--;
    };
  };
  return {
    get active() {
      return active;
    },
    get waiting() {
      return waiters.length;
    },
    acquire(signal) {
      if (signal?.aborted) return Promise.resolve(undefined);
      if (active < limit) {
        active++;
        return Promise.resolve(releaser());
      }
      return new Promise((resolve) => {
        const grant = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(releaser());
        };
        const onAbort = () => {
          const i = waiters.indexOf(grant);
          if (i >= 0) waiters.splice(i, 1);
          resolve(undefined);
        };
        waiters.push(grant);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

export interface PrepareOptions {
  /** 記録に残すタスクファイルのパス */
  taskFile: string;
  runId?: string;
  store: Store;
  /** 呼び出し側で解決済みのベースのコミット。渡すと、ベースを解決し直さずにこれを使う */
  baseCommit?: string;
  /** 投入ごとの印。同じ key の実行がもうあれば、登録せずに SubmissionExistsError を投げる */
  submission?: Submission;
  /** 再実行なら、元の実行の ID */
  rerunOf?: string;
  /** 実行の記録に入れる、このプロセスを見分ける値。省略すると、いまのプロセスから読む (daemon は daemon.lock の ID も入れる) */
  executor?: ExecutorMark;
}

export interface ExecuteOptions {
  store: Store;
  /** abort すると、実行中のエージェントを止め、残りのタスクを interrupted にする */
  signal?: AbortSignal;
  /**
   * イベントを受け取る。通知は観察のためのもので、ここで例外が出ても実行には影響させない
   * (onEventError に渡して続ける)
   */
  // 戻り値は void でなく unknown にする。void | Promise<void> だと、値を返す同期の関数を渡せなくなる
  onEvent?: (event: OrchestratorEvent) => unknown;
  /** onEvent が例外を出したとき、または返した Promise が拒否されたときに呼ばれる。戻り値は待たない */
  onEventError?: (error: unknown, event: OrchestratorEvent) => unknown;
  /** 実行をまたいで共有する枠。指定すると config.concurrency に加えてこれでも制限する */
  slots?: Slots;
  /** テスト用にアダプターを差し替える */
  adapters?: Record<AgentKind, AgentAdapter>;
  /** SIGTERM から SIGKILL までの猶予 */
  killGraceMs?: number;
  /** ログの書き出し先を開く。テストで書き込みの失敗を起こすのに使う */
  openLog?: OpenLog;
  /** プロセスが動いている間、進まないログをあきらめるまでの時間 (runProcess に渡す) */
  logStallMs?: number;
}

export interface RunOptions extends Omit<PrepareOptions, "store">, Omit<ExecuteOptions, "store"> {
  /** 状態の保存先。省略するとリポジトリの .kantoku/kantoku.db */
  store?: Store;
}

/** 記録を作り終えた、まだ動かしていない実行。登録した内容と動かす内容がずれないよう、凍結してある */
export interface PreparedRun {
  readonly runId: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly config: RunConfig;
  /** 登録した時刻。同じ実行 ID の後継と取り違えずに記録を閉じるために、照らし合わせる */
  readonly startedAt: string;
}

/**
 * 同じ実行を、別の呼び出しがすでに動かしている。
 * この実行は動いているので、呼び出し側は closeRun などで閉じてはいけない
 */
export class RunAlreadyStartedError extends Error {
  override name = "RunAlreadyStartedError";
  readonly runId: string;
  constructor(runId: string) {
    super(`実行 ${runId} はすでに動かしています`);
    this.runId = runId;
  }
}

/**
 * prepareRun が返したもの。executeRun はこれだけを受け付ける。
 * 写しは、記録と照らし合わせない設定 (検証コマンドなど) をすり替えられるため (prepareRun と executeRun は同じプロセスで呼ぶ)
 */
const issuedRuns = new WeakSet<PreparedRun>();

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** エージェントに必ず伝える注意書き */
export const WORKER_NOTE = [
  "---",
  "[kantoku からの注意]",
  "- あなたはこのタスク専用の git worktree の中で作業しています。変更はこのディレクトリの中だけで行ってください。",
  "- 作業後の変更は kantoku が自動でコミットします。push やブランチの切り替えはしないでください。",
].join("\n");

export interface VerifyFeedback {
  command: string;
  output: string;
  /** 不合格にした理由。終了コードだけでは分からないとき (子が残っていたなど) にエージェントへ伝える */
  reason?: string;
}

/** 競合を解決しないまま終わり、コミットできなかった試行について、次の試行に伝えること */
export interface ConflictFeedback {
  conflict: string;
}

/** エージェントに渡すプロンプトを作る。再試行のときは、検証の失敗内容か、残った競合のことを添える */
export function buildPrompt(task: TaskSpec, feedback?: VerifyFeedback | ConflictFeedback): string {
  const parts = [task.prompt.trimEnd(), "", WORKER_NOTE];
  if (feedback && "conflict" in feedback) {
    parts.push(
      "",
      "[前回の試行の結果]",
      `変更をコミットできませんでした。${feedback.conflict}`,
      "ファイルと、merge などの途中の状態は、そのまま残しています。git status で確かめ、競合を解決してください。",
    );
  } else if (feedback) {
    parts.push(
      "",
      "[前回の試行の結果]",
      `検証コマンド \`${feedback.command}\` が失敗しました。出力の末尾は次のとおりです。原因を調べて修正してください。`,
      ...(feedback.reason ? [`不合格にした理由: ${feedback.reason}`] : []),
      "```",
      feedback.output.trim(),
      "```",
    );
  }
  return parts.join("\n");
}

export function newRunId(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const time = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${date}-${time}-${randomBytes(2).toString("hex")}`;
}

export function kantokuDir(repo: string): string {
  return path.join(repo, ".kantoku");
}

export function worktreePath(repo: string, runId: string, taskId: string): string {
  return path.join(kantokuDir(repo), "worktrees", runId, taskId);
}

/** タスクの作業を置くブランチの名前 */
export function branchName(runId: string, taskId: string): string {
  return `kantoku/${runId}/${taskId}`;
}

export function taskLogDir(repo: string, runId: string, taskId: string): string {
  return path.join(kantokuDir(repo), "runs", runId, taskId);
}

export type LogKind = "agent" | "verify";

/** 試行ごとの生ログのファイル名 */
export function attemptLogName(attempt: number, kind: LogKind): string {
  return `attempt-${attempt}.${kind}.log`;
}

/** 試行ごとの生ログのパス */
export function attemptLogPath(
  repo: string,
  runId: string,
  taskId: string,
  attempt: number,
  kind: LogKind,
): string {
  return path.join(taskLogDir(repo, runId, taskId), attemptLogName(attempt, kind));
}

/** 上限つきで並列に処理する */
async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  // どれかのレーンが失敗したら、ほかのレーンも新しい項目を取らない (動いているものは最後まで待つ)
  let failed = false;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const item = items[next++] as T;
      try {
        await worker(item);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  });
  // 1 つのレーンが失敗しても、ほかのレーンのエージェントが終わるまで待ってから失敗を返す。
  // 待たずに返すと、動いているエージェントを呼び出し側が管理できなくなる
  const results = await Promise.allSettled(lanes);
  const reasons = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
  // 複数のタスクが失敗したら、すべての理由を返す (片付けられずに残ったものを、ほかの失敗で隠さないように)
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw combineFailures(reasons);
}

/** 例外の理由。読めなければ決まった文を使う */
function messageOf(e: unknown): string {
  try {
    return (e instanceof Error ? e.message : String(e)) || "理由の分からない失敗";
  } catch {
    return "理由の分からない失敗";
  }
}

/** いくつかの失敗を 1 つにまとめる。どれかが記録の失敗なら、まとめたものも記録の失敗として扱う */
function combineFailures(errors: unknown[]): AggregateError {
  const err = new AggregateError(errors, errors.map(messageOf).join(" / "));
  if (errors.some((e) => typeof e === "object" && e !== null && storeFailures.has(e))) storeFailures.add(err);
  return err;
}

const now = () => new Date().toISOString();

/**
 * operation が (失敗も含めて) 終わるのを待つ。ms を渡せばその時間まで、signal で中断されたらそこまで。
 * 終わったら true、待つのをやめたら false
 */
async function settledWithin(
  operation: Promise<unknown>,
  { ms, signal }: { ms?: number | undefined; signal?: AbortSignal | undefined },
): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const stop = () => resolve(false);
  const timer = ms === undefined ? undefined : setTimeout(stop, ms);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const settled = () => resolve(true);
  operation.then(settled, settled);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * リポジトリごとの、ログの置き場 (.kantoku/runs) の様子。
 * 応答しないマウントでのファイル操作は、終わるまで Node のスレッド (既定で 4 つ) を 1 つずつ塞ぎ、なくなると、ほかのファイル操作も
 * すべて止まる。同時に始まるタスクやほかの実行が 1 つずつ塞がないよう、置き場は 1 つずつ作り、終わらない操作 (ログの書き込みを含む) が
 * 残っている間は、置き場でほかの操作を始めない。残った操作が終われば (マウントが戻れば)、また使う
 */
class LogPlace {
  private static readonly places = new Map<string, LogPlace>();
  private queue: Promise<unknown> = Promise.resolve();
  /** あきらめたのに、まだ終わらない操作 (ログか、置き場を作る処理) と、その説明 */
  private readonly pending = new Map<object, string>();

  static of(repo: string): LogPlace {
    const place = LogPlace.places.get(repo) ?? new LogPlace();
    LogPlace.places.set(repo, place);
    return place;
  }

  /** 終わらない操作が残っている間の、置き場を使わない理由 */
  get stuck(): string | undefined {
    const [what] = this.pending.values();
    return what && `${what}が終わらないため、ログを書きません`;
  }

  /** dir を作り、終わるのを ms まで待つ。作れなくても失敗にしない。中断されたら、順番と終わりを待つのをやめる */
  async prepare(dir: string, ms: number, signal: AbortSignal | undefined): Promise<void> {
    const step = this.queue.then(async () => {
      if (this.stuck || signal?.aborted) return;
      const making = mkdir(dir, { recursive: true }).catch(() => {});
      // 中断されても、ここでは待つ。終わらないまま次へ進めると、もう 1 つスレッドを塞ぐ
      if (await settledWithin(making, { ms })) return;
      this.pending.set(making, "ログの置き場を作る処理");
      making.then(() => this.pending.delete(making));
    });
    this.queue = step;
    await settledWithin(step, { signal });
  }

  /** ログを開く。使えない間は、理由を投げる */
  open(file: string, openLog: OpenLog): LogSink {
    if (this.stuck) throw new Error(this.stuck);
    const log = openLog(file);
    log.onStalled = () => {
      if (log.closed) return;
      this.pending.set(log, "前のログの書き込み");
      log.once("close", () => this.pending.delete(log));
    };
    return log;
  }
}

/**
 * 締切を過ぎていて検証を起動しなかったときの結果。ログにも理由を残す。
 * ログに書けなくても結果は変えず、ログが欠けたことを logError と onLogIssue で伝える。
 * onLogIssue が失敗したら (記録もできない)、runProcess と同じく logRecordError と logRecordIssue に入れる
 */
async function skippedVerify(
  logFile: string,
  openLog: OpenLog | undefined,
  onLogIssue: (issue: LogIssue) => void,
): Promise<ProcessResult> {
  const message = "kantoku: 試行の時間上限を過ぎたため、検証コマンドを実行しませんでした\n";
  const logError = await appendLog(logFile, message, openLog);
  let unrecorded: Pick<ProcessResult, "logRecordError" | "logRecordIssue"> = {};
  if (logError) {
    const issue: LogIssue = { state: "incomplete", reason: logError };
    try {
      onLogIssue(issue);
    } catch (e) {
      unrecorded = { logRecordError: messageOf(e), logRecordIssue: issue };
    }
  }
  return {
    exitCode: null,
    signal: null,
    timedOut: true,
    aborted: false,
    tail: message,
    ...(logError ? { logError } : {}),
    ...unrecorded,
    events: [],
    headEvents: [],
    durationMs: 0,
  };
}

/**
 * 試行の終わり方 (status と、その理由の error) に、保存の結果を合わせる。
 * git が失敗しても、終わり方は変えない。理由があれば git の失敗をその後ろに書き、なければ git の失敗だけを書く
 */
function withSaved(status: TaskStatus, error: string | undefined, saved: SavedWork): TaskResult {
  const reason = joinReasons(error, saved.problem);
  return {
    status,
    commit: saved.commit,
    ...(saved.diff ? { diff: saved.diff } : {}),
    ...(reason ? { error: reason } : {}),
  };
}

/**
 * 実行の記録を作る。ベースのコミットを確かめ、タスクを pending で登録する。
 * daemon は、これで実行 ID を決めてから executeRun をバックグラウンドで動かす
 */
export async function prepareRun(config: RunConfig, opts: PrepareOptions): Promise<PreparedRun> {
  const repo = await repoRoot(config.repo);
  const baseCommit = opts.baseCommit ?? (await resolveCommit(repo, config.base));
  const runId = opts.runId ?? newRunId();
  // 登録した内容と動かす内容がずれないよう、呼び出し側の設定から切り離して凍結した写しを使う
  const snapshot = deepFreeze(structuredClone(config));
  await ensureExcluded(repo, ".kantoku/");
  const executor = opts.executor ?? ownExecutorMark();
  const run = {
    id: runId,
    repo,
    baseRef: snapshot.base,
    baseCommit,
    taskFile: path.resolve(opts.taskFile),
    concurrency: snapshot.concurrency,
    status: "running" as const,
    startedAt: now(),
    pid: process.pid,
    executor,
    ...(opts.rerunOf !== undefined ? { rerunOf: opts.rerunOf } : {}),
    config: snapshot,
    tasks: snapshot.tasks.map((t) => ({
      id: t.id,
      agent: t.agent,
      status: "pending" as const,
      branch: branchName(runId, t.id),
      worktree: worktreePath(repo, runId, t.id),
    })),
  };
  opts.store.createRun(run, opts.submission);
  const prepared: PreparedRun = Object.freeze({
    runId,
    repo,
    baseCommit,
    config: snapshot,
    startedAt: run.startedAt,
  });
  issuedRuns.add(prepared);
  return prepared;
}

/** 検証コマンドが子を残して終了コード 0 で終わり、その子を止めたときの不合格の理由 */
const STRAY_VERIFY =
  "検証コマンドが終わったあとも子プロセスが残っていたため止めました。検証が最後まで行われていません";

/** 起きたことを 1 つずつ書いた文を、順につなぐ。1 つもなければ undefined */
function joinReasons(...reasons: (string | undefined)[]): string | undefined {
  const given = reasons.filter((r): r is string => r !== undefined && r !== "");
  return given.length ? given.join("。") : undefined;
}

/**
 * プロセスの結果をそのまま信じられないときのエラー。プロセスを記録できなかったとき、
 * 止めたことを確かめられないプロセスが残ったとき、出力を最後まで読めなかったとき、
 * ログが欠けたことを記録できなかったとき。
 * ログの書き込みに失敗しただけ (logError) で、そのことを記録できていれば、出力は読めているので結果はそのまま使い、
 * ここには含めない。
 *
 * 起きたことごとに、それだけで正しい文を 1 つずつ並べる。場合ごとに 1 つの文を選ぶと、重なったときにどれかを落とし、
 * 起きていないこと (止めていないプロセスを「止めた」など) を書くことになる。プロセスを止めたか、起動したかは
 * 場合によるので書かず、この試行をどう扱うかだけを書く
 */
function ioFailure(res: ProcessResult): string | undefined {
  const cause = res.outputCut ? (res.outputCutReason ?? OUTPUT_CUT_REASON) : undefined;
  const unrecorded = res.logRecordError !== undefined;
  return joinReasons(
    res.recordError ? `プロセスを記録できません: ${res.recordError}` : undefined,
    // まだ動いていて、worktree への書き込みを続けているかもしれない
    res.unstopped ? `プロセスを止められません: ${res.unstopped}` : undefined,
    // 読むのをやめた原因 (出力を開いたまま残った子) を書く
    cause ? `出力を最後まで読めません: ${cause}` : undefined,
    // ログの書き込みの失敗は、それだけで記録もできていれば試行の結果を変えないので、ここには出てこない。
    // 試行をエラーにするとき (読むのをやめた、記録できなかった) は、起きたこととして並べる
    (cause || unrecorded) && res.logError ? `ログを書き込めません: ${res.logError}` : undefined,
    unrecorded
      ? `${
          res.logRecordIssue?.state === "cut" ? "出力を読むのを打ち切ったこと" : "ログが欠けたこと"
        }を記録することもできないため、この試行をエラーにします: ${res.logRecordError}`
      : undefined,
  );
}

/**
 * プロセスが終わった時点のログの状態。読むのをやめたこと (cut) を、書き込みの失敗 (incomplete) より優先する。
 * cut のログは欠けてもいて、加えて試行を error にする理由でもあるので、書き込みの失敗で隠さない。
 * 両方が起きていれば、理由に両方を入れる
 */
function logStatusOf(res: ProcessResult): LogStatus {
  if (res.outputCut) {
    return { state: "cut", reason: cutLogReason(res.outputCutReason ?? OUTPUT_CUT_REASON, res.logError) };
  }
  if (res.logError) return { state: "incomplete", reason: res.logError };
  return { state: "complete" };
}

/** 準備済みの実行が、渡された保存先にまだ動かしていない状態で記録されているか確かめる */
function checkPrepared(prepared: PreparedRun, store: Store): void {
  const record = store.getRun(prepared.runId);
  // ほかの呼び出しがすでに動かし始めた実行は、タスクが pending でなくなっていても「すでに動いている」として断る
  // (記録の食い違いとして断ると、呼び出し側が開始の失敗と取り違えて、動いている実行を閉じかねない)
  if (record?.claimedAt !== undefined && record.repo === prepared.repo) {
    throw new RunAlreadyStartedError(prepared.runId);
  }
  const ids = prepared.config.tasks.map((t) => t.id);
  const ok =
    issuedRuns.has(prepared) &&
    record !== undefined &&
    record.repo === prepared.repo &&
    record.baseCommit === prepared.baseCommit &&
    record.status === "running" &&
    record.concurrency === prepared.config.concurrency &&
    record.tasks.length === ids.length &&
    record.tasks.every(
      (t, i) =>
        t.id === ids[i] &&
        t.agent === prepared.config.tasks[i]?.agent &&
        t.status === "pending" &&
        t.attempts.length === 0,
    );
  if (!ok) {
    // 読んだあとで、ほかの呼び出しが動かし始めたのかもしれない。claimed_at は一度付くと消えないので、読み直して確かめる
    const latest = store.getRun(prepared.runId);
    if (latest?.claimedAt !== undefined && latest.repo === prepared.repo) {
      throw new RunAlreadyStartedError(prepared.runId);
    }
    throw new Error(
      `実行 ${prepared.runId} の記録が準備したときと違います。prepareRun が返したものを、同じ保存先とともにそのまま渡してください`,
    );
  }
  if (!store.claimRun(prepared.runId, now())) throw new RunAlreadyStartedError(prepared.runId);
}

/**
 * prepareRun で作った実行を動かす。
 * タスクごとに worktree を作り、エージェントを動かし、変更をコミットして検証する。
 * 検証に失敗したら、出力を添えて再試行する。
 */
export async function executeRun(prepared: PreparedRun, opts: ExecuteOptions): Promise<RunRecord> {
  const { runId, repo, baseCommit, config } = prepared;
  const { store } = opts;
  const adapters = opts.adapters ?? defaultAdapters;
  const onEvent = opts.onEvent ?? (() => {});
  const emit = (data: OrchestratorEventData) => {
    const event: OrchestratorEvent = { ...data, runId, at: now() };
    const report = (e: unknown) => {
      try {
        Promise.resolve(opts.onEventError?.(e, event)).catch(() => {
          // 報告先でも失敗した。実行は続ける
        });
      } catch {
        // 報告先でも失敗した。実行は続ける
      }
    };
    try {
      // 非同期のリスナーは待たない。拒否は未処理にせず report に渡す
      Promise.resolve(onEvent(event)).catch(report);
    } catch (e) {
      report(e);
    }
  };

  checkPrepared(prepared, store);
  const runner = new TaskRunner({
    repo,
    runId,
    baseCommit,
    store: trackStoreFailures(store),
    adapters,
    emit,
    opts,
  });
  let status: RunRecord["status"];
  try {
    emit({ type: "run.started", taskCount: config.tasks.length, concurrency: config.concurrency });
    await runPool(config.tasks, config.concurrency, (task) => runner.run(task));
    status = opts.signal?.aborted ? "interrupted" : "completed";
    store.finishRun(runId, status, now());
  } catch (e) {
    // 記録の書き込みなどに失敗した。実行が running のまま残らないよう、できる限り閉じてから投げ直す
    // (daemon は動き続けるので、起動時の recoverInterrupted では拾えない)
    try {
      if (store.closeRun(runId, now())) emit({ type: "run.finished", status: "interrupted" });
    } catch {
      // DB が使えない。次の起動時の recoverInterrupted に任せる
    }
    throw e;
  }
  emit({ type: "run.finished", status });
  const record = store.getRun(runId);
  if (!record) throw new Error(`実行 ${runId} の記録が見つかりません`);
  return record;
}

/** 記録を作って、そのまま実行する */
export async function runTasks(config: RunConfig, opts: RunOptions): Promise<RunRecord> {
  let store = opts.store;
  // 呼び出し側が解決済みのコミットを渡したら、それを優先する (prepareRun と同じ)
  let baseCommit = opts.baseCommit;
  let target = config;
  if (!store) {
    // ベースが間違っているときに .kantoku/ を作らないよう、DB を開く前に確かめる。
    // 確かめたコミットをそのまま使い、その間に参照が動いても別のコミットで動かさない
    const repo = await repoRoot(config.repo);
    baseCommit ??= await resolveCommit(repo, config.base);
    store = Store.forRepo(repo);
    // DB を選んだリポジトリで動かす。config.repo を解決し直すと、その間にパスの指す先が変わったとき、
    // 履歴を残すリポジトリと作業するリポジトリが分かれてしまう
    target = { ...config, repo };
  }
  let record: RunRecord;
  try {
    const prepared = await prepareRun(target, {
      taskFile: opts.taskFile,
      store,
      ...(opts.runId ? { runId: opts.runId } : {}),
      ...(baseCommit ? { baseCommit } : {}),
      ...(opts.rerunOf !== undefined ? { rerunOf: opts.rerunOf } : {}),
    });
    record = await executeRun(prepared, { ...opts, store });
  } catch (e) {
    try {
      if (!opts.store) store.close();
    } catch (closeError) {
      // DB が壊れているときなどは、閉じるのにも失敗する。先に起きた失敗を隠さない
      throw combineFailures([e, closeError]);
    }
    throw e;
  }
  if (!opts.store) store.close();
  return record;
}

/** タスクの処理の中で、記録の読み書きに失敗した例外。タスクの error にせず、実行を止めて呼び出し側に返す */
const storeFailures = new WeakSet<object>();

/**
 * 記録の読み書きで投げられた例外に印を付ける Store の包み。
 * タスクの処理は git や mkdir の失敗をタスクの error にするが、記録の失敗まで同じにすると、
 * 実行が completed で閉じて呼び出し側に失敗が届かない
 */
function trackStoreFailures(store: Store): Store {
  return new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        try {
          return value.apply(target, args);
        } catch (e) {
          const err = typeof e === "object" && e !== null ? e : new Error(String(e));
          storeFailures.add(err);
          throw err;
        }
      };
    },
  });
}

interface RunnerContext {
  repo: string;
  runId: string;
  baseCommit: string;
  store: Store;
  adapters: Record<AgentKind, AgentAdapter>;
  emit: (event: OrchestratorEventData) => void;
  opts: ExecuteOptions;
}

interface TaskResult {
  status: TaskStatus;
  /** 作業のあるコミット。passed なら、タスクのブランチに入っていることを確かめたもの。あるのに undefined なら、分からない */
  commit?: string | undefined;
  diff?: DiffStat;
  error?: string;
}

class TaskRunner {
  private readonly c: RunnerContext;
  /** worktree を作れたタスクの、作業を置くブランチ */
  private readonly branches = new Map<string, TaskBranch>();
  /** どれかのタスクが失敗を投げた。共有の枠を待っていたタスクも、試行を始めない */
  private failed = false;
  /** 失敗したら、共有の枠の待ち行列からこの実行のタスクを外す (ほかの実行の枠が空くのを待たずに返すため) */
  private readonly stopWaiting = new AbortController();

  constructor(c: RunnerContext) {
    this.c = c;
  }

  async run(task: TaskSpec): Promise<void> {
    const { opts } = this.c;
    let release: (() => void) | undefined;
    // 失敗を投げるときは、枠を放す前に failed を立て、枠を待っているほかのタスクを待ち行列から外す。
    // 放した枠を得たタスクが、失敗した実行で新しい試行を始めないように (枠を取る処理そのものの失敗も同じ)
    try {
      // 共有の枠があれば、空くまで待つ。待っている間に中断されるか、ほかのタスクが失敗したら、何もせずに interrupted にする
      const wait = opts.signal
        ? AbortSignal.any([opts.signal, this.stopWaiting.signal])
        : this.stopWaiting.signal;
      release = opts.slots ? await opts.slots.acquire(wait) : () => {};
      await this.settle(task, release);
    } catch (e) {
      this.failed = true;
      this.stopWaiting.abort();
      throw e;
    } finally {
      release?.();
    }
  }

  /** 枠を得たあと、試行して結果を記録する */
  private async settle(task: TaskSpec, release: (() => void) | undefined): Promise<void> {
    const { store, runId, emit, opts } = this.c;
    let result: TaskResult;
    try {
      result =
        !release || opts.signal?.aborted || this.failed
          ? { status: "interrupted" }
          : await this.attempts(task);
    } catch (e) {
      // 試行の途中で失敗した。終わっていない試行が残らないよう閉じる。
      // 閉じられなければ記録の失敗なので、元の失敗の種類によらず投げる。executeRun が実行を interrupted で閉じてから返す
      // (閉じられなかった試行は、実行の終了処理か、次の起動時の recoverInterrupted に任せる)。
      // 元の失敗には片付けられずに残ったものが書かれていることがあるので、捨てずに両方を返す
      try {
        store.closeOpenAttempts(runId, task.id, now());
      } catch (closeError) {
        throw combineFailures([e, closeError]);
      }
      // 記録の失敗は、タスクの error にせずに投げ直す。executeRun が実行を interrupted で閉じてから返す
      if (typeof e === "object" && e !== null && storeFailures.has(e)) throw e;
      result = { status: "error", error: (e as Error).message };
    }
    const { commit: work, ...outcome } = result;
    // 分からないと決めたものを、HEAD で補わない (このタスクの作業ではないコミットを指すことがある)
    const commit = "commit" in result ? work : await this.branches.get(task.id)?.head();
    // 成功なら、ブランチに入っていることを確かめてある。ベースのコミットなら、失う作業はない
    const done = result.status === "passed" || result.status === "no-changes";
    const offBranch =
      commit !== undefined &&
      !done &&
      commit !== this.c.baseCommit &&
      !(await this.branches.get(task.id)?.holds(commit));
    store.updateTask(runId, task.id, {
      status: result.status,
      ...(commit ? { commit, offBranch } : {}),
      ...(result.diff ? { diff: result.diff } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    emit({ type: "task.finished", taskId: task.id, ...outcome });
  }

  private async attempts(task: TaskSpec): Promise<TaskResult> {
    const { repo, runId, baseCommit, store, emit, opts } = this.c;
    const adapter = this.c.adapters[task.agent];
    const worktree = worktreePath(repo, runId, task.id);
    const taskDir = taskLogDir(repo, runId, task.id);
    // ログの置き場を作れなくても、タスクは動かす。作れなかった理由は、ログを開くとき (openLogFileInNewDir) に作り直して確かめ、
    // 試行ごとに、ログが欠けた理由として記録する。応答しないマウントでは終わらないので、待つのはログの書き込みと同じ時間までにし、
    // 終わらなければ、ログを開かずに、欠けたものとして進む
    const place = LogPlace.of(repo);
    await place.prepare(taskDir, opts.logStallMs ?? LOG_STALL_MS, opts.signal);
    if (opts.signal?.aborted || this.failed) return { status: "interrupted" };
    const openTaskLog: OpenLog = (file) => place.open(file, opts.openLog ?? openLogFileInNewDir);
    const branch = branchName(runId, task.id);
    // 作り始めることを、先に印と一緒に記録する。created を記録する前に落ちても、clean が、同じ印の付いたブランチを見つけて
    // 片付けられる。印だけでは kantoku のものとはみなさないので、衝突した既存のものが clean の対象になることはない
    const creationMark = randomUUID();
    const taken = await placeTaken(repo, worktree);
    const made = { repo, worktree, branch, mark: creationMark, commit: baseCommit, taken };
    store.updateTask(runId, task.id, { creationMark });
    try {
      await addWorktree(repo, worktree, branch, baseCommit, creationMark);
    } catch (e) {
      // 作れなかった。ブランチだけができていれば消す。フックの失敗などで worktree やコミットが残ったときは、印を残して clean に任せる
      try {
        if (await discardNewBranch(made)) store.updateTask(runId, task.id, { creationMark: null });
      } catch {
        // 伝えるのは、作れなかった理由。印が残っても、clean が確かめ直す
      }
      throw e;
    }
    // 既存のブランチや worktree と衝突して作れなかったものは、clean で消さない
    try {
      store.updateTask(runId, task.id, { created: true, creationMark: null });
    } catch (e) {
      // 作ったことを記録できなければ、いま作ったものをここで消してから失敗を返す (フックのコミットや変更があれば残す)
      const left: string[] = [];
      if (!(await discardNewWorktree(made))) left.push(`worktree ${worktree}`);
      if (!(await discardNewBranch(made))) left.push(`ブランチ ${branch}`);
      if (left.length === 0) throw e;
      // 何が残ったかを失敗に含めて返す。残したのは、消すと失うものがあるかもしれないからなので、ブランチごと消すコマンドは勧めない
      const reason = messageOf(e);
      const err = new Error(
        `${reason} (作った ${left.join(" と ")} を残しました。post-checkout フックなどのコミットや変更があるかもしれないので、先に中を確かめてください。確かめたあと、worktree は kantoku clean ${runId} で片付けられます (片付けられないときは、理由を表示します)。ブランチは残ります)`,
        {
          cause: e,
        },
      );
      storeFailures.add(err);
      throw err;
    }
    const work = await TaskBranch.open(repo, worktree, branch, baseCommit);
    this.branches.set(task.id, work);

    // 時間上限は 1 回の試行 (エージェントと検証の合計) にかける
    let deadline = 0;
    /**
     * ログが最後までそろっていないと分かった時点で、試行に記録してイベントで知らせる。
     * 記録できなかったら、理由をイベントに入れて送ったうえで例外を投げ、runProcess にプロセスを止めさせる。
     * ログも記録も書けないなら、エージェントを最後まで動かしても、結果を記録することもコミットすることもできない。
     * 試行は、ログの失敗と記録の失敗の両方を理由にした error にする (ioFailure)。
     * 試行の結果を記録するときに、プロセスの結果から同じ状態を書き直す。それも失敗したときは、ほかの記録の失敗と
     * 同じに扱う (実行を閉じて返す)。状態は空のままで、complete にはならない
     */
    const logIssue = (attempt: number, kind: LogKind) => (issue: LogIssue) => {
      let recordError: string | undefined;
      try {
        store.updateAttempt(runId, task.id, attempt, {
          [kind === "agent" ? "agentLog" : "verifyLog"]: issue,
        });
      } catch (e) {
        recordError = messageOf(e);
      }
      emit({
        type: "task.log",
        taskId: task.id,
        attempt,
        kind,
        state: issue.state,
        reason: issue.reason,
        ...(recordError ? { recordError } : {}),
      });
      if (recordError) throw new Error(recordError);
    };
    /** runProcess に渡す設定。起動する直前に呼び、試行に「起動しようとしている」印を付ける */
    const procOpts = (attempt: number, kind: LogKind) => {
      store.updateAttempt(runId, task.id, attempt, { pid: PID_SPAWNING });
      return {
        cwd: worktree,
        logFile: path.join(taskDir, attemptLogName(attempt, kind)),
        onLogIssue: logIssue(attempt, kind),
        openLog: openTaskLog,
        timeoutMs: Math.max(1, deadline - Date.now()),
        // 親が落ちても子が残っていれば、recoverInterrupted がその実行を片付けないようにするため
        onSpawn: (pid: number) => store.updateAttempt(runId, task.id, attempt, { pid }),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
        ...(opts.logStallMs !== undefined ? { logStallMs: opts.logStallMs } : {}),
      };
    };

    const timeLimitReason = `${task.timeoutMinutes} 分以内に終わりませんでした`;
    const verifyTimeLimitReason = `検証コマンドが、試行の時間上限 (${task.timeoutMinutes} 分) までに終わりませんでした`;
    let feedback: VerifyFeedback | ConflictFeedback | undefined;
    let last: TaskResult = { status: "error", error: "試行が実行されませんでした" };

    for (let attempt = 1; attempt <= task.retries + 1; attempt++) {
      // ほかのタスクが失敗していたら、worktree を作っていても試行を始めない (作ったものは created として clean で消せる)
      if (opts.signal?.aborted || this.failed) return { ...last, status: "interrupted" };

      store.startAttempt(runId, task.id, attempt, now());
      store.updateTask(runId, task.id, { status: "running" });
      emit({ type: "task.attempt", taskId: task.id, attempt, agent: task.agent });

      deadline = Date.now() + task.timeoutMinutes * 60_000;
      const ctx = {
        task,
        prompt: buildPrompt(task, feedback),
        worktree,
        taskDir: place.stuck ? undefined : taskDir,
        attempt,
      };
      const agentRes = await runProcess(adapter.command(ctx), procOpts(attempt, "agent"));
      // 動いている間に置き場が使えなくなっていれば、置き場のファイルは読ませない
      const outcome = await adapter.outcome(place.stuck ? { ...ctx, taskDir: undefined } : ctx, agentRes);
      // 時間切れと重なったら、その理由も残す
      const agentIoError = ioFailure(agentRes)
        ? joinReasons(agentRes.timedOut ? timeLimitReason : undefined, ioFailure(agentRes))
        : undefined;
      store.updateAttempt(runId, task.id, attempt, {
        agentExitCode: agentRes.exitCode,
        timedOut: agentRes.timedOut,
        ...outcome,
        // 起動の失敗と、ログや記録の失敗が重なったら、どちらも残す
        ...(agentRes.spawnError || agentIoError
          ? { error: joinReasons(agentRes.spawnError, agentIoError) }
          : {}),
        // ログの状態は、終了コードと同じ更新で書く。書き込みの失敗があっても、タスクの結果は変えない
        agentLog: logStatusOf(agentRes),
        // clean が、残ったプロセスの使っている worktree を消さないため
        ...(agentRes.unstopped ? { unstopped: agentRes.unstopped } : {}),
      });

      // 時間切れや中断のときも、途中までの変更は残しておく
      const agentCommit = `kantoku: ${task.id} (attempt ${attempt})`;
      const agentFailure = joinReasons(
        agentRes.spawnError ? `エージェントを起動できません: ${agentRes.spawnError}` : undefined,
        agentIoError,
      );
      const saved = await work.save(agentCommit, last.diff ? { previous: last.diff } : {});
      /** 検証をせずに、この試行でタスクを終える */
      const finish = (status: TaskStatus, error?: string): TaskResult => {
        store.updateAttempt(runId, task.id, attempt, { endedAt: now() });
        return withSaved(status, error, saved);
      };
      if (agentFailure) return finish("error", agentFailure);
      // git の操作を待っている間に中断されることもある
      if (agentRes.aborted || opts.signal?.aborted) return finish("interrupted");
      if (agentRes.timedOut) return finish("timeout", timeLimitReason);

      const agentFailed = agentRes.exitCode !== 0 || outcome.error !== undefined;
      const agentError = outcome.error ?? `エージェントが終了コード ${agentRes.exitCode} で終了しました`;
      if (saved.conflict) {
        const error = joinReasons(agentFailed ? agentError : undefined, saved.conflict);
        store.updateAttempt(runId, task.id, attempt, { error });
        // 競合が残っているのは、検証の不合格と同じく、エージェントがやり直せば直せる。検証は、解決してコミットできてから動かす。
        // エージェントが失敗していたら、同じ失敗 (予算の上限、ログイン切れなど) に費用をかけないよう、やり直させない
        if (!agentFailed && attempt <= task.retries) {
          store.updateAttempt(runId, task.id, attempt, { endedAt: now() });
          last = withSaved("error", undefined, saved);
          feedback = { conflict: saved.conflict };
          emit({ type: "task.retry", taskId: task.id, attempt, reason: saved.conflict });
          continue;
        }
      }
      // 作業を残せたか分からないまま、検証や再試行に進まない
      if (saved.problem || !saved.diff) return finish("error", agentFailed ? agentError : undefined);

      if (!task.verify) {
        if (saved.diff.files > 0) return finish("passed");
        return agentFailed ? finish("error", agentError) : finish("no-changes");
      }

      store.updateTask(runId, task.id, { status: "verifying" });
      emit({ type: "task.verifying", taskId: task.id, attempt });
      // エージェントの後の git の操作などで締切を過ぎていたら、検証は起動せずに時間切れとして扱う
      const verifyRes: ProcessResult =
        Date.now() >= deadline
          ? await skippedVerify(
              path.join(taskDir, attemptLogName(attempt, "verify")),
              openTaskLog,
              logIssue(attempt, "verify"),
            )
          : await runProcess({ command: task.verify, args: [], shell: true }, procOpts(attempt, "verify"));
      // 失敗の理由はここで一度だけ決め、試行の履歴と最終の結果に同じものを使う。
      // 起動や記録の失敗、止められないプロセス、出力を最後まで読めなかったことがいちばん優先で、次が中断、その次が残った子による不合格
      // 時間切れ (締切を過ぎて起動しなかったときを含む) と重なったら、その理由も残す
      // 起動できなかったときは検証していないので、エージェントのときと同じくエラーにする (不合格として再試行しない)
      const verifyIoFailure = ioFailure(verifyRes);
      const verifyIoError =
        verifyIoFailure || verifyRes.spawnError
          ? joinReasons(
              verifyRes.timedOut ? verifyTimeLimitReason : undefined,
              verifyRes.spawnError ? `検証コマンドを起動できません: ${verifyRes.spawnError}` : undefined,
              verifyIoFailure,
            )
          : undefined;
      const verifyAborted = verifyRes.aborted || opts.signal?.aborted === true;
      const strayFailed =
        !verifyIoError &&
        !verifyAborted &&
        !verifyRes.timedOut &&
        verifyRes.exitCode === 0 &&
        verifyRes.strayKilled === true;
      const verifyError = verifyIoError ?? (strayFailed ? STRAY_VERIFY : undefined);
      store.updateAttempt(runId, task.id, attempt, {
        verifyExitCode: verifyRes.timedOut || verifyAborted || verifyIoError ? null : verifyRes.exitCode,
        // 終了コードからは分からない失敗の理由は、試行の履歴に残さないと後から分からない
        ...(verifyError ? { error: verifyError } : {}),
        // 試行を閉じるのと同じ更新で書く。閉じた試行を読んだ側には、ログの状態も見えている
        verifyLog: logStatusOf(verifyRes),
        ...(verifyRes.unstopped ? { unstopped: verifyRes.unstopped } : {}),
        endedAt: now(),
      });
      // 検証がファイルを書き換えることもある (フォーマッターなど)。
      // 合格した内容とブランチを一致させ、中断や時間切れのときも変更を残すため、ここでもコミットする
      const verifyCommit = `kantoku: ${task.id} (attempt ${attempt}, verify)`;
      const verified = await work.save(verifyCommit, {
        previous: saved.diff,
        // 検証がブランチを巻き戻すなどすると、合格しても、エージェントの作業がブランチに残っていない
        ...(saved.commit ? { must: saved.commit } : {}),
      });
      if (verifyIoError) return withSaved("error", verifyIoError, verified);

      // 検証のあとのコミットや差分の計算を待つ間に中断されることもあるので、いまの状態も読み直す
      if (verifyAborted || opts.signal?.aborted) return withSaved("interrupted", undefined, verified);
      // 先頭が成功で終わっても、残っていた子を止めたなら、子に任せた検証は最後まで行われていない
      if (!verifyRes.timedOut && verifyRes.exitCode === 0 && !strayFailed) {
        // 検証には合格しても、合格した内容がブランチにあると言えない
        if (verified.problem || !verified.diff) return withSaved("error", undefined, verified);
        return withSaved(verified.diff.files > 0 ? "passed" : "no-changes", undefined, verified);
      }

      const reason = verifyRes.timedOut
        ? verifyTimeLimitReason
        : verifyRes.exitCode === 0
          ? STRAY_VERIFY
          : `検証コマンドが終了コード ${verifyRes.exitCode} で失敗しました`;
      last = withSaved("failed", reason, verified);
      // 作業を残せたか分からないまま、再試行しない
      if (verified.problem) return last;
      feedback = {
        command: task.verify,
        output: verifyRes.tail.slice(-4000),
        // 終了コード 0 なのに不合格にした理由は、出力からは読み取れないので添える
        ...(strayFailed ? { reason } : {}),
      };
      if (attempt <= task.retries) emit({ type: "task.retry", taskId: task.id, attempt, reason });
    }
    return last;
  }
}
