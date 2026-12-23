import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { healthQuery } from "../api/client.ts";

/** すべての画面に共通の枠。どのリポジトリの daemon を見ているかを、いつも出しておく */
export function Frame({ children }: { children: ReactNode }) {
  const { data: health } = useQuery(healthQuery);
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
          <span className="header-repo" title={health.repo}>
            {health.repo.split("/").filter(Boolean).at(-1) ?? health.repo}
          </span>
        )}
        {health?.scope === "read" && <span className="header-scope">参照のみ</span>}
      </header>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </>
  );
}
