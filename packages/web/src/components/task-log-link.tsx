import { Link } from "@tanstack/react-router";

/** タスクのログの画面 (#93) へのリンク */
export function TaskLogLink({
  runId,
  taskId,
  attempt,
  kind,
}: {
  runId: string;
  taskId: string;
  attempt: number;
  kind: "agent" | "verify";
}) {
  // ログの画面はまだルーターにないので、型の上では、ただの文字列として渡す
  const to: string = "/runs/$runId/tasks/$taskId/log";
  return (
    <Link to={to} params={{ runId, taskId } as never} search={{ attempt, kind } as never}>
      {kind === "agent" ? "エージェントのログ" : "検証のログ"}
      <span className="visually-hidden">（試行 {attempt}）</span>
    </Link>
  );
}
