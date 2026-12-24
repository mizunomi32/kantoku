import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  commitDiff,
  type DiffLimits,
  MissingCommitError,
  OddTreeError,
  OversizedCommitError,
} from "../src/diff.ts";
import { git } from "../src/git.ts";
import { initRepo, tempDir } from "./helpers.ts";

let repo: string;
beforeEach(async () => {
  repo = await initRepo();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const file = (name: string) => path.join(repo, name);
const commit = async () => {
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-qm", "x", "--allow-empty"]);
  return git(repo, ["rev-parse", "HEAD"]);
};
/** before の状態から after の状態への差分 */
async function diffOf(
  before: () => Promise<unknown>,
  after: () => Promise<unknown>,
  limits: Partial<DiffLimits> = {},
) {
  await before();
  const base = await commit();
  await after();
  return commitDiff(repo, base, await commit(), { limits });
}
const nothing = async () => {};
const only = <T>(list: T[]): T => {
  expect(list).toHaveLength(1);
  return list[0] as T;
};

describe("変更の種類", () => {
  test("追加・削除・変更と、行数、末尾の改行がないこと", async () => {
    const diff = await diffOf(
      async () => {
        await writeFile(file("changed"), "a\nb\n");
        await writeFile(file("gone"), "x\n");
      },
      async () => {
        await writeFile(file("changed"), "a\nc");
        await rm(file("gone"));
        await writeFile(file("made"), "1\n2\n");
      },
    );
    expect(diff).toMatchObject({ totalFiles: 3, insertions: 3, deletions: 2 });
    expect(diff.incompleteList).toBeUndefined();
    expect(diff.files).toEqual([
      {
        path: "changed",
        status: "modified",
        oldMode: "100644",
        newMode: "100644",
        oldSize: 4,
        newSize: 3,
        insertions: 1,
        deletions: 1,
        lines: ["@@ -1,2 +1,2 @@", " a", "-b", "+c", "\\ No newline at end of file"],
      },
      {
        path: "gone",
        status: "deleted",
        oldMode: "100644",
        oldSize: 2,
        insertions: 0,
        deletions: 1,
        lines: ["@@ -1 +0,0 @@", "-x"],
      },
      {
        path: "made",
        status: "added",
        newMode: "100644",
        newSize: 4,
        insertions: 2,
        deletions: 0,
        lines: ["@@ -0,0 +1,2 @@", "+1", "+2"],
      },
    ]);
  });

  test("名前の変更、モードだけの変更、空のファイル", async () => {
    const text = Array.from({ length: 50 }, (_, i) => `${i}\n`).join("");
    const diff = await diffOf(
      async () => {
        await writeFile(file("a"), text);
        await writeFile(file("run.sh"), "x\n");
      },
      async () => {
        await rename(file("a"), file("b"));
        await writeFile(file("b"), `${text}more\n`);
        await chmod(file("run.sh"), 0o755);
        await writeFile(file("empty"), "");
      },
    );
    expect(diff.files).toMatchObject([
      { path: "b", oldPath: "a", status: "renamed", insertions: 1, deletions: 0 },
      { path: "empty", status: "added", newSize: 0, lines: [] },
      { path: "run.sh", status: "modified", oldMode: "100644", newMode: "100755", lines: [] },
    ]);
    expect(diff.files[0]?.lines.at(-1)).toBe("+more");
    expect(diff.files.map((f) => f.omitted)).toEqual([undefined, undefined, undefined]);
  });

  test("リンクは、指す先の中身を読まない。ファイルからリンクへの変更は、削除と追加を続けて出す", async () => {
    const secret = path.join(await tempDir("secret"), "secret");
    await writeFile(secret, "SECRET\n");
    const diff = await diffOf(
      () => writeFile(file("x"), "text\n"),
      async () => {
        await rm(file("x"));
        await symlink(secret, file("x"));
        await writeFile(file("y"), "next\n");
      },
    );
    expect(diff.files).toMatchObject([
      { path: "x", status: "type-changed", oldMode: "100644", newMode: "120000" },
      { path: "y", status: "added", lines: ["@@ -0,0 +1 @@", "+next"] },
    ]);
    expect(diff.files[0]?.lines).toEqual([
      "@@ -1 +0,0 @@",
      "-text",
      "@@ -0,0 +1 @@",
      `+${secret}`,
      "\\ No newline at end of file",
    ]);
    expect(JSON.stringify(diff)).not.toContain("SECRET");
  });

  test("submodule は、中に入らず、コミットの違いだけを出す。無視する設定があっても隠さない", async () => {
    const link = (hash: string) =>
      git(repo, ["update-index", "--add", "--cacheinfo", `160000,${hash.repeat(40)},sub`]);
    await writeFile(file(".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = x\n\tignore = all\n');
    await git(repo, ["add", "."]);
    await link("1");
    await git(repo, ["commit", "-qm", "a"]);
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await link("2");
    await git(repo, ["commit", "-qm", "b"]);
    const diff = await commitDiff(repo, base, await git(repo, ["rev-parse", "HEAD"]));
    expect(only(diff.files)).toMatchObject({
      path: "sub",
      oldMode: "160000",
      newMode: "160000",
      lines: ["@@ -1 +1 @@", `-Subproject commit ${"1".repeat(40)}`, `+Subproject commit ${"2".repeat(40)}`],
    });
    expect(only(diff.files).oldSize).toBeUndefined();
  });

  test("バイナリは、中身を返さない", async () => {
    const diff = await diffOf(
      () => writeFile(file("b"), "x\0y"),
      () => writeFile(file("b"), "x\0yz"),
    );
    expect(only(diff.files)).toMatchObject({ oldSize: 3, newSize: 4, omitted: "binary", lines: [] });
    expect(only(diff.files).insertions).toBeUndefined();
  });

  test("同じコミットなら、変更はない", async () => {
    const head = await git(repo, ["rev-parse", "HEAD"]);
    expect(await commitDiff(repo, head, head)).toEqual({
      base: head,
      commit: head,
      files: [],
      totalFiles: 0,
      insertions: 0,
      deletions: 0,
    });
  });

  test("sha256 のリポジトリでも読める", async () => {
    repo = await tempDir("sha256");
    await git(repo, ["init", "-q", "--object-format=sha256"]);
    await git(repo, ["config", "user.name", "t"]);
    await git(repo, ["config", "user.email", "t@example.com"]);
    const diff = await diffOf(nothing, () => writeFile(file("a"), "a\n"));
    expect(diff.commit).toHaveLength(64);
    expect(only(diff.files).lines).toEqual(["@@ -0,0 +1 @@", "+a"]);
  });
});

describe("信用できない名前と中身", () => {
  test("改行・制御文字・見出しに似せた名前でも、ファイルを取り違えない", async () => {
    const names = ["a\ndiff --git a/x b/x\n@@ -1 +1 @@\n+y", "b\t\u001b[31m\u202e", 'c "q" \\', ":colon"];
    const diff = await diffOf(nothing, async () => {
      for (const [i, name] of names.entries()) {
        await mkdir(path.dirname(file(name)), { recursive: true });
        await writeFile(file(name), `${i}\n`);
      }
    });
    // \ は \\ にする。\xe9 という名前と、0xe9 のバイトの入った名前を区別するため
    const byPath = new Map(diff.files.map((f) => [f.path.replaceAll("\\\\", "\\"), f.lines.at(-1)]));
    for (const [i, name] of names.entries()) expect(byPath.get(name)).toBe(`+${i}`);
    expect(diff.files).toHaveLength(names.length);
  });

  test("UTF-8 でない名前と中身は、バイトが分かる形にする", async () => {
    const diff = await diffOf(
      () => writeFile(file("t"), Buffer.from("\x80\n", "latin1")),
      async () => {
        await writeFile(file("t"), Buffer.from("\x81\n", "latin1"));
        await writeFile(Buffer.concat([Buffer.from(`${repo}/`), Buffer.from([0x7a, 0xff])]), "z\n");
        await writeFile(file("z\\xff"), "z\n");
      },
    );
    expect(diff.files.map((f) => f.path)).toEqual(["t", "z\\\\xff", "z\\xff"]);
    expect(diff.files[0]?.lines.slice(1)).toEqual(["-\\x80", "+\\x81"]);
  });

  test("見出しや、ほかのファイルの始まりに似せた中身でも、取り違えない", async () => {
    const text = "-- a/x\n++ b/x\ndiff --git a/x b/x\nindex 1..2\nBinary files a and b differ\n@@ -1 +1 @@\n";
    const diff = await diffOf(
      () => writeFile(file("a"), text),
      () => writeFile(file("b"), "b\n").then(() => rm(file("a"))),
    );
    expect(diff.files[0]?.lines.slice(1)).toEqual(
      text
        .trimEnd()
        .split("\n")
        .map((l) => `-${l}`),
    );
    expect(diff.files[1]?.lines).toEqual(["@@ -0,0 +1 @@", "+b"]);
  });

  test("リポジトリの設定・属性・環境変数にある、外部のプログラムを動かさない", async () => {
    const marks = await tempDir("marks");
    const evil = path.join(marks, "evil.sh");
    await writeFile(evil, `#!/bin/sh\necho "$0 $*" >> ${marks}/ran\ncat "$1" 2>/dev/null\n`, { mode: 0o755 });
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await writeFile(file("a.txt"), "a\n");
    await writeFile(file(".gitattributes"), "* diff=evil filter=evil\n");
    const head = await commit();
    for (const key of [
      "diff.external",
      "diff.evil.command",
      "diff.evil.textconv",
      "filter.evil.clean",
      "filter.evil.smudge",
      "filter.evil.process",
      "core.fsmonitor",
      "core.pager",
      "pager.diff-tree",
      "core.sshCommand",
    ]) {
      await git(repo, ["config", key, evil]);
    }
    await git(repo, ["config", "core.hooksPath", marks]);
    await writeFile(file(".git/info/attributes"), "* diff=evil filter=evil\n");
    vi.stubEnv("GIT_EXTERNAL_DIFF", evil);
    vi.stubEnv("GIT_PAGER", evil);
    vi.stubEnv("GIT_TRACE", path.join(marks, "trace"));
    // このリポジトリの設定が、ふつうの git diff では本当に動くこと
    spawnSync("git", ["--no-pager", "diff", base, head], { cwd: repo });
    expect(existsSync(path.join(marks, "ran"))).toBe(true);
    await rm(path.join(marks, "ran"));
    await rm(path.join(marks, "trace"), { force: true });

    const diff = await commitDiff(repo, base, head);
    expect(diff.files.map((f) => f.path)).toEqual([".gitattributes", "a.txt"]);
    expect(diff.files[1]?.lines).toEqual(["@@ -0,0 +1 @@", "+a"]);
    // 場所を調べるための rev-parse だけは、ふつうの環境で動く
    expect(existsSync(path.join(marks, "ran"))).toBe(false);
  });

  test("属性や置き換えで、変更を隠せない", async () => {
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await writeFile(file("a.txt"), "bad\n");
    await writeFile(file(".gitattributes"), "* -diff\n");
    const head = await commit();
    await writeFile(file(".git/info/attributes"), "* -diff\n");
    await git(repo, ["replace", head, base]);
    const diff = await commitDiff(repo, base, head);
    expect(diff.files.find((f) => f.path === "a.txt")?.lines).toEqual(["@@ -0,0 +1 @@", "+bad"]);
  });

  test("環境変数で渡された git の設定で、結果が変わらない", async () => {
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await writeFile(file("a.txt"), "a\n");
    const head = await commit();
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.bigFileThreshold");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "1");
    expect(only((await commitDiff(repo, base, head)).files).lines).toEqual(["@@ -0,0 +1 @@", "+a"]);
  });

  test("オブジェクトが足りなくても、取り寄せない", async () => {
    const diff = async () => commitDiff(repo, base, head);
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await writeFile(file("a.txt"), "lost\n");
    const head = await commit();
    const blob = await git(repo, ["rev-parse", "HEAD:a.txt"]);
    const origin = await tempDir("origin");
    await git(repo, ["clone", "-q", "--bare", repo, origin]);
    await git(origin, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    await git(repo, ["config", "remote.origin.url", origin]);
    await git(repo, ["config", "remote.origin.promisor", "true"]);
    await git(repo, ["config", "extensions.partialClone", "origin"]);
    const object = file(`.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`);
    await rm(object);
    await expect(diff()).rejects.toThrow(MissingCommitError);
    expect(existsSync(object)).toBe(false);
    // ふつうの git なら、ここで取り寄せる
    expect(await git(repo, ["cat-file", "-p", blob])).toBe("lost");
  });
});

/** PATH の先頭に、git の代わりを置く。script は、引数を " $* " で見て、合えば exec する */
async function wrapGit(script: string): Promise<string> {
  const bin = await tempDir("bin");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await writeFile(
    path.join(bin, "git"),
    `#!/bin/sh\necho "$*" >> ${bin}/calls\n${script.replaceAll("$BIN", bin)}\nexec ${real} "$@"\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  return bin;
}
const read = (...parts: string[]) => readFileSync(path.join(...parts), "utf8");
const alive = (pid: string) => existsSync(`/proc/${pid.trim()}/cmdline`);

describe("git に大きすぎる仕事をさせない", () => {
  const plumb = (input: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: repo, input, encoding: "utf8" }).trim();

  test("同じツリーを何重にも入れ子にした小さなコミットは、git に一覧を作らせずに止める", async () => {
    const base = await git(repo, ["rev-parse", "HEAD"]);
    const blob = plumb("x\n", "hash-object", "-w", "--stdin");
    let tree = plumb(Array.from({ length: 10 }, (_, i) => `100644 blob ${blob}\tf${i}\n`).join(""), "mktree");
    // 全部で 100 億ファイル
    for (let depth = 0; depth < 9; depth++) {
      tree = plumb(Array.from({ length: 10 }, (_, i) => `040000 tree ${tree}\td${i}\n`).join(""), "mktree");
    }
    const head = plumb("", "commit-tree", tree, "-p", base, "-m", "x");
    const bin = await wrapGit("");
    const diff = await commitDiff(repo, base, head);
    expect(diff.incompleteList).toBe(true);
    expect(read(bin, "calls")).not.toContain("diff-tree");
  });

  /** 1 件ずつ書いたツリー。git の書かない形も作れる */
  const rawTree = (...entries: [mode: string, name: string, id: string][]) =>
    writeTree(
      Buffer.concat(
        entries.map(([mode, name, id]) =>
          Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]),
        ),
      ),
    );
  const writeTree = (bytes: Buffer) =>
    execFileSync("git", ["hash-object", "-t", "tree", "-w", "--stdin", "--literally"], {
      cwd: repo,
      input: bytes,
      encoding: "utf8",
    }).trim();
  const commitTree = (tree: string) => plumb("", "commit-tree", tree, "-m", "x");

  test("git の書かない形のツリーは、git に渡さずに断る", async () => {
    const base = await git(repo, ["rev-parse", "HEAD"]);
    const blob = plumb("x\n", "hash-object", "-w", "--stdin");
    const dir = rawTree(["100644", "f", blob]);
    const id = Buffer.from(blob, "hex");
    const odd: Record<string, string> = {
      "git がディレクトリと読むモード": rawTree(["000000040000", "d", dir]),
      "0 の多いモード": rawTree(["0040000", "d", dir]),
      知らないモード: rawTree(["100600", "f", blob]),
      並びの違い: rawTree(["100644", "b", blob], ["100644", "a", blob]),
      重なり: rawTree(["100644", "a", blob], ["100644", "a", blob]),
      "/ の入った名前": rawTree(["100644", "a/", blob]),
      空の名前: rawTree(["100644", "", blob]),
      "0 だけのハッシュ": rawTree(["160000", "s", "0".repeat(40)]),
      ディレクトリと書いたファイル: rawTree(["40000", "d", blob]),
      ファイルと書いたディレクトリ: rawTree(["100644", "f", dir]),
      空のディレクトリ名: rawTree(["40000", "", dir]),
      "NUL がない": writeTree(Buffer.from(`100644 ${"n".repeat(40)}`)),
      途中で切れたハッシュ: writeTree(Buffer.concat([Buffer.from("100644 f\0"), id.subarray(0, 10)])),
    };
    const bin = await wrapGit("");
    for (const [name, tree] of Object.entries(odd)) {
      const head = commitTree(tree);
      await expect(commitDiff(repo, base, head), name).rejects.toThrow(OddTreeError);
      await expect(commitDiff(repo, head, base), name).rejects.toThrow(OddTreeError);
    }
    expect(read(bin, "calls")).not.toContain("diff-tree");
  });

  test("昔の道具が 040000 と書いたディレクトリも、git と同じように読む", async () => {
    const blob = plumb("x\n", "hash-object", "-w", "--stdin");
    const [old, head] = [blob, plumb("y\n", "hash-object", "-w", "--stdin")].map((id) =>
      commitTree(rawTree(["040000", "d", rawTree(["100644", "f", id])])),
    ) as [string, string];
    const diff = await commitDiff(repo, old, head);
    expect(diff.files.map((f) => [f.path, f.status])).toEqual([["d/f", "modified"]]);
  });

  test("同じ名前のファイルとディレクトリがあっても、git の一覧と同じになる", async () => {
    const base = await git(repo, ["rev-parse", "HEAD"]);
    const blob = plumb("x\n", "hash-object", "-w", "--stdin");
    const dir = rawTree(["100644", "f", blob]);
    const head = commitTree(rawTree(["100664", "a", blob], ["40000", "a", dir]));
    const diff = await commitDiff(repo, base, head);
    const added = diff.files.filter((f) => f.status === "added");
    expect(added.map((f) => [f.path, f.lines.at(-1)])).toEqual([
      ["a", "+x"],
      ["a/f", "+x"],
    ]);
  });

  test("同じツリーの組を何度も比べさせられても、読む量を数えて止め、ほかの処理を待たせない", async () => {
    const blob = plumb("x\n", "hash-object", "-w", "--stdin");
    const other = plumb("y\n", "hash-object", "-w", "--stdin");
    const entry = (i: number, id: string) => `100644 blob ${id}\tf${String(i).padStart(5, "0")}\n`;
    const same = Array.from({ length: 30_000 }, (_, i) => entry(i, blob)).join("");
    const [old, changed] = [blob, other].map((id) => {
      const large = plumb(same + entry(30_000, id), "mktree");
      const root = Array.from({ length: 1000 }, (_, i) => `040000 tree ${large}\td${i}\n`).join("");
      return commitTree(plumb(root, "mktree"));
    }) as [string, string];
    const diff = await commitDiff(repo, old, changed);
    expect(diff).toMatchObject({ incompleteList: true, files: [] });

    // 量の上限がなくても、期限と中断が効く
    const limits = { treeBytes: Number.POSITIVE_INFINITY, timeMs: 2000 };
    let turns = 0;
    const timer = setInterval(() => turns++, 1);
    expect((await commitDiff(repo, old, changed, { limits })).incompleteList).toBe(true);
    clearInterval(timer);
    expect(turns).toBeGreaterThan(20);
    const controller = new AbortController();
    const running = commitDiff(repo, old, changed, {
      limits: { ...limits, timeMs: 60_000 },
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("もう要らない")), 1000);
    await expect(running).rejects.toThrow("もう要らない");
  });

  test("コミットそのものが大きすぎれば、専用の例外にして、読まない", async () => {
    const base = await git(repo, ["rev-parse", "HEAD"]);
    const head = plumb("m".repeat(2 * 1024 * 1024), "commit-tree", `${base}^{tree}`, "-p", base);
    const bin = await wrapGit("");
    await expect(commitDiff(repo, base, head)).rejects.toThrow(OversizedCommitError);
    await expect(commitDiff(repo, head, base)).rejects.toThrow(OversizedCommitError);
    expect(read(bin, "calls")).not.toContain("tree");
  });

  test("大きすぎるツリーは読まない", async () => {
    const diff = await diffOf(nothing, () => writeFile(file("a"), "a\n"), { treeBytes: 10 });
    expect(diff).toMatchObject({ incompleteList: true, files: [] });
  });

  test("リポジトリの設定が読み終わらなくても、期限と中断で git を止める", async () => {
    const head = await git(repo, ["rev-parse", "HEAD"]);
    execFileSync("mkfifo", [file(".git/fifo")]);
    await writeFile(file(".git/config"), "[include]\n\tpath = fifo\n", { flag: "a" });
    const bin = await wrapGit('echo $$ > "$BIN/pid"');
    expect(await commitDiff(repo, head, head, { limits: { timeMs: 1000 } })).toMatchObject({
      incompleteList: true,
      files: [],
    });
    expect(alive(read(bin, "pid"))).toBe(false);

    await rm(path.join(bin, "pid"));
    const controller = new AbortController();
    const running = commitDiff(repo, head, head, { signal: controller.signal });
    await vi.waitFor(() => expect(read(bin, "pid")).toMatch(/\d\n/));
    controller.abort(new Error("もう要らない"));
    await expect(running).rejects.toThrow("もう要らない");
    expect(alive(read(bin, "pid"))).toBe(false);
  });

  test("自分で作る一覧は、git の一覧と同じ", async () => {
    await wrapGit('case " $* " in *" --numstat "*) exec sleep 60;; esac');
    const diff = await diffOf(
      async () => {
        for (const dir of ["same", "gone", "swap", "deep/er"]) await mkdir(file(dir), { recursive: true });
        for (const name of ["same/x", "gone/x", "swap/x", "deep/er/x", "a.b", "mode", "type"]) {
          await writeFile(file(name), `${name}\n`);
        }
      },
      async () => {
        await rm(file("gone"), { recursive: true });
        await rm(file("swap"), { recursive: true });
        await writeFile(file("swap"), "file\n");
        await writeFile(file("deep/er/x"), "new\n");
        await rm(file("a.b"));
        await mkdir(file("a"));
        await writeFile(file("a/1"), "1\n");
        await chmod(file("mode"), 0o755);
        await rm(file("type"));
        await symlink("x", file("type"));
      },
      { timeMs: 3000 },
    );
    const letters: Record<string, string> = { added: "A", deleted: "D", modified: "M", "type-changed": "T" };
    const own = diff.files.map((f) => `${letters[f.status]}\t${f.path}`);
    const args = ["diff-tree", "-r", "--no-renames", "--name-status", diff.base, diff.commit];
    const expected = execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trimEnd().split("\n");
    expect(own.sort()).toEqual(expected.sort());
    expect(expected).toHaveLength(8);
    expect(diff.files.find((f) => f.path === "a.b")?.omitted).toBe("time");
  });

  test("名前の変更を探すのに時間がかかりすぎたら、探さずに中身を返す", async () => {
    await wrapGit('case " $* " in *" -M50% "*) exec sleep 60;; esac');
    const diff = await diffOf(
      () => writeFile(file("old"), "a\nb\nc\n"),
      () => rename(file("old"), file("new")),
      { timeMs: 4000 },
    );
    expect(diff.files).toMatchObject([
      { path: "new", status: "added", lines: ["@@ -0,0 +1,3 @@", "+a", "+b", "+c"] },
      { path: "old", status: "deleted" },
    ]);
    expect(diff.renames).toBe("none");
  });

  test.each([
    [2, 2, undefined],
    [3, 2, "some"],
  ] as const)(
    "中身も変わった名前の変更が %i 件で、上限が %i 件なら、renames は %s",
    async (count, renameFiles, renames) => {
      const text = (i: number) => Array.from({ length: 20 }, (_, n) => `${i} の ${n} 行目\n`).join("");
      const names = Array.from({ length: count }, (_, i) => i);
      const diff = await diffOf(
        async () => {
          for (const i of names) await writeFile(file(`old${i}`), text(i));
          await writeFile(file("empty-old"), "");
        },
        async () => {
          for (const i of names) {
            await rm(file(`old${i}`));
            await writeFile(file(`new${i}`), `${text(i)}more\n`);
          }
          await rename(file("empty-old"), file("empty-new"));
        },
        { renameFiles, files: 1 },
      );
      expect(diff.renames).toBe(renames);
      // 出しているファイルだけでは、削除と追加があることは分からない
      expect(diff.files).toHaveLength(1);
      // git が本当に探したかどうかと合っている
      expect(diff.totalFiles).toBe(2 + (renames ? 2 * count : count));
    },
  );

  test("ちょうど上限までなら、似ていない削除と追加が残っていても、探し切れている。空のファイルは数えない", async () => {
    const diff = await diffOf(
      async () => {
        for (const name of ["a", "b"]) await writeFile(file(name), `${name}\n`.repeat(20));
        await writeFile(file("empty-old"), "");
      },
      async () => {
        for (const name of ["a", "b", "empty-old"]) await rm(file(name));
        for (const name of ["c", "d"]) await writeFile(file(name), `${name}\n`.repeat(20));
        await writeFile(file("empty-new"), "");
      },
      { renameFiles: 2 },
    );
    expect(diff.totalFiles).toBe(6);
    expect(diff.renames).toBeUndefined();
  });

  test("大きいファイルがあるときに、削除と追加が残れば、中身が同じものだけを探したと伝える", async () => {
    const diff = await diffOf(
      () => writeFile(file("old"), "a\n"),
      async () => {
        await rm(file("old"));
        await writeFile(file("new"), "b\n".repeat(1000));
      },
      { blobBytes: 1000 },
    );
    expect(diff.renames).toBe("exact");
  });

  test("ファイルごとの情報と切った行も、応答の大きさに数える", async () => {
    const totalBytes = 20_000;
    const small = await diffOf(
      nothing,
      async () => {
        for (let i = 0; i < 300; i++) await writeFile(file(`f${i}`), "");
      },
      { totalBytes },
    );
    expect(small.files.length).toBeLessThan(300);
    expect(JSON.stringify(small).length).toBeLessThan(totalBytes);
    const cut = await diffOf(nothing, () => writeFile(file("cut"), "xxxx\n".repeat(5000)), {
      totalBytes,
      lineBytes: 1,
    });
    expect(only(cut.files).cutLines?.length).toBeGreaterThan(100);
    expect(JSON.stringify(cut).length).toBeLessThan(totalBytes);
  });

  test("長い名前は切り、応答の大きさに名前も数える", async () => {
    const blob = plumb("x\n", "hash-object", "-w", "--stdin");
    const base = await git(repo, ["rev-parse", "HEAD"]);
    const long = "n".repeat(100_000);
    const tree = plumb(
      Array.from({ length: 9 }, (_, i) => `100644 blob ${blob}\t${i}${long}\n`).join(""),
      "mktree",
    );
    const head = plumb("", "commit-tree", tree, "-p", base, "-m", "x");
    const diff = await commitDiff(repo, base, head, { limits: { totalBytes: 20_000 } });
    expect(diff.files[0]?.path).toBe(`0${long.slice(0, 4095)}…（全体は 100001 バイト）`);
    expect(diff.files).toHaveLength(2);
    // 9 個の追加と、元からあったファイルの削除
    expect(diff.totalFiles).toBe(10);
    expect(JSON.stringify(diff).length).toBeLessThan(21_000);
  });
});

describe("コミットがないとき", () => {
  test("リポジトリにないコミットと、コミットでないものは、専用の例外にする", async () => {
    const head = await git(repo, ["rev-parse", "HEAD"]);
    const tree = await git(repo, ["rev-parse", "HEAD^{tree}"]);
    for (const other of [
      "1".repeat(40),
      tree,
      "",
      "HEAD",
      "--output=/tmp/x",
      head.slice(0, 12),
      `${head}\n`,
    ]) {
      await expect(commitDiff(repo, head, other)).rejects.toThrow(MissingCommitError);
      await expect(commitDiff(repo, other, head)).rejects.toThrow(MissingCommitError);
    }
  });
});

describe("上限", () => {
  const lines = (n: number, text = "x") => Array.from({ length: n }, (_, i) => `${text}${i}\n`).join("");

  test("1 つのファイルの上限を超えたら、残りの行数を伝え、次のファイルは出す", async () => {
    const diff = await diffOf(
      nothing,
      async () => {
        await writeFile(file("a"), lines(100));
        await writeFile(file("b"), "b\n");
      },
      { fileLines: 10 },
    );
    expect(diff.files[0]).toMatchObject({ omitted: "file-limit", omittedLines: 91, insertions: 100 });
    expect(diff.files[0]?.lines).toHaveLength(10);
    expect(diff.files[1]).toMatchObject({ lines: ["@@ -0,0 +1 @@", "+b"] });
    expect(diff.files[1]?.omitted).toBeUndefined();
  });

  test("長い行は、文字の途中で切らずに、残りのバイト数を伝える", async () => {
    const diff = await diffOf(nothing, () => writeFile(file("a"), `${"あ".repeat(100)}\nshort\n`), {
      lineBytes: 10,
    });
    expect(only(diff.files).lines).toEqual(["@@ -0,0 +1,", "+あああ", "+short"]);
    expect(only(diff.files).cutLines).toContainEqual([1, 291]);
  });

  test.each<[string, Partial<DiffLimits>]>([
    ["行数", { totalLines: 15 }],
    ["バイト数", { totalBytes: 2000 }],
  ])("全体の%sの上限を超えたら、出していないファイルが分かる", async (_, limits) => {
    const diff = await diffOf(
      nothing,
      async () => {
        for (const name of ["a", "b", "c"]) await writeFile(file(name), lines(10, "x".repeat(50)));
        await writeFile(file("d.bin"), "\0");
        await writeFile(file("e"), "");
      },
      limits,
    );
    expect(diff.files.map((f) => f.omitted)).toEqual([
      undefined,
      "total-limit",
      "total-limit",
      "binary",
      undefined,
    ]);
    expect(diff.files[2]?.lines).toEqual([]);
    // 行数は、出していないファイルでも分かる
    expect(diff.files[2]?.insertions).toBe(10);
    expect(diff).toMatchObject({ totalFiles: 5, insertions: 30 });
  });

  test("ファイルが多すぎれば、数だけを伝える", async () => {
    const diff = await diffOf(
      nothing,
      async () => {
        for (const name of ["a", "b", "c"]) await writeFile(file(name), "x\n");
      },
      { files: 2 },
    );
    expect(diff.files.map((f) => f.lines.length)).toEqual([2, 2]);
    expect(diff).toMatchObject({ totalFiles: 3, insertions: 3 });
  });

  test("一覧が大きすぎれば、受け取れたところまでを返し、最後までではないと伝える", async () => {
    const diff = await diffOf(
      nothing,
      async () => {
        for (let i = 0; i < 2000; i++) await writeFile(file(`f${i}`), "");
      },
      { listBytes: 5000 },
    );
    // 追加しか受け取れていなくても、残りに削除があるかもしれない
    expect(diff).toMatchObject({ incompleteList: true, renames: "none" });
    expect(diff.totalFiles).toBeGreaterThan(0);
    expect(diff.totalFiles).toBeLessThan(2000);
  });

  test("大きいファイルは、読み込まずに、そう伝える", async () => {
    const diff = await diffOf(
      () => writeFile(file("a"), lines(10)),
      () => writeFile(file("a"), lines(500)),
      { blobBytes: 1000 },
    );
    expect(only(diff.files)).toMatchObject({ omitted: "too-large", lines: [], newSize: 2390 });
    expect(diff).toMatchObject({ insertions: 0, uncounted: 1 });
    // 追加と削除がなければ、名前の変更も、あるはずがない
    expect(diff.renames).toBeUndefined();
  });

  test("時間が足りなければ、止めて、そう伝える。git も一時的な場所も残さない", async () => {
    const left = async () => (await readdir(tmpdir())).filter((n) => n.startsWith("kantoku-diff-")).length;
    const bin = await tempDir("bin");
    // diff-tree -p だけを、終わらない git にする
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await writeFile(
      path.join(bin, "git"),
      `#!/bin/sh\ncase " $* " in *" -p "*) echo $$ > ${bin}/pid; exec sleep 60;; esac\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    const base = await git(repo, ["rev-parse", "HEAD"]);
    await writeFile(file("a"), "a\n");
    const head = await commit();
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const before = await left();
    const diff = await commitDiff(repo, base, head, { limits: { timeMs: 1500 } });
    expect(only(diff.files)).toMatchObject({ path: "a", insertions: 1, omitted: "time", lines: [] });
    const pid = Number(execFileSync("cat", [path.join(bin, "pid")], { encoding: "utf8" }));
    expect(existsSync(`/proc/${pid}/cmdline`)).toBe(false);
    expect(await left()).toBeLessThanOrEqual(before);
  });

  test("呼び出し側が中断したら、すぐにやめる", async () => {
    const head = await git(repo, ["rev-parse", "HEAD"]);
    const controller = new AbortController();
    const running = commitDiff(repo, head, head, { signal: controller.signal });
    controller.abort(new Error("もう要らない"));
    await expect(running).rejects.toThrow("もう要らない");
  });
});
