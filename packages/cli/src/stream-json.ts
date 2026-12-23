import { formatStreamJsonLine, lineFilter, sanitizeFilter, type TextFilter } from "@kantoku/shared";
import type { OutputWrite } from "./io.ts";

// 整形そのものは Web UI と共有する。ここは、端末に出すところだけを持つ
export { formatStreamJsonLine } from "@kantoku/shared";

/**
 * ログの出力先。届いた分を順に渡し、最後に flush を呼ぶ。
 * push は、受け手が受け取れるようになるまで待つ。次を読むのは、それが済んでから
 */
export interface LogSink {
  push(data: string | Uint8Array): Promise<void>;
  flush(): Promise<void>;
}

const decode = (data: string | Uint8Array) =>
  typeof data === "string" ? data : Buffer.from(data).toString("utf8");

/** そのまま出す (--raw)。バイト列は 1 バイトも変えない */
export function rawSink(write: OutputWrite): LogSink {
  return {
    async push(data) {
      if (data.length > 0) await write(data);
    },
    async flush() {},
  };
}

function filteredSink(write: OutputWrite, filter: TextFilter): LogSink {
  const emit = async (text: string) => {
    if (text !== "") await write(text);
  };
  return {
    push: (data) => emit(filter.push(decode(data))),
    flush: () => emit(filter.flush()),
  };
}

/** 制御文字などを見える形に置き換えて出す (stream-json でないログ用) */
export const sanitizedSink = (write: OutputWrite): LogSink => filteredSink(write, sanitizeFilter());

/** stream-json を行ごとに整形して出す */
export const streamJsonSink = (write: OutputWrite): LogSink =>
  filteredSink(write, lineFilter(formatStreamJsonLine));
