import { sanitize } from "@kantoku/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { type SubmitContent, submitBody, submits } from "../api/actions.ts";
import { healthQuery } from "../api/client.ts";
import { useStart } from "../api/start-once.ts";
import { ApiText } from "../components/api-text.tsx";
import { ConfirmDialog } from "../components/confirm-dialog.tsx";
import { ErrorNotice, Loading } from "../components/feedback.tsx";
import { Page } from "../components/page.tsx";
import { ActionButton, ReadOnly, UnknownStart, useFollow } from "../components/start.tsx";
import { type Draft, readDraft, writeDraft } from "../draft.ts";
import { type Plan, readPlan } from "../text/task-file.ts";

/** 送る本文の上限。@kantoku/api の MAX_SUBMIT_BYTES と同じ (テストで確かめる) */
export const MAX_BODY_BYTES = 1024 * 1024;
/** 並列数の上限。@kantoku/core の MAX_CONCURRENCY と同じ (テストで確かめる) */
export const MAX_CONCURRENCY = 32;

const EXAMPLE = `defaults:
  verify: npm test
tasks:
  - id: fix-typo
    prompt: README.md の誤字を直してください。
`;

/** タスクファイルを書くか貼り付けて、実行を始める画面 */
export function NewRunPage() {
  const { data: health, error, refetch } = useQuery(healthQuery);
  return (
    <Page title="新しい実行">
      <p className="back">
        <Link to="/">実行の一覧</Link>
      </p>
      {!health &&
        (error ? (
          <ErrorNotice title="daemon の情報を読めませんでした" error={error} onRetry={refetch} />
        ) : (
          <Loading />
        ))}
      {health && <NewRun key={health.repo} repo={health.repo} readOnly={health.scope === "read"} />}
    </Page>
  );
}

/** 確かめてもらう内容。確認の間に書き替わらないよう、押したときのものを持つ */
interface Asking {
  content: SubmitContent;
  plan: Plan;
}

