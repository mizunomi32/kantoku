import { sanitizeLine } from "@kantoku/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef } from "react";
import { healthQuery } from "../api/client.ts";
import { session } from "../session.ts";
import { ApiText } from "./api-text.tsx";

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
        {children}
      </main>
    </>
  );
}
