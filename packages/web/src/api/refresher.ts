/** 取り直しの間隔の下限 */
export const REFRESH_GAP_MS = 1000;
/** 間隔の上限。接続の空きを待って遅くなっただけのこともあるので、届いた変化を長くは待たせない */
export const MAX_REFRESH_GAP_MS = 5000;

/**
 * 取り直しをまとめる。イベントが続けて届いても、要求を重ねず、1 件ごとにも送らない。
 * - 最初の合図では、すぐ取り直す
 * - 取り直している間と、そのあと少しの間に届いた合図は、まとめて 1 回にする
 *   (取り直している間のものは、その応答に入っていないことがあるので、必ずあとでもう 1 回取り直す)
 * - 応答に時間がかかるとき (大きな実行、遅い経路) は、それに合わせて間を空ける
 */
export function createRefresher(refresh: () => Promise<unknown>) {
  let busy = false;
  let again = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = async () => {
    busy = true;
    again = false;
    const started = performance.now();
    // 失敗は、Query が画面に出す
    await refresh().catch(() => {});
    if (stopped) return;
    timer = setTimeout(
      () => {
        busy = false;
        if (again) void run();
      },
      Math.min(MAX_REFRESH_GAP_MS, Math.max(REFRESH_GAP_MS, 3 * (performance.now() - started))),
    );
  };
  return {
    request(): void {
      again = true;
      if (!busy && !stopped) void run();
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
