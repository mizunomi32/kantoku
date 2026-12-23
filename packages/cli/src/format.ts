import {
  FINISHED_TASK_STATUSES,
  type OrchestratorEvent,
  type RunRecord,
  type RunSummary,
  type TaskRecord,
  type TaskStatus,
} from "@kantoku/core";
import { sanitize, sanitizeBlock, sanitizeLine } from "./sanitize.ts";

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

export const RUN_STATUS_LABEL: Record<RunRecord["status"], string> = {
  running: "実行中",
  completed: "完了",
  interrupted: "中断",
};

/** 前の文字に重なるか、見えない文字 (濁点を分けて書いた日本語の U+3099、アクセント、ゼロ幅の空白など) */
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\u200b-\u200d\u2060\ufeff]$/u;

/** 全角文字を幅 2、前の文字に重なる文字を幅 0 として数える (表の桁をそろえるため) */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    if (ZERO_WIDTH.test(ch)) continue;
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xa960 && cp <= 0xa97c) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xfe50 && cp <= 0xfe6b) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x16fe0 && cp <= 0x18d08) ||
      (cp >= 0x1aff0 && cp <= 0x1b2fb) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

/**
 * 表にする。セルは 1 行に収めるので、制御文字と改行は見える形に置き換える。
 * タブは、端末が次のタブ位置まで進めて桁がずれるので、空白 1 つにする
 */
