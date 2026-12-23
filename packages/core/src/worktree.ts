import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  branchHasMark,
  filledSubmodules,
  GitError,
  git,
  type RetryBudget,
  readingWorktrees,
  removeWorktree,
  worktreeEnv,
} from "./git.ts";
import { worktreePath } from "./orchestrator.ts";

/** `git worktree list` の 1 件 */
export interface WorktreeEntry {
  /** Git が記録しているパス。もうないこともある。UTF-8 として正しくない部分は U+FFFD になる */
  path: string;
  /** チェックアウトしているブランチ (refs/heads/ から始まる)。なければ undefined */
  branch?: string;
  /** ロックされていれば、その理由 (理由がなければ空文字) */
  locked?: string;
}

function parseBlock(lines: string[]): WorktreeEntry | undefined {
  let entry: WorktreeEntry | undefined;
  for (const line of lines) {
    const space = line.indexOf(" ");
    const [key, value] = space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
    if (key === "worktree") entry = { path: value };
    else if (entry && key === "branch") entry.branch = value;
    else if (entry && key === "locked") entry.locked = value;
  }
  return entry;
}

/** -z を知らない Git (2.36 より前) の一覧の、1 件の形。パスや理由に改行があると、この形にならない */
const PLAIN_BLOCK =
  /^worktree [^\n]+\n(?:bare|HEAD [0-9a-f]+\n(?:detached|branch refs\/heads\/[^\n]+))(?:\nlocked(?: [^\n]*)?)?(?:\nprunable(?: [^\n]*)?)?$/;

/** リポジトリに登録されている worktree。先頭は、いつも元の作業ツリー */
export async function listWorktrees(repo: string, budget?: RetryBudget): Promise<WorktreeEntry[]> {
  const list = (...args: string[]) =>
    readingWorktrees(() => git(repo, ["worktree", "list", "--porcelain", ...args]), budget);
  let blocks: string[][];
  try {
    blocks = (await list("-z")).split("\0\0").map((b) => b.split("\0"));
  } catch (e) {
    // 129 は、知らないオプションを渡したときの終了コード
    if (!(e instanceof GitError) || e.exitCode !== 129) throw e;
    const plain = (await list()).split("\n\n");
    // 改行で区切るだけなので、改行を含む名前は、別の worktree やロックに見えることがある。形が違えば、読まずにあきらめる
    if (!plain.every((b) => PLAIN_BLOCK.test(b))) {
      throw new GitError(
        "worktree の一覧を読み分けられません (名前やロックの理由に改行が入っているようです)。Git 2.36 以降なら読めます",
      );
    }
    blocks = plain.map((b) => b.split("\n"));
    const linked = (await readAdmins(await adminRoot(repo))).map((r) => r.path).sort();
    const listed = blocks.slice(1).map((b) => (b[0] as string).slice("worktree ".length));
    if (linked.join("\0") !== listed.sort().join("\0")) {
      throw new GitError("worktree の一覧が、登録 (.git/worktrees) の中身と合いません");
    }
  }
  return blocks.map(parseBlock).filter((e) => e !== undefined);
}

/** worktree の登録 1 つ */
export interface Registration {
  path: string;
  /** 登録を置くディレクトリ (.git/worktrees/<名前>) の実体のパス。元の作業ツリーと、読めなかったものには無い */
  admin?: string;
  /** 親までを実体のパスにした場所 */
  at: string;
  /** at を決められたか。UTF-8 でない名前や読めないディレクトリがあれば false で、at は分かる所までを解決したもの */
  certain: boolean;
  /** ロックされていれば、その理由 (理由がなければ空文字) */
  locked?: string;
}

