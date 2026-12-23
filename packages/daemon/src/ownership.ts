import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { kantokuDir, processAlive } from "@kantoku/core";
import {
  DaemonAlreadyRunningError,
  DaemonFileRemoveError,
  type DaemonInfo,
  daemonFilePath,
  ownIdentity,
  type ProcessIdentity,
  parseStartTime,
  readDaemonFile,
  removeDaemonFile,
  sameInstance,
} from "./daemon-file.ts";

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
 * 注意: fcntl のロックは、同じプロセスがそのファイルを別に開いて閉じるだけで外れる。このファイルは SQLite 以外で開かない。
 * ファイルは消さない (消すと、開いているものと新しく作ったものとで、別々のロックになる)
 */
export interface DaemonLock {
  release(): void;
}

export const DAEMON_LOCK = "daemon.lock";

export function daemonLockPath(repo: string): string {
  return path.join(kantokuDir(repo), DAEMON_LOCK);
}

/** daemon.lock をロックできなかった (ほかが持っているのではなく、開けない・書けない・SQLite のファイルではない) */
export class DaemonLockError extends Error {
  readonly reason: string;
  constructor(reason: string, cause: unknown) {
    super(`.kantoku/daemon.lock をロックできません (${reason})`, { cause });
    this.name = "DaemonLockError";
    this.reason = reason;
  }
}

/** 持っているロック。参照がなくなると、接続が GC で閉じて、ロックが外れてしまう */
const held = new Set<DatabaseSync>();

const SQLITE_BUSY = 5;

/** SQLite のエラーからは分からない errno (EROFS など) を、書き込みを確かめて求める */
function lockFailure(file: string, e: unknown): DaemonLockError {
  for (const target of [path.dirname(file), file]) {
    try {
      accessSync(target, constants.W_OK);
    } catch (denied) {
      return new DaemonLockError(String((denied as NodeJS.ErrnoException).code), e);
    }
  }
  return new DaemonLockError(String((e as NodeJS.ErrnoException)?.message ?? e), e);
}

/** ロックを取る。ほかのプロセス (またはこのプロセスのほかの daemon) が持っていれば、待たずに undefined */
export function tryDaemonLock(repo: string): DaemonLock | undefined {
  const file = daemonLockPath(repo);
  let db: DatabaseSync | undefined;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      // 本人だけが読める形で作る。もうあるファイルは開かない (開いて閉じると、このプロセスが持っているロックが外れる)。
      // 作ってから閉じるまでに同じプロセスがロックを取らないよう、間に何も挟まない
      closeSync(openSync(file, "wx", 0o600));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    db = new DatabaseSync(file, { timeout: 0 });
    // ジャーナルのファイルを作らせない (落ちたときに残ると、次に開いたものが復旧しようとする)
    db.exec("PRAGMA journal_mode = MEMORY");
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    db?.close();
    if ((Number((e as { errcode?: unknown }).errcode) & 0xff) === SQLITE_BUSY) return undefined;
    throw lockFailure(file, e);
  }
  const locked = db;
  held.add(locked);
  return {
    release() {
      if (held.delete(locked)) locked.close();
    },
  };
}

/**
 * daemon.json を書いたプロセスが、読む側 (self) からどう見えるか。pid の数字だけでは分からないので、daemon が書き残したもの
 * (マシンの起動 ID、pid・ネットワーク・時刻の名前空間、開始時刻) を、読む側のものと比べる。
 * 「プロセスが見えるか」(process) と「接続してよいか」(connect) は別々に決める。判断はすべてここで決める。
 *
 * process: それぞれの値は「同じ」「違う」「分からない (どちらかにない)」のどれか。上から順に当てはめ、最初に合った行で決まる:
 *
 * | 条件                                                         | 見え方    | シグナル | 「いない」と分かったとき |
 * | ------------------------------------------------------------ | --------- | -------- | ------------------------ |
 * | 起動 ID が違い、pid の名前空間が同じ                         | "gone"    | 送らない | (確かめずに片付ける)     |
 * | 起動 ID が違う (pid の名前空間は違う、または分からない)      | "hidden"  | 送らない | 残す                     |
 * | pid の名前空間が違う (daemon.json にあり、読む側と違う)      | "hidden"  | 送らない | 残す                     |
 * | ネットワークの名前空間が違い、here でないか、開始時刻がない  | "hidden"  | 送らない | 残す                     |
 * | daemon.json に開始時刻がない                                 | "unknown" | pid で送る | 片付ける (PID 1 は残す) |
 * | /proc が読む側の名前空間のものではない                       | "hidden"  | 送らない | 残す                     |
 * | 時刻の名前空間が違う                                         | "hidden"  | 送らない | 残す                     |
 * | /proc の開始時刻が同じ                                       | "same"    | 送る (PID 1 は送らない) | 片付ける (PID 1 は残す) |
 * | /proc の開始時刻が違う、またはプロセスがない                 | "other"   | 送らない | 片付ける                 |
 *
 * - "gone": その名前空間は、いまは読む側のもの。そこで動いていた daemon が別の起動 ID を見ていたのなら、再起動の前のもの。
 *   起動 ID だけでは決めない (コンテナごとに別の起動 ID を見せる環境がある。pid の名前空間も違えば、別のコンテナで動いているかもしれない)。
 *   ホストの最初の pid の名前空間の番号は、再起動しても変わらない
 * - "hidden": そのプロセスは、ここからは見えない、または開始時刻を比べられない。同じ番号の pid は別のプロセスかもしれないので、
 *   確認 (シグナル 0) も含めてシグナルを送らない。つながらなくても、止まっているとは言えない
 * - "same": その daemon のプロセス
 * - "other": その daemon のプロセスは、ここにはもうない。その pid にはシグナルを送らない
 * - "unknown": 比べるものがない (前の版や、/proc のない環境が書いたもの)。pid の有無と応答で判断する
 *
 * connect: ネットワークの名前空間が違えば false。読む側から見える同じアドレスとポートは、daemon のものではない (ほかの利用者が
 * 待ち受けているかもしれない) ので、トークンを送らない。応答で確かめられないので、process は値がそろっているときだけ "same" / "other" になる。
 * "gone" も、確かめる相手がもういないので false
 *
 * here: 起動 ID と pid の名前空間が、どちらも両方にあって同じ。同じマシンの、同じ pid の名前空間で動いた daemon と言える。
 * 「違うとは言えない」(どちらかにない) より強い。応答で確かめずに "same" / "other" を信じてよいのは、これが true のときだけ
 */
