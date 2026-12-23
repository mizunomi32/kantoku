import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  commitAll,
  type DiffStat,
  diffStat,
  dirtySubmodules,
  GitError,
  git,
  KANTOKU_CONFIG,
  resolveCommit,
  UnresolvedConflictError,
  worktreeEnv,
} from "./git.ts";
import {
  adminRoot,
  checkLink,
  isMissing,
  listWorktrees,
  operationInProgress,
  pathPresent,
} from "./worktree.ts";

/** 作業を残した結果。git が失敗しても例外にせず、problem に理由を入れる */
export interface SavedWork {
  /** 作業のあるコミット。problem がなければ、タスクのブランチの先頭。分からなければ undefined */
  commit?: string | undefined;
  /** commit までの差分。数え直せなければ、前に数えたもの */
  diff?: DiffStat;
  /** コミットか集計に失敗したか、作業がタスクのブランチに入っていないときの理由 */
  problem?: string;
  /** 競合の印が残っていてコミットしなかったときの、その説明 (problem にも入っている)。競合は worktree にそのまま残っている */
  conflict?: string;
}

/** 作業がタスクのブランチに入っていない。work は、いま分かっている、作業のあるコミット */
class MisplacedWorkError extends Error {
  override name = "MisplacedWorkError";
  /** null なら、どのコミットか分からない (undefined なら、worktree の HEAD とブランチから決める) */
  readonly work: string | null | undefined;
  constructor(message: string, work: string | null | undefined) {
    super(message);
    this.work = work;
  }
}

const NO_COMMIT = /^0+$/;
const short = (commit: string) => commit.slice(0, 12);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** ファイルの中身。なければ undefined。ほかの Git が消すことがあるので、あるかを先に確かめず、直接読む */
async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

/** ancestor が commit と同じか、その祖先か。git replace や .git/info/grafts で差し替えた履歴は信じない */
async function contains(repo: string, commit: string, ancestor: string): Promise<boolean> {
  try {
    await git(repo, ["--no-replace-objects", "merge-base", "--is-ancestor", ancestor, commit], {
      GIT_GRAFT_FILE: "/dev/null",
    });
    return true;
  } catch (e) {
    if (e instanceof GitError && e.exitCode === 1) return false;
    throw e;
  }
}

/**
 * タスクの worktree と、その作業を置くブランチ。
 * エージェントと検証は worktree で何でもできるので、終わったときに HEAD がタスクのブランチにあるとは限らない。
 * 作業を残すたびに (エージェントのあとと、検証のあと)、作業がブランチに入っていることを確かめる。
 *
 * 動かすのはタスクのブランチだけで、前に進めるだけにする (いまの先頭を含むコミットへ。確かめてからほかの操作が
 * 動かしていたら、git update-ref の比較で失敗させる)。進められなければ何も動かさず、作業のある場所を理由に書く
 */
export class TaskBranch {
  private readonly repo: string;
  private readonly worktree: string;
  private readonly branch: string;
  private readonly baseCommit: string;
  /** worktree の登録 (.git/worktrees/<名前>) */
  private readonly gitDir: string;
  /** worktree で動かす git に渡す、場所の指定 */
  private readonly env: NodeJS.ProcessEnv;
  /** 最後に確かめた、ブランチの先頭。まだなければ undefined (ベースは、このタスクの作業ではない) */
  private known: string | undefined;

  private constructor(repo: string, worktree: string, branch: string, baseCommit: string, gitDir: string) {
    this.repo = repo;
    this.worktree = worktree;
    this.branch = branch;
    this.baseCommit = baseCommit;
    this.gitDir = gitDir;
    this.env = worktreeEnv(worktree, gitDir);
  }

  /** baseCommit から作ったばかりの worktree を受け持つ。エージェントを動かす前に呼ぶ */
  static async open(repo: string, worktree: string, branch: string, baseCommit: string): Promise<TaskBranch> {
    // git に worktree の中から探させない (作ったときのフックが .git を消していると、利用者のリポジトリが見つかる)
    const real = await realpath(worktree);
    const link = await checkLink(await adminRoot(repo), real);
    if (link.kind !== "ok") throw new Error(`作った worktree を使えません: ${link.reason}`);
    return new TaskBranch(repo, real, branch, baseCommit, link.admin);
  }

