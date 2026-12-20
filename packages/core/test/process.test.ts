import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { runProcess, type SpawnSpec } from "../src/process.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "kantoku-proc-"));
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

  test("コマンドが見つからないときは spawnError を返す", async () => {
    const res = await runProcess({ command: "kantoku-no-such-command", args: [], shell: false }, opts());
    expect(res.spawnError).toMatch(/ENOENT/);
    expect(res.exitCode).toBeNull();
  });
});
