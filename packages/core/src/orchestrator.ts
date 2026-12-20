import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { type AgentAdapter, adapters as defaultAdapters } from "./agents.ts";
import type { AgentKind, RunConfig, TaskSpec } from "./config.ts";
import {
  addWorktree,
  commitAll,
  type DiffStat,
  diffStat,
  ensureExcluded,
  repoRoot,
  resolveCommit,
} from "./git.ts";
import { type ProcessResult, runProcess } from "./process.ts";
import { type RunRecord, Store, type TaskStatus } from "./store.ts";

export type OrchestratorEvent =
  | { type: "run.started"; runId: string; taskCount: number; concurrency: number }
  | { type: "task.attempt"; taskId: string; attempt: number; agent: AgentKind }
  | { type: "task.verifying"; taskId: string; attempt: number }
  | { type: "task.retry"; taskId: string; attempt: number; reason: string }
  | { type: "task.finished"; taskId: string; status: TaskStatus; diff?: DiffStat; error?: string }
  | { type: "run.finished"; runId: string; status: RunRecord["status"] };

export interface RunOptions {
  /** 記録に残すタスクファイルのパス */
  taskFile: string;
  runId?: string;
  /** abort すると、実行中のエージェントを止め、残りのタスクを interrupted にする */
  signal?: AbortSignal;
  onEvent?: (event: OrchestratorEvent) => void;
  /** 状態の保存先。省略するとリポジトリの .kantoku/kantoku.db */
  store?: Store;
  /** テスト用にアダプターを差し替える */
  adapters?: Record<AgentKind, AgentAdapter>;
  /** SIGTERM から SIGKILL までの猶予 */
  killGraceMs?: number;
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
}