export interface Sight {
  process: "gone" | "hidden" | "same" | "other" | "unknown";
  connect: boolean;
  here: boolean;
}

export function sight(
  info: DaemonInfo,
  self: ProcessIdentity,
  procStat: (pid: number) => string | undefined,
): Sight {
  /** 両方にあって、違う */
  const differs = (theirs: string | undefined, ours: string | undefined) =>
    theirs !== undefined && ours !== undefined && theirs !== ours;
  const bootDiffers = differs(info.bootId, self.bootId);
  const netDiffers = differs(info.netNs, self.netNs);
  const samePidNs = info.pidNs !== undefined && info.pidNs === self.pidNs;
  const here = samePidNs && info.bootId !== undefined && info.bootId === self.bootId;
  const seen = (process: Sight["process"]): Sight => ({
    process,
    connect: process !== "gone" && !netDiffers,
    here,
  });
  if (bootDiffers) return seen(samePidNs ? "gone" : "hidden");
  if (info.pidNs !== undefined && !samePidNs) return seen("hidden");
  if (netDiffers && !(here && info.startTime !== undefined)) return seen("hidden");
  if (info.startTime === undefined) return seen("unknown");
  if (!self.procTrusted) return seen("hidden");
  if (differs(info.timeNs, self.timeNs)) return seen("hidden");
  const stat = procStat(info.pid);
  return seen(stat !== undefined && parseStartTime(stat) === info.startTime ? "same" : "other");
}

/** /proc/<pid>/stat の中身が、終わったが親がまだ回収していないプロセス (ゾンビ) のものか */
export const isZombieStat = (stat: string | undefined): boolean =>
  // 2 つ目の欄 (コマンド名) は括弧で囲まれ、空白や括弧を含み得る。状態はその次の欄
  stat?.slice(stat.lastIndexOf(")") + 2).startsWith("Z") ?? false;

/** Linux の pid の上限 (PID_MAX_LIMIT)。これより大きい pid のプロセスはない */
const PID_MAX = 4_194_304;

/**
 * daemon のプロセスの ID としてあり得ない値。0 と負の数は、シグナルの宛先としてはプロセスグループや全プロセスを指す。
 * 1 はあり得る (コンテナの最初のプロセスとして動かした daemon) ので、ここには含めず、別に扱う
 */
export function impossiblePid(pid: number): boolean {
  return !Number.isSafeInteger(pid) || pid <= 0 || pid > PID_MAX;
}

/** /proc/<pid>/stat の中身。/proc がこのプロセスの pid の名前空間のものでなければ、読まない */
function readProcStat(self: ProcessIdentity, pid: number): string | undefined {
  if (!self.procTrusted) return undefined;
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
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
  const see = sight(info, self, () => stat);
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
    if (lock) return lock;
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
  // ないか、壊れている。壊れたファイルは誰のものでもない (書きかけのファイルが見えることはない)
  const file = daemonFilePath(repo);
  try {
    await readFile(file);
    await unlink(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new DaemonFileRemoveError(e);
  }
}

const CLEAR_WAIT_MS = 1000;

/**
 * daemon ではないもの (CLI) が、残ったと分かった daemon.json を片付ける。消すのは info の起動が書いたものだけ。
 * 消す間はロックを持つので、同時に起動した daemon が置き直したファイルは消さない。
 * ほかがロックを持ったままなら "busy" (ファイルは残す。ロックの持ち主が置き換えるか消す)。消せなければ DaemonFileRemoveError
 */
export async function clearDaemonFile(
  repo: string,
  info: DaemonInfo,
  waitMs = CLEAR_WAIT_MS,
): Promise<"cleared" | "busy"> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    let lock: DaemonLock | undefined;
    try {
      const current = await readDaemonFile(repo);
      if (!current || !sameInstance(current, info)) return "cleared";
      lock = tryDaemonLock(repo);
    } catch (e) {
      // errno (EROFS など) なら、daemon.json を消せない理由でもある。そうでなければ、daemon.lock の話だと分かるようにする
      if (!(e instanceof DaemonLockError)) throw new DaemonFileRemoveError(e);
      throw new DaemonFileRemoveError(/^E[A-Z]+$/.test(e.reason) ? { code: e.reason } : e);
    }
    if (lock) {
      try {
        await removeDaemonFile(repo, info);
        return "cleared";
      } finally {
        lock.release();
      }
    }
    if (performance.now() >= deadline) return "busy";
    await sleep(LOCK_POLL_MS);
  }
}
