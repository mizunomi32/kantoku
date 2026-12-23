import { formatCodexLine, formatStreamJsonLine, sanitizeLine } from "@kantoku/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { runQuery } from "../api/client.ts";
import { followEvents } from "../api/events.ts";
import { Empty, ErrorNotice, Loading } from "../components/feedback.tsx";
import { LogPanel } from "../components/log-panel.tsx";
import { Page } from "../components/page.tsx";
import { type TaskLogSearch, taskLogLink } from "../log/link.ts";
import type { LineFormat } from "../log/window.ts";

/** 行ごとの整形ができるエージェント */
const FORMATS: Partial<Record<string, LineFormat>> = {
  claude: formatStreamJsonLine,
  codex: formatCodexLine,
};

/** イベントを受け取れない間に、実行の記録を取り直す間隔 */
export const POLL_MS = 5000;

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
  const query = runQuery(runId);
  // イベントを受け取れているか。この daemon が動かしていない実行 (kantoku run --local など) は 409 になる
  const [live, setLive] = useState(false);
  const { data, error, refetch } = useQuery({
    ...query,
    refetchInterval: ({ state }) => (state.data?.run.status === "running" && !live ? POLL_MS : false),
  });
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: query.queryKey });
  const running = data?.run.status === "running";

  // 動いている間は、試行の始まりと終わりを受け取り、記録を取り直す
  useEffect(() => {
    if (!running) return;
    const sync = () => void queryClient.invalidateQueries({ queryKey: runQuery(runId).queryKey });
    const close = followEvents({
      runId,
      onSync: sync,
      onEvent: sync,
      onState: (state) => setLive(state.kind === "open"),
    });
    return () => {
      close();
      setLive(false);
    };
  }, [running, runId, queryClient]);

  const task = data?.run.tasks.find((t) => t.id === taskId);
  return (
    <div className="log-page">
      <Page title={`${sanitizeLine(taskId)} のログ`}>
        {error && (
          <ErrorNotice title="実行の記録を読めませんでした" error={error} onRetry={() => void refetch()} />
        )}
        {!data && !error && <Loading />}
        {data && !task && (
          <Empty title="このタスクはありません">
            <p>
              実行 <code>{sanitizeLine(runId)}</code> に、この名前のタスクはありません。
            </p>
          </Empty>
        )}
        {task && task.attempts.length === 0 && (
          <Empty title="まだ試行が始まっていません">{running && <p>始まると、ここにログが出ます。</p>}</Empty>
        )}
        {task && task.attempts.length > 0 && (
          <TaskLog {...props} search={search} task={task} running={running} onEnded={refresh} />
        )}
      </Page>
    </div>
  );
}

type Run = NonNullable<Awaited<ReturnType<NonNullable<ReturnType<typeof runQuery>["queryFn"]>>>>["run"];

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
  task: Run["tasks"][number];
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
