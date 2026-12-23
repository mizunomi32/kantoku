import type { TokenScope } from "./app.ts";

/** SSE の同時接続数の上限。省略したものは既定値 */
export interface StreamLimits {
  /** すべての接続を合わせた数。既定は 96 */
  total?: number;
  /** 参照用のトークンの接続の数。既定は total の 3 分の 2 */
  read?: number;
  /** すべてを許すトークンの接続の数。既定は total の 3 分の 2 */
  full?: number;
}

/** 1 本の接続は、ソケットとファイルの監視などで記述子を使う。よくある上限 (1024) に、余裕を持って収まる数にする */
export const DEFAULT_MAX_STREAMS = 96;

/**
 * 開いている SSE の接続を、トークンの種類ごとに数える。
 * 参照用の上限は、必ず全体より小さくする (参照用のトークンだけで、すべてを許すトークンの分まで埋められないように)
 */
export class StreamSlots {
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
