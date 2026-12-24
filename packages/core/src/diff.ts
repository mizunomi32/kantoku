import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { readlinkSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { GitError, gitEnv } from "./git.ts";

/** 差分の大きさと時間の上限 */
export interface DiffLimits {
  /** 返すファイルの数 */
  files: number;
  /** 1 つのファイルで返す行数とバイト数 */
  fileLines: number;
  fileBytes: number;
  /** 1 行で返すバイト数 */
  lineBytes: number;
  /** 1 つのパスで返すバイト数 */
  pathBytes: number;
  /** 全体で返す行数と、応答の JSON でのバイト数 (ファイルごとの情報も含む) */
  totalLines: number;
  totalBytes: number;
  /** コミットの大きさ。超えたら比べない */
  commitBytes: number;
  /** 比べるために読むツリーの合計 */
  treeBytes: number;
  /** 変わったファイルとディレクトリの一覧の大きさ (1 件をパスの長さ + LIST_ENTRY_BYTES とした合計) */
  listBytes: number;
  /** これより大きいファイルは、中身を比べない */
  blobBytes: number;
  /** 中身も変わった名前の変更を探す、追加と削除の数 (git の -l)。積がこの 2 乗を超えると、git は探さない */
  renameFiles: number;
  /** 全体の時間 (ミリ秒) */
  timeMs: number;
}

export const DEFAULT_DIFF_LIMITS: DiffLimits = {
  files: 1000,
  fileLines: 5000,
  fileBytes: 512 * 1024,
  lineBytes: 2000,
  pathBytes: 4096,
  totalLines: 40_000,
  totalBytes: 2 * 1024 * 1024,
  commitBytes: 1024 * 1024,
  treeBytes: 32 * 1024 * 1024,
  listBytes: 16 * 1024 * 1024,
  blobBytes: 5 * 1024 * 1024,
  renameFiles: 500,
  timeMs: 15_000,
};

/**
 * 中身の差分のうち、返していないものがある理由。
 * - binary: バイナリ
 * - too-large: ファイルが大きすぎるので、比べていない
 * - file-limit: 1 つのファイルで返す上限に達した。lines に、そこまでがある
 * - total-limit: 全体で返す上限に達した。lines に、途中までがあることもある
 * - time: 時間の上限に達した。lines に、途中までがあることもある
 */
export type DiffOmission = "binary" | "too-large" | "file-limit" | "total-limit" | "time";

export interface DiffFile {
  /**
   * 表示用のパス。UTF-8 でないバイトは \xNN に、\ は \\ にする。制御文字は、そのまま入っていることがある。
   * 長すぎるものは途中で切り、省いた長さを末尾に書く
   */
  path: string;
  /** 名前が変わったときの、元のパス */
  oldPath?: string;
  /** type-changed は、ふつうのファイルがリンクになったなど */
  status: "added" | "deleted" | "modified" | "renamed" | "type-changed";
  /** Git のモード (100644、100755、120000 (リンク)、160000 (submodule))。追加では oldMode、削除では newMode がない */
  oldMode?: string;
  newMode?: string;
  /** バイト数。submodule にはない */
  oldSize?: number;
  newSize?: number;
  /** 行数。バイナリや、数えられなかったときはない */
  insertions?: number;
  deletions?: number;
  /** 差分の行。先頭の 1 文字が種類 (@ + - 空白 \)。中身が変わっていなければ空 */
  lines: string[];
  /** 途中で切った行。[lines の番号, 返していないバイト数] */
  cutLines?: [number, number][];
  omitted?: DiffOmission;
  /** file-limit のとき、返していない行数 */
  omittedLines?: number;
}

export interface CommitDiff {
  base: string;
  commit: string;
  files: DiffFile[];
  /** 変わったファイルの数。files より多ければ、残りは返していない */
  totalFiles: number;
  /** 一覧が大きすぎるか、時間が足りず、最後まで数えていない。totalFiles は、数えたところまでの数 */
  incompleteList?: true;
  /** 全体の行数。バイナリと uncounted の分は入らない。数えられなかったときはない */
  insertions?: number;
  deletions?: number;
  /** 大きすぎて行を数えていないファイルの数。あれば、本当の行数は insertions と deletions より多いことがある */
  uncounted?: number;
  /**
   * 名前の変更の探し方を減らしたので、削除と追加として出ているものがあるかもしれないとき。files に出していない分も含む。
   * - exact: 大きいファイルがあるので、中身が同じものだけを探した
   * - some: 削除と追加が多すぎるので、中身も変わったものは、一部しか探していない
   * - none: 変更が多すぎるか、時間が足りず、探していない
   */
  renames?: "exact" | "some" | "none";
}

/** コミットか、その中のファイルが、リポジトリにない (kantoku clean や git gc のあとなど) */
export class MissingCommitError extends Error {
  override name = "MissingCommitError";
}

/** コミットそのもの (メッセージなど) が大きすぎて、読めない */
export class OversizedCommitError extends Error {
  override name = "OversizedCommitError";
}

/** git の書かない形のツリーがある。git と違う読み方をして、上限をすり抜けられないように、比べずに断る */
export class OddTreeError extends Error {
  override name = "OddTreeError";
  constructor() {
    super("コミットの中に、git の書かない形のツリーがあるので、差分を作れません");
  }
}

const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GITLINK = "160000";
const LF = 10;
/** 一覧の 1 件が、パスのほかに使う大きさの見積もり */
const LIST_ENTRY_BYTES = 100;

/** 終わらせていない git と、消していない一時的な場所の後始末。daemon が途中で終わるときに呼ぶ */
const leftovers = new Set<() => void>();
process.on("exit", () => {
  // あとで足したもの (git) から片付ける。先に置き場を消すと、動いている git が使っている
  for (const clean of [...leftovers].reverse()) {
    try {
      clean();
    } catch {
      // ほかの片付けを続ける
    }
  }
});

/**
 * 2 つのコミットの差分を取る。大きさと時間には上限があり、超えた分は、理由を付けて省く。
 *
 * コミットの中身も、リポジトリの設定や .gitattributes も、エージェントが書けるものとして扱う。設定を 1 つずつ打ち消すと
 * 漏れるので、空の .git を一時的に作り、リポジトリからはオブジェクトだけを読む。これで、外部の差分コマンド、textconv、フィルター、
 * フック、fsmonitor、属性、置き換え (replace)、足りないオブジェクトの取り寄せのどれも効かない。worktree も submodule も読まない。
 * base と commit は、記録にある完全なハッシュ。違う形なら、git に渡さずに MissingCommitError にする
 */
export async function commitDiff(
  repo: string,
  base: string,
  commit: string,
  opts: { signal?: AbortSignal; limits?: Partial<DiffLimits> } = {},
): Promise<CommitDiff> {
  const limits = { ...DEFAULT_DIFF_LIMITS, ...opts.limits };
  if (!FULL_HASH.test(base) || !FULL_HASH.test(commit) || base.length !== commit.length) {
    throw new MissingCommitError("コミットの記録を読めません");
  }
  opts.signal?.throwIfAborted();
  const deadline = performance.now() + limits.timeMs;
  // これだけは、リポジトリの設定を読む。設定が FIFO を include していると終わらないので、同じ時間で止める
  const where = await readCapped(
    gitReader(repo, gitEnv(), deadline, opts.signal),
    ["rev-parse", "--git-common-dir"],
    64 * 1024,
  );
  if (where.ending !== "done") return { base, commit, files: [], totalFiles: 0, incompleteList: true };
  const common = path.resolve(repo, Buffer.from(where.text, "latin1").toString().replace(/\n$/, ""));
  const dir = await mkdtemp(path.join(tmpdir(), "kantoku-diff-"));
  const clean = () => rmSync(dir, { recursive: true, force: true });
  leftovers.add(clean);
  try {
    await writeEmptyGitDir(dir, base.length === 64, limits.blobBytes);
    const env = isolatedEnv(dir, path.join(common, "objects"));
    return await readDiff(gitReader(dir, env, deadline, opts.signal), base, commit, limits);
  } finally {
    await rm(dir, { recursive: true, force: true });
    leftovers.delete(clean);
  }
}

async function writeEmptyGitDir(dir: string, sha256: boolean, blobBytes: number): Promise<void> {
  await Promise.all([mkdir(path.join(dir, "refs")), mkdir(path.join(dir, "objects"))]);
  await writeFile(path.join(dir, "HEAD"), "ref: refs/heads/none\n");
  const config = [
    "[core]",
    `repositoryFormatVersion = ${sha256 ? 1 : 0}`,
    "bare = true",
    // 利用者の属性のファイル (~/.config/git/attributes)。設定を読まなくても、既定の場所は読まれる
    "attributesFile = /dev/null",
    "hooksPath = /dev/null",
    "commitGraph = false",
    // これより大きいファイルは、読み込まずに、バイナリとして扱わせる
    `bigFileThreshold = ${blobBytes}`,
    ...(sha256 ? ["[extensions]", "objectFormat = sha256"] : []),
  ];
  await writeFile(path.join(dir, "config"), `${config.join("\n")}\n`);
}

/** 終わりまで読んだか、受け取る側が止めたか、時間が足りなかったか */
type Ending = "done" | "stopped" | "time";
/** 届いた分を受け取る。false を返すと、git を止める */
type Receive = (chunk: Buffer) => boolean;
/** by は、この時刻 (performance.now()) までに止める。全体の期限のほうが早ければ、そちら */
type RunGit = (args: string[], receive: Receive, opts?: { input?: string; by?: number }) => Promise<Ending>;
type ReadGit = RunGit & { readonly deadline: number; readonly signal: AbortSignal | undefined };

/** 空の .git (dir) だけを見て、objects のオブジェクトを読む環境変数 */
function isolatedEnv(dir: string, objects: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // GIT_TRACE や GIT_EXTERNAL_DIFF なども引き継がない。GIT_EXEC_PATH は、git 自身の置き場
    if (!key.startsWith("GIT_") || key === "GIT_EXEC_PATH") env[key] = value;
  }
  return Object.assign(env, {
    LC_ALL: "C",
    LANGUAGE: "C",
    GIT_DIR: dir,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
}

/** 読むだけの git を動かす関数を作る。期限は、すべての呼び出しを合わせたもの */
function gitReader(cwd: string, env: NodeJS.ProcessEnv, deadline: number, signal?: AbortSignal): ReadGit {
  const run: RunGit = (args, receive, { input = "", by = deadline } = {}) =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const child = spawn("git", ["--no-pager", ...args], { cwd, env, stdio: "pipe" });
      let ending: Ending = "done";
      let failure: Error | undefined;
      let stderr = "";
      const stop = (reason: Ending) => {
        if (ending !== "done") return;
        ending = reason;
        // 読むだけなので、途中で止めても何も残らない。git は、ここでは子を作らない
        child.kill("SIGKILL");
        child.stdout.destroy();
      };
      const kill = () => child.kill("SIGKILL");
      leftovers.add(kill);
      try {
        // メモリーが足りなくなったら、daemon より先に git が止められるようにする (Linux だけ)。
        // ほかの PID 名前空間の /proc が見えていると、その番号は別のプロセスを指す
        if (child.pid !== undefined && readlinkSync("/proc/self") === String(process.pid))
          writeFileSync(`/proc/${child.pid}/oom_score_adj`, "1000");
      } catch {
        // できなくても、読むのには困らない
      }
      const timer = setTimeout(() => stop("time"), Math.max(0, Math.min(by, deadline) - performance.now()));
      const onAbort = () => stop("stopped");
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        if (ending !== "done") return;
        try {
          if (!receive(chunk)) stop("stopped");
        } catch (e) {
          failure = e as Error;
          stop("stopped");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString().slice(0, 4096);
      });
      // 読み終える前に git が終わったら、その失敗のほうを伝える
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      child.on("error", (cause) => {
        failure ??= new GitError(`git を起動できません: ${cause.message}`, { cause });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        leftovers.delete(kill);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) reject(signal.reason);
        else if (failure) reject(failure);
        else if (ending === "done" && code !== 0) {
          reject(
            new GitError(`git ${args[0]} が失敗しました: ${stderr.trim()}`, {
              stderr,
              ...(code !== null ? { exitCode: code } : {}),
            }),
          );
        } else resolve(ending);
      });
    });
  return Object.assign(run, { deadline, signal });
}

