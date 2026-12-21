import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { git } from "../src/git.ts";

const created: string[] = [];

// テストごとに、作った一時ディレクトリを片付ける
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** テストが終わると消える一時ディレクトリを作る */
export async function tempDir(name: string): Promise<string> {
  // macOS の /tmp はシンボリックリンクなので、git が返すパスとそろえる
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), `kantoku-${name}-`)));
  created.push(dir);
  return dir;
}

/** README.md だけをコミットした一時的な git リポジトリを作る */
export async function initRepo(): Promise<string> {
  const dir = await tempDir("repo");
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["config", "user.name", "test"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(dir, "README.md"), "# test\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

/** setsid が使えるか。別のセッションに移る子を作るテストは、使えないときは飛ばす */
export const hasSetsid = spawnSync("sh", ["-c", "command -v setsid"]).status === 0;

/**
 * 別のセッションに移って出力を持ったまま 30 秒残る子を起動し、移り終えるまで待つシェルの断片。
 * 子は移ったあとで自分の pid を pidFile に書くので、それを (maxWaitMs を上限に) 待ってから先へ進む。
 * 固定の sleep だと、移る前に先頭が終わってグループごと止められることがある
 */
export function escapedChild(pidFile: string, maxWaitMs = 10_000): string {
  const tries = Math.ceil(maxWaitMs / 50);
  return [
    `setsid sh -c 'echo $$ > ${pidFile}; exec sleep 30' &`,
    `i=0; while [ ! -s ${pidFile} ] && [ $i -lt ${tries} ]; do sleep 0.05; i=$((i+1)); done`,
  ].join(" ");
}
