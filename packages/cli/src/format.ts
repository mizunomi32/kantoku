import type { OrchestratorEvent, RunRecord, RunSummary, TaskRecord, TaskStatus } from "@kantoku/core";

export const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: "待機中",
  running: "実行中",
  verifying: "検証中",
  passed: "成功",
  failed: "検証失敗",
  "no-changes": "変更なし",
  timeout: "時間切れ",
  error: "エラー",
  interrupted: "中断",
};

const RUN_STATUS_LABEL: Record<RunRecord["status"], string> = {
  running: "実行中",
  completed: "完了",
  interrupted: "中断",
};

/** 全角文字を幅 2 として数える (表の桁をそろえるため) */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

export function formatTable(rows: string[][]): string {
  const cols = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, c) =>
    Math.max(...rows.map((r) => displayWidth(r[c] ?? ""))),
  );
  return rows
    .map((r) =>
      r
        .map((cell, c) => cell + " ".repeat(Math.max(0, (widths[c] ?? 0) - displayWidth(cell))))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

function taskCost(t: TaskRecord): number {
  return t.attempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0);
}

const LOG_KIND_LABEL = { agent: "エージェント", verify: "検証" } as const;
/**
 * ログの状態。試行の結果がどうなったかは書かない (結果は、タスクの状態とエラーの欄で示す)。
 * 書き込みの失敗はふつう結果に影響しないが、失敗を記録できずに止めた試行などでは結果の原因になっている。
 * 読むのを打ち切った試行はエラーにするが、その結果を記録できずに実行が閉じられると、エラーとは記録されない
 */
const LOG_STATE_LABEL = {
  incomplete: "書き込みに失敗し、欠けているかもしれません",
  cut: "途中までです（出力を読むのを打ち切りました）",
} as const;

/**
 * 端末の表示を乱す文字を、見える形 (\u{...}) に替える。C0・C1 の制御文字 (改行やエスケープを含む) と、
 * 文字の向きを変える制御文字が対象。ログの理由は OS やライブラリのエラー文から作るので、中身を信じない。
 * keepNewline なら、改行 (LF) だけはそのまま残す (何行にもなるエラーの文を、行のまま表示するため)
 */
export function visible(text: string, opts: { keepNewline?: boolean } = {}): string {
  const unsafe = (cp: number) =>
    (cp <= 0x1f && !(opts.keepNewline && cp === 0x0a)) ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x061c ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069);
  return Array.from(text, (c) => {
    const cp = c.codePointAt(0) as number;
    return unsafe(cp) ? `\\u{${cp.toString(16).padStart(4, "0")}}` : c;
  }).join("");
}

function formatDiff(t: TaskRecord): string {
  if (!t.diff || t.diff.files === 0) return "-";
  return `${t.diff.files} files +${t.diff.insertions} -${t.diff.deletions}`;
}

/** 実行結果のまとめ */
export function formatRun(run: RunRecord): string {
  const rows = [["タスク", "エージェント", "状態", "試行", "変更", "費用", "ブランチ"]];
  for (const t of run.tasks) {
    const cost = taskCost(t);
    rows.push([
      t.id,
      t.agent,
      STATUS_LABEL[t.status],
      String(t.attempts.length),
      formatDiff(t),
      cost > 0 ? `$${cost.toFixed(2)}` : "-",
      t.branch,
    ]);
  }
  const lines = [
    `実行 ${run.id}（${RUN_STATUS_LABEL[run.status]}）  ベース: ${run.baseRef} @ ${run.baseCommit.slice(0, 8)}`,
    "",
    formatTable(rows),
  ];

  const total = run.tasks.reduce((sum, t) => sum + taskCost(t), 0);
  if (total > 0) lines.push("", `合計費用: $${total.toFixed(2)}（費用を報告するエージェントの分だけ）`);

  const problems = run.tasks.filter((t) => t.error);
  if (problems.length) {
    lines.push("", "エラー:");
    // エラーの文にも、ログの理由や外のコマンドのメッセージが入る。改行は残し、ほかの制御文字は見える形にする
    for (const t of problems) lines.push(`  ${t.id}: ${visible(t.error ?? "", { keepNewline: true })}`);
  }

  // 書き込みに失敗しただけならタスクの結果は変わらないので、黙って成功に見せないよう、ここで示す。
  // 試行の結果にどう関わるかは状態によって違うので、行ごとに書く
  const logs = run.tasks.flatMap((t) =>
    t.attempts.flatMap((a) =>
      (["agent", "verify"] as const).flatMap((kind) => {
        const log = kind === "agent" ? a.agentLog : a.verifyLog;
        if (!log || log.state === "complete") return [];
        const reason = log.reason ? `: ${visible(log.reason)}` : "";
        return [
          `  ${t.id} 試行 ${a.attempt} の${LOG_KIND_LABEL[kind]}のログは${LOG_STATE_LABEL[log.state]}${reason}`,
        ];
      }),
    ),
  );
  if (logs.length) lines.push("", "ログ:", ...logs);

  const passed = run.tasks.find((t) => t.status === "passed");
  if (passed) {
    const base = run.baseCommit.slice(0, 8);
    lines.push(
      "",
      "変更の確認とマージ:",
      `  git diff ${base}...${passed.branch}`,
      `  git merge --no-ff ${passed.branch}`,
    );
    const verified = run.tasks.filter((t) => t.status === "passed" && t.commit);
    if (verified.length) {
      // ブランチは後から動くことがあるので、検証に合格したコミットも示す
      lines.push("", "合格したコミット（ブランチの先頭がこれと違えば、後から変更されています）:");
      for (const t of verified) lines.push(`  ${t.id}: ${t.commit?.slice(0, 12)}`);
    }
    lines.push("", `片付け: kantoku clean ${run.id}`);
  }
  return lines.join("\n");
}

export function formatRunList(runs: RunSummary[]): string {
  const rows = [["実行 ID", "状態", "タスク", "成功", "開始"]];
  for (const r of runs) {
    rows.push([r.id, RUN_STATUS_LABEL[r.status], String(r.taskCount), String(r.passedCount), r.startedAt]);
  }
  return formatTable(rows);
}

/** 実行中の進捗を 1 行で表す。表示しないイベントは undefined */
export function formatEvent(e: OrchestratorEvent): string | undefined {
  switch (e.type) {
    case "run.started":
      return `実行 ${e.runId}: ${e.taskCount} 件のタスクを最大 ${e.concurrency} 並列で実行します`;
    case "task.attempt":
      return `[${e.taskId}] 試行 ${e.attempt} を開始（${e.agent}）`;
    case "task.verifying":
      return `[${e.taskId}] 検証中`;
    case "task.retry":
      return `[${e.taskId}] ${e.reason}。再試行します`;
    case "task.log":
      return (
        `[${e.taskId}] 試行 ${e.attempt} の${LOG_KIND_LABEL[e.kind]}のログは${LOG_STATE_LABEL[e.state]}: ${visible(e.reason)}` +
        (e.recordError
          ? `。このことを記録できないため、この試行をエラーにします（動いているプロセスは止めます）: ${visible(e.recordError)}`
          : "")
      );
    case "task.finished": {
      const diff =
        e.diff && e.diff.files > 0
          ? `（${e.diff.files} files +${e.diff.insertions} -${e.diff.deletions}）`
          : "";
      const error = e.error ? `: ${visible(e.error, { keepNewline: true })}` : "";
      return `[${e.taskId}] ${STATUS_LABEL[e.status]}${diff}${error}`;
    }
    case "run.finished":
      return undefined;
  }
}