/** max バイトまで受け取る。text は latin1 (バイトをそのまま持つ) */
async function readCapped(run: ReadGit, args: string[], max: number, opts?: { input?: string; by?: number }) {
  const chunks: Buffer[] = [];
  let size = 0;
  const ending = await run(
    args,
    (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      return size <= max;
    },
    opts,
  );
  return { ending, text: Buffer.concat(chunks).toString("latin1") };
}

interface Change {
  path: string;
  oldPath?: string;
  status: DiffFile["status"];
  oldMode: string;
  newMode: string;
  oldId: string;
  newId: string;
}

const STATUS: Record<string, DiffFile["status"]> = {
  A: "added",
  D: "deleted",
  M: "modified",
  R: "renamed",
  T: "type-changed",
};

/** diff-tree --raw --numstat -z の出力を読む。途中で切れていれば、読めたところまで。パスは latin1 のまま */
function parseList(text: string) {
  const changes: Change[] = [];
  const counts: { insertions?: number; deletions?: number }[] = [];
  const fields = text.split("\0");
  // 最後の NUL のあとは、空か、途中で切れたもの
  const end = fields.length - 1;
  let at = 0;
  while (at < end) {
    const field = fields[at++] as string;
    const raw = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(field);
    if (raw) {
      const [, oldMode = "", newMode = "", oldId = "", newId = "", letter = ""] = raw;
      const status = STATUS[letter];
      if (!status) throw new Error(`git の差分の一覧に、知らない種類 ${letter} があります`);
      const oldPath = letter === "R" ? fields[at++] : undefined;
      if (at >= end) break;
      const name = fields[at++] as string;
      changes.push({
        path: name,
        ...(oldPath !== undefined ? { oldPath } : {}),
        status,
        ...{ oldMode, newMode, oldId, newId },
      });
      continue;
    }
    const numstat = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!numstat) throw new Error("git の差分の一覧を読めません");
    // 名前の変更では、このあとに元のパスと新しいパスが続く
    if (numstat[3] === "") at += 2;
    if (at > end) break;
    counts.push(numstat[1] === "-" ? {} : { insertions: Number(numstat[1]), deletions: Number(numstat[2]) });
  }
  return { changes, counts };
}

