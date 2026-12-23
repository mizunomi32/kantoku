import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { git, readingWorktrees } from "./git.ts";

/** `git worktree list` の 1 件 */
export interface WorktreeEntry {
  /** Git が記録しているパス。もうないこともある */
  path: string;
  /** チェックアウトしているブランチ (refs/heads/ から始まる)。なければ undefined */
  branch?: string;
  /** ロックされていれば、その理由 (理由がなければ空文字) */
  locked?: string;
}

/** リポジトリに登録されている worktree。先頭は、いつも元の作業ツリー */
export async function listWorktrees(repo: string): Promise<WorktreeEntry[]> {
  const text = await readingWorktrees(() => git(repo, ["worktree", "list", "--porcelain", "-z"]));
  const entries: WorktreeEntry[] = [];
  for (const block of text.split("\0\0")) {
    let entry: WorktreeEntry | undefined;
    for (const line of block.split("\0")) {
      const space = line.indexOf(" ");
      const [key, value] = space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
      if (key === "worktree") entry = { path: value };
      else if (entry && key === "branch") entry.branch = value;
      else if (entry && key === "locked") entry.locked = value;
    }
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * worktree の様子。片付け方を決めるのに使う。
 * - absent: ディレクトリも登録もない
 * - missing: 登録はあるが、ディレクトリがない (手で消した)
 * - normal: 登録と .git が、互いを指している
 * - broken: 登録とディレクトリはあるが、.git がないか、壊れているか、指す先がない。Git では中身を確かめられない
 * - unregistered: ディレクトリはあるが、登録がない (片付けの途中で失敗した残りなど)。Git では中身を確かめられない
 * - locked: ロックされている。ディレクトリや .git がなくても、消さない
 * - foreign: この実行のために作った worktree だと言い切れないか、消すとほかのものまで失う。消さない
 *
 * dir は、親までを実体のパスにした worktree の場所。最後の部分のシンボリックリンクは、たどっていない
 */
export type WorktreeState =
  | { kind: "absent" }
  | { kind: "missing"; dir: string; entry: WorktreeEntry }
  | { kind: "normal"; dir: string; entry: WorktreeEntry }
  | { kind: "broken"; dir: string; entry: WorktreeEntry; reason: string }
  | { kind: "unregistered"; dir: string }
  | { kind: "locked"; reason: string }
  | { kind: "foreign"; reason: string };

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
const isMissing = (e: unknown) => codeOf(e) === "ENOENT" || codeOf(e) === "ENOTDIR";

/** p に何かがあるか。リンクはたどらない。確かめられないときは、あるものとして扱う */
async function present(p: string): Promise<boolean> {
  return lstat(p).then(
    () => true,
    (e) => !isMissing(e),
  );
}

/**
 * シンボリックリンクを解決したパス。まだない (もうない) 部分は、ある親までを解決してつなぐ。
 * 指す先のないリンク (外したディスクなど) を通るときや、読めないときは、場所を決められないので undefined
 */
async function resolved(p: string): Promise<string | undefined> {
  try {
    return await realpath(p);
  } catch (e) {
    if (codeOf(e) !== "ENOENT" || (await present(p))) return undefined;
    const parent = path.dirname(p);
    if (parent === p) return undefined;
    const base = await resolved(parent);
    return base === undefined ? undefined : path.join(base, path.basename(p));
  }
}

/** 親だけを実体のパスにする。最後の部分がシンボリックリンクでも、その先のものとは取り違えない */
async function locate(p: string): Promise<string | undefined> {
  const parent = await resolved(path.dirname(p));
  return parent === undefined ? undefined : path.join(parent, path.basename(p));
}

/** worktree の登録 (.git/worktrees/<名前>) を置くディレクトリの、実体のパス */
async function adminRoot(repo: string): Promise<string> {
  const common = await realpath(path.resolve(repo, await git(repo, ["rev-parse", "--git-common-dir"])));
  return path.join(common, "worktrees");
}

/** 登録 (admin) が指している worktree の場所。読めなければ undefined */
async function adminTarget(admin: string): Promise<string | undefined> {
  try {
    const dotGit = (await readFile(path.join(admin, "gitdir"), "utf8")).replace(/[\r\n]+$/, "");
    if (path.basename(dotGit) !== ".git") return undefined;
    return await locate(path.dirname(path.resolve(admin, dotGit)));
  } catch {
    return undefined;
  }
}

/** worktree の .git が、このリポジトリの dir の登録を指しているか */
async function checkLink(
  root: string,
  dir: string,
): Promise<{ kind: "ok" } | { kind: "broken" | "foreign"; reason: string }> {
  const file = path.join(dir, ".git");
  let text: string;
  try {
    const st = await lstat(file);
    // 中で git init したものなど。履歴がこの中にしかないかもしれない
    if (!st.isFile()) {
      return { kind: "foreign", reason: ".git がファイルではなく、別のリポジトリかもしれません" };
    }
    text = await readFile(file, "utf8");
  } catch (e) {
    if (isMissing(e)) return { kind: "broken", reason: ".git がありません" };
    return { kind: "foreign", reason: `.git を読めません: ${(e as Error).message}` };
  }
  // Git と同じく、末尾の改行だけを除く (パスの途中に改行があってもよい)
  const target = text.startsWith("gitdir: ") ? text.slice("gitdir: ".length).replace(/[\r\n]+$/, "") : "";
  if (!target) return { kind: "broken", reason: ".git の中身が壊れています" };
  const admin = path.resolve(dir, target);
  try {
    await stat(admin);
  } catch (e) {
    if (isMissing(e)) return { kind: "broken", reason: `.git の指す先がありません: ${admin}` };
    return { kind: "foreign", reason: `.git の指す先を確かめられません: ${(e as Error).message}` };
  }
  const real = await realpath(admin);
  if (path.dirname(real) === root && (await adminTarget(real)) === dir) return { kind: "ok" };
  // 写したリポジトリで git worktree repair をすると、元の worktree の .git は、写しの側を指すように書き換わる
  return { kind: "foreign", reason: `.git が、この worktree のものではない登録を指しています: ${admin}` };
}

/**
 * 記録にある worktree の様子を調べる。何も変えない。
 * @param where.recorded 実行の記録にある場所 (絶対パス)
 * @param where.expected このリポジトリで、この実行のタスクの worktree を置く場所
 * @param where.recordedRepo 実行の記録にあるリポジトリ
 */
export async function inspectWorktree(
  repo: string,
  where: { recorded: string; expected: string; recordedRepo: string },
): Promise<WorktreeState> {
  const entries: (WorktreeEntry & { at: string })[] = [];
  for (const e of await listWorktrees(repo)) entries.push({ ...e, at: (await locate(e.path)) ?? e.path });

  const dir = await locate(where.expected);
  const recorded = await locate(where.recorded);
  const sameRepo = (await resolved(where.recordedRepo)) === (await resolved(repo));
  if (dir === undefined || recorded === undefined) {
    return {
      kind: "foreign",
      reason: "置き場所を確かめられません（リンクの指す先がないか、読む権限がありません）",
    };
  }
  if (recorded !== dir || !sameRepo) {
    // リポジトリを移したか、写した。記録の場所には、元のリポジトリの worktree があるかもしれない
    const left: string[] = [];
    for (const p of new Set([recorded, dir])) {
      if ((await present(p)) || entries.some((e) => e.at === p)) left.push(p);
    }
    if (!left.length) return { kind: "absent" };
    return {
      kind: "foreign",
      reason: `記録の場所が、このリポジトリの worktree の置き場ではありません。リポジトリを移したか、写したようです。残っているもの: ${left.join(", ")}`,
    };
  }

  let exists = true;
  try {
    const st = await lstat(dir);
    if (st.isSymbolicLink()) {
      return { kind: "foreign", reason: "シンボリックリンクです。指す先のものは消しません" };
    }
    if (!st.isDirectory()) return { kind: "foreign", reason: "ディレクトリではありません" };
  } catch (e) {
    if (!isMissing(e)) return { kind: "foreign", reason: `確かめられません: ${(e as Error).message}` };
    exists = false;
  }

  const own = entries.filter((e, i) => i > 0 && e.at === dir);
  const entry = own[0];
  if (own.length > 1) return { kind: "foreign", reason: "同じ場所の登録が、2 つ以上あります" };
  if (entry?.locked !== undefined) return { kind: "locked", reason: entry.locked };
  if (!exists) return entry ? { kind: "missing", dir, entry } : { kind: "absent" };

  // 無視するファイルの置き場 (.worktrees など) に作った worktree は、変更の確認では見つからない
  for (const e of entries) {
    if (e === entry || !(e.at === dir || e.at.startsWith(`${dir}${path.sep}`))) continue;
    if (await present(e.at)) {
      return { kind: "foreign", reason: `中に、ほかの worktree があります: ${e.path}` };
    }
  }

  const link = await checkLink(await adminRoot(repo), dir);
  if (link.kind === "foreign") return { kind: "foreign", reason: link.reason };
  if (!entry) {
    // 登録があるのに一覧に出ないのは、登録の中身が壊れているとき。ロックされているかも分からない
    if (link.kind === "ok") return { kind: "foreign", reason: "worktree の登録を読めません" };
    return { kind: "unregistered", dir };
  }
  return link.kind === "ok"
    ? { kind: "normal", dir, entry }
    : { kind: "broken", dir, entry, reason: link.reason };
}

/** ブランチにもタグにもない HEAD のコミット。worktree の登録を消すと、たどれなくなる。なければ undefined */
export async function strandedCommit(worktree: string): Promise<string | undefined> {
  return stranded(worktree, []);
}

/** --all は、ほかの worktree の HEAD (調べている HEAD も含む) を起点に入れるので使わない */
async function stranded(cwd: string, gitDir: string[]): Promise<string | undefined> {
  const refs = ["--branches", "--tags", "--remotes"];
  return (await git(cwd, [...gitDir, "rev-list", "-n", "1", "HEAD", "--not", ...refs])) || undefined;
}

/**
 * ディレクトリのない worktree の登録に、消すと失うものが残っているか。
 * staged は、コミットしていないステージした変更があるか。stranded は、どのブランチにもないコミット。
 * 確かめられなければ例外を投げる
 */
export async function leftInRegistration(
  repo: string,
  dir: string,
): Promise<{ staged: boolean; stranded?: string }> {
  const root = await adminRoot(repo);
  for (const name of await readdir(root)) {
    const admin = path.join(root, name);
    if ((await adminTarget(admin)) !== dir) continue;
    // 索引がないと、すべてのファイルを消す変更に見えるので、ステージした変更があるものとして残る
    const gitDir = [`--git-dir=${admin}`];
    const names = await git(repo, [
      ...gitDir,
      "diff-index",
      "--cached",
      "--name-only",
      "--ignore-submodules=none",
      "HEAD",
      "--",
    ]);
    const commit = await stranded(repo, gitDir);
    return { staged: names !== "", ...(commit ? { stranded: commit } : {}) };
  }
  throw new Error("worktree の登録が見つかりません");
}
