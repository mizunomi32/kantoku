import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  mkdirSync,
  openSync,
  type Stats,
  statSync,
} from "node:fs";
import { lstat, unlink } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  impossiblePid,
  isZombieStat,
  kantokuDir,
  ownIdentity,
  processAlive,
  readProcStat,
  sight,
} from "@kantoku/core";
import {
  DaemonAlreadyRunningError,
  DaemonFileRemoveError,
  type DaemonInfo,
  daemonFilePath,
  readDaemonFile,
  removeDaemonFile,
  sameInstance,
} from "./daemon-file.ts";

export { impossiblePid, isZombieStat, type Sight, sight } from "@kantoku/core";

/**
 * daemon.json の所有権。リポジトリの daemon は、起動の始めから、daemon.json を消し終えるまで、.kantoku/daemon.lock をロックし続ける。
 * daemon.json を片付ける・置く・消すのは、このロックを持つものだけ (CLI が残ったファイルを片付けるときも、その間だけ持つ)。
 *
 * ロックは、専用の空の SQLite のファイルに BEGIN IMMEDIATE で掛ける。中身は書かない。
 * - Node には flock がない。SQLite (unix) は fcntl のロックを使うので、持ち主が SIGKILL や電源断で終わっても、OS が必ず外す。
 *   残ったロックを片付ける処理 (それ自体が競合する) が要らない。子プロセス (エージェント) にも引き継がれない
 * - 同じマシンの中なら、pid やネットワークの名前空間が違うコンテナの間でも効く (ロックはファイルに付く)
 * - BEGIN IMMEDIATE のロック (RESERVED) は 1 つのバイトを取り合うだけなので、同時に試みても、必ずどれか 1 つは取れる
 *   (EXCLUSIVE は、読み取りのロックどうしがぶつかって、どれも取れないことがある)
 * - NFS では、サーバーのロックが効く設定ならマシンの間でも効く。効かない設定 (nolock など) や、ロックを伝えない共有
 *   (仮想マシンとホストの間の共有など) では、ロックは何も防がない。そのときも、daemon.json の確認 (sight) と、link での公開は残る
 * - ロックが取れたことを「daemon.json の daemon はもういない」証拠には使わない。前の版の daemon はロックを持たず、
 *   ロックが伝わらない場所の daemon も持っていないように見えるため。取れなかったことは「ほかにいる」証拠になる
 *
 * ロックには 2 つの段階がある (tryDaemonLock と announce)。
 * - RESERVED: 所有権そのもの。取れるのは 1 つだけ。CLI が片付けの間に持つのは、これだけ
 * - EXCLUSIVE (取れるまでは PENDING): 起動する daemon が、RESERVED を持ったまま重ねて取る。読み取りのロックも断るので、
 *   ほかのプロセスは、読み取り専用で開いて読んでみるだけで、daemon がいることを確かめられる (daemonLockHeld)。
 *   読み取りのロックは RESERVED とぶつからないので、確かめる側が、起動する daemon の所有権を奪うことはない
 *
 * 注意: fcntl のロックは、同じプロセスがそのファイルを別に開いて閉じるだけで外れる。このファイルは SQLite 以外で開かない。
 * ファイルは消さない (消すと、開いているものと新しく作ったものとで、別々のロックになる)
 */
export interface DaemonLock {
  /** ロックしているファイルの ID (デバイスと inode の番号)。実行の記録に入れる (core の sightExecutor)。分からなければ undefined */
  readonly id: string | undefined;
  /** daemon がいることを、daemonLockHeld で見えるようにする。所有権には影響しない */
  announce(): void;
  release(): void;
}

export const DAEMON_LOCK = "daemon.lock";

export function daemonLockPath(repo: string): string {
  return path.join(kantokuDir(repo), DAEMON_LOCK);
}

/** daemon.lock だけに問題があるときの直し方。ほかのプロセスがロックしていると分かっているときは、使わない */
export const DAEMON_LOCK_ADVICE =
  "  このファイルを開いているプロセスがなければ、.kantoku/daemon.lock を消してかまいません（次の起動が作り直します）。\n" +
  "  消す前に、sudo fuser .kantoku/daemon.lock などで、daemon が動いていないことを確かめてください" +
  "（ほかの利用者のプロセスは、root でないと見えません。別のコンテナのプロセスは、その中かホストでないと見えません）";

/**
 * daemon.lock をロックできなかった (ほかが持っているのではなく、開けない・書けない・SQLite のファイルではない)。
 * directory は、原因が .kantoku/ やファイルシステムにある (daemon.lock だけを直しても、daemon.json も作れず消せない) か。
 * そうでなければ daemon.lock だけの問題なので、直し方も伝える
 */
