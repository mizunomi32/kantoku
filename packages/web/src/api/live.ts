import type { FeedEvent } from "@kantoku/api";
import { type Query, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { runQuery, runsQuery } from "./client.ts";
import { followEvents } from "./events.ts";
import { createRefresher } from "./refresher.ts";
import { ApiFailure } from "./request.ts";
import { useSteadyError } from "./steady-error.ts";
import type { StreamState } from "./stream.ts";

/**
 * 自動の更新のようす。
 * - connecting: つないでいる
 * - live: イベントで更新している
 * - ended: daemon が、止まることを伝えて閉じた
 * - lost: つながらない (繋ぎ直しは続けている)
 * - unmanaged: この daemon が動かしている実行ではないので、イベントが届かない
 * - failed: イベントを受け取れない
 */
export type Live = "connecting" | "live" | "ended" | "lost" | "unmanaged" | "failed";

/** 繋ぎ直しの途中の細かい状態では変えない。1 度切れただけでは、切れたことにもしない (表示がちらつくため) */
export function nextLive(live: Live, state: StreamState): Live {
  switch (state.kind) {
    case "open":
      return "live";
    case "waiting":
      if (state.reason === "ended") return "ended";
      return state.failures >= 2 && live !== "ended" ? "lost" : live;
    case "closed":
      return state.reason === "failed" &&
        state.error instanceof ApiFailure &&
        state.error.code === "run_not_managed"
        ? "unmanaged"
        : "failed";
    default:
      return live;
  }
}

/** 一覧に出す内容が変わるイベント */
const LIST_EVENTS: ReadonlySet<FeedEvent["type"]> = new Set(["run.started", "task.finished", "run.finished"]);

/**
 * イベントを受け取って、実行の記録 (runId を省略すると一覧) を取り直す。
 * enabled が false なら接続しない (終わった実行の記録は変わらない)
 */
export function useLive(runId: string | undefined, enabled: boolean): Live {
  const queryClient = useQueryClient();
  const [live, setLive] = useState<Live>("connecting");
  useEffect(() => {
    if (!enabled) return;
    setLive("connecting");
    const { queryKey } = runId === undefined ? runsQuery : runQuery(runId);
    const refresher = createRefresher(() => queryClient.refetchQueries({ queryKey, exact: true }));
    const close = followEvents({
      ...(runId !== undefined ? { runId } : {}),
      onSync: refresher.request,
      onEvent: (e) => {
        if (runId !== undefined || LIST_EVENTS.has(e.type)) refresher.request();
      },
      onState: (state) => setLive((live) => nextLive(live, state)),
    });
    return () => {
      close();
      refresher.stop();
    };
  }, [queryClient, runId, enabled]);
  return live;
}

/** イベントが届かないときに、読み直す間隔 */
export const POLL_MS = 5000;

/** 記録のない実行を探す間隔。記録ができる前に、画面を開いていることがある */
export const MISSING_POLL_MS = 10_000;

/**
 * 一定の間隔での読み直し (useQuery の refetchInterval)。イベントが届いている間は otherwise にする。
 * まだ 1 度も読めていないときは、待てば読めるかもしれない失敗のときだけ読み直す
 */
export const pollInterval =
  (live: Live, otherwise: number | false) =>
  // biome-ignore lint/suspicious/noExplicitAny: どの Query でも使う
  ({ state }: Query<any, Error, any, any>): number | false => {
    if (state.data === undefined) {
      if (!(state.error instanceof ApiFailure) || state.error.status >= 500) return POLL_MS;
      return state.error.code === "run_not_found" ? MISSING_POLL_MS : false;
    }
    return live === "live" || live === "connecting" ? otherwise : POLL_MS;
  };

/** イベントで更新している間も、念のため読み直す間隔 */
const SAFETY_POLL_MS = 30_000;

/** 1 つの実行の記録。動いている間は、自動で更新する。runId が変わったら、使う側を key で作り直す */
export function useRun(runId: string) {
  const [running, setRunning] = useState(false);
  const live = useLive(runId, running);
  const query = useQuery({
    ...runQuery(runId),
    // 終わった実行の記録は変わらない
    refetchInterval: (q) =>
      q.state.data && q.state.data.run.status !== "running" ? false : pollInterval(live, SAFETY_POLL_MS)(q),
  });
  const run = query.data?.run;
  if (run && (run.status === "running") !== running) setRunning(run.status === "running");
  return { run, live, error: useSteadyError(query), refetch: query.refetch };
}
