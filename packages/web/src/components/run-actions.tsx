import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  cancelRun,
  forgetRerun,
  resendRerun,
  startRerun,
  useCancelState,
  useRerunState,
} from "../api/actions.ts";
import { healthQuery } from "../api/client.ts";
import type { Live } from "../api/live.ts";
import type { Run } from "../api/records.ts";
import { ApiFailure } from "../api/request.ts";
import { failedTasks, formatCost, isUnfinished, taskCost } from "../text/record.ts";
import { ApiText } from "./api-text.tsx";
import { ConfirmDialog } from "./confirm-dialog.tsx";
import { ErrorNotice } from "./feedback.tsx";
import { TaskStatusLabel } from "./record-status.tsx";

type Container = RefObject<HTMLDivElement | null>;

/** 操作のボタン。フォーカスのあるまま消えるときは、入れ物にフォーカスを移して、行き場をなくさない */
function ActionButton({
  container,
  busy = false,
  onPress,
  children,
}: {
  container: Container;
  /** 送っている間など、押しても何もしない。disabled にするとフォーカスが外れるので、aria-disabled にする */
  busy?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const element = button.current;
    return () => {
      if (document.activeElement === element) container.current?.focus({ preventScroll: true });
    };
  }, [container]);
  return (
    <button ref={button} type="button" aria-disabled={busy} onClick={() => !busy && onPress()}>
      {children}
    </button>
  );
}

/** 実行に対してできる操作 (取り消し、再実行)。できないときは、理由を出す */
export function RunActions({ run, live, onChanged }: { run: Run; live: Live; onChanged: () => unknown }) {
  const { data: health } = useQuery(healthQuery);
  const container = useRef<HTMLDivElement>(null);
  // 確認を開いている間に実行が終わっても、確認が急に消えないように、ここで持つ
  const [asking, setAsking] = useState<"cancel" | "rerun">();
  const navigate = useNavigate();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** 頼んだ画面をまだ見ていれば、始まった実行に移る。ほかの画面に移っていれば、勝手には移らない */
  const follow = async (started: Promise<string | undefined>) => {
    const runId = await started;
    if (runId === undefined || !mounted.current) return;
    forgetRerun(run.id);
    await navigate({ to: "/runs/$runId", params: { runId } });
  };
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
          onConfirm={(tasks) => void follow(startRerun(run.id, tasks))}
        />
      )}
    </>
  );
}

function ReadOnly({ action }: { action: string }) {
  return (
    <p className="hint">
      見るだけの（参照用の）トークンで開いているので、{action}
      はできません。操作するには、<code>kantoku web</code> の URL を開いてください
    </p>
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
  const state = useRerunState(run.id);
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
        <UnknownRerun
          runId={run.id}
          count={state.request.tasks?.length ?? run.tasks.length}
          error={state.error}
          container={container}
          onResend={readOnly ? undefined : () => void follow(resendRerun(run.id))}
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

function UnknownRerun({
  runId,
  count,
  error,
  container,
  onResend,
}: {
  runId: string;
  count: number;
  error: Error;
  container: Container;
  /** なければ、操作のボタンを出さない */
  onResend: (() => void) | undefined;
}) {
  return (
    <ErrorNotice title="再実行が始まったか、分かりません" error={error}>
      {onResend && (
        <p>
          同じ要求を送り直すと、もう始まっていればその実行を開き、まだなら {count}{" "}
          件のタスクをここで始めます（費用がかかります）。二重には始まりません。
        </p>
      )}
      <p>
        {onResend && "送り直さずに"}確かめるには、<Link to="/">実行の一覧</Link>
        で新しい実行がないかを見てください。
        {onResend && "この知らせを消したあとの再実行は、別の実行として始まります。"}
      </p>
      <p>
        daemon を起動し直すと URL が変わることがあり、新しい URL の画面には、この知らせは出ません。
        <code>kantoku web</code> の新しい URL を開き、もう一度動かす前に、一覧を確かめてください。
      </p>
      {onResend && (
        <div className="notice-buttons">
          <ActionButton container={container} onPress={onResend}>
            同じ要求を送り直す
          </ActionButton>
          <ActionButton container={container} onPress={() => forgetRerun(runId)}>
            知らせを消す
          </ActionButton>
        </div>
      )}
    </ErrorNotice>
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
