import { LOG_KIND_LABEL, LOG_STATE_LABEL } from "@kantoku/shared";
import { Link } from "@tanstack/react-router";
import { memo, useId } from "react";
import type { Attempt, Task } from "../api/records.ts";
import { formatCost, isUnfinished, taskCost } from "../text/record.ts";
import { shellArg, shellCommand } from "../text/shell.ts";
import { ApiText } from "./api-text.tsx";
import { CopyText } from "./copy-text.tsx";
import { LongText } from "./long-text.tsx";
import { TaskStatusLabel } from "./record-status.tsx";
import { TaskLogLink } from "./task-log-link.tsx";
import { DateTime, Elapsed } from "./time.tsx";

const isLossy = (log: Attempt["agentLog"]): boolean =>
  log !== undefined && Object.hasOwn(LOG_STATE_LABEL, log.state);

/** 折りたたんだ行に出すエラーの長さ。続きは、開くと読める */
const ERROR_PREVIEW_CHARS = 200;

/** 1 つのタスク。数百件あっても軽いように、詳しい内容は開いたときだけ描く */
export const TaskItem = memo(function TaskItem({
  runId,
  baseCommit,
  runRunning,
  task,
  open,
  onToggle,
}: {
  runId: string;
  baseCommit: string;
  runRunning: boolean;
  task: Task;
  open: boolean;
  onToggle: (taskId: string) => void;
}) {
  const detailId = useId();
  const cost = taskCost(task);
  const active = runRunning && isUnfinished(task.status);
  return (
    <li className="task" data-task={task.id}>
      <div className="task-row">
        <h3>
          <button
            type="button"
            className="disclosure"
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            onClick={() => onToggle(task.id)}
          >
            <ApiText>{task.id}</ApiText>
          </button>
        </h3>
        <TaskStatusLabel status={task.status} />
        <span>
          <ApiText>{task.agent}</ApiText>
        </span>
        <span>試行 {task.attempts.length} 回</span>
        <span>
          経過{" "}
          <Elapsed
            start={task.attempts[0]?.startedAt}
            end={active ? undefined : task.attempts.at(-1)?.endedAt}
            running={active}
          />
        </span>
        <span>
          変更{" "}
          {task.diff && task.diff.files > 0
            ? `${task.diff.files} ファイル +${task.diff.insertions} -${task.diff.deletions}`
            : "-"}
        </span>
        {cost > 0 && <span>{formatCost(cost)}</span>}
      </div>
      {!open && task.error && (
        <p className="task-error">
          <ApiText>{task.error.trim().split("\n", 1)[0]?.slice(0, ERROR_PREVIEW_CHARS) ?? ""}</ApiText>
        </p>
      )}
      {!open && task.attempts.some((a) => a.unstopped !== undefined) && (
        <p className="task-warn">止められなかったプロセスがあります</p>
      )}
      {!open && task.attempts.some((a) => isLossy(a.agentLog) || isLossy(a.verifyLog)) && (
        <p className="task-warn">欠けているかもしれないログがあります</p>
      )}
      {open && (
        <div className="task-detail" id={detailId}>
          <TaskDetail runId={runId} baseCommit={baseCommit} runRunning={runRunning} task={task} />
        </div>
      )}
    </li>
  );
});