  /** worktree で git を動かす。場所はいつも決めて渡し、cwd からは探させない */
  private git(...args: string[]): Promise<string> {
    return git(this.worktree, args, this.env);
  }

  private get ref(): string {
    return `refs/heads/${this.branch}`;
  }

  /**
   * コミットしていない変更をコミットし、作業がタスクのブランチに入っていることを確かめて、差分を数える。
   * must を渡すと、そのコミットがブランチに残っていることも確かめる (検証が、エージェントの作業を外していないか)。
   * コミットと集計は別々に失敗し、集計に失敗したときだけ previous を使う
   */
  async save(message: string, opts: { must?: string; previous?: DiffStat } = {}): Promise<SavedWork> {
    let commit: string | undefined;
    let diff = opts.previous;
    const problems: string[] = [];
    let conflict: string | undefined;
    try {
      commit = await this.commit(message, opts.must);
    } catch (e) {
      const misplaced = e instanceof MisplacedWorkError;
      if (e instanceof UnresolvedConflictError) conflict = e.message;
      problems.push(misplaced ? e.message : `変更のコミットに失敗しました: ${messageOf(e)}`);
      const work = misplaced ? e.work : undefined;
      const tip = await this.tip().catch(() => undefined);
      const head = await this.head();
      // ベースのコミットは、このタスクの作業ではない
      const own = (c: string | null | undefined) => (c === null || c === this.baseCommit ? undefined : c);
      const must = own(opts.must);
      // HEAD もブランチもベースのままと分かっているなら、前に確かめたコミット (known) は、エージェントが捨てたもの。
      // 登録がなくなっていれば、ブランチのない HEAD にコミットしていたかもしれないので、作業がないとは言えない
      const none = head === this.baseCommit && tip === this.baseCommit;
      commit = work === undefined ? (own(head) ?? own(tip) ?? (none ? undefined : this.known)) : own(work);
      if (none && work === undefined) diff = undefined;
      if (work === undefined) {
        const unusable = misplaced || head === undefined;
        if (commit === undefined) {
          const nothing = must
            ? `コミット ${short(must)} までの作業は、タスクのブランチ ${this.branch} から外れています`
            : "タスクのブランチにコミットした作業はありません";
          problems.push(none ? nothing : "作業のあるコミットを特定できません");
        } else if (unusable) {
          // worktree か登録がなくなったか、替わっている。コミットした分が残っている場所を伝える
          const onBranch = tip && (await contains(this.repo, tip, commit).catch(() => false));
          const where = onBranch ? `タスクのブランチ ${this.branch}` : "リポジトリ";
          problems.push(`コミット ${short(commit)} までの作業は、${where} に残っています`);
        }
        if (
          (unusable || commit === undefined || conflict) &&
          (await pathPresent(this.worktree).catch(() => true))
        ) {
          problems.push(`コミットしていない変更があれば、worktree ${this.worktree} に残っています`);
        }
      } else if (work === null) {
        problems.push("作業のあるコミットを特定できません");
      }
      // 検証が HEAD をほかの所へ移しただけなら、HEAD にあるのはエージェントの作業ではない
      if (must && !(commit && (await contains(this.repo, commit, must).catch(() => false)))) commit = must;
    }
    try {
      const [first, ...others] = await dirtySubmodules(this.worktree, this.env);
      if (first !== undefined) {
        const which = others.length ? `${first} など ${others.length + 1} 件` : first;
        problems.push(
          `submodule (${which}) の中に、コミットしていない変更が残っています。タスクのブランチには入っていないので、worktree ${this.worktree} で確かめてください`,
        );
      }
    } catch (e) {
      // worktree を使えないときは、その理由をもう伝えている
      if (!problems.length) problems.push(`残った変更を確かめられませんでした: ${messageOf(e)}`);
    }
    if (commit !== undefined) {
      const work = commit;
      try {
        // worktree を使えなければリポジトリで数える (コミットは共有している)
        diff = await diffStat(this.worktree, this.baseCommit, work, this.env).catch(() =>
          diffStat(this.repo, this.baseCommit, work),
        );
      } catch (e) {
        problems.push(`差分の集計に失敗しました: ${messageOf(e)}`);
      }
    }
    return {
      commit,
      ...(diff ? { diff } : {}),
      ...(problems.length ? { problem: problems.join("。") } : {}),
      ...(conflict ? { conflict } : {}),
    };
  }

