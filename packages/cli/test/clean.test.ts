import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, readlinkSync } from "node:fs";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readdir,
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

const ownPidNs = () => readlinkSync("/proc/self/ns/pid");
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

const admin = (id: string) => git(wt(id), ["rev-parse", "--absolute-git-dir"]);
/** body の sh を挟んだ git で run を動かす。body では "$git" が本物の git で、"$dir" は試験ごとの置き場 */
async function withGit<T>(body: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await tempDir("bin");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await writeFile(
    path.join(dir, "git"),
    `#!/bin/sh\ngit="${real}"; dir="${dir}"\n${body}\nexec "$git" "$@"\n`,
  );
  await chmod(path.join(dir, "git"), 0o755);
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  try {
    return await run(dir);
  } finally {
    vi.unstubAllEnvs();
  }
}
/** alpha を残し、beta は片付ける */
async function expectAlphaKept(reason: string, ...args: string[]) {
  const res = await clean(...args);
  expect(res.stderr).toContain(reason);
  expect(res.stderr).toContain(relOf("alpha"));
  expect(res.code).toBe(1);
  expectBetaCleaned(res.stdout);
  return res;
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
      // 別のグループの先頭にした子を、回収しない親 (sleep) に残す。親がまだシェルのうちに子が終わると、
      // シェルが回収してゾンビが残らないことがあるので、子は、親が sleep に替わるのを見てから終わる (親がいなくなっても終わる)
      const file = path.join(await tempDir("zombie"), "pid");
      const child = 'while read -r c < "/proc/$PPID/comm" && [ "$c" != sleep ]; do :; done';
      const parent = spawn("sh", ["-c", `setsid sh -c "$0" & echo $! > '${file}'; exec sleep 60`, child], {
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
        // 本物の /proc を読むので、プロセスの出入りが激しい間は、確かめられずに残すことがある (安全側。groupState)。
        // 残したものは、やり直せば片付く。決め方そのものは、core のテストで /proc を差し替えて確かめる
        await vi.waitFor(async () => expect(await clean()).toMatchObject({ code: 0, stderr: "" }), {
          timeout: 20_000,
        });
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

  test.skipIf(process.platform !== "linux")(
    "別のコンテナが動かしていた実行は、同じ番号のグループがここになくても、止まったとはみなさない",
    async () => {
      editStore(
        "UPDATE attempts SET unstopped = 'SIGKILL を送れません', pid = ? WHERE run_id = ? AND task_id = 'alpha'",
        deadPid(),
        runId,
      );
      editStore("UPDATE runs SET pid_ns = 'pid:[2]' WHERE id = ?", runId);
      await expectAlphaKept("止められなかったプロセスが残っているかもしれないので残します");
      // マシンが再起動していれば、残っていない
      editStore("UPDATE runs SET pid_ns = ?, boot_id = 'before' WHERE id = ?", ownPidNs(), runId);
      expect(await clean()).toMatchObject({ code: 0, stderr: "" });
    },
  );

  test("別のコンテナが動かしていた実行を手で閉じたあとは、/proc を読めても、--force なしでは残す", async () => {
    editStore(
      "UPDATE runs SET status = 'running', pid = 1, pid_ns = 'pid:[2]', pid_start_time = '1' WHERE id = ?",
      runId,
    );
    const running = await clean();
    expect(running.stderr).toContain("ここからは見えない場所");
    expect((await cli(repo, "close", runId, "--force")).code).toBe(0);
    const kept = await clean();
    expect(kept.code).toBe(1);
    expect(kept.stderr).toContain("プロセスが残っていないことを確かめられないので残します");
    expect(existsSync(wt("alpha"))).toBe(true);
    expect((await clean("--force")).code).toBe(0);
  });
});

describe("Git の登録の中にだけある作業", () => {
  test.each(["ある", "手で消した"])(
    "ディレクトリが%sとき、autostash 付きの rebase の途中なら残す",
    async (how) => {
      const dir = wt("alpha");
      await git(dir, ["commit", "-q", "--allow-empty", "-m", "second"]);
      await writeFile(path.join(dir, "alpha.txt"), "退避される変更");
      vi.stubEnv("GIT_SEQUENCE_EDITOR", "sed -i.bak 1s/pick/edit/");
      try {
        await git(dir, ["rebase", "-q", "-i", "--keep-empty", "--autostash", "HEAD~2"]);
      } finally {
        vi.unstubAllEnvs();
      }
      const stash = await readFile(path.join(await admin("alpha"), "rebase-merge", "autostash"), "utf8");
      expect(await git(dir, ["status", "--porcelain"])).toBe("");
      if (how === "手で消した") await rm(dir, { recursive: true });

      await expectAlphaKept("rebase の途中なので残します");
      expect(await registered()).toContain(dir);
      expect(await git(repo, ["cat-file", "-t", stash.trim()])).toBe("commit");

      expect((await clean("--force")).code).toBe(0);
      expect(await registered()).not.toContain(dir);
    },
  );

  test.each([
    ["rebase-apply", "rebase か am"],
    ["MERGE_AUTOSTASH", "merge"],
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["sequencer", "cherry-pick か revert"],
    ["BISECT_LOG", "bisect"],
  ])("%s があれば、途中の操作があるものとして残す", async (name, what) => {
    await writeFile(path.join(await admin("alpha"), name), "");
    await rm(wt("alpha"), { recursive: true });
    await expectAlphaKept(`${what} の途中なので残します`);
    expect(await registered()).toContain(wt("alpha"));
  });

  test("submodule を使っていれば、ディレクトリを手で消したあとも、中のコミットごと残す", async () => {
    const sub = await initRepo();
    const dir = wt("alpha");
    await git(dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    await git(path.join(dir, "sub"), [...who, "commit", "-q", "--allow-empty", "-m", "only here"]);
    const commit = await git(path.join(dir, "sub"), ["rev-parse", "HEAD"]);
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-q", "-m", "sub"]);
    const modules = path.join(await admin("alpha"), "modules", "sub");

    const present = await expectAlphaKept("submodule を使っているので残します");
    expect(present.stderr).toContain("--force は、submodule の中にしかないコミットも");
    await rm(dir, { recursive: true });
    const missing = await clean();
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("submodule を使っているので残します");
    expect(existsSync(path.join(modules, "objects", commit.slice(0, 2), commit.slice(2)))).toBe(true);
    expect((await clean("--force")).code).toBe(0);
  });

  test.each([
    [
      "ブランチのないコミット",
      "どのブランチにもないコミットがあるので残します",
      (dir: string) => {
        execFileSync("git", ["checkout", "-q", "--detach"], { cwd: dir });
        execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "late"], { cwd: dir });
      },
    ],
    [
      "途中の操作",
      "bisect の途中なので残します",
      (dir: string) => execFileSync("git", ["bisect", "start"], { cwd: dir }),
    ],
  ])("変更を確かめたあとにできた%sも、消す直前に見つける", async (_name, reason, act) => {
    // プロセスを調べるのは、変更を確かめたあと、消し始める前
    const late = {
      processesUsingDirs: () => {
        act(wt("alpha"));
        return new Map<string, number[]>();
      },
    };
    const res = await cliWith(late, repo, "clean", runId);
    expect(res.stderr).toContain(reason);
    expect(res.code).toBe(1);
    expect(existsSync(wt("alpha"))).toBe(true);
    expectBetaCleaned(res.stdout);
  });
});