/** ある時点の、worktree の登録のすべて */
export interface Registrations {
  repo: string;
  /** 登録の置き場 (.git/worktrees) の実体のパス */
  root: string;
  main: Registration[];
  linked: Registration[];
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
  | { kind: "missing" | "normal"; dir: string; path: string; admin: string }
  | { kind: "broken"; dir: string; path: string; admin: string; reason: string }
  | { kind: "unregistered"; dir: string }
  | { kind: "locked"; reason: string; admin?: string }
  | { kind: "foreign"; reason: string };

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;
export const isMissing = (e: unknown) => codeOf(e) === "ENOENT" || codeOf(e) === "ENOTDIR";
/** UTF-8 として読めなかった文字がある。このままのパスでファイルを探すと、あるものもないように見える */
const undecodable = (p: string) => p.includes("\uFFFD");

/** p に何かがあるか。リンクはたどらない。確かめられないときは、あるものとして扱う */
export async function pathPresent(p: string): Promise<boolean> {
  if (undecodable(p)) return true;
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
  if (undecodable(p)) return undefined;
  try {
    return await realpath(p);
  } catch (e) {
    if (codeOf(e) !== "ENOENT" || (await pathPresent(p))) return undefined;
    const parent = path.dirname(p);
    if (parent === p) return undefined;
    const base = await resolved(parent);
    return base === undefined ? undefined : path.join(base, path.basename(p));
  }
}

/** 親だけを実体のパスにする。最後の部分がシンボリックリンクでも、その先のものとは取り違えない */
async function locate(p: string): Promise<string | undefined> {
  if (undecodable(p)) return undefined;
  const parent = await resolved(path.dirname(p));
  return parent === undefined ? undefined : path.join(parent, path.basename(p));
}

async function registration(where: string, admin?: string, locked?: string): Promise<Registration> {
  let at = await locate(where);
  const certain = at !== undefined;
  // 決められないときは、決められる親までを解決する。その親が worktree の中なら、これも中にある
  for (let p = where; at === undefined; p = path.dirname(p)) {
    const parent = path.dirname(p);
    if (parent === p) at = where;
    else {
      const base = await resolved(parent);
      if (base !== undefined) at = path.join(base, path.relative(parent, where));
    }
  }
  return {
    path: where,
    at,
    certain,
    ...(admin !== undefined ? { admin } : {}),
    ...(locked !== undefined ? { locked } : {}),
  };
}

/** worktree の登録 (.git/worktrees/<名前>) を置くディレクトリの、実体のパス */
export async function adminRoot(repo: string): Promise<string> {
  const common = await realpath(path.resolve(repo, await git(repo, ["rev-parse", "--git-common-dir"])));
  return path.join(common, "worktrees");
}

/** 登録が指している worktree のパス。読めなければ undefined (Git も、ないものとして扱う) */
async function adminTarget(admin: string): Promise<string | undefined> {
  try {
    const dotGit = (await readFile(path.join(admin, "gitdir"), "utf8")).replace(/[\r\n]+$/, "");
    if (path.basename(dotGit) !== ".git") return undefined;
    return path.dirname(path.resolve(admin, dotGit));
  } catch {
    return undefined;
  }
}

/** 登録の置き場を直接読む。git を起動しないので、消す直前に確かめ直すのにも使える */
async function readAdmins(root: string): Promise<Registration[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
  const found: Registration[] = [];
  for (const name of names) {
    const admin = path.join(root, name);
    const target = await adminTarget(admin);
    if (target === undefined) continue;
    let locked: string | undefined;
    try {
      locked = (await readFile(path.join(admin, "locked"), "utf8")).trim();
    } catch (e) {
      // 読めないだけなら、ロックされている
      if (!isMissing(e)) locked = "";
    }
    found.push(await registration(target, admin, locked));
  }
  return found;
}

/** 登録をすべて読む。git worktree list と、登録の置き場の両方から集める (どちらかにあれば、あるものとして扱う) */
export async function readRegistrations(repo: string, budget?: RetryBudget): Promise<Registrations> {
  const [main, ...rest] = await listWorktrees(repo, budget);
  const root = await adminRoot(repo);
  const linked = await readAdmins(root);
  for (const e of rest) {
    const r = await registration(e.path, undefined, e.locked);
    const same = linked.find((x) => x.at === r.at);
    if (!same) linked.push(r);
    else if (e.locked !== undefined) same.locked ??= e.locked;
  }
  return { repo, root, main: main ? [await registration(main.path)] : [], linked };
}

/** 登録の置き場だけを読み直す。前に読んだあとの、ロックや追加、削除が分かる */
export async function refreshRegistrations(before: Registrations): Promise<Registrations> {
  return { ...before, linked: await readAdmins(before.root) };
}

/** worktree (親までを実体のパスにした場所) の .git が、このリポジトリの dir の登録を指しているか */
export async function checkLink(
  root: string,
  dir: string,
): Promise<{ kind: "ok"; admin: string } | { kind: "broken" | "foreign"; reason: string }> {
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
    if (isMissing(e) && !undecodable(admin)) {
      return { kind: "broken", reason: `.git の指す先がありません: ${admin}` };
    }
    return { kind: "foreign", reason: `.git の指す先を確かめられません: ${(e as Error).message}` };
  }
  const real = await realpath(admin);
  const back = path.dirname(real) === root ? await adminTarget(real) : undefined;
  if (back !== undefined && (await locate(back)) === dir) return { kind: "ok", admin: real };
  // 写したリポジトリで git worktree repair をすると、元の worktree の .git は、写しの側を指すように書き換わる
  return { kind: "foreign", reason: `.git が、この worktree のものではない登録を指しています: ${admin}` };
}

