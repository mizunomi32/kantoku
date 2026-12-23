/** 経過時間を「45秒」「3分05秒」「1時間02分」の形にする */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const p = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}時間${p(m)}分`;
  if (m > 0) return `${m}分${p(s)}秒`;
  return `${s}秒`;
}