function TaskDetail({
  runId,
  baseCommit,
  runRunning,
  task,
}: {
  runId: string;
  baseCommit: string;
  runRunning: boolean;
  task: Task;
}) {
  // 名前をそのまま貼り付けてよいときだけ、コピーのボタンを出す
  const plainBranch = shellArg(task.branch) === task.branch;
  // ブランチに入っていないコミットは、ブランチと比べても出ない
  const compared = task.offBranch && task.commit ? task.commit.slice(0, 12) : task.branch;
  const diff = shellCommand("git diff", `${baseCommit.slice(0, 8)}...${compared}`);
  // 量を数えるのだけに失敗したタスクでも、コミットがあれば変更を見られる
  const changed = task.diff ? task.diff.files > 0 : task.commit !== undefined && task.commit !== baseCommit;
  const merge = shellCommand("git merge --no-ff", task.branch);
  return (
    <>
      {task.error && <LongText label="エラー">{task.error}</LongText>}
      <dl className="facts">
        <dt>ブランチ</dt>
        <dd>
          {plainBranch ? (
            <CopyText text={task.branch} label="ブランチ名" />
          ) : (
            <code>
              <ApiText>{task.branch}</ApiText>
            </code>
          )}
        </dd>
        {task.commit !== undefined && (
          <>
            <dt>{task.status === "passed" ? "合格したコミット" : "最後のコミット"}</dt>
            <dd>
              <code>
                <ApiText>{task.commit.slice(0, 12)}</ApiText>
              </code>
              {task.offBranch ? (
                <p className="task-warn">このコミットは、ブランチに入っていません</p>
              ) : (
                task.status === "passed" && (
                  <p className="hint">ブランチの先頭がこれと違えば、後から変更されています</p>
                )
              )}
            </dd>
          </>
        )}
        {changed && (diff || task.commit !== undefined) && (
          <>
            <dt>変更の確認</dt>
            <dd>
              {task.commit !== undefined && (
                <p>
                  <Link to="/runs/$runId/tasks/$taskId/diff" params={{ runId, taskId: task.id }}>
                    変更を見る
                  </Link>
                </p>
              )}
              {diff && <CopyText text={diff} label="変更を確認するコマンド" />}
            </dd>
          </>
        )}
        {task.status === "passed" && merge && (
          <>
            <dt>マージ</dt>
            <dd>
              <CopyText text={merge} label="マージするコマンド" />
            </dd>
          </>
        )}
      </dl>

      <h4>試行</h4>
      {task.attempts.length === 0 ? (
        <p className="muted">
          {runRunning && isUnfinished(task.status) ? "まだ始まっていません" : "1 度も始まりませんでした"}
        </p>
      ) : (
        <ol className="attempts">
          {task.attempts.map((a) => (
            <AttemptItem
              key={a.attempt}
              runId={runId}
              task={task}
              attempt={a}
              active={runRunning && isUnfinished(task.status)}
            />
          ))}
        </ol>
      )}

      {task.prompt !== undefined && <LongText label="プロンプト">{task.prompt}</LongText>}
      {task.verify !== undefined && <LongText label="検証コマンド">{task.verify}</LongText>}
      {task.textOmitted ? (
        <p className="hint">
          実行全体で長すぎるため、{task.prompt === undefined ? "プロンプト" : "検証コマンド"}
          を省いています
        </p>
      ) : (
        task.prompt === undefined && (
          <p className="hint">この実行には、プロンプトと検証コマンドの記録がありません（前の版の記録など）</p>
        )
      )}
    </>
  );
}

/** エージェントのプロセスの終わり方。まだ分からなければ undefined (動いている間の終了コードは null で届く) */
function agentResult(a: Attempt): string | undefined {
  if (a.timedOut) return "時間切れ";
  if (a.agentExitCode === undefined || (a.agentExitCode === null && a.endedAt === undefined))
    return undefined;
  return a.agentExitCode === null ? "終了コードなし" : `終了コード ${a.agentExitCode}`;
}

function verifyResult(a: Attempt): string | undefined {
  if (a.verifyExitCode === undefined) return undefined;
  if (a.verifyExitCode === null) return a.endedAt === undefined ? undefined : "時間切れか中断";
  return a.verifyExitCode === 0 ? "合格" : `不合格（終了コード ${a.verifyExitCode}）`;
}

function AttemptItem({
  runId,
  task,
  attempt: a,
  active,
}: {
  runId: string;
  task: Task;
  attempt: Attempt;
  active: boolean;
}) {
  const agent = agentResult(a);
  const verify = verifyResult(a);
  const running = active && a.endedAt === undefined;
  const verified =
    verify !== undefined || a.verifyLog !== undefined || (running && task.status === "verifying");
  return (
    <li className="attempt">
      <p className="attempt-row">
        <strong>試行 {a.attempt}</strong>
        <DateTime iso={a.startedAt} />
        <span>
          {a.endedAt === undefined && !running ? (
            "終わりの記録がありません"
          ) : (
            <Elapsed start={a.startedAt} end={a.endedAt} running={running} />
          )}
        </span>
        {agent && <span>エージェント: {agent}</span>}
        {verify && <span>検証: {verify}</span>}
        {(a.costUsd ?? 0) > 0 && <span>{formatCost(a.costUsd ?? 0)}</span>}
      </p>
      <p className="attempt-row">
        <TaskLogLink runId={runId} taskId={task.id} attempt={a.attempt} kind="agent" />
        {verified && <TaskLogLink runId={runId} taskId={task.id} attempt={a.attempt} kind="verify" />}
      </p>
      {(["agent", "verify"] as const).map((kind) => {
        const log = kind === "agent" ? a.agentLog : a.verifyLog;
        if (!log || !isLossy(log)) return null;
        return (
          <p key={kind} className="task-warn">
            {LOG_KIND_LABEL[kind]}のログは{LOG_STATE_LABEL[log.state as keyof typeof LOG_STATE_LABEL]}
            {log.reason && (
              <>
                : <ApiText>{log.reason}</ApiText>
              </>
            )}
          </p>
        );
      })}
      {a.unstopped !== undefined && (
        <div className="task-warn">
          <p>
            止められなかったプロセスがあります{a.pid !== undefined && `（プロセスグループ ${a.pid}）`}:{" "}
            <ApiText multiline>{a.unstopped}</ApiText>
          </p>
        </div>
      )}
      {a.error && a.error !== task.error && (
        <LongText label={`試行 ${a.attempt} のエラー`}>{a.error}</LongText>
      )}
      {a.summary && <LongText label={`試行 ${a.attempt} のまとめ`}>{a.summary}</LongText>}
    </li>
  );
}
