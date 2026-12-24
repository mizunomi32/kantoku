import { readFile } from "node:fs/promises";
import path from "node:path";
import { type AgentKind, DEFAULT_PERMISSION_MODE, DEFAULT_SANDBOX, type TaskSpec } from "./config.ts";
import type { ProcessResult, SpawnSpec } from "./process.ts";

/** エージェントを 1 回起動するときの情報 */
export interface AgentContext {
  task: TaskSpec;
  /** 実際に渡すプロンプト (再試行のときはフィードバックを含む) */
  prompt: string;
  /** 作業用の worktree */
  worktree: string;
  /** ログなどを置くディレクトリ (worktree の外)。応答しないマウントにあって使えなければ undefined */
  taskDir: string | undefined;
  /** 1 から始まる試行番号 */
  attempt: number;
}

/** エージェントの出力から読み取った結果 */
export interface AgentOutcome {
  /** 費用 (USD)。エージェントが報告したときだけ */
  costUsd?: number;
  /** Claude のセッション ID / Codex のスレッド ID */
  sessionId?: string;
  /** エージェントの最終メッセージ */
  summary?: string;
  /** エージェントが報告したエラー */
  error?: string;
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  /** 起動するコマンドを組み立てる */
  command(ctx: AgentContext): SpawnSpec;
  /** プロセスの終了後に、出力から結果を読み取る */
  outcome(ctx: AgentContext, result: ProcessResult): Promise<AgentOutcome>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 型が合うときだけ値を入れる (exactOptionalPropertyTypes でも安全なように) */
function put<K extends keyof AgentOutcome>(out: AgentOutcome, key: K, value: unknown, type: string): void {
  if (typeof value === type) out[key] = value as AgentOutcome[K];
}

/**
 * Claude Code: `claude -p --output-format stream-json`
 * 最後の `result` イベントに費用・セッション ID・最終メッセージが入る。
 * プロンプトは標準入力で渡す (コマンドラインの引数は、ほかの利用者にも ps などで見える)。
 * -p では、プロンプトの引数がなければ、標準入力の全体がプロンプトになる
 */
export const claudeAdapter: AgentAdapter = {
  kind: "claude",
  command({ task, prompt }) {
    const o = task.agentOptions.claude;
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      // -p と stream-json を一緒に使うときは --verbose が必要
      "--verbose",
      "--permission-mode",
      o.permissionMode ?? DEFAULT_PERMISSION_MODE,
    ];
    if (o.model) args.push("--model", o.model);
    if (o.allowedTools?.length) args.push("--allowed-tools", ...o.allowedTools);
    if (o.maxBudgetUsd !== undefined) args.push("--max-budget-usd", String(o.maxBudgetUsd));
    if (o.extraArgs) args.push(...o.extraArgs);
    return { command: "claude", args, shell: false, input: prompt };
  },
  async outcome(_ctx, result) {
    const out: AgentOutcome = {};
    const final = result.events.findLast((e) => isRecord(e) && e.type === "result");
    if (!isRecord(final)) return out;
    put(out, "costUsd", final.total_cost_usd, "number");
    put(out, "sessionId", final.session_id, "string");
    put(out, "summary", final.result, "string");
    if (final.is_error === true) {
      const errors = Array.isArray(final.errors) ? final.errors.filter((e) => typeof e === "string") : [];
      out.error = errors.length
        ? errors.join("; ")
        : `Claude Code がエラーで終了しました (${String(final.subtype)})`;
    }
    return out;
  },
};

/**
 * Codex: `codex exec --json`
 * 最初の `thread.started` にスレッド ID、`turn.failed` と `error` にエラーが入る。
 * 最終メッセージは --output-last-message で書き出したファイルから読む。
 * プロンプトは、claude と同じ理由で標準入力で渡す (プロンプトの引数を "-" にすると、標準入力から読む)
 */
export const codexAdapter: AgentAdapter = {
  kind: "codex",
  command({ task, prompt, worktree, taskDir, attempt }) {
    const o = task.agentOptions.codex;
    const args = [
      "exec",
      "--json",
      "--sandbox",
      o.sandbox ?? DEFAULT_SANDBOX,
      "--cd",
      worktree,
      ...(taskDir === undefined ? [] : ["--output-last-message", lastMessageFile(taskDir, attempt)]),
    ];
    if (o.model) args.push("--model", o.model);
    if (o.extraArgs) args.push(...o.extraArgs);
    // --image のように値をいくつでも取るオプションが extraArgs にあっても、その値にならないよう "--" の後ろに置く
    args.push("--", "-");
    return { command: "codex", args, shell: false, input: prompt };
  },
  async outcome({ taskDir, attempt }, result) {
    const out: AgentOutcome = {};
    const errors: string[] = [];
    let lastMessage: string | undefined;
    // thread.started は最初のイベントなので、events から捨てられていても headEvents に残っている
    const started = result.headEvents.find((e) => isRecord(e) && e.type === "thread.started");
    if (isRecord(started)) put(out, "sessionId", started.thread_id, "string");
    for (const e of result.events) {
      if (!isRecord(e)) continue;
      if (e.type === "error" && typeof e.message === "string") errors.push(e.message);
      if (e.type === "turn.failed" && isRecord(e.error) && typeof e.error.message === "string") {
        errors.push(e.error.message);
      }
      if (
        e.type === "item.completed" &&
        isRecord(e.item) &&
        e.item.type === "agent_message" &&
        typeof e.item.text === "string"
      ) {
        lastMessage = e.item.text;
      }
    }
    try {
      if (taskDir === undefined) throw new Error("最終メッセージのファイルを書かせていない");
      out.summary = await readFile(lastMessageFile(taskDir, attempt), "utf8");
    } catch {
      // 途中で失敗するとファイルができないので、イベントの最後のメッセージを使う
      if (lastMessage !== undefined) out.summary = lastMessage;
    }
    if (errors.length) out.error = errors.join("; ");
    return out;
  },
};

function lastMessageFile(taskDir: string, attempt: number): string {
  return path.join(taskDir, `attempt-${attempt}.last-message.txt`);
}

/**
 * 任意のシェルコマンド。独自のエージェントやテストに使う。
 * プロンプトなどは環境変数で渡すので、コマンド文字列にユーザーの入力は混ざらない。
 */
export const commandAdapter: AgentAdapter = {
  kind: "command",
  command({ task, prompt, worktree, attempt }) {
    const run = task.agentOptions.command?.run;
    if (!run) throw new Error(`タスク ${task.id}: agents.command.run がありません`);
    return {
      command: run,
      args: [],
      shell: true,
      env: {
        KANTOKU_PROMPT: prompt,
        KANTOKU_TASK_ID: task.id,
        KANTOKU_ATTEMPT: String(attempt),
        KANTOKU_WORKTREE: worktree,
      },
    };
  },
  async outcome(_ctx, result) {
    const lastLine = result.tail.trimEnd().split("\n").pop();
    return lastLine ? { summary: lastLine } : {};
  },
};

export const adapters: Record<AgentKind, AgentAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  command: commandAdapter,
};