describe("記録と置き場所を、そのまま信じない", () => {
  /** alpha の記録を書き換える */
  const rewrite = (id: string, worktree: string) => {
    const store = Store.forRepo(repo);
    store.db.exec("PRAGMA foreign_keys = OFF");
    store.db.prepare("UPDATE tasks SET id = ?, worktree = ? WHERE id = 'alpha'").run(id, worktree);
    store.close();
  };

  test.each([
    ["../../../src", "src"],
    ["../other/x", ".kantoku/worktrees/other/x"],
  ])("タスクの ID が %s なら、--force でも消さない", async (id, place) => {
    const dir = path.join(repo, place);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "mine.txt"), "mine");
    rewrite(id, dir);
    const res = await clean("--force", "--delete-branches");
    expect(await readFile(path.join(dir, "mine.txt"), "utf8")).toBe("mine");
    expect(res.stderr).toContain("ID が、kantoku の付ける形ではありません");
    expect(res.code).toBe(1);
    expect(await branches()).toBe("alpha");
    expectBetaCleaned(res.stdout);
  });

  test("kantoku が付けた名前でないブランチは消さない", async () => {
    await git(repo, ["branch", "precious"]);
    editStore("UPDATE tasks SET branch = 'precious' WHERE id = 'alpha'");
    const res = await clean("--force", "--delete-branches");
    expect(await git(repo, ["branch", "--list", "precious"])).toContain("precious");
    expect(res.stderr).toContain("kantoku が付ける名前ではないので、ブランチを残します: precious");
    expect(res.code).toBe(1);
    expect(await branches()).toBe("alpha");
  });

  test("実行のディレクトリがシンボリックリンクなら、指す先の worktree を --force でも消さない", async () => {
    const mine = await tempDir("mine");
    const runDir = path.dirname(wt("alpha"));
    await git(repo, ["worktree", "remove", wt("alpha")]);
    await git(repo, ["worktree", "remove", wt("beta")]);
    await rm(runDir, { recursive: true, force: true });
    await git(repo, ["worktree", "add", "-q", "-b", "mine", path.join(mine, "alpha")]);
    await symlink(mine, runDir);
    for (const args of [[], ["--force"]]) {
      const res = await clean(...args);
      expect(existsSync(path.join(mine, "alpha", "README.md"))).toBe(true);
      expect(res.stderr).toContain("実行のディレクトリがシンボリックリンクです");
      expect(res.code).toBe(1);
    }
  });

  // macOS のファイルシステムは、UTF-8 でない名前を作れない
  test.skipIf(process.platform === "darwin")(
    "中にある worktree の名前が UTF-8 でなくても見落とさない",
    async () => {
      await writeFile(path.join(repo, ".git", "info", "exclude"), ".kantoku/\nign/\n");
      execFileSync(
        "sh",
        ["-c", `git worktree add -q -b mine "$1/ign/$(printf 'x\\377')"`, "sh", wt("alpha")],
        {
          cwd: repo,
        },
      );
      await expectAlphaKept("中に、ほかの worktree があります", "--force");
      expect(existsSync(path.join(wt("alpha"), "ign"))).toBe(true);
    },
  );

  test("同じ場所の登録が 2 つあれば、--force でも消さない", async () => {
    const own = await admin("alpha");
    cpSync(own, `${own}-copy`, { recursive: true });
    await expectAlphaKept("同じ場所の登録が、2 つ以上あります", "--force");
    expect(existsSync(wt("alpha"))).toBe(true);
  });

  test("確かめたあとにロックされた worktree は、ロックを理由に残す", async () => {
    const res = await withGit(
      `case "$*" in *"worktree remove"*alpha) "$git" worktree lock --reason busy "${wt("alpha")}";; esac`,
      () => clean(),
    );
    expect(res.stderr).toContain(`ロックされているので残します: ${relOf("alpha")}（理由: busy。`);
    expect(res.code).toBe(1);
    expect(existsSync(wt("alpha"))).toBe(true);
    expectBetaCleaned(res.stdout);
  });
});