  /** worktree の HEAD のコミット。なければ (まだコミットのないブランチなど) undefined */
  async head(): Promise<string | undefined> {
    try {
      // 登録がリンクに替わっていたら、指す先はほかの worktree か、元の作業ツリーのもの
      if ((await realpath(this.gitDir)) !== this.gitDir) return undefined;
      // worktree のディレクトリがなくても読めるよう、リポジトリで動かす
      return await git(this.repo, [`--git-dir=${this.gitDir}`, "rev-parse", "--verify", "HEAD^{commit}"]);
    } catch {
      return undefined;
    }
  }

  /** commit がタスクのブランチに入っているか。ブランチがないか、別名にされているか、確かめられなければ false */
  async holds(commit: string): Promise<boolean> {
    try {
      const tip = await this.tip();
      return tip !== undefined && (await contains(this.repo, tip, commit));
    } catch {
      return false;
    }
  }

  /** HEAD の指すブランチ (refs/heads/ から始まる)。どのブランチも指していなければ undefined */
  private async headRef(): Promise<string | undefined> {
    try {
      return await this.git("symbolic-ref", "-q", "HEAD");
    } catch (e) {
      if (e instanceof GitError && e.exitCode === 1) return undefined;
      throw e;
    }
  }

  /** タスクのブランチの先頭。なければ undefined */
  private async tip(): Promise<string | undefined> {
    const format = "--format=%(refname) %(objectname) %(symref)";
    for (const line of (await git(this.repo, ["for-each-ref", format, this.ref])).split("\n")) {
      const [name, commit, target] = line.split(" ");
      if (name !== this.ref) continue;
      // ほかのブランチの別名にされていると、コミットしたときに、そのブランチが動いてしまう
      if (target) {
        // HEAD が別名か、その指す先を指していれば、HEAD からは別名の先のコミットが読める。作業は reflog でしか分からない
        const on = await this.headRef();
        const work = on === this.ref || on === target ? await this.lastHead() : await this.head();
        throw new MisplacedWorkError(
          `タスクのブランチ ${this.branch} が ${target} の別名 (symbolic ref) に変えられているため、変更をコミットしていません。${work ? `worktree の最後のコミットは ${short(work)} です` : `worktree は ${this.worktree} です`}`,
          work ?? null,
        );
      }
      return commit;
    }
    return undefined;
  }

  /**
   * worktree と登録が、作ったときのままか確かめる。git には場所を決めて渡すので、なくなっていても利用者のリポジトリは
   * 見つからない。ここでは、リンクなどで利用者のものに替わっていないことと、次に動かすエージェントや検証が
   * 中で git を使えることを確かめる (.git がなければ、そこでの git は利用者のリポジトリを動かしてしまう)
   */
  private async checkIdentity(): Promise<void> {
    const fail = (reason: string): never => {
      throw new MisplacedWorkError(
        `worktree ${this.worktree} を使えないため、変更をコミットしていません (${reason})`,
        undefined,
      );
    };
    const real = await realpath(this.worktree).catch((e) => fail(`開けません: ${messageOf(e)}`));
    if (real !== this.worktree) fail(`${real} へのリンクに替わっています`);
    const link = await checkLink(path.dirname(this.gitDir), this.worktree);
    if (link.kind !== "ok") return fail(link.reason);
    if (link.admin !== this.gitDir) fail(`.git が、別の登録を指しています: ${link.admin}`);
    for (const name of ["HEAD", "index"]) {
      const file = path.join(this.gitDir, name);
      const linked = await lstat(file).then(
        (st) => st.isSymbolicLink(),
        (e) => !isMissing(e),
      );
      if (linked) fail(`登録の中の ${name} が、ほかのファイルへのリンクに替わっています`);
    }
  }

