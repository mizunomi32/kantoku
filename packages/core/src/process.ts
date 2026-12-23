import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

/** 起動するプロセスの指定 */
export interface SpawnSpec {
  command: string;
  args: string[];
  /** true のとき command をシェル経由で実行する (args は使わない) */
  shell: boolean;
  /** process.env に追加する環境変数 */
  env?: Record<string, string>;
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
  /** 保持する JSON イベントの最大数 (古いものから捨てる) */
  maxEvents?: number;
  /** 保持する出力の末尾の文字数 */
  tailChars?: number;
  /** stdout の JSON 行を 1 件読むたびに呼ばれる */
  onEvent?: (event: unknown) => void;
  /** 起動できたら、プロセスグループの ID (先頭のプロセスの pid) を渡す */
  onSpawn?: (pid: number) => void;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** 起動できなかったとき (コマンドが見つからない等) のエラー */
  spawnError?: string;
  /** stdout と stderr を合わせた出力の末尾 */
  tail: string;
  /** ログファイルに書き込めなかったときのエラー。このときプロセスは止めている */
  logError?: string;
  /** onSpawn が失敗したときのエラー。記録のないプロセスを残さないよう、このときもプロセスは止めている */
  recordError?: string;
  /**
   * 先頭のプロセスが終わったあと closeGraceMs 待っても出力が閉じず、読むのをやめたとき true。
   * 出力の残りは失われているので、events や tail は最後までそろっていない
   */
  outputCut?: boolean;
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
 * /proc を 1 回読んだ結果。グループのメンバーの pid、動いているものがあったか、
 * 一覧に載っていたのに読む前に消えたプロセスがあったか
 */
function scanGroup(
  pgid: number,
  entries: string[],
  procRoot: string,
): { live: boolean; pids: Set<string>; vanished: boolean } {
  const pids = new Set<string>();
  let vanished = false;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`${procRoot}/${name}/stat`, "utf8");
    } catch {
      // 読む間に終わったプロセス。グループのメンバーで、消える前に子を作っていたかもしれない
      vanished = true;
      continue;
    }
    // 「pid (コマンド名) 状態 親pid グループ ...」。コマンド名には空白や ) が入りうるので、最後の ) の後ろを読む
    const fields = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/);
    if (Number(fields[2]) !== pgid) continue;
    if (fields[0] !== "Z" && fields[0] !== "X") return { live: true, pids, vanished };
    pids.add(name);
  }
  return { live: false, pids, vanished };
}

/** ゾンビだけに見えたとき、/proc を読み直す回数の上限。超えたら動いている子がいるものとして扱う */
const MAX_GROUP_SCANS = 5;

/**
 * プロセスグループに残っているプロセスの様子。
 * - none: 1 つもない
 * - zombies: 終わって回収を待っているもの (ゾンビ) だけ
 * - live: まだ動いているものがある
 *
 * /proc を読める OS (Linux) ではゾンビと動いているものを分けて数える。
 * 読めない OS では kill(-pgid, 0) で、いるかどうかだけを見て、いれば live とする。
 *
 * /proc の一覧は 1 回では一度に取れない。一覧を取ったあとに、動いていたメンバーが子を作ってから終わると、
 * そのメンバーはゾンビに見え、新しい子は一覧に載らない。そこでゾンビだけに見えたら読み直し、
 * 前回になかったメンバーが現れたら、その間に動いていたものがいたので、もう一度読み直す。
 * 読む間に消えたプロセスがあった回も、消える前に子を作ったメンバーだったかもしれないので、もう一度読み直す
 * (グループが分からないので、ほかのプロセスでも読み直す)。
 * 新しいメンバーも消えたプロセスもなくゾンビだけなら、最後に読み始めた時点で動いているものはいない。
 * その回に載ったプロセスはどれも読めて、メンバーはどれも前の回でゾンビとして読んだもので、
 * ゾンビは子を作れず、グループの新しいメンバーはメンバーからしか生まれないため。
 * 残る例外は、前の回のあとに pid が再利用され、同じ番号の別のプロセスが同じグループに入る場合だけ。
 * afterScan はテスト用で、読み終えるたびに呼ばれる
 */
