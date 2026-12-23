import type { LogKind } from "../api/log.ts";

/** タスクのログの画面の URL */
export const TASK_LOG_PATH = "/runs/$runId/tasks/$taskId/log";

export interface TaskLogSearch {
  /** 省略すると、開いたときの最新の試行 */
  attempt?: number;
  /** 省略すると agent */
  kind?: LogKind;
  /** raw なら、行ごとの整形をしない */
  view?: "raw";
}

/** URL の ? より後ろを読む。知らない値は、指定がなかったものとして扱う */
export function parseTaskLogSearch(search: Record<string, unknown>): TaskLogSearch {
  const { attempt, kind, view } = search;
  return {
    ...(typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt >= 1 ? { attempt } : {}),
    ...(kind === "agent" || kind === "verify" ? { kind } : {}),
    ...(view === "raw" ? { view } : {}),
  };
}

/** タスクのログの画面へのリンク。`<Link {...taskLogLink({ runId, taskId })}>` のように使う */
export const taskLogLink = ({
  runId,
  taskId,
  ...search
}: { runId: string; taskId: string } & TaskLogSearch) =>
  ({ to: TASK_LOG_PATH, params: { runId, taskId }, search }) as const;
