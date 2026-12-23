import { formatDuration } from "@kantoku/shared";
import { createContext, use } from "react";
import { formatDateTime, useNow } from "../text/time.ts";
import { ApiText } from "./api-text.tsx";

export function DateTime({ iso }: { iso: string }) {
  const text = formatDateTime(iso);
  return text === undefined ? <ApiText>{iso}</ApiText> : <time dateTime={iso}>{text}</time>;
}

/** 表示している内容が、いまの状態か。daemon から読めない間は、動いているか分からないので、経過時間を進めない */
export const FreshContext = createContext(true);

/** start からの経過時間。終わりがなければ、running の間だけ 1 秒ごとに進める。分からなければ「-」 */
export function Elapsed({
  start,
  end,
  running,
}: {
  start: string | undefined;
  end: string | undefined;
  running: boolean;
}) {
  const ticking = running && end === undefined && start !== undefined;
  const now = useNow(use(FreshContext) && ticking);
  const ms = (end !== undefined ? Date.parse(end) : ticking ? now : Number.NaN) - Date.parse(start ?? "");
  return Number.isNaN(ms) ? "-" : formatDuration(ms);
}
