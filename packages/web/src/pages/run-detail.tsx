import { TASK_STATUS_LABEL } from "@kantoku/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { healthQuery, runQuery } from "../api/client.ts";
import { pollInterval, useLive } from "../api/live.ts";
import type { Run } from "../api/records.ts";
import { ApiFailure } from "../api/request.ts";
import { useSteadyError } from "../api/steady-error.ts";
import { ApiText } from "../components/api-text.tsx";
import { CopyText } from "../components/copy-text.tsx";
import { Empty, ErrorNotice, Loading } from "../components/feedback.tsx";
import { LiveStatus } from "../components/live-status.tsx";
import { Page } from "../components/page.tsx";
import { RunStatusLabel, TaskStatusLabel } from "../components/record-status.tsx";
import { TaskItem } from "../components/task-item.tsx";
import { DateTime, Elapsed, FreshContext } from "../components/time.tsx";
import { relativePath } from "../text/path.ts";
import { formatCost, taskCost } from "../text/record.ts";
import { shellCommand } from "../text/shell.ts";

/** イベントで更新している間も、念のため読み直す間隔 */
const SAFETY_POLL_MS = 30_000;

/** 1 つの実行。runId が変わったら、key で作り直す */
export function RunDetailPage({ runId }: { runId: string }) {
  const [running, setRunning] = useState(false);
  const live = useLive(runId, running);
  const query = useQuery({
    ...runQuery(runId),
    // 終わった実行の記録は変わらない
    refetchInterval: (q) =>
      q.state.data && q.state.data.run.status !== "running" ? false : pollInterval(live, SAFETY_POLL_MS)(q),
  });
  const run = query.data?.run;
  if (run && (run.status === "running") !== running) setRunning(run.status === "running");
  const error = useSteadyError(query);
  return (
    <Page title={`実行 ${runId}`}>
      <p className="back">
        <Link to="/">実行の一覧</Link>
      </p>
      {!run && error instanceof ApiFailure && error.code === "run_not_found" ? (
        <Empty title="この実行の記録はありません">
          <p>別のリポジトリの daemon につないでいるか、URL が違うかもしれません。</p>
        </Empty>
      ) : (
        !run && error && <ErrorNotice title="実行を読めませんでした" error={error} onRetry={query.refetch} />
      )}
      {!run && !error && <Loading />}
      {run && (
        <FreshContext value={!error && live !== "ended"}>
          {run.status === "running" ? (
            <LiveStatus live={live} error={error} onRetry={query.refetch}>
              この画面の daemon が動かしている実行ではないので、5
              秒ごとに読み直しています。もう動いていなければ、
              <code>kantoku close</code> で閉じられます
            </LiveStatus>
          ) : (
            error && (
              <ErrorNotice
                title="最新の状態を読めません（下は、最後に読めた内容です）"
                error={error}
                onRetry={query.refetch}
              />
            )
          )}
          <RunFacts run={run} />
          <Tasks key={run.id} run={run} />
        </FreshContext>
      )}
    </Page>
  );
}

function RunFacts({ run }: { run: Run }) {
  const { data: health } = useQuery(healthQuery);
  const passed = run.tasks.filter((t) => t.status === "passed").length;
  const cost = run.tasks.reduce((sum, t) => sum + taskCost(t), 0);
  const clean = run.status !== "running" ? shellCommand("kantoku clean", run.id) : undefined;
  return (
    <dl className="facts facts-short">
      <dt>状態</dt>
      <dd>
        <RunStatusLabel status={run.status} allPassed={passed === run.tasks.length} />
        <span className="beside">
          {passed} / {run.tasks.length} 成功
        </span>
        {run.recoveredAt !== undefined && (
          <p className="hint">動かしていたプロセスの終わりを確かめられず、あとから閉じた実行です</p>
        )}
      </dd>
      <dt>開始</dt>
      <dd>
        <DateTime iso={run.startedAt} />
      </dd>
      <dt>{run.recoveredAt === undefined ? "経過" : "閉じるまで"}</dt>
      <dd>
        <Elapsed start={run.startedAt} end={run.endedAt} running={run.status === "running"} />
      </dd>
      <dt>ベース</dt>
      <dd>
        <ApiText>{run.baseRef}</ApiText> @{" "}
        <code>
          <ApiText>{run.baseCommit.slice(0, 8)}</ApiText>
        </code>
      </dd>
      <dt>タスクファイル</dt>
      <dd>
        <ApiText>{relativePath(run.taskFile, health?.repo)}</ApiText>
      </dd>
      <dt>並列数</dt>
      <dd>{run.concurrency}</dd>
      {run.rerunOf !== undefined && (
        <>
          <dt>再実行の元</dt>
          <dd>
            <Link to="/runs/$runId" params={{ runId: run.rerunOf }}>
              <ApiText>{run.rerunOf}</ApiText>
            </Link>
          </dd>
        </>
      )}
      {cost > 0 && (
        <>
          <dt>合計費用</dt>
          <dd>{formatCost(cost)}（費用を報告するエージェントの分だけ）</dd>
        </>
      )}
      {clean && (
        <>
          <dt>片付け</dt>
          <dd>
            <CopyText text={clean} label="片付けるコマンド" />
          </dd>
        </>
      )}
    </dl>
  );
}

/** 実行ごとの、開いているタスク。ログの画面から戻ったときに、元のとおりに開いておく */
export const openTasks = new Map<string, ReadonlySet<string>>();

function Tasks({ run }: { run: Run }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(
    // 1 つだけなら、開いておく
    () => openTasks.get(run.id) ?? new Set(run.tasks.length === 1 ? run.tasks.map((t) => t.id) : []),
  );
  const [filter, setFilter] = useState<string>();
  const toggle = useCallback(
    (taskId: string) =>
      setOpen((open) => {
        const next = new Set(open);
        if (!next.delete(taskId)) next.add(taskId);
        openTasks.set(run.id, next);
        return next;
      }),
    [run.id],
  );
  const counts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { status } of run.tasks) counts.set(status, (counts.get(status) ?? 0) + 1);
    // 絞り込んでいる状態のタスクがなくなっても、ボタン (とフォーカス) は残す
    if (filter !== undefined && !counts.has(filter)) counts.set(filter, 0);
    const order = Object.keys(TASK_STATUS_LABEL);
    return [...counts].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
  }, [run.tasks, filter]);
  // 読んでいる途中のタスクは、状態が変わっても消さない
  const shown =
    filter === undefined ? run.tasks : run.tasks.filter((t) => t.status === filter || open.has(t.id));
  return (
    <>
      <h2>タスク</h2>
      {run.tasks.length === 0 && <p className="muted">タスクの記録がありません</p>}
      {run.tasks.length > 1 && (
        // biome-ignore lint/a11y/useSemanticElements: 入力欄の集まりではない
        <div className="filters" role="group" aria-label="状態で絞り込む">
          <button type="button" aria-pressed={filter === undefined} onClick={() => setFilter(undefined)}>
            すべて {run.tasks.length}
          </button>
          {counts.map(([status, count]) => (
            <button
              key={status}
              type="button"
              aria-pressed={filter === status}
              onClick={() => setFilter(status)}
            >
              <TaskStatusLabel status={status} /> {count}
            </button>
          ))}
        </div>
      )}
      <ul className="tasks">
        {shown.map((task) => (
          <TaskItem
            key={task.id}
            runId={run.id}
            baseCommit={run.baseCommit}
            runRunning={run.status === "running"}
            task={task}
            open={open.has(task.id)}
            onToggle={toggle}
          />
        ))}
      </ul>
    </>
  );
}