/** 空のファイル (SHA-1 と SHA-256) と、ファイルがないこと */
const EMPTY =
  /^(?:0+|e69de29bb2d1d6434b8b29ae775ad8c2e48c5391|473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813)$/;
/** 中身の差分があるか。名前やモードだけの変更と、空のファイルの追加や削除にはない */
const hasContent = (c: Change): boolean =>
  c.oldId !== c.newId && !(EMPTY.test(c.oldId) && EMPTY.test(c.newId));

/** 比べ方。一覧と中身で同じにして、同じ順に並ばせる */
const COMPARE = ["diff-tree", "-r", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];

async function readDiff(run: ReadGit, base: string, commit: string, limits: DiffLimits): Promise<CommitDiff> {
  const commits = [base, commit];
  const found = await objectSizes(run, commits);
  if (found.ending === "done" && commits.some((id) => found.objects.get(id)?.type !== "commit")) {
    throw new MissingCommitError("比べるコミットが、リポジトリにもうありません");
  }
  // git はコミットを丸ごと読み込む
  if (commits.some((id) => (found.objects.get(id)?.size ?? 0) > limits.commitBytes)) {
    throw new OversizedCommitError("コミットが大きすぎるので、差分を作れません");
  }
  // まず、中身を読まずに一覧だけを取る。下が時間切れになっても、何が変わったかは返せる。
  // 一覧が大きすぎるときは、ここで止めて、git には作らせない
  const quick =
    found.ending === "done"
      ? await walkTrees(run, base, commit, limits)
      : { changes: [], ending: found.ending };
  const plain = quick.changes;
  const blobs = plain.flatMap((c) => [
    ...(c.oldMode === GITLINK || c.status === "added" ? [] : [c.oldId]),
    ...(c.newMode === GITLINK || c.status === "deleted" ? [] : [c.newId]),
  ]);
  const { objects, ending: sized } =
    quick.ending === "done" ? await objectSizes(run, blobs) : { objects: new Map(), ending: quick.ending };
  if (blobs.some((id) => (objects.get(id)?.type ?? "blob") !== "blob")) throw new OddTreeError();
  if (sized === "done" && blobs.some((id) => !objects.has(id))) {
    throw new MissingCommitError("比べるコミットの中のファイルが、リポジトリにもうありません");
  }

  // 似ているものを探すには中身を読む。大きいファイルがあれば、同じ中身のものだけを名前の変更とみなす
  const big = blobs.some((id) => (objects.get(id)?.size ?? 0) > limits.blobBytes);
  const renames = [big ? "-M100%" : "-M50%", `-l${limits.renameFiles}`, "--no-rename-empty"];
  let compare = [...COMPARE, ...renames];
  const readFull = (by: number) =>
    readCapped(
      run,
      [...compare, "--raw", "--numstat", "-z", "--no-abbrev", "--end-of-options", ...commits],
      3 * limits.listBytes,
      { by },
    );
  let limited: CommitDiff["renames"] = big ? "exact" : undefined;
  let full: Awaited<ReturnType<typeof readFull>> | undefined;
  if (sized === "done") {
    // 名前の変更を探すのに時間がかかりすぎたら、探さずにやり直す
    const now = performance.now();
    full = await readFull(now + (run.deadline - now) / 2);
    if (full.ending === "time") {
      compare = [...COMPARE, "--no-renames"];
      limited = "none";
      full = await readFull(run.deadline);
    }
  }
  const list = full?.ending === "done" ? parseList(full.text) : undefined;
  const changes = list?.changes ?? plain;
  const files: DiffFile[] = [];
  // 応答の大きさ。ファイルごとの情報だけで半分を使ったら、残りのファイルは数だけを返す
  let filesCost = 0;
  for (const [i, change] of changes.slice(0, limits.files).entries()) {
    const { oldPath, status, oldMode, newMode, oldId, newId } = change;
    const oldSize = status === "added" ? undefined : objects.get(oldId)?.size;
    const newSize = status === "deleted" ? undefined : objects.get(newId)?.size;
    const file: DiffFile = {
      path: showPath(change.path, limits.pathBytes),
      ...(oldPath !== undefined ? { oldPath: showPath(oldPath, limits.pathBytes) } : {}),
      status,
      ...(status !== "added" ? { oldMode } : {}),
      ...(status !== "deleted" ? { newMode } : {}),
      ...(oldSize !== undefined ? { oldSize } : {}),
      ...(newSize !== undefined ? { newSize } : {}),
      ...list?.counts[i],
      lines: [],
      ...(list && list.counts[i]?.insertions === undefined ? { omitted: "binary" as const } : {}),
    };
    filesCost += jsonBytes(file) + OMISSION_BYTES;
    if (filesCost > limits.totalBytes / 2) break;
    files.push(file);
  }
  if (list) {
    const patch = new PatchReader(changes, files, limits, filesCost);
    const ending = await run(
      [
        ...compare,
        ...["-p", "-U3", "--full-index", "--no-color", "--submodule=short", "--end-of-options"],
        ...commits,
      ],
      (chunk) => patch.receive(chunk),
    );
    patch.finish(ending);
  } else {
    const reason = [quick.ending, sized, full?.ending].includes("time") ? "time" : "total-limit";
    files.forEach((file, i) => {
      if (hasContent(changes[i] as Change)) file.omitted = reason;
    });
  }
  for (const file of files) {
    if (file.omitted === "binary" && Math.max(file.oldSize ?? 0, file.newSize ?? 0) > limits.blobBytes) {
      file.omitted = "too-large";
    }
  }
  const isBig = (id: string) => (objects.get(id)?.size ?? 0) > limits.blobBytes;
  const uncounted = changes.filter(
    (c, i) => list?.counts[i]?.insertions === undefined && (isBig(c.oldId) || isBig(c.newId)),
  ).length;
  // 名前の変更になりえた、残りの削除と追加
  const left = (status: DiffFile["status"]) =>
    changes.filter((c) => c.status === status && hasContent(c)).length;
  const missed = left("deleted") * left("added");
  // git も同じ数え方で、探すのをやめる
  if (missed > limits.renameFiles ** 2) limited ??= "some";
  if (!list) limited = "none";
  // 一覧が途中までなら、残りにあるかもしれない
  const mayMiss = missed > 0 || (quick.ending !== "done" && changes.length > 0);
  const sum = (key: "insertions" | "deletions") => list?.counts.reduce((n, c) => n + (c[key] ?? 0), 0);
  return {
    base,
    commit,
    files,
    totalFiles: changes.length,
    ...(quick.ending !== "done" ? { incompleteList: true as const } : {}),
    ...(list ? { insertions: sum("insertions") ?? 0, deletions: sum("deletions") ?? 0 } : {}),
    ...(list && uncounted ? { uncounted } : {}),
    ...(limited && mayMiss ? { renames: limited } : {}),
  };
}

