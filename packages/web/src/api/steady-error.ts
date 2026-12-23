import { useState } from "react";

/**
 * 画面に出すエラー。Query は、まだ 1 度も読めていないと、読み直しを始めたときに error を消す。
 * そのまま出すと、読み直すたびに (一定の間隔のときも) エラーの表示が消えて、ボタンのフォーカスも外れるので、読めるまで前のエラーを残す
 */
export function useSteadyError(query: { data: unknown; error: Error | null }): Error | null {
  const [last, setLast] = useState<Error | null>(null);
  const shown = query.error ?? (query.data === undefined ? last : null);
  if (shown !== last) setLast(shown);
  return shown;
}