/** エージェントに渡すプロンプトを作る。再試行のときは検証の失敗内容を添える */
export function buildPrompt(task: TaskSpec, feedback?: VerifyFeedback): string {
  const parts = [task.prompt.trimEnd(), "", WORKER_NOTE];
  if (feedback) {
    parts.push(
      "",
      "[前回の試行の結果]",
      `検証コマンド \`${feedback.command}\` が失敗しました。出力の末尾は次のとおりです。原因を調べて修正してください。`,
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

export function taskLogDir(repo: string, runId: string, taskId: string): string {
  return path.join(kantokuDir(repo), "runs", runId, taskId);
}

/** 上限つきで並列に処理する */
async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

const now = () => new Date().toISOString();

/** 締切を過ぎていて検証を起動しなかったときの結果。ログにも理由を残す */
async function skippedVerify(logFile: string): Promise<ProcessResult> {
  const message = "kantoku: 試行の時間上限を過ぎたため、検証コマンドを実行しませんでした\n";
  await appendFile(logFile, message);
  return {
    exitCode: null,
    signal: null,
    timedOut: true,
    aborted: false,
    tail: message,
    events: [],
    headEvents: [],
    durationMs: 0,
  };
}

/** worktree の HEAD。worktree がなければ undefined */
async function headCommit(worktree: string): Promise<string | undefined> {
  try {
    return await resolveCommit(worktree, "HEAD");
  } catch {
    return undefined;
  }
}

/**
 * タスクを並列に実行する。
 * タスクごとに worktree を作り、エージェントを動かし、変更をコミットして検証する。
 * 検証に失敗したら、出力を添えて再試行する。
 */
export async function runTasks(config: RunConfig, opts: RunOptions): Promise<RunRecord> {
  const repo = await repoRoot(config.repo);
  const baseCommit = await resolveCommit(repo, config.base);
  const runId = opts.runId ?? newRunId();
  const store = opts.store ?? Store.forRepo(repo);
  const ownsStore = !opts.store;
  const adapters = opts.adapters ?? defaultAdapters;
  const emit = opts.onEvent ?? (() => {});

  try {
    await ensureExcluded(repo, ".kantoku/");
    store.createRun({
      id: runId,
      repo,
      baseRef: config.base,
      baseCommit,
      taskFile: path.resolve(opts.taskFile),
      concurrency: config.concurrency,
      status: "running",
      startedAt: now(),
      tasks: config.tasks.map((t) => ({
        id: t.id,
        agent: t.agent,
        status: "pending" as const,
        branch: `kantoku/${runId}/${t.id}`,
        worktree: worktreePath(repo, runId, t.id),
      })),
    });
    emit({ type: "run.started", runId, taskCount: config.tasks.length, concurrency: config.concurrency });

    const runner = new TaskRunner({ repo, runId, baseCommit, store, adapters, emit, opts });
    await runPool(config.tasks, config.concurrency, (task) => runner.run(task));

    const status = opts.signal?.aborted ? "interrupted" : "completed";
    store.finishRun(runId, status, now());
    emit({ type: "run.finished", runId, status });
    const record = store.getRun(runId);
    if (!record) throw new Error(`実行 ${runId} の記録が見つかりません`);
    return record;
  } finally {
    if (ownsStore) store.close();
  }
}

interface RunnerContext {
  repo: string;
  runId: string;
  baseCommit: string;
  store: Store;
  adapters: Record<AgentKind, AgentAdapter>;
  emit: (event: OrchestratorEvent) => void;
  opts: RunOptions;
}

interface TaskResult {
  status: TaskStatus;
  diff?: DiffStat;
  error?: string;
}

class TaskRunner {
  private readonly c: RunnerContext;
  /** worktree を作れたタスク */
  private readonly created = new Set<string>();

  constructor(c: RunnerContext) {
    this.c = c;
  }

  async run(task: TaskSpec): Promise<void> {
    const { store, runId, emit } = this.c;
    let result: TaskResult;
    try {
      result = this.c.opts.signal?.aborted ? { status: "interrupted" } : await this.attempts(task);
    } catch (e) {
      result = { status: "error", error: (e as Error).message };
    }
    const commit = this.created.has(task.id)
      ? await headCommit(worktreePath(this.c.repo, runId, task.id))
      : undefined;
    store.updateTask(runId, task.id, {
      status: result.status,
      ...(commit ? { commit } : {}),
      ...(result.diff ? { diff: result.diff } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    emit({ type: "task.finished", taskId: task.id, ...result });
  }

  private async attempts(task: TaskSpec): Promise<TaskResult> {
    const { repo, runId, baseCommit, store, emit, opts } = this.c;
    const adapter = this.c.adapters[task.agent];
    const worktree = worktreePath(repo, runId, task.id);
    const taskDir = taskLogDir(repo, runId, task.id);
    await mkdir(taskDir, { recursive: true });
    await addWorktree(repo, worktree, `kantoku/${runId}/${task.id}`, baseCommit);
    // 既存のブランチや worktree と衝突して作れなかったものは、clean で消さない
    store.updateTask(runId, task.id, { created: true });
    this.created.add(task.id);

    // 時間上限は 1 回の試行 (エージェントと検証の合計) にかける
    let deadline = 0;
    const procOpts = (logFile: string) => ({
      cwd: worktree,
      logFile: path.join(taskDir, logFile),
      timeoutMs: Math.max(1, deadline - Date.now()),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    });

    let feedback: VerifyFeedback | undefined;
    let last: TaskResult = { status: "error", error: "試行が実行されませんでした" };

    for (let attempt = 1; attempt <= task.retries + 1; attempt++) {
      if (opts.signal?.aborted) return { ...last, status: "interrupted" };

      store.startAttempt(runId, task.id, attempt, now());
      store.updateTask(runId, task.id, { status: "running" });
      emit({ type: "task.attempt", taskId: task.id, attempt, agent: task.agent });

      deadline = Date.now() + task.timeoutMinutes * 60_000;
      const ctx = { task, prompt: buildPrompt(task, feedback), worktree, taskDir, attempt };
      const agentRes = await runProcess(adapter.command(ctx), procOpts(`attempt-${attempt}.agent.log`));
      const outcome = await adapter.outcome(ctx, agentRes);
      store.updateAttempt(runId, task.id, attempt, {
        agentExitCode: agentRes.exitCode,
        timedOut: agentRes.timedOut,
        ...outcome,
        ...(agentRes.spawnError ? { error: agentRes.spawnError } : {}),
        ...(agentRes.logError ? { error: `ログを書き込めません: ${agentRes.logError}` } : {}),
      });

      if (agentRes.spawnError) {
        store.updateAttempt(runId, task.id, attempt, { endedAt: now() });
        return { status: "error", error: `エージェントを起動できません: ${agentRes.spawnError}` };
      }

      // 時間切れや中断のときも、途中までの変更は残しておく
      await commitAll(worktree, `kantoku: ${task.id} (attempt ${attempt})`);
      let diff = await diffStat(worktree, baseCommit);

      if (agentRes.logError) {
        store.updateAttempt(runId, task.id, attempt, { endedAt: now() });
        return { status: "error", diff, error: `ログを書き込めません: ${agentRes.logError}` };
      }
      // git の操作を待っている間に中断されることもある
      if (agentRes.aborted || opts.signal?.aborted) {
        store.updateAttempt(runId, task.id, attempt, { endedAt: now() });
        return { status: "interrupted", diff };
      }
      if (agentRes.timedOut) {
        store.updateAttempt(runId, task.id, attempt, { endedAt: now() });
        return { status: "timeout", diff, error: `${task.timeoutMinutes} 分以内に終わりませんでした` };
      }

      const agentFailed = agentRes.exitCode !== 0 || outcome.error !== undefined;
      const agentError = outcome.error ?? `エージェントが終了コード ${agentRes.exitCode} で終了しました`;

      if (!task.verify) {
        store.updateAttempt(runId, task.id, attempt, { endedAt: now() });
        if (diff.files > 0) return { status: "passed", diff };
        return agentFailed ? { status: "error", diff, error: agentError } : { status: "no-changes", diff };
      }

      store.updateTask(runId, task.id, { status: "verifying" });
      emit({ type: "task.verifying", taskId: task.id, attempt });
      // エージェントの後の git の操作などで締切を過ぎていたら、検証は起動せずに時間切れとして扱う
      const verifyRes: ProcessResult =
        Date.now() >= deadline
          ? await skippedVerify(path.join(taskDir, `attempt-${attempt}.verify.log`))
          : await runProcess(
              { command: task.verify, args: [], shell: true },
              procOpts(`attempt-${attempt}.verify.log`),
            );
      store.updateAttempt(runId, task.id, attempt, {
        verifyExitCode:
          verifyRes.timedOut || verifyRes.aborted || verifyRes.logError ? null : verifyRes.exitCode,
        endedAt: now(),
      });
      // 検証がファイルを書き換えることもある (フォーマッターなど)。
      // 合格した内容とブランチを一致させ、中断や時間切れのときも変更を残すため、ここでもコミットする
      if (await commitAll(worktree, `kantoku: ${task.id} (attempt ${attempt}, verify)`)) {
        diff = await diffStat(worktree, baseCommit);
      }

      if (verifyRes.logError)
        return { status: "error", diff, error: `ログを書き込めません: ${verifyRes.logError}` };
      if (verifyRes.aborted || opts.signal?.aborted) return { status: "interrupted", diff };
      if (!verifyRes.timedOut && verifyRes.exitCode === 0) {
        return diff.files > 0 ? { status: "passed", diff } : { status: "no-changes", diff };
      }

      const reason = verifyRes.timedOut
        ? `検証コマンドが、試行の時間上限 (${task.timeoutMinutes} 分) までに終わりませんでした`
        : `検証コマンドが終了コード ${verifyRes.exitCode} で失敗しました`;
      last = { status: "failed", diff, error: reason };
      feedback = { command: task.verify, output: verifyRes.tail.slice(-4000) };
      if (attempt <= task.retries) emit({ type: "task.retry", taskId: task.id, attempt, reason });
    }
    return last;
  }
}
