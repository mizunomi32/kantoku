import { processAlive, type RunRecord, type Store } from "@kantoku/core";
import {
  type DaemonClient,
  DEFAULT_MAX_RECONNECTS,
  DEFAULT_RECONNECT_MS,
  findDaemon,
  readApiError,
  readSse,
} from "./client.ts";
import { type Io, sleep } from "./io.ts";
import { createPainter, type Painter } from "./screen.ts";

export const DEFAULT_POLL_MS = 1000;
export const DEFAULT_TICK_MS = 1000;

/** Ctrl-C で終わったときの終了コード */
export const EXIT_INTERRUPTED = 130;

/**
 * 記録は実行中のままなのに、動かしていたプロセスがもういない実行か。
 * 待っても終わらないので、見続けるのをやめる。プロセスの有無を確かめるだけで、シグナルは送らない
 */
export function runAbandoned(run: RunRecord): boolean {
  return run.status === "running" && run.pid !== undefined && !processAlive(run.pid);
}

export function abandonedMessage(run: RunRecord): string {
  return `実行 ${run.id} を動かしていたプロセス（pid ${run.pid}）はもう動いていません。記録は実行中のままです`;
}

type Outcome =
  /** 実行が終わった */
  | { kind: "finished"; run: RunRecord }
  /** Ctrl-C などで中断された */
  | { kind: "aborted" }
  /** daemon を使えないので、DB を読み直す方式に切り替える */
  | { kind: "fallback" }
  /** 見続けられない (記録が消えた、動かしていたプロセスがいない) */
  | { kind: "failed"; message: string };

interface WatchContext {
  runId: string;
  store: Store;
  io: Io;
  painter: Painter;
  signal: AbortSignal;
  /** 最後に表示した状態 */
  last: { run?: RunRecord };
  /** 画面の下に出す、いまの更新の方式 */
  mode: { text: string };
}

/** DB を一定の間隔で読み直す */
async function watchByPolling(ctx: WatchContext): Promise<Outcome> {
  const { store, runId, signal, painter } = ctx;
  const pollMs = ctx.io.timing?.pollMs ?? DEFAULT_POLL_MS;
  ctx.mode.text = `${formatInterval(pollMs)}ごとに記録を読み直しています`;
  for (;;) {
    if (signal.aborted) return { kind: "aborted" };
    let run = store.getRun(runId);
    if (!run) return { kind: "failed", message: `実行 ${runId} は見つかりません` };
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
 * 接続が切れたら Last-Event-ID を付けて繋ぎ直し、続けて失敗したら DB を読み直す方式に切り替える
 */
async function watchByEvents(ctx: WatchContext, client: DaemonClient): Promise<Outcome> {
  const { runId, signal, painter, io } = ctx;
  const reconnectMs = io.timing?.reconnectMs ?? DEFAULT_RECONNECT_MS;
  const maxReconnects = io.timing?.maxReconnects ?? DEFAULT_MAX_RECONNECTS;
  ctx.mode.text = `daemon（${client.origin}）のイベントで更新しています`;

  const fetchRun = async (requestSignal: AbortSignal): Promise<RunRecord> => {
    const res = await client.get(`/api/runs/${encodeURIComponent(runId)}`, { signal: requestSignal });
    if (!res.ok) throw new Error((await readApiError(res)).message);
    return ((await res.json()) as { run: RunRecord }).run;
  };

  // 端末では、イベントが来ない間も経過時間を進める
  const ticker = io.isTTY
    ? setInterval(() => {
        if (ctx.last.run) painter.update(ctx.last.run);
      }, io.timing?.tickMs ?? DEFAULT_TICK_MS)
    : undefined;

  let lastEventId: string | undefined;
  let failures = 0;
  try {
    for (;;) {
      if (signal.aborted) return { kind: "aborted" };
      const connection = new AbortController();
      const request = AbortSignal.any([signal, connection.signal]);
      try {
        const res = await client.get(`/api/events?runId=${encodeURIComponent(runId)}`, {
          headers: lastEventId !== undefined ? { "Last-Event-ID": lastEventId } : {},
          signal: request,
        });
        if (!res.ok) {
          const error = await readApiError(res);
          // run_not_managed: 別のプロセス (kantoku run など) が動かしている実行。イベントは届かない
          painter.note(
            error.code === "run_not_managed"
              ? "この実行は daemon が動かしているものではないので、記録を読み直して表示します"
              : `daemon からイベントを受け取れないので（${error.message}）、記録を読み直して表示します`,
          );
          return { kind: "fallback" };
        }
        for await (const message of readSse(res)) {
          if (message.id !== undefined) lastEventId = message.id;
          // daemon が止まる。繋ぎ直しを試み、だめなら DB を読む。
          // 止まりかけの daemon は繋ぐたびに end を返すので、end は「繋がった」に数えない
          if (message.event === "end") break;
          failures = 0;
          // ready・reset・実行のイベントのどれでも、状態を取り直して描く
          const run = await fetchRun(request);
          ctx.last.run = run;
          if (run.status !== "running") return { kind: "finished", run };
          painter.update(run);
        }
      } catch {
        // 接続が切れた、または状態を取れなかった。下で繋ぎ直す
      } finally {
        connection.abort();
      }
      if (signal.aborted) return { kind: "aborted" };
      failures++;
      if (failures > maxReconnects) {
        painter.note("daemon との接続が切れたので、記録を読み直して表示します");
        return { kind: "fallback" };
      }
      await sleep(reconnectMs, signal);
    }
  } finally {
    clearInterval(ticker);
  }
}

/** kantoku status --watch。実行が終わるか、中断されるまで状態を表示し続ける */
export async function watchStatus(opts: {
  repo: string;
  store: Store;
  runId: string;
  io: Io;
}): Promise<number> {
  const { io, store, runId } = opts;
  const signal = io.signal ?? new AbortController().signal;
  const mode = { text: "" };
  const painter = createPainter(io, () => `${mode.text}（Ctrl-C で終了）`);
  const ctx: WatchContext = { runId, store, io, painter, signal, last: {}, mode };
  let outcome: Outcome;
  try {
    const lookup = await findDaemon(opts.repo, io);
    if (lookup.note) painter.note(lookup.note);
    outcome = lookup.client ? await watchByEvents(ctx, lookup.client) : { kind: "fallback" };
    if (outcome.kind === "fallback") outcome = await watchByPolling(ctx);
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
      return EXIT_INTERRUPTED;
    default:
      painter.close(ctx.last.run);
      if (outcome.kind === "failed") io.stderr(`${outcome.message}\n`);
      return 1;
  }
}
