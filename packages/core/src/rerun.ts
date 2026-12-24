import { ConfigError, type RunConfig } from "./config.ts";
import { GitError, resolveCommit } from "./git.ts";
import type { RunRecord, Store } from "./store.ts";

/** 再実行できない理由。API のエラーの code にもそのまま使う */
export type RerunErrorCode =
  | "run_not_found"
  /** 記録が running のまま */
  | "run_not_finished"
  /** 設定を残していないか、この版では使えない */
  | "rerun_unavailable"
  | "unknown_task"
  /** 元の base_ref を、いまは解決できない */
  | "base_not_found";

export class RerunError extends Error {
  override name = "RerunError";
  readonly code: RerunErrorCode;
  constructor(code: RerunErrorCode, message: string, cause?: unknown) {
    super(message, { cause });
    this.code = code;
  }
}

/** 再実行で動かす内容。そのまま prepareRun か runTasks に渡す */
export interface RerunPlan {
  config: RunConfig;
  taskFile: string;
  baseCommit: string;
  rerunOf: string;
}

/** エラーの文に並べる ID の数と、それぞれの長さの上限。要求の中身をそのまま返すと、いくらでも長くなる */
const SHOWN_IDS = 10;
const SHOWN_ID_LENGTH = 64;

function shownIds(ids: string[]): string {
  const shown = ids
    .slice(0, SHOWN_IDS)
    .map((id) => JSON.stringify(id.length > SHOWN_ID_LENGTH ? `${id.slice(0, SHOWN_ID_LENGTH)}…` : id));
  const rest = ids.length - shown.length;
  return shown.join(", ") + (rest > 0 ? ` ほか ${rest} 件` : "");
}

/** 成功しなかったタスクの ID (変更なしは、やり直しても同じことが多いので含めない) */
export const failedTaskIds = (run: RunRecord): string[] =>
  run.tasks.filter((t) => t.status !== "passed" && t.status !== "no-changes").map((t) => t.id);

/**
 * 終わった実行を、同じ設定でもう一度動かす内容を作る。元の実行の記録、ブランチ、worktree には触れない。
 * ベースは、元の base_ref をいま解決したコミット。repo は、store のあるリポジトリ (記録のパスは、リポジトリを移すと古くなる)。
 * tasks は動かすタスクの ID で、省略すると全部。並びは元の実行と同じ。できなければ RerunError
 */
export async function planRerun(
  store: Store,
  repo: string,
  runId: string,
  tasks?: readonly string[],
): Promise<RerunPlan> {
  const run = store.getRun(runId);
  if (!run) throw new RerunError("run_not_found", `実行 ${runId} は見つかりません`);
  if (run.status === "running") {
    throw new RerunError(
      "run_not_finished",
      `実行 ${runId} は実行中として記録されているので、再実行できません。もう動いていないのに残っている記録なら、kantoku close ${runId} で閉じてから、やり直してください`,
    );
  }
  let config: RunConfig | undefined;
  try {
    config = store.storedConfig(runId, repo);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    throw new RerunError("rerun_unavailable", `実行 ${runId} は再実行できません。${e.message}`, e);
  }
  if (!config) {
    throw new RerunError(
      "rerun_unavailable",
      `実行 ${runId} は、設定を記録に残す前の版の kantoku で動かしたものなので、再実行できません。タスクファイルから kantoku run で実行してください（動いている daemon が前の版なら、先に起動し直してください）`,
    );
  }
  if (tasks) {
    const wanted = new Set(tasks);
    const known = new Set(config.tasks.map((t) => t.id));
    const unknown = [...wanted].filter((id) => !known.has(id));
    if (unknown.length || !wanted.size) {
      throw new RerunError(
        "unknown_task",
        unknown.length
          ? `実行 ${runId} に、次のタスクはありません: ${shownIds(unknown)}`
          : "再実行するタスクがありません",
      );
    }
    config = { ...config, tasks: config.tasks.filter((t) => wanted.has(t.id)) };
  }
  let baseCommit: string;
  try {
    baseCommit = await resolveCommit(repo, config.base);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    // その名前のコミットがないとき。リポジトリを読めないときなどは、ほかの文になる
    const missing = e.stderr.includes("Needed a single revision");
    throw new RerunError(
      "base_not_found",
      `元の実行のベース ${JSON.stringify(config.base)} をコミットとして解決できないので、再実行できません${missing ? "（消したか、名前を変えたか、いまのブランチにまだコミットがないのかもしれません）" : ""}: ${e.stderr.trim() || e.message}`,
      e,
    );
  }
  return { config, taskFile: run.taskFile, baseCommit, rerunOf: runId };
}
