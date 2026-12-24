import { sanitize, sanitizeLine } from "@kantoku/shared";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type SubmitContent, submitBody, submits } from "../api/actions.ts";
import { healthQuery, runConfigQuery } from "../api/client.ts";
import { ApiFailure } from "../api/request.ts";
import { useStart } from "../api/start-once.ts";
import { ApiText } from "../components/api-text.tsx";
import { ConfirmDialog } from "../components/confirm-dialog.tsx";
import { ErrorNotice, Loading } from "../components/feedback.tsx";
import { Announcement } from "../components/live-status.tsx";
import { Page } from "../components/page.tsx";
import { ActionButton, ReadOnly, UnknownStart, useFollow } from "../components/start.tsx";
import { type Draft, editDraft, keepOwn, takeOther, useDraft } from "../draft.ts";
import { type Plan, readPlan } from "../text/task-file.ts";

/** 送る本文の上限。@kantoku/api の MAX_SUBMIT_BYTES と同じ (テストで確かめる) */
export const MAX_BODY_BYTES = 1024 * 1024;
/** 並列数の上限。@kantoku/core の MAX_CONCURRENCY と同じ (テストで確かめる) */
export const MAX_CONCURRENCY = 32;

/** 確認の一覧に並べるタスクの数。多すぎると、画面が止まる */
const SHOWN_TASKS = 200;

const README_URL = "https://github.com/mizunomi32/kantoku#タスクファイル";

const EXAMPLE = `defaults:
  verify: npm test
tasks:
  - id: fix-typo
    prompt: README.md の誤字を直してください。
`;

export interface NewRunSearch {
  /** この実行の内容を元に書き始める。URL に入れるのは ID だけ (内容は入れない) */
  from?: string;
}

export const parseNewRunSearch = ({ from }: Record<string, unknown>): NewRunSearch =>
  typeof from === "string" && from !== "" ? { from } : {};

/** タスクファイルを書くか貼り付けて、実行を始める画面 */
export function NewRunPage({
  from,
  badFrom = false,
}: {
  from?: string | undefined;
  /** URL に from があるのに、実行 ID として読めない */
  badFrom?: boolean;
}) {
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
      {badFrom && (
        <div className="notice notice-bad" role="alert">
          <p className="notice-title">リンクが正しくありません</p>
          <p>
            元にする実行の ID を、URL の <code>from</code>{" "}
            から読み取れませんでした。実行の画面の「この内容を元に書く」から開き直してください。
          </p>
        </div>
      )}
      {health && (
        <NewRun key={health.repo} repo={health.repo} readOnly={health.scope === "read"} from={from} />
      )}
    </Page>
  );
}

/** 確かめてもらう内容。確認の間に書き替わらないよう、押したときのものを持つ */
interface Asking {
  content: SubmitContent;
  plan: Plan;
}