export function groupState(
  pgid: number,
  procRoot = "/proc",
  afterScan?: (count: number) => void,
): "none" | "zombies" | "live" {
  let seen: Set<string> | undefined;
  for (let count = 1; count <= MAX_GROUP_SCANS; count++) {
    let entries: string[];
    try {
      entries = readdirSync(procRoot);
    } catch {
      return groupExists(pgid) ? "live" : "none";
    }
    const scan = scanGroup(pgid, entries, procRoot);
    afterScan?.(count);
    if (scan.live) return "live";
    // 1 つも見つからなければ、ゾンビもいないので読み直さない (一覧にない子は呼び出し側が kill で確かめる)
    if (scan.pids.size === 0) return "none";
    if (!scan.vanished && seen?.size && [...scan.pids].every((pid) => seen?.has(pid))) return "zombies";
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

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  // 親が終了していても、グループに孫プロセスが残っていることがあるので終了状態は見ない
  if (child.pid === undefined) return;
  try {
    // detached で起動しているので、負の pid でプロセスグループ全体に送る
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // すでに終了している
    }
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
  if (!(opts.timeoutMs >= 1 && opts.timeoutMs <= MAX_TIMEOUT_MS)) {
    return Promise.reject(
      new RangeError(`timeoutMs は 1〜${MAX_TIMEOUT_MS} の範囲で指定してください: ${opts.timeoutMs}`),
    );
  }
  const started = Date.now();

  return new Promise((resolve) => {
    const log = createWriteStream(opts.logFile, { flags: "a" });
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
    let strayKilled = false;
    // 先頭が終わってグループを止めたあとは、もうシグナルを送らない。
    // グループが空になると番号が再利用され、別のプロセスグループに届くおそれがある
    let groupStopped = false;
    const kill = (signal: NodeJS.Signals) => {
      if (!groupStopped) killGroup(child, signal);
    };
    let exit: Pick<ProcessResult, "exitCode" | "signal" | "spawnError"> | undefined;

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

    const child = spawn(spec.command, spec.shell ? [] : spec.args, {
      cwd: opts.cwd,
      shell: spec.shell,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...spec.env },
    });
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
    // onSpawn の書き込みがロック待ちで止まっていた間も、時間上限に含める
    const onTimeout = () => {
      timedOut = true;
      stop();
    };
    const remaining = opts.timeoutMs - (Date.now() - started);
    if (remaining <= 0 && !recordError) onTimeout();
    const timer = setTimeout(onTimeout, Math.max(remaining, 1));
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    // 文字の途中でチャンクが切れても化けないよう、stdout と stderr を別々に復号する
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const streams = [child.stdout, child.stderr];
    // ログの書き込みが追いつかないときは、両方の読み込みを止めてメモリーに溜めない
    let draining = false;
    const write = (chunk: Buffer) => {
      if (logError) return;
      if (!log.write(chunk) && !draining) {
        draining = true;
        for (const s of streams) s.pause();
        log.once("drain", () => {
          draining = false;
          for (const s of streams) s.resume();
        });
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      write(chunk);
      const s = outDecoder.write(chunk);
      appendTail(s);
      lines.push(s);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      write(chunk);
      appendTail(errDecoder.write(chunk));
    });

    const done = () => {
      if (settled || !exit) return;
      settled = true;
      resolve({
        exitCode: exit.exitCode,
        signal: exit.signal,
        ...(exit.spawnError ? { spawnError: exit.spawnError } : {}),
        ...(logError ? { logError } : {}),
        ...(recordError ? { recordError } : {}),
        ...(outputCut ? { outputCut } : {}),
        ...(strayKilled ? { strayKilled } : {}),
        timedOut,
        aborted,
        tail,
        events,
        headEvents,
        durationMs: Date.now() - started,
      });
    };

    // ログを書けなくなったら (容量不足など)、出力を残せないのでプロセスを止めて失敗を返す
    log.on("error", (err) => {
      if (logError) return;
      logError = err.message;
      kill("SIGKILL");
      // drain はもう来ない。読み込みを再開し、出力を待つ側が書き込み待ちとして待ち続けないようにする
      draining = false;
      for (const s of streams) s.resume();
      done();
    });

    const stalledLog = () => `ログの書き込みが ${closeGraceMs} ミリ秒のあいだ進みません`;
    const finish = (r: Pick<ProcessResult, "exitCode" | "signal" | "spawnError">) => {
      if (exit) return;
      exit = r;
      active.delete(child);
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (closeTimer) clearTimeout(closeTimer);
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
      log.end(done);
      // 書き込みが止まったまま進まなければ (ファイルシステムが止まったなど)、ログの残りを書き終えるのを
      // 待ち続けると実行の枠を返せない。closeGraceMs の間まったく進まなければ、ログを書けなかったものとして返す
      let written = log.bytesWritten;
      const watchLog = () => {
        if (settled) return;
        if (log.bytesWritten !== written) {
          written = log.bytesWritten;
          setTimeout(watchLog, closeGraceMs).unref();
          return;
        }
        logError = stalledLog();
        log.destroy();
        done();
      };
      setTimeout(watchLog, closeGraceMs).unref();
    };

    child.on("error", (err) => finish({ exitCode: null, signal: null, spawnError: err.message }));
    // 出力を受け継いだ孫プロセスが残ると、パイプが閉じず close が来ない。先頭が終わった時点でグループごと止める
    child.on("exit", (code, signal) => {
      // 先頭が終わったあとは時間切れにしない。出力を待つ間に上限を過ぎても、正常な終了を timeout にしない
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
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
      if (state !== "none") kill("SIGKILL");
      groupStopped = true;
      // 止めたグループは、2 回目の Ctrl-C などでまとめて止める対象から外す
      active.delete(child);
      // setsid などで別のグループに移った子孫は止められず、出力を持ったまま残ることがある。
      // 待ち続けると実行の枠を返せないので、しばらく待って閉じなければ読むのをやめて返す
      // ログの書き込みが進んでいるかを見るため、待ち始めた時点で書けていた量を覚えておく
      let written = log.bytesWritten;
      const giveUp = () => {
        if (draining) {
          // ログの書き込み待ちで読むのを止めているだけなら、読み終わるまで待ち直す
          if (log.bytesWritten !== written) {
            written = log.bytesWritten;
            closeTimer = setTimeout(giveUp, closeGraceMs);
            return;
          }
          // 書き込みが closeGraceMs の間まったく進まないなら (ファイルシステムが止まったなど)、
          // 待ち続けると実行の枠を返せないので、ログを書けなかったものとして打ち切る
          logError = stalledLog();
          draining = false;
          log.destroy();
          for (const s of streams) s.destroy();
          finish({ exitCode: code, signal });
          return;
        }
        outputCut = true;
        for (const s of streams) s.destroy();
        finish({ exitCode: code, signal });
      };
      closeTimer = setTimeout(giveUp, closeGraceMs);
    });
    child.on("close", (code, signal) => finish({ exitCode: code, signal }));
  });
}
