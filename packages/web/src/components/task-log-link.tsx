import { Link } from "@tanstack/react-router";
import { taskLogLink } from "../log/link.ts";

/** タスクのログの画面 へのリンク */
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
  return (
    <Link {...taskLogLink({ runId, taskId, attempt, kind })}>
      {kind === "agent" ? "エージェントのログ" : "検証のログ"}
      <span className="visually-hidden">（試行 {attempt}）</span>
    </Link>
  );
}
