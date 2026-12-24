import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  type AgentKind,
  configTooLarge,
  decodeConfig,
  encodeConfig,
  MAX_STORED_CONFIG_BYTES,
  type RunConfig,
} from "./config.ts";
import type { DiffStat } from "./git.ts";
import {
  type ExecutorMark,
  type ExecutorSight,
  type ExecutorView,
  groupMayRemain,
  ownView,
  processAlive,
  sightExecutor,
} from "./identity.ts";
import { makeRecordDirSync } from "./record-dir.ts";

export type RunStatus = "running" | "completed" | "interrupted";

export type TaskStatus =
  | "pending"
  | "running"
  | "verifying"
  /** 変更があり、検証に合格した (検証なしの場合は変更があった) */
  | "passed"
  /** 再試行しても検証に合格しなかった */
  | "failed"
  /** エージェントが何も変更しなかった */
  | "no-changes"
  | "timeout"
  /** エージェントの起動や git の操作に失敗した */
  | "error"
  | "interrupted";

export const FINISHED_TASK_STATUSES: readonly TaskStatus[] = [
  "passed",
  "failed",
  "no-changes",
  "timeout",
  "error",
  "interrupted",
];

/**
 * ログがどこまでそろっているか。
 * - complete: 書き出しを最後まで終えて閉じた。プロセスの出力はすべてログにある
 * - incomplete: 書き込みに失敗した (開けない、書けない、閉じられない)。出力の一部がログにないかもしれない
 * - cut: 出力を読むのを途中でやめた (出力を開いたまま残った子がいた、ログの書き込みが進まない)。その先はログにない。
 *   書き込みの失敗も重なっていれば、読んだ分もそろっていないことがある (reason に両方の原因を書く)
 */
export type LogState = "complete" | "incomplete" | "cut";

export interface LogStatus {
  state: LogState;
  /** incomplete と cut のときの理由。記録するときに normalizeLogReason でそろえる */
  reason?: string;
}

const LOG_STATES: readonly string[] = ["complete", "incomplete", "cut"];

export interface AttemptRecord {
  attempt: number;
  startedAt: string;
  endedAt?: string;
  agentExitCode?: number | null;
  timedOut?: boolean;
  /** 検証の終了コード。検証が時間切れや中断で終わったときは null、検証しなかったときはなし */
  verifyExitCode?: number | null;
  costUsd?: number;
  sessionId?: string;
  summary?: string;
  error?: string;
  /** 最後に起動したプロセス (エージェントか検証) のプロセスグループの ID */
  pid?: number;
  /**
   * シグナルを送れず、止めたことを確かめられないまま残ったプロセスの説明 (ProcessResult の unstopped)。
   * clean は、pid のグループに誰もいなくなるまで、この試行の worktree を --force なしでは消さない。
   * 残っていないときと、この項目を記録する前の版で動かした試行には無い
   */
  unstopped?: string;
  /**
   * エージェントのログの状態。無ければ「分からない」(完全とは言えない)。
   * 書き出しを終える前の試行、途中で親が落ちた試行、この項目を記録する前の版で動かした試行には無い
   */
  agentLog?: LogStatus;
  /**
   * 検証のログの状態。無ければ「分からない」(agentLog と同じ) か、検証まで進んでいない
   * (検証の指定がない、エージェントの段階で終わった)。
   * 締切を過ぎて検証を起動しなかった試行には、起動しなかった理由をログに書くので、状態がある
   */
  verifyLog?: LogStatus;
}

export interface TaskRecord {
  id: string;
  agent: AgentKind;
  status: TaskStatus;
  branch: string;
  worktree: string;
  /** worktree とブランチを kantoku が作ったか。clean はこれが true のものだけを消す */
  created?: boolean;
  /**
   * worktree を作り始める前に記録した印 (created になるまでの間だけある)。ブランチを作るときの reflog に同じ印を残すので、
   * 作ってから created を記録するまでに落ちても、残ったものが kantoku の作ったものかを確かめられる (madeByKantoku)
   */
  creationMark?: string;
  /** 最後に記録したコミット。passed なら検証に合格した内容のコミット */
  commit?: string;
  /**
   * タスクが終わったときに、commit がタスクのブランチに入っていなかった (検証がブランチを巻き戻したなど)。
   * clean は、このコミットがどのブランチにもなければ、worktree を --force なしでは消さない。
   * 入っていたとき、終わる前に親が落ちたとき、この項目を記録する前の版で動かしたタスクには無い
   */
  offBranch?: true;
  diff?: DiffStat;
  error?: string;
  /** エージェントに渡すプロンプト。getRun に details を渡したときだけ入れる (設定を残していない実行には無い) */
  prompt?: string;
  /** 検証コマンド。prompt と同じときだけ入れる (検証を指定していないタスクには無い) */
  verify?: string;
  /** 実行全体で MAX_DETAIL_CHARS を超えるので、prompt か verify を省いた。getRun に details を渡したときだけ入れる */
  textOmitted?: boolean;
  attempts: AttemptRecord[];
}

