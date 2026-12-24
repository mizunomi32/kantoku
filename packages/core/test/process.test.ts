import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs, {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  stat,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { Writable } from "node:stream";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  appendLog,
  descriptorUse,
  groupState,
  killAllProcesses,
  type LogIssue,
  type LogSink,
  MAX_LINE_CHARS,
  MAX_TIMEOUT_MS,
  type OpenLog,
  OUTPUT_CUT_REASON,
  processesUsingDir,
  processesUsingDirs,
  runProcess,
  type SpawnSpec,
  UNSTOPPED_CUT_REASON,
} from "../src/process.ts";
import { escapedChild, faultyLog, hasSetsid, tempDir } from "./helpers.ts";

let dir: string;
beforeEach(async () => {
  dir = await tempDir("proc");
});

const sh = (script: string): SpawnSpec => ({ command: script, args: [], shell: true });
const opts = (extra: Partial<Parameters<typeof runProcess>[1]> = {}) => ({
  cwd: dir,
  logFile: path.join(dir, "out.log"),
  timeoutMs: 10_000,
  killGraceMs: 500,
  ...extra,
});

/** プロセスが動いているか。終了済みで回収待ちのゾンビ (Linux の状態 Z) は止まったとみなす */
function isAlive(pid: number): boolean {
  try {
    const state = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2];
    return state !== "Z" && state !== "X";
  } catch {
    // /proc がない環境 (macOS など) ではシグナル 0 で確かめる
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

describe("runProcess", () => {
  test("終了コードと出力を返し、ログファイルに書き出す", async () => {
    const res = await runProcess(sh("echo hello; echo oops >&2; exit 3"), opts());
    expect(res.exitCode).toBe(3);
    expect(res.timedOut).toBe(false);
    expect(res.tail).toContain("hello");
    expect(res.tail).toContain("oops");
    const log = await readFile(path.join(dir, "out.log"), "utf8");
    expect(log).toContain("hello");
    expect(log).toContain("oops");
  });

  test("引数はシェルを通さずに渡す", async () => {
    const res = await runProcess(
      {
        command: "node",
        args: ["-e", "console.log(process.argv[1])", "$(echo injected); rm -rf /"],
        shell: false,
      },
      opts(),
    );
    expect(res.exitCode).toBe(0);
    expect(res.tail.trim()).toBe("$(echo injected); rm -rf /");
  });

  test("stdout の JSON 行を集め、それ以外の行は無視する", async () => {
    const seen: unknown[] = [];
    const res = await runProcess(
      sh(`echo '{"type":"a"}'; echo 'not json'; echo '{broken'; printf '{"type":"b"}'`),
      opts({ onEvent: (e) => seen.push(e) }),
    );
    expect(res.events).toEqual([{ type: "a" }, { type: "b" }]);
    expect(seen).toEqual(res.events);
  });

  test("保持する JSON イベントは新しいものだけ残す", async () => {
    const res = await runProcess(
      sh(`for i in 1 2 3 4 5; do echo "{\\"n\\":$i}"; done`),
      opts({ maxEvents: 2 }),
    );
    expect(res.events).toEqual([{ n: 4 }, { n: 5 }]);
  });

  test("環境変数を追加できる", async () => {
    const res = await runProcess(
      { command: 'printf %s "$KANTOKU_TEST"', args: [], shell: true, env: { KANTOKU_TEST: "value" } },
      opts(),
    );
    expect(res.tail).toBe("value");
  });

  test("時間切れのときは孫プロセスも含めて止める", async () => {
    const pidFile = path.join(dir, "grandchild.pid");
    const res = await runProcess(sh(`sleep 30 & echo $! > ${pidFile}; wait`), opts({ timeoutMs: 300 }));
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
    const grandchild = Number(await readFile(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 100));
    expect(isAlive(grandchild)).toBe(false);
  });

  test("正常に終わったときも、出力をよそへ向けて残った孫プロセスを止める", async () => {
    const pidFile = path.join(dir, "leftover.pid");
    const res = await runProcess(sh(`sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}; exit 0`), opts());
    expect(res.exitCode).toBe(0);
    // 子に任せた処理を途中で止めたことを、呼び出し側が見分けられる
    expect(res.strayKilled).toBe(true);
    const leftover = Number(await readFile(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 100));
    expect(isAlive(leftover)).toBe(false);
  });

  test("groupState は、回収待ちのゾンビだけのグループを動いている子として数えない", () => {
    const root = path.join(dir, "proc");
    const proc = (pid: number, stat: string) => {
      mkdirSync(path.join(root, String(pid)), { recursive: true });
      writeFileSync(path.join(root, String(pid), "stat"), stat);
    };
    mkdirSync(path.join(root, "self"), { recursive: true });
    proc(10, "10 (sh) Z 1 4242 4242 0 -1");
    proc(11, "11 (other) S 1 5000 5000 0 -1");
    expect(groupState(4242, root)).toBe("zombies");
    expect(groupState(6000, root)).toBe("none");
    // コマンド名に空白や ) が入っていても、グループを読み違えない
    proc(12, "12 (a) b (c) R 1 4242 4242 0 -1");
    expect(groupState(4242, root)).toBe("live");
  });

  test("groupState は、読んでいる間に子を作って終わったメンバーがいても、動いている子を見落とさない", () => {
    const root = path.join(dir, "proc");
    const proc = (pid: number, stat: string) => {
      mkdirSync(path.join(root, String(pid)), { recursive: true });
      writeFileSync(path.join(root, String(pid), "stat"), stat);
    };
    // 1 回目の一覧ではゾンビだけに見えたが、その間にメンバーが新しい子を作っていた
    proc(10, "10 (sh) Z 1 4242 4242 0 -1");
    expect(
      groupState(4242, root, (count) => {
        if (count === 1) proc(13, "13 (sleep) S 10 4242 4242 0 -1");
      }),
    ).toBe("live");
    rmSync(path.join(root, "13"), { recursive: true });
    // 新しく現れたのがゾンビでも、その間に動いていたので読み直し、増えなくなったらゾンビだけとする
    let scans = 0;
    expect(
      groupState(4242, root, (count) => {
        scans = count;
        if (count === 1) proc(14, "14 (true) Z 10 4242 4242 0 -1");
      }),
    ).toBe("zombies");
    expect(scans).toBe(3);
  });

  test("groupState は、読む前に消えたプロセスがあった回からは、ゾンビだけと決めない", () => {
    const root = path.join(dir, "proc");
    const proc = (pid: number, stat: string) => {
      mkdirSync(path.join(root, String(pid)), { recursive: true });
      writeFileSync(path.join(root, String(pid), "stat"), stat);
    };
    proc(10, "10 (sh) Z 1 4242 4242 0 -1");
    // stat のない番号は、一覧に載ったのに読む前に消えたプロセスにあたる
    // (消える前に子を作っていたかもしれないので、その回からは決めずに読み直す)
    let scans = 0;
    expect(
      groupState(4242, root, (count) => {
        scans = count;
        if (count === 1) mkdirSync(path.join(root, "15"));
        if (count === 2) rmSync(path.join(root, "15"), { recursive: true });
      }),
    ).toBe("zombies");
    expect(scans).toBe(3);
    // 消えるプロセスがいつまでも続くなら、動いている子がいるものとして扱う
    mkdirSync(path.join(root, "15"));
    expect(groupState(4242, root)).toBe("live");
  });

  describe("groupState は、プロセスの出入りが続くマシンでも、消えたものがメンバーではないと分かれば読み直さない", () => {
    let root: string;
    const proc = (pid: number, stat: string) => {
      mkdirSync(path.join(root, String(pid)), { recursive: true });
      writeFileSync(path.join(root, String(pid), "stat"), stat);
    };
    /** 一覧には載るが、読めないようにする */
    const vanish = (pid: number) => rmSync(path.join(root, String(pid), "stat"), { force: true });
    beforeEach(() => {
      root = path.join(dir, "proc");
      proc(10, "10 (sh) Z 1 4242 4242 0 -1");
    });

    test("別のセッションにいるのを読めていたものは、消えても数えない", () => {
      proc(20, "20 (cc) R 1 5000 5000 0 -1");
      expect(groupState(4242, root, () => vanish(20))).toBe("zombies");
    });

    test("同じセッションにいたものは、あとからグループに入れるので数える", () => {
      proc(20, "20 (cc) R 1 4300 4242 0 -1");
      expect(groupState(4242, root, () => vanish(20))).toBe("live");
    });

    test("読む間に回収され、グループが分からなくなったもの (-1) は、消えたものとして数える", () => {
      proc(20, "20 (cc) X 0 -1 -1 0 -1");
      expect(groupState(4242, root)).toBe("live");
    });

    test("一度も読めずに消えるものが何回か続いても、落ち着くまで読み直す", () => {
      mkdirSync(path.join(root, "20"));
      const settle = (count: number) => {
        if (count === 10) rmSync(path.join(root, "20"), { recursive: true });
      };
      expect(groupState(4242, root, settle)).toBe("zombies");
    });

    test("/proc がほかの利用者のプロセスを隠す設定なら、見えるのがゾンビだけでも、ほかにいないとは言わない", () => {
      const mounted = (options: string) => {
        mkdirSync(path.join(root, "self"), { recursive: true });
        // 0:0 は、実際のデバイスには付かない番号。テストのディスクと重なると、そちらを /proc とみなしてしまう
        writeFileSync(
          path.join(root, "self", "mountinfo"),
          `1 0 0:0 / / rw - ext4 /dev/x rw,hidepid=2\n2 1 0:5 / /proc rw shared:5 - proc proc ${options}\n`,
        );
        return groupState(4242, root);
      };
      expect(mounted("rw,hidepid=2")).toBe("unknown");
      expect(mounted("rw,hidepid=invisible")).toBe("unknown");
      expect(mounted("rw,gid=10,hidepid=1")).toBe("unknown");
      expect(mounted("rw,hidepid=0")).toBe("zombies");
      expect(mounted("rw")).toBe("zombies");
    });

    test("マウントの順番でなく、いま見えている /proc の設定を見る", () => {
      const { dev } = statSync(root, { bigint: true });
      const visible = `${((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n)}:${(dev & 0xffn) | ((dev >> 12n) & 0xffffff00n)}`;
      const mounted = (seen: string, last: string) => {
        mkdirSync(path.join(root, "self"), { recursive: true });
        writeFileSync(
          path.join(root, "self", "mountinfo"),
          `3 1 ${visible} / /proc rw - proc proc ${seen}\n2 1 0:99999 / /proc rw - proc proc ${last}\n`,
        );
        return groupState(4242, root);
      };
      expect(mounted("rw,hidepid=2", "rw")).toBe("unknown");
      expect(mounted("rw", "rw,hidepid=2")).toBe("zombies");
    });

    test("設定を読めなければ、隠しているかもしれないものとする", () => {
      // ディレクトリなので、あるのに読めない (EISDIR)
      mkdirSync(path.join(root, "self", "mountinfo"), { recursive: true });
      expect(groupState(4242, root)).toBe("unknown");
    });

    test("読む前にグループを出たかもしれないものがいれば、その間に作られた子を探して読み直す", () => {
      // 20 は 1 回目のあとに一覧へ載り、読まれる前に、子の 21 を作って新しいセッションへ移った
      const step = (count: number) => {
        if (count === 1) proc(20, "20 (setsid) S 1 20 20 0 -1");
        if (count === 2) proc(21, "21 (sleep) S 20 4242 4242 0 -1");
      };
      expect(groupState(4242, root, step)).toBe("live");
    });

    test("新しいセッションを作るプロセスが次々と現れても、動いている子がいることにしない", () => {
      const step = (count: number) => {
        const pid = 100 + count;
        proc(pid, `${pid} (setsid) S 1 ${pid} ${pid} 0 -1`);
      };
      expect(groupState(4242, root, step)).toBe("zombies");
    });

    test("落ち着く前に、消えたものの作った子が見つかれば、動いているとする", () => {
      mkdirSync(path.join(root, "20"));
      const settle = (count: number) => {
        if (count === 10) proc(21, "21 (sleep) S 1 4242 4242 0 -1");
      };
      expect(groupState(4242, root, settle)).toBe("live");
    });
  });

  test("groupState は、/proc を読めず kill が EPERM で拒まれたとき、誰かいるものとして扱う", () => {
    const missing = path.join(dir, "no-proc");
    const kill = vi.spyOn(process, "kill");
    try {
      kill.mockImplementation(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      expect(groupState(4242, missing)).toBe("live");
      kill.mockImplementation(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });
      expect(groupState(4242, missing)).toBe("none");
    } finally {
      kill.mockRestore();
    }
  });

  test("止まったログをあきらめる知らせが例外を投げても、ログを閉じて結果を返す", async () => {
    const log = Object.assign(new Writable({ write() {} }), {
      bytesWritten: 0,
      onStalled: () => {
        throw new Error("知らせられません");
      },
    });
    const res = await runProcess(sh("echo hi"), opts({ closeGraceMs: 100, openLog: () => log }));
    expect(res.logError).toContain("進みません");
    expect(log.destroyed).toBe(true);
  });

  test("ログの書き込みが進まないまま止まったら、待ち続けずにログのエラーとして返す", async () => {
    // 読み手のいない FIFO は、開く段階で止まったままになる (止まったファイルシステムにあたる)
    const fifo = path.join(dir, "stuck.fifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    try {
      // ログの書き込みの待ち (16 KiB) を超え、パイプ (64 KiB) には収まる量を出して終わる
      const issues: LogIssue[] = [];
      const res = await runProcess(
        sh("head -c 40000 /dev/zero; exit 0"),
        opts({ logFile: fifo, closeGraceMs: 300, onLogIssue: (i) => issues.push(i) }),
      );
      expect(res.logError).toContain("進みません");
      // 結果に入れるだけでなく、分かった時点で知らせる (知らせないと、試行の記録に残るのが遅れる)
      expect(issues).toEqual([{ state: "incomplete", reason: res.logError }]);
      expect(res.exitCode).toBe(0);
      // 出力は最後まで読めているので、読むのをやめた印は付かない
      expect(res.outputCut).toBeUndefined();
    } finally {
      // 開くのを待っているスレッドを解放する
      closeSync(openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK));
    }
  });

  test.skipIf(!hasSetsid)(
    "ログの書き込み待ちのまま、出力が閉じるのを待つのを打ち切ったら、出力も最後まで読めていないものとして返す",
    async () => {
      const fifo = path.join(dir, "stuck.fifo");
      const pidFile = path.join(dir, "stuck.pid");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const issues: LogIssue[] = [];
      try {
        // 出力を持ったまま残る子がいて出力が閉じず、ログも進まない。ログの書き込みの待ちとパイプの両方に
        // 収まらない量を出すので、読むのが止まり、プロセスは書き込みで待ったまま時間切れになる
        const res = await runProcess(
          sh(`${escapedChild(pidFile)}; head -c 1000000 /dev/zero`),
          opts({ logFile: fifo, timeoutMs: 1500, closeGraceMs: 300, onLogIssue: (i) => issues.push(i) }),
        );
        expect(res.timedOut).toBe(true);
        // 2 つのことが起きている。どちらも結果に入れる
        expect(res.logError).toBe("ログの書き込みが 300 ミリ秒のあいだ進みません");
        // 残った子の出力は読んでいないので、ログが欠けただけの結果 (logError だけ) とは区別する
        expect(res.outputCut).toBe(true);
        // 出力が閉じないのは残った子のため。ログが進まないだけなら、先頭が終わったあとに出力は閉じる
        expect(res.outputCutReason).toBe(OUTPUT_CUT_REASON);
        // 書き込みの失敗 (incomplete) ではなく、読むのをやめたこと (cut) として 1 回だけ、両方の理由を入れて知らせる
        expect(issues).toEqual([
          { state: "cut", reason: `${OUTPUT_CUT_REASON}（ログの書き込みにも失敗しました: ${res.logError}）` },
        ]);
      } finally {
        closeSync(openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK));
        try {
          process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
        } catch {
          // すでに終わっている
        }
      }
    },
  );

  test("子を待ってから終わったときは、残った子を止めたことにしない", async () => {
    const res = await runProcess(sh("sleep 0.1 & wait; exit 0"), opts());
    expect(res.exitCode).toBe(0);
    expect(res.strayKilled).toBeUndefined();
  });

  test("出力を受け継いだ孫プロセスが残っても、先頭が終われば待たずに返す", async () => {
    const pidFile = path.join(dir, "inherit.pid");
    const started = Date.now();
    const res = await runProcess(sh(`sleep 30 & echo $! > ${pidFile}; exit 0`), opts());
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
    const leftover = Number(await readFile(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 100));
    expect(isAlive(leftover)).toBe(false);
  });

  test.skipIf(!hasSetsid)(
    "別のセッションに移った子が出力を持ったまま残っても、しばらく待って返す",
    async () => {
      const pidFile = path.join(dir, "escaped.pid");
      const issues: LogIssue[] = [];
      const res = await runProcess(
        sh(`${escapedChild(pidFile)}; exit 0`),
        opts({ closeGraceMs: 300, onLogIssue: (i) => issues.push(i) }),
      );
      const escaped = Number(await readFile(pidFile, "utf8"));
      try {
        expect(res.exitCode).toBe(0);
        expect(res.timedOut).toBe(false);
        // 待ち続けた場合は、子が残る 30 秒の間返らず、テストの時間上限で失敗する
        expect(res.outputCut).toBe(true);
        // 読むのをやめたことは、書き込みの失敗 (incomplete) とは別の状態で知らせる
        expect(issues).toEqual([{ state: "cut", reason: OUTPUT_CUT_REASON }]);
        expect(res.outputCutReason).toBe(OUTPUT_CUT_REASON);
        expect(res.logError).toBeUndefined();
      } finally {
        try {
          process.kill(escaped, "SIGKILL");
        } catch {
          // すでに終わっている
        }
      }
    },
  );

  test("onSpawn で待った時間も時間上限に含める", async () => {
    // コマンドは待っている間に終わるが、終わったのは時間上限の後
    const res = await runProcess(
      sh("sleep 0.3"),
      opts({
        timeoutMs: 200,
        onSpawn: () => {
          // 同期の書き込みがロック待ちで止まった場合と同じく、イベントループを止める
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
        },
      }),
    );
    expect(res.timedOut).toBe(true);
  });

  test("SIGTERM を無視するプロセスは猶予の後に SIGKILL で止める", async () => {
    const res = await runProcess(sh("trap '' TERM; sleep 30"), opts({ timeoutMs: 200, killGraceMs: 200 }));
    expect(res.timedOut).toBe(true);
    expect(res.durationMs).toBeLessThan(5_000);
  });

  test("AbortSignal で中断できる", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const res = await runProcess(sh("sleep 30"), opts({ signal: ac.signal }));
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
  });

  test("中断済みのシグナルを渡すとすぐに止める", async () => {
    const res = await runProcess(sh("sleep 30"), opts({ signal: AbortSignal.abort() }));
    expect(res.aborted).toBe(true);
    expect(res.durationMs).toBeLessThan(5_000);
  });

  test("チャンクの境界で割れた複数バイト文字も化けずに読める", async () => {
    // 「あ」(E3 81 82) を 1 バイトずつ間を空けて書く
    const script = `const b = Buffer.from('{"t":"あ"}\\nいう'); let i = 0;
      const tick = () => { if (i < b.length) { process.stdout.write(b.subarray(i, ++i)); setTimeout(tick, 2); } };
      tick();`;
    const res = await runProcess({ command: process.execPath, args: ["-e", script], shell: false }, opts());
    expect(res.events).toEqual([{ t: "あ" }]);
    expect(res.tail).toBe('{"t":"あ"}\nいう');
    expect(await readFile(path.join(dir, "out.log"), "utf8")).toBe('{"t":"あ"}\nいう');
  });

  test("先頭のイベントは maxEvents で捨てられても headEvents に残る", async () => {
    const res = await runProcess(
      sh(`for i in 1 2 3 4 5; do echo "{\\"n\\":$i}"; done`),
      opts({ maxEvents: 2 }),
    );
    expect(res.events).toEqual([{ n: 4 }, { n: 5 }]);
    expect(res.headEvents.slice(0, 2)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  test("改行のない長い出力を JSON として読まず、ログには残す", async () => {
    const script =
      "const s = 'x'.repeat(65536); for (let i = 0; i < 64; i++) process.stdout.write(s); process.stdout.write('\\n{\\\"ok\\\":1}\\n');";
    const started = Date.now();
    const res = await runProcess({ command: process.execPath, args: ["-e", script], shell: false }, opts());
    expect(Date.now() - started).toBeLessThan(5000);
    expect(res.events).toEqual([{ ok: 1 }]);
    expect((await readFile(path.join(dir, "out.log"))).length).toBe(65536 * 64 + 10);
  });

  test("チャンクをまたぐ行は、上限以内なら読み、超えたら捨てる", async () => {
    // 上限ちょうどの JSON 行と、上限を 1 文字超える JSON 行を、改行の手前で分けて書く
    const script = `const max = ${MAX_LINE_CHARS};
      const line = (n) => '{"p":"' + 'x'.repeat(n - 8) + '"}';
      const ok = line(max), big = line(max + 1);
      const parts = [ok.slice(0, max - 10), ok.slice(max - 10) + '\\n' + big.slice(0, max - 10), big.slice(max - 10) + '\\n{"last":1}\\n'];
      let i = 0; const tick = () => { if (i < parts.length) { process.stdout.write(parts[i++]); setTimeout(tick, 5); } }; tick();`;
    const res = await runProcess({ command: process.execPath, args: ["-e", script], shell: false }, opts());
    expect(res.events).toHaveLength(2);
    expect((res.events[0] as { p: string }).p).toHaveLength(MAX_LINE_CHARS - 8);
    expect(res.events[1]).toEqual({ last: 1 });
  });

  test("onSpawn にプロセスグループの ID を渡す。記録に失敗したら、プロセスを止めて失敗を返す", async () => {
    const pids: number[] = [];
    const ok = await runProcess(sh("echo ok"), opts({ onSpawn: (pid) => pids.push(pid) }));
    expect(pids).toHaveLength(1);
    expect(ok.recordError).toBeUndefined();

    const started = Date.now();
    const res = await runProcess(
      sh("sleep 5; echo late"),
      opts({
        onSpawn: () => {
          throw new Error("store failed");
        },
      }),
    );
    expect(res.recordError).toBe("store failed");
    expect(res.tail).not.toContain("late");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test.skipIf(!hasSetsid)(
    "先頭が終わったあと出力を待つ間に時間上限を過ぎても、時間切れにしない",
    async () => {
      const pidFile = path.join(dir, "late.pid");
      // 起動待ちは 2 秒で打ち切るので、先頭は時間上限 (2.5 秒) より前に終わる。
      // 時間上限は、そのあと出力を待つ間 (3 秒) に来る
      const res = await runProcess(
        sh(`${escapedChild(pidFile, 2000)}; exit 0`),
        opts({ timeoutMs: 2500, closeGraceMs: 3000 }),
      );
      try {
        expect(res.exitCode).toBe(0);
        expect(res.timedOut).toBe(false);
        expect(res.outputCut).toBe(true);
      } finally {
        try {
          process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
        } catch {
          // すでに終わっている
        }
      }
    },
  );

  test.skipIf(!hasSetsid)("書き込み待ちの間にログを書けなくなっても、出力を待ち続けずに返す", async () => {
    const pidFile = path.join(dir, "full.pid");
    // 出力を持ったまま残る子を作ってから、大きな出力でログの書き込み待ちにし、/dev/full への書き込みで失敗させる
    const issues: LogIssue[] = [];
    const res = await runProcess(sh(`${escapedChild(pidFile)}; head -c 1000000 /dev/zero; exit 0`), {
      ...opts({ closeGraceMs: 300, onLogIssue: (i) => issues.push(i) }),
      logFile: "/dev/full",
    });
    try {
      // 待ち続けた場合は、子が残る 30 秒の間返らず、テストの時間上限で失敗する
      expect(res.logError).toMatch(/ENOSPC/);
      // 書けなくなったあとで、残った子のために読むのもやめた。あとから起きた cut を、先の書き込みの失敗で隠さない
      expect(res.outputCut).toBe(true);
      expect(res.outputCutReason).toBe(OUTPUT_CUT_REASON);
      expect(issues).toEqual([
        { state: "incomplete", reason: res.logError },
        { state: "cut", reason: `${OUTPUT_CUT_REASON}（ログの書き込みにも失敗しました: ${res.logError}）` },
      ]);
    } finally {
      try {
        process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
      } catch {
        // 起動する前に止めた
      }
    }
  });

  test("onSpawn が Error 以外を投げても、プロセスを止めて失敗を返す", async () => {
    const res = await runProcess(
      sh("sleep 5; echo late"),
      opts({
        onSpawn: () => {
          throw null;
        },
      }),
    );
    expect(res.recordError).toBe("null");
    expect(res.tail).not.toContain("late");
  });

  test("onSpawn が空のメッセージで失敗しても、記録の失敗として返す", async () => {
    const res = await runProcess(
      sh("sleep 5; echo late"),
      opts({
        onSpawn: () => {
          throw new Error("");
        },
      }),
    );
    expect(res.recordError).toBe("プロセスの ID を書き込めませんでした");
    expect(res.tail).not.toContain("late");
  });

  test("onSpawn が文字列にできない値を投げても、プロセスグループごと止めて失敗を返す", async () => {
    const kill = vi.spyOn(process, "kill");
    let pid = 0;
    try {
      const res = await runProcess(
        sh("sleep 5; echo late"),
        opts({
          onSpawn: (p) => {
            pid = p;
            throw Object.create(null);
          },
        }),
      );
      expect(res.recordError).toBe("プロセスの ID を書き込めませんでした");
      expect(res.tail).not.toContain("late");
      // 先頭のプロセスだけでなく、グループ全体 (負の pid) に送っている
      expect(kill).toHaveBeenCalledWith(-pid, "SIGKILL");
    } finally {
      kill.mockRestore();
    }
  });

  test("出力をすべて読めたときは outputCut を付けない", async () => {
    const res = await runProcess(sh("echo done"), opts());
    expect(res.outputCut).toBeUndefined();
  });

  test("setTimeout に渡せない時間上限は拒否する", async () => {
    await expect(runProcess(sh("true"), opts({ timeoutMs: MAX_TIMEOUT_MS + 1 }))).rejects.toThrow(RangeError);
    await expect(runProcess(sh("true"), opts({ timeoutMs: 0 }))).rejects.toThrow(RangeError);
    await expect(runProcess(sh("true"), opts({ timeoutMs: 0.5 }))).rejects.toThrow(RangeError);
  });

  describe("ログの書き込みの失敗", () => {
    /** 知らせを集める。go を渡すと、最初の知らせでそのファイルを作る */
    const collect = (go?: string) => {
      const issues: LogIssue[] = [];
      return {
        issues,
        onLogIssue: (issue: LogIssue) => {
          issues.push(issue);
          if (go) writeFileSync(go, "");
        },
      };
    };
    /** go ができるまで待ってから続きを出す。知らせが、プロセスの動いている間に届かなければ時間切れになる */
    const waitFor = (go: string) => `while [ ! -f ${go} ]; do sleep 0.02; done`;

    test("ログを開けなくても、プロセスは止めずに logError を返し、開けなかった時点で知らせる", async () => {
      const go = path.join(dir, "go");
      const { issues, onLogIssue } = collect(go);
      const res = await runProcess(
        sh(`${waitFor(go)}; echo '{"n":1}'; echo out; exit 3`),
        opts({ logFile: path.join(dir, "no-such-dir", "out.log"), onLogIssue }),
      );
      expect(res).toMatchObject({ exitCode: 3, timedOut: false, events: [{ n: 1 }] });
      expect(res.tail).toContain("out");
      expect(res.logError).toMatch(/ENOENT/);
      expect(res.outputCut).toBeUndefined();
      expect(issues).toEqual([{ state: "incomplete", reason: res.logError }]);
    });

    test("開く処理が例外を投げても、プロセスは動かして logError を返す", async () => {
      const { issues, onLogIssue } = collect();
      const res = await runProcess(
        sh("echo out"),
        opts({
          onLogIssue,
          openLog: () => {
            throw new Error("開けません");
          },
        }),
      );
      expect(res).toMatchObject({ exitCode: 0, logError: "開けません", tail: "out\n" });
      expect(issues).toEqual([{ state: "incomplete", reason: "開けません" }]);
    });

    test("途中で書けなくなっても、プロセスは止めずに出力を読み続け、書けなくなった時点で知らせる", async () => {
      const go = path.join(dir, "go");
      const { issues, onLogIssue } = collect(go);
      const res = await runProcess(
        sh(`echo first; ${waitFor(go)}; echo second; echo '{"n":2}'`),
        opts({ onLogIssue, openLog: faultyLog({ writeAfter: 0 }) }),
      );
      expect(res).toMatchObject({ exitCode: 0, signal: null, timedOut: false, events: [{ n: 2 }] });
      expect(res.tail).toBe('first\nsecond\n{"n":2}\n');
      expect(res.logError).toMatch(/ENOSPC/);
      expect(issues).toEqual([{ state: "incomplete", reason: res.logError }]);
    });

    test("書けた分はログに残り、失敗した後の分は残らない", async () => {
      const go = path.join(dir, "go");
      const firstWritten = path.join(dir, "first-written");
      const { onLogIssue } = collect(go);
      // 1 回目の書き込み (6 バイト) は通し、2 回目を失敗させる。2 回目は、1 回目を書き終えてから出す
      // (時間で待つと、遅い環境では 2 つが 1 回の書き込みにまとまる)。3 回目は、失敗を知らせたあとに出す
      const res = await runProcess(
        sh(`echo first; ${waitFor(firstWritten)}; echo second; ${waitFor(go)}; echo third`),
        opts({
          onLogIssue,
          openLog: faultyLog({ writeAfter: 6, onWritten: () => writeFileSync(firstWritten, "") }),
        }),
      );
      expect(res.logError).toMatch(/ENOSPC/);
      expect(res.tail).toBe("first\nsecond\nthird\n");
      expect(await readFile(path.join(dir, "out.log"), "utf8")).toBe("first\n");
    });

    test("プロセスが終わったあとの最後の書き出しの失敗も logError に入る", async () => {
      const { issues, onLogIssue } = collect();
      // 書き込みの失敗を遅らせ、プロセスが終わって書き出しを閉じようとしたあとに届かせる
      const res = await runProcess(
        sh("echo out"),
        opts({ onLogIssue, openLog: faultyLog({ writeAfter: 0, writeDelayMs: 300 }) }),
      );
      expect(res.exitCode).toBe(0);
      expect(res.durationMs).toBeGreaterThanOrEqual(250);
      expect(res.logError).toMatch(/ENOSPC/);
      expect(issues).toEqual([{ state: "incomplete", reason: res.logError }]);
    });

    test.skipIf(!hasSetsid)(
      "読むのをやめたあとで閉じるのに失敗しても、弱い状態 (incomplete) では知らせず、両方の原因を入れた cut を知らせ直す",
      async () => {
        const pidFile = path.join(dir, "cut-close.pid");
        const { issues, onLogIssue } = collect();
        const res = await runProcess(
          sh(`echo out; ${escapedChild(pidFile)}; exit 0`),
          opts({ closeGraceMs: 300, onLogIssue, openLog: faultyLog({ close: true }) }),
        );
        try {
          expect(res).toMatchObject({ outputCut: true, outputCutReason: OUTPUT_CUT_REASON });
          expect(res.logError).toMatch(/EIO/);
          expect(issues).toEqual([
            { state: "cut", reason: OUTPUT_CUT_REASON },
            {
              state: "cut",
              reason: `${OUTPUT_CUT_REASON}（ログの書き込みにも失敗しました: ${res.logError}）`,
            },
          ]);
        } finally {
          try {
            process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
          } catch {
            // すでに終わっている
          }
        }
      },
    );

    test.skipIf(!hasSetsid)(
      "書き込みの失敗を記録できず、そのあとで読むのもやめたときは、記録できなかった方の知らせを返す",
      async () => {
        const pidFile = path.join(dir, "unrecorded.pid");
        const issues: LogIssue[] = [];
        const res = await runProcess(
          sh(`${escapedChild(pidFile)}; echo out; sleep 30`),
          opts({
            closeGraceMs: 300,
            openLog: faultyLog({ writeAfter: 0 }),
            onLogIssue: (issue) => {
              issues.push(issue);
              if (issue.state === "incomplete") throw new Error("記録できません");
            },
          }),
        );
        try {
          expect(res).toMatchObject({ signal: "SIGTERM", outputCut: true, logRecordError: "記録できません" });
          expect(res.logError).toMatch(/ENOSPC/);
          expect(res.logRecordIssue).toEqual({ state: "incomplete", reason: res.logError });
          expect(issues.map((i) => i.state)).toEqual(["incomplete", "cut"]);
        } finally {
          try {
            process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
          } catch {
            // すでに終わっている
          }
        }
      },
    );

    test.skipIf(!hasSetsid)(
      "読むのをやめたことを記録できたあとで、書き込みの失敗だけを記録できなかったら、記録できなかったのは書き込みの失敗とする",
      async () => {
        const pidFile = path.join(dir, "cut-recorded.pid");
        const issues: LogIssue[] = [];
        const res = await runProcess(
          sh(`echo out; ${escapedChild(pidFile)}; exit 0`),
          opts({
            closeGraceMs: 300,
            openLog: faultyLog({ close: true }),
            onLogIssue: (issue) => {
              issues.push(issue);
              // 1 回目 (読むのをやめた) は記録でき、2 回目 (書き込みの失敗を足した cut) は記録できない
              if (issues.length === 2) throw new Error("記録できません");
            },
          }),
        );
        try {
          expect(issues.map((i) => i.state)).toEqual(["cut", "cut"]);
          expect(res.logError).toMatch(/EIO/);
          expect(res.logRecordError).toBe("記録できません");
          expect(res.logRecordIssue).toEqual({ state: "incomplete", reason: res.logError });
        } finally {
          try {
            process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
          } catch {
            // すでに終わっている
          }
        }
      },
    );

    test.skipIf(!hasSetsid)(
      "書き込みの失敗も、読むのをやめたことも記録できなかったら、最初に記録できなかった方を返す",
      async () => {
        const pidFile = path.join(dir, "both-unrecorded.pid");
        const res = await runProcess(
          sh(`${escapedChild(pidFile)}; echo out; sleep 30`),
          opts({
            closeGraceMs: 300,
            openLog: faultyLog({ writeAfter: 0 }),
            onLogIssue: (issue) => {
              throw new Error(`記録できません (${issue.state})`);
            },
          }),
        );
        try {
          expect(res.outputCut).toBe(true);
          expect(res.logRecordError).toBe("記録できません (incomplete)");
          expect(res.logRecordIssue).toEqual({ state: "incomplete", reason: res.logError });
        } finally {
          try {
            process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
          } catch {
            // すでに終わっている
          }
        }
      },
    );

    test("閉じるときの失敗も logError に入る", async () => {
      const { issues, onLogIssue } = collect();
      const res = await runProcess(sh("echo out"), opts({ onLogIssue, openLog: faultyLog({ close: true }) }));
      expect(res.exitCode).toBe(0);
      expect(res.logError).toMatch(/EIO/);
      expect(issues).toEqual([{ state: "incomplete", reason: res.logError }]);
      // 書き込みそのものは通っている
      expect(await readFile(path.join(dir, "out.log"), "utf8")).toBe("out\n");
    });

    test("失敗がなければ、知らせも logError もない", async () => {
      const { issues, onLogIssue } = collect();
      const res = await runProcess(sh("echo out"), opts({ onLogIssue, openLog: faultyLog({}) }));
      expect(res.logError).toBeUndefined();
      expect(issues).toEqual([]);
    });

    test("知らせ先が例外を投げたら (記録できない)、プロセスを止めて logRecordError を返す", async () => {
      const pidFile = path.join(dir, "child.pid");
      const res = await runProcess(
        // 孫も含めて止まることを確かめる
        // (出力するとすぐ止められるので、pid を先に書く)
        sh(`sleep 30 & echo $! > ${pidFile}; echo first; wait; echo second`),
        opts({
          openLog: faultyLog({ writeAfter: 0 }),
          onLogIssue: () => {
            throw new Error("記録できません");
          },
        }),
      );
      // 止めなければ、sleep の 30 秒の間返らず、時間上限 (10 秒) で timedOut になる
      expect(res).toMatchObject({ exitCode: null, signal: "SIGTERM", timedOut: false, aborted: false });
      expect(res.durationMs).toBeLessThan(5000);
      expect(res.logError).toMatch(/ENOSPC/);
      expect(res.logRecordError).toBe("記録できません");
      // 記録できなかった知らせも返す
      expect(res.logRecordIssue).toEqual({ state: "incomplete", reason: res.logError });
      expect(res.tail).toBe("first\n");
      await new Promise((r) => setTimeout(r, 100));
      expect(isAlive(Number(await readFile(pidFile, "utf8")))).toBe(false);
    });

    test("ログを開けず、起動も例外で失敗したら、落ちずに両方の理由を返す", async () => {
      // 引数の NUL 文字は、spawn が起動の前に例外を投げる。ログの error を誰も受けないと、kantoku ごと落ちる
      const unhandled = vi.fn();
      process.on("uncaughtException", unhandled);
      try {
        const res = await runProcess(
          { command: "true", args: ["a\0b"], shell: false },
          opts({ logFile: path.join(dir, "no-such-dir", "out.log") }),
        );
        expect(res.spawnError).toMatch(/null bytes/);
        expect(res.logError).toMatch(/ENOENT/);
        await new Promise((r) => setTimeout(r, 100));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("uncaughtException", unhandled);
      }
    });

    test.each([
      { why: "NUL 文字", args: ["a\0b"], message: /null bytes/ },
      { why: "長すぎる引数", args: ["x".repeat(4 * 1024 * 1024)], message: /E2BIG/ },
    ])("起動が例外で失敗しても ($why)、spawnError を返し、開いたログを閉じる", async ({ args, message }) => {
      const logs: LogSink[] = [];
      const open = faultyLog({});
      const onSpawn = vi.fn();
      const res = await runProcess(
        { command: "true", args, shell: false },
        opts({
          onSpawn,
          openLog: (file) => {
            const log = open(file);
            logs.push(log);
            return log;
          },
        }),
      );
      expect(res.spawnError).toMatch(message);
      expect(res).toMatchObject({ exitCode: null, signal: null, timedOut: false, aborted: false });
      expect(res.logError).toBeUndefined();
      expect(onSpawn).not.toHaveBeenCalled();
      expect(logs.map((l) => l.closed)).toEqual([true]);
    });

    /**
     * 決めた回数だけ書き込みを終え、そのあとは終わらせない (エラーにもしない) 書き出し先。
     * step は 1 回分の書き込みを終える処理で、終わったら done を呼ぶ
     */
    const stallingLog = (completes: number, step: (done: () => void) => void = (done) => done()) => {
      const state = { accepted: 0, completed: 0 };
      const sink: LogSink = Object.assign(
        new Writable({
          write: (chunk: Buffer, _encoding, callback) => {
            state.accepted += chunk.length;
            if (state.completed === completes) return;
            step(() => {
              state.completed++;
              (sink as { bytesWritten: number }).bytesWritten += chunk.length;
              callback();
            });
          },
        }),
        { bytesWritten: 0 },
      );
      return { sink, state };
    };
    /** 書き込みの待ちとパイプに収まらない量を出し、読まれるまで終わらないコマンド */
    const flood = "head -c 1000000 /dev/zero";

    test("動いている間にログの書き込みが止まったら、ログをあきらめて出力を読み続ける", async () => {
      const go = path.join(dir, "go");
      const { issues, onLogIssue } = collect(go);
      const { sink, state } = stallingLog(0);
      const seen: unknown[] = [];
      // あきらめなければ、head が書き込みで待ったまま時間切れになる。知らせがプロセスの動いている間に届かなくても同じ
      const res = await runProcess(
        sh(`${flood}; ${waitFor(go)}; printf '\n{"type":"late"}\n'; exit 3`),
        opts({ logStallMs: 200, onLogIssue, openLog: () => sink, onEvent: (e) => seen.push(e) }),
      );
      expect(res).toMatchObject({ exitCode: 3, timedOut: false });
      expect(seen).toEqual([{ type: "late" }]);
      expect(res.events).toEqual(seen);
      expect(res.tail.endsWith('\n{"type":"late"}\n')).toBe(true);
      expect(res.logError).toBe("ログの書き込みが 200 ミリ秒のあいだ進みません");
      expect(issues).toEqual([{ state: "incomplete", reason: res.logError }]);
      // 出力は最後まで読めている
      expect(res.outputCut).toBeUndefined();
      // 待っていた出力は手放し、読み直した分も溜めない
      expect(sink.destroyed).toBe(true);
      expect(state.accepted).toBeLessThan(500_000);
    });

    test("読むのを止めるほどの出力がなくても、書き込みが止まったことを動いている間に知らせる", async () => {
      const go = path.join(dir, "go");
      const { issues, onLogIssue } = collect(go);
      const res = await runProcess(
        sh(`echo out; ${waitFor(go)}; echo late`),
        opts({ logStallMs: 200, onLogIssue, openLog: () => stallingLog(0).sink }),
      );
      expect(res).toMatchObject({ exitCode: 0, timedOut: false, tail: "out\nlate\n" });
      expect(issues).toEqual([
        { state: "incomplete", reason: "ログの書き込みが 200 ミリ秒のあいだ進みません" },
      ]);
    });

    test("遅くても進んでいる間はログをあきらめず、止まってからあきらめる", async () => {
      // 1 回の書き込みに、あきらめるまでの時間の半分をかける。5 回分の合計は、あきらめるまでの時間より長い
      const { sink, state } = stallingLog(5, (done) => setTimeout(done, 200));
      let completedAtIssue = -1;
      const res = await runProcess(
        sh(flood),
        opts({
          logStallMs: 400,
          openLog: () => sink,
          onLogIssue: () => {
            completedAtIssue = state.completed;
          },
        }),
      );
      expect(completedAtIssue).toBe(5);
      expect(res).toMatchObject({ exitCode: 0, timedOut: false });
      expect(res.logError).toMatch(/400 ミリ秒/);
    });

    test("イベントループが止まっていた間に終わった書き込みは、進んだものとして数える", async () => {
      // 書き込みを別のスレッドで終わらせ、その知らせが届く前に、あきらめるまでの時間より長くイベントループを止める
      const { sink, state } = stallingLog(1, (done) => {
        setImmediate(() => {
          stat(dir, done);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
        });
      });
      let completedAtIssue = -1;
      const res = await runProcess(
        sh(flood),
        opts({
          logStallMs: 300,
          openLog: () => sink,
          onLogIssue: () => {
            completedAtIssue = state.completed;
          },
        }),
      );
      expect(completedAtIssue).toBe(1);
      expect(res).toMatchObject({ exitCode: 0, timedOut: false });
    });

    test("appendLog は、書き込みが進まなければ待つのをやめて理由を返す", async () => {
      const stuck = Object.assign(new Writable({ write: () => {} }), { bytesWritten: 0 });
      const reason = await Promise.race([
        appendLog(path.join(dir, "out.log"), "理由\n", () => stuck, 50),
        new Promise((r) => setTimeout(r, 1000, "返らない")),
      ]);
      expect(reason).toMatch(/50 ミリ秒のあいだ進みません/);
      expect(stuck.destroyed).toBe(true);
    });

    test("ログを開けず、そのことも記録できないときも、プロセスを止める", async () => {
      const res = await runProcess(
        sh("sleep 30; echo late"),
        opts({
          logFile: path.join(dir, "no-such-dir", "out.log"),
          onLogIssue: () => {
            throw new Error("記録できません");
          },
        }),
      );
      expect(res.signal).toBe("SIGTERM");
      expect(res.durationMs).toBeLessThan(5000);
      expect(res).toMatchObject({
        logError: expect.stringMatching(/ENOENT/),
        logRecordError: "記録できません",
      });
    });

    test("知らせを記録できていれば logRecordError は付かない", async () => {
      const res = await runProcess(
        sh("echo out"),
        opts({ openLog: faultyLog({ writeAfter: 0 }), onLogIssue: () => {} }),
      );
      expect(res.logError).toMatch(/ENOSPC/);
      expect(res.logRecordError).toBeUndefined();
    });
  });

  test("killAllProcesses で実行中のプロセスグループをすぐに止める", async () => {
    const pidFile = path.join(dir, "child.pid");
    const pending = runProcess(sh(`trap '' TERM; sleep 30 & echo $! > ${pidFile}; wait`), opts());
    for (let i = 0; i < 50 && !(await readFile(pidFile, "utf8").catch(() => "")); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const pid = Number(await readFile(pidFile, "utf8"));
    killAllProcesses();
    const res = await pending;
    expect(res.signal).toBe("SIGKILL");
    await new Promise((r) => setTimeout(r, 100));
    expect(isAlive(pid)).toBe(false);
  });

  test("コマンドが見つからないときは spawnError を返す", async () => {
    const res = await runProcess({ command: "kantoku-no-such-command", args: [], shell: false }, opts());
    expect(res.spawnError).toMatch(/ENOENT/);
    expect(res.exitCode).toBeNull();
  });

  test("ファイル記述子が足りずに起動できなくても落ちずに spawnError を返し、タイマーと一覧を片付ける", async () => {
    // このテストのプロセスの記述子は使い切らず、上限を低くした子の中で起こす
    const script = path.join(dir, "emfile.ts");
    writeFileSync(
      script,
      `import { closeSync, openSync } from "node:fs";
import { killAllProcesses, runProcess } from ${JSON.stringify(path.resolve(import.meta.dirname, "../src/process.ts"))};
const opts = { cwd: ${JSON.stringify(dir)}, logFile: ${JSON.stringify(path.join(dir, "emfile.log"))}, timeoutMs: 600_000 };
const spec = { command: "echo ok", args: [], shell: true };
const fds: number[] = [];
let full = "";
try {
  for (;;) fds.push(openSync("/dev/null", "r"));
} catch (e) {
  full = (e as NodeJS.ErrnoException).code ?? "";
}
let spawned = false;
const failed = await runProcess(spec, { ...opts, signal: new AbortController().signal, onSpawn: () => { spawned = true; } });
for (const fd of fds) closeSync(fd);
killAllProcesses();
const next = await runProcess(spec, opts);
const timers = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
console.log(JSON.stringify({ full, spawned, failed, next, timers }));
`,
    );
    const child = spawnSync("sh", ["-c", 'ulimit -n 128 && exec "$0" "$1"', process.execPath, script], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(child.stderr).not.toMatch(/Unhandled|TypeError/);
    expect(child.status).toBe(0);
    const out = JSON.parse(child.stdout);
    expect(out.full).toBe("EMFILE");
    expect(out.spawned).toBe(false);
    expect(out.failed).toMatchObject({ exitCode: null, timedOut: false, aborted: false });
    expect(out.failed.spawnError).toMatch(/EMFILE/);
    // 記述子が空けば、同じプロセスで続けて起動できる
    expect(out.next).toMatchObject({ exitCode: 0, tail: "ok\n" });
    expect(out.timers).toBe(0);
  });
});

describe("標準入力", () => {
  /** パイプに溜められる量より大きい入力 */
  const BIG = "x".repeat(5_000_000);

  test("入力を書いて閉じる。先に大きな出力を書くプロセスとも、互いに待ち続けない", async () => {
    const script = `const fs = require("node:fs");
for (let left = 3_000_000; left > 0; left -= 1000) fs.writeSync(1, "o".repeat(999) + "\\n");
let got = "";
process.stdin.on("data", (d) => { got += d; }).on("end", () => console.log("受け取った量", got.length));`;
    const res = await runProcess(
      { command: process.execPath, args: ["-e", script], shell: false, input: BIG },
      opts(),
    );
    expect(res).toMatchObject({ exitCode: 0, timedOut: false });
    expect(res.tail).toContain(`受け取った量 ${BIG.length}`);
  });

  test("入力がなければ、標準入力は空のまま", async () => {
    expect((await runProcess(sh("cat; echo end"), opts())).tail).toBe("end\n");
  });

  test.each([
    ["読まずに終わっても", "echo done; exit 3", 3],
    ["読まずに閉じて動き続けても", "exec <&-; sleep 0.3; echo done", 0],
    ["途中まで読んで終わっても", "head -c 100000 >/dev/null; echo done", 0],
  ])("%s、結果は終わり方と出力だけで決まる", async (_name, script, exitCode) => {
    const res = await runProcess({ ...sh(script), input: BIG }, opts());
    expect(res).toMatchObject({ exitCode, tail: "done\n", timedOut: false, aborted: false });
    expect(res).not.toHaveProperty("spawnError");
    expect(res).not.toHaveProperty("outputCut");
  });

  test.each(["時間切れ", "中断"])("書き終える前でも、%sで止める", async (how) => {
    const res = await runProcess(
      { ...sh("exec sleep 30"), input: BIG },
      opts(how === "時間切れ" ? { timeoutMs: 300 } : { signal: AbortSignal.timeout(300) }),
    );
    expect(res).toMatchObject({ signal: "SIGTERM", timedOut: how === "時間切れ", aborted: how === "中断" });
  });

  test("起動できなければ、入力があっても、起動の失敗だけを返す", async () => {
    const res = await runProcess(
      { command: path.join(dir, "missing"), args: [], shell: false, input: BIG },
      opts(),
    );
    expect(res.spawnError).toContain("ENOENT");
  });

  test("起動の記録が長くかかっても、入力は先に届いている", async () => {
    const got = path.join(dir, "got");
    let arrived = false;
    const res = await runProcess(
      { ...sh(`head -c 5 > '${got}.tmp' && mv '${got}.tmp' '${got}'`), input: "hello" },
      opts({
        onSpawn: () => {
          const wait = new Int32Array(new SharedArrayBuffer(4));
          const end = Date.now() + 8_000;
          while (!arrived && Date.now() < end) {
            Atomics.wait(wait, 0, 0, 10);
            arrived = existsSync(got);
          }
        },
      }),
    );
    expect(arrived).toBe(true);
    expect(readFileSync(got, "utf8")).toBe("hello");
    expect(res.exitCode).toBe(0);
  });
});

describe("シグナルを送れないプロセス", () => {
  /** denied が true を返す相手へのシグナルを、権限のないとき (EPERM) と同じように失敗させる */
  const denyKill = (denied: (pid: number, signal: string | number | undefined) => boolean) => {
    const real = process.kill.bind(process);
    const eperm = () => Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" });
    const group = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (denied(pid, signal)) throw eperm();
      return real(pid, signal);
    });
    const realChildKill = ChildProcess.prototype.kill;
    const child = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (
      this: ChildProcess,
      signal,
    ) {
      if (this.pid === undefined || !denied(this.pid, signal)) return realChildKill.call(this, signal);
      // Node の ChildProcess.kill は、送る権限がないと例外を投げずに error を出して false を返す
      this.emit("error", eperm());
      return false;
    });
    return {
      real,
      restore: () => {
        group.mockRestore();
        child.mockRestore();
      },
    };
  };
  /** テストで起動したプロセスグループを片付ける */
  const cleanUp = (real: typeof process.kill, pgid: number) => {
    if (pgid <= 1) return;
    try {
      real(-pgid, "SIGKILL");
    } catch {
      // すでに終わっている
    }
  };

  test.each(["時間切れ", "中断"])(
    "%sで止められなければ、起動の失敗にも完了にもせず、止められなかったことを返す",
    async (how) => {
      let pid = 0;
      const issues: LogIssue[] = [];
      const deny = denyKill((target) => Math.abs(target) === pid);
      try {
        const res = await runProcess(
          sh("echo one; sleep 30; echo two"),
          opts({
            killGraceMs: 100,
            closeGraceMs: 200,
            ...(how === "時間切れ" ? { timeoutMs: 500 } : { signal: AbortSignal.timeout(500) }),
            onSpawn: (p) => {
              pid = p;
            },
            onLogIssue: (issue) => issues.push(issue),
          }),
        );
        expect(isAlive(pid)).toBe(true);
        expect(res.spawnError).toBeUndefined();
        expect(res.timedOut).toBe(how === "時間切れ");
        expect(res.aborted).toBe(how === "中断");
        expect(res.unstopped).toBe(
          `プロセス (pid ${pid}) に SIGKILL を送れず (EPERM)、終わったことを確かめられません`,
        );
        expect(res).toMatchObject({ exitCode: null, signal: null, tail: "one\n" });
        expect(res).toMatchObject({ outputCut: true, outputCutReason: UNSTOPPED_CUT_REASON });
        expect(issues).toEqual([{ state: "cut", reason: UNSTOPPED_CUT_REASON }]);
      } finally {
        deny.restore();
        cleanUp(deny.real, pid);
      }
      // 結果を返したあとで終わっても、知らせは増えない
      await new Promise((r) => setTimeout(r, 400));
      expect(issues).toHaveLength(1);
    },
  );

  test("止められずに結果を返すときは、書き残した入力も手放す", async () => {
    let pid = 0;
    const deny = denyKill((target) => Math.abs(target) === pid);
    const input = "x".repeat(5_000_000);
    const [go, got] = [path.join(dir, "go"), path.join(dir, "got")];
    try {
      const res = await runProcess(
        {
          ...sh(
            `while [ ! -e '${go}' ]; do sleep 0.05; done; wc -c > '${got}.tmp'; mv '${got}.tmp' '${got}'; sleep 30`,
          ),
          input,
        },
        opts({
          timeoutMs: 300,
          killGraceMs: 100,
          closeGraceMs: 200,
          onSpawn: (p) => {
            pid = p;
          },
        }),
      );
      expect(res.unstopped).toContain("SIGKILL を送れず");
      // 残ったプロセスがあとから読んでも、続きは届かずに終わる
      writeFileSync(go, "");
      await vi.waitFor(() => expect(existsSync(got)).toBe(true), { timeout: 8_000 });
      expect(Number(readFileSync(got, "utf8"))).toBeLessThan(input.length);
    } finally {
      deny.restore();
      cleanUp(deny.real, pid);
    }
  });

  test("止められなくても、待っている間に自分で終われば、その結果を返す", async () => {
    let pid = 0;
    const deny = denyKill((target, signal) => signal !== 0 && Math.abs(target) === pid);
    try {
      const res = await runProcess(
        sh("echo one; sleep 1.5; echo two; exit 3"),
        opts({
          timeoutMs: 500,
          killGraceMs: 100,
          closeGraceMs: 9_000,
          onSpawn: (p) => {
            pid = p;
          },
        }),
      );
      expect(res).toMatchObject({ exitCode: 3, timedOut: true, tail: "one\ntwo\n" });
      expect(res.spawnError).toBeUndefined();
      expect(res.unstopped).toBeUndefined();
      expect(res.outputCut).toBeUndefined();
    } finally {
      deny.restore();
      cleanUp(deny.real, pid);
    }
  });

  test.skipIf(process.platform !== "linux")(
    "イベントループが止まっている間に自分で終わったプロセスは、待つ期限を過ぎていても、その結果を返す",
    async () => {
      let pid = 0;
      let blocked = false;
      const go = path.join(dir, "go");
      const closeGraceMs = 300;
      /** 期限を過ぎ、プロセスも終わるまで、イベントループを止める */
      const block = () => {
        const started = Date.now();
        writeFileSync(go, "");
        const cell = new Int32Array(new SharedArrayBuffer(4));
        while (Date.now() - started < closeGraceMs + 100 || (isAlive(pid) && Date.now() - started < 8_000)) {
          Atomics.wait(cell, 0, 0, 10);
        }
        blocked = !isAlive(pid);
      };
      const deny = denyKill((target, signal) => {
        if (signal === 0 || Math.abs(target) !== pid) return false;
        // SIGKILL を送れなかった直後 (打ち切るまで待ち始めたとき) に止める
        if (signal === "SIGKILL" && target < 0) setImmediate(block);
        return true;
      });
      try {
        const res = await runProcess(
          sh(`echo one; while [ ! -e '${go}' ]; do sleep 0.05; done; echo two; exit 3`),
          opts({
            timeoutMs: 300,
            killGraceMs: 100,
            closeGraceMs,
            onSpawn: (p) => {
              pid = p;
            },
          }),
        );
        expect(blocked).toBe(true);
        expect(res.unstopped).toBeUndefined();
        expect(res.outputCut).toBeUndefined();
        expect(res).toMatchObject({ exitCode: 3, timedOut: true, tail: "one\ntwo\n" });
      } finally {
        deny.restore();
        cleanUp(deny.real, pid);
      }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "先頭が止まっても、グループにシグナルを送れない子が残っていれば、止めたことにしない",
    async () => {
      let pid = 0;
      const deny = denyKill((target) => Math.abs(target) === pid);
      try {
        const res = await runProcess(
          sh("sleep 30 > /dev/null 2>&1 & echo done"),
          opts({
            onSpawn: (p) => {
              pid = p;
            },
          }),
        );
        expect(res).toMatchObject({ exitCode: 0, tail: "done\n" });
        expect(res.unstopped).toMatch(
          new RegExp(`同じプロセスグループ \\(${pid}\\) に SIGKILL を送れない \\(EPERM\\)`),
        );
        expect(res.strayKilled).toBeUndefined();
        // 出力はすべて読めている
        expect(res.outputCut).toBeUndefined();
      } finally {
        deny.restore();
        cleanUp(deny.real, pid);
      }
    },
  );

  describe.skipIf(process.platform !== "linux")(
    "/proc がほかの利用者のプロセスを隠す設定 (hidepid) のとき",
    () => {
      /** probe は、SIGKILL のあとの kill(-pgid, 0) の n 回目に返すエラー。undefined なら成功 (まだ誰かいる) */
      const run = async (
        closeGraceMs: number,
        probe: (n: number) => string | undefined,
        script = "sleep 30 > /dev/null 2>&1 & echo done",
        mountinfo = (): string => "2 1 0:5 / /proc rw - proc proc rw,hidepid=2\n",
        stat?: () => never,
        openLog?: OpenLog,
      ) => {
        let pgid = 0;
        let count = 0;
        let killed = false;
        const kill = process.kill.bind(process);
        const stub = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
          if (target !== -pgid || signal !== 0 || !killed) {
            killed ||= target === -pgid && signal === "SIGKILL";
            return kill(target, signal);
          }
          const code = probe(++count);
          if (code) throw Object.assign(new Error(code), { code });
          return true;
        });
        const real = fs.readFileSync;
        const read = vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof real>) => {
          if (args[0] === "/proc/self/mountinfo") return mountinfo();
          if (stat && /^\/proc\/\d+\/stat$/.test(String(args[0]))) stat();
          return real(...args);
        }) as typeof real);
        syncBuiltinESMExports();
        try {
          return await runProcess(
            sh(script),
            opts({
              closeGraceMs,
              ...(openLog ? { openLog } : {}),
              onSpawn: (p) => {
                pgid = p;
              },
            }),
          );
        } finally {
          read.mockRestore();
          syncBuiltinESMExports();
          stub.mockRestore();
          cleanUp(kill, pgid);
        }
      };

      test("見えるものを止められても、グループにシグナルを送れないものが残っていれば、止めたことにしない", async () => {
        // 止めた子が回収されると、残るのは送れないものだけになり、確認は EPERM になる
        const res = await run(300, (n) => (n > 3 ? "EPERM" : undefined));
        expect(res).toMatchObject({ exitCode: 0, tail: "done\n", strayKilled: true });
        expect(res.unstopped).toContain("SIGKILL を送れない (EPERM) プロセスが残っていました");
        // 確かめている間に、書き終えたログを、進まないものとして失敗にしない
        expect(res.logError).toBeUndefined();
      });

      test("設定を読めないとき (記述子の不足など) も、隠れて残ったものがいるかもしれないとする", async () => {
        const res = await run(
          300,
          () => "EPERM",
          undefined,
          () => {
            throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
          },
        );
        expect(res.unstopped).toContain("SIGKILL を送れない (EPERM) プロセスが残っていました");
      });

      test("隠さない設定でも、メンバーを読めなければ、残ったものがいないかを確かめる", async () => {
        const res = await run(
          300,
          () => "EPERM",
          undefined,
          () => "2 1 0:5 / /proc rw - proc proc rw\n",
          () => {
            throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
          },
        );
        expect(res.unstopped).toContain("SIGKILL を送れない (EPERM) プロセスが残っていました");
      });

      test.skipIf(!hasSetsid)(
        "残ったものが出力を開いたままなら、確かめ終わってから、止められなかったことを理由にする",
        async () => {
          const pidFile = path.join(dir, "holder.pid");
          try {
            // 出力を持つのは別のセッションの子で代える。グループに残ったものは、kill の答えで代える
            const res = await run(
              300,
              () => "EPERM",
              `${escapedChild(pidFile)}; sleep 30 > /dev/null 2>&1 & while [ ! -s ${pidFile} ]; do sleep 0.02; done`,
            );
            expect(res.unstopped).toContain("プロセスが残っていました");
            expect(res.outputCutReason).toBe(UNSTOPPED_CUT_REASON);
          } finally {
            // 空のファイルを pid 0 (自分のグループ) と読まない
            const holder = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
            if (holder > 1) process.kill(holder, "SIGKILL");
          }
        },
      );

      test("確かめ終わっても、ログの結果が出るまで待つ", async () => {
        let fail = () => {};
        const log = Object.assign(
          new Writable({
            write(_chunk, _encoding, callback) {
              fail = () => callback(new Error("ENOSPC"));
            },
          }),
          { bytesWritten: 0 },
        );
        // 出力が閉じ、ログを書き終えるのを待ち始めてから、誰もいないと答え、そのあとで書き込みを失敗させる
        const probe = () => {
          if (!log.writableEnded) return undefined;
          setTimeout(() => fail(), 50);
          return "ESRCH";
        };
        const res = await run(60_000, probe, undefined, undefined, undefined, () => log);
        expect(res.logError).toContain("ENOSPC");
      });

      test("回収されないままなら、隠れて残ったものがいるかもしれないので、止めたことにしない", async () => {
        const res = await run(300, () => undefined);
        expect(res.unstopped).toContain("すべて止まったかを確かめられません");
        expect(res.logError).toBeUndefined();
      });

      test("グループに誰もいなくなったと分かれば、止められたものとして返す", async () => {
        const res = await run(60_000, (n) => (n > 3 ? "ESRCH" : undefined));
        expect(res).toMatchObject({ exitCode: 0, tail: "done\n", strayKilled: true });
        expect(res.unstopped).toBeUndefined();
      });
    },
  );

  describe.skipIf(process.platform !== "linux")("イベントループが止まっていて期限を過ぎたとき", () => {
    /** 止めている間に終わるはずのもの (pid) が終わり、ms も過ぎるまで、イベントループを止める */
    const block = (pid: number, ms: number) => {
      const started = Date.now();
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (Date.now() - started < ms || (isAlive(pid) && Date.now() - started < 20_000)) {
        Atomics.wait(cell, 0, 0, 10);
      }
      expect(isAlive(pid)).toBe(false);
    };

    test("もう終わっていたプロセスを、時間切れにしない", async () => {
      let pid = 0;
      const res = await runProcess(
        sh(`echo '{}'; exit 3`),
        opts({
          timeoutMs: 3_000,
          onSpawn: (p) => {
            pid = p;
          },
          onEvent: () => block(pid, 3_100),
        }),
      );
      expect(res).toMatchObject({ exitCode: 3, timedOut: false });
    });

    test.skipIf(!hasSetsid)("もう閉じていた出力を、読むのをやめたことにしない", async () => {
      // 先頭が終わったあと、別のセッションに移った子が 2 行を、別々に読まれるよう間をあけて書いて終わる
      const child = `while kill -0 "$1" 2> /dev/null; do sleep 0.02; done; echo "{\\"pid\\":$$}"; sleep 0.1; echo last`;
      const pidFile = path.join(dir, "moved");
      const res = await runProcess(
        sh(
          `setsid sh -c 'echo > ${pidFile}; ${child}' sh $$ & while [ ! -e ${pidFile} ]; do sleep 0.02; done`,
        ),
        opts({ closeGraceMs: 3_000, onEvent: (e) => block((e as { pid: number }).pid, 3_100) }),
      );
      expect(res.outputCut).toBeUndefined();
      expect(res.tail).toContain("last");
    });
  });

  describe.skipIf(process.platform !== "linux" || !hasSetsid)(
    "先頭が終わったあとも、残った子が出力を書くとき",
    () => {
      /** 1 回の書き込みに 10 ミリ秒かかるログ。bytesWritten は、大きな書き込みが終わったときだけ進む */
      const slowLog = (firstWriteMs = 10) => {
        let ms = firstWriteMs;
        const log = Object.assign(
          new Writable({
            write(chunk: Buffer, _encoding, callback) {
              if (chunk.length < 1_000) return callback();
              setTimeout(() => {
                log.bytesWritten += chunk.length;
                callback();
              }, ms);
              ms = 10;
            },
          }),
          { bytesWritten: 0 },
        );
        return log;
      };

      test("書き続けて終わらなくても、期限の何回分かで、読むのをやめて返す", async () => {
        const pidFile = path.join(dir, "endless.pid");
        const log = slowLog();
        // 書き込みを待つ間に、メモリーに溜めた量の最大
        let most = 0;
        const write = log.write.bind(log) as (chunk: Buffer) => boolean;
        log.write = ((chunk: Buffer) => {
          const ok = write(chunk);
          most = Math.max(most, log.writableLength);
          return ok;
        }) as typeof log.write;
        try {
          const res = await runProcess(
            sh(
              `setsid timeout 25 sh -c 'echo $$ > ${pidFile}; exec yes' & while [ ! -s ${pidFile} ]; do sleep 0.02; done`,
            ),
            opts({ closeGraceMs: 300, openLog: () => log }),
          );
          expect(res).toMatchObject({ exitCode: 0, outputCut: true, outputCutReason: OUTPUT_CUT_REASON });
          // ログは進んでいるので、止まったことにはしない
          expect(res.logError).toBeUndefined();
          expect(most).toBeLessThan(2 * 1024 * 1024);
        } finally {
          // 空のファイルを pid 0 (自分のグループ) と読まない
          const writer = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
          if (writer > 1 && isAlive(writer)) process.kill(writer, "SIGKILL");
        }
      }, 30_000);

      test("ログの書き込みが遅いだけなら、残った出力を最後まで読む", async () => {
        // 600 KB を書くのに 4 秒ほどかかるログ。どの 1 秒の間にも、書き込みは進む
        const log = Object.assign(
          new Writable({
            write(chunk: Buffer, _encoding, callback) {
              setTimeout(() => {
                log.bytesWritten += chunk.length;
                callback();
              }, chunk.length / 150);
            },
          }),
          { bytesWritten: 0 },
        );
        const ready = path.join(dir, "ready");
        const res = await runProcess(
          sh(
            `setsid sh -c 'echo > ${ready}; while kill -0 "$1" 2> /dev/null; do sleep 0.02; done; head -c 600000 /dev/zero; echo last' sh $$ & while [ ! -e ${ready} ]; do sleep 0.02; done`,
          ),
          opts({ closeGraceMs: 1_000, openLog: () => log }),
        );
        expect(res.outputCut).toBeUndefined();
        expect(res.logError).toBeUndefined();
        expect(res.tail).toContain("last");
      }, 30_000);

      test.each([
        { name: "出力が多い", head: "", pause: "", firstWriteMs: 10 },
        // 先頭が終わる前に始まった書き込みが、期限が来てもまだ戻らない
        {
          name: "ログの最初の書き込みがまだ戻らない",
          head: "head -c 100000 /dev/zero; echo; sleep 0.3; ",
          pause: "sleep 0.5; ",
          firstWriteMs: 3_500,
        },
      ])(
        "イベントループが止まっている間に届いた出力を、最後まで読む ($name)",
        async ({ head, pause, firstWriteMs }) => {
          const flag = path.join(dir, "arrived");
          const ready = path.join(dir, "ready");
          const child = `while kill -0 "$1" 2> /dev/null; do sleep 0.02; done; echo "{}"; sleep 0.1; head -c 60000 /dev/zero; echo > ${flag}; head -c 90000 /dev/zero; ${pause}echo last`;
          const res = await runProcess(
            sh(
              `setsid sh -c 'echo > ${ready}; ${child}' sh $$ & while [ ! -e ${ready} ]; do sleep 0.02; done; ${head}`,
            ),
            opts({
              closeGraceMs: 2_000,
              openLog: () => slowLog(firstWriteMs),
              // 期限を過ぎ、出力がもう届いているところまで、イベントループを止める
              onEvent: () => {
                const started = Date.now();
                const cell = new Int32Array(new SharedArrayBuffer(4));
                while (Date.now() - started < 2_100 || (!existsSync(flag) && Date.now() - started < 20_000)) {
                  Atomics.wait(cell, 0, 0, 10);
                }
              },
            }),
          );
          expect(res.outputCut).toBeUndefined();
          expect(res.logError).toBeUndefined();
          expect(res.tail).toContain("last");
        },
        30_000,
      );
    },
  );

  // 本物の EPERM。CAP_KILL を外した root から、別のユーザーのプロセスを起動する (root でないと用意できない)
  const canDropKill =
    process.platform === "linux" &&
    process.getuid?.() === 0 &&
    spawnSync("setpriv", [
      "--bounding-set=-kill",
      "--inh-caps=-kill",
      "setpriv",
      "--reuid=65534",
      "--clear-groups",
      "true",
    ]).status === 0;
  test.skipIf(!canDropKill).each([
    // 先頭が別のユーザー。グループの全員に送れない
    { name: "先頭", script: "exec setpriv --reuid=65534 --clear-groups sleep 30", stray: false },
    // 先頭のシェルは止められるが、別のユーザーの子は残る。kill(-pgid) は成功する
    { name: "子", script: "setpriv --reuid=65534 --clear-groups sleep 30; echo end", stray: true },
  ])(
    "本当に別のユーザーで動く $name を止められないときも、残ったことを返して自分は終われる",
    ({ script, stray }) => {
      const file = path.join(dir, "real-eperm.ts");
      const pidFile = path.join(dir, "real-eperm.pid");
      writeFileSync(
        file,
        `import { writeFileSync } from "node:fs";
import { runProcess } from ${JSON.stringify(path.resolve(import.meta.dirname, "../src/process.ts"))};
const res = await runProcess({ command: process.argv[2]!, args: [], shell: true }, {
  cwd: "/", logFile: ${JSON.stringify(path.join(dir, "real.log"))}, timeoutMs: 1500, killGraceMs: 200, closeGraceMs: 300,
  onSpawn: (pid) => writeFileSync(${JSON.stringify(pidFile)}, String(pid)),
});
console.log(JSON.stringify(res));
`,
      );
      try {
        const runner = spawnSync(
          "setpriv",
          ["--bounding-set=-kill", "--inh-caps=-kill", process.execPath, file, script],
          { encoding: "utf8", timeout: 20_000 },
        );
        expect(runner.stderr).toBe("");
        expect(runner.status).toBe(0);
        const res = JSON.parse(runner.stdout);
        const pgid = Number(readFileSync(pidFile, "utf8"));
        expect(groupState(pgid)).toBe("live");
        expect(res).toMatchObject({ timedOut: true, outputCut: true, outputCutReason: UNSTOPPED_CUT_REASON });
        expect(res.spawnError).toBeUndefined();
        expect(res.unstopped).toMatch(
          stray ? /同じプロセスグループ .*EPERM/ : /終わったことを確かめられません/,
        );
      } finally {
        if (existsSync(pidFile)) cleanUp(process.kill.bind(process), Number(readFileSync(pidFile, "utf8")));
      }
    },
  );
});

