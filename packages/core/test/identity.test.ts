import { describe, expect, test } from "vitest";
import {
  type ExecutorMark,
  type ExecutorView,
  ownExecutorMark,
  ownView,
  type ProcessIdentity,
  sightExecutor,
} from "../src/identity.ts";

const self: ProcessIdentity = {
  startTime: "900",
  pidNs: "pid:[1]",
  bootId: "boot-a",
  netNs: "net:[1]",
  timeNs: "time:[1]",
  procTrusted: true,
};
const mark: ExecutorMark = { startTime: "100", pidNs: "pid:[1]", bootId: "boot-a", timeNs: "time:[1]" };
const stat = (pid: number, startTime: string, state = "S") =>
  `${pid} (node) ${state} ${Array(18).fill("0").join(" ")} ${startTime} 0`;

/** procs は pid ごとの /proc/<pid>/stat。signaled に、有無を確かめた (シグナル 0 を送る) pid を残す */
function look(
  run: { pid?: number; executor?: ExecutorMark },
  procs: Record<number, string> = {},
  extra: Partial<ExecutorView> = {},
) {
  const signaled: number[] = [];
  const seen = sightExecutor(run, {
    self,
    procStat: (pid) => procs[pid],
    isAlive: (pid) => {
      signaled.push(pid);
      return pid in procs;
    },
    ...extra,
  });
  return { ...seen, signaled };
}

describe("sightExecutor", () => {
  test("pid と開始時刻が同じなら動いている。終わって回収を待つだけのものは、動いていない", () => {
    expect(look({ pid: 50, executor: mark }, { 50: stat(50, "100") }).state).toBe("alive");
    expect(look({ pid: 50, executor: mark }, { 50: stat(50, "100", "Z") }).state).toBe("dead");
  });

  test("使い回された pid は、開始時刻が違うので、動いていないと分かる", () => {
    expect(look({ pid: 50, executor: mark }, { 50: stat(50, "777") })).toMatchObject({
      state: "dead",
      namespaceGone: false,
    });
  });

  test("同じ名前空間の PID 1 が別のプロセスなら、その名前空間ごと終わっている。シグナルは送らない", () => {
    expect(look({ pid: 1, executor: mark }, { 1: stat(1, "777") })).toEqual({
      state: "dead",
      namespaceGone: true,
      signaled: [],
    });
  });

  test("マシンが再起動していれば、名前空間ごと終わっている", () => {
    expect(look({ pid: 50, executor: { ...mark, bootId: "boot-b" } }, { 50: stat(50, "100") })).toMatchObject(
      {
        state: "dead",
        namespaceGone: true,
      },
    );
  });

  test("別のコンテナのものかもしれなければ、同じ pid が見えなくても、動いていないとはみなさない", () => {
    for (const executor of [
      { ...mark, pidNs: "pid:[2]" },
      { ...mark, pidNs: "pid:[2]", bootId: "boot-b" },
    ]) {
      for (const pid of [1, 50]) {
        expect(look({ pid, executor })).toEqual({
          state: "unsure",
          why: "hidden",
          namespaceGone: false,
          signaled: [],
        });
      }
    }
  });

  describe("daemon.lock による確認", () => {
    const executor = { ...mark, pidNs: "pid:[2]", daemonLock: "8:42" };
    test("PID 1 の daemon が持っていたロックを、いま持っていれば、そのコンテナは終わっている", () => {
      expect(look({ pid: 1, executor }, {}, { heldLock: "8:42" })).toMatchObject({
        state: "dead",
        namespaceGone: true,
      });
    });
    test.each([
      ["ロックを持っていない", { pid: 1, executor }, undefined],
      ["ファイルが違う (作り直されたか、別のファイルシステム)", { pid: 1, executor }, "8:43"],
      ["PID 1 ではない", { pid: 7, executor }, "8:42"],
      ["ロックの記録がない", { pid: 1, executor: { ...mark, pidNs: "pid:[2]" } }, "8:42"],
      ["起動 ID が違う", { pid: 1, executor: { ...executor, bootId: "boot-b" } }, "8:42"],
      ["起動 ID が分からない", { pid: 1, executor: { pidNs: "pid:[2]", daemonLock: "8:42" } }, "8:42"],
    ])("%s なら、分からない", (_, run, heldLock) => {
      expect(look(run, {}, heldLock ? { heldLock } : {})).toMatchObject({ state: "unsure", why: "hidden" });
    });
  });

  test("値の記録がなければ、pid の有無だけで決める。pid 1 以下には、確認のシグナルも送らない", () => {
    expect(look({ pid: 50 })).toMatchObject({ state: "dead", signaled: [50] });
    expect(look({ pid: 50 }, { 50: stat(50, "1") })).toMatchObject({ state: "unsure", why: "unverified" });
    for (const pid of [1, 0, -1, -50]) {
      expect(look({ pid })).toMatchObject({ state: "unsure", why: "unverified", signaled: [] });
    }
    expect(look({})).toMatchObject({ state: "unsure", why: "no-pid", signaled: [] });
  });

  test("/proc に見えないプロセスは、シグナル 0 でもいないと分かったときだけ、いないとみなす", () => {
    // hidepid で隠した /proc では、ほかの利用者のプロセスの stat を読めない
    expect(look({ pid: 50, executor: mark }, {}, { isAlive: () => true })).toMatchObject({
      state: "unsure",
      why: "unverified",
    });
    expect(look({ pid: 50, executor: mark }).state).toBe("dead");
    expect(look({ pid: 1, executor: mark })).toMatchObject({ state: "unsure", signaled: [] });
  });

  test("自分のプロセスは、動いていると分かる", () => {
    const seen = sightExecutor({ pid: process.pid, executor: ownExecutorMark() }, ownView());
    expect(seen.state).toBe(ownExecutorMark().startTime === undefined ? "unsure" : "alive");
  });
});