  /**
   * タスクのブランチを使っている、ほかの worktree。なければ undefined。
   * チェックアウトしているものに加えて、rebase や bisect の途中のものも数える (終えるとブランチに戻る)
   */
  private async otherUser(): Promise<string | undefined> {
    for (const e of await listWorktrees(this.repo)) {
      if (e.branch !== this.ref) continue;
      if ((await realpath(e.path).catch(() => undefined)) !== this.worktree) return e.path;
    }
    const root = path.dirname(this.gitDir);
    // どの登録も、ほかの Git が同時に消すことがある。なくなっていれば、もう使っていない
    const names = await readdir(root).catch((e) => {
      if (isMissing(e)) return [];
      throw e;
    });
    for (const dir of [path.dirname(root), ...names.map((n) => path.join(root, n))]) {
      if (dir === this.gitDir) continue;
      for (const [file, name] of [
        ["rebase-merge/head-name", this.ref],
        ["rebase-merge/update-refs", this.ref],
        ["rebase-apply/head-name", this.ref],
        ["BISECT_START", this.branch],
      ] as const) {
        const text = await readIfPresent(path.join(dir, file));
        if (text?.split(/\r?\n/).includes(name)) return dir;
      }
    }
    return undefined;
  }

  /** タスクのブランチを動かしてよいか。ほかの worktree が使っていれば例外 */
  private async checkUnused(): Promise<void> {
    const user = await this.otherUser();
    if (user === undefined) return;
    throw new MisplacedWorkError(
      `タスクのブランチ ${this.branch} をほかの worktree (${user}) が使っているため、動かしていません。${await this.place()}`,
      await this.head(),
    );
  }

  /** 作業のある場所の説明。利用者がたどれるよう、コミットと worktree を書く */
  private async place(): Promise<string> {
    const head = await this.head();
    return `作業は worktree ${this.worktree}${head ? ` (HEAD は ${short(head)})` : ""} にあります`;
  }

  /** worktree の HEAD の reflog の、最後のコミット。読めなければ undefined */
  private async lastLogged(): Promise<string | undefined> {
    const text = await readIfPresent(path.join(this.gitDir, "logs", "HEAD"));
    const [from = "", to = ""] = (text?.trimEnd().split("\n").at(-1) ?? "").split(" ");
    return (NO_COMMIT.test(to) ? from : to) || undefined;
  }

  /**
   * ブランチのなくなった HEAD が、最後に指していたコミット。ブランチを消すとその reflog も消えるが、
   * worktree の HEAD の reflog は残る。Git は、指す先のない HEAD の reflog を読めないので、ファイルを読む。
   * 分からなければ undefined
   */
  private async lastHead(): Promise<string | undefined> {
    const logged = await this.lastLogged().catch(() => undefined);
    // reflog が読めなければ、前の試行までに確かめたもの。それもなければ分からない
    return logged ? resolveCommit(this.repo, logged).catch(() => this.known) : this.known;
  }

  /**
   * 途中で止まった cherry-pick か revert の、まだ行っていない手順。
   * 手順の記録 (sequencer) は、reset --hard でやめたり、残りを手で行ったりしたあとにも残る。いま行っている手順の印
   * (CHERRY_PICK_HEAD など) がなければ、やめたものとして数えない。変更がもう入っている手順も数えない
   */
  private async stepsLeft(head: string): Promise<string[]> {
    const read = (...name: string[]) => readIfPresent(path.join(this.gitDir, ...name));
    const current = ((await read("CHERRY_PICK_HEAD")) ?? (await read("REVERT_HEAD")))?.trim();
    const todo = current && (await read("sequencer", "todo"));
    if (!current || !todo) return [];
    const steps = [...todo.matchAll(/^(p|pick|r|revert)\s+([0-9a-f]+)/gm)].map((m) => ({
      revert: m[1]?.startsWith("r"),
      commit: m[2] as string,
    }));
    const at = steps.findIndex((s) => current.startsWith(s.commit));
    // 記録にない手順なら、やめたあとに始めた別の操作の途中
    if (at < 0) return [];
    const mainline = /^\s*mainline\s*=\s*(\d+)/m.exec((await read("sequencer", "opts")) ?? "")?.[1];
    const left: string[] = [];
    for (const { revert, commit } of steps.slice(at + 1)) {
      const before = `${commit}^${mainline ?? ""}`;
      try {
        // 同じ変更のコミットが、もうある
        if (!revert && !mainline && !(await this.git("cherry", head, commit, before)).startsWith("+"))
          continue;
        // 行っても、何も変わらない
        const [base, theirs] = revert ? [commit, before] : [before, commit];
        const tree = await this.git("merge-tree", "--write-tree", `--merge-base=${base}`, head, theirs);
        if (tree === (await this.git("rev-parse", `${head}^{tree}`))) continue;
      } catch {
        // ぶつかる (まだ行っていない) か、確かめられない (merge-tree の古い Git)
      }
      left.push(short(commit));
    }
    return left;
  }

