import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test as base, expect } from "@playwright/test";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../packages/cli/dist/main.js", import.meta.url));

/** daemon が止まるのを待つ時間。動いているエージェントを止める猶予 (10 秒) より長くする */
const STOP_MS = 20_000;

/** テストごとの、使い捨てのリポジトリと daemon */
export interface Kantoku {
  /** kantoku を動かして、標準出力を返す。失敗したら投げる */
  cli(...args: string[]): Promise<string>;
  /**
   * kantoku.yaml を書く。タスクは、finish を呼ぶまで 1 行ずつログを書き続け、終わるときにファイルを 1 つ変える。
   * failing のタスクは、検証で不合格になる
   */
  writeTasks(ids: string[], failing?: string[]): Promise<void>;
  /** タスクのコマンドが動き出して、ログに書き始めたか */
  started(id: string): boolean;
  /** いまのタスクも、このあと動かすタスクも、終わらせる */
  finish(): Promise<void>;
}

/** PATH にある git の場所。下の環境には、git と node だけを渡す */
function findGit(): string {
  const found = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((dir) => path.join(dir, "git"))
    .find((file) => path.isAbsolute(file) && existsSync(file));
  if (!found) throw new Error("git が見つかりません");
  return found;
}

async function stop(child: ChildProcess): Promise<void> {
  // 自分が起動した子だけに送る。終わっていれば、pid が使い回されていても送られない
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
  await exited;
  clearTimeout(timer);
}

export const test = base.extend<{ kantoku: Kantoku; problems: string[] }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright は、使う fixture を引数の分割代入から読む
  kantoku: async ({}, use) => {
    if (!existsSync(CLI)) throw new Error("先に pnpm build でビルドしてください");
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "kantoku-e2e-")));
    const repo = path.join(root, "repo");
    const bin = path.join(root, "bin");
    const release = path.join(root, "release");
    // 手元の設定やログイン情報を渡さない。claude と codex は、どこかで呼ばれても、本物ではなく失敗するものが動く
    const env = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: path.join(root, "home"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    let daemon: ChildProcess | undefined;
    try {
      await Promise.all([mkdir(repo), mkdir(bin), mkdir(env.HOME)]);
      await symlink(process.execPath, path.join(bin, "node"));
      await symlink(findGit(), path.join(bin, "git"));
      for (const agent of ["claude", "codex"]) {
        await writeFile(path.join(bin, agent), "#!/bin/sh\necho 'テストでは使えません' >&2\nexit 1\n", {
          mode: 0o755,
        });
      }

      const run = async (file: string, args: string[]) =>
        (await execFileAsync(file, args, { cwd: repo, env, timeout: 30_000 })).stdout.trim();
      const git = (...args: string[]) => run("git", args);
      await git("init", "-q", "-b", "main");
      await git("config", "user.name", "test");
      await git("config", "user.email", "test@example.com");
      await git("config", "maintenance.auto", "false");
      await git("commit", "-q", "--allow-empty", "-m", "init");

      let output = "";
      const child = spawn(process.execPath, [CLI, "daemon", "start", "--foreground"], {
        cwd: repo,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      daemon = child;
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const cli = (...args: string[]) => run(process.execPath, [CLI, ...args]);
      await expect
        .poll(
          async () => {
            if (child.exitCode !== null) throw new Error(`daemon が終わりました:\n${output}`);
            return await cli("daemon", "status").then(
              () => true,
              () => false,
            );
          },
          { message: "daemon が応答する", timeout: 30_000 },
        )
        .toBe(true);

      const startedFile = (id: string) => path.join(root, `started-${id}`);
      await use({
        cli,
        writeTasks: (ids, failing = []) =>
          writeFile(
            path.join(repo, "kantoku.yaml"),
            JSON.stringify({
              defaults: { agent: "command", retries: 0 },
              tasks: ids.map((id) => ({
                id,
                prompt: `${id} の作業をする`,
                ...(failing.includes(id) ? { verify: "exit 1" } : {}),
                agents: {
                  command: {
                    // テストが途中で死んでも、いつまでも動き続けないように、回数を限る
                    run: `echo "はじめ"; : > "${startedFile(id)}"; i=0; while [ ! -e "${release}" ] && [ $i -lt 1200 ]; do i=$((i+1)); echo "$i 行目"; sleep 0.1; done; echo ok > ${id}.txt; echo "おわり"`,
                  },
                },
              })),
            }),
          ),
        started: (id) => existsSync(startedFile(id)),
        finish: () => writeFile(release, ""),
      });
    } finally {
      if (daemon) await stop(daemon);
      await rm(root, { recursive: true, force: true });
    }
  },

  /** 画面で起きた失敗。CSP で止められたものも、コンソールに出る */
  problems: [
    // kantoku を先に用意して、画面を閉じてから daemon を止める (止まるときのつながらない知らせを数えない)
    async ({ kantoku: _, page }, use) => {
      const problems: string[] = [];
      page.on("console", (message) => {
        if (["error", "warning"].includes(message.type())) problems.push(message.text());
      });
      page.on("pageerror", (error) => problems.push(String(error)));
      await use(problems);
      expect(problems, "コンソールのエラーと警告").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
