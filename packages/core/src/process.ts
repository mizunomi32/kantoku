import { ChildProcess, spawn } from "node:child_process";
import {
  close,
  createWriteStream,
  mkdir,
  open,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  write,
  writev,
} from "node:fs";
import path from "node:path";
import { finished, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { makeRecordDir } from "./record-dir.ts";

/**
 * ログの書き出し先。fs.WriteStream のうち runProcess が使う部分。
 * bytesWritten は、書き込みが進んでいるかを見るのに使う
 */
export type LogSink = Writable & {
  readonly bytesWritten: number;
  /** 書き込みが進まず、あきらめるときに呼ぶ。止まった操作はまだ残っていて、終わると書き出し先の close が届く */
  onStalled?: () => void;
};

/** ログの書き出し先を開く。失敗は、例外か、返した書き出し先の error で伝える */
export type OpenLog = (file: string) => LogSink;

/** ログのファイルを追記で開く (既定の書き出し先) */
export const openLogFile: OpenLog = (file) => createWriteStream(file, { flags: "a" });

/**
 * ログのファイルを、置き場 (親のディレクトリ) がなければ作ってから、追記で開く。作れなければ、その理由を error で伝える。
 * 置き場がないままファイルを開くと、理由が「ファイルがない」(ENOENT) になり、本当の原因 (権限など) が残らない。
 * 応答しないマウントでイベントループごと (ほかのタスクや API も) 止まらないよう、同期の mkdirSync は使わない。
 * 置き場を作り終えるまでの出力は、ファイルを開くのを待つ間と同じく、書き出し先の待ちに入る
 */
export const openLogFileInNewDir: OpenLog = (file) =>
  createWriteStream(file, {
    flags: "a",
    fs: {
      open: (
        target: string,
        flags: string,
        mode: number,
        callback: (err: Error | null, fd?: number) => void,
      ) =>
        makeRecordDir(path.dirname(file), promisify(mkdir)).then(
          () => open(target, flags, mode, callback),
          (err) => callback(new Error(`ログの置き場を作れません: ${reasonOf(err, "理由は不明")}`)),
        ),
      write,
      writev,
      close,
    },
  });

/**
 * プロセスが動いている間、書き込みを待っている出力があるのに、これだけ (ミリ秒) まったく進まなければ、ログをあきらめる。
 * 書き込みが 1 回終わるたびに数え直すので、遅いだけのディスクのログは捨てない。長さの理由は docs/architecture.md に書く
 */
export const LOG_STALL_MS = 60_000;

/** logStallMs の間に、書き込みが進んだかを確かめる回数 */
const LOG_STALL_CHECKS = 10;

/**
 * ログが最後までそろっていないと分かったときの知らせ。
 * - incomplete: 書き込みに失敗した (開けない、書けない、閉じられない、書き込みが進まない)。失敗した後の出力はログにない
 * - cut: 出力を読むのを途中でやめた (outputCut)。その先の出力はログにない。書き込みの失敗と重なったときも cut で知らせる
 *   (cut のログは欠けてもいる。cut は加えて、出力そのものを読み切れていないことを表す)
 */
export interface LogIssue {
  state: "incomplete" | "cut";
  reason: string;
}

/** 出力を開いたまま残った子がいて、読むのをやめたときの理由 */
export const OUTPUT_CUT_REASON = "別のプロセスグループに移った子が出力を開いたまま残っています";

/** 止められないプロセスが残ったまま、出力が閉じるのを待たずに読むのをやめたときの理由 (何が残ったかは unstopped に書く) */
export const UNSTOPPED_CUT_REASON = "プロセスを止められず、出力が閉じるのを待つのをやめました";

/** 読むのをやめたログ (cut) の理由。読むのをやめた原因を先に書き、ログの書き込みにも失敗していれば、それを続けて書く */
export function cutLogReason(cause: string, logError?: string): string {
  return logError ? `${cause}（ログの書き込みにも失敗しました: ${logError}）` : cause;
}

/** 例外の理由。読めなければ決まった文を使う */
function reasonOf(e: unknown, fallback: string): string {
  try {
    const message = e instanceof Error ? e.message : String(e);
    return (typeof message === "string" && message) || fallback;
  } catch {
    return fallback;
  }
}

/** 書き込みの進まないログをあきらめる */
function abandonLog(log: LogSink): void {
  try {
    log.onStalled?.();
  } catch {
    // 知らせるだけなので、失敗しても、ログを閉じて先へ進む
  }
  log.destroy();
}

/** 何も書かない書き出し先。ログを開けなかったときに、代わりに置く */
function discardSink(): LogSink {
  const sink = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  return Object.assign(sink, { bytesWritten: 0 });
}

/**
 * ログに 1 回だけ書き足して閉じる。書けなかったときは理由を返す (例外は投げない)。
 * プロセスを起動せずにログへ理由だけを残すときに使う。
 * ファイルシステムが応答しなくてもタスクが止まり続けないよう、stallMs たっても終わらなければ、待つのをやめる
 */
export function appendLog(
  file: string,
  text: string,
  openLog: OpenLog = openLogFile,
  stallMs = 2_000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let log: LogSink;
    try {
      log = openLog(file);
    } catch (e) {
      resolve(reasonOf(e, "ログを開けませんでした"));
      return;
    }
    // 閉じ終わるまで待つ。閉じるときの失敗 (close) は、書き終えた知らせ (finish) の後に届く
    // 応答しない間は destroy しても閉じ終わらないことがあるので、閉じるのを待たずに返す
    const timer = setTimeout(() => {
      resolve(`ログの書き込みが ${stallMs} ミリ秒のあいだ進みません`);
      abandonLog(log);
    }, stallMs);
    finished(log, (err) => {
      clearTimeout(timer);
      resolve(err ? reasonOf(err, "ログを書き込めませんでした") : undefined);
    });
    log.end(text);
  });
}

/** 起動するプロセスの指定 */
export interface SpawnSpec {
  command: string;
  args: string[];
  /** true のとき command をシェル経由で実行する (args は使わない) */
  shell: boolean;
  /** process.env に追加する環境変数 */
  env?: Record<string, string>;
  /** 標準入力に書いて閉じる文字列。省略すると、標準入力は空 (/dev/null) */
  input?: string;
}

