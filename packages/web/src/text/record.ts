import type { Task } from "../api/records.ts";

/** まだ終わっていないタスクの状態か。知らない状態は、終わったものとして扱う (時間を進め続けない) */
export const isUnfinished = (status: string): boolean =>
  status === "pending" || status === "running" || status === "verifying";

export const taskCost = (task: Task): number => task.attempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0);

export const formatCost = (usd: number): string => `$${usd.toFixed(2)}`;

/** 成功しなかったタスク。kantoku rerun --failed と同じく、変更なしは含めない (やり直しても同じことが多い) */
export const failedTasks = (tasks: readonly Task[]): Task[] =>
  tasks.filter((t) => t.status !== "passed" && t.status !== "no-changes");
