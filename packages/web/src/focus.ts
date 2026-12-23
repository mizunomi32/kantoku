import type { AnyRouter } from "@tanstack/react-router";

/**
 * 別の画面に移ると、押したリンクが消えてフォーカスが行き場をなくすので、本文に移す。
 * ブラウザの「戻る」で戻ったときは、見ていた画面へのリンクが見えていれば、そこに置く (長い一覧の続きから、キーボードで進める)。
 * ルーターがスクロールの位置を戻したあとに呼ばれるよう、ルーターを作った後に登録する
 */
export function moveFocusOnNavigation(router: AnyRouter): void {
  router.subscribe("onRendered", ({ fromLocation, toLocation, pathChanged }) => {
    const main = document.querySelector("main");
    if (!fromLocation || !pathChanged) return;
    // 押したリンクが枠にあれば、消えていない
    if (document.activeElement !== document.body && document.activeElement !== main) return;
    const back = toLocation.state.__TSR_index < fromLocation.state.__TSR_index;
    const link = [...((back && main?.querySelectorAll("a")) || [])].find((a) => {
      const { top, bottom } = a.getBoundingClientRect();
      return a.getAttribute("href") === fromLocation.href && top >= 0 && bottom <= window.innerHeight;
    });
    (link ?? main)?.focus({ preventScroll: true });
  });
}
