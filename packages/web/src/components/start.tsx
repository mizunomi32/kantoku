import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { ErrorNotice } from "./feedback.tsx";

export type Container = RefObject<HTMLDivElement | null>;

/** 操作のボタン。フォーカスのあるまま消えるときは、入れ物にフォーカスを移して、行き場をなくさない */
export function ActionButton({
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

export function ReadOnly({ action }: { action: string }) {
  return (
    <p className="hint">
      見るだけの（参照用の）トークンで開いているので、{action}
      はできません。操作するには、<code>kantoku web</code> の URL を開いてください
    </p>
  );
}

/** 始まるのを待ち、頼んだ画面をまだ見ていれば、始まった実行に移る。ほかの画面に移っていれば、勝手には移らない */
export function useFollow(forget: () => void) {
  const navigate = useNavigate();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return async (started: Promise<string | undefined>): Promise<void> => {
    const runId = await started;
    if (runId === undefined || !mounted.current) return;
    forget();
    await navigate({ to: "/runs/$runId", params: { runId } });
  };
}

/** 始める要求の結果が分からないときの知らせ。what は、何を始めるか */
export function UnknownStart({
  what,
  count,
  error,
  container,
  onResend,
  onForget,
  children,
}: {
  what: string;
  /** 始まるタスクの数。分からなければ undefined */
  count: number | undefined;
  error: Error;
  container: Container;
  /** なければ、操作のボタンを出さない */
  onResend: (() => void) | undefined;
  onForget: () => void;
  /** ほかに伝えること */
  children?: ReactNode;
}) {
  return (
    <ErrorNotice title={`${what}が始まったか、分かりません`} error={error}>
      {onResend && (
        <p>
          同じ要求を送り直すと、もう始まっていればその実行を開き、まだなら
          {count !== undefined && ` ${count} 件の`}
          タスクをここで始めます（費用がかかります）。二重には始まりません。
        </p>
      )}
      <p>
        {onResend && "送り直さずに"}確かめるには、<Link to="/">実行の一覧</Link>
        で新しい実行がないかを見てください。
        {onResend && `この知らせを消したあとの${what}は、別の実行として始まります。`}
      </p>
      <p>
        daemon を起動し直すと URL が変わることがあり、新しい URL の画面には、この知らせは出ません。
        <code>kantoku web</code> の新しい URL を開き、もう一度動かす前に、一覧を確かめてください。
      </p>
      {children}
      {onResend && (
        <div className="notice-buttons">
          <ActionButton container={container} onPress={onResend}>
            同じ要求を送り直す
          </ActionButton>
          <ActionButton container={container} onPress={onForget}>
            知らせを消す
          </ActionButton>
        </div>
      )}
    </ErrorNotice>
  );
}
