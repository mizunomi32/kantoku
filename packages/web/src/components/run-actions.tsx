import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { cancelRun, reruns, useCancelState } from "../api/actions.ts";
import { healthQuery } from "../api/client.ts";
import type { Live } from "../api/live.ts";
import type { Run } from "../api/records.ts";
import { ApiFailure } from "../api/request.ts";
import { useStart } from "../api/start-once.ts";
import { failedTasks, formatCost, isUnfinished, taskCost } from "../text/record.ts";
import { ApiText } from "./api-text.tsx";
import { ConfirmDialog } from "./confirm-dialog.tsx";
import { ErrorNotice } from "./feedback.tsx";
import { TaskStatusLabel } from "./record-status.tsx";
import { ActionButton, type Container, ReadOnly, UnknownStart, useFollow } from "./start.tsx";

/** 実行に対してできる操作 (取り消し、再実行)。できないときは、理由を出す */
export function RunActions({ run, live, onChanged }: { run: Run; live: Live; onChanged: () => unknown }) {
  const { data: health } = useQuery(healthQuery);
  const container = useRef<HTMLDivElement>(null);
  // 確認を開いている間に実行が終わっても、確認が急に消えないように、ここで持つ
  const [asking, setAsking] = useState<"cancel" | "rerun">();
  const follow = useFollow(() => reruns.forget(run.id));
  const close = () => {
    setAsking(undefined);
    // 開いたボタンは、別のボタンに替わっていることがある
    // 確認の間に、止める操作がなくなっていることもある
    (container.current?.querySelector("button") ?? container.current)?.focus();
  };

  const running = run.status === "running";
  const stopping = useStopping(run);
  const readOnly = health?.scope === "read";
  return (
    <>
      <div className="actions" ref={container} tabIndex={-1}>
        {health &&
          (running && readOnly ? (
            <>
              <span className="hint" role="status">
                {stopping && "この実行は、止めている途中です"}
              </span>
              <ReadOnly action="取り消し" />
            </>
          ) : running ? (
            <Cancel run={run} live={live} container={container} onAsk={() => setAsking("cancel")} />
          ) : (
            <Rerun
              run={run}
              readOnly={readOnly}
              container={container}
              onAsk={() => setAsking("rerun")}
              follow={follow}
            />
          ))}
        {/* 動いている実行に設定が残っているかは、記録からは分からない。なければ、開いた先で理由を出す */}
        {health?.scope === "full" && (running || run.rerunnable === true) && (
          <p>
            <Link to="/new" search={{ from: run.id }}>
              この内容を元に書く
            </Link>
          </p>
        )}
      </div>
      {asking === "cancel" && (
        <CancelDialog
          run={run}
          onClose={close}
          onConfirm={() => void cancelRun(run.id).then(() => onChanged())}
        />
      )}
      {asking === "rerun" && (
        <RerunDialog
          run={run}
          onClose={close}
          onConfirm={(tasks) => void follow(reruns.start(run.id, { tasks }))}
        />
      )}
    </>
  );
}

/** 止めている途中か。記録の cancelling は、ほかのタブや CLI からの取り消しでも、受け付けたときから付く */
const useStopping = (run: Run) => {
  const { kind } = useCancelState(run.id);
  return run.status === "running" && (kind === "stopping" || run.cancelling === true);
};

function Cancel({
  run,
  live,
  container,
  onAsk,
}: {
  run: Run;
  live: Live;
  container: Container;
  onAsk: () => void;
}) {
  const state = useCancelState(run.id);
  const stopping = useStopping(run);
  const failure = state.kind === "failed" && state.error instanceof ApiFailure ? state.error : undefined;
  if (live === "unmanaged" || failure?.code === "run_not_managed") {
    return (
      <p className="hint">
        この daemon が動かしている実行ではないので、ここからは止められません。
        {run.pid !== undefined
          ? `動かしているのは pid ${run.pid} のプロセスと記録されています。`
          : "動かしているプロセスは記録されていません。"}
        <code>kantoku run</code> なら、その端末で Ctrl-C を押すと止まります
      </p>
    );
  }
  // つながるまでは、止められる実行か分からない。daemon が止まったら、頼む相手がいない
  const available = live !== "connecting" && live !== "ended";
  return (
    <>
      {state.kind === "failed" && !stopping && (
        <ErrorNotice
          title={
            failure && failure.status < 500
              ? "実行を止められませんでした"
              : "取り消しが届いたか、分かりません"
          }
          error={state.error}
        >
          {available && <p>まだ動いていれば、もう一度止めてください。続けて頼んでも問題はありません。</p>}
        </ErrorNotice>
      )}
      {available && (
        <ActionButton container={container} busy={stopping || state.kind === "sending"} onPress={onAsk}>
          {stopping || state.kind === "sending" ? "止めています…" : "実行を止める…"}
        </ActionButton>
      )}
      <span className="beside hint" role="status">
        {available && stopping && "エージェントが止まるまで、少しかかることがあります"}
      </span>
    </>
  );
}

