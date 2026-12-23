import { useRef, useState } from "react";
import { ApiText } from "./api-text.tsx";

/** 初めに出す文字数。これより長いと、描くのに時間がかかる */
const INITIAL_CHARS = 10_000;

/** 複数行のことがある、長い文字列 (プロンプト、エラー、まとめ)。高さを抑え、中をスクロールさせる */
export function LongText({ label, children }: { label: string; children: string }) {
  const [all, setAll] = useState(false);
  const body = useRef<HTMLElement>(null);
  const cut = !all && children.length > INITIAL_CHARS;
  // 絵文字などの、2 つで 1 文字になる組の途中では切らない
  const shown = cut ? children.slice(0, INITIAL_CHARS).replace(/[\ud800-\udbff]$/, "") : children;
  return (
    <div className="long-text">
      <h4>{label}</h4>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: キーボードでもスクロールできるようにする */}
      <section ref={body} className="long-text-body" tabIndex={0} aria-label={label}>
        <ApiText multiline>{shown}</ApiText>
      </section>
      {cut && (
        <button
          type="button"
          onClick={() => {
            setAll(true);
            // このボタンは消えるので、フォーカスを本文に移す
            body.current?.focus({ preventScroll: true });
          }}
        >
          残りの {(children.length - shown.length).toLocaleString("ja-JP")} 文字も表示する
        </button>
      )}
    </div>
  );
}