function NewRun({ repo, readOnly }: { repo: string; readOnly: boolean }) {
  const state = useStart(submits, repo);
  const container = useRef<HTMLDivElement>(null);
  const follow = useFollow(() => submits.forget(repo));
  const [draft, setDraft] = useState(() => readDraft(repo));
  const [kept, setKept] = useState(true);
  /** 送る前に分かった間違い。field は、直す欄 */
  const [problem, setProblem] = useState<{ field: "config" | "concurrency"; message: string }>();
  const [asking, setAsking] = useState<Asking>();
  const [erasing, setErasing] = useState(false);
  const configInput = useRef<HTMLTextAreaElement>(null);
  const concurrencyInput = useRef<HTMLInputElement>(null);
  const id = useId();

  // ほかの画面から戻ったあとで始まったら、消えた下書きに合わせる
  const started = state.kind === "started";
  useEffect(() => {
    if (started) setDraft(readDraft(repo));
  }, [started, repo]);

  const edit = (change: Partial<Draft>) => {
    const next = { ...draft, ...change };
    setDraft(next);
    setKept(writeDraft(repo, next));
  };
  const reject = (field: "config" | "concurrency", message: string) => {
    submits.forget(repo);
    setProblem({ field, message });
    (field === "config" ? configInput : concurrencyInput).current?.focus();
  };
  const ask = () => {
    if (state.kind === "sending" || state.kind === "unknown") return;
    const typed = draft.concurrency.trim();
    const concurrency = typed === "" ? null : Number(typed);
    if (
      concurrency !== null &&
      !(/^\d+$/.test(typed) && concurrency >= 1 && concurrency <= MAX_CONCURRENCY)
    ) {
      return reject("concurrency", `並列数は、1〜${MAX_CONCURRENCY} の整数にしてください`);
    }
    const content = { config: draft.config, concurrency };
    // 大きすぎる本文は、送っている途中で接続を切られ、届いたか分からなくなることがある
    const bytes = new TextEncoder().encode(JSON.stringify(submitBody(content))).length;
    if (bytes > MAX_BODY_BYTES) {
      return reject("config", `大きすぎて送れません（${bytes} バイト。上限は ${MAX_BODY_BYTES} バイト）`);
    }
    try {
      setAsking({ content, plan: readPlan(draft.config) });
      setProblem(undefined);
    } catch (e) {
      reject("config", (e as Error).message);
    }
  };
  const focusBack = () => (container.current?.querySelector("button") ?? container.current)?.focus();

  const sending = state.kind === "sending";
  const invalid = (field: "config" | "concurrency") => problem?.field === field;
  const problemId = `${id}-problem`;
  return (
    <>
      {!readOnly && (
        <form
          className="new-run"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            ask();
          }}
        >
          <label htmlFor={`${id}-config`}>タスクファイル（YAML）</label>
          {/* name は付けない。スクリプトが動かずに送信されても、内容が URL に入らないようにするため */}
          <textarea
            id={`${id}-config`}
            ref={configInput}
            rows={16}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            value={draft.config}
            aria-invalid={invalid("config")}
            aria-describedby={`${invalid("config") ? `${problemId} ` : ""}${id}-hint`}
            onChange={(e) => edit({ config: e.target.value })}
          />
          <div id={`${id}-hint`} className="hint">
            <p>
              <strong>書いたコマンドは、daemon を動かしている利用者の権限で動きます。</strong>
              ほかの人からもらった内容は、読んで確かめてから始めてください。
            </p>
            <p>
              書いた内容は、実行を始めるか、消すまで、このブラウザに残ります。タブを閉じても、daemon
              を止めても消えません。パスワードなどの秘密は書かないでください。
            </p>
          </div>
          {!kept && (
            <p className="field-error" role="alert">
              このブラウザに書きかけの内容を残せません。画面を閉じると失われます。
            </p>
          )}
          <details>
            <summary>書き方の例</summary>
            <pre>{EXAMPLE}</pre>
            <p className="hint">
              <code>repo</code> は省けます（書くなら、この daemon のリポジトリからの相対パス）。
            </p>
          </details>
          <label htmlFor={`${id}-concurrency`}>並列数（省略できます）</label>
          <input
            id={`${id}-concurrency`}
            ref={concurrencyInput}
            inputMode="numeric"
            autoComplete="off"
            value={draft.concurrency}
            aria-invalid={invalid("concurrency")}
            aria-describedby={`${invalid("concurrency") ? `${problemId} ` : ""}${id}-concurrency-hint`}
            onChange={(e) => edit({ concurrency: e.target.value })}
          />
          <p id={`${id}-concurrency-hint`} className="hint">
            1〜{MAX_CONCURRENCY}。入れると、タスクファイルの <code>concurrency</code> の代わりに使います
          </p>
          {problem && (
            <div id={problemId} className="notice notice-bad" role="alert">
              <p className="notice-title">この内容では始められません</p>
              <p className="problem">
                <ApiText multiline>{problem.message}</ApiText>
              </p>
            </div>
          )}
        </form>
      )}
      <div className="actions" ref={container} tabIndex={-1}>
        {state.kind === "started" && (
          <p role="status">
            実行が始まりました:{" "}
            <Link to="/runs/$runId" params={{ runId: state.runId }}>
              <ApiText>{state.runId}</ApiText>
            </Link>
          </p>
        )}
        {state.kind === "refused" && (
          <ErrorNotice title="実行を始められませんでした" error={state.error}>
            <p>何も始まっていません。書いた内容は残っています。</p>
          </ErrorNotice>
        )}
        {state.kind === "unknown" && (
          <UnknownStart
            what="実行"
            count={taskCount(state.request.config)}
            error={state.error}
            container={container}
            onResend={readOnly ? undefined : () => void follow(submits.resend(repo))}
            onForget={() => submits.forget(repo)}
          />
        )}
        {readOnly ? (
          <ReadOnly action="実行の開始" />
        ) : (
          <div className="buttons">
            {state.kind !== "unknown" && (
              <ActionButton container={container} busy={sending} onPress={ask}>
                {sending ? "実行を始めています…" : "実行を始める…"}
              </ActionButton>
            )}
            {(draft.config || draft.concurrency) && !sending && (
              <ActionButton container={container} onPress={() => setErasing(true)}>
                書いた内容を消す…
              </ActionButton>
            )}
          </div>
        )}
      </div>
      {asking && (
        <StartDialog
          {...asking}
          onClose={() => {
            setAsking(undefined);
            focusBack();
          }}
          onConfirm={() => void follow(submits.start(repo, asking.content))}
        />
      )}
      {erasing && (
        <ConfirmDialog
          title="書いた内容を消しますか"
          confirm="消す"
          cancel="やめる"
          note={<p>この画面と、このブラウザから消します。元には戻せません。</p>}
          onClose={() => {
            setErasing(false);
            focusBack();
          }}
          onConfirm={() => {
            edit({ config: "", concurrency: "" });
            setProblem(undefined);
            if (state.kind === "refused") submits.forget(repo);
          }}
        />
      )}
    </>
  );
}

function StartDialog({
  content,
  plan,
  onClose,
  onConfirm,
}: Asking & { onClose: () => void; onConfirm: () => void }) {
  const hintId = useId();
  const concurrency = content.concurrency ?? plan.concurrency;
  // 見える文字と違う内容が動くのを防ぐ (文字の向きを変える文字など)
  const hidden = sanitize(content.config) !== content.config;
  return (
    <ConfirmDialog
      title="この内容で始めますか"
      confirm={`${plan.tasks.length} 件のタスクを動かす`}
      cancel="やめる"
      onClose={onClose}
      onConfirm={onConfirm}
      note={
        <p>
          <strong>エージェントを動かすので、費用がかかります。</strong>
          {hidden &&
            "見えない制御文字か、文字の向きを変える文字が入っています。見えるとおりの内容ではないかもしれません。"}
        </p>
      }
      describedBy={hintId}
    >
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: キーボードでもスクロールできるようにする */}
      <section className="dialog-tasks" tabIndex={0} aria-label="動かすタスクの一覧">
        <ul>
          {plan.tasks.map((t, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: ID は、重なっていることがある。並びは変わらない
            <li key={i}>
              <ApiText>{t.id}</ApiText>{" "}
              <span className="muted">
                <ApiText>{t.agent}</ApiText>
              </span>
            </li>
          ))}
        </ul>
      </section>
      <p id={hintId} className="hint">
        ベースは、<ApiText>{plan.base}</ApiText> のいまのコミットです。
        {concurrency !== undefined && `並列数は ${concurrency} です。`}
        書き方の細かい間違いや、ベースがあるかどうかは、送ってから daemon が確かめます。間違いがあれば、1
        つも始めずに理由を出します。
      </p>
    </ConfirmDialog>
  );
}

function taskCount(config: string): number | undefined {
  try {
    return readPlan(config).tasks.length;
  } catch {
    return undefined;
  }
}
