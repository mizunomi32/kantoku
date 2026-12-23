/** タスクの状態の名前。状態の種類は core の TaskStatus で、足りないものは CLI の型チェックで分かる */
export const TASK_STATUS_LABEL = {
  pending: "待機中",
  running: "実行中",
  verifying: "検証中",
  passed: "成功",
  failed: "検証失敗",
  "no-changes": "変更なし",
  timeout: "時間切れ",
  error: "エラー",
  interrupted: "中断",
} as const;

/** 実行の状態の名前 */
export const RUN_STATUS_LABEL = {
  running: "実行中",
  completed: "完了",
  interrupted: "中断",
} as const;

export const LOG_KIND_LABEL = { agent: "エージェント", verify: "検証" } as const;

/**
 * ログの状態。試行の結果がどうなったかは書かない (結果は、タスクの状態とエラーの欄で示す)。
 * 書き込みの失敗はふつう結果に影響しないが、失敗を記録できずに止めた試行などでは結果の原因になっている。
 * 読むのを打ち切った試行はエラーにするが、その結果を記録できずに実行が閉じられると、エラーとは記録されない
 */
export const LOG_STATE_LABEL = {
  incomplete: "書き込みに失敗し、欠けているかもしれません",
  cut: "途中までです（出力を読むのを打ち切りました）",
} as const;
