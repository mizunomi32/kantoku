import { describe, expect, test } from "vitest";
import {
  type ExecutorMark,
  type ExecutorView,
  ownExecutorMark,
  ownView,
  type ProcessIdentity,
  sight,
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

describe("sight: 起動 ID が違い、/proc にその pid が見えないとき", () => {
  const see = (pid: number, isAlive: () => boolean) =>
    sight({ ...mark, bootId: "boot-b", pid }, self, () => undefined, isAlive).process;
  test("シグナル 0 でもいないと分かったときだけ gone。隠れているだけかもしれなければ hidden", () => {
    expect(see(50, () => false)).toBe("gone");
    expect(see(50, () => true)).toBe("hidden");
  });
  test("pid 1 は、シグナル 0 を送らずに hidden とする", () => {
    const never = () => {
      throw new Error("シグナルを送ってはいけない");
    };
    expect(see(1, never)).toBe("hidden");
  });
});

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

  describe("同じ名前空間なのに、起動 ID が違うとき (マシンの再起動か、boot_id を差し替えるコンテナ)", () => {
    const executor = { ...mark, bootId: "boot-b" };
    test("同じ開始時刻のプロセスがいれば、動いているかもしれない", () => {
      for (const pid of [1, 50]) {
        expect(look({ pid, executor }, { [pid]: stat(pid, "100") })).toMatchObject({
          state: "unsure",
          why: "unverified",
        });
      }
    });
    test("プロセスがいないか、別のものなら、もういない。残ったエージェントは別に確かめる", () => {
      expect(look({ pid: 50, executor })).toMatchObject({ state: "dead", namespaceGone: false });
      expect(look({ pid: 50, executor }, { 50: stat(50, "777") })).toMatchObject({
        state: "dead",
        namespaceGone: false,
      });
      // PID 1 が別のプロセスなら、前の名前空間は終わっている
      expect(look({ pid: 1, executor }, { 1: stat(1, "777") })).toMatchObject({
        state: "dead",
        namespaceGone: true,
      });
    });
    test("/proc に見えないだけかもしれなければ、分からない", () => {
      expect(look({ pid: 50, executor }, {}, { isAlive: () => true }).state).toBe("unsure");
      expect(look({ pid: 1, executor })).toMatchObject({ state: "unsure", signaled: [] });
    });
  });

  test("開始時刻を比べられなければ、pid の有無だけで決める (時刻の名前空間が違う、/proc が別の名前空間のもの)", () => {
    const procs = { 50: stat(50, "777") };
    const other = { ...self, timeNs: "time:[2]" };
    const untrusted = { ...self, procTrusted: false };
    for (const reader of [other, untrusted]) {
      for (const executor of [mark, { ...mark, bootId: "boot-b" }]) {
        expect(look({ pid: 50, executor }, procs, { self: reader })).toMatchObject({
          state: "unsure",
          why: "unverified",
        });
        // 開始時刻が同じに見えても、動いているとも言えない
        const same = { 50: stat(50, "100") };
        expect(look({ pid: 50, executor }, same, { self: reader }).state).toBe("unsure");
      }
    }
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

  describe("マシンを再起動したあとの、同じ pid・同じ開始時刻の daemon (仮想マシンの PID 1)", () => {
    // 記録は前の代のもの。新しい daemon 自身が、同じ pid で動いていて、開始時刻まで同じ
    const run = { pid: 1, executor: { ...mark, bootId: "boot-b", daemonLock: "8:42" } };
    const procs = { 1: stat(1, "100") };
    const view = { self: { ...self, startTime: "100" }, pid: 1, heldLock: "8:42" };
    test("自分自身の pid で、同じ daemon.lock をいま持っていれば、前の代はもういない。残ったエージェントは別に確かめる", () => {
      expect(look(run, procs, view)).toEqual({ state: "dead", namespaceGone: false, signaled: [] });
      // /proc がなくても、自分の pid は分かる
      expect(look(run, {}, view).state).toBe("dead");
    });
    test.each<[string, object, object]>([
      ["自分の pid ではない", {}, { pid: 7 }],
      ["ロックを持っていない (close など、daemon でないもの)", {}, { heldLock: undefined }],
      ["ロックのファイルが違う", {}, { heldLock: "8:43" }],
      ["daemon が動かした実行ではない (ロックの記録がない)", { daemonLock: undefined }, {}],
      ["pid の名前空間が違う", { pidNs: "pid:[2]" }, {}],
      ["pid の名前空間の記録がない", { pidNs: undefined }, {}],
    ])("%s なら、いまのまま分からないとする", (_, over, viewOver) => {
      const executor = JSON.parse(JSON.stringify({ ...run.executor, ...over })) as ExecutorMark;
      expect(look({ pid: 1, executor }, procs, { ...view, ...viewOver }).state).toBe("unsure");
    });
    test("起動 ID が同じなら、いま動いている自分の実行なので、閉じない", () => {
      const executor = { ...run.executor, bootId: "boot-a" };
      expect(look({ pid: 1, executor }, procs, view).state).toBe("alive");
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