function NewRun({ repo, readOnly, from }: { repo: string; readOnly: boolean; from: string | undefined }) {
  const state = useStart(submits, repo);
  const container = useRef<HTMLDivElement>(null);
  const follow = useFollow(() => submits.forget(repo));
  const { draft, other, failed } = useDraft(repo);
  const pending = state.kind === "unknown" ? state.request.config : undefined;
  const pendingCount = useMemo(() => pending && taskCount(pending), [pending]);
  /** 送る前に分かった間違い。field は、直す欄 */
  const [problem, setProblem] = useState<{ field: "config" | "concurrency"; message: string }>();
  const [asking, setAsking] = useState<Asking>();
  const [erasing, setErasing] = useState(false);
  const configInput = useRef<HTMLTextAreaElement>(null);
  const concurrencyInput = useRef<HTMLInputElement>(null);
  const id = useId();

  /** 内容を入れた、元の実行 */
  const [filledFrom, setFilledFrom] = useState<string>();
  const navigate = useNavigate();
  /** 元の実行の内容を扱い終えた。読み直したときに、もう一度入れようとしないよう、URL からも消す */
  const settle = (runId?: string) => {
    setFilledFrom(runId);
    // 入れないと選んだら、触ったのと同じ。URL から消えるまでの間に、空だからといって入れない
    setTouched(runId === undefined);
    void navigate({ to: "/new", search: {}, replace: true });
  };

  /** 利用者が内容に触ったか。触ったあとは、空でも、前の実行の内容を勝手には入れない */
  const [touched, setTouched] = useState(false);
  const send = (started: Parameters<typeof follow>[0]) => {
    // 始まると下書きは空になる。そこへ、選んでいない前の実行の内容を入れない
    setTouched(true);
    void follow(started);
  };
  /** この画面で最後に入力した内容 */
  const typed = useRef(draft);
  const type = (change: Partial<Draft>) => {
    setTouched(true);
    typed.current = { ...draft, ...change };
    editDraft(repo, change);
  };
  // 入力のほかで内容が替わったら (前の実行、ほかのタブ、消したとき)、前の内容についての間違いは当てはまらない。
  // 結果の分からない要求は、始まっているかもしれないので残す
  useEffect(() => {
    const { config, concurrency } = typed.current;
    if (draft.config === config && draft.concurrency === concurrency) return;
    typed.current = draft;
    setProblem(undefined);
    if (submits.get(repo).kind === "refused") submits.forget(repo);
  }, [draft, repo]);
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
          {/* 送っている間は待つ。いまの内容の結果が、替えたあとの内容のものに見えないように */}
          {from !== undefined && !sending && (
            <FromRun
              key={from}
              runId={from}
              draft={draft}
              touched={touched}
              onFill={(config) => {
                editDraft(repo, { config, concurrency: "" });
                settle(from);
              }}
              onKeep={() => settle()}
              onLeave={() => configInput.current?.focus()}
            />
          )}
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
            onChange={(e) => type({ config: e.target.value })}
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
            <p>
              残した内容が出るのは、いまと同じアドレスで開いたときだけです。<code>--port</code> を付けずに
              daemon を起動し直すとアドレスが変わり、前の内容は、ブラウザに残ったまま出なくなります。
            </p>
          </div>
          {failed && (
            <p className="field-error" role="alert">
              このブラウザに書きかけの内容を残せません。画面を閉じるか読み直すと失われます。
            </p>
          )}
          {other && (
            <OtherDraft
              other={other}
              onTake={() => {
                setTouched(true);
                takeOther(repo);
                configInput.current?.focus();
              }}
              onKeep={() => {
                keepOwn(repo);
                configInput.current?.focus();
              }}
            />
          )}
          <details>
            <summary>書き方の例</summary>
            <pre>{EXAMPLE}</pre>
            <p className="hint">
              <code>verify</code> は、このリポジトリのテストのコマンドに替えてください。<code>agent</code>
              （claude、codex、command）を省くと claude、<code>base</code> を省くと HEAD、<code>repo</code>{" "}
              を省くとこの daemon のリポジトリを使います。ほかの項目は、
              <a href={README_URL} target="_blank" rel="noreferrer">
                README（新しいタブで開きます）
              </a>
              にあります。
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
            onChange={(e) => type({ concurrency: e.target.value })}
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
      <Announcement>
        {sending
          ? "実行を始めています"
          : filledFrom !== undefined &&
            `実行 ${filledFrom} の内容を入れました。元のファイルとの違いは、先頭のコメントにあります`}
      </Announcement>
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
            count={pendingCount || undefined}
            error={state.error}
            container={container}
            onResend={readOnly ? undefined : () => send(submits.resend(repo))}
            onForget={() => submits.forget(repo)}
          >
            <p>
              {!readOnly &&
                "送り直すのは、前に送った内容です。いま欄に書いてある内容ではありません。送る先は、この画面がいまつながっている daemon です。SSH のトンネルなどで別のマシンに替えたときは、同じパスのリポジトリでも別のものなので、送り直さないでください。"}
              前に送った内容は、結果が分かるか、この知らせを消すか、タブを閉じるまで、このタブに残ります。
            </p>
          </UnknownStart>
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
            {/* 結果が分からない間は、送り直すための内容も残っているので、「消した」とは言えない */}
            {(draft.config || draft.concurrency) && !sending && state.kind !== "unknown" && !other && (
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
          onConfirm={() => send(submits.start(repo, asking.content))}
        />
      )}
      {erasing && (
        <ConfirmDialog
          title="書いた内容を消しますか"
          confirm="消す"
          cancel="やめる"
          note={
            <p>
              この画面と、このブラウザに残した下書きを消します。元には戻せません。ほかのタブの画面に出ている分は、そちらで消してください。
            </p>
          }
          onClose={() => {
            setErasing(false);
            focusBack();
          }}
          onConfirm={() => {
            setTouched(true);
            editDraft(repo, { config: "", concurrency: "" });
          }}
        />
      )}
    </>
  );
}