/** オブジェクトの種類と大きさ。ないものは入らない */
async function objectSizes(run: ReadGit, ids: string[]) {
  const objects = new Map<string, { type: string; size: number }>();
  const wanted = [...new Set(ids)];
  if (!wanted.length) return { objects, ending: "done" as Ending };
  const { text, ending } = await readCapped(
    run,
    ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
    Number.POSITIVE_INFINITY,
    { input: wanted.map((id) => `${id}\n`).join("") },
  );
  for (const [, id = "", type = "", size] of text.matchAll(/^([0-9a-f]+) (\w+) (\d+)$/gm)) {
    objects.set(id, { type, size: Number(size) });
  }
  return { objects, ending };
}

/** ツリーの 1 件。mode は、git が差分で使う形にそろえてある */
interface TreeEntry {
  /** latin1 のまま */
  name: string;
  /** ディレクトリなら undefined */
  mode: string | undefined;
  id: string;
}

/** git がツリーに書くモードと、差分で使う形。ディレクトリは undefined。100664 は昔の git が、040000 は昔のほかの道具が書いた */
const TREE_MODES: ReadonlyMap<string, string | undefined> = new Map([
  ["40000", undefined],
  ["040000", undefined],
  ["100644", "100644"],
  ["100664", "100644"],
  ["100755", "100755"],
  ["120000", "120000"],
  ["160000", GITLINK],
]);

