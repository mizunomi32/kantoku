import { readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { COMMITTER, commitAll, type DiffStat, diffStat, GitError, git, resolveCommit } from "./git.ts";
import { listWorktrees, operationInProgress, pathPresent } from "./worktree.ts";

/** 作業を残した結果。git が失敗しても例外にせず、problem に理由を入れる */
export interface SavedWork {
  /** 作業のあるコミット。problem がなければ、タスクのブランチの先頭 */
  commit?: string;
  /** commit までの差分。数え直せなければ、前に数えたもの */
  diff?: DiffStat;
  /** コミットか集計に失敗したか、作業がタスクのブランチに入っていないときの理由 */
  problem?: string;
}

/** 作業がタスクのブランチに入っていない。work は、いま分かっている、作業のあるコミット */
class MisplacedWorkError extends Error {
  override name = "MisplacedWorkError";
  readonly work: string | undefined;
  constructor(message: string, work: string | undefined) {
    super(message);
    this.work = work;
  }
}

/** ref を動かすときの設定。自動コミットと同じく、リポジトリのフック (reference-transaction) を走らせない */
const MOVING = [...COMMITTER, "-c", "core.hooksPath=/dev/null"];
const NO_COMMIT = /^0+$/;
const short = (commit: string) => commit.slice(0, 12);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** ancestor が commit と同じか、その祖先か。git replace で差し替えた履歴は信じない */
async function contains(repo: string, commit: string, ancestor: string): Promise<boolean> {
  try {
    await git(repo, ["--no-replace-objects", "merge-base", "--is-ancestor", ancestor, commit]);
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
  /** 最後に確かめた、ブランチの先頭 */
  private known: string;

  private constructor(repo: string, worktree: string, branch: string, baseCommit: string, gitDir: string) {
    this.repo = repo;
    this.worktree = worktree;
    this.branch = branch;
    this.baseCommit = baseCommit;
    this.gitDir = gitDir;
    this.known = baseCommit;
  }

  /** baseCommit から作ったばかりの worktree を受け持つ。エージェントを動かす前に呼ぶ */
  static async open(repo: string, worktree: string, branch: string, baseCommit: string): Promise<TaskBranch> {
    const gitDir = await git(worktree, ["rev-parse", "--absolute-git-dir"]);
    return new TaskBranch(repo, worktree, branch, baseCommit, gitDir);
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
    try {
      commit = await this.commit(message, opts.must);
    } catch (e) {
      const misplaced = e instanceof MisplacedWorkError;
      problems.push(misplaced ? e.message : `変更のコミットに失敗しました: ${messageOf(e)}`);
      commit = (misplaced ? e.work : undefined) ?? (await this.head());
      // 検証が HEAD をほかの所へ移しただけなら、HEAD にあるのはエージェントの作業ではない
      const { must } = opts;
      if (must && !(commit && (await contains(this.repo, commit, must).catch(() => false)))) commit = must;
    }
    try {
      if (commit === undefined) throw new Error("worktree の HEAD のコミットを読めません");
      // .git が壊れていても数えられるよう、worktree を使えなければリポジトリで数える (コミットは共有している)
      diff = await diffStat(this.worktree, this.baseCommit, commit).catch(() =>
        diffStat(this.repo, this.baseCommit, commit as string),
      );
    } catch (e) {
      problems.push(`差分の集計に失敗しました: ${messageOf(e)}`);
    }
    return {
      ...(commit ? { commit } : {}),
      ...(diff ? { diff } : {}),
      ...(problems.length ? { problem: problems.join("。") } : {}),
    };
  }

  /** worktree の HEAD のコミット。なければ (まだコミットのないブランチなど) undefined */
  async head(): Promise<string | undefined> {
    try {
      // worktree の .git がなくなっていると、cwd からは元の作業ツリーの HEAD を読んでしまう
      return await git(this.repo, [`--git-dir=${this.gitDir}`, "rev-parse", "--verify", "HEAD^{commit}"]);
    } catch {
      return undefined;
    }
  }

  /** HEAD の指すブランチ (refs/heads/ から始まる)。どのブランチも指していなければ undefined */
  private async headRef(): Promise<string | undefined> {
    try {
      return await git(this.worktree, ["symbolic-ref", "-q", "HEAD"]);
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
        throw new MisplacedWorkError(
          `タスクのブランチ ${this.branch} が ${target} の別名 (symbolic ref) に変えられているため、変更をコミットしていません`,
          commit,
        );
      }
      return commit;
    }
    return undefined;
  }

  /**
   * worktree の Git の情報が、作ったときのままか確かめる。.git がなくなっていると、Git は親をたどって
   * 元の作業ツリーを見つけるので、利用者のブランチに、利用者の変更をコミットしてしまう
   */
  private async checkIdentity(): Promise<void> {
    const gitDir = await git(this.worktree, ["rev-parse", "--absolute-git-dir"]);
    if (gitDir === this.gitDir) return;
    throw new MisplacedWorkError(
      `worktree の .git がなくなったか、別のリポジトリに替わっているため、変更をコミットしていません (いまは ${gitDir})。作業は ${this.worktree} にあります`,
      undefined,
    );
  }

  /**
   * タスクのブランチを使っている、ほかの worktree。なければ undefined。
   * チェックアウトしているものに加えて、rebase や bisect の途中のものも数える (終えるとブランチに戻る)
   */
  private async otherUser(): Promise<string | undefined> {
    const own = await realpath(this.worktree);
    for (const e of await listWorktrees(this.repo)) {
      if (e.branch === this.ref && (await realpath(e.path).catch(() => undefined)) !== own) return e.path;
    }
    const root = path.dirname(this.gitDir);
    const names = await readdir(root);
    for (const dir of [path.dirname(root), ...names.map((n) => path.join(root, n))]) {
      if (dir === this.gitDir) continue;
      for (const [file, name] of [
        ["rebase-merge/head-name", this.ref],
        ["rebase-merge/update-refs", this.ref],
        ["rebase-apply/head-name", this.ref],
        ["BISECT_START", this.branch],
      ] as const) {
        const target = path.join(dir, file);
        if (!(await pathPresent(target))) continue;
        if ((await readFile(target, "utf8")).split(/\r?\n/).includes(name)) return dir;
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

  /**
   * ブランチのなくなった HEAD が、最後に指していたコミット。ブランチを消すとその reflog も消えるが、
   * worktree の HEAD の reflog は残る。Git は、指す先のない HEAD の reflog を読めないので、ファイルを読む
   */
  private async lastHead(): Promise<string> {
    try {
      const lines = (await readFile(path.join(this.gitDir, "logs", "HEAD"), "utf8")).trimEnd().split("\n");
      const [from = "", to = ""] = (lines.at(-1) ?? "").split(" ");
      return await resolveCommit(this.repo, NO_COMMIT.test(to) ? from : to);
    } catch {
      return this.known;
    }
  }

  /** HEAD がタスクのブランチになく、ブランチも進められない。何も動かさずに (HEAD がブランチになければコミットはして)、場所を伝える */
  private async misplaced(on: string | undefined, message: string): Promise<never> {
    let left = "コミットしていない変更があれば、worktree に残しています";
    // ブランチのない HEAD にコミットしても、どのブランチも動かない。HEAD がたどれるので、コミットも失わない
    if (on === undefined) {
      try {
        await commitAll(this.worktree, message, { merging: await this.merging() });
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
    let work = head;
    if (!head) {
      work = tip ?? (await this.lastHead());
      state = `HEAD が、まだコミットのない${where} に移っています。${
        tip
          ? `タスクのブランチ ${this.branch} は ${short(tip)} のままです`
          : `タスクのブランチ ${this.branch} はなくなっています。最後のコミットは ${short(work)} です`
      }`;
    } else if (!tip) {
      state = `タスクのブランチ ${this.branch} がなくなっています (消されたか、名前を変えられた)。HEAD は${at} にあります`;
    } else if (await contains(this.repo, tip, head)) {
      work = tip;
      state = `HEAD が、タスクのブランチ ${this.branch} (${short(tip)}) より前の、${at} に移っています。ブランチの作業は残っています`;
    } else {
      state = `HEAD が、タスクのブランチ ${this.branch} (${short(tip)}) と枝分かれした、${at} に移っています。このコミットはタスクのブランチに入っていません`;
    }
    throw new MisplacedWorkError([state, left].filter(Boolean).join("。"), work);
  }

  private merging(): Promise<boolean> {
    return pathPresent(path.join(this.gitDir, "MERGE_HEAD"));
  }

  /** ブランチを前に進めて (tip から head へ)、HEAD をブランチに付ける。ファイルと索引は、同じコミットなので変わらない */
  private async attach(tip: string, head: string): Promise<void> {
    if (tip !== head) {
      try {
        // --no-deref がないと、直前に別名へ替えられたとき、指す先のブランチを動かす。tip から動いていれば失敗する
        await git(this.repo, [
          ...MOVING,
          "update-ref",
          "--no-deref",
          "-m",
          "kantoku: fast-forward",
          this.ref,
          head,
          tip,
        ]);
      } catch (e) {
        throw new MisplacedWorkError(
          `タスクのブランチ ${this.branch} を、作業のあるコミット ${short(head)} まで進められませんでした: ${messageOf(e)}`,
          head,
        );
      }
    }
    const note = "kantoku: attach to the task branch";
    await git(this.worktree, [...MOVING, "symbolic-ref", "-m", note, "HEAD", this.ref]);
    // HEAD の付け替えには比較がない。直前にほかのプロセスがコミットしていたら、そのコミットは reflog からしかたどれない
    // (reflog を残さない設定では確かめられない)
    const log = await git(this.worktree, ["log", "-g", "-n", "2", "--format=%H %gs", "HEAD"]).catch(() => "");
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
    const on = await this.headRef();
    if (on !== this.ref) {
      const head = await this.head();
      if (tip === undefined || head === undefined || !(await contains(this.repo, head, tip))) {
        return this.misplaced(on, message);
      }
      await this.checkUnused();
      await this.attach(tip, head);
    } else if (tip === undefined) {
      const last = await this.lastHead();
      throw new MisplacedWorkError(
        `タスクのブランチ ${this.branch} が消されているため、変更をコミットしていません。最後のコミットは ${short(last)} です。${await this.place()}`,
        last,
      );
    }
    await commitAll(this.worktree, message, {
      merging: await this.merging(),
      check: () => this.checkUnused(),
    });
    return this.confirm(must);
  }

  /** コミットしたあとで、作業がブランチに入っていることを確かめる */
  private async confirm(must: string | undefined): Promise<string> {
    const head = await this.head();
    const tip = await this.tip();
    if (!head || tip !== head || (await this.headRef()) !== this.ref) {
      throw new MisplacedWorkError(
        `確かめている間に、HEAD かタスクのブランチ ${this.branch} が動きました。${await this.place()}`,
        head,
      );
    }
    this.known = tip;
    const operation = await operationInProgress(this.gitDir, ["sequencer"]);
    if (operation) {
      throw new MisplacedWorkError(
        `${operation} の途中のままです。残りの手順の作業は、タスクのブランチ ${this.branch} (${short(tip)}) に入っていません。${await this.place()}`,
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