export class DaemonLockError extends Error {
  readonly reason: string;
  readonly directory: boolean;
  constructor(reason: string, cause: unknown, opts: { directory?: boolean; owner?: number } = {}) {
    super(
      opts.directory
        ? `.kantoku/daemon.lock をロックできません (${reason})。\n` +
            "  .kantoku ディレクトリの権限や、ファイルシステムが読み取り専用でないかを確かめてください"
        : `.kantoku/daemon.lock をロックできません (${reason}${opts.owner !== undefined ? `。所有者は、ほかの利用者 (uid ${opts.owner})` : ""})。\n` +
            DAEMON_LOCK_ADVICE,
      { cause },
    );
    this.name = "DaemonLockError";
    this.reason = reason;
    this.directory = opts.directory === true;
  }
}

/** 持っているロック。参照がなくなると、接続が GC で閉じて、ロックが外れてしまう */
const held = new Set<DatabaseSync>();

const SQLITE_BUSY = 5;
/** errcode には拡張コードも入るので、下位 8 ビットで見る */
const isBusy = (e: unknown): boolean =>
  (Number((e as { errcode?: unknown } | undefined)?.errcode) & 0xff) === SQLITE_BUSY;

/** announce で、読んでいる途中のものが終わるのを待つ時間。読むのは一瞬なので、短くてよい (この間、プロセス全体が止まる) */
const ANNOUNCE_WAIT_MS = 100;

/** 書けない理由 (EROFS など)。書けるなら undefined */
function writeDenied(target: string): string | undefined {
  try {
    accessSync(target, constants.W_OK);
    return undefined;
  } catch (e) {
    return String((e as NodeJS.ErrnoException).code);
  }
}

/** SQLite のエラーからは分からない errno と、それがディレクトリのせいか、ファイルだけのせいかを、書き込みを確かめて求める */
function lockFailure(file: string, e: unknown): DaemonLockError {
  const directory = writeDenied(path.dirname(file));
  if (directory !== undefined) return new DaemonLockError(directory, e, { directory: true });
  const denied = writeDenied(file);
  if (denied !== undefined && denied !== "ENOENT") {
    let owner: number | undefined;
    try {
      owner = statSync(file).uid;
    } catch {
      // 所有者は分からないまま伝える
    }
    return new DaemonLockError(
      denied,
      e,
      owner !== undefined && owner !== process.geteuid?.() ? { owner } : {},
    );
  }
  // 文にはパスが入る。その改行で、別の行を装えないようにする
  return new DaemonLockError(String((e as NodeJS.ErrnoException)?.message ?? e).replaceAll("\n", "\\n"), e);
}

/**
 * 空の daemon.lock を作る。もうあれば何もしない。
 *
 * もうあるファイルは開かない (開いて閉じると、このプロセスが持っているロックが外れる)。
 * 作ってから閉じるまでに同じプロセスがロックを取らないよう、間に非同期の処理を挟まない。
 *
 * 所有者と権限は .kantoku/ に合わせる。使えるのは、そのディレクトリに書ける人にする。中身は空で、秘密はない。開ける人は
 * ロックを持って daemon の起動を妨げられるが、ディレクトリに書ける人は、もともと daemon.json もこのファイルも置き換えられる。
 * 逆に作った人だけのものにすると、root で 1 度コマンドを使っただけで持ち主が起動できなくなり、グループで共有するリポジトリでは、
 * 最初の 1 人しか起動できなくなる。sticky の付いたディレクトリでは、書ける人でもほかの人のファイルは消せないので、広げない。
 * 合わせられなくても (権限がない、対応していないファイルシステム)、作った人は使えるので、失敗にはしない。
 *
 * 合わせる相手は、ファイルを実際に作ったディレクトリでなければならない。パスを 2 度たどると、その間に .kantoku/ を
 * すり替えられて、root だけのディレクトリに作ったファイルを、別のディレクトリの持ち主に渡してしまう。
 * Node には openat がないので、開いたディレクトリの /proc/self/fd を通して作る。使えない環境では、合わせない
 */