/** 並べる順。git は、ディレクトリの名前の後ろに / を付けたバイト列の順に並べる */
const treeKey = (e: TreeEntry) => (e.mode === undefined ? `${e.name}/` : e.name);

/** ツリーの中身を順に読む。git が書かない形 (並びの違い、重なりも) なら OddTreeError */
function* treeEntries(tree: Buffer, idBytes: number): Generator<TreeEntry, undefined> {
  let at = 0;
  let last = "";
  while (at < tree.length) {
    const mode = tree.toString("latin1", at, at + 7).split(" ", 1)[0] as string;
    const start = at + mode.length + 1;
    const nul = tree.indexOf(0, start);
    const end = nul + 1 + idBytes;
    if (!TREE_MODES.has(mode) || nul <= start || end > tree.length) throw new OddTreeError();
    const entry: TreeEntry = {
      name: tree.toString("latin1", start, nul),
      mode: TREE_MODES.get(mode),
      id: tree.toString("hex", nul + 1, end),
    };
    const key = treeKey(entry);
    if (entry.name.includes("/") || key <= last || /^0+$/.test(entry.id)) throw new OddTreeError();
    last = key;
    yield entry;
    at = end;
  }
}

/** ツリーの深さの上限。git にも上限があり、超えると失敗する (2048) */
const MAX_TREE_DEPTH = 1000;
/** これだけ比べるたびに、ほかの処理に譲り、期限と中断を確かめる */
const ENTRIES_PER_TURN = 2000;

