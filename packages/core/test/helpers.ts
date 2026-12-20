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