function CancelDialog({ run, onClose, onConfirm }: { run: Run; onClose: () => void; onConfirm: () => void }) {
  const stopping = useStopping(run);
  const over = run.status !== "running";
  const unfinished = run.tasks.filter((t) => isUnfinished(t.status)).length;
  return (
    <ConfirmDialog
      title="この実行を止めますか"
      confirm={over || stopping ? undefined : "実行を止める"}
      cancel={over || stopping ? "閉じる" : "止めない"}
      onClose={onClose}
      onConfirm={onConfirm}
      note={
        <p role="status">
          {over
            ? "この実行は、もう終わりました。"
            : stopping
              ? "この実行は、もう止めている途中です。"
              : `動いているエージェントを止め、終わっていない ${unfinished} 件のタスクを中断にします。それまでの変更は、ブランチに残ります。`}
        </p>
      }
    />
  );
}

function Rerun({
  run,
  readOnly,
  container,
  onAsk,
  follow,
}: {
  run: Run;
  /** 参照用のトークンか。前に頼んだ再実行の結果は出すが、操作は出さない */
  readOnly: boolean;
  container: Container;
  onAsk: () => void;
  follow: (started: Promise<string | undefined>) => Promise<void>;
}) {
  const state = useStart(reruns, run.id);
  const cancelled = useCancelState(run.id);
  const sending = state.kind === "sending";
  return (
    <>
      {cancelled.kind === "late" && (
        <p className="hint" role="status">
          止めるよう頼む前に、この実行は終わっていました
        </p>
      )}
      {state.kind === "started" && (
        <p role="status">
          再実行が始まりました:{" "}
          <Link to="/runs/$runId" params={{ runId: state.runId }}>
            <ApiText>{state.runId}</ApiText>
          </Link>
        </p>
      )}
      {state.kind === "refused" && <ErrorNotice title="再実行を始められませんでした" error={state.error} />}
      {state.kind === "unknown" ? (
        <UnknownStart
          what="再実行"
          count={state.request.tasks?.length ?? run.tasks.length}
          error={state.error}
          container={container}
          onResend={readOnly ? undefined : () => void follow(reruns.resend(run.id))}
          onForget={() => reruns.forget(run.id)}
        />
      ) : readOnly ? null : run.rerunnable === true ? (
        <ActionButton container={container} busy={sending} onPress={onAsk}>
          {sending ? "再実行を始めています…" : "再実行…"}
        </ActionButton>
      ) : (
        <p className="hint">
          この実行の設定は、記録に残っていないか、この版では使えないので、再実行できません。タスクファイルから{" "}
          <code>kantoku run</code> で実行してください
        </p>
      )}
      {readOnly && <ReadOnly action="再実行" />}
    </>
  );
}

function RerunDialog({
  run,
  onClose,
  onConfirm,
}: {
  run: Run;
  onClose: () => void;
  onConfirm: (tasks: string[] | null) => void;
}) {
  const failed = failedTasks(run.tasks);
  const choosable = failed.length > 0 && failed.length < run.tasks.length;
  const [onlyFailed, setOnlyFailed] = useState(choosable);
  const tasks = onlyFailed ? failed : run.tasks;
  const cost = tasks.reduce((sum, t) => sum + taskCost(t), 0);
  const name = useId();
  const hintId = useId();
  return (
    <ConfirmDialog
      title="もう一度動かしますか"
      confirm={`${tasks.length} 件のタスクを動かす`}
      cancel="やめる"
      onClose={onClose}
      onConfirm={() => onConfirm(onlyFailed ? failed.map((t) => t.id) : null)}
      note={
        <p>
          <strong>エージェントを動かすので、費用がかかります。</strong>
        </p>
      }
      describedBy={hintId}
    >
      {choosable && (
        <fieldset>
          <legend>動かすタスク</legend>
          <label>
            <input type="radio" name={name} checked={onlyFailed} onChange={() => setOnlyFailed(true)} />
            成功しなかったものだけ（{failed.length} 件。「変更なし」は含みません）
          </label>
          <label>
            <input type="radio" name={name} checked={!onlyFailed} onChange={() => setOnlyFailed(false)} />
            すべて（{run.tasks.length} 件）
          </label>
        </fieldset>
      )}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: キーボードでもスクロールできるようにする */}
      <section className="dialog-tasks" tabIndex={0} aria-label="動かすタスクの一覧">
        <ul>
          {tasks.map((t) => (
            <li key={t.id}>
              <ApiText>{t.id}</ApiText> <TaskStatusLabel status={t.status} />
            </li>
          ))}
        </ul>
      </section>
      {cost > 0 && <p>これらのタスクの前回の費用は {formatCost(cost)} でした（報告された分だけ）。</p>}
      <p id={hintId} className="hint">
        元の実行を始めたときの設定で、新しい実行として動かします。あとで直したタスクファイルは使いません。
        ベースは、<ApiText>{run.baseRef}</ApiText> のいまのコミットです。
      </p>
    </ConfirmDialog>
  );
}
