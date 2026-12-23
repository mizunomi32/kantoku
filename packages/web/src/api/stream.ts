import { IdleTimeoutError, readSse, type SseMessage } from "@kantoku/shared";
import { ApiFailure, authorizedFetch, ConnectionFailure, readFailure } from "./request.ts";

/** 応答のヘッダーが届くまで待つ時間 */
export const CONNECT_TIMEOUT_MS = 10_000;
/** daemon は 15 秒ごとに接続を保つ行を送る。3 回分届かなければ、切れたものとして扱う */
export const IDLE_TIMEOUT_MS = 45_000;
/** 繋ぎ直すまでの時間。失敗が続くと、倍々に MAX まで延ばす */
export const RETRY_MS = 1000;
export const MAX_RETRY_MS = 15_000;

export type StreamState =
  /** failures は、続けて失敗した回数。0 でなければ繋ぎ直している */
  | { kind: "connecting"; failures: number }
  | { kind: "open" }
  /** タブが見えていないので閉じている。見えるようになったら、続きから繋ぎ直す */
  | { kind: "paused" }
  /** 切れたので、少し待って繋ぎ直す。ended は、相手が終わりを伝えて閉じたこと (daemon の停止) */
  | { kind: "waiting"; reason: "ended"; failures: number }
  | { kind: "waiting"; reason: "error"; failures: number; error: Error }
  /** もう繋ぎ直さない。finished は最後まで受け取ったこと、failed は繋ぎ直しても同じ結果になる失敗 */
  | { kind: "closed"; reason: "finished" }
  | { kind: "closed"; reason: "failed"; error: Error };

export interface StreamOptions {
  /** 例: /api/events */
  path: string;
  /**
   * 1 件ずつ受け取る。"finish" を返すと最後まで受け取ったものとして閉じ、"reconnect" を返すと繋ぎ直す。
   * 例外を投げると、欠けたまま続けないよう、failed で閉じる
   */
  onMessage(message: SseMessage): "finish" | "reconnect" | undefined;
  onState?(state: StreamState): void;
}

/** SSE の応答を読む間に起きた失敗のうち、繋ぎ直しても変わらないもの */
class Permanent extends Error {
  readonly error: Error;
  constructor(error: Error) {
    super(error.message);
    this.error = error;
  }
}

const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

/** 同じ要求を送り直しても変わらない失敗か。接続の上限 (429) と、サーバー側の失敗は、待てば通ることがある */
const isPermanent = (status: number) => status < 500 && status !== 408 && status !== 429;

/**
 * SSE を受け取り続ける。切れたら、最後に受け取った id を Last-Event-ID に入れて繋ぎ直す。
 * ブラウザは 1 つの相手に 6 本ほどしか同時に繋がないので、タブが見えていない間は閉じる。
 * 返した関数で閉じる。閉じたあとは、onMessage も onState も呼ばない
 */
export function openStream({ path, onMessage, onState }: StreamOptions): () => void {
  let closed = false;
  let failures = 0;
  let lastEventId: string | undefined;
  /** いまの接続。タブが隠れたときと、閉じるときに中断する */
  let connection: AbortController | undefined;
  /** 待っているのをやめて、すぐ次に進む */
  let wake: (() => void) | undefined;

  const emit = (state: StreamState) => {
    if (!closed) onState?.(state);
  };
  const pause = (ms?: number) =>
    new Promise<void>((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const onVisibility = () => {
    if (document.hidden) connection?.abort();
    wake?.();
  };
  const dispose = () => {
    closed = true;
    document.removeEventListener("visibilitychange", onVisibility);
    connection?.abort();
    wake?.();
  };

  /** 1 回繋いで、切れるまで読む。最後まで受け取ったら finished、相手が終わりを伝えたら ended */
  const connect = async (controller: AbortController): Promise<"finished" | "ended"> => {
    const timer = setTimeout(
      () => controller.abort(new DOMException("応答がありません", "TimeoutError")),
      CONNECT_TIMEOUT_MS,
    );
    let res: Response;
    try {
      res = await authorizedFetch(path, {
        headers: {
          Accept: "text/event-stream",
          ...(lastEventId !== undefined ? { "Last-Event-ID": lastEventId } : {}),
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        const failure = await readFailure(res);
        throw isPermanent(res.status) ? new Permanent(failure) : failure;
      }
    } catch (e) {
      // トークンがない。入力し直すまで、繋ぎ直しても通らない
      if (e instanceof ApiFailure && e.status === 401) throw new Permanent(e);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    if (!res.headers.get("Content-Type")?.startsWith("text/event-stream")) {
      throw new Permanent(
        new ApiFailure(res.status, "invalid_response", "daemon の応答がイベントの流れではありません"),
      );
    }
    emit({ kind: "open" });
    const messages = readSse(res, IDLE_TIMEOUT_MS, () => {
      // 応答のヘッダーだけでは、すぐ切れる相手と区別できない。何か届いたら、失敗の数を戻す
      failures = 0;
    });
    try {
      for await (const message of messages) {
        if (closed) return "finished";
        if (message.id !== undefined) lastEventId = message.id;
        let next: ReturnType<typeof onMessage>;
        try {
          next = onMessage(message);
        } catch (e) {
          throw new Permanent(toError(e));
        }
        if (next === "finish") return "finished";
        if (next === "reconnect") return "ended";
      }
    } catch (e) {
      if (e instanceof Permanent) throw e;
      throw new ConnectionFailure(
        e instanceof IdleTimeoutError ? "daemon から何も届かなくなりました" : "daemon との接続が切れました",
        { cause: e },
      );
    }
    throw new ConnectionFailure("daemon との接続が切れました");
  };

  const run = async () => {
    while (!closed) {
      if (document.hidden) {
        emit({ kind: "paused" });
        await pause();
        failures = 0;
        continue;
      }
      const controller = new AbortController();
      connection = controller;
      emit({ kind: "connecting", failures });
      let state: StreamState;
      try {
        const result = await connect(controller);
        state =
          result === "finished"
            ? { kind: "closed", reason: "finished" }
            : { kind: "waiting", reason: "ended", failures: ++failures };
      } catch (e) {
        // タブが隠れたので閉じた。失敗には数えない (すぐ見えるようになっていれば、そのまま繋ぎ直す)
        const { aborted, reason } = controller.signal;
        if (aborted && reason?.name === "AbortError" && !(e instanceof Permanent)) continue;
        state =
          e instanceof Permanent
            ? { kind: "closed", reason: "failed", error: e.error }
            : { kind: "waiting", reason: "error", failures: ++failures, error: toError(e) };
      } finally {
        controller.abort();
      }
      emit(state);
      if (state.kind === "closed") return dispose();
      if (closed) return;
      await pause(Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS));
    }
  };

  document.addEventListener("visibilitychange", onVisibility);
  void run();
  return dispose;
}
