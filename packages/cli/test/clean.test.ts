import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Store } from "@kantoku/core";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { cli, cliWith, deadPid, git, initRepo, tempDir } from "./helpers.ts";

let repo: string;
let runId: string;
/** alpha と beta の 2 つの worktree がある実行 */
beforeEach(async () => {
  repo = await initRepo();
  await writeFile(
    path.join(repo, "kantoku.yaml"),
    `
agents:
  command:
    run: echo "$KANTOKU_TASK_ID" > "$KANTOKU_TASK_ID.txt"
defaults:
  agent: command
tasks:
  - id: alpha
    prompt: a
  - id: beta
    prompt: b
`,
  );
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "add tasks"]);
  const res = await cli(repo, "run", "kantoku.yaml");
  expect(res.code).toBe(0);
  runId = /実行 (\S+)（/.exec(res.stdout)?.[1] as string;
});

const relOf = (id: string) => `.kantoku/worktrees/${runId}/${id}`;
const wt = (id: string, base = repo) => path.join(base, relOf(id));
const branches = (cwd = repo) =>
  git(cwd, ["for-each-ref", "--format=%(refname:lstrip=4)", `refs/heads/kantoku/${runId}/`]);
const registered = (cwd = repo) => git(cwd, ["worktree", "list", "--porcelain"]);
/** 使っているプロセスの答えを決める。undefined なら確かめられない環境 (/proc がない) */
const scan = (pids: number[] | undefined) => ({
  processesUsingDirs: (dirs: string[]) => pids && new Map(dirs.map((d) => [d, pids])),
});
const quiet = scan([]);
const clean = (...args: string[]) => cliWith(quiet, repo, "clean", runId, ...args);
/** beta は、alpha を残しても片付いている */
const expectBetaCleaned = (stdout: string) => {
  expect(stdout).toContain(`worktree を削除: ${relOf("beta")}`);
  expect(existsSync(wt("beta"))).toBe(false);
};
function editStore(sql: string, ...params: (string | number)[]): void {
  const store = Store.forRepo(repo);
  store.db.prepare(sql).run(...params);
  store.close();
}