export interface RunRecord {
  id: string;
  repo: string;
  baseRef: string;
  baseCommit: string;
  taskFile: string;
  concurrency: number;
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  /** 実行しているプロセスの ID。recoverInterrupted が、動いていない実行を見分けるのに使う */
  pid?: number;
  /** pid が使い回されても、同じプロセスかを見分けるための値。/proc がない環境と、記録する前の版の実行には無い */
  executor?: ExecutorMark;
  /** executeRun が動かし始めた時刻 (Store.claimRun)。まだ誰も動かしていなければ無い */
  claimedAt?: string;
  /**
   * この実行を、終わりを見届けずに閉じた時刻 (recoverInterrupted、kantoku close、daemon の閉じ直し)。
   * 動かしていたプロセスが落ちたか、結果を記録できなかった実行で、
   * 別のプロセスグループに移った子孫などが worktree を使い続けていないことまでは確かめていない。
   * clean は、それを確かめられない環境では、この印のある実行を --force なしでは片付けない
   */
  recoveredAt?: string;
  /** 再実行で作った実行の、元の実行の ID */
  rerunOf?: string;
  /**
   * 再実行できるか (終わっていて、残した設定をこの版で使える)。getRun に details を渡したときだけ入れる。
   * ベースがまだあるかは確かめていない
   */
  rerunnable?: boolean;
  /** 動かしている daemon が、止め始めたか。DB には残さず、daemon の API が、止めている途中の実行にだけ入れる */
  cancelling?: boolean;
  tasks: TaskRecord[];
}

export interface RunSummary {
  id: string;
  taskFile: string;
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  taskCount: number;
  passedCount: number;
}

/** 投入ごとの印 (POST /api/runs の Idempotency-Key)。実行と一緒に記録し、送り直しを見分けるのに使う */
export interface Submission {
  key: string;
  /** 投入の内容のハッシュ。同じ key で違う内容が送られたことを見分ける */
  digest: string;
}

/** 同じ key の投入が、もう登録されている。digest は、登録されているほうの内容のハッシュ */
export class SubmissionExistsError extends Error {
  override name = "SubmissionExistsError";
  readonly runId: string;
  readonly digest: string;
  constructor(runId: string, digest: string) {
    super(`同じ投入が、実行 ${runId} として登録されています`);
    this.runId = runId;
    this.digest = digest;
  }
}