  /**
   * 索引が HEAD (head) より前のコミットのままなら、例外を投げる。git add -A の前に呼ぶ。
   * ブランチがほかの worktree から動かされると、この worktree の索引とファイルは置いていかれ、コミットするとその変更を取り消す。
   * HEAD の reflog の最後と head の違いは、手がかりにしかならない (reflog は消せるし、動かされたあとに索引を合わせ直すこともできる)。
   * 2 つのコミットで違うパスのうち、索引が前のコミットのままのものがあるかで決める
   */
  private async checkIndex(head: string): Promise<void> {
    const logged = await this.lastLogged();
    if (!logged || logged === head) return;
    const refuse = async (reason: string): Promise<never> => {
      throw new MisplacedWorkError(
        `${reason}変更をコミットしていません。worktree の外からブランチが動かされたのかもしれません。${await this.place()}`,
        head,
      );
    };
    /** パスごとの、前のコミットでの版 (モードとオブジェクト)。なかったものは undefined */
    const before = new Map<string, string | undefined>();
    try {
      const args = ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", logged, head];
      const fields = (await this.git("--no-replace-objects", ...args)).split("\0");
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const [mode = "", , object] = (fields[i] as string).slice(1).split(" ");
        before.set(fields[i + 1] as string, NO_COMMIT.test(mode) ? undefined : `${mode} ${object}`);
      }
    } catch {
      // 前のコミットがもうない。索引が head と同じなら、置いていかれていないと言える
      const synced = await this.git("diff-index", "--cached", "--quiet", head).then(
        () => true,
        () => false,
      );
      if (synced) return;
      return refuse(
        `HEAD の reflog の最後のコミット ${short(logged)} を読めず、索引が HEAD (${short(head)}) に合っているかを確かめられないため、`,
      );
    }
    if (!before.size) return;
    const index = new Map<string, string>();
    for (const line of (await this.git("ls-files", "-s", "-z")).split("\0")) {
      const [, mode, object, stage, name] = /^(\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(line) ?? [];
      if (name === undefined) continue;
      // ぶつかっているパスは、こちらの側 (2) で比べる。こちらの側になくても、索引にはある
      if (stage === "0" || stage === "2") index.set(name, `${mode} ${object}`);
      else if (!index.has(name)) index.set(name, "");
    }
    const stale = [...before].filter(([name, version]) => index.get(name) === version).map(([name]) => name);
    if (!stale.length) return;
    const more = stale.length > 1 ? ` など ${stale.length} 件` : "";
    return refuse(
      `worktree の索引に、HEAD (${short(head)}) のものではなく、前のコミット ${short(logged)} のままのファイル (${stale[0]}${more}) があり、コミットするとその間の変更を取り消してしまうため、`,
    );
  }

