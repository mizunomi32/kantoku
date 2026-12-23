import type { ReactNode } from "react";

/** 状態の意味合い。色のほかに、印の形も変える */
export type Tone = "neutral" | "active" | "ok" | "warn" | "bad";

const MARKS: Record<Tone, ReactNode> = {
  // 横線
  neutral: <path d="M3 6h6" />,
  // 点を囲む輪
  active: (
    <>
      <circle cx="6" cy="6" r="4.5" />
      <circle cx="6" cy="6" r="1" />
    </>
  ),
  // チェック
  ok: <path d="m2 6.5 2.7 2.7L10 3.5" />,
  // 感嘆符
  warn: <path d="M6 1.8v5M6 10v.2" />,
  // バツ
  bad: <path d="m2.8 2.8 6.4 6.4M9.2 2.8 2.8 9.2" />,
};

/** 状態の表示。色が分からなくても、文字と印で伝わる。children には必ず状態の名前を書く */
export function StatusLabel({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`status status-${tone}`}>
      <svg viewBox="0 0 12 12" aria-hidden="true">
        {MARKS[tone]}
      </svg>
      {children}
    </span>
  );
}
