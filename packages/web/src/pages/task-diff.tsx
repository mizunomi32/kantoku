import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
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
import { isUnfinished } from "../text/record.ts";
import { shellCommand } from "../text/shell.ts";

/** 初めから開いておくファイルの行数と、その合計 */
const OPEN_FILE_LINES = 300;
const OPEN_TOTAL_LINES = 1500;

/** 名前の変更を、探し切れていない理由 */
const RENAMES_TEXT: Record<NonNullable<Diff["renames"]>, string> = {
  exact: "大きいファイルがあるので、名前の変更は、中身が同じものだけを探しています。",
  some: "削除と追加が多すぎるので、中身も変わった名前の変更は、一部しか探していません。",
  none: "変更が多すぎるか、時間が足りないので、名前の変更を探していません。",
};

/** 初めから開いておくファイル。大きいものと、中身を出せないものは閉じておく */
function initiallyOpen({ files }: Diff): Set<string> {
  const open = new Set<string>();
  let total = 0;
  files.forEach(({ path, lines, omitted }) => {
    if (omitted || !lines.length || lines.length > OPEN_FILE_LINES) return;
    total += lines.length;
    if (total <= OPEN_TOTAL_LINES) open.add(path);
  });
  return open;
}

/** 1 つのタスクの変更の画面 */
export function TaskDiffPage({ runId, taskId }: { runId: string; taskId: string }) {
  const { run, live, stalled, error, refetch } = useRun(runId);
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
      {/* コミットがあれば、変更はもう変わらないので、応答を待っていることは出さない */}
      {run && ((running && (live === "ended" || (stalled && !task?.commit))) || error) && (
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
      {task &&
        (task.commit === undefined ? (
          <Empty title="コミットの記録がありません">
            {running && isUnfinished(task.status) && <p>タスクが終わると、ここに変更が出ます。</p>}
          </Empty>
        ) : (
          <TaskDiff key={task.commit} runId={runId} taskId={taskId} commit={task.commit} />
        ))}
    </Page>
  );
}

function TaskDiff({ runId, taskId, commit }: { runId: string; taskId: string; commit: string }) {
  const { data, error, isFetching, refetch } = useQuery(diffQuery(runId, taskId, commit));
  if (data) return <DiffView diff={data.diff} error={error} busy={isFetching} onRetry={refetch} />;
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

function DiffView({
  diff,
  error,
  busy,
  onRetry,
}: {
  diff: Diff;
  /** 読み直しの失敗 */
  error: Error | null;
  busy: boolean;
  onRetry: () => unknown;
}) {
  const [open, setOpen] = useState(() => initiallyOpen(diff));
  const toggle = useCallback((path: string) => {
    setOpen((open) => {
      const next = new Set(open);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }, []);
  // 読み直して全部そろうとボタンが消えるので、フォーカスを、読み直した内容の先頭に移す
  const total = useRef<HTMLParagraphElement>(null);
  const pressed = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 応答が早いと busy は変わらず、diff だけが変わる
  useEffect(() => {
    if (!pressed.current || busy) return;
    pressed.current = false;
    if (document.activeElement === document.body) total.current?.focus();
  }, [busy, diff]);
  const retry = () => {
    if (busy) return;
    pressed.current = true;
    void onRetry();
  };
  const { files, totalFiles, insertions, deletions } = diff;
  const command = shellCommand("git diff", `${diff.base.slice(0, 12)}..${diff.commit.slice(0, 12)}`);
  const count = (n: number) => n.toLocaleString("ja-JP");
  if (totalFiles === 0 && !diff.incompleteList) return <Empty title="変更はありません" />;
  const partial = files.filter((f) => (f.omitted && f.omitted !== "binary") || f.cutLines).length;
  const slow = diff.incompleteList || files.some((f) => f.omitted === "time");
  return (
    <>
      <p className="diff-total" ref={total} tabIndex={-1}>
        {totalFiles > 0 && `${count(totalFiles)} ファイル${diff.incompleteList ? "以上" : ""}`}
        {insertions !== undefined && deletions !== undefined && ` +${count(insertions)} -${count(deletions)}`}
        {diff.uncounted !== undefined &&
          `（大きすぎて比べていない ${count(diff.uncounted)} ファイルの行数は、入っていません）`}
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
            <button type="button" aria-disabled={busy} onClick={retry}>
              {busy ? "読み込んでいます…" : "もう一度読み込む"}
            </button>
          )}
        </div>
      )}
      {error && !busy && (
        <ErrorNotice title="読み直せませんでした（下は、前に読めた内容です）" error={error} />
      )}
      {diff.renames && (
        <p className="hint">
          {RENAMES_TEXT[diff.renames]}
          ほかの名前の変更は、削除と追加として出ていることがあります
        </p>
      )}
      <ul className="diff-files">
        {files.map((file, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 並びは変わらない
          <DiffFileItem key={i} file={file} open={open.has(file.path)} onToggle={toggle} />
        ))}
      </ul>
    </>
  );
}
