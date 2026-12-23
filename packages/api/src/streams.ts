import type { IncomingMessage, ServerResponse } from "node:http";
import type { TokenScope } from "./app.ts";

/** SSE の接続の上限。省略したものは既定値 */
export interface StreamLimits {
  /** すべての接続を合わせた数。既定は 96 */
  total?: number;
  /** 参照用のトークンの接続の数。total より小さくする。既定は total の 3 分の 2 */
  read?: number;
  /** すべてを許すトークンの接続の数。既定は total の 3 分の 2 */
  full?: number;
  /** 相手が受け取らず、送りきれない分が少しも減らないまま待つ時間 (ミリ秒)。過ぎたら接続を切る。既定は 5 分 */
  stallMs?: number;
}

/** 1 本の接続は、ソケットとファイルの監視などで記述子を使う。よくある上限 (1024) に、余裕を持って収まる数にする */
export const DEFAULT_MAX_STREAMS = 96;

/**
 * 進んでいるかは、OS の送信バッファー (Linux では数 MB になる) に空きができて、続きを渡せたかでしか分からない。
 * 遅くても受け取り続けている相手は、続きを渡せるまで数分かかることがあるので、長めにする
 */
export const DEFAULT_STREAM_STALL_MS = 5 * 60_000;

/**
 * @hono/node-server の応答の接続を見張り、応答を渡し終えたか接続が切れたら、1 度だけ onClose を呼ぶ。
 * 送りきれない分が stallMs のあいだ減らなければ、接続を切る。node-server の外 (app.request など) では何もせずに false を返す
 */
export function watchConnection(env: unknown, stallMs: number, onClose: () => void): boolean {
  const { incoming, outgoing } = (env ?? {}) as { incoming?: IncomingMessage; outgoing?: ServerResponse };
  const socket = incoming?.socket;
  if (!socket || !outgoing) return false;
  const onTimeout = () => {
    // 送るものがないだけなら、相手は待っている。次に書いたときに、また測り始める
    if (socket.writableLength > 0) socket.destroy();
  };
  const done = () => {
    outgoing.off("close", done);
    outgoing.off("timeout", onTimeout);
    onClose();
  };
  if (outgoing.destroyed || socket.destroyed) {
    onClose();
    return true;
  }
  // 応答の close は、最後まで OS に渡した (finish) あとか、接続が切れたときに出る。
  // パイプラインで前の応答を待っている応答でも、切れれば出る
  outgoing.on("close", done);
  // 大きな書き込みの途中でも、少しでも進んでいれば、Node は時間切れにせずに測り直す。
  // 応答に timeout の受け手がなければ、Node は送るものがなくても切るので、必ず付ける
  outgoing.on("timeout", onTimeout);
  // 応答が終わったあとも、パイプラインで続く要求には残る。daemon は、どの接続にも同じ時間を付けているので、戻さない
  socket.setTimeout(stallMs);
  return true;
}

/**
 * 開いている SSE の接続を、トークンの種類ごとに数える。
 * 参照用の上限は、必ず全体より小さくする (参照用のトークンだけで、すべてを許すトークンの分まで埋められないように)
 */
export class StreamSlots {
  readonly stallMs: number;
  private readonly total: number;
  private readonly limits: Record<TokenScope, number>;
  private readonly open: Record<TokenScope, number> = { read: 0, full: 0 };

  constructor(given: StreamLimits = {}) {
    const total = given.total ?? DEFAULT_MAX_STREAMS;
    const share = Math.floor((total * 2) / 3);
    const read = given.read ?? share;
    const full = given.full ?? Math.max(1, share);
    const valid = (n: number, min: number) => Number.isSafeInteger(n) && n >= min;
    if (!valid(total, 1) || !valid(full, 1) || !valid(read, 0)) {
      throw new RangeError("SSE の接続の上限は整数にしてください (total と full は 1 以上、read は 0 以上)");
    }
    if (read >= total) {
      throw new RangeError(
        `参照用のトークンの上限 (${read}) は、全体の上限 (${total}) より小さくしてください`,
      );
    }
    this.stallMs = given.stallMs ?? DEFAULT_STREAM_STALL_MS;
    // setTimeout に渡せる上限まで (超えると Node が断るか、すぐに切れる)
    if (!valid(this.stallMs, 1) || this.stallMs > 0x7fff_ffff) {
      throw new RangeError(`stallMs は 1 以上 ${0x7fff_ffff} 以下の整数にしてください: ${this.stallMs}`);
    }
    this.total = total;
    this.limits = { read, full };
  }

  /** 1 本分を取り、返す関数を返す。空きがなければ undefined。返す関数は、何度呼んでも 1 本分だけ返す */
  acquire(scope: TokenScope): (() => void) | undefined {
    if (this.open[scope] >= this.limits[scope] || this.open.read + this.open.full >= this.total) {
      return undefined;
    }
    this.open[scope]++;
    let held = true;
    return () => {
      if (held) this.open[scope]--;
      held = false;
    };
  }
}