  /** HEAD がタスクのブランチになく、ブランチも進められない。何も動かさずに (HEAD がブランチになければコミットはして)、場所を伝える */
  private async misplaced(on: string | undefined, message: string): Promise<never> {
    let left = "コミットしていない変更があれば、worktree に残しています";
    // ブランチのない HEAD にコミットしても、どのブランチも動かない。HEAD がたどれるので、コミットも失わない
    if (on === undefined) {
      try {
        const parent = await this.head();
        if (parent) await this.checkIndex(parent);
        await commitAll(this.worktree, message, {
          gitDir: this.gitDir,
          ref: "HEAD",
          ...(parent ? { parent } : {}),
        });
        left = "";
      } catch (e) {
        left = `変更のコミットにも失敗しました: ${messageOf(e)}`;
      }
    }
    const head = await this.head();
    const tip = await this.tip();
    const where = on ? `ブランチ ${on.replace(/^refs\/heads\//, "")}` : "ブランチのない HEAD (detached HEAD)";
    const at = head && `${where} のコミット ${short(head)}`;
    let state: string;
    let work: string | null | undefined = head;
    if (!head) {
      work = tip ?? (await this.lastHead()) ?? null;
      state = `HEAD が、まだコミットのない${where} に移っています。${
        tip
          ? `タスクのブランチ ${this.branch} は ${short(tip)} のままです`
          : `タスクのブランチ ${this.branch} はなくなっています${work ? `。最後のコミットは ${short(work)} です` : ""}`
      }`;
    } else if (!tip) {
      state = `タスクのブランチ ${this.branch} がなくなっています (消されたか、名前を変えられた)。HEAD は${at} にあります`;
    } else if (await contains(this.repo, tip, head)) {
      work = tip;
      state = `HEAD が、タスクのブランチ ${this.branch} (${short(tip)}) より前の、${at} に移っています${tip === this.baseCommit ? "" : "。ブランチの作業は残っています"}`;
    } else {
      state = `HEAD が、タスクのブランチ ${this.branch} (${short(tip)}) と枝分かれした、${at} に移っています。このコミットはタスクのブランチに入っていません`;
    }
    throw new MisplacedWorkError([state, left].filter(Boolean).join("。"), work);
  }

  /** ブランチを前に進めて (tip から head へ)、HEAD をブランチに付ける。ファイルと索引は、同じコミットなので変わらない */
  private async attach(tip: string, head: string): Promise<void> {
    try {
      // 同じコミットでも、確かめたあとに動いていないことを比べる。--no-deref がないと、直前に別名へ替えられたとき、
      // 指す先のブランチを動かす
      const args = ["update-ref", "--no-deref", "-m", "kantoku: fast-forward", this.ref, head, tip];
      await git(this.repo, [...KANTOKU_CONFIG, ...args]);
    } catch (e) {
      throw new MisplacedWorkError(
        `タスクのブランチ ${this.branch} を、作業のあるコミット ${short(head)} まで進められませんでした: ${messageOf(e)}`,
        head,
      );
    }
    const note = "kantoku: attach to the task branch";
    await this.git(...KANTOKU_CONFIG, "symbolic-ref", "-m", note, "HEAD", this.ref);
    // HEAD の付け替えには比較がない。直前にほかのプロセスがコミットしていたら、そのコミットは reflog からしかたどれない
    // (reflog を残さない設定では確かめられない)
    const log = await this.git("log", "-g", "-n", "2", "--format=%H %gs", "HEAD").catch(() => "");
    const [last, before] = log.split("\n");
    const lost = before?.split(" ")[0];
    if (last?.endsWith(note) && lost && !(await contains(this.repo, head, lost))) {
      throw new MisplacedWorkError(
        `ほかのプロセスが、ブランチのない HEAD に続けてコミットしていました。作業はコミット ${short(lost)} にあります`,
        lost,
      );
    }
  }