function createLockFile(file: string): void {
  const dirFd = openSync(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const dir = fstatSync(dirFd);
    const through = `/proc/self/fd/${dirFd}`;
    const pinned = sameFile(through, dir);
    let fd: number;
    try {
      fd = openSync(pinned ? path.join(through, path.basename(file)) : file, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
      throw e;
    }
    try {
      if (pinned) matchDirectory(fd, dir);
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dirFd);
  }
}

function sameFile(target: string, st: Stats): boolean {
  try {
    const found = statSync(target);
    return found.dev === st.dev && found.ino === st.ino;
  } catch {
    return false;
  }
}

/** 作ったばかりのファイルの所有者と権限を、それを作ったディレクトリに合わせる */
function matchDirectory(fd: number, dir: Stats): void {
  const made = fstatSync(fd);
  const uid = process.geteuid?.() === 0 ? dir.uid : made.uid;
  let gid = made.gid;
  try {
    if (uid !== made.uid || dir.gid !== made.gid) fchownSync(fd, uid, dir.gid);
    gid = dir.gid;
  } catch {
    // 作った人のもののまま使う
  }
  if (dir.mode & 0o1000) return;
  const others = (dir.mode & 0o002) !== 0;
  // グループを合わせられなかったファイルを、関係のないグループに広げない (だれでも書けるなら、広げても同じ)
  const group = others || ((dir.mode & 0o020) !== 0 && gid === dir.gid);
  try {
    fchmodSync(fd, 0o600 | (group ? 0o060 : 0) | (others ? 0o006 : 0));
  } catch {
    // 作った人だけのもののまま使う
  }
}

/** ファイルの ID (デバイスと inode の番号)。ファイルは開かない (開いて閉じると、ロックが外れる)。分からなければ undefined */
function fileId(file: string): string | undefined {
  try {
    const st = statSync(file, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
}

/** ロックを取る。ほかのプロセス (またはこのプロセスのほかの daemon) が持っていれば、待たずに undefined */
export function tryDaemonLock(repo: string): DaemonLock | undefined {
  const file = daemonLockPath(repo);
  let db: DatabaseSync | undefined;
  let before: string | undefined;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    createLockFile(file);
    before = fileId(file);
    db = new DatabaseSync(file, { timeout: 0 });
    // ジャーナルのファイルを作らせない (落ちたときに残ると、次に開いたものが復旧しようとする)
    db.exec("PRAGMA journal_mode = MEMORY");
    // 一度取ったロックを、閉じるまで手放さない。announce で、RESERVED を持ったまま EXCLUSIVE を取りに行くため
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    db?.close();
    if (isBusy(e)) return undefined;
    throw lockFailure(file, e);
  }
  const locked = db;
  held.add(locked);
  // 開く前と、ロックしたあとで同じなら、ロックしているのはそのファイル。間に差し替えられていたら、別のファイルの ID を
  // 記録しないように、分からないことにする (間違った ID は、動いている daemon をいないものと誤らせる)
  const id = before !== undefined && fileId(file) === before ? before : undefined;
  return {
    id,
    announce() {
      // locking_mode = EXCLUSIVE なので、ROLLBACK しても RESERVED は残る。
      // 読んでいる途中のものがいて EXCLUSIVE が取れなくても、PENDING が残り、そのあとに読むものは断られる
      locked.exec(`ROLLBACK; PRAGMA busy_timeout = ${ANNOUNCE_WAIT_MS}`);
      try {
        locked.exec("BEGIN EXCLUSIVE");
      } catch (e) {
        if (!isBusy(e)) throw e;
      }
    },
    release() {
      if (held.delete(locked)) locked.close();
    },
  };
}

/**
 * daemon が daemon.lock を持っているか (起動の途中と、止まりかけも含む)。確かめられなければ undefined。
 * 読み取り専用で開いて読んでみるだけで、ファイルを作らず、読み取り専用のファイルシステムでも使える。
 * 読み取りのロックは、起動する daemon が取る RESERVED とぶつからないので、同時の起動を失敗させない
 */
export function daemonLockHeld(repo: string): boolean | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(daemonLockPath(repo), { readOnly: true, timeout: 0 });
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    return false;
  } catch (e) {
    return isBusy(e) ? true : undefined;
  } finally {
    db?.close();
  }
}

/**
 * daemon.json の daemon が動いているか。接続はせず、分かることだけで決める (応答を確かめるのは CLI の役目)。
 * holding は、呼び出し側がロックを持っているか。シグナルは確認の 0 だけで、pid 1 以下と、見えない場所のプロセスには送らない
 */
