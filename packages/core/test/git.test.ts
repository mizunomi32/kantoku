import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  addWorktree,
  branchHasMark,
  commitAll,
  deleteBranch,
  diffStat,
  dirtySubmodules,
  ensureExcluded,
  GitError,
  git,
  hasUncommittedChanges,
  removeWorktree,
  repoRoot,
  resolveCommit,
} from "../src/git.ts";
import { initRepo, tempDir } from "./helpers.ts";

let repo: string;
beforeEach(async () => {
  repo = await initRepo();
});

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

describe("git", () => {
  test("索引の一覧が 64 MiB を超えるリポジトリでも、解決した競合をコミットする", async () => {
    // 長いパスを、同じ深いディレクトリに並べる。worktree には置かないので、skip-worktree にする
    const deep = Array.from({ length: 18 }, () => "d".repeat(200)).join("/");
    const names = Array.from({ length: 20_000 }, (_, i) => `${deep}/${i}`);
    const blob = async (text: string) => {
      await writeFile(path.join(repo, "tmp"), text);
      return git(repo, ["hash-object", "-w", "tmp"]);
    };
    const index = (args: string[], lines: string[]) =>
      expect(spawnSync("git", ["update-index", ...args], { cwd: repo, input: lines.join("\n") }).status).toBe(
        0,
      );
    await git(repo, ["config", "index.version", "4"]);
    const [base, ours, theirs] = [await blob("base\n"), await blob("ours\n"), await blob("theirs\n")];
    await rm(path.join(repo, "tmp"));
    index(
      ["--index-info"],
      [...names, "f"].map((name) => `100644 ${ours}\t${name}`),
    );
    index(["--skip-worktree", "--stdin"], names);
    await git(repo, ["commit", "-qm", "big"]);
    index(
      ["--index-info"],
      [
        `0 ${"0".repeat(ours.length)}\tf`,
        ...[base, ours, theirs].map((object, i) => `100644 ${object} ${i + 1}\tf`),
      ],
    );
    await writeFile(path.join(repo, "f"), "both\n");
    expect(await commitAll(repo, "resolved")).toBe(true);
    expect(await git(repo, ["show", "HEAD:f"])).toBe("both");
    expect(await git(repo, ["diff", "--name-only", "HEAD~", "HEAD"])).toBe("f");
  }, 60_000);

  test("add --sparse のない古い Git でもコミットする", async () => {
    const bin = await tempDir("bin");
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const old = `#!/bin/sh\ncase " $* " in *" --sparse "*) echo "error: unknown option" >&2; exit 129;; esac\nexec '${real}' "$@"\n`;
    await writeFile(path.join(bin, "git"), old, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      await writeFile(path.join(repo, "f"), "x\n");
      expect(await commitAll(repo, "f")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await git(repo, ["show", "HEAD:f"])).toBe("x");
  });

  test("hasUncommittedChanges は、表示を絞る設定があっても未追跡ファイルと submodule の変更を見つける", async () => {
    expect(await hasUncommittedChanges(repo)).toBe(false);
    await git(repo, ["config", "status.showUntrackedFiles", "no"]);
    await writeFile(path.join(repo, "new.txt"), "x");
    expect(await hasUncommittedChanges(repo)).toBe(true);
    await git(repo, ["clean", "-fdq"]);

    // submodule の中の変更を隠す設定
    const sub = await initRepo();
    await git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    await git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "add sub"]);
    await git(repo, ["config", "diff.ignoreSubmodules", "all"]);
    expect(await hasUncommittedChanges(repo)).toBe(false);
    await writeFile(path.join(repo, "sub", "README.md"), "changed inside the submodule");
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
    expect(await hasUncommittedChanges(repo)).toBe(true);
  });

  test("親から引き継いだ GIT_WORK_TREE などに惑わされず、cwd のリポジトリを見る", async () => {
    const clean = await initRepo();
    await writeFile(path.join(repo, "new.txt"), "x");
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = path.join(clean, ".git");
    process.env.GIT_WORK_TREE = clean;
    try {
      expect(await hasUncommittedChanges(repo)).toBe(true);
      expect(await repoRoot(repo)).toBe(repo);
    } finally {
      for (const [key, value] of [
        ["GIT_DIR", saved.dir],
        ["GIT_WORK_TREE", saved.tree],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("リポジトリの最上位とコミットを解決する", async () => {
    expect(await repoRoot(repo)).toBe(repo);
    expect(await resolveCommit(repo, "HEAD")).toMatch(/^[0-9a-f]{40}$/);
    await expect(resolveCommit(repo, "no-such-branch")).rejects.toBeInstanceOf(GitError);
    const notRepo = await tempDir("nogit");
    await expect(repoRoot(notRepo)).rejects.toBeInstanceOf(GitError);
    await expect(repoRoot(path.join(notRepo, "gone"))).rejects.toThrow("ディレクトリがありません");
  });

  test("コミットがまだないリポジトリでは、何をすればよいかを伝える", async () => {
    const empty = await tempDir("empty");
    await git(empty, ["init", "-q"]);
    const error = await resolveCommit(empty, "HEAD").catch((e) => e);
    expect(error).toBeInstanceOf(GitError);
    expect(error.message).toMatch(/コミットがまだありません.*最初のコミットを作って/);
    // ほかの失敗は、git の文のまま伝える
    await expect(resolveCommit(await tempDir("nogit"), "HEAD")).rejects.toThrow("not a git repository");
    // コミットはあるのに、オブジェクトが失われている。git は、コミットがないときと同じ文で失敗する
    const head = await git(repo, ["rev-parse", "HEAD"]);
    await rm(path.join(repo, ".git", "objects", head.slice(0, 2), head.slice(2)));
    for (const ref of ["HEAD", "main"]) {
      await expect(resolveCommit(repo, ref)).rejects.toThrow("Needed a single revision");
    }
  });

  test("コミットがまだないリポジトリでは、base に書いた名前でも、何をすればよいかを伝える", async () => {
    const empty = await tempDir("empty");
    await git(empty, ["init", "-q", "-b", "main"]);
    const messageOf = (ref: string) => resolveCommit(empty, ref).catch((e: Error) => e.message);
    for (const ref of ["@", "main", "heads/main", "refs/heads/main"]) {
      expect(await messageOf(ref)).toMatch(
        /^リポジトリにコミットがまだありません.*もう一度実行してください$/,
      );
    }
    expect(await messageOf("HEAD~1")).toMatch(/もう一度実行してください$/);
    // ほかの ref が壊れていれば、コミットがあったかもしれない
    const broken = path.join(empty, ".git", "refs", "heads", "broken");
    await writeFile(broken, "x\n");
    expect(await messageOf("main")).toContain("Needed a single revision");
    await rm(broken);
    // 最初のコミットを作っても、base の名前が違うままなら、また失敗する
    expect(await messageOf("develop")).toMatch(
      /^リポジトリにコミットがまだありません.*いまのブランチは main で、base の develop とは違います/,
    );
  });

  test("コミットのあるリポジトリの、まだコミットのないブランチでは、ブランチにないと伝える", async () => {
    await git(repo, ["switch", "-q", "--orphan", "fresh"]);
    for (const ref of ["HEAD", "fresh"]) {
      const message = await resolveCommit(repo, ref).catch((e: Error) => e.message);
      expect(message).toMatch(/^ブランチ fresh にコミットがまだありません.*base/);
    }
    // ほかの名前が見つからないのは、いまのブランチとは関係がない
    await expect(resolveCommit(repo, "nope")).rejects.toThrow("Needed a single revision");
    expect(await resolveCommit(repo, "main")).toMatch(/^[0-9a-f]{40}$/);
    // ほかのブランチのコミットが失われている
    await writeFile(path.join(repo, ".git", "refs", "heads", "main"), `${"1".repeat(40)}\n`);
    await expect(resolveCommit(repo, "main")).rejects.toThrow("Needed a single revision");
  });

  test("ブランチのファイルが壊れているのを、コミットがまだないことにしない", async () => {
    await writeFile(path.join(repo, ".git", "refs", "heads", "main"), "");
    for (const ref of ["HEAD", "main"]) {
      await expect(resolveCommit(repo, ref)).rejects.toThrow("Needed a single revision");
    }
  });

  test.each([
    ["まとめたファイルが空", "packed-refs", ""],
    ["まとめたファイルがない", "packed-refs", undefined],
    ["ブランチのファイルがない", "refs/heads/main", undefined],
  ])("ブランチが失われたリポジトリ (%s) を、コミットがまだないことにしない", async (_, file, text) => {
    // git は、これらを警告なしに、まだコミットのないブランチとして扱う。
    // ここで最初のコミットを勧めると、元のコミットを見失わせる
    if (file === "packed-refs") await git(repo, ["pack-refs", "--all"]);
    else await git(repo, ["branch", "other"]);
    const target = path.join(repo, ".git", file);
    if (text === undefined) await rm(target);
    else await writeFile(target, text);
    for (const ref of ["HEAD", "main"]) {
      await expect(resolveCommit(repo, ref)).rejects.toThrow("Needed a single revision");
    }
  });

  test("ref がオプションに見えても、オプションとして扱わない", async () => {
    await expect(resolveCommit(repo, "--output=/tmp/x")).rejects.toBeInstanceOf(GitError);
  });

  test("worktree を作り、変更をコミットして差分を数え、片付ける", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "run1", "task-a");
    await addWorktree(repo, wt, "kantoku/run1/task-a", base);
    expect(await exists(path.join(wt, "README.md"))).toBe(true);

    expect(await commitAll(wt, "nothing")).toBe(false);

    await writeFile(path.join(wt, "README.md"), "# test\nline2\n");
    await writeFile(path.join(wt, "new.txt"), "a\nb\nc\n");
    expect(await commitAll(wt, "kantoku: task-a")).toBe(true);

    expect(await diffStat(wt, base)).toEqual({ files: 2, insertions: 4, deletions: 0, commits: 1 });
    expect(await git(wt, ["log", "-1", "--format=%an <%ae>|%s"])).toBe(
      "kantoku <kantoku@users.noreply.github.com>|kantoku: task-a",
    );
    // 元のリポジトリの作業ツリーは変わらない
    expect(await readFile(path.join(repo, "README.md"), "utf8")).toBe("# test\n");

    await removeWorktree(repo, wt);
    expect(await exists(wt)).toBe(false);
    expect(await git(repo, ["branch", "--list", "kantoku/run1/task-a"])).toContain("kantoku/run1/task-a");
    await deleteBranch(repo, "kantoku/run1/task-a");
    expect(await git(repo, ["branch", "--list", "kantoku/run1/task-a"])).toBe("");
  });

  test("commit フックがあっても kantoku のコミットは止まらない", async () => {
    await writeFile(path.join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(path.join(repo, "a.txt"), "a\n");
    expect(await commitAll(repo, "with hook")).toBe(true);
  });

  describe("途中の操作を終えるコミットの作者", () => {
    /** side のコミットを message の作者で作り、main とぶつけて、operation を途中で止める */
    const stopped = async (operation: string[], author: Record<string, string>, config: string[] = []) => {
      const repo = await initRepo();
      const put = async (text: string, env: Record<string, string> = {}) => {
        await writeFile(path.join(repo, "f"), text);
        await git(repo, ["add", "f"]);
        await git(repo, [...config, "commit", "-q", "-m", "f"], env);
      };
      await put("base\n");
      await git(repo, ["checkout", "-q", "-b", "side"]);
      await put("side\n", author);
      await git(repo, ["checkout", "-q", "main"]);
      await put("main\n");
      await expect(git(repo, operation)).rejects.toThrow();
      await writeFile(path.join(repo, "f"), "resolved\n");
      return repo;
    };
    const who = async (repo: string) =>
      (await git(repo, ["log", "-1", "--encoding=UTF-8", "--date=raw", "--format=%an|%ae|%ad|%cn|%s"])).split(
        "|",
      );
    const author = {
      GIT_AUTHOR_NAME: '日本 O\'Neil "x" $(id) %an',
      GIT_AUTHOR_EMAIL: "o@example.com",
      GIT_AUTHOR_DATE: "@1600000000 +0930",
    };
    const DATE = "1600000000 +0930";

    test("cherry-pick は、元のコミットの作者と日時を引き継ぐ", async () => {
      const repo = await stopped(["cherry-pick", "side"], author);
      expect(await commitAll(repo, "m")).toBe(true);
      expect(await who(repo)).toEqual([author.GIT_AUTHOR_NAME, "o@example.com", DATE, "kantoku", "m"]);
      expect(await git(repo, ["status", "--porcelain"])).toBe("");
    });

    test("元のコミットが UTF-8 でなくても、名前を読み違えない", async () => {
      const latin = ["-c", "i18n.commitEncoding=ISO-8859-1"];
      const repo = await stopped(["cherry-pick", "side"], { ...author, GIT_AUTHOR_NAME: "x" }, latin);
      // ISO-8859-1 の é を名前に持つコミットに差し替える
      const raw = (await git(repo, ["cat-file", "commit", "CHERRY_PICK_HEAD"])).replace(
        /^author x /m,
        "author Ren\u00e9 ",
      );
      const file = path.join(repo, "raw");
      await writeFile(file, Buffer.from(`${raw}\n`, "latin1"));
      const picked = await git(repo, ["hash-object", "-t", "commit", "-w", file]);
      await rm(file);
      await writeFile(path.join(repo, ".git", "CHERRY_PICK_HEAD"), `${picked}\n`);
      await git(repo, ["config", "i18n.commitEncoding", "ISO-8859-1"]);
      await commitAll(repo, "m");
      expect((await who(repo)).slice(0, 3)).toEqual(["Ren\u00e9", "o@example.com", DATE]);
    });

    test.each([
      ["読めない", "1".repeat(40)],
      ["コミットの名前ではない", "--all"],
    ])("元のコミットが%sときは、kantoku の名前でコミットする", async (_, content) => {
      const repo = await stopped(["cherry-pick", "side"], author);
      await writeFile(path.join(repo, ".git", "CHERRY_PICK_HEAD"), `${content}\n`);
      expect(await commitAll(repo, "m")).toBe(true);
      expect((await who(repo))[0]).toBe("kantoku");
    });

    test("名前が空の作者は Git が受け付けないので、kantoku の名前でコミットする", async () => {
      const repo = await stopped(["cherry-pick", "side"], { ...author, GIT_AUTHOR_NAME: "x" });
      const raw = await git(repo, ["cat-file", "commit", "CHERRY_PICK_HEAD"]);
      const file = path.join(repo, "raw");
      await writeFile(file, `${raw.replace(/^author x /m, "author ")}\n`);
      const picked = await git(repo, ["hash-object", "--literally", "-t", "commit", "-w", file]);
      await rm(file);
      await writeFile(path.join(repo, ".git", "CHERRY_PICK_HEAD"), `${picked}\n`);
      expect(await commitAll(repo, "m")).toBe(true);
      expect((await who(repo))[0]).toBe("kantoku");
    });

    test.each([
      ["revert", ["revert", "--no-edit", "HEAD~1"]],
      ["merge", ["merge", "side"]],
    ])("%s は、kantoku の名前でコミットする", async (_, operation) => {
      const repo = await stopped(operation, author);
      expect(await commitAll(repo, "m")).toBe(true);
      expect((await who(repo)).slice(0, 2)).toEqual(["kantoku", "kantoku@users.noreply.github.com"]);
    });
  });

  test("exclude への追加は一度だけ行う", async () => {
    await ensureExcluded(repo, ".kantoku/");
    await ensureExcluded(repo, ".kantoku/");
    const exclude = await readFile(path.join(repo, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === ".kantoku/")).toHaveLength(1);

    // worktree の中から呼んでも、共通の .git に書く
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "r", "t");
    await addWorktree(repo, wt, "kantoku/r/t", base);
    await ensureExcluded(wt, ".kantoku/");
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
  });

  test("removeWorktree は force でなければ、削除する時点で変更がある worktree を消さない", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(await tempDir("wt"), "w");
    await addWorktree(repo, wt, "kantoku/r/dirty", base);
    // 事前の確認のあとに書き込まれた変更にあたる
    await writeFile(path.join(wt, "late.txt"), "late\n");
    await expect(removeWorktree(repo, wt)).rejects.toThrow();
    expect(await exists(wt)).toBe(true);
    expect(await readFile(path.join(wt, "late.txt"), "utf8")).toBe("late\n");
    await removeWorktree(repo, wt, { force: true });
    expect(await exists(wt)).toBe(false);
  });

  test("removeWorktree の確認は、追跡していないファイルを隠す設定があっても見落とさない", async () => {
    await git(repo, ["config", "status.showUntrackedFiles", "no"]);
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(await tempDir("wt"), "w");
    await addWorktree(repo, wt, "kantoku/r/hidden", base);
    await writeFile(path.join(wt, "late.txt"), "late\n");
    await expect(removeWorktree(repo, wt)).rejects.toThrow();
    expect(await readFile(path.join(wt, "late.txt"), "utf8")).toBe("late\n");
  });

  test("ほかの worktree の登録が作りかけでも、書き終わるのを待って worktree を作る", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const dir = await tempDir("wt");
    // git worktree add が、登録の commondir を開いてから中身を書くまでの間の様子
    const half = path.join(repo, ".git", "worktrees", "half");
    await mkdir(half, { recursive: true });
    await writeFile(path.join(half, "gitdir"), `${path.join(dir, "half", ".git")}\n`);
    await writeFile(path.join(half, "HEAD"), `${base}\n`);
    await writeFile(path.join(half, "commondir"), "");
    await expect(git(repo, ["worktree", "list"])).rejects.toThrow("commondir");
    const written = setTimeout(100).then(() => writeFile(path.join(half, "commondir"), "../..\n"));
    await addWorktree(repo, path.join(dir, "a"), "kantoku/r/a", base);
    await written;
    expect(await git(path.join(dir, "a"), ["branch", "--show-current"])).toBe("kantoku/r/a");
    // ほかの理由の失敗は、やり直さずに返す
    await expect(addWorktree(repo, path.join(dir, "b"), "kantoku/r/a", base)).rejects.toThrow(GitError);
  });

  /** 本物の git の前に body の sh を挟み、呼び出しを記録する。使い終わったら restore を呼ぶ */
  async function wrapGit(body: string) {
    const dir = await tempDir("bin");
    const real = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((d) => path.join(d, "git"))
      .find((p) => existsSync(p));
    const log = path.join(dir, "log");
    await writeFile(
      path.join(dir, "git"),
      `#!/bin/sh\necho "$*" >> "${log}"\n${body}\nexec "${real}" "$@"\n`,
      {
        mode: 0o755,
      },
    );
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH}`);
    return async (pattern: string) =>
      (await readFile(log, "utf8")).split("\n").filter((l) => l.includes(pattern));
  }
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each([
    ["failed to read .git/worktrees/other/commondir: Success"],
    ["Invalid path '/x/.git/worktrees/other': No such file or directory"],
  ])("ほかの登録を読めない一時的な失敗 (%s) なら、作るのも消すのもやり直す", async (message) => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(await tempDir("wt"), "w");
    const once = path.join(await tempDir("once"), "failed");
    const calls = await wrapGit(`case "$*" in *"worktree add"*|*"worktree remove"*|"branch -D"*)
  if [ ! -e "${once}-$1-$2-$3" ]; then : > "${once}-$1-$2-$3"; echo "fatal: ${message}" >&2; exit 128; fi;; esac`);
    await addWorktree(repo, wt, "kantoku/r/a", base);
    expect(await exists(wt)).toBe(true);
    await removeWorktree(repo, wt);
    expect(await exists(wt)).toBe(false);
    await deleteBranch(repo, "kantoku/r/a");
    expect(await git(repo, ["branch", "--list", "kantoku/*"])).toBe("");
    expect(await calls("worktree remove")).toHaveLength(2);
    expect(await calls("branch -D")).toHaveLength(2);
  });

  test("commondir という名前のタスクでも、やり直しても直らない失敗はすぐに返す", async () => {
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "r", "commondir");
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(wt, "mine.txt"), "mine");
    const calls = await wrapGit("");
    await expect(addWorktree(repo, wt, "kantoku/r/commondir", base)).rejects.toThrow("already exists");
    expect(await calls("worktree add")).toHaveLength(1);
  });

  test("印を渡すと、作ったブランチだけに残る。reflog を切った設定でも残す", async () => {
    await git(repo, ["config", "core.logAllRefUpdates", "false"]);
    const base = await resolveCommit(repo, "HEAD");
    const wt = path.join(repo, ".kantoku", "worktrees", "r", "marked");
    await addWorktree(repo, wt, "kantoku/r/marked", base, "mark-1");
    expect(await git(wt, ["symbolic-ref", "HEAD"])).toBe("refs/heads/kantoku/r/marked");
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark-1")).toBe(true);
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark")).toBe(false);

    // もうあるブランチには残さない
    await git(repo, ["branch", "kantoku/r/theirs"]);
    await expect(addWorktree(repo, `${wt}2`, "kantoku/r/theirs", base, "mark-2")).rejects.toThrow(
      "already exists",
    );
    expect(await branchHasMark(repo, "kantoku/r/theirs", "mark-2")).toBe(false);

    // 同じ名前で作り直したブランチは、別のもの
    await removeWorktree(repo, wt);
    await deleteBranch(repo, "kantoku/r/marked");
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark-1")).toBe(false);
    await git(repo, ["branch", "--create-reflog", "kantoku/r/marked"]);
    expect(await branchHasMark(repo, "kantoku/r/marked", "mark-1")).toBe(false);
  });
});

describe("dirtySubmodules", () => {
  test("空にしたファイルのもとの中身を読めなくても、手を付けていないとはみなさない", async () => {
    const sub = path.join(repo, "sub");
    await mkdir(sub);
    await git(sub, ["init", "-q"]);
    await writeFile(path.join(sub, "f"), "a\n");
    await git(sub, ["add", "f"]);
    await git(sub, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "f"]);
    await git(repo, ["add", "sub"]);
    const object = await git(sub, ["rev-parse", "HEAD:f"]);
    await rm(path.join(sub, ".git", "objects", object.slice(0, 2), object.slice(2)));
    await writeFile(path.join(sub, "f"), "");
    expect(await dirtySubmodules(repo)).toEqual(["sub"]);
  });

  test("ぶつかったままの submodule も、1 度だけ数える", async () => {
    const commit = await git(repo, ["rev-parse", "HEAD"]);
    const input = [1, 2, 3].map((stage) => `160000 ${commit} ${stage}\tsub\n`).join("");
    expect(spawnSync("git", ["update-index", "--index-info"], { cwd: repo, input }).status).toBe(0);
    await mkdir(path.join(repo, "sub"));
    await writeFile(path.join(repo, "sub", "new"), "x");
    expect(await dirtySubmodules(repo)).toEqual(["sub"]);
  });
});