  /** 変更をコミットして、作業の入ったブランチの先頭を返す。入っていなければ MisplacedWorkError */
  private async commit(message: string, must: string | undefined): Promise<string> {
    await this.checkIdentity();
    const tip = await this.tip();
    const operation = await operationInProgress(this.gitDir, [
      "rebase-merge",
      "rebase-apply",
      "MERGE_AUTOSTASH",
    ]);
    if (operation) {
      const at = tip ? ` (${short(tip)})` : "";
      // rebase の途中の HEAD には、作業の一部しかないことがある。ブランチの作業をすべて含むときだけ HEAD を使う
      const head = await this.head();
      const ahead = head && (!tip || (await contains(this.repo, head, tip)));
      throw new MisplacedWorkError(
        `${operation} の途中のままなので、変更をコミットしていません。途中の作業は、タスクのブランチ ${this.branch}${at} に入っていないかもしれません。${await this.place()}`,
        ahead ? head : tip,
      );
    }
    const head = await this.head();
    const left = head ? await this.stepsLeft(head) : [];
    if (left.length) {
      throw new MisplacedWorkError(
        `cherry-pick か revert の途中で止まっていて、まだ行っていない手順 (${left.join(", ")}) が残っているため、変更をコミットしていません。${await this.place()}`,
        tip && head && (await contains(this.repo, head, tip)) ? head : tip,
      );
    }
    const on = await this.headRef();
    // ここから先、索引とファイルは head を元にしている。ブランチがほかへ動いていたら、比較で失敗させる
    if (on !== this.ref) {
      if (tip === undefined || head === undefined || !(await contains(this.repo, head, tip))) {
        return this.misplaced(on, message);
      }
      // HEAD を付け替えると、reflog の最後が head になって、手がかりがなくなる
      await this.checkIndex(head);
      await this.checkUnused();
      await this.attach(tip, head);
    } else if (tip === undefined || head === undefined) {
      const last = await this.lastHead();
      throw new MisplacedWorkError(
        `タスクのブランチ ${this.branch} が消されているため、変更をコミットしていません。${last ? `最後のコミットは ${short(last)} です。` : ""}${await this.place()}`,
        last ?? null,
      );
    } else {
      await this.checkIndex(head);
    }
    const committed = await commitAll(this.worktree, message, {
      gitDir: this.gitDir,
      ref: this.ref,
      parent: head,
      check: async () => {
        if ((await this.headRef()) !== this.ref) {
          throw new MisplacedWorkError(
            `コミットする間に、ほかのプロセスが HEAD をタスクのブランチ ${this.branch} から移しました。変更はコミットしていません。${await this.place()}`,
            head,
          );
        }
        await this.checkUnused();
      },
    });
    return this.confirm(must, committed || tip !== head ? tip : undefined);
  }

  /** コミットしたあとで、作業がブランチに入っていることを確かめる。from は、ブランチを動かしたときの、元のコミット */
  private async confirm(must: string | undefined, from: string | undefined): Promise<string> {
    // 確かめている間に .git がなくなっていたら、次に動かす検証やエージェントの git は、利用者のリポジトリを動かしてしまう
    await this.checkIdentity();
    const head = await this.head();
    const tip = await this.tip();
    if (!head || tip !== head || (await this.headRef()) !== this.ref) {
      // コミットはタスクのブランチに足したので、HEAD がその先にあるときのほかは、ブランチのほうに作業がある
      const ahead = head && (!tip || (await contains(this.repo, head, tip)));
      const at = tip ? `タスクのブランチは ${short(tip)} です。` : "";
      throw new MisplacedWorkError(
        `確かめている間に、HEAD かタスクのブランチ ${this.branch} が動きました。${at}${await this.place()}`,
        ahead ? head : tip,
      );
    }
    this.known = tip === this.baseCommit ? undefined : tip;
    // 使われていないことを確かめてから動かすまでに、ほかの worktree がチェックアウトすることは防げない。
    // 元には戻さない。動かしたあとにチェックアウトしたのなら、戻すとその worktree のほうが合わなくなる
    const user = from && (await this.otherUser());
    if (user) {
      throw new MisplacedWorkError(
        `タスクのブランチ ${this.branch} を ${short(tip)} に進める間に、ほかの worktree (${user}) がこのブランチを使い始めました。作業は ${short(tip)} にあり、ブランチに入っています。その worktree のファイルは、前のコミット ${short(from)} のままかもしれません`,
        tip,
      );
    }
    if (must !== undefined && !(await contains(this.repo, tip, must))) {
      throw new MisplacedWorkError(
        `検証コマンドがタスクのブランチ ${this.branch} を ${short(tip)} に動かし、エージェントの作業がブランチから外れました。作業はコミット ${short(must)} にあります (git branch <名前> ${short(must)} で残せます)`,
        must,
      );
    }
    return tip;
  }
}
