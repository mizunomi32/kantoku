import { spawnSync } from "node:child_process";
import type { AgentSettings, RunConfig, TaskSpec } from "@kantoku/core";

export { initRepo, tempDir } from "../../core/test/helpers.ts";

/** シェルに埋め込むパスを引用する */
export const q = (p: string) => `'${p.replaceAll("'", `'\\''`)}'`;

/** シェルコマンドをエージェントとして動かすタスク */
export function task(id: string, run: string, extra: Partial<TaskSpec> = {}): TaskSpec {
  const agentOptions: AgentSettings = { claude: {}, codex: {}, command: { run } };
  return {
    id,
    prompt: `${id} をやって`,
    agent: "command",
    retries: 0,
    timeoutMinutes: 1,
    agentOptions,
    ...extra,
  };
}

export function config(repo: string, tasks: TaskSpec[], concurrency = 2): RunConfig {
  return { repo, base: "HEAD", concurrency, tasks };
}

/** もう動いていないプロセスの ID */
export function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  return Number(child.stdout.toString());
}

/** 共有ログの start / end から、同時に動いた数の最大を求める */
export function maxConcurrent(log: string): number {
  let running = 0;
  let max = 0;
  for (const line of log.trim().split("\n")) {
    running += line === "start" ? 1 : -1;
    max = Math.max(max, running);
  }
  return max;
}
