import { Agent, request } from "node:http";

/** 応答の本文として受け取る大きさの上限 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface DaemonGetOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

/** 相手は応答したが、daemon の応答ではなかった (200 以外、JSON でない、大きすぎる) */
export class DaemonResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonResponseError";
  }
}

/** daemon への GET。応答の JSON を返す。200 以外は失敗にする */
export type DaemonGet = (url: string, token: string, opts: DaemonGetOptions) => Promise<unknown>;

/**
 * daemon の API に、トークンを付けて GET する。
 *
 * fetch ではなく node:http を、要求ごとの素の Agent で使う。fetch と node:http の既定の Agent は、
 * 環境変数のプロキシ (NODE_USE_ENV_PROXY=1 や --use-env-proxy と、HTTP_PROXY) に従うので、
 * トークンの付いた要求がプロキシに渡ってしまう。明示した素の Agent はプロキシを使わない (Node 26 で確かめた)。
 * node:http はリダイレクトもたどらない (200 以外はすべて失敗にする)
 */
export const daemonGet: DaemonGet = (url, token, opts) =>
  new Promise((resolve, reject) => {
    let req: ReturnType<typeof request> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const onAbort = () => fail(new DOMException("中断しました", "AbortError"));
    /** 結果が出たら、どの道でも、タイマーと接続を片付ける (読み終えていない応答の接続が残ると、プロセスが終わらない) */
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      req?.destroy();
      return true;
    };
    const fail = (e: unknown) => {
      if (settle()) reject(e);
    };
    try {
      // ヘッダーに入れられない文字があるトークンなどでは、ここで例外になる
      req = request(
        url,
        {
          method: "GET",
          agent: new Agent(),
          headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        },
        (res) => {
          if (res.statusCode !== 200) {
            fail(new DaemonResponseError(`daemon が ${res.statusCode} を返しました`));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) fail(new DaemonResponseError("daemon の応答が大きすぎます"));
            else chunks.push(chunk);
          });
          res.on("end", () => {
            if (!settle()) return;
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(new DaemonResponseError("daemon の応答が JSON ではありません"));
            }
          });
          res.on("error", fail);
        },
      );
    } catch (e) {
      fail(e);
      return;
    }
    // 時間切れと中断は、自分で持つタイマーと受け手で扱う (合成したシグナルに任せると、参照が切れて働かないことがある)
    timer = setTimeout(
      () => fail(new DOMException("daemon が時間内に応答しませんでした", "TimeoutError")),
      opts.timeoutMs,
    );
    // 101 Switching Protocols などは、応答の受け手に来ない。daemon の応答ではないので、接続を切って失敗にする
    const notHttp = (_res: unknown, socket: { destroy: () => void }) => {
      socket.destroy();
      fail(new DaemonResponseError("daemon が HTTP の応答を返しませんでした"));
    };
    req.on("upgrade", notHttp);
    req.on("connect", notHttp);
    req.on("error", fail);
    // 応答も失敗もないまま接続が終わったときも、待ち続けない
    req.on("close", () => fail(new Error("daemon が応答の前に接続を閉じました")));
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    req.end();
  });
