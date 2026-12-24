import { sanitizeLine } from "@kantoku/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import { healthQuery } from "../api/client.ts";
import { session } from "../session.ts";
import { ApiText } from "./api-text.tsx";

/** 開いたリンクのトークンを使わなかったこと。トークンそのものは出さない */
function UnusedLink({ onDismiss }: { onDismiss: () => void }) {
  const { unusedLink } = useSyncExternalStore(session.subscribe, session.getState);
  if (!unusedLink) return null;
  return (
    <div className="notice notice-warn" role="alert">
      <p className="notice-title">
        {unusedLink === "refused"
          ? "リンクのトークンは使えませんでした"
          : "リンクのトークンを確かめられませんでした"}
      </p>
      <p>
        {unusedLink === "refused" ? (
          <>
            リンクが古いか、途中で切れています（トークンは daemon
            を起動するたびに変わります）。前からのトークンを使い続けます。新しいリンクは{" "}
            <code>kantoku web</code> で表示できます。
          </>
        ) : (
          "daemon から正しい応答がなかったので、前からのトークンを使い続けます。それが断られたら、リンクのトークンに替えます。"
        )}
      </p>
      <button type="button" onClick={onDismiss}>
        閉じる
      </button>
    </div>
  );
}

/** すべての画面に共通の枠。どのリポジトリの daemon を見ているかを、いつも出しておく */
export function Frame({ children }: { children: ReactNode }) {
  const { data: health } = useQuery(healthQuery);
  const main = useRef<HTMLElement>(null);
  // 入力欄が消えて、フォーカスが行き場をなくすので、本文に移す
  useEffect(() => {
    if (session.state.typed) main.current?.focus();
  }, []);
  return (
    <>
      <a className="skip" href="#main">
        本文へ移動
      </a>
      <header className="header">
        <Link className="brand" to="/">
          kantoku
        </Link>
        {health && (
          <Link className="header-repo" to="/daemon" title={`接続先の daemon: ${sanitizeLine(health.repo)}`}>
            <ApiText>{health.repo.split("/").filter(Boolean).at(-1) ?? health.repo}</ApiText>
          </Link>
        )}
        {health?.scope === "read" && <span className="header-scope">参照のみ</span>}
      </header>
      <main id="main" ref={main} tabIndex={-1}>
        <UnusedLink
          onDismiss={() => {
            session.dismissUnusedLink();
            main.current?.focus({ preventScroll: true });
          }}
        />
        {children}
      </main>
    </>
  );
}
