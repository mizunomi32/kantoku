import { type ReactNode, useState } from "react";
import { ApiFailure, ConnectionFailure } from "../api/request.ts";
import { ApiText } from "./api-text.tsx";

/** 利用者に見せる、失敗の説明。API の文が入るので、ApiText で表示する */
export function describeError(error: unknown): string {
  if (error instanceof ApiFailure || error instanceof ConnectionFailure) return error.message;
  return `画面の内部でエラーが起きました: ${error instanceof Error ? error.message : String(error)}`;
}

/** 失敗の表示。前に取れた内容があれば、消さずにその上に出す */
export function ErrorNotice({
  title,
  error,
  onRetry,
  children,
}: {
  /** 何ができなかったか。例: 実行の一覧を読めませんでした */
  title: string;
  error: unknown;
  /** 読み直す。Promise を返すと、終わるまでボタンが読み込み中になる */
  onRetry?: () => unknown;
  /** 次にできること */
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onRetry?.();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="notice notice-bad" role="alert">
      <p className="notice-title">{title}</p>
      <p>
        <ApiText multiline>{describeError(error)}</ApiText>
      </p>
      {children}
      {onRetry && (
        // disabled にするとフォーカスが外れるので、aria-disabled にする
        <button type="button" aria-disabled={busy} onClick={() => void retry()}>
          {busy ? "読み込んでいます…" : "もう一度読み込む"}
        </button>
      )}
    </div>
  );
}

/** 読み込み中の表示。すぐに終わるときはちらつかないよう、少し遅れて見えるようになる */
export function Loading({ children = "読み込んでいます" }: { children?: ReactNode }) {
  return (
    <p className="loading" role="status">
      {children}
    </p>
  );
}

/** 表示するものが 1 つもないとき。children には、次にできることを書く */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children}
    </div>
  );
}
