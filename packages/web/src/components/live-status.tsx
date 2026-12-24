import type { ReactNode } from "react";
import type { Live } from "../api/live.ts";
import { ConnectionFailure } from "../api/request.ts";
import { ErrorNotice } from "./feedback.tsx";

const LOST = "変化の知らせを受け取っていないので、5 秒ごとに読み直しています";
const STALLED =
  "応答を待っています。下は、最新の状態ではないかもしれません（同じ daemon の画面をたくさん開いていると、読めないことがあります）";
const LIVE_TEXT: Partial<Record<Live, string>> = {
  live: "変化があると、自動で更新します",
  lost: LOST,
  failed: LOST,
};

/**
 * 読み上げで伝える、イベントを受け取らなくなったこと。
 * 応答を待っていること (stalled) は、遅い経路では読み直すたびに出たり消えたりするので、読み上げない
 */
export const lostText = (live: Live) => (live === "lost" || live === "failed" ? LOST : undefined);

/**
 * 読み上げだけで伝える、画面の大きな変化 (実行の終わりなど)。文が変わったときに読まれるように、空でも置いておく。
 * タスクごとの変化は、数が多いので読ませない
 */
export function Announcement({ children }: { children: ReactNode }) {
  return (
    <p className="visually-hidden" role="status">
      {children}
    </p>
  );
}

/**
 * 表示している内容が、いまの状態かどうか。止まったときも、最後に読めた内容は残したまま、その上に出す。
 * children は、unmanaged のときの説明
 */
export function LiveStatus({
  live,
  stalled,
  error,
  onRetry,
  children,
}: {
  live: Live;
  /** 読み直しが進んでいない */
  stalled: boolean;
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
      >
        {error instanceof ConnectionFailure && (
          <p>
            daemon を起動し直したときは、<code>kantoku web</code> の URL を開いてください。
          </p>
        )}
      </ErrorNotice>
    );
  }
  // つなぐ間も高さを空けておき、つながったときに下の内容を動かさない
  return <div className="live">{stalled ? STALLED : live === "unmanaged" ? children : LIVE_TEXT[live]}</div>;
}
