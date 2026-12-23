import { type RunRecord, type RunSummary, type Store, sightExecutor } from "@kantoku/core";
import {
  type DaemonClient,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_FAILURES,
  DEFAULT_RECONNECT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  findDaemon,
  openStream,
  readApiError,
  readSse,
  type SseMessage,
  withTimeout,
} from "./client.ts";
import { formatRun, RUN_STATUS_LABEL, STATUS_LABEL } from "./format.ts";
import { type Io, sleep, stoppedCode, stopSignal } from "./io.ts";
import { sanitizeLine } from "./sanitize.ts";
import { createPainter, type Painter } from "./screen.ts";

export const DEFAULT_POLL_MS = 1000;
export const DEFAULT_TICK_MS = 1000;

/**
 * 記録は実行中のままなのに、動かしていたプロセスがもういない実行か。
 * 待っても終わらないので、見続けるのをやめる。プロセスの有無を確かめるだけで、シグナルは送らない。
 * 別のコンテナのものなど、もういないとは言い切れない実行は含めない (sightExecutor)
 */
export function runAbandoned(run: RunRecord): boolean {
  return run.status === "running" && sightExecutor(run).state === "dead";
}

export function abandonedMessage(run: RunRecord): string {
  return `実行 ${sanitizeLine(run.id)} を動かしていたプロセス（pid ${run.pid}）はもう動いていません。記録は実行中のままです（kantoku close ${sanitizeLine(run.id)} で閉じられます）`;
}

export type Outcome =
  /** 実行が終わった */
  | { kind: "finished"; run: RunRecord }
  /** Ctrl-C などで中断された */
  | { kind: "aborted" }
  /** daemon を使えないので、DB を読み直す方式に切り替える */
  | { kind: "fallback" }
  /** 見続けられない (記録が消えた、動かしていたプロセスがいない) */
  | { kind: "failed"; message: string };

export interface WatchContext {
  runId: string;
  store: Store;
  io: Io;
  painter: Painter;
  signal: AbortSignal;
  /** 最後に表示した状態 */
  last: { run?: RunRecord };
  /** 画面の下に出す、いまの更新の方式 */
  mode: { text: string };
  /** 最初の接続で Last-Event-ID に入れる id。この id より後のイベントから受け取る。省略すると、いまから後のもの */
  since?: string;
  /**
   * 実行のイベントを受け取る (run が進み具合を表示するのに使う)。返り値は、状態を取り直すか。
   * 指定すると、イベントのたびや繋ぎ直しのたびには状態を取り直さない (続きを受け取れなければ reset が届くので、そのときに取り直す)。
   * 形の違うイベントでは例外を投げてよい (接続の失敗として数える)
   */
  onEvent?: (message: SseMessage) => boolean;
}

/** DB を一定の間隔で読み直す */
async function watchByPolling(ctx: WatchContext): Promise<Outcome> {
  const { store, runId, signal, painter } = ctx;
  const pollMs = ctx.io.timing?.pollMs ?? DEFAULT_POLL_MS;
  ctx.mode.text = `${formatInterval(pollMs)}ごとに記録を読み直しています`;
  for (;;) {
    if (signal.aborted) return { kind: "aborted" };
    let run = store.getRun(runId);
    if (!run) return { kind: "failed", message: `実行 ${sanitizeLine(runId)} は見つかりません` };
    if (runAbandoned(run)) {
      // 確かめる間に正しく終わっていることがあるので、読み直してから決める
      run = store.getRun(runId) ?? run;
      if (run.status === "running") {
        ctx.last.run = run;
        return { kind: "failed", message: abandonedMessage(run) };
      }
    }
    ctx.last.run = run;
    if (run.status !== "running") return { kind: "finished", run };
    painter.update(run);
    await sleep(pollMs, signal);
  }
}

