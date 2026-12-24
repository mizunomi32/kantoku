import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { diffQuery } from "../api/client.ts";
import { useRun } from "../api/live.ts";
import type { Diff } from "../api/records.ts";
import { ApiFailure } from "../api/request.ts";
import { ApiText } from "../components/api-text.tsx";
import { CopyText } from "../components/copy-text.tsx";
import { DiffFileItem } from "../components/diff-file.tsx";
import { Empty, ErrorNotice, Loading } from "../components/feedback.tsx";
import { LiveStatus } from "../components/live-status.tsx";
import { Page } from "../components/page.tsx";
import { TaskStatusLabel } from "../components/record-status.tsx";
import { RunUnavailable } from "../components/run-unavailable.tsx";
import { shellCommand } from "../text/shell.ts";

/** 初めから開いておくファイルの行数と、その合計 */
const OPEN_FILE_LINES = 300;
const OPEN_TOTAL_LINES = 1500;

/** 初めから開いておくファイル。大きいものと、中身を出せないものは閉じておく */
function initiallyOpen({ files }: Diff): Set<number> {
  const open = new Set<number>();
  let total = 0;
  files.forEach(({ lines, omitted }, i) => {
    if (omitted || !lines.length || lines.length > OPEN_FILE_LINES) return;
    total += lines.length;
    if (total <= OPEN_TOTAL_LINES) open.add(i);
  });
  return open;
}

/** 1 つのタスクの変更の画面 */
export function TaskDiffPage({ runId, taskId }: { runId: string; taskId: string }) {
  const { run, live, error, refetch } = useRun(runId);
  const running = run?.status === "running";
  const task = run?.tasks.find((t) => t.id === taskId);
  return (
    <Page title={`${taskId} の変更`}>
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
      {run && ((running && live === "ended") || error) && (
        <LiveStatus live={live} error={error} onRetry={refetch} />
      )}
      {!run && !error && <Loading />}
      {run && !task && (
        <Empty title="このタスクはありません">
          <p>
            実行 <ApiText>{runId}</ApiText> に、この名前のタスクはありません。
          </p>
        </Empty>
      )}
      {task &&
        (task.commit === undefined ? (
          <Empty title="コミットの記録がありません">
            {running && <p>タスクが終わると、ここに変更が出ます。</p>}
          </Empty>
        ) : (
          <TaskDiff key={task.commit} runId={runId} taskId={taskId} commit={task.commit} />
        ))}
    </Page>
  );
}

function TaskDiff({ runId, taskId, commit }: { runId: string; taskId: string; commit: string }) {
  const { data, error, refetch } = useQuery(diffQuery(runId, taskId, commit));
  if (data) return <DiffView diff={data.diff} onRetry={refetch} />;
  if (!error) return <Loading>変更を読み込んでいます</Loading>;
  if (error instanceof ApiFailure && error.code === "commit_gone") {
    return (
      <Empty title="比べるコミットが、リポジトリにもうありません">
        <p>kantoku clean でブランチを消したあとなど、Git が片付けた変更は見られません。</p>
      </Empty>
    );
  }
  return <ErrorNotice title="変更を読めませんでした" error={error} onRetry={refetch} />;
}

function DiffView({ diff, onRetry }: { diff: Diff; onRetry: () => unknown }) {
  const [open, setOpen] = useState(() => initiallyOpen(diff));
  const toggle = useCallback((index: number) => {
    setOpen((open) => {
      const next = new Set(open);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  }, []);
  const { files, totalFiles, insertions, deletions } = diff;
  const command = shellCommand("git diff", `${diff.base.slice(0, 12)}..${diff.commit.slice(0, 12)}`);
  const count = (n: number) => n.toLocaleString("ja-JP");
  if (totalFiles === 0 && !diff.incompleteList) return <Empty title="変更はありません" />;
  const partial = files.filter((f) => (f.omitted && f.omitted !== "binary") || f.cutLines).length;
  const slow = diff.incompleteList || files.some((f) => f.omitted === "time");
  return (
    <>
      <p className="diff-total">
        {count(totalFiles)} ファイル{diff.incompleteList && "以上"}
        {insertions !== undefined && deletions !== undefined && ` +${count(insertions)} -${count(deletions)}`}
      </p>
      {(partial > 0 || totalFiles > files.length || slow) && (
        <div className="notice notice-warn">
          <p className="notice-title">一部だけを表示しています</p>
          {diff.incompleteList && (
            <p>変わったファイルが多すぎるか、時間がかかりすぎて、数え終えていません。</p>
          )}
          {totalFiles > files.length && (
            <p>残りの {count(totalFiles - files.length)} ファイルは、一覧に出していません。</p>
          )}
          {partial > 0 && <p>{count(partial)} ファイルで、中身の全部か一部を出していません。</p>}
          {command && (
            <>
              <p>全部を見るには、リポジトリで次のコマンドを使ってください。</p>
              <CopyText text={command} label="変更を確認するコマンド" />
            </>
          )}
          {slow && (
            <button type="button" onClick={() => void onRetry()}>
              もう一度読み込む
            </button>
          )}
        </div>
      )}
      <ul className="diff-files">
        {files.map((file, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
          <DiffFileItem key={i} file={file} index={i} open={open.has(i)} onToggle={toggle} />
        ))}
      </ul>
    </>
  );
}
