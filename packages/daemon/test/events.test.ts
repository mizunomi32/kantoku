import type { OrchestratorEvent } from "@kantoku/core";
import { describe, expect, test } from "vitest";
import { EventHub } from "../src/events.ts";

const ev = (taskId: string): OrchestratorEvent => ({
  type: "task.verifying",
  taskId,
  attempt: 1,
  runId: "r",
  at: "2026-12-20T10:00:00.000Z",
});

describe("EventHub の close", () => {
  test("購読者に 1 度だけ伝え、closed になる。購読は解除するまで残る", () => {
    const hub = new EventHub();
    let closed = 0;
    const off = hub.subscribe(
      () => {},
      () => closed++,
    );
    expect(hub.closed).toBe(false);
    hub.close();
    hub.close();
    expect(closed).toBe(1);
    expect(hub.closed).toBe(true);
    expect(hub.subscriberCount).toBe(1);
    off();
    expect(hub.subscriberCount).toBe(0);
  });

  test("onClose が投げても、解除しても、ほかの購読者に伝える", () => {
    const hub = new EventHub();
    const called: string[] = [];
    hub.subscribe(
      () => {},
      () => {
        called.push("a");
        throw new Error("boom");
      },
    );
    const off = hub.subscribe(
      () => {},
      () => {
        called.push("b");
        off();
      },
    );
    hub.subscribe(
      () => {},
      () => called.push("c"),
    );
    hub.subscribe(() => {});
    expect(() => hub.close()).not.toThrow();
    expect(called).toEqual(["a", "b", "c"]);
    expect(hub.subscriberCount).toBe(3);
  });

  test("閉じたあとの購読では onClose を呼ばない (closed で分かる)。イベントは流せる", () => {
    const hub = new EventHub();
    hub.close();
    let closed = 0;
    const seen: number[] = [];
    hub.subscribe(
      (e) => seen.push(e.seq),
      () => closed++,
    );
    expect(hub.closed).toBe(true);
    hub.publish(ev("a"));
    expect(closed).toBe(0);
    expect(seen).toEqual([1]);
  });
});

describe("EventHub", () => {
  test("連番を振って購読者に配り、解除すれば届かない", () => {
    const hub = new EventHub();
    const seen: number[] = [];
    const off = hub.subscribe((e) => seen.push(e.seq));
    expect(hub.publish(ev("a")).seq).toBe(1);
    hub.publish(ev("b"));
    off();
    hub.publish(ev("c"));
    expect(seen).toEqual([1, 2]);
    expect(hub.lastSeq).toBe(3);
    expect(hub.subscriberCount).toBe(0);
  });

  test("購読者が例外を投げても、ほかの購読者には届く", () => {
    const hub = new EventHub();
    const seen: string[] = [];
    hub.subscribe(() => {
      throw new Error("boom");
    });
    hub.subscribe((e) => seen.push(e.type));
    hub.publish(ev("a"));
    expect(seen).toEqual(["task.verifying"]);
  });

  test("非同期の購読者が拒否しても、ほかの購読者には届き、未処理の拒否にならない", async () => {
    const hub = new EventHub();
    const seen: string[] = [];
    hub.subscribe(async () => {
      throw new Error("boom");
    });
    hub.subscribe((e) => seen.push(e.type));
    hub.publish(ev("a"));
    // 拒否が処理されないままなら、ここで Vitest が未処理の拒否として失敗させる
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(["task.verifying"]);
  });

  test("since は指定した連番より後を返し、欠けていれば complete が false", () => {
    const hub = new EventHub(3);
    for (const id of ["a", "b", "c", "d", "e"]) hub.publish(ev(id));
    // 残っているのは 3, 4, 5
    expect(hub.since(2)).toMatchObject({ complete: true });
    expect(hub.since(2).events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(hub.since(4).events.map((e) => e.seq)).toEqual([5]);
    expect(hub.since(5)).toEqual({ events: [], complete: true });
    // 1 と 2 のあとの 3 以前が消えている
    expect(hub.since(1)).toMatchObject({ complete: false });
    expect(hub.since(0)).toMatchObject({ complete: false });
  });

  test("最後の連番より大きい ID (再起動前の daemon のもの) は complete が false", () => {
    const hub = new EventHub();
    hub.publish(ev("a"));
    expect(hub.since(500)).toEqual({ events: [], complete: false });
  });

  test("まだイベントがなければ、0 から欠けていない", () => {
    expect(new EventHub().since(0)).toEqual({ events: [], complete: true });
  });

  test("残す数は 1 以上の整数", () => {
    expect(() => new EventHub(0)).toThrow(RangeError);
  });
});
