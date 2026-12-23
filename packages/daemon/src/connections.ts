import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

/** 受け付ける接続の数。ブラウザは 1 つの相手に 6 本ほど、SSE は合計 96 本まで。よくある記述子の上限 (1024) に、余裕を持って収まる */
export const DEFAULT_MAX_CONNECTIONS = 256;

/**
 * 接続の数に上限を付ける。超えたら、新しい接続を断るのではなく、最後に使われてから最も長い接続を切って場所を空ける。
 * server.maxConnections は、だれの接続かが分かる前に新しいほうを断るので、接続を溜め込む相手がいると、
 * すべてを許すトークンの要求 (取り消しなど) まで届かなくなる。
 * hold した接続 (すべてを許すトークンの要求と、数を別に制限している SSE) は、応答が終わるまで切らない
 */
export class ConnectionLimit {
  /** 接続ごとの、終わっていない hold の数。最後に使われた順に並ぶ */
  private readonly sockets = new Map<Socket, number>();
  private readonly max: number;

  constructor(server: Server, max = DEFAULT_MAX_CONNECTIONS) {
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new RangeError(`接続の数の上限は 1 以上の整数にしてください: ${max}`);
    }
    this.max = max;
    server.on("connection", (socket) => {
      this.sockets.set(socket, 0);
      socket.once("close", () => this.sockets.delete(socket));
      if (this.sockets.size > this.max) this.evict();
    });
    server.on("request", (incoming) => this.add(incoming.socket, 0));
  }

  /** env は @hono/node-server が要求ごとに渡すもの。この応答が終わるまで、接続を切らない */
  hold(env: unknown): void {
    const { incoming, outgoing } = (env ?? {}) as { incoming?: IncomingMessage; outgoing?: ServerResponse };
    const socket = incoming?.socket;
    if (!socket || !outgoing || outgoing.destroyed || !this.sockets.has(socket)) return;
    this.add(socket, 1);
    outgoing.once("close", () => this.add(socket, -1));
  }

  private add(socket: Socket, n: number): void {
    const held = this.sockets.get(socket);
    if (held === undefined) return;
    // 入れ直して、最後に使われたものにする
    this.sockets.delete(socket);
    this.sockets.set(socket, held + n);
  }

  private evict(): void {
    for (const [socket, held] of this.sockets) {
      if (held > 0) continue;
      // close を待たずに数から外す。続けて届いた接続で、同じものを選ばないように
      this.sockets.delete(socket);
      socket.destroy();
      return;
    }
  }
}