describe("片付けられなくなっていたもの", () => {
  test("登録のないディレクトリ (片付けの途中で失敗した残り) は、--force のときだけ中身ごと消す", async () => {
    // git worktree remove は、中身を消しきれなくても登録を消す
    await git(repo, ["worktree", "remove", "--force", wt("alpha")]);
    await mkdir(wt("alpha"));
    await writeFile(path.join(wt("alpha"), "left.txt"), "left");

    const kept = await clean("--delete-branches");
    expect(kept.code).toBe(1);
    expect(kept.stderr).toContain(`Git に登録のないディレクトリなので残します: ${relOf("alpha")}（`);
    expect(await readFile(path.join(wt("alpha"), "left.txt"), "utf8")).toBe("left");
    expect(await branches()).toBe("alpha");
    expectBetaCleaned(kept.stdout);

    const forced = await clean("--force", "--delete-branches");
    expect(forced).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(wt("alpha"))).toBe(false);
    expect(await branches()).toBe("");
  });

  test("登録のないディレクトリの変更の有無を、元の作業ツリーのもので判断しない", async () => {
    await git(repo, ["worktree", "remove", "--force", wt("alpha")]);
    await mkdir(wt("alpha"));
    await writeFile(path.join(repo, "main-only.txt"), "元の作業ツリーの変更");
    const res = await clean();
    expect(res.code).toBe(1);
    expect(res.stderr).not.toContain("コミットしていない変更がある");
  });

  test("--force で Git が登録だけを消して失敗しても、残りを消して片付け終える", async () => {
    // 使っているプロセスが書き込みを続けていて、git worktree remove が中身を消しきれなかったときと同じ様子を作る
    const bin = await tempDir("bin");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await writeFile(
      path.join(bin, "git"),
      `#!/bin/sh
"${realGit}" "$@"; code=$?
case "$*" in
  "worktree remove --force"*alpha) mkdir -p "${wt("alpha")}/sub"; echo late > "${wt("alpha")}/sub/late.txt"
    echo "error: failed to delete" >&2; exit 255;;
esac
exit $code
`,
    );
    await chmod(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const res = await clean("--force", "--delete-branches");
      expect(res).toMatchObject({ code: 0, stderr: "" });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(existsSync(wt("alpha"))).toBe(false);
    expect(await branches()).toBe("");
  });

  test("中身を消しきれなければ、原因を伝えて残りを片付け、次の --force で続きから片付ける", async () => {
    const { cleanRun } = await import("../src/clean.ts");
    await writeFile(path.join(wt("alpha"), ".git"), "");
    const store = Store.forRepo(repo);
    const record = store.getRun(runId);
    store.close();
    if (!record) throw new Error("記録がありません");
    let stderr = "";
    let stdout = "";
    const code = await cleanRun({
      repo,
      record,
      force: true,
      deleteBranches: true,
      ...scan([4242]),
      removeDir: async () => {
        throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
      },
      out: (s) => {
        stdout += s;
      },
      err: (s) => {
        stderr += s;
      },
    });
    expect(code).toBe(1);
    expect(stderr).toContain(
      `途中までしか消せませんでした: ${relOf("alpha")}（使っているプロセス（pid 4242）が書き込みを続けているようです`,
    );
    expect(await branches()).toBe("alpha");
    expectBetaCleaned(stdout);
    expect((await clean("--force", "--delete-branches")).code).toBe(0);
    expect(await branches()).toBe("");
  });

  test.each([
    ["空", async () => writeFile(path.join(wt("alpha"), ".git"), "")],
    ["壊れている", async () => writeFile(path.join(wt("alpha"), ".git"), "broken")],
    ["指す先がない", async () => writeFile(path.join(wt("alpha"), ".git"), "gitdir: /nonexistent/x\n")],
    ["ない", async () => rm(path.join(wt("alpha"), ".git"))],
  ])(".git が%sとき、--force なしでは登録も残し、--force なら消す", async (_name, breakGit) => {
    // コミット前にステージした内容は、登録の側の索引からたどれる
    await writeFile(path.join(wt("alpha"), "staged.txt"), "staged");
    await git(wt("alpha"), ["add", "staged.txt"]);
    await breakGit();
    const kept = await clean("--delete-branches");
    expect(kept.code).toBe(1);
    expect(kept.stderr).toContain(`変更の有無を確かめられないので残します: ${relOf("alpha")}（`);
    expect(existsSync(wt("alpha"))).toBe(true);
    expect(await registered()).toContain(wt("alpha"));
    expectBetaCleaned(kept.stdout);

    const forced = await clean("--force", "--delete-branches");
    expect(forced).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(wt("alpha"))).toBe(false);
    expect(await registered()).not.toContain(wt("alpha"));
    expect(await branches()).toBe("");
  });

  test("手で消した worktree の登録とブランチを片付け、残りのタスクも処理する", async () => {
    await rm(wt("alpha"), { recursive: true });
    const res = await clean("--delete-branches");
    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(res.stdout).toContain(`worktree の登録を削除: ${relOf("alpha")}`);
    expectBetaCleaned(res.stdout);
    expect(await branches()).toBe("");
    expect(await registered()).not.toContain(".kantoku");
  });

  test("ブランチをほかの worktree が使っていても、残りのタスクを片付ける", async () => {
    const mine = path.join(await tempDir("mine"), "wt");
    await git(repo, ["worktree", "move", wt("alpha"), mine]);
    const res = await clean("--force", "--delete-branches");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `ほかの worktree が使っているので、ブランチを残します: kantoku/${runId}/alpha（${mine}）`,
    );
    expect(existsSync(path.join(mine, "alpha.txt"))).toBe(true);
    expect(await branches()).toBe("alpha");
    expectBetaCleaned(res.stdout);
  });
});