export function formatTable(input: string[][]): string {
  const rows = input.map((r) => r.map((cell) => sanitizeLine(cell).replaceAll("\t", " ")));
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

function formatDiff(t: TaskRecord): string {
  if (!t.diff || t.diff.files === 0) return "-";
  return `${t.diff.files} files +${t.diff.insertions} -${t.diff.deletions}`;
}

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

/**
 * タスクにかかった時間 (ミリ秒)。最初の試行の開始から、最後の試行の終わりまで (試行の間の時間も含む)。
 * まだ終わっていないタスクは now まで。now がなければ、終わっていないタスクは undefined
 * (試行は終わっていても、タスクが終わっていなければ、検証や再試行で時間はまだ進む)
 */
export function taskElapsedMs(t: TaskRecord, now?: number): number | undefined {
  const first = t.attempts[0];
  const last = t.attempts.at(-1);
  if (!first || !last) return undefined;
  if (now === undefined && !FINISHED_TASK_STATUSES.includes(t.status)) return undefined;
  const start = Date.parse(first.startedAt);
  const end =
    last.endedAt !== undefined
      ? Date.parse(last.endedAt)
      : FINISHED_TASK_STATUSES.includes(t.status)
        ? Number.NaN
        : (now ?? Number.NaN);
  const ms = end - start;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

export interface FormatRunOptions {
  /** 終わっていないタスクの経過時間を測る時刻 (ミリ秒)。既定はいま */
  now?: number;
  /** 終わっていないタスクの経過時間を出さない (時間が進むだけで行が変わらないようにする) */
  freezeRunning?: boolean;
}

/** 実行結果のまとめ */
export function formatRun(run: RunRecord, opts: FormatRunOptions = {}): string {
  const now = opts.freezeRunning ? undefined : (opts.now ?? Date.now());
  const rows = [["タスク", "エージェント", "状態", "試行", "経過", "変更", "費用", "ブランチ"]];
  for (const t of run.tasks) {
    const cost = taskCost(t);
    const elapsed = taskElapsedMs(t, now);
    rows.push([
      t.id,
      t.agent,
      STATUS_LABEL[t.status],
      String(t.attempts.length),
      elapsed === undefined ? "-" : formatDuration(elapsed),
      formatDiff(t),
      cost > 0 ? `$${cost.toFixed(2)}` : "-",
      t.branch,
    ]);
  }
  const lines = [
    `実行 ${sanitizeLine(run.id)}（${RUN_STATUS_LABEL[run.status]}）  ベース: ${sanitizeLine(run.baseRef)} @ ${sanitizeLine(run.baseCommit.slice(0, 8))}`,
    ...(run.rerunOf !== undefined ? [`実行 ${sanitizeLine(run.rerunOf)} の再実行`] : []),
    "",
    formatTable(rows),
  ];

  const total = run.tasks.reduce((sum, t) => sum + taskCost(t), 0);
  if (total > 0) lines.push("", `合計費用: $${total.toFixed(2)}（費用を報告するエージェントの分だけ）`);

  const problems = run.tasks.filter((t) => t.error);
  if (problems.length) {
    lines.push("", "エラー:");
    // エラーの文は記録から来る (git やエージェントの出力を含む)。複数行のことがあるので、改行は残し、続きの行を字下げする
    for (const t of problems) lines.push(`  ${sanitizeLine(t.id)}: ${sanitizeBlock(t.error ?? "")}`);
  }

  // 書き込みに失敗しただけならタスクの結果は変わらないので、黙って成功に見せないよう、ここで示す。
  // 試行の結果にどう関わるかは状態によって違うので、行ごとに書く
  const logs = run.tasks.flatMap((t) =>
    t.attempts.flatMap((a) =>
      (["agent", "verify"] as const).flatMap((kind) => {
        const log = kind === "agent" ? a.agentLog : a.verifyLog;
        if (!log || log.state === "complete") return [];
        const reason = log.reason ? `: ${sanitizeLine(log.reason)}` : "";
        return [
          `  ${sanitizeLine(t.id)} 試行 ${a.attempt} の${LOG_KIND_LABEL[kind]}のログは${LOG_STATE_LABEL[log.state]}${reason}`,
        ];
      }),
    ),
  );
  if (logs.length) lines.push("", "ログ:", ...logs);

  const passed = run.tasks.find((t) => t.status === "passed");
  if (passed) {
    const base = sanitizeLine(run.baseCommit.slice(0, 8));
    const branch = sanitizeLine(passed.branch);
    lines.push("", "変更の確認とマージ:", `  git diff ${base}...${branch}`, `  git merge --no-ff ${branch}`);
    const verified = run.tasks.filter((t) => t.status === "passed" && t.commit);
    if (verified.length) {
      // ブランチは後から動くことがあるので、検証に合格したコミットも示す
      lines.push("", "合格したコミット（ブランチの先頭がこれと違えば、後から変更されています）:");
      for (const t of verified) {
        lines.push(`  ${sanitizeLine(t.id)}: ${sanitizeLine(t.commit?.slice(0, 12) ?? "")}`);
      }
    }
    lines.push("", `片付け: kantoku clean ${sanitizeLine(run.id)}`);
  }
  // 1 行に収めるものは上で通してある。記録の壊れた値 (数のはずの項目に入った文字列など) も出さないよう、全体も通す
  return sanitize(lines.join("\n"));
}

export function formatRunList(runs: RunSummary[]): string {
  const rows = [["実行 ID", "状態", "タスク", "成功", "開始"]];
  for (const r of runs) {
    rows.push([r.id, RUN_STATUS_LABEL[r.status], String(r.taskCount), String(r.passedCount), r.startedAt]);
  }
  return formatTable(rows);
}

/** run の終了コード。すべてのタスクが成功していれば 0、そうでなければ 2。CLI の中で実行しても、daemon に任せても同じ */
export const runExitCode = (run: RunRecord): number =>
  run.tasks.every((t) => t.status === "passed") ? 0 : 2;

/** 実行中の進捗を 1 行で表す。表示しないイベントは undefined */
export function formatEvent(e: OrchestratorEvent): string | undefined {
  const text = eventText(e);
  return text === undefined ? undefined : sanitizeLine(text);
}

function eventText(e: OrchestratorEvent): string | undefined {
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
        `[${e.taskId}] 試行 ${e.attempt} の${LOG_KIND_LABEL[e.kind]}のログは${LOG_STATE_LABEL[e.state]}: ${e.reason}` +
        (e.recordError
          ? `。このことを記録できないため、この試行をエラーにします（動いているプロセスは止めます）: ${e.recordError}`
          : "")
      );
    case "task.finished": {
      const diff =
        e.diff && e.diff.files > 0
          ? `（${e.diff.files} files +${e.diff.insertions} -${e.diff.deletions}）`
          : "";
      const error = e.error ? `: ${e.error}` : "";
      return `[${e.taskId}] ${STATUS_LABEL[e.status]}${diff}${error}`;
    }
    case "run.finished":
      return undefined;
  }
}