export interface RunProcessOptions {
  cwd: string;
  /** stdout と stderr をそのまま書き出すファイル */
  logFile: string;
  /** これを超えたらプロセスグループごと止める */
  timeoutMs: number;
  /** 中断用のシグナル。abort されたらプロセスグループごと止める */
  signal?: AbortSignal;
  /** SIGTERM を送ってから SIGKILL を送るまでの猶予 */
  killGraceMs?: number;
  /**
   * 先頭のプロセスが終わってから、出力が閉じるのを待つ時間。
   * これを過ぎても閉じなければ、読むのをやめて結果を返す
   */
  closeGraceMs?: number;
  /**
   * プロセスが動いている間、書き込みを待っている出力があるのにログがまったく進まないとき、あきらめるまでの時間
   * (既定は LOG_STALL_MS)。あきらめたら onLogIssue で知らせ (incomplete)、出力を読むのを続ける
   */
  logStallMs?: number;
  /** 保持する JSON イベントの最大数 (古いものから捨てる) */
  maxEvents?: number;
  /** 保持する出力の末尾の文字数 */
  tailChars?: number;
  /** stdout の JSON 行を 1 件読むたびに呼ばれる */
  onEvent?: (event: unknown) => void;
  /** 起動できたら、プロセスグループの ID (先頭のプロセスの pid) を渡す */
  onSpawn?: (pid: number) => void;
  /**
   * ログが最後までそろっていないと分かった時点で呼ばれる (結果を返すより前)。
   * 書き込みの失敗 (incomplete) は 1 回だけ知らせる。読むのをやめたこと (cut) は、やめたときに知らせ、そのあとで
   * 書き込みにも失敗したら、両方の原因を入れてもう 1 回知らせる。cut のあとに incomplete を知らせることはない。
   * 同期の関数を渡す (Promise を返しても待たない)。ここで例外が出たら、知らせを記録できなかったものとして扱う。ログも記録も書けないまま動かし続けないよう、
   * プロセスグループを止め (時間切れと同じ止め方)、理由を logRecordError に入れて返す
   */
  onLogIssue?: (issue: LogIssue) => void;
  /** ログの書き出し先を開く。省略するとファイルを追記で開く (テストで書き込みの失敗を起こすのに使う) */
  openLog?: OpenLog;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** 起動できなかったとき (コマンドが見つからない、引数が長すぎる、ファイル記述子が足りない等) のエラー。起動したあとの失敗は入れない */
  spawnError?: string;
  /**
   * シグナルを送れない (権限が違うなど) プロセスがいて、止めたことを確かめられないまま結果を返すときの説明。
   * プロセスはまだ動いていて、作業ディレクトリへの書き込みを続けているかもしれない
   */
  unstopped?: string;
  /** stdout と stderr を合わせた出力の末尾 */
  tail: string;
  /**
   * ログファイルに書き込めなかったときのエラー (開けない、書けない、閉じられない、書き込みが進まない)。
   * プロセスは止めない。失敗した後の出力はログにないが、events と tail には入っている
   * (outputCut も付いているときを除く)
   */
  logError?: string;
  /** onSpawn が失敗したときのエラー。記録のないプロセスを残さないよう、このときもプロセスは止めている */
  recordError?: string;
  /**
   * onLogIssue が失敗したとき (ログが欠けたことを記録できなかったとき) のエラー。
   * まだ動いていれば、プロセスは止めている
   */
  logRecordError?: string;
  /**
   * logRecordError のとき、記録できなかったこと (最初に失敗したもの)。
   * 送った知らせそのものではなく、その知らせで新しく伝えようとしたことを入れる。読むのをやめたことを記録できたあとで、
   * 書き込みの失敗を cut の知らせに入れて送り直し、それが失敗したのなら、記録できなかったのは書き込みの失敗の方
   * (state は incomplete)
   */
  logRecordIssue?: LogIssue;
  /**
   * 先頭のプロセスが終わったあと closeGraceMs 待っても出力が閉じず、読むのをやめたとき true
   * (先頭のプロセスを止められず、終わるのを待たずに読むのをやめたときも true)。
   * 出力の残りは失われているので、events や tail は最後までそろっていない。ログにもその先はない。
   * そのときログの書き込みも進んでいなければ、logError も付く
   */
  outputCut?: boolean;
  /** outputCut のとき、読むのをやめた原因 (残った子が出力を開いている、プロセスを止められない) */
  outputCutReason?: string;
  /**
   * 先頭のプロセスが終わった時点で、同じプロセスグループにまだ子が残っていて、止めたとき true。
   * 子に任せた処理は最後まで行われていないかもしれない。
   */
  strayKilled?: boolean;
  /** stdout のうち JSON として読めた行 (末尾の maxEvents 件) */
  events: unknown[];
  /** JSON として読めた行の先頭の数件。events から捨てられても残る */
  headEvents: unknown[];
  durationMs: number;
}

/** setTimeout に渡せる最大の待ち時間 (2^31 - 1 ミリ秒、約 24.8 日) */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** 1 行として扱う最大の長さ。これを超えた行は JSON として読まずに捨てる (ログには残る) */
export const MAX_LINE_CHARS = 1024 * 1024;

/** 先頭から保持するイベントの数。セッション ID などは最初のイベントに入っている */
const HEAD_EVENTS = 20;

/** 先頭が終わったあと、出力が閉じるのを closeGraceMs ずつ待つ回数の上限 */
const MAX_CLOSE_WAITS = 3;

/**
 * 先頭が終わったあとに、ログの書き込みを待たずに読んでおく量 (バイト)。書き込みが遅いだけなら、残りの出力を読み切れるように。
 * パイプに残りうる量 (数百 KB) より大きくして、残った子がいなければ、ログが止まっていても出力が閉じるようにする
 */
const EXIT_BACKLOG = 1024 * 1024;

/** グループに誰もいなくなったかを確かめる間隔 (ミリ秒) */
const GONE_POLL_MS = 20;

/** 先頭が終わったあとに、止められないプロセスがグループに残ったときの説明 */
const strandedReason = (pgid: number, code: string) =>
  `先頭のプロセスが終わったあと、同じプロセスグループ (${pgid}) に SIGKILL を送れない (${code}) プロセスが残っていました`;

/** 実行中のプロセス。強制終了のときにまとめて止める */
const active = new Set<ChildProcess>();

/**
 * kill(-pgid, 0) で、グループにまだ誰かいるかを確かめる。
 * ESRCH のときだけ「誰もいない」とする。EPERM は、送る権限のないメンバーがいることを示すので「いる」とする
 */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * pid (負ならグループ) にシグナルを送れるかを、シグナル 0 で確かめる。
 * 送れない理由のコード (EPERM など) を返す。送れるときと、もういないとき (ESRCH) は undefined
 */
function signalError(pid: number): string | undefined {
  try {
    process.kill(pid, 0);
    return undefined;
  } catch (err) {
    return failureCode(err);
  }
}

/** シグナルを送れなかった理由のコード。もういない (ESRCH) なら undefined */
function failureCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ESRCH" ? undefined : (code ?? "理由は不明");
}