/**
 * 2 つのコミットのツリーを上から順に比べ、変わったファイルの一覧を作る (名前の変更は探さない)。
 * git diff-tree は、一覧を全部作ってから出すので、同じツリーを何重にも入れ子にした小さなコミットで、何 GB も使う。
 * ここでは、違うところだけを 1 段ずつ読み、一覧の大きさと、読む量が上限に達したら止める
 */
async function walkTrees(run: ReadGit, base: string, commit: string, limits: DiffLimits) {
  const none = "0".repeat(base.length);
  const changes: Change[] = [];
  let listed = 0;
  let read = 0;
  let steps = 0;
  const finish = (ending: Ending) => ({
    changes: changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    ending,
  });
  const roots = await readCapped(run, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], 4096, {
    input: `${base}^{tree}\n${commit}^{tree}\n`,
  });
  if (roots.ending !== "done") return finish(roots.ending);
  const [oldRoot, newRoot] = [...roots.text.matchAll(/^([0-9a-f]+) tree$/gm)].map((m) => m[1]);
  if (oldRoot === undefined || newRoot === undefined) {
    throw new MissingCommitError("比べるコミットの中のツリーが、リポジトリにもうありません");
  }
  /** 比べるツリーの組。ない側は undefined */
  let level: { dir: string; oldId?: string | undefined; newId?: string | undefined }[] =
    oldRoot === newRoot ? [] : [{ dir: "", oldId: oldRoot, newId: newRoot }];
  for (let depth = 0; level.length; depth++) {
    if (depth >= MAX_TREE_DEPTH) return finish("stopped");
    const ids = [...new Set(level.flatMap((p) => [p.oldId, p.newId]).filter((id) => id !== undefined))];
    const sizes = await objectSizes(run, ids);
    if (sizes.ending !== "done") return finish(sizes.ending);
    for (const id of ids) {
      const object = sizes.objects.get(id);
      if (!object) throw new MissingCommitError("比べるコミットの中のツリーが、リポジトリにもうありません");
      if (object.type !== "tree") throw new OddTreeError();
    }
    // 同じツリーでも、組ごとに読み比べる
    for (const { oldId, newId } of level) {
      for (const id of [oldId, newId]) read += (id && sizes.objects.get(id)?.size) || 0;
    }
    if (read > limits.treeBytes) return finish("stopped");
    const trees = await readTrees(run, ids);
    if (!trees) return finish("time");
    const next: typeof level = [];
    for (const { dir, oldId, newId } of level) {
      const entries = (id: string | undefined) =>
        treeEntries((id && trees.get(id)) || Buffer.alloc(0), base.length / 2);
      const olds = entries(oldId);
      const news = entries(newId);
      let a = olds.next().value;
      let b = news.next().value;
      while (a || b) {
        if (++steps % ENTRIES_PER_TURN === 0) {
          await nextTurn();
          run.signal?.throwIfAborted();
          if (performance.now() > run.deadline) return finish("time");
        }
        const order = !a ? 1 : !b ? -1 : treeKey(a) < treeKey(b) ? -1 : treeKey(a) > treeKey(b) ? 1 : 0;
        const before = order <= 0 ? a : undefined;
        const after = order >= 0 ? b : undefined;
        if (before) a = olds.next().value;
        if (after) b = news.next().value;
        if (before?.id === after?.id && before?.mode === after?.mode) continue;
        const either = (before ?? after) as TreeEntry;
        const name = dir + either.name;
        listed += name.length + LIST_ENTRY_BYTES;
        if (listed > limits.listBytes) return finish("stopped");
        if (either.mode === undefined) {
          next.push({ dir: `${name}/`, oldId: before?.id, newId: after?.id });
          continue;
        }
        const type = (mode: string | undefined) => mode?.slice(0, 3);
        changes.push({
          path: name,
          status: !before
            ? "added"
            : !after
              ? "deleted"
              : type(before.mode) === type(after.mode)
                ? "modified"
                : "type-changed",
          oldMode: before?.mode ?? "000000",
          newMode: after?.mode ?? "000000",
          oldId: before?.id ?? none,
          newId: after?.id ?? none,
        });
      }
    }
    level = next;
  }
  return finish("done");
}

