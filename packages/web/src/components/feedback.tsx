import type { ReactNode } from "react";
import { ApiFailure, ConnectionFailure } from "../api/request.ts";

/** 利用者に見せる、失敗の説明 */
export function describeError(error: unknown): string {
  if (error instanceof ApiFailure || error instanceof ConnectionFailure) return error.message;
  return `画面の内部でエラーが起きました: ${error instanceof Error ? error.message : String(error)}`;
}

/** 失敗の表示。前に取れた内容があれば、消さずにその上に出す */
export function ErrorNotice({
  title,
  error,
  onRetry,
}: {
  /** 何ができなかったか。例: 実行の一覧を読めませんでした */
  title: string;
  error: unknown;
  onRetry?: () => void;
}) {
  return (
    <div className="notice notice-bad" role="alert">
      <p className="notice-title">{title}</p>
      <p>{describeError(error)}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          もう一度読み込む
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