/** /proc/<pid>/stat から読んだ、プロセスの状態とグループとセッション */
interface ProcStat {
  state: string | undefined;
  pgid: number;
  session: number;
}

/** /proc/<pid>/stat を読む。もう消えていれば undefined。読めなければ (記述子の不足、権限など) 例外 */
function readStatOrThrow(procRoot: string, pid: string): ProcStat | undefined {
  let stat: string;
  try {
    stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw e;
  }
  // 「pid (コマンド名) 状態 親pid グループ セッション ...」。コマンド名には空白や ) が入りうるので、最後の ) の後ろを読む
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/);
  const [pgid, session] = [Number(fields[2]), Number(fields[3])];
  // 開いてから読むまでに回収されると、カーネルはどちらも -1 と書く。どのグループにいたかは、もう分からない
  if (!(pgid >= 0 && session >= 0)) return undefined;
  return { state: fields[0], pgid, session };
}

/** /proc/<pid>/stat を読む。読めないか、もう消えていれば undefined */
function readStat(procRoot: string, pid: string): ProcStat | undefined {
  try {
    return readStatOrThrow(procRoot, pid);
  } catch {
    return undefined;
  }
}

/** 終わって回収を待っている状態か */
const isDead = (state: string | undefined) => state === "Z" || state === "X";

/** stat の dev を、/proc/self/mountinfo と同じ「メジャー:マイナー」にする (Linux の並び方) */
function deviceNumber(dev: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
}

/**
 * /proc が、ほかの利用者のプロセスを見せない設定 (hidepid) か。
 * 見せないだけで、グループにいるかもしれないことは分からないので、見えたものだけで「残っていない」と決めてはいけない。
 * /proc がない環境のほかで、設定を確かめられなければ (記述子の不足など)、隠しているかもしれないものとする
 */
function hidesProcesses(procRoot = "/proc"): boolean {
  let mounts: string[];
  let device: string;
  try {
    mounts = readFileSync(`${procRoot}/self/mountinfo`, "utf8").split("\n");
    device = deviceNumber(statSync(procRoot, { bigint: true }).dev);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
  // 「ID 親 メジャー:マイナー ルート マウント先 ... - proc 元 オプション」。
  // 重ねたり移したりしたマウントでは、いま見えているものは順番から決まらないので、デバイスの番号で選ぶ
  const proc =
    mounts.find((line) => line.split(" ")[2] === device) ??
    mounts.findLast((line) => line.split(" ")[4] === "/proc");
  return proc === undefined || /[ ,]hidepid=(?!0\b|off\b)/.test(proc.split(" - ")[1] ?? "");
}

/** プロセスが開いているファイル記述子の数と、その上限 */
export interface DescriptorUse {
  open: number;
  limit: number;
}

/** プロセスの記述子の数と上限 (ソフトリミット)。/proc のない環境や、権限がなくて分からないとき、上限がないときは undefined */
export function descriptorUse(pid: number | "self" = "self", procRoot = "/proc"): DescriptorUse | undefined {
  try {
    const limits = readFileSync(`${procRoot}/${pid}/limits`, "utf8");
    const limit = /^Max open files\s+(\d+)/m.exec(limits)?.[1];
    if (limit === undefined) return undefined;
    return { open: readdirSync(`${procRoot}/${pid}/fd`).length, limit: Number(limit) };
  } catch {
    return undefined;
  }
}

/**
 * グループの動いているメンバーに、シグナルを送れないものがいれば、その理由のコードを返す。
 * kill(-pgid) は 1 つにでも送れれば成功するので、送れなかったメンバーがいたことは、1 つずつ確かめないと分からない。
 * /proc を読めず、確かめられなければ (記述子の不足など) 例外
 */
function deniedMember(pgid: number): string | undefined {
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readStatOrThrow("/proc", name);
    if (!stat || stat.pgid !== pgid || isDead(stat.state)) continue;
    const code = signalError(Number(name));
    if (code) return code;
  }
  return undefined;
}

/**
 * /proc を 1 回読んだ結果。グループのメンバーの pid、動いているものがあったか、
 * 動いていたメンバーが、読む前に消えたかもしれないか (vanished) と、グループを出たかもしれないか (left)。
 * どちらも、その前に、一覧にない子を作っていたかもしれない。
 * sessions は、これまでに読んだプロセスのセッションで、読んだものを足す
 */
function scanGroup(
  pgid: number,
  entries: string[],
  procRoot: string,
  sessions: Map<string, number>,
): { live: boolean; pids: Set<string>; vanished: boolean; left: boolean } {
  const pids = new Set<string>();
  const vanished: string[] = [];
  /** グループの外にいたもの。known は、前に読んだときのセッション */
  const outside: { name: string; session: number; known: number | undefined }[] = [];
  let session: number | undefined;
  const numbers = entries.filter((name) => /^\d+$/.test(name));
  // まだ読んでいないものから読む。始まってすぐ終わるプロセスを、消える前に読めるように
  for (const name of [
    ...numbers.filter((n) => !sessions.has(n)),
    ...numbers.filter((n) => sessions.has(n)),
  ]) {
    const stat = readStat(procRoot, name);
    if (!stat) {
      vanished.push(name);
      continue;
    }
    const known = sessions.get(name);
    sessions.set(name, stat.session);
    if (stat.pgid !== pgid) {
      outside.push({ name, session: stat.session, known });
      continue;
    }
    if (!isDead(stat.state)) return { live: true, pids, vanished: false, left: false };
    pids.add(name);
    session = stat.session;
  }
  return {
    live: false,
    pids,
    // 前に、グループとは別のセッションにいるのを読めたものは、メンバーではない。グループは 1 つのセッションの中にあり、
    // 一度出たセッションには (子も) 戻れない。同じセッションにいたものは、そのあとでグループに入ったかもしれないので数える
    vanished: vanished.some((name) => {
      const known = sessions.get(name);
      return known === undefined || known === session;
    }),
    // メンバーは、読まれる前に、同じセッションの別のグループか、自分を先頭にした新しいセッションへ移れる
    left: outside.some((p) =>
      p.known === undefined
        ? p.session === session || p.session === Number(p.name)
        : p.known === session && p.session !== session,
    ),
  };
}

/**
 * ゾンビだけに見えたとき、/proc を読み直す回数の上限。超えたら動いている子がいるものとして扱う。
 * プロセスの出入りの多いマシンでは、読む前に消えるプロセスが何回も続くので、余裕を持たせる (静かなら 2 回で終わる)
 */
const MAX_GROUP_SCANS = 30;

/** groupState が、グループを出たかもしれないメンバーがいたことだけを理由に、読み直す回数の上限 */
const MAX_LEFT_RESCANS = 2;

