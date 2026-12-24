import type { FeedEvent } from "@kantoku/api";
import { type Query, useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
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
 * - lost: つながらない (繋ぎ直しは続けている) か、接続を手放している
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

/** 読み直しがこの時間で終わらなければ、いまの状態を読めていないものとして扱う。イベントの接続も、この時間でつながらなければ待たない */
export const STALL_MS = 5000;

/**
 * 手放した接続を、試し直すまでの時間。1 度だけ遅かったのなら、これで戻る。画面が多すぎるときに、取っては手放すことを
 * くり返さないよう、手放すたびに倍にする。並んだ画面がそろって試さないように、最大で半分だけ延ばす
 */
export const RECLAIM_MS = 60_000;
const MAX_RECLAIM_MS = 10 * 60_000;
const reclaimDelay = (releases: number) =>
  Math.min(RECLAIM_MS * 2 ** (releases - 1), MAX_RECLAIM_MS) * (1 + Math.random() / 2);

/**
 * イベントを受け取って、実行の記録 (runId を省略すると一覧) を取り直す。
 * enabled が false なら接続しない (終わった実行の記録は変わらない)。
 *
 * ブラウザは 1 つの相手に 6 本ほどしか同時に繋がない。同じ daemon の画面をたくさん並べると、イベントの接続だけで
 * 使い切り、読み直しは空きを待ち続ける。読み直しが進まなければ (stalled)、この画面はイベントの接続を手放して、
 * 一定の間隔の読み直しに切り替える (lost)。空いた接続で、ほかの画面の読み直しも進む。しばらくたつか、
 * 画面が隠れてまた見えたら、試し直す
 */
export function useLive(runId: string | undefined, enabled: boolean): { live: Live; stalled: boolean } {
  const queryClient = useQueryClient();
  const [live, setLive] = useState<Live>("connecting");
  const [stalled, setStalled] = useState(false);
  const [released, setReleased] = useState(false);
  const releases = useRef(0);
  const { queryKey } = runId === undefined ? runsQuery : runQuery(runId);
  const fetching = useIsFetching({ queryKey, exact: true }) > 0;
  useEffect(() => {
    if (!fetching) return;
    const timer = setTimeout(() => setStalled(true), STALL_MS);
    return () => {
      clearTimeout(timer);
      setStalled(false);
    };
  }, [fetching]);
  // つながっているのに読めない時間だけを数える。まだつながっていなければ、手放すものがない
  // (手放したことにすると、遅い経路の最初の読み込みのあとも、イベントを受け取れない)
  const holding = enabled && live === "live" && fetching;
  useEffect(() => {
    if (!holding) return;
    const timer = setTimeout(() => {
      releases.current += 1;
      setReleased(true);
      setLive("lost");
    }, STALL_MS);
    return () => clearTimeout(timer);
  }, [holding]);
  useEffect(() => {
    if (!released) return;
    const onVisibility = () => {
      if (!document.hidden) setReleased(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = setTimeout(() => setReleased(false), reclaimDelay(releases.current));
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [released]);
  useEffect(() => {
    if (!enabled || released) return;
    // 手放したあとの試し直しでは、つながるまで表示も読み直しも変えない
    setLive((live) => (live === "lost" ? live : "connecting"));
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
    // 接続の空きを待っていると、失敗にもならない。つながるまでは、一定の間隔で読み直す
    const timer = setTimeout(() => setLive((live) => (live === "connecting" ? "lost" : live)), STALL_MS);
    return () => {
      clearTimeout(timer);
      close();
      refresher.stop();
    };
  }, [queryClient, runId, enabled, released]);
  return { live, stalled };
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
  const { live, stalled } = useLive(runId, running);
  const query = useQuery({
    ...runQuery(runId),
    // 終わった実行の記録は変わらない
    refetchInterval: (q) =>
      q.state.data && q.state.data.run.status !== "running" ? false : pollInterval(live, SAFETY_POLL_MS)(q),
  });
  const run = query.data?.run;
  if (run && (run.status === "running") !== running) setRunning(run.status === "running");
  return { run, live, stalled, error: useSteadyError(query), refetch: query.refetch };
}