/** スキーマのバージョンごとの変更。追加するときは末尾に足す */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE runs (
    id          TEXT PRIMARY KEY,
    repo        TEXT NOT NULL,
    base_ref    TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    task_file   TEXT NOT NULL,
    concurrency INTEGER NOT NULL,
    status      TEXT NOT NULL,
    started_at  TEXT NOT NULL,
    ended_at    TEXT
  );
  CREATE TABLE tasks (
    run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    id              TEXT NOT NULL,
    position        INTEGER NOT NULL,
    agent           TEXT NOT NULL,
    status          TEXT NOT NULL,
    branch          TEXT NOT NULL,
    worktree        TEXT NOT NULL,
    diff_files      INTEGER,
    diff_insertions INTEGER,
    diff_deletions  INTEGER,
    diff_commits    INTEGER,
    error           TEXT,
    PRIMARY KEY (run_id, id)
  );
  CREATE TABLE attempts (
    run_id           TEXT NOT NULL,
    task_id          TEXT NOT NULL,
    attempt          INTEGER NOT NULL,
    started_at       TEXT NOT NULL,
    ended_at         TEXT,
    agent_exit_code  INTEGER,
    timed_out        INTEGER,
    verify_exit_code INTEGER,
    cost_usd         REAL,
    session_id       TEXT,
    summary          TEXT,
    error            TEXT,
    PRIMARY KEY (run_id, task_id, attempt),
    FOREIGN KEY (run_id, task_id) REFERENCES tasks(run_id, id) ON DELETE CASCADE
  );
  `,
  `
  ALTER TABLE tasks ADD COLUMN created INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN commit_sha TEXT;
  ALTER TABLE attempts ADD COLUMN verify_ran INTEGER NOT NULL DEFAULT 0;
  UPDATE attempts SET verify_ran = 1 WHERE verify_exit_code IS NOT NULL;
  `,
  `
  ALTER TABLE runs ADD COLUMN pid INTEGER;
  ALTER TABLE attempts ADD COLUMN pid INTEGER;
  ALTER TABLE runs ADD COLUMN claimed_at TEXT;
  `,
  `
  ALTER TABLE runs ADD COLUMN recovered_at TEXT;
  `,
  // ログの状態。試行 (attempts) だけに列を足す。NULL は「分からない」で、前の版の行はそのまま NULL に読む
  // (前の版は書き込みの失敗を記録していないので、complete とは言えない)
  `
  ALTER TABLE attempts ADD COLUMN agent_log_state TEXT;
  ALTER TABLE attempts ADD COLUMN agent_log_reason TEXT;
  ALTER TABLE attempts ADD COLUMN verify_log_state TEXT;
  ALTER TABLE attempts ADD COLUMN verify_log_reason TEXT;
  `,
  // 投入ごとの印。印のない実行 (NULL) は、いくつあってもよい (UNIQUE の索引は NULL どうしを同じとみなさない)
  `
  ALTER TABLE runs ADD COLUMN submission_key TEXT;
  ALTER TABLE runs ADD COLUMN submission_digest TEXT;
  CREATE UNIQUE INDEX runs_submission_key ON runs(submission_key);
  `,
  // 止められずに残ったプロセス。NULL は「残っていない」か、記録する前の版の行
  `
  ALTER TABLE attempts ADD COLUMN unstopped TEXT;
  `,
  // 実行を動かすプロセスを pid 以外でも見分ける値。NULL は「分からない」か、記録する前の版の行
  `
  ALTER TABLE runs ADD COLUMN pid_start_time TEXT;
  ALTER TABLE runs ADD COLUMN pid_ns TEXT;
  ALTER TABLE runs ADD COLUMN boot_id TEXT;
  ALTER TABLE runs ADD COLUMN time_ns TEXT;
  ALTER TABLE runs ADD COLUMN daemon_lock TEXT;
  `,
  // worktree を作り始める印 (TaskRecord.creationMark)
  `
  ALTER TABLE tasks ADD COLUMN creation_mark TEXT;
  `,
  // 記録したコミットが、終わったときにタスクのブランチに入っていなかったか。NULL は、確かめる前に終わったか、記録する前の版の行
  `
  ALTER TABLE tasks ADD COLUMN off_branch INTEGER;
  `,
  // 再実行の元の実行と、既定値を埋めた設定 (encodeConfig)。設定の行がないのは、記録する前の版の実行 (再実行できない)。
  // 設定は数 MB になることがある。runs に入れると、状態を読み書きするたびに一緒に読み書きするので、分けておく
  `
  ALTER TABLE runs ADD COLUMN rerun_of TEXT;
  CREATE TABLE run_configs (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    config TEXT NOT NULL
  );
  `,
];

/**
 * 試行の pid に入れる「起動しようとしている」印。起動してから実際の pid を書くまでの間に親が落ちても、
 * recoverInterrupted がその実行を片付けないようにする
 */
export const PID_SPAWNING = -1;

/** プロセスグループにまだプロセスが残っているか。権限がなくて確かめられないものは、残っているとみなす */
export function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

type Row = Record<string, SQLInputValue>;

const str = (v: SQLInputValue | undefined): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: SQLInputValue | undefined): number | undefined =>
  typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : undefined;

/** 記録するログの理由の長さの上限 (文字数)。超えた分は切って、切ったことが分かる印を付ける */
export const MAX_LOG_REASON_CHARS = 500;
const LOG_REASON_CUT_MARK = "…（以下略）";

/**
 * ログの理由を、記録できる形にそろえる。理由は OS やライブラリのエラー文から作るので、中身を信じない。
 * - NUL は U+FFFD に替える (SQLite は NUL のところで文字列を切って返すことがある)
 * - 長すぎるものは MAX_LOG_REASON_CHARS 文字で切る (サロゲートペアの途中では切らない)
 * - 空なら、理由なし (undefined) にする
 */
export function normalizeLogReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const clean = reason.replaceAll("\0", "\uFFFD");
  const chars = Array.from(clean);
  if (chars.length <= MAX_LOG_REASON_CHARS) return clean;
  return chars.slice(0, MAX_LOG_REASON_CHARS).join("") + LOG_REASON_CUT_MARK;
}

/** 記録にあるログの状態。記録がない (NULL) か、知らない値なら undefined (分からない) */
function logStatus(
  state: SQLInputValue | undefined,
  reason: SQLInputValue | undefined,
): LogStatus | undefined {
  const s = str(state);
  if (s === undefined || !LOG_STATES.includes(s)) return undefined;
  return compact({ state: s as LogState, reason: str(reason) });
}

/** undefined のプロパティを取り除く (exactOptionalPropertyTypes に合わせるため) */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** runs の行から、動かしているプロセスの記録を読む */
function executorOf(run: Row): Pick<RunRecord, "pid" | "executor"> {
  const mark: ExecutorMark = compact({
    startTime: str(run.pid_start_time),
    pidNs: str(run.pid_ns),
    bootId: str(run.boot_id),
    timeNs: str(run.time_ns),
    daemonLock: str(run.daemon_lock),
  });
  return compact({ pid: num(run.pid), executor: Object.keys(mark).length ? mark : undefined });
}

/** running と記録されている実行の、動かしているプロセスの記録 */
export type RunningRun = Pick<RunRecord, "id" | "startedAt" | "pid" | "executor">;

const runningRunOf = (r: Row): RunningRun => ({
  id: str(r.id) as string,
  startedAt: str(r.started_at) as string,
  ...executorOf(r),
});

/** 同じ実行 ID の、別の登録 (後継) と取り違えないための照合。claimed は、動かし始められていたか (claimedAt があるか) */
export interface ExpectedRun {
  startedAt: string;
  pid: number | undefined;
  claimed: boolean;
}

export interface CloseOptions {
  /** 指定すると、いまの記録がこれと同じときだけ閉じる */
  expect?: ExpectedRun;
  /** 終わりを見届けずに閉じる。recoveredAt を入れる */
  recovered?: boolean;
  /** プロセスを起動した (しかけた) まま終わっていない試行に入れる、止まったことを確かめていないという説明 (AttemptRecord.unstopped) */
  unstopped?: string;
  /** false なら、ほかの接続がロックしているときに待たずに失敗する */
  wait?: boolean;
}

const expectedOf = (run: Row): ExpectedRun => ({
  startedAt: str(run.started_at) as string,
  pid: num(run.pid),
  claimed: str(run.claimed_at) !== undefined,
});

/** 実行の詳細に入れるプロンプトと検証コマンドの、合わせた文字数の上限 */
export const MAX_DETAIL_CHARS = 1024 * 1024;

/** ほかの接続のロックが外れるのを待つ上限 (ミリ秒) */
const BUSY_TIMEOUT_MS = 5000;
/** WAL への切り替えをやり直す間隔 (ミリ秒) */
const WAL_RETRY_INTERVAL_MS = 20;
const SQLITE_BUSY = 5;

/** SQLITE_BUSY か。errcode には拡張コード (SQLITE_BUSY_RECOVERY など) も入るので、下位 8 ビットで見る */
function isBusy(e: unknown): boolean {
  const errcode = (e as { errcode?: unknown } | null)?.errcode;
  return typeof errcode === "number" && (errcode & 0xff) === SQLITE_BUSY;
}

/** 実行の記録を SQLite に保存する。1 つのリポジトリにつき 1 つのファイル */
export class Store {
  readonly file: string;
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.file = file;
    if (file !== ":memory:") makeRecordDirSync(path.dirname(file));
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA foreign_keys = ON");
      // 実行中に別のプロセス (kantoku status など) から読めるようにする
      this.enableWal();
      this.migrate();
    } catch (e) {
      // 呼び出し側は Store を受け取れず、閉じられない。開いたままにすると、ファイルとロックが残る
      try {
        this.db.close();
      } catch {
        // 閉じられなくても、開けなかった元のエラーを投げる
      }
      throw e;
    }
  }

  /** リポジトリの .kantoku/kantoku.db を開く */
  static forRepo(repo: string): Store {
    return new Store(path.join(repo, ".kantoku", "kantoku.db"));
  }

  close(): void {
    this.db.close();
  }

  /**
   * WAL モードに切り替え、そのあとの操作のために busy_timeout を設定する。
   * まだ WAL でない DB (新しい DB など) では、読み取りのロックを持ったまま書き込みのロックを取りに行く。このとき別の接続が書き込みのロックを持っていると、SQLite は
   * busy_timeout を使わず、すぐに SQLITE_BUSY を返す。失敗した時点で読み取りのロックは外れるので、
   * 少し待ってやり直す。
   * ほかの種類のロック (EXCLUSIVE など) では busy_timeout いっぱいまで待つので、期限の直前に始めた試みが
   * 期限を大きく過ぎないよう、切り替えの間は busy_timeout を 0 にして、待つのはこのループだけにする
   */
  private enableWal(): void {
    this.db.exec("PRAGMA busy_timeout = 0");
    const deadline = performance.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL");
        break;
      } catch (e) {
        if (!isBusy(e) || performance.now() >= deadline) throw e;
      }
      // コンストラクターの中なので、同期で待つ
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAL_RETRY_INTERVAL_MS);
    }
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }

  private version(): number {
    return (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  private migrate(): void {
    if (this.version() >= MIGRATIONS.length) return;
    // CLI と daemon が同時に古い DB を開くこともある。書き込みのロックを取ってから版を読み直し、
    // 別のプロセスがもう移行していれば何もしない (同じ ALTER TABLE を二重に実行しない)
    this.transaction(() => {
      for (let v = this.version(); v < MIGRATIONS.length; v++) {
        this.db.exec(MIGRATIONS[v] as string);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      }
    });
  }

  /** fn を 1 つのトランザクションで行う。fn か COMMIT が失敗したら取り消し、最初に起きたエラーを投げる */
  private transaction<T>(fn: () => T, begin: "BEGIN" | "BEGIN IMMEDIATE" = "BEGIN IMMEDIATE"): T {
    this.db.exec(begin);
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      // ディスクの不足 (SQLITE_FULL) などでは、SQLite が先に自分でロールバックしている。
      // そこで ROLLBACK すると失敗し、元のエラーが隠れてしまう
      try {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
      } catch {
        // ROLLBACK そのものの失敗でも、元のエラーを隠さない
      }
      throw e;
    }
  }

  /**
   * 実行とそのタスクをまとめて登録する。submission を渡すと、同じ key の実行がないことの確認と登録を
   * 1 つのトランザクションで行い、もうあれば何も書かずに SubmissionExistsError を投げる。
   * config は、再実行のために残す設定。渡さなければ、再実行できない
   */
  createRun(
    run: Omit<RunRecord, "endedAt" | "tasks"> & {
      tasks: Omit<TaskRecord, "attempts">[];
      config?: RunConfig;
    },
    submission?: Submission,
  ): void {
    // 書き込みのロックを取る前に済ませる
    const config = run.config && encodeConfig(run.config);
    this.transaction(() => {
      const existing = submission && this.findSubmission(submission.key);
      if (existing) throw new SubmissionExistsError(existing.runId, existing.digest);
      this.db
        .prepare(
          `INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at, pid,
                             pid_start_time, pid_ns, boot_id, time_ns, daemon_lock,
                             submission_key, submission_digest, rerun_of)
           VALUES (:id, :repo, :baseRef, :baseCommit, :taskFile, :concurrency, :status, :startedAt, :pid,
                   :startTime, :pidNs, :bootId, :timeNs, :daemonLock,
                   :submissionKey, :submissionDigest, :rerunOf)`,
        )
        .run({
          id: run.id,
          repo: run.repo,
          baseRef: run.baseRef,
          baseCommit: run.baseCommit,
          taskFile: run.taskFile,
          concurrency: run.concurrency,
          status: run.status,
          startedAt: run.startedAt,
          pid: run.pid ?? null,
          startTime: run.executor?.startTime ?? null,
          pidNs: run.executor?.pidNs ?? null,
          bootId: run.executor?.bootId ?? null,
          timeNs: run.executor?.timeNs ?? null,
          daemonLock: run.executor?.daemonLock ?? null,
          submissionKey: submission?.key ?? null,
          submissionDigest: submission?.digest ?? null,
          rerunOf: run.rerunOf ?? null,
        });
      if (config !== undefined) {
        this.db.prepare("INSERT INTO run_configs (run_id, config) VALUES (?, ?)").run(run.id, config);
      }
      const insertTask = this.db.prepare(
        `INSERT INTO tasks (run_id, id, position, agent, status, branch, worktree)
         VALUES (:runId, :id, :position, :agent, :status, :branch, :worktree)`,
      );
      run.tasks.forEach((t, position) => {
        insertTask.run({
          runId: run.id,
          id: t.id,
          position,
          agent: t.agent,
          status: t.status,
          branch: t.branch,
          worktree: t.worktree,
        });
      });
    });
  }

  /** その key で投入された実行。なければ undefined */
  findSubmission(key: string): { runId: string; digest: string } | undefined {
    const row = this.db.prepare("SELECT id, submission_digest FROM runs WHERE submission_key = ?").get(key) as
      | Row
      | undefined;
    return row && { runId: str(row.id) as string, digest: str(row.submission_digest) ?? "" };
  }

  /** 実行を終える。途中の失敗で閉じ損ねた試行が残っていれば、あわせて閉じる */
  finishRun(runId: string, status: RunStatus, endedAt: string): void {
    this.transaction(() => {
      this.db.prepare("UPDATE runs SET status = :status, ended_at = :endedAt WHERE id = :runId").run({
        runId,
        status,
        endedAt,
      });
      this.db
        .prepare("UPDATE attempts SET ended_at = :endedAt WHERE run_id = :runId AND ended_at IS NULL")
        .run({ runId, endedAt });
    });
  }

  /**
   * 途中で止まった実行を片付ける。状態が running のままで、そのプロセスがもう動いていない実行を
   * interrupted にし、終わっていないタスクと試行も閉じる。実際に閉じた実行の ID を返す。
   * 閉じた実行には recoveredAt を入れる (動かしていた名前空間ごとなくなっていれば、何も残っていないので入れない)。ここで確かめるのは記録にある親と試行のプロセスグループだけで、
   * 別のグループに移った子孫や、試行として記録していない Git の処理が残っていないことは確かめていない。
   * 残っていないかは、worktree を消すとき (clean) に確かめる。
   * daemon の起動時に呼ぶ。次の実行には触れない (安全側に倒す)。
   * - 同じマシンの別のプロセス (kantoku run --local など) が動かしている実行
   * - 動かしているプロセスが、もういないとは言い切れない実行 (別のコンテナのものなど。決め方は sightExecutor)
   * - pid のない実行。pid を記録する前の版の CLI が、まだ動かしているかもしれないため
   * - 終わっていない試行のエージェントや検証のプロセスグループが残っている実行、起動しかけの試行がある実行。親だけが落ちても、
   *   子が worktree を使い続けていることがあるため (動かしていた名前空間ごとなくなっていれば、残っていない)
   * 触れずに残った実行は、利用者が kantoku close で閉じる
   */
  recoverInterrupted(
    endedAt: string,
    isAlive: (pid: number) => boolean = processAlive,
    isGroupAlive: (pgid: number) => boolean = processGroupAlive,
    view: Partial<ExecutorView> = {},
  ): string[] {
    const own = ownView({ isAlive, ...view });
    const stopped: { runId: string; expect: ExpectedRun; recovered: boolean }[] = [];
    for (const r of this.db.prepare("SELECT * FROM runs WHERE status = 'running'").all() as Row[]) {
      const runId = str(r.id) as string;
      const seen = sightExecutor(executorOf(r), own);
      if (seen.state !== "dead" || this.openGroups(runId, seen, isGroupAlive).length) continue;
      stopped.push({ runId, expect: expectedOf(r), recovered: !seen.namespaceGone });
    }
    if (!stopped.length) return [];
    // まとめて閉じる。途中で失敗したときに一部だけを閉じると、閉じた実行の ID を呼び出し側に返せない
    const closed: string[] = [];
    this.transaction(() => {
      for (const { runId, expect, recovered } of stopped) {
        if (this.isStill(runId, expect) && this.closeRunRows(runId, endedAt, recovered)) closed.push(runId);
      }
    });
    return closed;
  }

  /**
   * 終わっていない試行のうち、プロセスグループが残っているかもしれないものの pid (起動しかけは PID_SPAWNING)。
   * seen は、実行を動かしていたプロセスの見え方。別の名前空間のもの (hidden) なら番号を比べられないので、どれも残っているものとして扱う
   */
  openGroups(
    runId: string,
    seen: ExecutorSight,
    isGroupAlive: (pgid: number) => boolean = processGroupAlive,
  ): number[] {
    if (seen.namespaceGone) return [];
    const rows = this.db
      .prepare("SELECT pid FROM attempts WHERE run_id = ? AND ended_at IS NULL AND pid IS NOT NULL")
      .all(runId) as Row[];
    return rows
      .map((a) => num(a.pid) as number)
      .filter((pgid) => seen.why === "hidden" || groupMayRemain(pgid, isGroupAlive));
  }

  /** タスクの終わっていない試行に終了時刻を入れる */
  closeOpenAttempts(runId: string, taskId: string, endedAt: string): void {
    this.db
      .prepare(
        "UPDATE attempts SET ended_at = :endedAt WHERE run_id = :runId AND task_id = :taskId AND ended_at IS NULL",
      )
      .run({ runId, taskId, endedAt });
  }

  /**
   * 実行を動かし始める権利を取る。running で、まだ誰も取っていなければ取って true を返す。
   * DB の上で 1 度だけ成功するので、同じ DB を別の名前で開いても、同じ実行を二重に動かさない
   */
  claimRun(runId: string, at: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE runs SET claimed_at = :at WHERE id = :runId AND status = 'running' AND claimed_at IS NULL",
      )
      .run({ runId, at });
    return Number(result.changes) === 1;
  }

  /**
   * 実行を interrupted で閉じる。終わっていないタスクは interrupted にし、終わっていない試行には終了時刻を入れる。
   * running でない実行と、expect と違う実行には何もしない。閉じたら true
   */
  closeRun(runId: string, endedAt: string, opts: CloseOptions = {}): boolean {
    let closed = false;
    const close = () =>
      this.transaction(() => {
        if (opts.expect && !this.isStill(runId, opts.expect)) return;
        closed = this.closeRunRows(runId, endedAt, opts.recovered === true, opts.unstopped);
      });
    if (opts.wait === false) this.withoutWaiting(close);
    else close();
    return closed;
  }

  /** ほかの接続のロックが外れるのを待たずに fn を行う。待つ間は、イベントループごと止まるため */
  private withoutWaiting(fn: () => void): void {
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      fn();
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  /** 実行が、前に見たときと同じものか。トランザクションの中で呼ぶ */
  private isStill(runId: string, expect: ExpectedRun): boolean {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(runId) as Row | undefined;
    if (!row) return false;
    const now = expectedOf(row);
    return now.startedAt === expect.startedAt && now.pid === expect.pid && now.claimed === expect.claimed;
  }

  /**
   * closeRun の本体。トランザクションの中で呼ぶ。
   * recovered は、終わりを見届けずに閉じるときに true にし、recoveredAt を入れる。
   * unstopped は、終わっていない試行のうち、プロセスを起動した (しかけた) ものに入れる説明 (もう入っていれば、そのまま残す)
   */
  private closeRunRows(runId: string, endedAt: string, recovered: boolean, unstopped?: string): boolean {
    const run = this.db
      .prepare(
        `UPDATE runs SET status = 'interrupted', ended_at = :endedAt, recovered_at = :recoveredAt
         WHERE id = :runId AND status = 'running'`,
      )
      .run({ runId, endedAt, recoveredAt: recovered ? endedAt : null });
    if (Number(run.changes) === 0) return false;
    if (unstopped !== undefined) {
      this.db
        .prepare(
          `UPDATE attempts SET unstopped = COALESCE(unstopped, :unstopped)
           WHERE run_id = :runId AND ended_at IS NULL AND pid IS NOT NULL`,
        )
        .run({ runId, unstopped });
    }
    this.db
      .prepare("UPDATE attempts SET ended_at = :endedAt WHERE run_id = :runId AND ended_at IS NULL")
      .run({ runId, endedAt });
    this.db
      .prepare(
        "UPDATE tasks SET status = 'interrupted' WHERE run_id = :runId AND status IN ('pending', 'running', 'verifying')",
      )
      .run({ runId });
    return true;
  }

  updateTask(
    runId: string,
    taskId: string,
    patch: {
      status?: TaskStatus;
      diff?: DiffStat;
      error?: string | null;
      created?: boolean;
      creationMark?: string | null;
      commit?: string;
      offBranch?: boolean;
    },
  ): void {
    const sets: string[] = [];
    const params: Row = { runId, taskId };
    if (patch.created !== undefined) {
      sets.push("created = :created");
      params.created = Number(patch.created);
    }
    if (patch.creationMark !== undefined) {
      sets.push("creation_mark = :creationMark");
      params.creationMark = patch.creationMark;
    }
    if (patch.commit !== undefined) {
      sets.push("commit_sha = :commit");
      params.commit = patch.commit;
    }
    if (patch.offBranch !== undefined) {
      sets.push("off_branch = :offBranch");
      params.offBranch = Number(patch.offBranch);
    }
    if (patch.status !== undefined) {
      sets.push("status = :status");
      params.status = patch.status;
    }
    if (patch.diff !== undefined) {
      sets.push(
        "diff_files = :files, diff_insertions = :insertions, diff_deletions = :deletions, diff_commits = :commits",
      );
      Object.assign(params, patch.diff);
    }
    if (patch.error !== undefined) {
      sets.push("error = :error");
      params.error = patch.error;
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE run_id = :runId AND id = :taskId`).run(params);
  }

  startAttempt(runId: string, taskId: string, attempt: number, startedAt: string): void {
    this.db
      .prepare(
        "INSERT INTO attempts (run_id, task_id, attempt, started_at) VALUES (:runId, :taskId, :attempt, :startedAt)",
      )
      .run({ runId, taskId, attempt, startedAt });
  }

  updateAttempt(
    runId: string,
    taskId: string,
    attempt: number,
    patch: Omit<Partial<AttemptRecord>, "attempt">,
  ): void {
    const { agentLog, verifyLog, ...fields } = patch;
    const columns: Record<keyof typeof fields, string> = {
      startedAt: "started_at",
      endedAt: "ended_at",
      agentExitCode: "agent_exit_code",
      timedOut: "timed_out",
      verifyExitCode: "verify_exit_code",
      costUsd: "cost_usd",
      sessionId: "session_id",
      summary: "summary",
      error: "error",
      pid: "pid",
      unstopped: "unstopped",
    };
    const sets: string[] = [];
    const params: Row = { runId, taskId, attempt };
    for (const [key, value] of Object.entries(fields) as [keyof typeof fields, unknown][]) {
      if (value === undefined) continue;
      sets.push(`${columns[key]} = :${key}`);
      params[key] = typeof value === "boolean" ? Number(value) : (value as SQLInputValue);
    }
    // 検証が終了コードなしで終わった (null) ことと、検証しなかったことを区別する
    if ("verifyExitCode" in patch && patch.verifyExitCode !== undefined) sets.push("verify_ran = 1");
    // ログの状態は、悪い方を残す (complete < incomplete < cut)。cut は incomplete で上書きせず、
    // complete で cut や incomplete を消さない (先に記録した失敗が、後の記録で消えてしまわないように)。
    // 同じ状態どうしは新しい方にする (試行の結果と一緒に書く理由には、重なった原因がそろっている)。
    // SET の右辺はどれも更新前の値を読むので、状態と理由は同じ判断で入れ替わる
    for (const [kind, status] of [
      ["agent", agentLog],
      ["verify", verifyLog],
    ] as const) {
      if (status === undefined) continue;
      const state = `${kind}_log_state`;
      const keep = `((${state} = 'cut' AND :${kind}LogState <> 'cut') OR (${state} IS NOT NULL AND :${kind}LogState = 'complete'))`;
      sets.push(`${kind}_log_reason = CASE WHEN ${keep} THEN ${kind}_log_reason ELSE :${kind}LogReason END`);
      sets.push(`${state} = CASE WHEN ${keep} THEN ${state} ELSE :${kind}LogState END`);
      params[`${kind}LogState`] = status.state;
      params[`${kind}LogReason`] = normalizeLogReason(status.reason) ?? null;
    }
    if (!sets.length) return;
    this.db
      .prepare(
        `UPDATE attempts SET ${sets.join(", ")} WHERE run_id = :runId AND task_id = :taskId AND attempt = :attempt`,
      )
      .run(params);
  }

  /**
   * 実行の記録を返す。runs・tasks・attempts を 1 つの読み取りトランザクションで読むので、
   * 別のプロセスが途中で書き込んでも、ある時点の記録として食い違わない。
   * details なら、残した設定から分かること (rerunnable と、タスクごとの prompt と verify) も入れる。
   * 共通の verify はタスクの数だけ並ぶので、合わせて MAX_DETAIL_CHARS に収まらない分は省く (textOmitted)
   */
  getRun(runId: string, opts: { details?: boolean } = {}): RunRecord | undefined {
    // finally で COMMIT すると、COMMIT も失敗したときに、元の読み取りのエラーが隠れる
    const run = this.transaction(() => this.readRun(runId), "BEGIN");
    if (!run || !opts.details) return run;
    // 設定は登録したあとで変わらないので、別に読んでも食い違わない
    let config: RunConfig | undefined;
    try {
      config = this.storedConfig(runId, run.repo);
    } catch {
      // この版では使えない
    }
    const specs = new Map(config?.tasks.map((t) => [t.id, t]));
    let room = MAX_DETAIL_CHARS;
    const fit = (text: string | undefined) => {
      if (text === undefined || text.length > room) return undefined;
      room -= text.length;
      return text;
    };
    // プロンプトを先に全部のタスクに入れ、残りに verify を入れる
    const prompts = run.tasks.map((t) => fit(specs.get(t.id)?.prompt));
    return {
      ...run,
      rerunnable: run.status !== "running" && config !== undefined,
      tasks: run.tasks.map((t, i) => {
        const spec = specs.get(t.id);
        const prompt = prompts[i];
        const verify = fit(spec?.verify);
        const textOmitted = prompt !== spec?.prompt || verify !== spec?.verify || undefined;
        return compact({ ...t, prompt, verify, textOmitted } as TaskRecord);
      }),
    };
  }

  /**
   * 実行の登録のときに残した設定。残していなければ undefined、この版で使えなければ ConfigError。
   * repo は、設定の対象のリポジトリにするもの
   */
  storedConfig(runId: string, repo: string): RunConfig | undefined {
    // 別の版が上限を超えるものを残していても、読み込まない
    const row = this.db
      .prepare(
        `SELECT CASE WHEN octet_length(config) <= ? THEN config END AS config
         FROM run_configs WHERE run_id = ?`,
      )
      .get(MAX_STORED_CONFIG_BYTES, runId) as Row | undefined;
    if (!row) return undefined;
    const text = str(row.config);
    if (text === undefined) throw configTooLarge();
    return decodeConfig(text, repo);
  }

  /** getRun が runs の行を読んだ直後に呼ばれる。テストで、読み取りの途中に別の書き込みを差し込むために使う */
  protected afterRunRowRead(): void {}

  private readRun(runId: string): RunRecord | undefined {
    const run = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(runId) as Row | undefined;
    if (!run) return undefined;
    this.afterRunRowRead();
    const attempts = this.db
      .prepare("SELECT * FROM attempts WHERE run_id = ? ORDER BY task_id, attempt")
      .all(runId) as Row[];
    const tasks = (
      this.db.prepare("SELECT * FROM tasks WHERE run_id = ? ORDER BY position").all(runId) as Row[]
    ).map((t): TaskRecord => {
      const files = num(t.diff_files);
      return compact({
        id: str(t.id) as string,
        agent: str(t.agent) as AgentKind,
        status: str(t.status) as TaskStatus,
        branch: str(t.branch) as string,
        worktree: str(t.worktree) as string,
        created: num(t.created) === 1,
        creationMark: str(t.creation_mark),
        commit: str(t.commit_sha),
        offBranch: num(t.off_branch) === 1 ? true : undefined,
        diff:
          files === undefined
            ? undefined
            : {
                files,
                insertions: num(t.diff_insertions) ?? 0,
                deletions: num(t.diff_deletions) ?? 0,
                commits: num(t.diff_commits) ?? 0,
              },
        error: str(t.error),
        attempts: attempts
          .filter((a) => a.task_id === t.id)
          .map((a) =>
            compact({
              attempt: num(a.attempt) as number,
              startedAt: str(a.started_at) as string,
              endedAt: str(a.ended_at),
              agentExitCode: a.agent_exit_code === null ? null : num(a.agent_exit_code),
              timedOut: a.timed_out === null ? undefined : num(a.timed_out) === 1,
              verifyExitCode: num(a.verify_ran) === 1 ? (num(a.verify_exit_code) ?? null) : undefined,
              costUsd: num(a.cost_usd),
              sessionId: str(a.session_id),
              summary: str(a.summary),
              error: str(a.error),
              pid: num(a.pid),
              unstopped: str(a.unstopped),
              agentLog: logStatus(a.agent_log_state, a.agent_log_reason),
              verifyLog: logStatus(a.verify_log_state, a.verify_log_reason),
            }),
          ),
      });
    });
    return compact({
      id: str(run.id) as string,
      repo: str(run.repo) as string,
      baseRef: str(run.base_ref) as string,
      baseCommit: str(run.base_commit) as string,
      taskFile: str(run.task_file) as string,
      concurrency: num(run.concurrency) as number,
      status: str(run.status) as RunStatus,
      startedAt: str(run.started_at) as string,
      endedAt: str(run.ended_at),
      ...executorOf(run),
      claimedAt: str(run.claimed_at),
      recoveredAt: str(run.recovered_at),
      rerunOf: str(run.rerun_of),
      tasks,
    });
  }

  /** running と記録されている実行の、動かしているプロセスの記録 */
  runningRuns(): RunningRun[] {
    const rows = this.db.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY started_at").all();
    return (rows as Row[]).map(runningRunOf);
  }

  /**
   * runningRuns と同じものを、DB を変えずに読む。前の版の DB を新しい版に移行せず、ファイルも作らない
   * (-wal だけがあって -shm がないとき (コピーした DB など) は、SQLite が -shm を作る)。
   * DB がない (リンク先がないときも) か、まだ表がなければ、空。読めなければ例外を投げる
   */
  static peekRunningRuns(file: string): RunningRun[] {
    let real: string;
    try {
      real = realpathSync(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    // WAL の DB は、読み取り専用で開いても -wal と -shm を作って残す。どちらのジャーナルもなければ、内容は DB のファイルに
    // そろっているので、変わらないファイルとして (immutable) 読む。ジャーナルがあれば、その内容も合わせて読む
    const whole = !["-wal", "-journal"].some((suffix) => existsSync(real + suffix));
    const db = new DatabaseSync(whole ? `${pathToFileURL(real).href}?immutable=1` : real, {
      readOnly: true,
      timeout: BUSY_TIMEOUT_MS,
    });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'runs'").get()) return [];
      const rows = db
        .prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY started_at")
        .all() as Row[];
      // pid を記録する前の版の DB。だれが動かしていたのかが分からない
      if (rows.some((r) => !("pid" in r)))
        throw new Error("記録が古い形式で、動かしていたプロセスが分かりません");
      return rows.map(runningRunOf);
    } finally {
      db.close();
    }
  }

  /** 実行の一覧を新しい順に返す */
  listRuns(limit = 20): RunSummary[] {
    const rows = this.db
      .prepare(
        `SELECT r.id, r.task_file, r.status, r.started_at, r.ended_at,
                COUNT(t.id) AS task_count,
                SUM(CASE WHEN t.status = 'passed' THEN 1 ELSE 0 END) AS passed_count
         FROM runs r LEFT JOIN tasks t ON t.run_id = r.id
         GROUP BY r.id ORDER BY r.started_at DESC, r.id DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map((r) =>
      compact({
        id: str(r.id) as string,
        taskFile: str(r.task_file) as string,
        status: str(r.status) as RunStatus,
        startedAt: str(r.started_at) as string,
        endedAt: str(r.ended_at),
        taskCount: num(r.task_count) ?? 0,
        passedCount: num(r.passed_count) ?? 0,
      }),
    );
  }

  latestRunId(): string | undefined {
    return this.listRuns(1)[0]?.id;
  }
}