describe("消してはいけないもの", () => {
  test("いまは見えない場所にある、利用者の worktree の登録を消さない", async () => {
    const away = path.join(await tempDir("away"), "wt");
    await git(repo, ["worktree", "add", "-q", "--detach", away]);
    await rename(away, `${away}.moved`);
    expect((await clean("--force", "--delete-branches")).code).toBe(0);
    expect(await registered()).toContain(away);
  });

  test("手で消した worktree でも、ステージした変更か、ブランチのないコミットが登録に残っていれば残す", async () => {
    await writeFile(path.join(wt("alpha"), "staged.txt"), "staged");
    await git(wt("alpha"), ["add", "staged.txt"]);
    await git(wt("beta"), ["checkout", "-q", "--detach"]);
    await git(wt("beta"), ["commit", "-q", "--allow-empty", "-m", "branchless"]);
    const commit = await git(wt("beta"), ["rev-parse", "HEAD"]);
    await rm(wt("alpha"), { recursive: true });
    await rm(wt("beta"), { recursive: true });

    const kept = await clean("--delete-branches");
    expect(kept.code).toBe(1);
    expect(kept.stderr).toContain(
      `ステージしたままの変更が登録に残っているので、登録を残します: ${relOf("alpha")}`,
    );
    expect(kept.stderr).toContain(
      `どのブランチにもないコミットがあるので残します: ${relOf("beta")}（${commit.slice(0, 12)}`,
    );
    expect(await registered()).toContain(wt("alpha"));
    expect(await registered()).toContain(wt("beta"));
    expect(await branches()).toBe("alpha\nbeta");

    expect((await clean("--force", "--delete-branches")).code).toBe(0);
    expect(await registered()).not.toContain(".kantoku");
  });

  test("どのブランチにもないコミットがある worktree を、--force なしでは消さない", async () => {
    await git(wt("alpha"), ["checkout", "-q", "--detach"]);
    await git(wt("alpha"), ["commit", "-q", "--allow-empty", "-m", "branchless"]);
    const commit = (await git(wt("alpha"), ["rev-parse", "HEAD"])).slice(0, 12);
    const kept = await clean();
    expect(kept.code).toBe(1);
    expect(kept.stderr).toContain(
      `どのブランチにもないコミットがあるので残します: ${relOf("alpha")}（${commit}。`,
    );
    expect(existsSync(wt("alpha"))).toBe(true);
    // 案内のとおりにブランチを付ければ、片付けられる
    await git(repo, ["branch", "keep", commit]);
    expect((await clean()).code).toBe(0);
  });

  test.each([
    ["ふつうの worktree", async () => {}],
    ["ディレクトリがない worktree", async () => rm(wt("alpha"), { recursive: true })],
    [".git がない worktree", async () => rm(path.join(wt("alpha"), ".git"))],
  ])("ロックされていれば、--force でも消さない: %s", async (_name, change) => {
    await git(repo, ["worktree", "lock", "--reason", "作業中", wt("alpha")]);
    await change();
    const res = await clean("--force", "--delete-branches");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(
      `ロックされているので残します: ${relOf("alpha")}（理由: 作業中。--force でも消しません`,
    );
    // --force を付けて失敗したのに、--force を勧めない
    expect(res.stderr).not.toContain("--force を付けて");
    expect(await registered()).toContain(wt("alpha"));
    expect(await branches()).toBe("alpha");
    expectBetaCleaned(res.stdout);
  });

  test("シンボリックリンクに置き換わっていれば、指す先を消さない", async () => {
    const mine = path.join(await tempDir("mine"), "wt");
    await rename(wt("alpha"), mine);
    await symlink(mine, wt("alpha"));
    const res = await clean("--force", "--delete-branches");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("シンボリックリンクです");
    expect((await lstat(wt("alpha"))).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(mine, "alpha.txt"), "utf8")).toBe("alpha\n");
    expect(await branches()).toBe("alpha");
  });

  test("worktree の置き場をリンクの先に移していても、片付けられる。指す先がなければ何も消さない", async () => {
    const disk = path.join(await tempDir("disk"), "worktrees");
    const place = path.join(repo, ".kantoku", "worktrees");
    await rename(place, disk);
    await symlink(disk, place);
    await rename(disk, `${disk}.away`);
    const away = await clean("--force", "--delete-branches");
    expect(away.code).toBe(1);
    expect(away.stderr).toContain("置き場所を確かめられません");
    expect(await registered()).toContain(wt("alpha"));
    expect(await branches()).toBe("alpha\nbeta");
    await rename(`${disk}.away`, disk);
    expect((await clean("--delete-branches")).code).toBe(0);
    expect(existsSync(path.join(disk, runId, "alpha"))).toBe(false);
  });

  test("同じ場所にある別のリポジトリを、--force でも消さない", async () => {
    await git(repo, ["worktree", "remove", "--force", wt("alpha")]);
    await git(repo, ["clone", "-q", repo, wt("alpha")]);
    const res = await clean("--force");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("別のリポジトリかもしれません");
    expect((await stat(path.join(wt("alpha"), ".git"))).isDirectory()).toBe(true);
  });

  test("無視されるファイルの置き場に別の worktree があれば、--force でも消さない", async () => {
    await appendFile(path.join(repo, ".git", "info", "exclude"), "nested/\n");
    const nested = path.join(wt("alpha"), "nested", "mine");
    await git(repo, ["worktree", "add", "-q", "-b", "mine", nested]);
    await writeFile(path.join(nested, "work.txt"), "work");
    for (const args of [[], ["--force"]]) {
      const res = await clean(...args);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`中に、ほかの worktree があります: ${nested}`);
      expect(await readFile(path.join(nested, "work.txt"), "utf8")).toBe("work");
    }
    await git(repo, ["worktree", "remove", "--force", nested]);
    expect((await clean()).code).toBe(0);
  });

  test.each([false, true])(
    "写したリポジトリからは、元のリポジトリの worktree を消さない (git worktree repair: %s)",
    async (repair) => {
      const copy = path.join(await tempDir("copy"), "repo");
      cpSync(repo, copy, { recursive: true, verbatimSymlinks: true });
      if (repair) await git(copy, ["worktree", "repair"]);
      const res = await cliWith(quiet, copy, "clean", runId, "--force", "--delete-branches");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("リポジトリを移したか、写したようです");
      for (const id of ["alpha", "beta"]) {
        expect(await readFile(path.join(wt(id), `${id}.txt`), "utf8")).toBe(`${id}\n`);
        expect(existsSync(wt(id, copy))).toBe(true);
      }
      expect(await branches()).toBe("alpha\nbeta");
      expect(await branches(copy)).toBe("alpha\nbeta");
      expect(await registered()).toContain(wt("alpha"));

      // repair は、元の worktree の .git を写しの側へ付け替えてしまう。元のリポジトリからも、それは消さない
      const original = await clean("--force", "--delete-branches");
      expect(original.code).toBe(repair ? 1 : 0);
      expect(existsSync(wt("alpha"))).toBe(repair);
    },
  );

  test("移したリポジトリでは、worktree が残っていることを伝え、登録もブランチも消さない", async () => {
    const moved = path.join(await tempDir("moved"), "repo");
    const old = repo;
    await rename(old, moved);
    const res = await cliWith(quiet, moved, "clean", runId, "--force", "--delete-branches");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("リポジトリを移したか、写したようです");
    expect(res.stderr).toContain(wt("alpha", moved));
    expect(existsSync(wt("alpha", moved))).toBe(true);
    expect(await registered(moved)).toContain(wt("alpha", old));
    expect(await branches(moved)).toBe("alpha\nbeta");

    // 片付け終えていれば、移したあとでも失敗にしない
    await rename(moved, old);
    expect((await clean()).code).toBe(0);
    await rename(old, moved);
    const done = await cliWith(quiet, moved, "clean", runId, "--delete-branches");
    expect(done).toMatchObject({ code: 0, stderr: "" });
    expect(await branches(moved)).toBe("");
  });
});