function verdict(info: DaemonInfo, holding: boolean): "running" | "stale" | "unsure" {
  if (impossiblePid(info.pid)) return "stale";
  const self = ownIdentity();
  const stat = readProcStat(self, info.pid);
  const see = sight(info, self, () => stat, processAlive);
  if (see.process === "gone") return "stale";
  if (see.process === "hidden") return "unsure";
  // このプロセスの pid が書かれているのに、ロックが取れた。いま動いている daemon のものではない
  // (前の代の daemon か、daemon.json を消せずに止まった、このプロセスの前の daemon)
  if (holding && info.pid === process.pid) return "stale";
  if (see.process === "same") return isZombieStat(stat) ? "stale" : "running";
  if (see.process === "other" && see.here) return "stale";
  if (info.pid === 1) return "unsure";
  if (!processAlive(info.pid) || isZombieStat(stat)) return "stale";
  return see.process === "other" ? "unsure" : "running";
}

const LOCK_POLL_MS = 25;
/**
 * 起動のとき、ロックを待つ時間。持っているのが、残ったファイルを片付けている CLI や、止まりかけの daemon、
 * 起動に失敗しかけている daemon なら、すぐに外れる。動いている daemon がいると daemon.json から分かれば、待たずにやめる
 */
export const DEFAULT_LOCK_WAIT_MS = 2000;

/** 起動する daemon がロックを取る。ほかの daemon が持っていれば DaemonAlreadyRunningError */
export async function acquireDaemonLock(repo: string, waitMs = DEFAULT_LOCK_WAIT_MS): Promise<DaemonLock> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const lock = tryDaemonLock(repo);
    if (lock) {
      try {
        lock.announce();
      } catch (e) {
        lock.release();
        throw e;
      }
      return lock;
    }
    const info = await readDaemonFile(repo);
    const state = info && verdict(info, false);
    if (info && state === "running") throw new DaemonAlreadyRunningError(info.pid);
    if (performance.now() >= deadline) {
      throw new DaemonAlreadyRunningError(state === "unsure" ? info?.pid : undefined);
    }
    await sleep(LOCK_POLL_MS);
  }
}

/**
 * ロックを持った daemon が、daemon.json を置けるようにする。残ったファイル (その daemon がもういない、または壊れている) は片付ける。
 * ロックを持たない daemon (前の版) が動いていれば、またはいないと確かめられなければ、何も消さずに DaemonAlreadyRunningError
 */
export async function claimDaemonFile(repo: string): Promise<void> {
  const info = await readDaemonFile(repo);
  if (info) {
    const state = verdict(info, true);
    if (state !== "stale") {
      throw new DaemonAlreadyRunningError(info.pid, { unverified: state === "unsure" });
    }
    await removeDaemonFile(repo, info);
    return;
  }
  // ないか、壊れている。壊れたファイルは誰のものでもない (書きかけのファイルが見えることはない)。
  // 読めたかどうかでは決めず、その名前のものを消す (先のないシンボリックリンクは、読むと「ない」のに、公開を妨げる)
  try {
    await lstat(daemonFilePath(repo));
    await unlink(daemonFilePath(repo));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new DaemonFileRemoveError(e);
  }
}

const CLEAR_WAIT_MS = 1000;

/**
 * daemon ではないもの (CLI) が、残ったと分かった daemon.json を片付ける。消すのは info の起動が書いたものだけ。
 * 消す間はロックを持つので、同時に起動した daemon が置き直したファイルは消さない。
 * - "cleared": 消した。"changed": もうないか、別の起動のものに変わっていたので、何もしていない
 * - "busy": ほかがロックを持ったまま。ファイルは残す (ロックの持ち主が置き換えるか消す)
 * 消せなければ DaemonFileRemoveError、原因が daemon.lock だけにあれば DaemonLockError
 */
export async function clearDaemonFile(
  repo: string,
  info: DaemonInfo,
  waitMs = CLEAR_WAIT_MS,
): Promise<"cleared" | "changed" | "busy"> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    let lock: DaemonLock | undefined;
    try {
      const current = await readDaemonFile(repo);
      if (!current || !sameInstance(current, info)) return "changed";
      lock = tryDaemonLock(repo);
    } catch (e) {
      // ディレクトリやファイルシステムのせいなら、daemon.json を消せない理由でもある。daemon.lock だけの問題なら、そのまま伝える
      if (!(e instanceof DaemonLockError)) throw new DaemonFileRemoveError(e);
      throw e.directory ? new DaemonFileRemoveError({ code: e.reason }) : e;
    }
    if (lock) {
      try {
        // 上で確かめてからロックを取るまでに、変わっていることもある
        return (await removeDaemonFile(repo, info)) ? "cleared" : "changed";
      } finally {
        lock.release();
      }
    }
    if (performance.now() >= deadline) return "busy";
    await sleep(LOCK_POLL_MS);
  }
}
