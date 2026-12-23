import type { ReactNode } from "react";
import type { Live } from "../api/live.ts";
import { ErrorNotice } from "./feedback.tsx";

const LIVE_TEXT: Partial<Record<Live, string>> = {
  live: "変化があると、自動で更新します",
  lost: "イベントを受け取れないので、5 秒ごとに読み直しています",
  failed: "イベントを受け取れないので、5 秒ごとに読み直しています",
};

/**
 * 表示している内容が、いまの状態かどうか。止まったときも、最後に読めた内容は残したまま、その上に出す。
 * children は、unmanaged のときの説明
 */
export function LiveStatus({
  live,
  error,
  onRetry,
  children,
}: {
  live: Live;
  /** 最後の読み直しの失敗 */
  error: Error | null;
  onRetry: () => unknown;
  children?: ReactNode;
}) {
  if (live === "ended") {
    return (
      <div className="notice notice-bad" role="alert">
        <p className="notice-title">daemon が止まりました</p>
        <p>
          下は、最後に読めた内容です。daemon を起動し直したら、<code>kantoku web</code> の URL
          を開いてください。
        </p>
      </div>
    );
  }
  if (error) {
    return (
      <ErrorNotice
        title="最新の状態を読めません（下は、最後に読めた内容です）"
        error={error}
        onRetry={onRetry}
      />
    );
  }
  // つなぐ間も高さを空けておき、つながったときに下の内容を動かさない
  return <div className="live">{live === "unmanaged" ? children : LIVE_TEXT[live]}</div>;
}
