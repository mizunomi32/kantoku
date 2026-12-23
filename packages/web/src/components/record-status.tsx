import { RUN_STATUS_LABEL, sanitizeLine, TASK_STATUS_LABEL } from "@kantoku/shared";
import { StatusLabel, type Tone } from "./status.tsx";

const TASK_TONE: Record<string, Tone> = {
  pending: "neutral",
  running: "active",
  verifying: "active",
  passed: "ok",
  failed: "bad",
  "no-changes": "neutral",
  timeout: "bad",
  error: "bad",
  interrupted: "warn",
};

/** 状態の名前。新しい版の daemon などの、知らない状態は、そのまま出す */
export const recordLabel = (labels: Record<string, string>, status: string) =>
  Object.hasOwn(labels, status) ? (labels[status] ?? status) : sanitizeLine(status);

export function TaskStatusLabel({ status }: { status: string }) {
  const tone = Object.hasOwn(TASK_TONE, status) ? TASK_TONE[status] : undefined;
  return <StatusLabel tone={tone ?? "neutral"}>{recordLabel(TASK_STATUS_LABEL, status)}</StatusLabel>;
}

/** 実行の状態。完了は、すべてのタスクが成功したかで印を変える (数は、呼び出し側で並べて出す) */
export function RunStatusLabel({ status, allPassed }: { status: string; allPassed: boolean }) {
  const tone: Tone =
    status === "running"
      ? "active"
      : status === "completed"
        ? allPassed
          ? "ok"
          : "warn"
        : status === "interrupted"
          ? "warn"
          : "neutral";
  return <StatusLabel tone={tone}>{recordLabel(RUN_STATUS_LABEL, status)}</StatusLabel>;
}