/** ツリーの中身。大きさは、呼ぶ前に確かめておく。時間が足りなければ undefined */
async function readTrees(run: ReadGit, ids: string[]): Promise<Map<string, Buffer> | undefined> {
  const chunks: Buffer[] = [];
  const ending = await run(["cat-file", "--batch"], (chunk) => chunks.push(chunk) > 0, {
    input: ids.map((id) => `${id}\n`).join(""),
  });
  if (ending !== "done") return undefined;
  const all = Buffer.concat(chunks);
  const trees = new Map<string, Buffer>();
  let at = 0;
  for (const id of ids) {
    const newline = all.indexOf(LF, at);
    const [, size] = / tree (\d+)$/.exec(all.toString("latin1", at, Math.max(at, newline))) ?? [];
    if (size === undefined) throw new GitError("ツリーを読めません");
    const end = newline + 1 + Number(size);
    trees.set(id, all.subarray(newline + 1, end));
    at = end + 1;
  }
  return trees;
}

/** 応答の JSON の中での大きさ */
const jsonBytes = (value: string | DiffFile): number => Buffer.byteLength(JSON.stringify(value)) + 1;
/** あとで足すかもしれない omitted・omittedLines・cutLines の項目名と値、cutLines の 1 件の大きさ (多めに見る) */
const OMISSION_BYTES = 80;
const CUT_LINE_BYTES = 24;

/** パスを表示用の文字列にする。\ も \\ にして、\xNN と書かれた名前と、そのバイトの入った名前を区別できるようにする */
function showPath(latin1: string, max: number): string {
  const bytes = Buffer.from(latin1.slice(0, max + 1).replaceAll("\\", "\\\\"), "latin1");
  if (latin1.length <= max) return show(bytes);
  return `${show(wholeCharacters(bytes.subarray(0, max)))}…（全体は ${latin1.length} バイト）`;
}

/** 表示用の文字列にする。UTF-8 でなければ、ASCII でないバイトを \xNN にする (違うバイトが、同じ文字に見えないように) */
function show(bytes: Buffer): string {
  if (isUtf8(bytes)) return bytes.toString();
  return bytes
    .toString("latin1")
    .replace(/[\x80-\xff]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** 末尾で途中まで切れた UTF-8 の文字を除く */
function wholeCharacters(bytes: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back] as number;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? bytes.subarray(0, bytes.length - back) : bytes;
  }
  return bytes;
}

/**
 * diff-tree -p の出力を、届いた順に読んで files に入れる。行も全体も、上限より多くは持たない。
 * 中身の行は必ず + - 空白 \ のどれかで始まり、改行の入ったパスは、git が見出しで引用符に入れて \n と書くので、
 * 「diff --git 」で始まる行は、必ず次のファイルの始まり
 */
class PatchReader {
  readonly #changes: Change[];
  readonly #files: DiffFile[];
  readonly #limits: DiffLimits;
  /** 読んでいる行の、持っている分と、その全体の長さ */
  #line: Buffer[] = [];
  #kept = 0;
  #length = 0;
  #file = -1;
  /** 種類が変わったファイルは、削除と追加の 2 つに分かれて届く */
  #sections = 0;
  #inBody = false;
  #fileBytes = 0;
  #totalLines = 0;
  #totalBytes = 0;
  #full = false;