/**
 * プロセスグループに残っているプロセスの様子。
 * - none: 1 つもない
 * - zombies: 終わって回収を待っているもの (ゾンビ) だけ
 * - live: まだ動いているものがある
 * - unknown: 見えるのはゾンビだけだが、/proc がほかの利用者のプロセスを隠している (hidepid) ので、ほかにいないとは言えない
 *
 * /proc を読める OS (Linux) ではゾンビと動いているものを分けて数える。
 * 読めない OS では kill(-pgid, 0) で、いるかどうかだけを見て、いれば live とする。
 *
 * /proc の一覧は 1 回では一度に取れない。一覧を取ったあとに、動いていたメンバーが子を作ってから終わると、
 * そのメンバーはゾンビに見え、新しい子は一覧に載らない。そこでゾンビだけに見えたら読み直し、
 * 前回になかったメンバーが現れたら、その間に動いていたものがいたので、もう一度読み直す。
 * 読む間に消えたプロセスがあった回も、消える前に子を作ったメンバーだったかもしれないので、もう一度読み直す
 * (別のセッションにいるのを前に読めていれば、メンバーではないので数えない)。
 * 初めて読んだプロセスが、グループの外の、同じセッションか、自分を先頭にしたセッションにいた回も、
 * 読む前にグループを出たメンバーだったかもしれないので、もう一度読み直す。出る前に作った子は、次の一覧に載る。
 * 新しいセッションを作るプロセスがマシンに次々と現れることもあるので、これだけを理由に読み直すのは MAX_LEFT_RESCANS 回まで。
 * どれもなくゾンビだけなら、最後に読み始めた時点で動いていたものはいないとみなす。
 * 見落としうるのは、メンバーが読まれる前に子を作ってグループを出ることが MAX_LEFT_RESCANS 回を超えて続いたとき、読んだあとに pid が再利用され、同じ番号の別のプロセスが同じグループに入ったときと、
 * 同じセッションの別のグループにいたのを読んだプロセスが、読む合間にグループに入り、子を作ってまた出たとき。
 * afterScan はテスト用で、読み終えるたびに呼ばれる
 */
export function groupState(
  pgid: number,
  procRoot = "/proc",
  afterScan?: (count: number) => void,
): "none" | "zombies" | "live" | "unknown" {
  let seen: Set<string> | undefined;
  const sessions = new Map<string, number>();
  let leftRescans = 0;
  for (let count = 1; count <= MAX_GROUP_SCANS; count++) {
    let entries: string[];
    try {
      entries = readdirSync(procRoot);
    } catch {
      return groupExists(pgid) ? "live" : "none";
    }
    const scan = scanGroup(pgid, entries, procRoot, sessions);
    afterScan?.(count);
    if (scan.live) return "live";
    // 1 つも見つからなければ、ゾンビもいないので読み直さない (一覧にない子は呼び出し側が kill で確かめる)
    if (scan.pids.size === 0) return "none";
    const steady = !scan.vanished && seen?.size && [...scan.pids].every((pid) => seen?.has(pid));
    if (steady && (!scan.left || ++leftRescans > MAX_LEFT_RESCANS)) {
      return hidesProcesses(procRoot) ? "unknown" : "zombies";
    }
    seen = scan.pids;
  }
  return "live";
}

/**
 * ディレクトリ (その中を含む) を使っているプロセスの pid を返す。
 * 作業ディレクトリ (cwd) がその中にあるものと、その中のファイルを開いているものを、/proc から探す。自分自身は数えない。
 * スレッドごとに確かめ、どれかが使っていれば、そのプロセスの pid を 1 度だけ返す。
 * 親が落ちたあと、別のプロセスグループやセッションに移って残った子孫も、cwd を引き継いでいれば見つかる。
 *
 * /proc を読めない環境 (macOS など) では確かめられないので undefined を返す (「誰もいない」とは区別する)。
 * 自分の cwd を /proc から読めないときも、/proc が Linux のものでないか壊れているので undefined にする。
 *
 * 見つけられないもの:
 * - cwd をよそへ移し、ファイルも開かずに、絶対パスで書き込むプロセス
 * - 開いているファイルの表をほかのスレッドと分け、同じ番号の並びで違うファイルを開いているスレッド (processesUsingDirs の説明)
 * - 別のユーザーのプロセスなど、cwd や開いているファイルを読む権限のないもの (いないものとして扱う)
 * - マウント名前空間が違い、同じディレクトリが別のパスに見えているプロセス (コンテナーの中など)
 * - 調べたあとに始まったプロセス、調べている間にできた子 (ある時点の一覧であり、削除と同時には確かめられない)
 */
export function processesUsingDir(dir: string, procRoot = "/proc"): number[] | undefined {
  return processesUsingDirs([dir], procRoot)?.get(dir);
}

/**
 * processesUsingDir を、いくつものディレクトリについて /proc を 1 度読むだけで行う。
 * 渡したディレクトリごとに、使っているプロセスの pid を返す (誰もいなければ空の配列)。確かめられない環境では undefined。
 * /proc を読む量はプロセスとスレッドと開いているファイルの数で決まるので、ディレクトリごとに読み直さない
 */