function formatInterval(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} 秒` : `${ms} ミリ秒`;
}

/**
 * daemon のイベント (SSE) を受けるたびに状態を取り直す。
 * 新しい接続では ready を待ってから状態を取る (購読が始まってから取るので、以後のイベントと合わせて取りこぼさない)。
 * 接続が切れたら Last-Event-ID を付けて繋ぎ直し、続けて失敗したら DB を読み直す方式に切り替える。
 * 「繋がった」と数えるのは、状態を取って描けたとき (onEvent があれば、描かずに、実行中の状態を取れたとき)。
 * 接続できても状態を取れなければ、失敗に数える。
 * onEvent があるときは、状態を取れても描かないので、何も届かない接続が続いたら、それだけでも切り替える
 * (そうしないと、daemon が応答する限り、進み具合が出ないまま繋ぎ直し続ける)
 */
async function watchByEvents(ctx: WatchContext, client: DaemonClient): Promise<Outcome> {
  const { runId, signal, painter, io } = ctx;
  const reconnectMs = io.timing?.reconnectMs ?? DEFAULT_RECONNECT_MS;
  const maxFailures = io.timing?.maxFailures ?? DEFAULT_MAX_FAILURES;
  const requestTimeoutMs = io.timing?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const idleTimeoutMs = io.timing?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  ctx.mode.text = `daemon（${client.origin}）のイベントで更新しています`;

  const fetchRun = async (requestSignal: AbortSignal): Promise<RunRecord> => {
    const res = await client.get(`/api/runs/${encodeURIComponent(runId)}`, {
      signal: withTimeout(requestTimeoutMs, requestSignal),
    });
    if (!res.ok) throw new Error((await readApiError(res, requestTimeoutMs)).message);
    const body = (await res.json()) as { run?: unknown } | null;
    // daemon.json の先にいるのが、本物の daemon とは限らない。形の違うものは描かずに、接続の失敗として扱う
    if (!isRunRecord(body?.run) || body.run.id !== runId) throw new Error("実行の記録の形が正しくありません");
    return body.run;
  };

  // 端末では、イベントが来ない間も経過時間を進める
  const ticker = io.isTTY
    ? setInterval(() => {
        if (ctx.last.run) painter.update(ctx.last.run);
      }, io.timing?.tickMs ?? DEFAULT_TICK_MS)
    : undefined;

  let lastEventId = ctx.since;
  // 繋ぎ直したときに、状態を取り直すか。onEvent があるときは、前の接続で状態を取れなかったときだけ
  const always = ctx.onEvent === undefined;
  let stale = always;
  let failures = 0;
  // 何も (接続を保つ行も) 届かないまま終わった接続が、続いた回数
  let silent = 0;
  // 前の接続が end で終わった。止まりかけの daemon は繋ぐたびに end を返すので、
  // 続きのイベントが届くまでは、繋ぎ直せても失敗の数を戻さない
  let afterEnd = false;
  try {
    for (;;) {
      if (signal.aborted) return { kind: "aborted" };
      const connection = new AbortController();
      let arrived = false;
      const request = AbortSignal.any([signal, connection.signal]);
      /** 状態を取って描く。実行が終わっていれば、その記録を返す */
      const refresh = async (connected: boolean): Promise<RunRecord | undefined> => {
        const run = await fetchRun(request);
        if (run.status !== "running") {
          // 最後の表は、接続の外で描く。形の確かめから漏れた項目があっても落ちないよう、ここで描けることを確かめる
          // (描けなければ例外になり、接続の失敗として数える)
          formatRun(run, { now: (io.now ?? Date.now)() });
          ctx.last.run = run;
          return run;
        }
        painter.update(run);
        // 描けたものだけを、最後の状態として持つ (経過時間の描き直しと、終わるときの表に使う)
        ctx.last.run = run;
        if (connected) failures = 0;
        return undefined;
      };
      try {
        const res = await openStream(client, `/api/events?runId=${encodeURIComponent(runId)}`, {
          headers: lastEventId !== undefined ? { "Last-Event-ID": lastEventId } : {},
          signal: request,
          connection,
          timeoutMs: requestTimeoutMs,
        });
        if (!res.ok) {
          const error = await readApiError(res, requestTimeoutMs);
          // run_not_managed: 別のプロセス (kantoku run --local など) が動かしている実行。イベントは届かない
          painter.note(
            error.code === "run_not_managed"
              ? "この実行は daemon が動かしているものではないので、記録を読み直して表示します"
              : `daemon からイベントを受け取れないので（${sanitizeLine(error.message)}）、記録を読み直して表示します`,
          );
          return { kind: "fallback" };
        }
        // 繋ぎ直したときは ready が来ない。届くイベントがなくても、ここで状態を取り直す
        if (lastEventId !== undefined && stale) {
          const finished = await refresh(!afterEnd);
          stale = always;
          if (finished) return { kind: "finished", run: finished };
        } else if (!always && failures > 0 && !afterEnd) {
          // onEvent があるときの繋ぎ直し。daemon が応答することだけを確かめ、描かない (先に描くと、
          // これから届く再試行などの行が、もう過ぎたものとして省かれる)。
          // もう終わっていれば、失敗の数を戻さない (残りのイベントが届かないまま切れ続けても、記録を読んで終われるように)
          if ((await fetchRun(request)).status === "running") failures = 0;
        }
        for await (const message of readSse(res, idleTimeoutMs, () => {
          arrived = true;
        })) {
          if (message.id !== undefined) lastEventId = message.id;
          // daemon が止まる。繋ぎ直しを試み、だめなら DB を読む
          if (message.event === "end") {
            afterEnd = true;
            break;
          }
          // ready・reset・実行のイベントのどれでも、状態を取り直して描く
          const mark = message.event === "ready" || message.event === "reset";
          // このイベントを扱い終える前に失敗したら (形が違う、状態を取れない)、同じイベントはもう届かないので、状態を取り直す
          stale = true;
          if (!mark && ctx.onEvent && !ctx.onEvent(message)) {
            stale = false;
            failures = 0;
            afterEnd = false;
            continue;
          }
          const finished = await refresh(!mark || !afterEnd);
          stale = always;
          if (!mark) afterEnd = false;
          if (finished) return { kind: "finished", run: finished };
        }
      } catch {
        // 接続が切れた、何も届かなくなった、または状態を取れなかった。下で繋ぎ直す
      } finally {
        connection.abort();
      }
      if (signal.aborted) return { kind: "aborted" };
      failures++;
      silent = arrived ? 0 : silent + 1;
      if (failures >= maxFailures || (!always && silent >= maxFailures)) {
        painter.note("daemon との接続が切れたので、記録を読み直して表示します");
        return { kind: "fallback" };
      }
      await sleep(reconnectMs, signal);
    }
  } finally {
    clearInterval(ticker);
  }
}

const RUN_STATUSES: readonly string[] = Object.keys(RUN_STATUS_LABEL);
export const TASK_STATUSES: readonly string[] = Object.keys(STATUS_LABEL);
const LOG_STATES: readonly string[] = ["complete", "incomplete", "cut"];
export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const optional = (v: unknown, type: "string" | "number") => v === undefined || typeof v === type;

/** ログの状態 (無いこともある)。知らない状態は、表に書く言葉がないので受け付けない */
const isLogStatus = (v: unknown) =>
  v === undefined || (isObject(v) && LOG_STATES.includes(v.state as string) && optional(v.reason, "string"));

/** 表に描ける形の、実行の記録か。daemon から受け取ったものを描く前に確かめる (描くのに使う項目だけを見る) */
export function isRunRecord(v: unknown): v is RunRecord {
  if (!isObject(v) || typeof v.id !== "string" || !RUN_STATUSES.includes(v.status as string)) return false;
  if (!optional(v.rerunOf, "string")) return false;
  if (typeof v.baseRef !== "string" || typeof v.baseCommit !== "string" || !Array.isArray(v.tasks))
    return false;
  return v.tasks.every(
    (t: unknown) =>
      isObject(t) &&
      typeof t.id === "string" &&
      typeof t.agent === "string" &&
      TASK_STATUSES.includes(t.status as string) &&
      typeof t.branch === "string" &&
      optional(t.error, "string") &&
      optional(t.commit, "string") &&
      (t.diff === undefined ||
        (isObject(t.diff) &&
          typeof t.diff.files === "number" &&
          typeof t.diff.insertions === "number" &&
          typeof t.diff.deletions === "number")) &&
      Array.isArray(t.attempts) &&
      t.attempts.every(
        (a: unknown) =>
          isObject(a) &&
          typeof a.attempt === "number" &&
          typeof a.startedAt === "string" &&
          optional(a.endedAt, "string") &&
          optional(a.costUsd, "number") &&
          isLogStatus(a.agentLog) &&
          isLogStatus(a.verifyLog),
      ),
  );
}

/** 一覧に描ける形の、実行の要約か */
export function isRunSummary(v: unknown): v is RunSummary {
  return (
    isObject(v) &&
    typeof v.id === "string" &&
    RUN_STATUSES.includes(v.status as string) &&
    typeof v.startedAt === "string" &&
    typeof v.taskCount === "number" &&
    typeof v.passedCount === "number"
  );
}

/** 実行が終わるまで追う。client があれば daemon のイベントで、なければ (使えなくなったら) DB を読み直して追う */
export async function track(ctx: WatchContext, client: DaemonClient | undefined): Promise<Outcome> {
  const outcome: Outcome = client ? await watchByEvents(ctx, client) : { kind: "fallback" };
  return outcome.kind === "fallback" ? await watchByPolling(ctx) : outcome;
}

/** kantoku status --watch。実行が終わるか、中断されるまで状態を表示し続ける */
export async function watchStatus(opts: {
  repo: string;
  store: Store;
  runId: string;
  io: Io;
}): Promise<number> {
  const { io, store, runId } = opts;
  // もう終わっている実行は、daemon を探さずに、表を出してすぐ終わる
  const before = store.getRun(runId);
  if (before && before.status !== "running") {
    io.stdout(`${formatRun(before, { now: (io.now ?? Date.now)() })}\n`);
    return 0;
  }
  // 見るだけのコマンド。やめるときは、書き終わっていない出力を待たなくてよい
  io.viewOnly?.();
  const signal = stopSignal(io);
  const mode = { text: "" };
  const painter = createPainter(io, () => `${mode.text}（Ctrl-C で終了）`);
  const ctx: WatchContext = { runId, store, io, painter, signal, last: {}, mode };
  let outcome: Outcome;
  try {
    // daemon を探して繋ぐまでに数秒かかることがある。その間も何も出ないことがないよう、先に記録から描く
    const first = store.getRun(runId);
    if (first?.status === "running") {
      mode.text = "daemon を探しています";
      ctx.last.run = first;
      painter.update(first);
    }
    const lookup = await findDaemon(opts.repo, io);
    if (lookup.note) painter.note(lookup.note);
    outcome = await track(ctx, lookup.client);
  } catch (e) {
    painter.close();
    throw e;
  }
  switch (outcome.kind) {
    case "finished":
      painter.close(outcome.run);
      return 0;
    case "aborted":
      painter.close(ctx.last.run, true);
      return stoppedCode(io);
    default:
      painter.close(ctx.last.run);
      if (outcome.kind === "failed") io.stderr(`${outcome.message}\n`);
      return 1;
  }
}