  constructor(changes: Change[], files: DiffFile[], limits: DiffLimits, usedBytes: number) {
    this.#changes = changes;
    this.#files = files;
    this.#limits = limits;
    this.#totalBytes = usedBytes;
  }

  /** もう受け取るものがなければ false */
  receive(chunk: Buffer): boolean {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(LF, from);
      const to = newline < 0 ? chunk.length : newline;
      // 見出しの行は、index の行 (ハッシュが 2 つ) が入るだけあればよい
      const room = Math.max(this.#limits.lineBytes + 1, 200) - this.#kept;
      if (room > 0 && to > from) {
        const part = chunk.subarray(from, Math.min(to, from + room));
        // 届いた大きな塊を、短い行のために持ち続けない
        this.#line.push(Buffer.from(part));
        this.#kept += part.length;
      }
      this.#length += to - from;
      if (newline < 0) return true;
      const line = Buffer.concat(this.#line);
      const length = this.#length;
      this.#line = [];
      this.#kept = 0;
      this.#length = 0;
      if (!this.#take(line, length)) return false;
      from = newline + 1;
    }
    return true;
  }

  finish(ending: Ending): void {
    if (ending === "done") {
      if (this.#file + 1 !== this.#files.length)
        throw new Error("git の差分に、一覧にあるファイルがありません");
      return;
    }
    if (ending === "stopped" && !this.#full) return;
    // 読んでいた途中のファイルと、まだ届いていないファイル
    const omitted = ending === "time" ? "time" : "total-limit";
    for (let i = Math.max(this.#file, 0); i < this.#files.length; i++) {
      if (hasContent(this.#changes[i] as Change)) (this.#files[i] as DiffFile).omitted ??= omitted;
    }
  }

  #take(line: Buffer, length: number): boolean {
    if (line[0] === 0x64 && line.subarray(0, 11).toString("latin1") === "diff --git ") return this.#next();
    const file = this.#files[this.#file];
    if (!file) throw new Error("git の差分を読めません");
    if (!this.#inBody) {
      const head = line.subarray(0, 200).toString("latin1");
      if (head.startsWith("@@ ")) this.#inBody = true;
      else {
        this.#header(head);
        return true;
      }
    }
    const { lineBytes, fileLines, fileBytes, totalLines, totalBytes } = this.#limits;
    if (file.omitted === "file-limit") {
      file.omittedLines = (file.omittedLines ?? 0) + 1;
      return true;
    }
    // 先頭の種類の 1 文字は、行の長さに数えない
    let shown = line.subarray(0, lineBytes + 1);
    // @@ の後ろの、関数の名前などは、Git が決まった長さで切る
    if (shown.length < length || line[0] === 0x40) shown = wholeCharacters(shown);
    const text = show(shown);
    const cost = jsonBytes(text);
    if (this.#totalLines >= totalLines || this.#totalBytes + cost > totalBytes) {
      this.#full = true;
      return false;
    }
    if (file.lines.length >= fileLines || this.#fileBytes + shown.length > fileBytes) {
      file.omitted = "file-limit";
      file.omittedLines = 1;
      return true;
    }
    if (length > lineBytes + 1) {
      this.#totalBytes += CUT_LINE_BYTES;
      file.cutLines ??= [];
      file.cutLines.push([file.lines.length, length - shown.length]);
    }
    file.lines.push(text);
    this.#fileBytes += shown.length;
    this.#totalLines++;
    this.#totalBytes += cost;
    return true;
  }

  /** 次のファイルに進む。返す数に達していれば false */
  #next(): boolean {
    this.#inBody = false;
    if (this.#changes[this.#file]?.status === "type-changed" && this.#sections === 1) {
      this.#sections = 2;
      return true;
    }
    if (this.#file + 1 >= this.#files.length) return false;
    this.#file++;
    this.#sections = 1;
    this.#fileBytes = 0;
    return true;
  }

  /** 見出しの行。一覧のファイルと食い違えば、別のファイルの中身を見せてしまうので、失敗にする */
  #header(line: string): void {
    const [, oldId, newId] = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line) ?? [];
    if (oldId === undefined || newId === undefined) return;
    const change = this.#changes[this.#file] as Change;
    const none = "0".repeat(oldId.length);
    const expected =
      change.status !== "type-changed"
        ? [change.oldId, change.newId]
        : this.#sections === 1
          ? [change.oldId, none]
          : [none, change.newId];
    if (oldId !== expected[0] || newId !== expected[1])
      throw new Error("git の差分が、一覧と食い違っています");
  }
}