export function processesUsingDirs(
  dirs: readonly string[],
  procRoot = "/proc",
): Map<string, number[]> | undefined {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
    readlinkSync(`${procRoot}/${process.pid}/cwd`);
  } catch {
    return undefined;
  }
  // 同じディレクトリを 2 度渡されても、pid を 2 度返さない
  const unique = [...new Set(dirs)];
  // /proc のリンクは解決済みのパスを指すので、比べる側もシンボリックリンクを解決する
  const reals = unique.map((dir) => {
    try {
      return realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  });
  /** hits に、target を中に含むディレクトリの番号を足す */
  const match = (target: string, hits: Set<number>) => {
    reals.forEach((real, i) => {
      // ルートだけは、初めから区切りで終わっている
      const prefix = real.endsWith(path.sep) ? real : `${real}${path.sep}`;
      if (target === real || target.startsWith(prefix)) hits.add(i);
    });
  };
  /** base (/proc/<pid> か /proc/<pid>/task/<tid>) の cwd を調べる */
  const scanCwd = (base: string, hits: Set<number>) => {
    try {
      match(readlinkSync(`${base}/cwd`), hits);
    } catch {
      // 読む間に終わった、読む権限がない、先頭のスレッドだけが終わっている。開いているファイルは別に確かめる
    }
  };
  /**
   * base の開いているファイルを調べる。seen は、同じプロセスのほかのスレッドですでに調べた表の、番号の一覧。
   * ふつうスレッドは 1 つの表を共有していて、スレッドごとに読み直すと、スレッドの数だけ同じリンクを読むことになる
   * (数百スレッド × 数千ファイルで数秒かかる)。共有しているかは /proc から分からないので、番号の一覧が
   * すでに調べたものと同じなら同じ表とみなして読まない。表を分けたスレッドが、ほかのスレッドと同じ番号の並びで
   * 違うファイルを開いている場合だけは見落とす
   */
  const scanFds = (base: string, hits: Set<number>, seen: Set<string>) => {
    let fds: string[];
    try {
      fds = readdirSync(`${base}/fd`);
    } catch {
      return;
    }
    const listing = fds.join(",");
    if (seen.has(listing)) return;
    seen.add(listing);
    for (const fd of fds) {
      try {
        match(readlinkSync(`${base}/fd/${fd}`), hits);
      } catch {
        // 読む間に閉じられた
      }
    }
  };
  const result = new Map<string, number[]>(unique.map((dir) => [dir, []]));
  for (const pid of entries) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const hits = new Set<number>();
    const seen = new Set<string>();
    // スレッドごとに確かめる。先頭のスレッドだけが終わったプロセスは /proc/<pid>/cwd を読めず、/proc/<pid>/fd も空に見えるが、
    // 残りのスレッドは task/<tid> の下で見える。スレッドは cwd も、開いているファイルの表も別々に持てる
    let bases: string[];
    try {
      bases = readdirSync(`${procRoot}/${pid}/task`).map((tid) => `${procRoot}/${pid}/task/${tid}`);
    } catch {
      // task を読めなければ、プロセスの項目だけを見る
      bases = [`${procRoot}/${pid}`];
    }
    for (const base of bases) {
      scanCwd(base, hits);
      scanFds(base, hits, seen);
    }
    for (const i of hits) result.get(unique[i] as string)?.push(Number(pid));
  }
  return result;
}

/** プロセスグループにシグナルを送る。1 つにも送れなければ、理由のコードを返す (もういないときは undefined) */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): string | undefined {
  // 親が終了していても、グループに孫プロセスが残っていることがあるので終了状態は見ない
  if (child.pid === undefined) return undefined;
  try {
    // detached で起動しているので、負の pid でプロセスグループ全体に送る
    process.kill(-child.pid, signal);
    return undefined;
  } catch (err) {
    try {
      // 権限がなくて送れないと、Node は例外を投げずに child の error を出す
      if (child.kill(signal)) return undefined;
    } catch {
      // このシグナルを送れない。理由は、グループに送ったときのものを返す
    }
    return failureCode(err);
  }
}

/**
 * runProcess で実行中のすべてのプロセスグループにシグナルを送る。
 * 2 回目の Ctrl-C などで、猶予を待たずに終了するときに使う。
 */
export function killAllProcesses(signal: NodeJS.Signals = "SIGKILL"): void {
  for (const child of active) killGroup(child, signal);
}

/** stdout の行を順に取り出す。改行の探索は新しく届いた部分だけで行う */
class LineSplitter {
  private buf = "";
  private overflow = false;
  private readonly onLine: (line: string) => void;

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }

  push(s: string): void {
    let from = 0;
    for (let nl = s.indexOf("\n"); nl !== -1; nl = s.indexOf("\n", from)) {
      const piece = s.slice(from, nl);
      // チャンクをまたいで上限を超えた行も、改行が届いた時点で長さを確かめて捨てる
      if (!this.overflow && this.buf.length + piece.length <= MAX_LINE_CHARS) this.onLine(this.buf + piece);
      this.buf = "";
      this.overflow = false;
      from = nl + 1;
    }
    if (this.overflow) return;
    this.buf += s.slice(from);
    if (this.buf.length > MAX_LINE_CHARS) {
      // 長すぎる行は JSON イベントとしては読まない。次の改行まで読み飛ばす
      this.buf = "";
      this.overflow = true;
    }
  }

  end(): void {
    if (this.buf && !this.overflow) this.onLine(this.buf);
    this.buf = "";
  }
}

/**
 * プロセスを起動して終了を待つ。
 * 出力はログファイルに書き出し、stdout の JSON 行 (stream-json / JSONL) を集める。
 * 時間切れと中断のときは、子プロセスが起動した孫プロセスも含めて止める。
 */
