import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach } from "vitest";
import { type Io, main } from "../src/cli.ts";

const execFileAsync = promisify(execFile);
const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export async function tempDir(name: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), `kantoku-${name}-`)));
  created.push(dir);
  return dir;
}

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trimEnd();
}

/** README.md だけをコミットした一時的な git リポジトリを作る */
export async function initRepo(): Promise<string> {
  const dir = await tempDir("cli-repo");
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "test"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(dir, "README.md"), "# test\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

/** CLI を呼び出して、終了コードと出力を返す */
export async function cli(cwd: string, ...argv: string[]) {
  return cliWith({}, cwd, ...argv);
}

/** Io の一部を差し替えて CLI を呼び出す */
export async function cliWith(extra: Partial<Io>, cwd: string, ...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const io: Io = { cwd, stdout: (s) => (stdout += s), stderr: (s) => (stderr += s), ...extra };
  const code = await main(argv, io);
  return { code, stdout, stderr };
}

/** もう動いていないプロセスの ID */
export function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  return Number(child.stdout.toString());
}
