import { formatCodexLine, formatStreamJsonLine } from "@kantoku/shared";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useRun } from "../api/live.ts";
import type { Task } from "../api/records.ts";
import { ApiText } from "../components/api-text.tsx";
import { Empty, Loading } from "../components/feedback.tsx";
import { LiveStatus } from "../components/live-status.tsx";
import { LogPanel } from "../components/log-panel.tsx";
import { Page } from "../components/page.tsx";
import { TaskStatusLabel } from "../components/record-status.tsx";
import { RunUnavailable } from "../components/run-unavailable.tsx";
import { type TaskLogSearch, taskLogLink } from "../log/link.ts";
import type { LineFormat } from "../log/window.ts";

/** 行ごとの整形ができるエージェント */
const FORMATS: Partial<Record<string, LineFormat>> = {
  claude: formatStreamJsonLine,
  codex: formatCodexLine,
};

/** ルーターは、いまの URL に合うリンクに aria-current を付ける。URL に余分な指定があるときは、合うと見なさない */
const EXACT = { activeOptions: { exact: true } };

/** 表示の切り替え。URL も変わるので、そのまま人に渡せる */
function Choice({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav className="choice" aria-label={label}>
      {children}
    </nav>
  );
}

/** 1 つのタスクのログの画面 */
export function TaskLogPage(props: { runId: string; taskId: string; search: TaskLogSearch }) {
  const { runId, taskId, search } = props;
  const { run, live, stalled, error, refetch } = useRun(runId);
  const running = run?.status === "running";
  const task = run?.tasks.find((t) => t.id === taskId);
  return (
    <div className="log-page">
      <Page title={`${taskId} のログ`}>
        <p className="back">
          <Link to="/runs/$runId" params={{ runId }}>
            実行 <ApiText>{runId}</ApiText>
          </Link>
          {task && (
            <span className="beside">
              <TaskStatusLabel status={task.status} />
            </span>
          )}
        </p>
        {!run && error && <RunUnavailable error={error} onRetry={refetch} />}
        {run && ((running && (live === "ended" || stalled)) || error) && (
          <LiveStatus live={live} stalled={stalled} error={error} onRetry={refetch} />
        )}
        {!run && !error && <Loading />}
        {run && !task && (
          <Empty title="このタスクはありません">
            <p>
              実行 <ApiText>{runId}</ApiText> に、この名前のタスクはありません。
            </p>
          </Empty>
        )}
        {task && task.attempts.length === 0 && (
          <Empty title="まだ試行が始まっていません">{running && <p>始まると、ここにログが出ます。</p>}</Empty>
        )}
        {task && task.attempts.length > 0 && (
          <TaskLog {...props} search={search} task={task} running={running} onEnded={refetch} />
        )}
      </Page>
    </div>
  );
}

function TaskLog({
  runId,
  taskId,
  search,
  task,
  running,
  onEnded,
}: {
  runId: string;
  taskId: string;
  search: TaskLogSearch;
  task: Task;
  running: boolean;
  onEnded(): void;
}) {
  const latest = Math.max(...task.attempts.map((a) => a.attempt));
  // 次の試行が始まっても、読んでいるログを勝手に切り替えない
  const [initial] = useState(latest);
  const attempt = search.attempt ?? initial;
  const kind = search.kind ?? "agent";
  const record = task.attempts.find((a) => a.attempt === attempt);
  const readable = kind === "agent" ? FORMATS[task.agent] : undefined;
  const format = search.view === "raw" ? undefined : readable;

  const link = (change: TaskLogSearch) => ({
    ...taskLogLink({ runId, taskId, ...search, attempt, ...change }),
    replace: true,
    resetScroll: false,
    ...EXACT,
  });
  const current = (selected: boolean) => (selected ? { "aria-current": true as const } : {});
  const { view: _, ...readableSearch } = search;

  return (
    <>
      <div className="choices">
        <Choice label="試行">
          {task.attempts.map((a) => (
            <Link key={a.attempt} {...link({ attempt: a.attempt })} {...current(a.attempt === attempt)}>
              試行 {a.attempt}
              {running && a.endedAt === undefined && "（実行中）"}
            </Link>
          ))}
        </Choice>
        <Choice label="ログの種類">
          <Link {...link({ kind: "agent" })} {...current(kind === "agent")}>
            エージェント
          </Link>
          <Link {...link({ kind: "verify" })} {...current(kind === "verify")}>
            検証
          </Link>
        </Choice>
        {readable && (
          <Choice label="表示の形">
            <Link
              {...taskLogLink({ runId, taskId, ...readableSearch, attempt })}
              replace
              resetScroll={false}
              {...EXACT}
              {...current(format !== undefined)}
            >
              読みやすく
            </Link>
            <Link {...link({ view: "raw" })} {...current(format === undefined)}>
              そのまま
            </Link>
          </Choice>
        )}
      </div>
      {record ? (
        <LogPanel
          key={`${attempt}/${kind}`}
          source={{ runId, taskId, attempt, kind }}
          format={format}
          recorded={kind === "agent" ? record.agentLog : record.verifyLog}
          verified={record.verifyExitCode !== undefined || record.verifyLog !== undefined}
          onEnded={onEnded}
        />
      ) : (
        <Empty title={`試行 ${attempt} はありません`}>
          <p>上から、ある試行を選んでください。</p>
        </Empty>
      )}
    </>
  );
}