/** 前の実行の内容を読んで、書く欄に入れる。書きかけの内容があれば、替える前に選んでもらう */
function FromRun({
  runId,
  draft,
  touched,
  onFill,
  onKeep,
  onLeave,
}: {
  runId: string;
  draft: Draft;
  touched: boolean;
  onFill: (config: string) => void;
  onKeep: () => void;
  /** フォーカスのあるまま消える。行き場をなくさないよう、移す */
  onLeave: () => void;
}) {
  const { data, error, refetch } = useQuery(runConfigQuery(runId));
  const config = data?.config;
  const empty = draft.config === "" && draft.concurrency === "";
  const same = draft.config === config && draft.concurrency === "";
  const automatic = same || (empty && !touched);
  // 応答が届いたときに 1 度だけ入れる。onFill が URL を替えて、この部品を消す
  const fill = useRef(onFill);
  fill.current = onFill;
  useEffect(() => {
    if (config !== undefined && automatic) fill.current(config);
  }, [config, automatic]);
  // 読み直すボタンは、読んでいる間は消える。フォーカスは、消えない入れ物で受ける
  const container = useRef<HTMLDivElement>(null);
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useLayoutEffect(() => {
    const element = container.current;
    return () => {
      if (element?.contains(document.activeElement)) leave.current();
    };
  }, []);
  const retry = () => {
    container.current?.focus({ preventScroll: true });
    return refetch();
  };

  const content = () => {
    if (config === undefined) {
      return error ? (
        <ErrorNotice
          title={`実行 ${sanitizeLine(runId)} の内容を読めませんでした`}
          error={error}
          {...(error instanceof ApiFailure && error.status < 500 ? {} : { onRetry: retry })}
        />
      ) : (
        <Loading>前の実行の内容を読み込んでいます</Loading>
      );
    }
    if (automatic) return null;
    return (
      <div className="notice notice-bad" role="alert">
        <p className="notice-title">{empty ? "前の実行の内容を入れますか" : "書きかけの内容があります"}</p>
        <p>
          {empty ? "下の欄は、いまは空です。" : ""}実行 <ApiText>{runId}</ApiText>{" "}
          {empty
            ? "の内容を入れて、書き始められます。"
            : "の内容に替えると、下の欄に書いてある内容は消え、元には戻せません。"}
        </p>
        <details>
          <summary>前の実行の内容</summary>
          <pre>
            <ApiText multiline>{config}</ApiText>
          </pre>
        </details>
        <div className="notice-buttons">
          <button
            type="button"
            onClick={() => {
              onKeep();
              onLeave();
            }}
          >
            {empty ? "入れずに書く" : "書きかけの内容を残す"}
          </button>
          <button
            type="button"
            onClick={() => {
              onFill(config);
              onLeave();
            }}
          >
            {empty ? "前の実行の内容を入れる" : "前の実行の内容に替える（書きかけの内容は消える）"}
          </button>
        </div>
      </div>
    );
  };
  return (
    <div ref={container} tabIndex={-1} className="from-run">
      {content()}
    </div>
  );
}

/** ほかのタブが下書きを書き替えたとき。どちらも、黙っては消さない */
function OtherDraft({ other, onTake, onKeep }: { other: Draft; onTake: () => void; onKeep: () => void }) {
  return (
    <div className="notice notice-bad" role="alert">
      <p className="notice-title">ほかのタブで、下書きが変わりました</p>
      <p>
        この画面の内容は、どちらを残すか選ぶまで、ブラウザに残しません。画面を閉じるか読み直すと失われます。
      </p>
      {other.config || other.concurrency ? (
        <details>
          <summary>ほかのタブの内容</summary>
          <pre>
            <ApiText multiline>{other.config}</ApiText>
          </pre>
          {other.concurrency && (
            <p>
              並列数: <ApiText>{other.concurrency}</ApiText>
            </p>
          )}
        </details>
      ) : (
        <p>ほかのタブで消したか、実行が始まったので、下書きは空です。</p>
      )}
      <div className="notice-buttons">
        <button type="button" onClick={onKeep}>
          この画面の内容を残す（ほかのタブの内容を上書き）
        </button>
        <button type="button" onClick={onTake}>
          ほかのタブの内容に替える（この画面の内容は消える）
        </button>
      </div>
    </div>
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
          {plan.tasks.slice(0, SHOWN_TASKS).map((t, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: ID は、重なっていることがある。並びは変わらない
            <li key={i}>
              <ApiText>{t.id}</ApiText>{" "}
              <span className="muted">
                <ApiText>{t.agent}</ApiText>
              </span>
            </li>
          ))}
        </ul>
        {plan.tasks.length > SHOWN_TASKS && <p>ほかに {plan.tasks.length - SHOWN_TASKS} 件</p>}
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