test("descriptorUse は、開いている記述子の数と上限を返す", () => {
  const root = path.join(dir, "proc");
  const limits = (soft: string) => {
    mkdirSync(path.join(root, "10", "fd"), { recursive: true });
    for (const fd of ["0", "1", "2"]) writeFileSync(path.join(root, "10", "fd", fd), "");
    writeFileSync(
      path.join(root, "10", "limits"),
      `Limit                     Soft Limit           Hard Limit           Units     \nMax open files            ${soft.padEnd(20)} 4096                 files     \n`,
    );
    return descriptorUse(10, root);
  };
  expect(limits("64")).toEqual({ open: 3, limit: 64 });
  expect(limits("unlimited")).toBeUndefined();
  expect(descriptorUse(11, root)).toBeUndefined();
});

describe("processesUsingDir", () => {
  /** 偽の /proc を作る。cwd と開いているファイルは、本物と同じくシンボリックリンクで表す */
  function fakeProc(procs: Record<number, { cwd?: string; fds?: string[] }>): string {
    const root = path.join(dir, "proc");
    for (const [pid, p] of Object.entries(procs)) {
      mkdirSync(path.join(root, pid, "fd"), { recursive: true });
      if (p.cwd !== undefined) symlinkSync(p.cwd, path.join(root, pid, "cwd"));
      (p.fds ?? []).forEach((target, i) => {
        symlinkSync(target, path.join(root, pid, "fd", String(i)));
      });
    }
    // プロセスでない項目は読み飛ばす
    mkdirSync(path.join(root, "self"), { recursive: true });
    writeFileSync(path.join(root, "uptime"), "1.00 1.00\n");
    return root;
  }

  test("cwd がその中にあるプロセスと、その中のファイルを開いているプロセスを返す", () => {
    const wt = path.join(dir, "wt");
    mkdirSync(path.join(wt, "sub"), { recursive: true });
    const root = fakeProc({
      [process.pid]: { cwd: wt },
      10: { cwd: wt },
      11: { cwd: path.join(wt, "sub") },
      12: { cwd: "/", fds: ["/dev/null", "pipe:[123]", path.join(wt, "out.log")] },
      // 名前が同じ文字で始まるだけの隣のディレクトリ、親のディレクトリ、消えた cwd は数えない
      13: { cwd: `${wt}-other`, fds: [`${wt}.lock`] },
      14: { cwd: dir },
      15: { cwd: "/gone (deleted)" },
      // cwd を読めないプロセス (読む間に終わった、権限がない)
      16: {},
    });
    // 自分自身は数えない
    expect(processesUsingDir(wt, root)).toEqual([10, 11, 12]);
    expect(processesUsingDir(path.join(wt, "sub"), root)).toEqual([11]);
    expect(processesUsingDir(path.join(dir, "empty"), root)).toEqual([]);
  });

  test("先頭のスレッドだけが終わったプロセスや、スレッドごとの cwd と開いているファイルも見つける", () => {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    const root = fakeProc({ [process.pid]: { cwd: "/" } });
    const thread = (pid: number, tid: number, t: { cwd?: string; fds?: string[] }) => {
      const base = path.join(root, String(pid), "task", String(tid));
      mkdirSync(path.join(base, "fd"), { recursive: true });
      // プロセスの項目は先頭のスレッドと同じ内容になる
      if (pid === tid) mkdirSync(path.join(root, String(pid), "fd"), { recursive: true });
      for (const b of pid === tid ? [base, path.join(root, String(pid))] : [base]) {
        if (t.cwd !== undefined) symlinkSync(t.cwd, path.join(b, "cwd"));
        (t.fds ?? []).forEach((target, i) => {
          symlinkSync(target, path.join(b, "fd", String(i)));
        });
      }
    };
    // 先頭のスレッドが終わったプロセス。プロセスの項目では cwd を読めず、開いているファイルも空に見える
    thread(20, 20, {});
    thread(20, 21, { cwd: wt });
    // 先頭とは別の表でファイルを開いているスレッド
    thread(22, 22, { cwd: "/" });
    thread(22, 23, { cwd: "/", fds: ["/dev/null", path.join(wt, "out.log")] });
    // 使っているスレッドがいくつあっても、pid は 1 度だけ返す
    thread(24, 24, { cwd: wt });
    thread(24, 25, { cwd: wt });
    // 番号の並びが同じ表は 1 度しか読まないが、並びが違う表は読む (先頭と同じ並びのスレッドを挟んでも)
    thread(28, 28, { cwd: "/", fds: ["/dev/null"] });
    thread(28, 29, { cwd: "/", fds: ["/dev/null"] });
    thread(28, 30, { cwd: "/", fds: ["/dev/null", path.join(wt, "b.log")] });
    // どのスレッドも使っていない
    thread(26, 26, { cwd: "/" });
    thread(26, 27, { cwd: dir, fds: ["/dev/null"] });
    expect(processesUsingDir(wt, root)).toEqual([20, 22, 24, 28]);
  });

  test("ルートを渡しても、その中を使うプロセスを見つける", () => {
    const root = fakeProc({ [process.pid]: { cwd: "/" }, 10: { cwd: "/usr" }, 11: {} });
    expect(processesUsingDir("/", root)).toContain(10);
    expect(processesUsingDir("/", root)).not.toContain(11);
  });

  test("processesUsingDirs は、いくつものディレクトリを 1 度の読み取りで調べる", () => {
    const a = path.join(dir, "a");
    const b = path.join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    const root = fakeProc({
      [process.pid]: { cwd: "/" },
      10: { cwd: a },
      11: { cwd: b },
      // 1 つのプロセスが両方を使っている
      12: { cwd: a, fds: [path.join(b, "out.log")] },
      13: { cwd: "/" },
    });
    const empty = path.join(dir, "empty");
    expect(processesUsingDirs([a, b, empty], root)).toEqual(
      new Map([
        [a, [10, 12]],
        [b, [11, 12]],
        [empty, []],
      ]),
    );
    // 同じディレクトリを 2 度渡しても、pid は 1 度だけ返す
    expect(processesUsingDirs([a, a], root)).toEqual(new Map([[a, [10, 12]]]));
    expect(processesUsingDirs([], root)).toEqual(new Map());
    expect(processesUsingDirs([a], path.join(dir, "no-proc"))).toBeUndefined();
  });

  test("シンボリックリンク越しに指定しても、解決したパスで比べる", () => {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    symlinkSync(wt, path.join(dir, "link"));
    const root = fakeProc({ [process.pid]: { cwd: "/" }, 10: { cwd: wt } });
    expect(processesUsingDir(path.join(dir, "link"), root)).toEqual([10]);
  });

  test("/proc がない、または自分の cwd を読めないときは、確かめられないとして undefined を返す", () => {
    expect(processesUsingDir(dir, path.join(dir, "no-proc"))).toBeUndefined();
    // 自分の項目がない /proc は、Linux のものではないか壊れている。「誰もいない」とは答えない
    const root = fakeProc({ 10: { cwd: "/" } });
    expect(processesUsingDir(dir, root)).toBeUndefined();
  });

  test.skipIf(!existsSync("/proc/self/cwd"))(
    "本物の /proc から、別のプロセスグループに移ったプロセスも見つける",
    async () => {
      const wt = path.join(dir, "wt");
      mkdirSync(wt);
      expect(processesUsingDir(wt)).toEqual([]);
      // detached で、自分とは別のプロセスグループ (とセッション) で動かす
      const child = spawn("sleep", ["30"], { cwd: wt, detached: true, stdio: "ignore" });
      try {
        await once(child, "spawn");
        expect(processesUsingDir(wt)).toEqual([child.pid]);
        expect(processesUsingDir(dir)).toEqual([child.pid]);
      } finally {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
      expect(processesUsingDir(wt)).toEqual([]);
    },
  );
});
