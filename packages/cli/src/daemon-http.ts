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
    const signal = AbortSignal.any([
      AbortSignal.timeout(opts.timeoutMs),
      ...(opts.signal ? [opts.signal] : []),
    ]);
    const req = request(
      url,
      {
        method: "GET",
        agent: new Agent(),
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new DaemonResponseError(`daemon が ${res.statusCode} を返しました`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            req.destroy(new DaemonResponseError("daemon の応答が大きすぎます"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new DaemonResponseError("daemon の応答が JSON ではありません"));
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
