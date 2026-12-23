import { rm } from "node:fs/promises";
import path from "node:path";
import {
  branchExists,
  deleteBranch,
  groupState,
  hasUncommittedChanges,
  inspectWorktree,
  leftInRegistration,
  listWorktrees,
  processAlive,
  processesUsingDirs,
  processGroupAlive,
  type RunRecord,
  removeWorktree,
  strandedCommit,
  type TaskRecord,
  type WorktreeState,
  worktreePath,
} from "@kantoku/core";
import { sanitizeLine } from "./sanitize.ts";

export interface CleanOptions {
  repo: string;
  record: RunRecord;
  /** 変更やプロセスが残っていても消す。それでも消さないものは WorktreeState の locked と foreign */
  force: boolean;
  deleteBranches: boolean;
  /** 省略すると core の processesUsingDirs */
  processesUsingDirs?: (dirs: string[]) => Map<string, number[]> | undefined;
  /** ディレクトリを中身ごと消す。省略すると fs の rm (テストで失敗を起こすのに使う) */
  removeDir?: (dir: string) => Promise<void>;
  out: (text: string) => void;
  err: (text: string) => void;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 中のリンクはたどらず、リンクそのものを消す。書き込みが続いていて空にならないときは、少しだけやり直す */
const removeTree = (dir: string) => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });

/** 中身を消す対象になりうる、ディレクトリのある worktree */
type Present = Extract<WorktreeState, { kind: "normal" | "broken" | "unregistered" }>;
const presentDir = (state: WorktreeState): state is Present =>
  state.kind === "normal" || state.kind === "broken" || state.kind === "unregistered";

/** --force の注意。プロセスを理由に残すときは、止めないことと、変更を確かめないことを、どちらも伝える */
const FORCE_NOTE =
  "--force はプロセスを止めずに worktree を消します。プロセスは書き込みを続けるかもしれず、コミットしていない変更も確かめずに消します";

/** 残す理由。detail は説明。hint は、プロセスの理由がないときだけ添える --force の案内 */
interface Reason {
  text: string;
  detail?: string;
  hint?: string;
}

/**
 * 消すと失う作業が残っていれば、その理由。--force では確かめない。
 * 登録や .git が壊れている worktree では、git status が元の作業ツリーの答えを返すので、変更の有無は確かめられない
 */
async function workReason(repo: string, state: WorktreeState): Promise<Reason | undefined> {
  const stranded = (commit: string): Reason => ({
    text: "どのブランチにもないコミットがあるので残します",
    detail: `${commit.slice(0, 12)}。残すなら git branch <名前> ${commit.slice(0, 12)} でブランチを付けてから、やり直してください。--force はたどれなくします`,
  });
  switch (state.kind) {
    case "normal":
      try {
        if (await hasUncommittedChanges(state.dir)) {
          return {
            text: "コミットしていない変更があるので残します",
            hint: "消すときは --force を付けてください",
          };
        }
        const commit = await strandedCommit(state.dir);
        return commit ? stranded(commit) : undefined;
      } catch (e) {
        return { text: "変更の有無を確かめられないので残します", detail: messageOf(e) };
      }
    case "broken":
      return {
        text: "変更の有無を確かめられないので残します",
        detail: `${sanitizeLine(state.reason)}。--force は、中身を確かめずにディレクトリごと消します`,
      };
    case "unregistered":
      return {
        text: "Git に登録のないディレクトリなので残します",
        detail:
          "片付けの途中で失敗した残りかもしれません。変更の有無を確かめられません。--force は、中身を確かめずにディレクトリごと消します",
      };
    case "missing":
      try {
        const left = await leftInRegistration(repo, state.dir);
        if (left.staged) {
          return {
            text: "ディレクトリはありませんが、ステージしたままの変更が登録に残っているので、登録を残します",
            hint: "消すときは --force を付けてください",
          };
        }
        return left.stranded ? stranded(left.stranded) : undefined;
      } catch (e) {
        return {
          text: "ディレクトリはありませんが、登録に残る変更の有無を確かめられないので、登録を残します",
          detail: `${messageOf(e)}。消すときは --force を付けてください`,
        };
      }
    default:
      return undefined;
  }
}