export function runProcess(spec: SpawnSpec, opts: RunProcessOptions): Promise<ProcessResult> {
  const maxEvents = opts.maxEvents ?? 500;
  const tailChars = opts.tailChars ?? 8000;
  const killGraceMs = opts.killGraceMs ?? 10_000;
  const closeGraceMs = opts.closeGraceMs ?? 2_000;
  const logStallMs = opts.logStallMs ?? LOG_STALL_MS;
  if (!(opts.timeoutMs >= 1 && opts.timeoutMs <= MAX_TIMEOUT_MS)) {
    return Promise.reject(
      new RangeError(`timeoutMs は 1〜${MAX_TIMEOUT_MS} の範囲で指定してください: ${opts.timeoutMs}`),
    );
  }
  const started = Date.now();

  return new Promise((resolve) => {
    let log: LogSink;
    let openError: string | undefined;
    try {
      log = (opts.openLog ?? openLogFile)(opts.logFile);
    } catch (e) {
      // 開く処理そのものが失敗した。ログなしで動かし、ログが欠けたことを知らせる
      openError = reasonOf(e, "ログを開けませんでした");
      log = discardSink();
    }
    const events: unknown[] = [];
    const headEvents: unknown[] = [];
    let tail = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let logError: string | undefined;
    let recordError: string | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let outputCut = false;
    let outputCutReason: string | undefined;
    let logRecordError: string | undefined;
    let logRecordIssue: LogIssue | undefined;
    let strayKilled = false;
    let unstopped: string | undefined;
    let abandonTimer: NodeJS.Timeout | undefined;
    let abandonCheck: NodeJS.Immediate | undefined;
    let timeoutCheck: NodeJS.Immediate | undefined;
    let closeCheck: NodeJS.Immediate | undefined;
    // 先頭が終わってグループを止めたあとは、もうシグナルを送らない。
    // グループが空になると番号が再利用され、別のプロセスグループに届くおそれがある
    let groupStopped = false;
    const kill = (signal: NodeJS.Signals) => {
      if (groupStopped) return;
      const failed = killGroup(child, signal);
      if (signal !== "SIGKILL" || exit || child.pid === undefined) return;
      // 先頭のプロセスに SIGKILL を送れなければ、終わるのを待っても、いつ終わるか分からない (sudo など)。
      // グループのほかのメンバーに送れただけのこともあるので、先頭に送れるかは別に確かめる。
      // 子が止まったために先頭も終わることがあるので、しばらく待ってから打ち切る
      const code = failed ?? signalError(child.pid);
      // イベントループが止まっていて期限を過ぎたときは、先頭の終了がもう届いていても、タイマーの方が先に呼ばれる。
      // 自分で終わったものを止められなかったことにしないよう、届いているものを 1 度処理させてから (setImmediate) 打ち切る
      if (code) {
        abandonTimer ??= setTimeout(() => {
          abandonCheck = setImmediate(() => abandon(code));
        }, closeGraceMs);
      }
    };
    let exit: Pick<ProcessResult, "exitCode" | "signal" | "spawnError"> | undefined;

    /** issue を知らせる。fact は、この知らせで新しく伝えること (記録できなかったときに覚える) */
    const report = (issue: LogIssue, fact: LogIssue = issue) => {
      try {
        opts.onLogIssue?.(issue);
      } catch (e) {
        // ログが欠けたことを記録できない。記録も壊れているなら、結果も残せないので、動かし続けずに止める
        // (先頭がもう終わっていれば、止めるものはない)
        // 覚えるのは、最初に記録できなかった知らせ。エラーの文は、記録できなかったものから組み立てる
        if (logRecordError === undefined) {
          logRecordError = reasonOf(e, "ログの状態を記録できませんでした");
          logRecordIssue = fact;
        }
        stop();
      }
    };
    /**
     * ログの書き込みに失敗した。最初の 1 回だけ覚えて知らせる。
     * 読むのをやめた (cut) あとなら、弱い状態 (incomplete) では知らせず、両方の原因を入れた cut を知らせ直す
     */
    const lost = (reason: string) => {
      if (logError) return;
      logError = reason;
      const fact: LogIssue = { state: "incomplete", reason };
      if (outputCutReason === undefined) report(fact);
      // 読むのをやめたことは、もう知らせてある。ここで新しく伝えるのは、書き込みの失敗の方
      else report({ state: "cut", reason: cutLogReason(outputCutReason, reason) }, fact);
    };
    /** 出力を読むのをやめた。原因を覚え、ログの書き込みの失敗と重なっていれば、両方を理由に入れて知らせる */
    const cut = (cause: string) => {
      outputCut = true;
      outputCutReason = cause;
      report({ state: "cut", reason: cutLogReason(cause, logError) });
    };

    const appendTail = (s: string) => {
      tail = (tail + s).slice(-tailChars);
    };
    const lines = new LineSplitter((line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (headEvents.length < HEAD_EVENTS) headEvents.push(event);
      events.push(event);
      if (events.length > maxEvents) events.shift();
      opts.onEvent?.(event);
    });

    // ファイル記述子が足りない (EMFILE、ENFILE) と、spawn は例外を投げずに stdout と stderr のない子を返し、あとで error を出す
    // (型の上では null だが、そのときの値は undefined)
    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.shell ? [] : spec.args, {
        cwd: opts.cwd,
        shell: spec.shell,
        detached: true,
        stdio: [spec.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: { ...process.env, ...spec.env },
      });
    } catch (e) {
      // 引数が長すぎる (E2BIG)、NUL 文字が入っているなど、プロセスを作る前の失敗。
      // 起動していない子に置き換え、EMFILE などと同じく、あとから error を届ける (ログを閉じる処理なども同じになる)
      const failed = new ChildProcess();
      const err = new Error(reasonOf(e, "プロセスを起動できませんでした"));
      process.nextTick(() => failed.emit("error", err));
      child = failed;
    }
    // error は、起動の失敗のほかに、child.kill がシグナルを送れなかったときにも届く (Node の仕様)。
    // pid があれば起動はできているので、終わったものとして扱わない (送れなかったことは killGroup の戻り値で扱う)。
    // 受け手がないまま error が届くと kantoku ごと落ちるので、ほかの処理より先に、起動の直後に付ける
    child.on("error", (err) => {
      if (child.pid === undefined) finish({ exitCode: null, signal: null, spawnError: err.message });
    });
    // 読まずに終わるか、標準入力を閉じたプロセスへの書き込みは失敗する (EPIPE)。結果は、終わり方と出力だけで決める。
    // onSpawn は DB のロック待ちで長く止まることがあり、入力がしばらく来ないと待つのをやめるエージェントもあるので、先に書く。
    // 一度に書き切れなかった分は Node が続けて書き、先頭のプロセスが終われば捨てる
    child.stdin?.on("error", () => {});
    child.stdin?.end(spec.input);
    active.add(child);
    const stop = () => {
      kill("SIGTERM");
      killTimer ??= setTimeout(() => kill("SIGKILL"), killGraceMs);
      killTimer.unref();
    };
    // プロセスグループを記録できなければ、親が落ちたときに子が残っていても気づけない。動かし続けずに止める
    if (child.pid !== undefined) {
      try {
        opts.onSpawn?.(child.pid);
      } catch (e) {
        // 理由を読む前に止める。例外を文字列にする処理 (message の getter や String) が失敗しても、子を残さない
        kill("SIGKILL");
        let message = "";
        try {
          message = e instanceof Error ? e.message : String(e);
        } catch {
          // 理由を読めない。決まった理由を使う
        }
        // メッセージが空でも、記録の失敗として扱われるように補う
        recordError = (typeof message === "string" && message) || "プロセスの ID を書き込めませんでした";
      }
    }
    // 開けなかったことは、止める手段 (stop) ができてから知らせる。記録できなければ、ここで止める
    if (openError) lost(openError);
    // onSpawn の書き込みがロック待ちで止まっていた間も、時間上限に含める
    const onTimeout = () => {
      timedOut = true;
      stop();
    };
    const remaining = opts.timeoutMs - (Date.now() - started);
    if (remaining <= 0 && !recordError) onTimeout();
    // イベントループが止まっていて期限を過ぎたときに、もう届いている終了を先に処理させる (打ち切りの abandonCheck と同じ)
    const timer = setTimeout(
      () => {
        timeoutCheck = setImmediate(onTimeout);
      },
      Math.max(remaining, 1),
    );
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    // 文字の途中でチャンクが切れても化けないよう、stdout と stderr を別々に復号する
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const streams = [child.stdout, child.stderr].filter((s) => s != null);
    // ログの書き込みが追いつかないときは、両方の読み込みを止めてメモリーに溜めない
    let draining = false;
    const resumeReading = () => {
      draining = false;
      for (const s of streams) s.resume();
    };
    const stalledLog = (ms: number) => `ログの書き込みが ${ms} ミリ秒のあいだ進みません`;
    // 書き込みがエラーにならずに止まると (応答しないマウントなど)、drain も error も来ず、出力を読むのを止めたままになる。
    // 書き込みを待っている出力がある間は、進んでいるかを見張り、進まなければログをあきらめて読むのを再開する。
    // 1 つのタイマーで測ると、イベントループや kantoku 自身がしばらく止まっていたとき (Ctrl-Z など)、終わっていた書き込みの
    // 知らせより先にタイマーが呼ばれ、進んでいるログを捨ててしまう。短い間隔で何回も確かめ、遅れて呼ばれた回も 1 回と数える
    let watching = false;
    const watchWrites = () => {
      if (watching) return;
      watching = true;
      let written = log.bytesWritten;
      let idle = 0;
      const check = () => {
        // プロセスの出力が終わったあとは、finish が closeGraceMs で見張る
        if (exit || logError || log.writableLength === 0) {
          watching = false;
          return;
        }
        idle = log.bytesWritten === written ? idle + 1 : 0;
        written = log.bytesWritten;
        if (idle < LOG_STALL_CHECKS) {
          setTimeout(check, logStallMs / LOG_STALL_CHECKS).unref();
          return;
        }
        lost(stalledLog(logStallMs));
        // もう書かせない。待っていた出力は、いまの書き込みが戻ったときに手放される (戻らなければ残るが、増えはしない)
        abandonLog(log);
        resumeReading();
      };
      setTimeout(check, logStallMs / LOG_STALL_CHECKS).unref();
    };
    const writeLog = (chunk: Buffer) => {
      if (logError) return;
      // 先頭が終わると、Node は止めていた読み込みを再開する。書き続ける子がいてもメモリーに溜まり続けないよう、また止める
      if (!log.write(chunk) && (!leaderExited || log.writableLength > EXIT_BACKLOG)) {
        for (const s of streams) s.pause();
        if (!draining) {
          draining = true;
          drains++;
          log.once("drain", resumeReading);
        }
      }
      watchWrites();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      received += chunk.length;
      writeLog(chunk);
      const s = outDecoder.write(chunk);
      appendTail(s);
      lines.push(s);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      received += chunk.length;
      writeLog(chunk);
      appendTail(errDecoder.write(chunk));
    });

    /** グループに誰も残っていないことを、まだ確かめている */
    let confirming = false;
    /** 確かめ終わるのを待っている、出力を読むのをやめる処理 */
    let afterConfirm: (() => void) | undefined;
    /** ログを書き終えて閉じたか、失敗した */
    let logFinished = false;
    /** 届いた出力のバイト数 */
    let received = 0;
    /** 先頭のプロセスが終わった */
    let leaderExited = false;
    /** ログの書き込み待ちで読むのを止めた回数 */
    let drains = 0;
    /**
     * /proc に見えないプロセスがいるかもしれないとき、SIGKILL を送ったグループに誰もいなくなるのを待つ。
     * kill(-pgid) は 1 つにでも送れれば成功するので、止めた子が回収されるまでは、送れないものがいても分からない。
     * closeGraceMs のうちにいなくならなければ、残っているかもしれないものとして結果に入れる
     */
    const confirmGone = (pgid: number) => {
      confirming = true;
      let left = Math.ceil(closeGraceMs / GONE_POLL_MS);
      const check = () => {
        const gone = !groupExists(pgid);
        if (!gone && left-- > 0) {
          setTimeout(check, GONE_POLL_MS);
          return;
        }
        if (!gone) {
          const code = signalError(-pgid);
          unstopped = code
            ? strandedReason(pgid, code)
            : `先頭のプロセスが終わったあと、同じプロセスグループ (${pgid}) に残ったものが、すべて止まったかを確かめられません (/proc が、ほかの利用者のプロセスを隠しているか、読めません)`;
        }
        confirming = false;
        afterConfirm?.();
        done();
      };
      check();
    };

    const done = () => {
      // ログの結果 (書き終えたか、失敗したか) も待つ。進まないログは watchLog があきらめて logError にするので、待ち続けない
      if (settled || !exit || confirming || !(logFinished || logError)) return;
      settled = true;
      resolve({
        exitCode: exit.exitCode,
        signal: exit.signal,
        ...(exit.spawnError ? { spawnError: exit.spawnError } : {}),
        ...(unstopped ? { unstopped } : {}),
        ...(logError ? { logError } : {}),
        ...(recordError ? { recordError } : {}),
        ...(logRecordError ? { logRecordError } : {}),
        ...(logRecordIssue ? { logRecordIssue } : {}),
        ...(outputCut ? { outputCut } : {}),
        ...(outputCutReason ? { outputCutReason } : {}),
        ...(strayKilled ? { strayKilled } : {}),
        timedOut,
        aborted,
        tail,
        events,
        headEvents,
        durationMs: Date.now() - started,
      });
    };

    // ログを書けなくなっても (開けない、容量不足など)、プロセスは止めない。ログが欠けたことを覚えて知らせ、
    // 出力は読み続ける (結果の読み取りに使う events と tail は、ログとは別に集めている)
    log.on("error", (err) => {
      if (logError) return;
      lost(reasonOf(err, "ログを書き込めませんでした"));
      // drain はもう来ない。読み込みを再開し、出力を待つ側が書き込み待ちとして待ち続けないようにする
      resumeReading();
      done();
    });

    const finish = (r: Pick<ProcessResult, "exitCode" | "signal" | "spawnError">) => {
      if (exit) return;
      exit = r;
      active.delete(child);
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (closeTimer) clearTimeout(closeTimer);
      if (abandonTimer) clearTimeout(abandonTimer);
      if (abandonCheck) clearImmediate(abandonCheck);
      if (timeoutCheck) clearImmediate(timeoutCheck);
      if (closeCheck) clearImmediate(closeCheck);
      opts.signal?.removeEventListener("abort", onAbort);
      const rest = outDecoder.end();
      appendTail(rest + errDecoder.end());
      lines.push(rest);
      lines.end();
      // 先頭のプロセスが終わっても、出力をよそへ向けた孫プロセスが残っていることがある。
      // 正常に終わったときも含めてグループごと止め、終了後に worktree を書き換えるプロセスを残さない
      // (ふつうは exit で止めている。exit が来ずに close だけが来る場合に備える)
      kill("SIGKILL");
      if (logError) {
        done();
        return;
      }
      // 書き終えて閉じ終わるまで待つ。end のコールバックだけを待つと、最後の書き出しの失敗は error より先に
      // コールバックへ届き、閉じるとき (close) の失敗は書き終えた後に届くので、どちらも結果に入らない
      finished(log, (err) => {
        logFinished = true;
        if (err) lost(reasonOf(err, "ログを書き込めませんでした"));
        done();
      });
      log.end();
      // 書き込みが止まったまま進まなければ (ファイルシステムが止まったなど)、ログの残りを書き終えるのを
      // 待ち続けると実行の枠を返せない。closeGraceMs の間まったく進まなければ、ログを書けなかったものとして返す
      let written = log.bytesWritten;
      const watchLog = () => {
        // 書き終えていれば、結果を返していなくても (グループを確かめている間など)、もう進まないのがふつう
        if (settled || logFinished) return;
        if (log.bytesWritten !== written) {
          written = log.bytesWritten;
          setTimeout(watchLog, closeGraceMs).unref();
          return;
        }
        lost(stalledLog(closeGraceMs));
        abandonLog(log);
        done();
      };
      setTimeout(watchLog, closeGraceMs).unref();
    };

    /** 先頭のプロセスを止められない。終わるのを待たずに、止められなかったことを結果に入れて返す */
    const abandon = (code: string) => {
      if (exit) return;
      unstopped = `プロセス (pid ${child.pid}) に SIGKILL を送れず (${code})、終わったことを確かめられません`;
      // 結果を返したあとは、このグループにシグナルを送らない
      groupStopped = true;
      // 出力がもう閉じていれば、読み残しはない
      if (streams.some((s) => !s.readableEnded)) cut(UNSTOPPED_CUT_REASON);
      draining = false;
      for (const s of streams) s.destroy();
      child.stdin?.destroy();
      // 残ったプロセスが終わるまで、kantoku が終われなくなるのを防ぐ
      child.unref();
      finish({ exitCode: null, signal: null });
    };

    // 出力を受け継いだ孫プロセスが残ると、パイプが閉じず close が来ない。先頭が終わった時点でグループごと止める
    child.on("exit", (code, signal) => {
      leaderExited = true;
      // 止められずに結果を返したあとで終わった。結果はもう変えられない
      if (exit) return;
      // 先頭が終わったあとは時間切れにしない。出力を待つ間に上限を過ぎても、正常な終了を timeout にしない
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (abandonTimer) clearTimeout(abandonTimer);
      if (abandonCheck) clearImmediate(abandonCheck);
      if (timeoutCheck) clearImmediate(timeoutCheck);
      // 先頭が後始末をせずに終わり、まだ動いている子が残っていたことを記録してから止める。
      // 回収待ちのゾンビだけなら、止める処理は残っていないので数えない
      let state = child.pid === undefined ? "none" : groupState(child.pid);
      // /proc を読んでいる間に、新しい子ができて親だけが別のグループに移ると、一覧にない子が残りうる。
      // 一覧に 1 つもなくても、カーネルがグループにまだ誰かいると答えるなら、動いている子として扱う
      if (state === "none" && child.pid !== undefined) {
        // EPERM は、権限の違う子 (setuid など) が一覧に見えずに残っていることを示すので、動いている子として扱う
        if (groupExists(child.pid)) state = "live";
      }
      strayKilled = state === "live";
      // グループに 1 つもいなければ送らない。グループ番号はもう空いていて、別のグループに再利用されうる
      // (ゾンビでも残っていれば番号は使われたままなので、送っても別のグループには届かない)
      const failed = state === "none" ? undefined : killGroup(child, "SIGKILL");
      // 権限の違う子 (sudo で起動したものなど) は止められずに残る。止めたことにせず、残ったことを結果に入れる。
      // Linux のほかでは、回収待ちのゾンビだけのグループにも EPERM が返ることがあり、動いているとは言えないので、これまでどおり扱う
      let unread = false;
      if (state === "live" && child.pid !== undefined && process.platform === "linux") {
        let denied = failed;
        try {
          denied ??= deniedMember(child.pid);
        } catch {
          unread = true;
        }
        if (denied) {
          unstopped = strandedReason(child.pid, denied);
        }
        if (failed) strayKilled = false;
      }
      if (state !== "none" && !unstopped && child.pid !== undefined && (unread || hidesProcesses())) {
        confirmGone(child.pid);
      }
      groupStopped = true;
      // 止めたグループは、2 回目の Ctrl-C などでまとめて止める対象から外す
      active.delete(child);
      // setsid などで別のグループに移った子孫は止められず、出力を持ったまま残ることがある。
      // 待ち続けると実行の枠を返せないので、しばらく待って閉じなければ読むのをやめて返す
      // 待つのは closeGraceMs。期限が来たときに、まだ出力が届いているか、読むのを止めているのがログのせいで、
      // そのログが止まっているとまだ言えなければ、もう 1 回待つ。書き続ける子が残っていても終わるよう、全部で MAX_CLOSE_WAITS 回まで
      let waits = 0;
      /** いまの待ちを始めた時点の、ログの書き込みの様子 */
      let atStart = { written: 0, draining: false, drains: 0 };
      /** 期限が来たあとに、出力が届いたか */
      let arrived = false;
      const giveUp = () => {
        // 出力はもう最後まで読めている。閉じた知らせ (close) がこのあとに届く
        if (exit || streams.every((s) => s.readableEnded)) return;
        // 止められないものが残っているかで、理由が変わる
        if (confirming) {
          afterConfirm = giveUp;
          return;
        }
        const stalled =
          draining && atStart.draining && atStart.drains === drains && atStart.written === log.bytesWritten;
        // 出力が届いていれば、ログが進んでいなくても待つ。イベントループが止まっていた間は、書き込みが戻ったことも届かない
        if ((arrived || (draining && !stalled)) && waits < MAX_CLOSE_WAITS) return waitClose();
        // 書き込みも closeGraceMs の間まったく進まない (ファイルシステムが止まったなど) なら、2 つのことが起きている。
        // - 出力が閉じていない。ログが進まないだけなら、先頭が終わったときに Node が出力の読み込みを再開するので、
        //   出力は閉じる。閉じないのは、出力を開いたまま残った子がいるから
        // - ログの書き込みが進んでいない
        // どちらも理由に入れ、出力を読み切れていないので、読むのをやめたこと (cut) として 1 回で知らせる。
        // ログが止まっていなければ、受け取った分は finish が書き終える
        if (stalled) logError ??= stalledLog(closeGraceMs);
        cut(unstopped ? UNSTOPPED_CUT_REASON : OUTPUT_CUT_REASON);
        draining = false;
        if (stalled) abandonLog(log);
        for (const s of streams) s.destroy();
        finish({ exitCode: code, signal });
      };
      // 期限を過ぎていても、もう届いている出力と、閉じた知らせを先に処理させる
      const waitClose = () => {
        waits++;
        atStart = { written: log.bytesWritten, draining, drains };
        closeTimer = setTimeout(() => {
          const before = received;
          closeCheck = setImmediate(() => {
            arrived = received !== before;
            giveUp();
          });
        }, closeGraceMs);
      };
      waitClose();
    });
    child.on("close", (code, signal) => finish({ exitCode: code, signal }));
  });
}
