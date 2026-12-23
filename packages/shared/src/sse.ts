/** SSE の 1 件。コメント行 (接続を保つための行) は含まない */
export interface SseMessage {
  event: string;
  data: string;
  /** この 1 件に付いていた id。再接続のときに Last-Event-ID としてそのまま送る */
  id?: string;
}

/** SSE で、決めた時間のあいだ何も届かなかった (接続を保つ行も来ない) */
export class IdleTimeoutError extends Error {
  constructor(ms: number) {
    super(`${ms} ミリ秒のあいだ何も届きませんでした`);
    this.name = "IdleTimeoutError";
  }
}

/**
 * SSE の応答を 1 件ずつ読む。接続が閉じたら終わる。途中で切れたときは、読み出しのエラーをそのまま投げる。
 * idleMs を指定すると、そのあいだ 1 バイトも届かなければ (接続を保つコメント行も届く分に数える) IdleTimeoutError を投げる。
 * onData は、何か届くたびに呼ぶ (接続を保つコメント行だけのときも)。
 * 読むのをやめるときは、呼び出し側が要求の signal を中断する
 */
export async function* readSse(
  res: Response,
  idleMs?: number,
  onData?: () => void,
): AsyncGenerator<SseMessage, void, void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const read = (): ReturnType<typeof reader.read> => {
    if (idleMs === undefined) return reader.read();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new IdleTimeoutError(idleMs)), idleMs);
      reader.read().then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  };
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let id: string | undefined;
  try {
    for (;;) {
      const { done, value } = await read();
      if (done) return;
      onData?.();
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const m = /\r\n|\n|\r/.exec(buffer);
        if (!m) break;
        // 末尾の \r は、次に \n が続くかもしれないので、続きを待つ
        if (m[0] === "\r" && m.index === buffer.length - 1) break;
        const line = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        if (line === "") {
          if (event || data.length) {
            yield { event: event || "message", data: data.join("\n"), ...(id !== undefined ? { id } : {}) };
          }
          event = "";
          data = [];
          id = undefined;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let v = colon < 0 ? "" : line.slice(colon + 1);
        if (v.startsWith(" ")) v = v.slice(1);
        if (field === "event") event = v;
        else if (field === "data") data.push(v);
        else if (field === "id") id = v;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