/** 実行の記録にある、worktree の持ち主と場所 */
export interface RecordedWorktree {
  runId: string;
  taskId: string;
  /** 記録にある場所 (絶対パス) */
  recorded: string;
  /** 記録にあるリポジトリ */
  recordedRepo: string;
}

/**
 * この実行のタスクの worktree を置く場所。記録の値はそのまま信じず、置き場 (.kantoku/worktrees) のすぐ下の、
 * この実行のディレクトリのすぐ下であることを確かめる。決められなければ、その理由を返す
 */
async function ownPlace(repo: string, w: RecordedWorktree): Promise<{ dir: string } | { reason: string }> {
  const place = worktreePath(repo, w.runId, w.taskId);
  const runDir = path.dirname(place);
  const top = path.join(repo, ".kantoku", "worktrees");
  const names = path.basename(runDir) === w.runId && path.basename(place) === w.taskId;
  if (path.dirname(runDir) !== top || !names) {
    return { reason: "記録にある実行かタスクの ID が、kantoku の付ける形ではありません" };
  }
  // 置き場までのリンクは利用者が移したもの。実行のディレクトリは kantoku が作るので、リンクなら中は別のもの
  const real = await locate(runDir);
  if (real === undefined) {
    return { reason: "置き場所を確かめられません（リンクの指す先がないか、読む権限がありません）" };
  }
  try {
    if ((await lstat(real)).isSymbolicLink()) {
      return { reason: "実行のディレクトリがシンボリックリンクです。指す先のものは消しません" };
    }
  } catch (e) {
    if (!isMissing(e)) return { reason: `置き場所を確かめられません: ${(e as Error).message}` };
  }
  return { dir: path.join(real, w.taskId) };
}

