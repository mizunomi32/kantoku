import { readFileSync, readlinkSync } from "node:fs";

/**
 * プロセスを見分けるための値。pid の数字は使い回されるので、一緒に記録して、あとで同じプロセスかを確かめる。
 * daemon.json と実行の記録 (ExecutorMark) に入れる。/proc がない環境と、これを記録する前の版のものにはない
 */
export interface ProcessMark {
  /** 開始時刻 (/proc/self/stat の starttime) */
  startTime?: string;
  /** pid の名前空間 (/proc/self/ns/pid のリンク先) */
  pidNs?: string;
  /** マシンの起動ごとの ID (/proc/sys/kernel/random/boot_id) */
  bootId?: string;
  /** ネットワークの名前空間。接続してよいかの判断に使うので、実行の記録には入れない */
  netNs?: string;
  /** 時刻の名前空間。違えば、startTime は比べられない */
  timeNs?: string;
}

/** 実行を動かしているプロセスの、pid 以外の記録 (RunRecord.executor) */
export interface ExecutorMark extends Omit<ProcessMark, "netNs"> {
  /**
   * 動かしていたのが daemon なら、そのあいだロックし続けていた daemon.lock の ID (デバイスと inode の番号)。
   * 使い方は sightExecutor の説明にある
   */
  daemonLock?: string;
}

/** プロセスを見分けるための、そのプロセス自身の情報。読めなかったものは入らない */
export interface ProcessIdentity extends ProcessMark {
  /**
   * /proc が、このプロセスの pid の名前空間のものか (/proc/self がこのプロセスの pid を指すか)。
   * false なら、/proc/<pid> は別の名前空間のプロセスを指すので、ほかのプロセスの確認には使えない
   */
  procTrusted: boolean;
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** このプロセスの開始時刻・pid の名前空間・マシンの起動 ID。/proc がなければどれも入らない */
export function ownIdentity(): ProcessIdentity {
  const startTime = ownStartTime();
  // /proc/self は、/proc が別の名前空間のものでも、読んでいるプロセス自身を指す。その ns/pid は本当の名前空間
  const pidNs = attempt(() => readlinkSync("/proc/self/ns/pid"));
  const netNs = attempt(() => readlinkSync("/proc/self/ns/net"));
  const timeNs = attempt(() => readlinkSync("/proc/self/ns/time"));
  const bootId = attempt(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) || undefined;
  return {
    ...(startTime !== undefined ? { startTime } : {}),
    ...(pidNs !== undefined ? { pidNs } : {}),
    ...(bootId !== undefined ? { bootId } : {}),
    ...(netNs !== undefined ? { netNs } : {}),
    ...(timeNs !== undefined ? { timeNs } : {}),
    procTrusted: attempt(() => readlinkSync("/proc/self")) === String(process.pid),
  };
}

/** /proc/<pid>/stat の中身から、プロセスの開始時刻 (22 番目の欄) を取り出す。読み取れなければ undefined */
export function parseStartTime(stat: string): string | undefined {
  // 2 番目の欄 (コマンド名) は括弧で囲まれ、空白や括弧を含み得るので、最後の ")" より後ろを数える。その直後が 3 番目の欄
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const value = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19];
  return value !== undefined && /^\d+$/.test(value) ? value : undefined;
}