describe("プロセスが残っているかもしれない実行", () => {
  test("止められないプロセスが残った試行の worktree は、そのグループに誰もいなくなるまで残す", async () => {
    // 別の利用者のプロセスは cwd を読めないので、使っているプロセスとしては見つからない
    const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    try {
      await once(child, "spawn");
      editStore(
        "UPDATE attempts SET unstopped = 'SIGKILL を送れません', pid = ? WHERE run_id = ? AND task_id = 'alpha'",
        child.pid as number,
        runId,
      );
      const kept = await clean("--delete-branches");
      expect(kept.code).toBe(1);
      expect(kept.stderr).toContain(
        `止められなかったプロセスが残っているかもしれないので残します: ${relOf("alpha")}（SIGKILL を送れません。`,
      );
      expect(existsSync(wt("alpha"))).toBe(true);
      expect(await branches()).toBe("alpha");
      expectBetaCleaned(kept.stdout);
    } finally {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    expect(await clean()).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(wt("alpha"))).toBe(false);
  });

  test.skipIf(!existsSync("/proc/self/stat"))(
    "止められないプロセスのグループが、回収を待つゾンビだけになっていれば片付ける",
    async () => {
      // 別のグループの先頭にした子を、回収しない親 (sleep) に残す
      const file = path.join(await tempDir("zombie"), "pid");
      const parent = spawn("sh", ["-c", `setsid true & echo $! > '${file}'; exec sleep 60`], {
        stdio: "ignore",
      });
      try {
        const pid = await vi.waitFor(
          async () => {
            const n = Number(await readFile(file, "utf8"));
            const stat = await readFile(`/proc/${n}/stat`, "utf8");
            expect(stat).toMatch(new RegExp(`\\) Z ${parent.pid} ${n} `));
            return n;
          },
          { timeout: 20_000 },
        );
        editStore(
          "UPDATE attempts SET unstopped = 'SIGKILL を送れません', pid = ? WHERE run_id = ?",
          pid,
          runId,
        );
        expect(await clean()).toMatchObject({ code: 0, stderr: "" });
      } finally {
        parent.kill("SIGKILL");
        await once(parent, "exit");
      }
    },
  );

  test("止められないプロセスの pid が分からなければ --force なしでは残し、--force では警告して消す", async () => {
    editStore(
      "UPDATE attempts SET unstopped = 'SIGKILL を送れません', pid = NULL WHERE run_id = ? AND task_id = 'alpha'",
      runId,
    );
    expect((await clean()).code).toBe(1);
    const forced = await clean("--force");
    expect(forced.code).toBe(0);
    expect(forced.stderr).toBe(
      `警告: 止められなかったプロセスが残っているかもしれないまま消します: ${relOf("alpha")}（SIGKILL を送れません。確かめて止めてください）\n`,
    );
    expect(existsSync(wt("alpha"))).toBe(false);
  });

  test("running の実行を断るときは、使っているプロセスの pid と、--force の注意を伝える", async () => {
    editStore("UPDATE runs SET status = 'running', pid = ? WHERE id = ?", process.pid, runId);
    const res = await cliWith(scan([4242]), repo, "clean", runId);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`実行を動かしているプロセス: pid ${process.pid}\n`);
    expect(res.stderr).toContain(`worktree を使っているプロセス: ${relOf("alpha")}（pid 4242）`);
    expect(res.stderr).toContain("--force はプロセスを止めずに worktree を消します");
    expect(res.stderr).toContain("コミットしていない変更も確かめずに消します");
    expect(existsSync(wt("alpha"))).toBe(true);

    editStore("UPDATE runs SET pid = ? WHERE id = ?", deadPid(), runId);
    const unknown = await cliWith(scan(undefined), repo, "clean", runId);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).not.toContain("実行を動かしているプロセス");
    expect(unknown.stderr).toContain("worktree を使っているプロセスを確かめられません");
  });

  test("プロセスを確かめられない環境で、running のままの実行を --force で消すときは警告する", async () => {
    editStore("UPDATE runs SET status = 'running', pid = ? WHERE id = ?", deadPid(), runId);
    const res = await cliWith(scan(undefined), repo, "clean", runId, "--force");
    expect(res.code).toBe(0);
    expect(res.stderr).toContain(
      `警告: プロセスが残っていないことを確かめられないまま消します: ${relOf("alpha")}（実行中として記録されたままの実行です。`,
    );
    expect(existsSync(wt("alpha"))).toBe(false);
  });
});