/** 記録にある worktree の様子を調べる。何も変えない */
export async function inspectWorktree(regs: Registrations, w: RecordedWorktree): Promise<WorktreeState> {
  const { repo } = regs;
  const all = [...regs.main, ...regs.linked];
  const place = await ownPlace(repo, w);
  if ("reason" in place) return { kind: "foreign", reason: place.reason };
  const { dir } = place;
  const recorded = await locate(w.recorded);
  const sameRepo = (await resolved(w.recordedRepo)) === (await resolved(repo));
  if (recorded !== dir || !sameRepo) {
    // リポジトリを移したか、写した。記録の場所には、元のリポジトリの worktree があるかもしれない
    const left: string[] = [];
    for (const p of new Set([recorded ?? w.recorded, dir])) {
      if ((await pathPresent(p)) || all.some((r) => r.at === p)) left.push(p);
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

  const own = regs.linked.filter((r) => r.at === dir);
  const locked = own.find((r) => r.locked !== undefined);
  if (locked?.locked !== undefined) {
    const { admin } = locked;
    return { kind: "locked", reason: locked.locked, ...(admin !== undefined ? { admin } : {}) };
  }
  if (own.length > 1) return { kind: "foreign", reason: "同じ場所の登録が、2 つ以上あります" };
  const entry = own[0];
  if (entry && entry.admin === undefined) return { kind: "foreign", reason: "worktree の登録を読めません" };
  const mine = entry ? { dir, path: entry.path, admin: entry.admin as string } : undefined;
  if (!exists) return mine ? { kind: "missing", ...mine } : { kind: "absent" };

  // 無視するファイルの置き場 (.worktrees など) に作った worktree は、変更の確認では見つからない
  for (const r of all) {
    if (r === entry || !(r.at === dir || r.at.startsWith(`${dir}${path.sep}`))) continue;
    if (!r.certain || (await pathPresent(r.at))) {
      return { kind: "foreign", reason: `中に、ほかの worktree があります: ${r.path}` };
    }
  }

  const link = await checkLink(regs.root, dir);
  if (link.kind === "foreign") return { kind: "foreign", reason: link.reason };
  if (!mine) {
    // 登録があるのに一覧に出ないのは、登録の中身が壊れているとき。ロックされているかも分からない
    if (link.kind === "ok") return { kind: "foreign", reason: "worktree の登録を読めません" };
    return { kind: "unregistered", dir };
  }
  return link.kind === "ok" ? { kind: "normal", ...mine } : { kind: "broken", ...mine, reason: link.reason };
}

/**
 * created を記録する前に落ちたタスクの、残ったブランチと worktree が、kantoku の作ったものか。何も変えない。
 * 確かめられないものは、すべて false にする (作っている間に、ほかの人が同じ名前のものを作ったのかもしれない)。
 *
 * - ブランチ: 作り始める前に記録した乱数の印が、reflog にある。kantoku は「同じ名前のブランチがないこと」を条件に、
 *   印を付けて作るので、印があるのは kantoku の作ったものだけ
 * - worktree: この実行の場所に登録があり、そのブランチをチェックアウトしている。kantoku の作ったブランチの worktree は、
 *   kantoku が git worktree add で作ったものと言える (Git は、空でない既存のディレクトリには作らない)
 * - 登録のないディレクトリは、ほかの人が置いたものかもしれないので false
 * - 何もなければ true (ブランチだけが残った)
 */
export async function madeByKantoku(
  regs: Registrations,
  w: RecordedWorktree,
  branch: string,
  mark: string,
): Promise<boolean> {
  try {
    const state = await inspectWorktree(regs, w);
    if (state.kind === "foreign" || state.kind === "unregistered") return false;
    if (!(await branchHasMark(regs.repo, branch, mark))) return false;
    if (state.kind === "absent") return true;
    if (state.admin === undefined) return false;
    const head = await git(regs.repo, [`--git-dir=${state.admin}`, "symbolic-ref", "--quiet", "HEAD"]);
    return head === `refs/heads/${branch}`;
  } catch {
    return false;
  }
}

/** 作ったばかりのブランチと worktree。commit は、ブランチを作ったコミット */
export interface NewWorktree {
  repo: string;
  worktree: string;
  branch: string;
  mark: string;
  commit: string;
  /** 作る前から、その場所にほかの人のものがあった (placeTaken)。Git はそこに worktree を作らない */
  taken: boolean;
}

/** 何もないか、空のディレクトリか (Git は、空のディレクトリには worktree を作る) */
async function vacant(p: string): Promise<boolean> {
  if (!(await pathPresent(p))) return true;
  return readdir(p).then(
    (names) => names.length === 0,
    () => false,
  );
}

const registeredAt = async (repo: string, at: string | undefined) =>
  (await readAdmins(await adminRoot(repo))).filter((r) => r.at === at);

/** worktree を作る場所に、すでに何かがあるか、登録があるか。確かめられなければ false (作れなかったときに、残ったものを広く疑う側) */
export async function placeTaken(repo: string, worktree: string): Promise<boolean> {
  try {
    return !(await vacant(worktree)) || (await registeredAt(repo, await locate(worktree))).length > 0;
  } catch {
    return false;
  }
}

/**
 * 作ったばかりのブランチを消す。残したら false。
 * post-checkout フックがコミットしていることがあるので、作ったときのコミットを指しているときだけ消す (確認と削除は Git が 1 度に行う)。
 * worktree が残っているか、ほかの worktree が使っていれば、HEAD を切り離してコミットした作業があるかもしれないので残す。
 * 作る前からあったもの (taken) は、kantoku の worktree ではないので、残っていてもブランチは消してよい
 */
export async function discardNewBranch(w: NewWorktree): Promise<boolean> {
  const { repo, worktree, branch, mark, commit, taken } = w;
  try {
    // 印のないブランチは、衝突した既存のもの。kantoku の残したものはない
    if (!(await branchHasMark(repo, branch, mark))) return true;
    const ref = `refs/heads/${branch}`;
    if (!taken) {
      const at = await locate(worktree);
      const { main, linked } = await readRegistrations(repo);
      if (at === undefined || [...main, ...linked].some((r) => r.at === at || !r.certain)) return false;
      if (!(await vacant(worktree))) return false;
    }
    if ((await listWorktrees(repo)).some((r) => r.branch === ref)) return false;
    await git(repo, ["update-ref", "-d", ref, commit]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 作ったばかりの worktree を消す。フックがコミットしたか、変更や途中の操作 (rebase など) を残していれば、消さずに false。
 * フックがもう消していれば true
 */
export async function discardNewWorktree(w: NewWorktree): Promise<boolean> {
  const { repo, worktree, commit } = w;
  try {
    const at = await locate(worktree);
    if (at === undefined) return false;
    const [own, ...others] = await registeredAt(repo, at);
    const present = await pathPresent(at);
    if (!own) return !present;
    const { admin } = own;
    if (others.length || admin === undefined) return false;
    const check = async () => {
      if ((await git(repo, [`--git-dir=${admin}`, "rev-parse", "HEAD"])) !== commit) throw new Error("HEAD");
      const state = { kind: present ? "normal" : "missing", dir: at, path: own.path, admin } as const;
      const lost = await lostWithRegistration(repo, state);
      if (lost) throw new Error(lost.kind);
    };
    await removeWorktree(repo, own.path, { check });
    return true;
  } catch {
    return false;
  }
}

/** worktree を消すと失う作業。登録 (admin) を消すだけでも失う */
export type LostWork =
  /** rebase などの途中。退避した変更 (autostash) や、残りの手順が、登録の中にしかない */
  | { kind: "in-progress"; what: string }
  /** submodule を使っている。そのリポジトリは登録の中にあり、そこにしかないコミットがあるかもしれない */
  | { kind: "submodule" }
  /** リポジトリのない submodule の場所に、無視していないファイルがある。git status にも出ず、git worktree remove も断らない */
  | { kind: "submodule-files"; path: string }
  /** どのブランチにもタグにもないコミット */
  | { kind: "stranded"; commit: string }
  /** ディレクトリはもうないが、索引にステージした変更がある */
  | { kind: "staged" };

/**
 * 途中の操作の印。git status は、途中でも変更なしと答えることがある (退避した変更、空の手順など)。
 * 二分探索 (bisect) では変更を失わないが、絞り込んだ記録を失うので、同じに扱う
 */
const IN_PROGRESS: readonly (readonly [string, string])[] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase か am"],
  ["MERGE_AUTOSTASH", "merge"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "cherry-pick か revert"],
  ["BISECT_LOG", "bisect"],
];

/** names の印のうち、登録 (admin) に残っている途中の操作の名前。なければ undefined */
export async function operationInProgress(
  admin: string,
  names: readonly string[] = IN_PROGRESS.map(([name]) => name),
): Promise<string | undefined> {
  for (const [name, what] of IN_PROGRESS) {
    if (names.includes(name) && (await pathPresent(path.join(admin, name)))) return what;
  }
  return undefined;
}

/**
 * worktree の登録を消すと失う作業。なければ undefined。確かめられなければ例外を投げる。
 * 安く確かめられるものだけなので、消す直前に毎回呼べる (コミットしていない変更は、git worktree remove が確かめる)
 */
export async function lostWithRegistration(
  repo: string,
  state: Extract<WorktreeState, { kind: "normal" | "missing" }>,
): Promise<LostWork | undefined> {
  const { admin } = state;
  const what = await operationInProgress(admin);
  if (what) return { kind: "in-progress", what };
  try {
    if ((await readdir(path.join(admin, "modules"))).length) return { kind: "submodule" };
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  if (state.kind === "normal") {
    const [filled] = await filledSubmodules(state.dir, worktreeEnv(state.dir, admin));
    if (filled !== undefined) return { kind: "submodule-files", path: filled };
  }
  const gitDir = `--git-dir=${admin}`;
  if (state.kind === "missing") {
    // 索引がないと、すべてのファイルを消す変更に見えるので、ステージした変更があるものとして残る
    const args = ["diff-index", "--cached", "--name-only", "--ignore-submodules=none", "HEAD", "--"];
    if (await git(repo, [gitDir, ...args])) return { kind: "staged" };
  }
  // --all は、ほかの worktree の HEAD (調べている HEAD も含む) を起点に入れるので使わない
  const refs = ["--branches", "--tags", "--remotes"];
  const commit = await git(repo, [gitDir, "rev-list", "-n", "1", "HEAD", "--not", ...refs]);
  return commit ? { kind: "stranded", commit } : undefined;
}

/**
 * 実行の記録にあるコミットが、どのブランチにもタグにもなければ true。もう消えているコミットは、失うものがないので false。
 * exclude のブランチは、数えない (このあと一緒に消すもの)
 */
export async function unreachableCommit(
  repo: string,
  commit: string,
  exclude: readonly string[] = [],
): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return false;
  const env = { GIT_GRAFT_FILE: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" };
  try {
    await git(repo, ["cat-file", "-e", commit], env);
  } catch (e) {
    if (e instanceof GitError && e.exitCode === 1) return false;
    throw e;
  }
  const refs = [...exclude.map((branch) => `--exclude=${branch}`), "--branches", "--tags", "--remotes"];
  return (await git(repo, ["rev-list", "-n", "1", commit, "--not", ...refs], env)) !== "";
}

/**
 * 無視されているディレクトリの中にある、別のリポジトリ (clone や、移した worktree)。なければ undefined。
 * git status は無視されているディレクトリの中を見ず、git worktree remove は確かめずに消す。
 * ディレクトリの一覧だけを読み、ファイルは 1 つずつ調べない。node_modules の中は、数が多く、作業を置く場所でもないので見ない。
 * 見つけたリポジトリでは git を動かさない。中の設定はエージェントが書けて、git status はそこにあるコマンドを実行しうる
 */
export async function nestedRepository(dir: string, ignoredDirs: string[]): Promise<string | undefined> {
  const queue = ignoredDirs.map((d) => path.join(dir, d));
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (path.basename(next) === "node_modules") continue;
    // 名前を読めないディレクトリの中は、確かめられない
    if (undecodable(next)) throw new Error(`読めない名前のディレクトリがあります: ${next}`);
    let entries: Dirent[];
    try {
      entries = await readdir(next, { withFileTypes: true });
    } catch (e) {
      if (isMissing(e)) continue;
      throw e;
    }
    if (entries.some((e) => e.name === ".git")) return next;
    for (const e of entries) if (e.isDirectory()) queue.push(path.join(next, e.name));
  }
  return undefined;
}
