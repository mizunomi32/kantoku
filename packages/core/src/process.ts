import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";

/** 起動するプロセスの指定 */
export interface SpawnSpec {
  command: string;
  args: string[];
  /** true のとき command をシェル経由で実行する (args は使わない) */
  shell: boolean;
  /** process.env に追加する環境変数 */
  env?: Record<string, string>;
}

export interface RunProcessOptions {
  cwd: string;
  /** stdout と stderr をそのまま書き出すファイル */
  logFile: string;
  /** これを超えたらプロセスグループごと止める */
  timeoutMs: number;
  /** 中断用のシグナル。abort されたらプロセスグループごと止める */
  signal?: AbortSignal;
  /** SIGTERM を送ってから SIGKILL を送るまでの猶予 */
  killGraceMs?: number;
  /** 保持する JSON イベントの最大数 (古いものから捨てる) */
  maxEvents?: number;
  /** 保持する出力の末尾の文字数 */
  tailChars?: number;
  /** stdout の JSON 行を 1 件読むたびに呼ばれる */
  onEvent?: (event: unknown) => void;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** 起動できなかったとき (コマンドが見つからない等) のエラー */
  spawnError?: string;
  /** stdout と stderr を合わせた出力の末尾 */
  tail: string;
  /** stdout のうち JSON として読めた行 */
  events: unknown[];
  durationMs: number;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  // 親が終了していても、グループに孫プロセスが残っていることがあるので終了状態は見ない
  if (child.pid === undefined) return;
  try {
    // detached で起動しているので、負の pid でプロセスグループ全体に送る
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // すでに終了している
    }
  }
}

/**
 * プロセスを起動して終了を待つ。
 * 出力はログファイルに書き出し、stdout の JSON 行 (stream-json / JSONL) を集める。
 * 時間切れと中断のときは、子プロセスが起動した孫プロセスも含めて止める。
 */
export function runProcess(spec: SpawnSpec, opts: RunProcessOptions): Promise<ProcessResult> {
  const maxEvents = opts.maxEvents ?? 500;
  const tailChars = opts.tailChars ?? 8000;
  const killGraceMs = opts.killGraceMs ?? 10_000;
  const started = Date.now();

  return new Promise((resolve) => {
    const log = createWriteStream(opts.logFile, { flags: "a" });
    const events: unknown[] = [];
    let tail = "";
    let lineBuf = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const appendTail = (s: string) => {
      tail = (tail + s).slice(-tailChars);
    };
    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      events.push(event);
      if (events.length > maxEvents) events.shift();
      opts.onEvent?.(event);
    };

    const child = spawn(spec.command, spec.shell ? [] : spec.args, {
      cwd: opts.cwd,
      shell: spec.shell,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...spec.env },
    });

    const stop = () => {
      killGroup(child, "SIGTERM");
      killTimer ??= setTimeout(() => killGroup(child, "SIGKILL"), killGraceMs);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf8");
      log.write(s);
      appendTail(s);
      lineBuf += s;
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf8");
      log.write(s);
      appendTail(s);
    });

    const finish = (r: Pick<ProcessResult, "exitCode" | "signal" | "spawnError">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (lineBuf) handleLine(lineBuf);
      // 親が終了しても孫プロセスが残っていることがあるので、念のためグループに送る
      if (timedOut || aborted) killGroup(child, "SIGKILL");
      log.end(() =>
        resolve({
          exitCode: r.exitCode,
          signal: r.signal,
          ...(r.spawnError ? { spawnError: r.spawnError } : {}),
          timedOut,
          aborted,
          tail,
          events,
          durationMs: Date.now() - started,
        }),
      );
    };

    child.on("error", (err) => finish({ exitCode: null, signal: null, spawnError: err.message }));
    child.on("close", (code, signal) => finish({ exitCode: code, signal }));
  });
}