/** このプロセスの開始時刻。/proc がない、または読めなければ undefined */
export function ownStartTime(
  read: () => string = () => readFileSync("/proc/self/stat", "utf8"),
): string | undefined {
  try {
    return parseStartTime(read());
  } catch {
    return undefined;
  }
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
 * | 起動 ID が違い、pid の名前空間が同じで、その pid が、もういない | "gone" | 送らない | (応答を確かめずに片付ける) |
 * | 起動 ID が違い、pid の名前空間が同じ (上のほか)              | "hidden"  | 送らない | 残す                     |
 * | 起動 ID が違う (pid の名前空間は違う、または分からない)      | "hidden"  | 送らない | 残す                     |
 * | pid の名前空間が違う (daemon.json にあり、読む側と違う)      | "hidden"  | 送らない | 残す                     |
 * | ネットワークの名前空間が違い、here でないか、開始時刻がない  | "hidden"  | 送らない | 残す                     |
 * | daemon.json に開始時刻がない                                 | "unknown" | pid で送る | 片付ける (PID 1 は残す) |
 * | /proc が読む側の名前空間のものではない                       | "hidden"  | 送らない | 残す                     |
 * | 時刻の名前空間が違う                                         | "hidden"  | 送らない | 残す                     |
 * | /proc の開始時刻が同じ                                       | "same"    | 送る (PID 1 は送らない) | 片付ける (PID 1 は残す) |
 * | /proc の開始時刻が違う、またはプロセスがない                 | "other"   | 送らない | 片付ける                 |
 *
 * - "gone": その名前空間は、いまは読む側のもの。そこで動いていた daemon が別の起動 ID を見ていたのなら、ふつうは再起動の前のもの。
 *   ただし、同じ名前空間でも、起動 ID が違って見えることがある (boot_id を差し替えるコンテナで、/proc をマウントし直したとき)。
 *   そこで、その pid が開始時刻の違う別のものだと /proc で分かったときと、/proc になく、シグナル 0 (isAlive) でもいないと
 *   分かったときだけにする。/proc になくてもシグナル 0 ではいるもの (hidepid で隠した /proc) と、確かめられないものは "hidden"。
 *   PID 1 にはシグナル 0 も送らないので、/proc になければ "hidden"
 *   起動 ID だけでは決めない (コンテナごとに別の起動 ID を見せる環境がある。pid の名前空間も違えば、別のコンテナで動いているかもしれない)。
 *   ホストの最初の pid の名前空間の番号は、再起動しても変わらない
 * - "hidden": そのプロセスは、ここからは見えない、または開始時刻を比べられない。同じ番号の pid は別のプロセスかもしれないので、
 *   確認 (シグナル 0) も含めてシグナルを送らない。つながらなくても、止まっているとは言えない
 * - "same": その daemon のプロセス
 * - "other": その daemon のプロセスは、ここにはもうない。その pid にはシグナルを送らない
 * - "unknown": 比べるものがない (前の版や、/proc のない環境が書いたもの)。pid の有無と応答で判断する
 *
 * connect: 起動 ID かネットワークの名前空間が違えば false。読む側から見える同じアドレスとポートは、daemon のものではない (ほかの利用者が
 * 待ち受けているかもしれない) ので、トークンを送らない。応答で確かめられないので、process は値がそろっているときだけ "same" / "other" になる。
 * 起動 ID が違えば、ネットワークの名前空間の番号が同じでも false。番号は 1 つのカーネルの中でしか意味を持たず、別のマシンや
 * 再起動の前のものと、たまたま同じになる。起動 ID を別に見せるコンテナがホストのネットワークを使っているときも、別のマシンと
 * 見分けられないので、つながない (受け入れている制限)。"gone" は、起動 ID が違うときだけなので、いつも false
 *
 * otherBoot: 起動 ID が、両方にあって違う。つながない理由を伝えるため
 *
 * here: 起動 ID と pid の名前空間が、どちらも両方にあって同じ。同じマシンの、同じ pid の名前空間で動いた daemon と言える。
 * 「違うとは言えない」(どちらかにない) より強い。応答で確かめずに "same" / "other" を信じてよいのは、これが true のときだけ
 */
export interface Sight {
  process: "gone" | "hidden" | "same" | "other" | "unknown";
  connect: boolean;
  otherBoot: boolean;
  here: boolean;
}

export function sight(
  info: ProcessMark & { pid: number },
  self: ProcessIdentity,
  procStat: (pid: number) => string | undefined,
  isAlive: (pid: number) => boolean,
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
    connect: !bootDiffers && !netDiffers,
    otherBoot: bootDiffers,
    here,
  });
  if (bootDiffers) {
    if (!samePidNs || !self.procTrusted) return seen("hidden");
    const stat = procStat(info.pid);
    // /proc に見えないだけのことがある (hidepid で隠した /proc)。PID 1 にはシグナル 0 も送らないので、確かめられない
    if (stat === undefined) return seen(info.pid <= 1 || isAlive(info.pid) ? "hidden" : "gone");
    const started = parseStartTime(stat);
    const comparable = info.startTime !== undefined && started !== undefined;
    return seen(
      comparable && !differs(info.timeNs, self.timeNs) && started !== info.startTime ? "gone" : "hidden",
    );
  }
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
export function readProcStat(self: ProcessIdentity, pid: number): string | undefined {
  if (!self.procTrusted) return undefined;
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
}

/** プロセスが動いているか。権限がなくて確かめられないものは、動いているとみなす */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** このプロセスが動かす実行の記録に入れる値 */
export function ownExecutorMark(daemonLock?: string): ExecutorMark {
  const { procTrusted: _, netNs: __, ...mark } = ownIdentity();
  return { ...mark, ...(daemonLock !== undefined ? { daemonLock } : {}) };
}

/** 記録を読む側の、プロセスの見方。テストで差し替える */
export interface ExecutorView {
  self: ProcessIdentity;
  procStat: (pid: number) => string | undefined;
  isAlive: (pid: number) => boolean;
  /** 読む側のプロセス自身の pid */
  pid?: number;
  /** 読む側がいまロックしている daemon.lock の ID (daemon だけ) */
  heldLock?: string;
}

export function ownView(extra: Partial<ExecutorView> = {}): ExecutorView {
  const self = extra.self ?? ownIdentity();
  return {
    self,
    procStat: (pid) => readProcStat(self, pid),
    isAlive: processAlive,
    pid: process.pid,
    ...extra,
  };
}

