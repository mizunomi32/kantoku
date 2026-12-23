import { rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  branchExists,
  branchName,
  deleteBranch,
  type ExecutorSight,
  GitError,
  groupState,
  HalfMadeRegistrationError,
  inspectWorktree,
  isTaskId,
  listWorktrees,
  lostWithRegistration,
  madeByKantoku,
  nestedRepository,
  pathPresent,
  processesUsingDirs,
  processGroupAlive,
  type RunRecord,
  readRegistrations,
  refreshRegistrations,
  removeWorktree,
  retryBudget,
  sightExecutor,
  type TaskRecord,
  unreachableCommit,
  type WorktreeState,
  worktreeStatus,
} from "@kantoku/core";
import { sanitizeBlock, sanitizeLine } from "./sanitize.ts";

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
  /** created の記録がないタスクの残りが、kantoku の作ったものだと確かめられたときに呼ぶ (created を記録する) */
  onAdopt?: (taskId: string) => void;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** エラーの文。git のメッセージは複数行のことがある。ほかの文の改行は、中に入ったファイル名などのもの */
const messageOf = (e: unknown) =>
  e instanceof GitError ? sanitizeBlock(e.message) : sanitizeLine(e instanceof Error ? e.message : String(e));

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

const FORCE_HINT = "消すときは --force を付けてください";

const SUBMODULE: Reason = {
  text: "submodule を使っているので残します",
  detail:
    "submodule の中のコミットは、この worktree と一緒に消えます。残したいコミットを push するか取り出してから --force を付けてください。--force は、submodule の中にしかないコミットも、コミットしていない変更も、確かめずに消します",
};

/** 変更の有無を確かめられなかった */
const unknownWork = (state: WorktreeState, e: unknown): Reason => ({
  text:
    state.kind === "missing"
      ? "ディレクトリはありませんが、登録に残る変更の有無を確かめられないので、登録を残します"
      : "変更の有無を確かめられないので残します",
  detail: `${messageOf(e)}。原因を直すか、中を確かめてから --force を付けてください。--force は、確かめずに消します`,
});

/** 登録と一緒に失う作業があれば、その理由。安いので、消す直前にもう一度呼ぶ */
async function registrationReason(
  repo: string,
  state: Extract<WorktreeState, { kind: "normal" | "missing" }>,
): Promise<Reason | undefined> {
  const lost = await lostWithRegistration(repo, state);
  switch (lost?.kind) {
    case undefined:
      return undefined;
    case "in-progress":
      return {
        text: `${lost.what} の途中なので残します`,
        detail:
          "退避した変更や残りの手順が、worktree の登録の中にだけあるかもしれません。終えるか取りやめてから、やり直してください。--force は、確かめずに消します",
      };
    case "submodule":
      return SUBMODULE;
    case "submodule-files":
      return {
        text: "リポジトリのない submodule の場所にファイルがあるので残します",
        detail: `${sanitizeLine(lost.path)}。git status には出ないファイルです。残したいものを worktree の外へ移してから --force を付けてください。--force は、確かめずに消します`,
      };
    case "staged":
      return {
        text: "ディレクトリはありませんが、ステージしたままの変更が登録に残っているので、登録を残します",
        hint: FORCE_HINT,
      };
    case "stranded": {
      const commit = lost.commit.slice(0, 12);
      return {
        text: "どのブランチにもないコミットがあるので残します",
        detail: `${commit}。残すなら git branch <名前> ${commit} でブランチを付けてから、やり直してください。--force はたどれなくします`,
      };
    }
  }
}

/**
 * 消すと失う作業が残っていれば、その理由。--force では確かめない。
 * 登録や .git が壊れている worktree では、git status が元の作業ツリーの答えを返すので、変更の有無は確かめられない
 */