describe("リポジトリのない submodule の場所", () => {
  const KEPT = "リポジトリのない submodule の場所にファイルがあるので残します";
  /** alpha のコミットに、初期化していない submodule を持たせる。name は、シェルの printf に渡す形 */
  const addLink = async (name = "sub") => {
    const dir = wt("alpha");
    const sub = `"$(printf '${name}')"`;
    const script = `mkdir ${sub}; printf '160000 %s\\t%s\\0' "$(git rev-parse HEAD)" ${sub} | git update-index -z --index-info`;
    execFileSync("sh", ["-c", script], { cwd: dir });
    await git(dir, ["commit", "-q", "-m", "link"]);
    return dir;
  };

  test.each([
    ["ファイルがある", "echo work > sub/work"],
    ["奥にファイルがある", "mkdir -p sub/a/b; echo work > sub/a/b/work"],
    ["中に別のリポジトリがある", "git init -q sub/inner"],
  ])("%sなら、理由と場所を伝えて残す。--force なら消す", async (_, script) => {
    const dir = await addLink();
    execFileSync("sh", ["-c", script], { cwd: dir });
    const left = async () => (await readdir(path.join(dir, "sub"), { recursive: true })).length;
    const before = await left();
    const res = await expectAlphaKept(`${KEPT}: ${relOf("alpha")}（sub。`, "--delete-branches");
    expect(res.stderr).toContain("--force は、確かめずに消します");
    expect(await left()).toBe(before);
    expect(await branches()).toBe("alpha");
    expect((await clean("--force")).code).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });

  test("中の .git を消した submodule に残ったファイルも残す", async () => {
    const dir = wt("alpha");
    await git(dir, ["clone", "-q", repo, "sub"]);
    await git(dir, ["add", "sub"]);
    await git(dir, ["commit", "-q", "-m", "sub"]);
    await rm(path.join(dir, "sub", ".git"), { recursive: true });
    await expectAlphaKept(KEPT);
    expect(existsSync(path.join(dir, "sub", "README.md"))).toBe(true);
  });

  test.skipIf(process.platform !== "linux")("場所の名前が UTF-8 でなくても見落とさない", async () => {
    const dir = await addLink("s\\377[b");
    execFileSync("sh", ["-c", "cd s*; echo work > work"], { cwd: dir });
    await expectAlphaKept(KEPT);
    expect(existsSync(dir)).toBe(true);
  });

  test("場所の名前に改行があっても、1 行で伝える", async () => {
    const dir = await addLink("a\\nb");
    await writeFile(path.join(dir, "a\nb", "work"), "work");
    await expectAlphaKept(`${KEPT}: ${relOf("alpha")}（a\\nb。`);
  });

  test("開けないディレクトリがあっても、ファイルの見つかった場所を伝える", async () => {
    const dir = await addLink();
    await writeFile(path.join(dir, "sub", "work"), "work");
    const res = await withGit(
      `case "$*" in *"--others"*) echo "warning: could not open directory 'sub/x/': Permission denied" >&2;; esac`,
      () => clean(),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`${KEPT}: ${relOf("alpha")}（sub。`);
  });

  test("GIT_LITERAL_PATHSPECS があっても見落とさない", async () => {
    const dir = await addLink();
    await writeFile(path.join(dir, "sub", "work"), "work");
    vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
    try {
      await expectAlphaKept(KEPT);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("最初に確かめたあとで書かれたファイルも、消す直前に気づいて残す", async () => {
    const dir = await addLink();
    const res = await withGit(
      // 場所の中を確かめたあとに動く Git (ブランチにないコミットの確認) のところで書く
      `case "$*" in *"worktrees/alpha rev-list"*) test -e "$dir/w" || { : > "$dir/w"; echo work > "${dir}/sub/work"; };; esac`,
      () => clean(),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(KEPT);
    expect(existsSync(path.join(dir, "sub", "work"))).toBe(true);
    expectBetaCleaned(res.stdout);
  });

  test.each([
    ["Git が失敗した", "echo fatal: だめ >&2; exit 128"],
    [
      "開けないディレクトリがあった",
      "echo \"warning: could not open directory 'sub/x/': Permission denied\" >&2",
    ],
  ])("場所の中を確かめられなければ残す (%s)", async (_, body) => {
    const dir = await addLink();
    await withGit(`case "$*" in *"ls-files --others"*) ${body};; esac`, () =>
      expectAlphaKept("変更の有無を確かめられないので残します"),
    );
    expect(existsSync(dir)).toBe(true);
  });

  test.each([
    ["空", "true"],
    ["空のディレクトリと無視するファイルだけがある", "mkdir -p sub/d; echo x > sub/x.o"],
    ["場所のディレクトリがない", "rmdir sub"],
    ["sparse checkout で外した", "git sparse-checkout set --cone other"],
    ["sparse checkout で外し、索引も sparse", "git sparse-checkout set --cone --sparse-index other"],
  ])("失うものがなければ、これまでどおり消す (%s)", async (_, script) => {
    await writeFile(path.join(repo, ".git", "info", "exclude"), ".kantoku/\n*.o\n");
    const dir = await addLink();
    execFileSync("sh", ["-c", script], { cwd: dir });
    // sub を消したこと自体は、変更とみなされる
    if (script === "rmdir sub") await git(dir, ["update-index", "--skip-worktree", "sub"]);
    expect(await clean()).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(dir)).toBe(false);
  });
});

describe("変更を確かめきれないもの", () => {
  test("git status が開けないディレクトリを警告したら残す。ほかの警告では残さない", async () => {
    const warn = (text: string) =>
      `case "$*" in *status*) case "$PWD" in *alpha) echo "warning: ${text}" >&2;; esac;; esac`;
    // root で動かすと権限を外しても開けるので、git の警告だけをまねる
    await withGit(warn("could not open directory 'secret/': Permission denied"), () =>
      expectAlphaKept("変更の有無を確かめられないので残します"),
    );
    expect(existsSync(wt("alpha"))).toBe(true);
    const res = await withGit(warn("unable to access '/x/.config/git/ignore': Permission denied"), () =>
      clean(),
    );
    expect(res).toMatchObject({ code: 0, stderr: "" });
  });

  test("変更の確認そのものが失敗したら、--force で消せることを伝える", async () => {
    await writeFile(path.join(await admin("alpha"), "index"), "broken");
    const res = await expectAlphaKept("変更の有無を確かめられないので残します");
    expect(res.stderr).toContain("--force は、確かめずに消します");
    expect((await clean("--force")).code).toBe(0);
  });

  test("無視されるディレクトリの中に別のリポジトリがあれば残す。node_modules の中は見ない", async () => {
    await writeFile(path.join(repo, ".git", "info", "exclude"), ".kantoku/\nign/\nnode_modules/\n");
    await git(repo, ["clone", "-q", repo, path.join(wt("alpha"), "ign", "deep", "clone")]);
    await git(repo, ["clone", "-q", repo, path.join(wt("beta"), "node_modules", "dep")]);
    await writeFile(path.join(wt("alpha"), "ign", "deep", "clone", "work.txt"), "work");
    const res = await expectAlphaKept("別のリポジトリがあるので残します");
    expect(res.stderr).toContain("ign/deep/clone");
    expect(existsSync(path.join(wt("alpha"), "ign", "deep", "clone", "work.txt"))).toBe(true);
    expect((await clean("--force")).code).toBe(0);
  });
});

describe("作業をブランチに残せずに終わったタスクの、記録したコミット", () => {
  const commitOf = (id: string) => {
    const store = Store.forRepo(repo);
    const task = store.getRun(runId)?.tasks.find((t) => t.id === id);
    store.close();
    return task?.commit as string;
  };
  const branch = (id: string) => `kantoku/${runId}/${id}`;
  /** alpha の検証はコミットを作り直して、エージェントのコミットをブランチから外す。beta は成功する */
  beforeEach(async () => {
    await writeFile(
      path.join(repo, "kantoku.yaml"),
      `
agents:
  command:
    # 外の beforeEach の実行と同じ内容だと、同じ秒のコミットが同じものになり、そのブランチに残る
    run: echo "lost $KANTOKU_TASK_ID" > "$KANTOKU_TASK_ID.txt"
defaults:
  agent: command
tasks:
  - id: alpha
    prompt: a
    verify: echo more >> alpha.txt; git add -A; git commit -q --amend -m amended
  - id: beta
    prompt: b
`,
    );
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.stdout).toContain("ブランチから外れました");
    runId = /実行 (\S+)（/.exec(res.stdout)?.[1] as string;
  });

  test("どのブランチにもなければ残す。squash マージしてブランチを消した、成功したタスクは片付ける", async () => {
    const lost = commitOf("alpha");
    await git(repo, ["checkout", "-q", "--", "."]);
    await git(repo, ["merge", "-q", "--squash", branch("beta")]);
    await git(repo, ["commit", "-q", "-m", "squash beta"]);
    await git(wt("beta"), ["checkout", "-q", "--detach", "main~1"]);
    await git(repo, ["branch", "-q", "-D", branch("beta")]);

    const res = await expectAlphaKept(
      "作業のあるコミットが、どのブランチにもないので残します",
      "--delete-branches",
    );
    expect(res.stderr).toContain(`git branch <名前> ${lost.slice(0, 12)}`);
    expect(await branches()).toBe("alpha");

    await git(repo, ["branch", "rescued", lost]);
    expect(await clean("--delete-branches")).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(wt("alpha"))).toBe(false);
    expect(await branches()).toBe("");
  });

  test("最初に確かめたあとでブランチが消されても、消す直前に気づいて残す", async () => {
    await git(repo, ["branch", "rescued", commitOf("alpha")]);
    // 最初の rev-list --not が答えたあとで、ブランチを消す
    const body = `case "$*" in "rev-list "*--not*) "$git" "$@"; code=$?; "$git" branch -q -D rescued 2>/dev/null; exit $code;; esac`;
    const res = await withGit(body, () => clean());
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("作業のあるコミットが、どのブランチにもないので残します");
    expect(existsSync(wt("alpha"))).toBe(true);
  });

  test("一緒に消すほかのタスクのブランチにだけあれば、--delete-branches では残す", async () => {
    const lost = commitOf("alpha");
    await git(wt("beta"), ["reset", "-q", "--hard", lost]);
    await expectAlphaKept(
      "作業のあるコミットが、一緒に消すブランチにしかないので残します",
      "--delete-branches",
    );
    expect(await git(repo, ["cat-file", "-t", lost])).toBe("commit");
  });

  test("消さないブランチにあれば、--delete-branches でも片付ける", async () => {
    // 名前は kantoku/<runId>/ で始まるが、どのタスクのブランチでもない
    await git(repo, ["branch", `${branch("alpha")}-kept/part`, commitOf("alpha")]);
    expect(await clean("--delete-branches")).toMatchObject({ code: 0, stderr: "" });
    expect(existsSync(wt("alpha"))).toBe(false);
    expect(await branches()).toBe("alpha-kept/part");
  });

  test("ほかのタスクの worktree を残すなら、そのブランチにあるコミットは失わない", async () => {
    await git(wt("beta"), ["reset", "-q", "--hard", commitOf("alpha")]);
    await writeFile(path.join(wt("beta"), "wip"), "wip");
    const res = await clean("--delete-branches");
    expect(res.stderr).not.toContain("作業のあるコミット");
    expect(existsSync(wt("alpha"))).toBe(false);
    expect(await branches()).toBe("beta");
  });
});

test.each([
  ["不合格", "verify: 'false'"],
  ["検証が HEAD を移したエラー", "verify: git checkout -q --detach HEAD~1"],
])("%sで終わっても、作業がブランチにあったのなら、利用者が使い終えた実行を片付ける", async (_, extra) => {
  await writeFile(
    path.join(repo, "kantoku.yaml"),
    `
agents:
  command:
    run: echo "own $KANTOKU_TASK_ID" > "$KANTOKU_TASK_ID.txt"
defaults:
  agent: command
  ${extra}
tasks:
  - id: alpha
    prompt: a
  - id: beta
    prompt: b
`,
  );
  runId = /実行 (\S+)（/.exec((await cli(repo, "run", "kantoku.yaml")).stdout)?.[1] as string;
  await git(repo, ["checkout", "-q", "--", "."]);
  await git(wt("alpha"), ["checkout", "-q", `kantoku/${runId}/alpha`]);
  // alpha は直してからマージし、beta は squash マージしてブランチを消す
  await git(wt("alpha"), ["commit", "-q", "--amend", "-m", "fixed"]);
  await git(repo, ["merge", "-q", `kantoku/${runId}/alpha`]);
  await git(repo, ["merge", "-q", "--squash", `kantoku/${runId}/beta`]);
  await git(repo, ["commit", "-q", "-m", "squash beta"]);
  await git(wt("beta"), ["checkout", "-q", "--detach", "main"]);
  await git(repo, ["branch", "-q", "-D", `kantoku/${runId}/beta`]);

  expect(await clean()).toMatchObject({ code: 0, stderr: "" });
  expect(existsSync(wt("alpha"))).toBe(false);
  expect(existsSync(wt("beta"))).toBe(false);
});

describe("Git の版や、同時に動く Git との違い", () => {
  /** worktree list の -z を知らず、ロックも表示しない Git */
  const OLD_GIT = `case "$*" in
  "worktree list"*-z*) echo "error: unknown switch z" >&2; exit 129;;
  "worktree list"*) "$git" "$@" | sed '/^locked/d'; exit;;
esac`;

  test("-z を知らない Git でも片付け、ロックは登録から読む", async () => {
    await git(repo, ["worktree", "lock", "--reason", "busy", wt("alpha")]);
    await withGit(OLD_GIT, () => expectAlphaKept("ロックされているので残します", "--force"));
    expect(existsSync(wt("alpha"))).toBe(true);
    await git(repo, ["worktree", "unlock", wt("alpha")]);
    const res = await withGit(OLD_GIT, () => clean("--delete-branches"));
    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(await branches()).toBe("");
  });

  test("-z を知らない Git で、改行のある名前を読み分けられなければ、何も消さない", async () => {
    await git(repo, ["worktree", "add", "-q", "--detach", path.join(await tempDir("nl"), "x\nother")]);
    const res = await withGit(OLD_GIT, () => clean("--force", "--delete-branches"));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("worktree の一覧を読み分けられません");
    expect(existsSync(wt("alpha"))).toBe(true);
    expect(existsSync(wt("beta"))).toBe(true);
  });

  test("作れなかったタスクは、そこに何かがあるときだけ伝える", async () => {
    editStore("UPDATE tasks SET created = 0");
    await git(repo, ["worktree", "remove", "--force", wt("beta")]);
    const res = await withGit(OLD_GIT, () => clean());
    expect(res.code).toBe(0);
    expect(res.stdout).toContain(`kantoku が作ったものではないので残します: ${relOf("alpha")}`);
    expect(res.stdout).not.toContain(relOf("beta"));
  });

  test("読めない登録が残っていれば、1 度だけ待って、その登録と直し方を伝える", async () => {
    const half = path.join(repo, ".git", "worktrees", "half");
    await mkdir(half);
    await writeFile(path.join(half, "gitdir"), "/nonexistent/half/.git\n");
    await writeFile(path.join(half, "HEAD"), `${await git(repo, ["rev-parse", "HEAD"])}\n`);
    await writeFile(path.join(half, "commondir"), "");
    const { res, lists } = await withGit(
      `case "$*" in "worktree list"*) echo >> "$dir/lists";; esac`,
      async (dir) => ({
        res: await clean("--force"),
        lists: (await readFile(path.join(dir, "lists"), "utf8")).length,
      }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr.match(/worktrees\/half/g)).toHaveLength(1);
    expect(res.stderr).toContain("git worktree prune");
    expect(lists).toBe(41);
    expect(existsSync(half)).toBe(true);
    expect(existsSync(wt("alpha"))).toBe(true);
  });

  test("ほかの clean が先に消し終えた worktree とブランチは、失敗にしない", async () => {
    const res = await withGit(
      `case "$*" in *"worktree remove"*|"branch -D"*) "$git" "$@" >/dev/null 2>&1;; esac`,
      () => clean("--delete-branches"),
    );
    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(res.stdout).toContain(`worktree は、もう片付いていました: ${relOf("alpha")}`);
    expect(await branches()).toBe("");
  });
});