/** 記録にある実行を動かしていたプロセスが、読む側からどう見えるか */
export interface ExecutorSight {
  /**
   * - alive: 動いている (開始時刻まで同じ)
   * - dead: もう動いていない
   * - unsure: 分からない。why が理由
   */
  state: "alive" | "dead" | "unsure";
  /**
   * - no-pid: 記録に pid がない
   * - hidden: ここからは見えない場所 (別のコンテナなど) で動いているかもしれない
   * - unverified: その pid のプロセスはあるかもしれないが、この実行を動かしているものかを確かめられない
   */
  why?: "no-pid" | "hidden" | "unverified";
  /** 動かしていた pid の名前空間ごと、もうないと確かめられた (そこの PID 1 が終わった)。そこで動いていたエージェントも残っていない */
  namespaceGone: boolean;
}

/**
 * 実行を動かしていたプロセス (executor) が、もういないと言えるか。見え方は sight で決め、足りないところだけを補う。
 * 分からないものを dead にすると、別のコンテナで動いている実行を閉じてしまうので、証拠があるときだけ dead にする。
 *
 * - 値の記録がない (前の版か、/proc のない環境) なら、pid の有無だけで決める。pid のプロセスがあれば unsure
 * - "other" でも、/proc からプロセスが見えないだけのことがある (hidepid で隠した /proc)。シグナル 0 でもいないと分かったときだけ dead
 * - 「同じ名前空間の PID 1 が、もう別のプロセス」なら、その名前空間は終わっている (PID 1 が終わると、カーネルが中のすべてを止める)
 * - "hidden" でも、次がすべてそろえば dead: 記録の pid が 1、起動 ID が同じ、記録の daemon.lock と同じファイルを、いまこの
 *   プロセスがロックしている。再起動したコンテナは pid の名前空間の番号が変わるので、番号だけでは、別のコンテナと見分けられない。
 *   daemon は動いている間ずっとロックを持つので、同じカーネル (起動 ID が同じ) の同じファイルのロックを取れたなら、その daemon は終わっている。
 *   ファイルの番号まで比べるのは、daemon.lock を消して作り直すと、別々のロックになるため (開いているファイルの番号は使い回されない)。
 *   PID 1 に限るのは、そうでない daemon が落ちても、エージェントはその名前空間に残っているかもしれないため
 * - 起動 ID だけが違い、pid も pid の名前空間も daemon.lock も、いまロックしているこの daemon 自身と同じなら dead。daemon が PID 1 で
 *   動く仮想マシンを再起動したとき、開始時刻 (起動からの時間) まで同じになり、sight では動いているものと見分けられない。
 *   名前空間の番号は同じカーネルの中で重ならないので、同じ番号の名前空間の同じ pid で前に動いていたものは、もういない。
 *   ロックも比べるのは、このプロセスの中で daemon とは別に動いている実行 (runTasks など) と、同じ番号を持つ別のマシンのものを
 *   除くため。記録の開始時刻が同じなので、別のプロセスだったとまでは言えず、残ったエージェントは別に確かめる
 *
 * pid 1 以下には、確認 (シグナル 0) も含めてシグナルを送らない
 */
export function sightExecutor(
  run: { pid?: number; executor?: ExecutorMark },
  view: ExecutorView = ownView(),
): ExecutorSight {
  const { pid, executor = {} } = run;
  const seen = (state: "alive" | "dead", namespaceGone = false): ExecutorSight => ({ state, namespaceGone });
  const unsure = (why: NonNullable<ExecutorSight["why"]>): ExecutorSight => ({
    state: "unsure",
    why,
    namespaceGone: false,
  });
  if (pid === undefined) return unsure("no-pid");
  const stat = impossiblePid(pid) ? undefined : view.procStat(pid);
  const see = sight({ ...executor, pid }, view.self, () => stat, view.isAlive);
  switch (see.process) {
    case "gone":
      // 起動 ID が違うだけでは、名前空間ごとなくなったとは言えない (同じ名前空間で違って見えることがある)。エージェントは別に確かめる
      if (stat !== undefined) return seen("dead", pid === 1);
      break;
    case "same":
      return seen(isZombieStat(stat) ? "dead" : "alive");
    case "hidden": {
      const { bootId, daemonLock } = executor;
      const lockTaken = daemonLock !== undefined && daemonLock === view.heldLock;
      const sameBoot = bootId !== undefined && bootId === view.self.bootId;
      if (pid === 1 && sameBoot && lockTaken) return seen("dead", true);
      const sameNs = executor.pidNs !== undefined && executor.pidNs === view.self.pidNs;
      if (see.otherBoot && sameNs && pid === view.pid && lockTaken) return seen("dead");
      // 同じ名前空間なのに、/proc や起動 ID で確かめられないだけなら、下で pid の有無を見る
      if (!sameNs) return unsure("hidden");
      break;
    }
    case "other":
      // 同じ pid に、開始時刻の違うプロセスがいる
      if (see.here && stat !== undefined && parseStartTime(stat) !== undefined)
        return seen("dead", pid === 1);
      break;
    default:
  }
  return pid <= 1 || view.isAlive(pid) ? unsure("unverified") : seen("dead");
}

/** 試行のプロセスグループが残っているかもしれないか。pid が分からない印 (PID_SPAWNING) などは、残っているものとして扱う */
export const groupMayRemain = (pgid: number, isGroupAlive: (pgid: number) => boolean): boolean =>
  pgid <= 1 || isGroupAlive(pgid);