async function workReason(repo: string, state: WorktreeState): Promise<Reason | undefined> {
  switch (state.kind) {
    case "normal":
    case "missing":
      try {
        let ignoredDirs: string[] = [];
        if (state.kind === "normal") {
          const status = await worktreeStatus(state.dir, state.admin);
          if (status.dirty) return { text: "コミットしていない変更があるので残します", hint: FORCE_HINT };
          ignoredDirs = status.ignoredDirs;
        }
        const reason = await registrationReason(repo, state);
        if (reason) return reason;
        const nested = await nestedRepository(state.dir, ignoredDirs);
        if (nested === undefined) return undefined;
        return {
          text: "無視されるディレクトリの中に、別のリポジトリがあるので残します",
          detail: `${sanitizeLine(path.relative(state.dir, nested))}。残すなら、worktree の外へ移してから、やり直してください。--force は、中身ごと消します`,
        };
      } catch (e) {
        return unknownWork(state, e);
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
    default:
      return undefined;
  }
}

/** 残す理由を、1 行の文にする */
const reasonLine = (reason: Reason, rel: string, hint = true): string => {
  const note = reason.detail ?? (hint ? reason.hint : undefined);
  return `${reason.text}: ${rel}${note ? `（${note}）` : ""}`;
};

/** ロックや、この実行のものと言い切れない場所なら、残す理由の文。--force でも消さない */
function untouchable(state: WorktreeState, rel: string): string | undefined {
  if (state.kind === "locked") {
    const why = state.reason ? `理由: ${sanitizeLine(state.reason)}。` : "";
    return `ロックされているので残します: ${rel}（${why}--force でも消しません。消すときは git worktree unlock でロックを外してから、やり直してください）`;
  }
  if (state.kind === "foreign") {
    return `この実行の worktree だと確かめられないので残します: ${rel}（${sanitizeLine(state.reason)}。--force でも消しません。中を確かめて、手で片付けてください）`;
  }
  return undefined;
}

/** 消す直前に確かめ直して、やめたこと。message は、そのまま表示する文 */
class Refused extends Error {}

/** ほかの clean などが消し終えるのを待つ回数と間隔 (ミリ秒) */
const SETTLE_TRIES = 20;
const SETTLE_INTERVAL_MS = 50;

/**
 * 止められずに残ったプロセスがまだいるかもしれなければ、そのときの記録。
 * 別の利用者のプロセスは cwd を読めず、processesUsingDirs では見つからない。
 * 残ったのは記録した pid のグループのメンバーなので、グループに誰もいないか、回収を待つゾンビだけなら、もう動いていない。
 * 実行を動かしていたのが別の名前空間 (コンテナなど) なら、同じ番号でも別のグループなので、確かめられない。その名前空間ごとなくなっていれば、残っていない
 */
function survivor(t: TaskRecord, seen: ExecutorSight): string | undefined {
  if (seen.namespaceGone) return undefined;
  const gone = (pgid: number) =>
    seen.why !== "hidden" && (!processGroupAlive(pgid) || groupState(pgid) === "zombies");
  return t.attempts.find(
    (a) => a.unstopped !== undefined && !(a.pid !== undefined && a.pid > 1 && gone(a.pid)),
  )?.unstopped;
}

/**
 * 実行で作った worktree (と、求められればブランチ) を片付ける。すべて片付いたら 0、何かを残したら 1 を返す。
 * 利用者の作業を消すコマンドなので、確かめられないものは残して理由を伝える。1 つの失敗で、残りの片付けをやめない。
 * ただし、読めない登録があると Git はどの worktree も扱えないので、そのときだけは 1 度伝えてやめる
 */
export async function cleanRun(opts: CleanOptions): Promise<number> {
  try {
    return await cleanTasks(opts);
  } catch (e) {
    if (!(e instanceof HalfMadeRegistrationError)) throw e;
    opts.err(
      `読めない worktree の登録があるので、片付けをやめました: ${sanitizeLine(e.registration)}\n` +
        "  作りかけのまま残ったか、壊れています。worktree を作っている git や kantoku が動いていないことを確かめてから、git worktree prune で消して、やり直してください\n" +
        "  （git worktree prune は、ディレクトリの見つからない登録をすべて消します。先に git worktree prune --dry-run --verbose で確かめ、消えないときは、上のディレクトリを手で片付けてください）\n",
    );
    return 1;
  }
}

async function cleanTasks(opts: CleanOptions): Promise<number> {
  const { repo, record, force, out, err } = opts;
  /** 表示用の、worktree の場所 */
  const relOf = (t: TaskRecord) => sanitizeLine(path.relative(repo, t.worktree));
  const shownId = sanitizeLine(record.id);
  // 作りかけの登録を待つ回数は、タスクごとに数え直さない
  const budget = retryBudget();
  const registrations = await readRegistrations(repo, budget);
  const inspect = async (
    t: TaskRecord,
    regs: () => Promise<typeof registrations>,
  ): Promise<WorktreeState> => {
    try {
      if (!isTaskId(record.id) || !isTaskId(t.id)) {
        return {
          kind: "foreign",
          reason: "記録にある実行かタスクの ID が、kantoku の付ける形ではありません",
        };
      }
      return await inspectWorktree(await regs(), place(t));
    } catch (e) {
      // 表示するとき (untouchable) に 1 行にするので、ここでは字下げしない
      return {
        kind: "foreign",
        reason: `状態を確かめられません: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  };
  /** 登録を読み直して、いまの様子を調べる。最初の一覧は、消す直前の判断には使わない */
  const inspectNow = (t: TaskRecord) => inspect(t, () => refreshRegistrations(registrations));

  const seen = sightExecutor(record);
  // 作り始めてから created を記録するまでに落ちたタスク。残ったものが kantoku の作ったものだと確かめられたら、created と同じに扱う。
  // 動いている実行 (と、何も消さないとき) は、作っている途中かもしれないので、確かめない
  const place = (t: TaskRecord) => ({
    runId: record.id,
    taskId: t.id,
    recorded: t.worktree,
    recordedRepo: record.repo,
  });
  const interrupted = (t: TaskRecord): t is TaskRecord & { creationMark: string } =>
    !t.created && t.creationMark !== undefined && isTaskId(record.id) && isTaskId(t.id);
  const creating = record.status === "running" && (!force || seen.state === "alive");
  for (const t of creating ? [] : record.tasks) {
    if (!interrupted(t)) continue;
    if (!(await madeByKantoku(registrations, place(t), branchName(record.id, t.id), t.creationMark)))
      continue;
    t.created = true;
    try {
      // 途中までしか消せなかったときに、残りを次の clean で消せるように記録する
      opts.onAdopt?.(t.id);
    } catch {
      // 記録できなくても (ディスクの不足など)、確かめてあるので片付ける
    }
  }

  // 既存のブランチや worktree と衝突して作れなかったタスクは、他人のものなので、調べも消しもしない
  const states = new Map<TaskRecord, WorktreeState>();
  for (const t of record.tasks) if (t.created) states.set(t, await inspect(t, async () => registrations));
  /** ディレクトリごとの、使っているプロセス。確かめられない環境では undefined */
  const scan = () => {
    const dirs = [...states.values()].flatMap((s) => (presentDir(s) ? [s.dir] : []));
    return dirs.length ? (opts.processesUsingDirs ?? processesUsingDirs)(dirs) : new Map<string, number[]>();
  };

  if (record.status === "running") {
    const executor = seen.state === "alive" || seen.why === "unverified";
    if (!force) {
      err(`実行 ${shownId} は実行中として記録されているので、片付けません\n`);
      if (executor) err(`  実行を動かしているプロセス: pid ${record.pid}\n`);
      if (seen.why === "hidden") {
        err(
          `  実行を動かしているプロセス（pid ${record.pid}）は、ここからは見えない場所（別のコンテナなど）のもので、動いているかを確かめられません\n`,
        );
      }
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
          `  動かしていたプロセスが落ちたのなら、残っているプロセスを止め、kantoku close ${shownId} で記録を閉じてから、やり直してください。\n` +
          "  閉じずに片付けるなら、残したい変更をコミットしてから --force を付けてください。\n" +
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

  /** kantoku が付けた名前のブランチか。記録の値を信じて消すと、利用者のブランチを消しかねない */
  const ownBranch = (t: TaskRecord) =>
    isTaskId(record.id) && isTaskId(t.id) && t.branch === branchName(record.id, t.id);
  /** --delete-branches で、これから消すブランチ。残すと分かったものは、その時点で外す */
  const doomed = new Set<string>();

  /**
   * 作業がタスクのブランチに入らないまま終わったタスクで、作業のあるコミット (エラーの理由に書いて、記録したもの) が
   * どのブランチにもタグにもなければ、その理由。worktree の HEAD の reflog が消えると、たどれなくなる。
   * 終わったときにブランチにあったのなら、状態によらず確かめない。そのあとで外れたのは、利用者がブランチを書き直したか、
   * squash マージなどをして消したから (確かめると、ふつうに使い終えた実行を片付けられない)
   */
  const lostCommit = async (t: TaskRecord): Promise<Reason | undefined> => {
    if (!t.commit || !t.offBranch) return undefined;
    // このタスクのブランチにある作業は、--delete-branches で消すように頼まれたもの。
    // ほかのタスクのブランチにだけあるときは、一緒に消すと、頼まれていないものまで失う
    const others = [...doomed].filter((b) => b !== t.branch);
    if (!(await unreachableCommit(repo, t.commit, others))) return undefined;
    const elsewhere = others.length > 0 && !(await unreachableCommit(repo, t.commit));
    const commit = t.commit.slice(0, 12);
    return {
      text: elsewhere
        ? "作業のあるコミットが、一緒に消すブランチにしかないので残します"
        : "作業のあるコミットが、どのブランチにもないので残します",
      detail: `${commit}。残すなら git branch <名前> ${commit} でブランチを付けてから、やり直してください。--force はたどれなくします`,
    };
  };

  // 途中で止まった実行では、コミットする前の作業が残っていることがある
  const work = new Map<TaskRecord, Reason | undefined>();
  if (!force) {
    for (const [t, s] of states) work.set(t, await workReason(repo, s));
  }
  // 親が落ちたあとに残ったエージェントの子孫などが、まだ worktree で動いていることがある。
  // 消し始める直前に確かめる (ある時点の確認なので、このあとに始まるプロセスまでは防げない)。
  // /proc を読むのには時間がかかりうるので、worktree ごとに読み直さず、1 度だけ読む。
  // 変更が残っている worktree こそ使われていることが多いので、変更の有無に関係なく確かめ、理由は両方とも伝える
  const scanned = scan();
  // 確かめられない環境では、動かしていたプロセスが落ちた (かもしれない) 実行だけを疑う。
  // その実行は、親と試行のプロセスグループしか確かめていないか、何も確かめていない
  // 動かしていたのが別のコンテナなどなら、そこに残ったプロセスは /proc を読んでも見えないので、確かめられない環境と同じに扱う
  const hidden = seen.why === "hidden";
  const doubt =
    scanned && !hidden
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
      const left = survivor(t, seen);
      if (left) {
        lines.push(
          `止められなかったプロセスが残っているかもしれないので残します: ${rel}（${sanitizeLine(left)}。先にプロセスを止めてから、やり直してください。${FORCE_NOTE}）`,
        );
      }
    }
    const reason = work.get(t);
    if (reason) {
      // プロセスの理由もあるときは、--force の案内はそちらに 1 度だけ、注意と一緒に書く
      lines.unshift(reasonLine(reason, rel, lines.length === 0));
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
    const left = survivor(t, seen);
    if (left) {
      err(
        `警告: 止められなかったプロセスが残っているかもしれないまま消します: ${rel}（${sanitizeLine(left)}。確かめて止めてください）\n`,
      );
    }
  };

  /** ほかの clean が同時に片付けたなど。残っていないので、失敗ではない */
  const alreadyGone = (rel: string) => out(`worktree は、もう片付いていました: ${rel}\n`);

  const half = (s: WorktreeState) => s.kind === "unregistered" || s.kind === "broken";
  /** いまの様子。ほかの clean が消している途中かもしれなければ、終わるのを少し待つ */
  const settled = async (t: TaskRecord): Promise<WorktreeState> => {
    let state = await inspectNow(t);
    for (let i = 0; i < SETTLE_TRIES && half(state); i++) {
      await setTimeout(SETTLE_INTERVAL_MS);
      state = await inspectNow(t);
    }
    return state;
  };

  /** 消す直前の確認。最初に調べてから時間がたっているので、登録と、消すと失う作業を確かめ直す */
  const confirm = async <K extends WorktreeState["kind"]>(
    t: TaskRecord,
    ...kinds: K[]
  ): Promise<Extract<WorktreeState, { kind: K }>> => {
    const state = await inspectNow(t);
    const rel = relOf(t);
    const refusal = untouchable(state, rel);
    if (refusal) throw new Refused(refusal);
    const expected = (s: WorktreeState): s is Extract<WorktreeState, { kind: K }> =>
      kinds.some((k) => k === s.kind);
    if (!expected(state)) {
      throw new Refused(`確かめている間に様子が変わったので残します: ${rel}（やり直してください）`);
    }
    const known: WorktreeState = state;
    if (!force && (known.kind === "normal" || known.kind === "missing")) {
      const reason = await registrationReason(repo, known)
        .then(async (found) => found ?? (await lostCommit(t)))
        .catch((e) => unknownWork(known, e));
      if (reason) throw new Refused(reasonLine(reason, rel));
    }
    return state;
  };

  /** Git では消せないディレクトリを、中身ごと消す (--force のときだけ呼ぶ) */
  const removeDirectory = async (t: TaskRecord, users: number[]): Promise<void> => {
    const rel = relOf(t);
    const state = await confirm(t, "broken", "unregistered");
    try {
      await (opts.removeDir ?? removeTree)(state.dir);
      // ディレクトリが先、登録があと。途中で失敗しても、もう一度 --force で続きから片付けられる
      if (state.kind === "broken") {
        await removeWorktree(repo, state.path, { budget, check: () => confirm(t, "missing") });
      }
    } catch (e) {
      if (e instanceof HalfMadeRegistrationError || e instanceof Refused) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      const cause = users.length
        ? `使っているプロセス（pid ${users.join(", ")}）が書き込みを続けているようです。止めてから、もう一度 --force で実行してください`
        : code === "EACCES" || code === "EPERM"
          ? "消す権限のないファイルがあります。権限を直してから、もう一度 --force で実行してください"
          : "書き込みを続けているプロセスがないか確かめてから、もう一度 --force で実行してください";
      throw new Refused(`途中までしか消せませんでした: ${rel}（${cause}。${messageOf(e)}）`);
    }
  };

  /** worktree と登録を消す。消さなかったか、消しきれなかったら、理由を Refused で投げる */
  const remove = async (
    t: TaskRecord,
    state: Exclude<WorktreeState, { kind: "absent" | "locked" | "foreign" }>,
    users: number[],
  ): Promise<void> => {
    const rel = relOf(t);
    if (state.kind === "broken" || state.kind === "unregistered") return removeDirectory(t, users);
    try {
      // 確認のあとに書き込まれた変更は、削除する Git がもう一度確かめて断る。
      // ディレクトリがなければ、--force でも付けずに呼ぶ (確かめたあとに戻っていたら、Git に中の変更を確かめさせる)
      await removeWorktree(repo, state.path, {
        force: force && state.kind === "normal",
        budget,
        check: () => confirm(t, state.kind),
      });
    } catch (e) {
      if (e instanceof HalfMadeRegistrationError || e instanceof Refused) throw e;
      // Git は、中身を消しきれなくても、先に登録を消してしまう
      if (force && half(await inspectNow(t))) return removeDirectory(t, users);
      const after = await settled(t);
      if (half(after)) {
        throw new Refused(
          `途中までしか消せませんでした: ${rel}（${messageOf(e)}。残りは、中を確かめてから --force で消してください）`,
        );
      }
      const refusal = untouchable(after, rel);
      if (refusal) throw new Refused(refusal);
      if (e instanceof GitError && e.stderr.includes("containing submodules") && !force) {
        throw new Refused(reasonLine(SUBMODULE, rel));
      }
      const hint = force ? "" : "。中を確かめて、消してよければ --force を付けてください";
      throw new Refused(`削除できないので残します: ${rel}（${messageOf(e)}${hint}）`);
    }
  };

  /** worktree を片付ける。残したら理由を表示して false */
  const cleanOne = async (t: TaskRecord, state: WorktreeState): Promise<boolean> => {
    const rel = relOf(t);
    // はじめから壊れていたのなら、待っても変わらない
    const isGone = async () => (await (half(state) ? inspectNow(t) : settled(t))).kind === "absent";
    if (state.kind === "absent") return true;
    const users = presentDir(state) ? (scanned?.get(state.dir) ?? []) : [];
    const refusal = untouchable(state, rel);
    if (!force && !work.get(t) && (state.kind === "normal" || state.kind === "missing")) {
      // ほかのタスクのブランチを消すかが分かってくるので、始めにまとめてではなく、ここで確かめる
      work.set(t, await lostCommit(t).catch((e) => unknownWork(state, e)));
    }
    const lines = refusal ? [refusal] : force ? [] : refusals(t, state, users);
    if (lines.length || state.kind === "locked" || state.kind === "foreign") {
      if (await isGone()) {
        alreadyGone(rel);
        return true;
      }
      for (const line of lines) keep(line);
      return false;
    }
    if (force && presentDir(state)) warn(t, users);
    try {
      await remove(t, state, users);
    } catch (e) {
      if (e instanceof HalfMadeRegistrationError) throw e;
      if (await isGone()) {
        alreadyGone(rel);
        return true;
      }
      keep(e instanceof Refused ? e.message : `片付けに失敗しました: ${rel}（${messageOf(e)}）`);
      return false;
    }
    out(
      state.kind === "missing"
        ? `worktree の登録を削除: ${rel}（ディレクトリはもうありません）\n`
        : `worktree を削除: ${rel}\n`,
    );
    return true;
  };

  const removeBranch = async (t: TaskRecord): Promise<void> => {
    // どの版の kantoku も、この名前だけを付けている
    if (!ownBranch(t)) {
      keep(`kantoku が付ける名前ではないので、ブランチを残します: ${sanitizeLine(t.branch)}`);
      return;
    }
    if (!(await branchExists(repo, t.branch))) return;
    try {
      await deleteBranch(repo, t.branch, budget);
    } catch (e) {
      if (e instanceof HalfMadeRegistrationError) throw e;
      // ほかの clean が同時に消したのなら、失敗ではない
      if (!(await branchExists(repo, t.branch))) return;
      const user = (await listWorktrees(repo, budget)).find((w) => w.branch === `refs/heads/${t.branch}`);
      keep(
        user
          ? `ほかの worktree が使っているので、ブランチを残します: ${t.branch}（${sanitizeLine(user.path)}）`
          : `ブランチを削除できません: ${sanitizeLine(t.branch)}（${messageOf(e)}）`,
      );
      return;
    }
    out(`ブランチを削除: ${t.branch}\n`);
  };

  if (opts.deleteBranches) {
    for (const [t, s] of states) {
      const users = presentDir(s) ? (scanned?.get(s.dir) ?? []) : [];
      const stays = untouchable(s, relOf(t)) ?? (force ? undefined : refusals(t, s, users)[0]);
      if (ownBranch(t) && !stays) doomed.add(t.branch);
    }
  }
  for (const t of record.tasks) {
    const state = states.get(t);
    if (!state) {
      if (interrupted(t)) {
        const branch = branchName(record.id, t.id);
        const present = await pathPresent(t.worktree);
        const rests = [
          ...(present ? [relOf(t)] : []),
          ...((await branchExists(repo, branch)) ? [branch] : []),
        ];
        if (rests.length) {
          keep(
            creating
              ? `動いている実行が、まだ作っている途中かもしれないので残します: ${rests.join("、")}（--force でも消しません。実行が終わってから、やり直してください）`
              : `worktree を作っている途中で止まった実行の残りのようですが、kantoku が作ったものだと確かめられないので残します: ${rests.join("、")}（--force でも消しません。中を確かめて、手で片付けてください）`,
          );
        }
        continue;
      }
      if (await pathPresent(t.worktree)) {
        out(`kantoku が作ったものではないので残します: ${relOf(t)}\n`);
      }
      continue;
    }
    const cleaned = await cleanOne(t, state);
    if (!cleaned) doomed.delete(t.branch);
    if (!cleaned || !opts.deleteBranches) continue;
    try {
      await removeBranch(t);
    } catch (e) {
      if (e instanceof HalfMadeRegistrationError) throw e;
      keep(`ブランチを削除できません: ${sanitizeLine(t.branch)}（${messageOf(e)}）`);
    }
    // 消したか、消せずに残った
    doomed.delete(t.branch);
  }
  if (!opts.deleteBranches) {
    out("ブランチは残しています。消すときは --delete-branches を付けてください\n");
  }
  return kept ? 1 : 0;
}