/**
 * 止められずに残ったプロセスがまだいるかもしれなければ、そのときの記録。
 * 別の利用者のプロセスは cwd を読めず、processesUsingDirs では見つからない。
 * 残ったのは記録した pid のグループのメンバーなので、グループに誰もいないか、回収を待つゾンビだけなら、もう動いていない
 */
function survivor(t: TaskRecord): string | undefined {
  const gone = (pgid: number) => !processGroupAlive(pgid) || groupState(pgid) === "zombies";
  return t.attempts.find(
    (a) => a.unstopped !== undefined && !(a.pid !== undefined && a.pid > 1 && gone(a.pid)),
  )?.unstopped;
}

/**
 * 実行で作った worktree (と、求められればブランチ) を片付ける。すべて片付いたら 0、何かを残したら 1 を返す。
 * 利用者の作業を消すコマンドなので、確かめられないものは残して理由を伝える。1 つの失敗で、残りの片付けをやめない
 */
export async function cleanRun(opts: CleanOptions): Promise<number> {
  const { repo, record, force, out, err } = opts;
  const relOf = (t: TaskRecord) => path.relative(repo, t.worktree);
  const inspect = async (t: TaskRecord): Promise<WorktreeState> => {
    try {
      return await inspectWorktree(repo, {
        recorded: t.worktree,
        expected: worktreePath(repo, record.id, t.id),
        recordedRepo: record.repo,
      });
    } catch (e) {
      return { kind: "foreign", reason: `状態を確かめられません: ${messageOf(e)}` };
    }
  };

  const states = new Map<TaskRecord, WorktreeState>();
  for (const t of record.tasks) states.set(t, await inspect(t));
  /** ディレクトリごとの、使っているプロセス。確かめられない環境では undefined */
  const scan = () => {
    const dirs = [...states].flatMap(([t, s]) => (t.created && presentDir(s) ? [s.dir] : []));
    return dirs.length ? (opts.processesUsingDirs ?? processesUsingDirs)(dirs) : new Map<string, number[]>();
  };

  if (record.status === "running") {
    const executor = record.pid !== undefined && record.pid > 1 && processAlive(record.pid);
    if (!force) {
      err(`実行 ${record.id} は実行中として記録されているので、片付けません\n`);
      if (executor) err(`  実行を動かしているプロセス: pid ${record.pid}\n`);
      const scanned = scan();
      if (!scanned) err("  この環境では、worktree を使っているプロセスを確かめられません\n");
      for (const [t, s] of states) {
        const users = presentDir(s) ? scanned?.get(s.dir) : undefined;
        if (users?.length) {
          err(`  worktree を使っているプロセス: ${relOf(t)}（pid ${users.join(", ")}）\n`);
        }
      }
      err(
        "  動いているなら kantoku cancel で止めてください（--local で動かしているなら、その端末で Ctrl-C）。\n" +
          "  動かしていたプロセスが落ちたのなら、残っているプロセスを止め、残したい変更をコミットしてから --force を付けてください。\n" +
          `  ${FORCE_NOTE}\n`,
      );
      return 1;
    }
    if (executor) {
      err(
        `警告: 実行中として記録されている実行を片付けます（動かしているプロセス pid ${record.pid} が、まだ動いています）\n`,
      );
    }
  }

  let kept = false;
  const keep = (text: string) => {
    err(`${text}\n`);
    kept = true;
  };

  // 途中で止まった実行では、コミットする前の作業が残っていることがある
  const work = new Map<TaskRecord, Reason | undefined>();
  if (!force) {
    for (const [t, s] of states) if (t.created) work.set(t, await workReason(repo, s));
  }
  // 親が落ちたあとに残ったエージェントの子孫などが、まだ worktree で動いていることがある。
  // 消し始める直前に確かめる (ある時点の確認なので、このあとに始まるプロセスまでは防げない)。
  // /proc を読むのには時間がかかりうるので、worktree ごとに読み直さず、1 度だけ読む。
  // 変更が残っている worktree こそ使われていることが多いので、変更の有無に関係なく確かめ、理由は両方とも伝える
  const scanned = scan();
  // 確かめられない環境では、動かしていたプロセスが落ちた (かもしれない) 実行だけを疑う。
  // その実行は、親と試行のプロセスグループしか確かめていないか、何も確かめていない
  const doubt = scanned
    ? undefined
    : record.status === "running"
      ? "実行中として記録されたままの実行です"
      : record.recoveredAt !== undefined
        ? "動かしていたプロセスが落ちたあとに閉じた実行です"
        : undefined;

  /** --force なしで残す理由を、すべて表示できる文にする。空なら消してよい */
  const refusals = (t: TaskRecord, state: WorktreeState, users: number[]): string[] => {
    const rel = relOf(t);
    const lines: string[] = [];
    if (presentDir(state)) {
      if (users.length) {
        lines.push(
          `使っているプロセスがあるので残します: ${rel}（pid ${users.join(", ")}。先にプロセスを止めてから、やり直してください。${FORCE_NOTE}）`,
        );
      } else if (doubt) {
        lines.push(
          `プロセスが残っていないことを確かめられないので残します: ${rel}（${doubt}。エージェントや検証のプロセスが止まっていることを確かめてから --force を付けてください。--force はコミットしていない変更も確かめずに消します）`,
        );
      }
      const left = survivor(t);
      if (left) {
        lines.push(
          `止められなかったプロセスが残っているかもしれないので残します: ${rel}（${sanitizeLine(left)}。先にプロセスを止めてから、やり直してください。${FORCE_NOTE}）`,
        );
      }
    }
    const reason = work.get(t);
    if (reason) {
      // プロセスの理由もあるときは、--force の案内はそちらに 1 度だけ、注意と一緒に書く
      const note = reason.detail ?? (lines.length ? undefined : reason.hint);
      lines.unshift(`${reason.text}: ${rel}${note ? `（${note}）` : ""}`);
    }
    return lines;
  };

  /** --force で消す前に、プロセスがまだ書き込んでいるかもしれないことを伝える */
  const warn = (t: TaskRecord, users: number[]) => {
    const rel = relOf(t);
    if (users.length) {
      err(
        `警告: 使っているプロセスがあるまま消します: ${rel}（pid ${users.join(", ")}。まだ動いていて、書き込みを続けるかもしれません。確かめて止めてください）\n`,
      );
    } else if (doubt) {
      err(
        `警告: プロセスが残っていないことを確かめられないまま消します: ${rel}（${doubt}。エージェントや検証のプロセスが残っていないか確かめてください）\n`,
      );
    }
    const left = survivor(t);
    if (left) {
      err(
        `警告: 止められなかったプロセスが残っているかもしれないまま消します: ${rel}（${sanitizeLine(left)}。確かめて止めてください）\n`,
      );
    }
  };

  /** Git では消せないディレクトリを、中身ごと消す (--force のときだけ呼ぶ)。消せなければ、その理由を返す */
  const removeDirectory = async (t: TaskRecord, users: number[]): Promise<string | undefined> => {
    const rel = relOf(t);
    // 調べてから時間がたっているので、ロックや付け替えがないかを、消す直前に確かめ直す
    const state = await inspect(t);
    if (state.kind !== "broken" && state.kind !== "unregistered") {
      return `確かめている間に様子が変わったので残します: ${rel}（やり直してください）`;
    }
    try {
      await (opts.removeDir ?? removeTree)(state.dir);
      // ディレクトリが先、登録があと。途中で失敗しても、もう一度 --force で続きから片付けられる
      if (state.kind === "broken") await removeWorktree(repo, state.entry.path);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const cause = users.length
        ? `使っているプロセス（pid ${users.join(", ")}）が書き込みを続けているようです。止めてから、もう一度 --force で実行してください`
        : code === "EACCES" || code === "EPERM"
          ? "消す権限のないファイルがあります。権限を直してから、もう一度 --force で実行してください"
          : "書き込みを続けているプロセスがないか確かめてから、もう一度 --force で実行してください";
      return `途中までしか消せませんでした: ${rel}（${cause}。${messageOf(e)}）`;
    }
    out(`worktree を削除: ${rel}\n`);
    return undefined;
  };

  /** worktree と登録を消す。消せなければ、その理由を返す */
  const remove = async (
    t: TaskRecord,
    state: WorktreeState,
    users: number[],
  ): Promise<string | undefined> => {
    const rel = relOf(t);
    if (state.kind === "missing") {
      // --force でも、付けずに呼ぶ。確かめたあとにディレクトリが戻っていたら、Git が中の変更を確かめる
      await removeWorktree(repo, state.entry.path);
      out(`worktree の登録を削除: ${rel}（ディレクトリはもうありません）\n`);
      return undefined;
    }
    if (state.kind !== "normal") return removeDirectory(t, users);
    try {
      // 確認のあとに書き込まれた変更は、削除する Git がもう一度確かめて断る
      await removeWorktree(repo, state.entry.path, { force });
    } catch (e) {
      // Git は、中身を消しきれなくても、先に登録を消してしまう
      const after = await inspect(t);
      const half = after.kind === "unregistered" || after.kind === "broken";
      if (half && force) return removeDirectory(t, users);
      if (half) {
        return `途中までしか消せませんでした: ${rel}（${messageOf(e)}。残りは、中を確かめてから --force で消してください）`;
      }
      if (after.kind === "locked") {
        return `確かめている間にロックされたので残します: ${rel}（消すときは git worktree unlock でロックを外してください）`;
      }
      return `削除できないので残します: ${rel}（${messageOf(e)}${
        force ? "" : "。中を確かめて、消してよければ --force を付けてください"
      }）`;
    }
    out(`worktree を削除: ${rel}\n`);
    return undefined;
  };

  const removeBranch = async (t: TaskRecord) => {
    if (!(await branchExists(repo, t.branch))) return;
    const user = (await listWorktrees(repo)).find((e) => e.branch === `refs/heads/${t.branch}`);
    if (user) {
      keep(`ほかの worktree が使っているので、ブランチを残します: ${t.branch}（${user.path}）`);
      return;
    }
    await deleteBranch(repo, t.branch);
    out(`ブランチを削除: ${t.branch}\n`);
  };

  for (const [t, state] of states) {
    const rel = relOf(t);
    // 既存のブランチや worktree と衝突して作れなかったタスクは、他人のものなので消さない
    if (!t.created) {
      if (state.kind !== "absent") out(`kantoku が作ったものではないので残します: ${rel}\n`);
      continue;
    }
    if (state.kind === "locked") {
      keep(
        `ロックされているので残します: ${rel}（${
          state.reason ? `理由: ${sanitizeLine(state.reason)}。` : ""
        }--force でも消しません。消すときは git worktree unlock でロックを外してから、やり直してください）`,
      );
      continue;
    }
    if (state.kind === "foreign") {
      keep(
        `この実行の worktree だと確かめられないので残します: ${rel}（${sanitizeLine(state.reason)}。--force でも消しません。中を確かめて、手で片付けてください）`,
      );
      continue;
    }
    const users = presentDir(state) ? (scanned?.get(state.dir) ?? []) : [];
    if (force) {
      if (presentDir(state)) warn(t, users);
    } else {
      const lines = refusals(t, state, users);
      for (const line of lines) keep(line);
      if (lines.length) continue;
    }
    try {
      const failure = state.kind === "absent" ? undefined : await remove(t, state, users);
      if (failure !== undefined) keep(failure);
      else if (opts.deleteBranches) await removeBranch(t);
    } catch (e) {
      keep(`片付けに失敗しました: ${rel}（${messageOf(e)}）`);
    }
  }
  if (!opts.deleteBranches) {
    out("ブランチは残しています。消すときは --delete-branches を付けてください\n");
  }
  return kept ? 1 : 0;
}
