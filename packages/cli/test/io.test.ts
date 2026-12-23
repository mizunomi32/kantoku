import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";
import { backpressureWriter, type Io, outputWriter } from "../src/io.ts";

function stream(accept: () => boolean) {
  const emitter = new EventEmitter();
  const written: (string | Uint8Array)[] = [];
  return {
    written,
    emitter,
    write(data: string | Uint8Array) {
      written.push(data);
      return accept();
    },
    once: (event: "drain", listener: () => void) => emitter.once(event, listener),
    removeListener: (event: "drain", listener: () => void) => emitter.removeListener(event, listener),
  };
}

/** 少し待っても終わっていないことを確かめる */
async function pending(promise: Promise<void>): Promise<boolean> {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  return !done;
}

describe("backpressureWriter", () => {
  test("write が true を返せば、すぐ戻る。false を返したら、drain が来るまで待つ", async () => {
    let accept = true;
    const s = stream(() => accept);
    const write = backpressureWriter(s);
    await write("a");
    accept = false;
    const waiting = write("b");
    expect(await pending(waiting)).toBe(true);
    expect(s.emitter.listenerCount("drain")).toBe(1);
    s.emitter.emit("drain");
    await waiting;
    expect(s.written).toEqual(["a", "b"]);
    expect(s.emitter.listenerCount("drain")).toBe(0);
  });

  test("待っている間に中断されたら、待つのをやめる。中断されたあとは待たない", async () => {
    const s = stream(() => false);
    const stop = new AbortController();
    const write = backpressureWriter(s, { stop: [new AbortController().signal, stop.signal] });
    const waiting = write("a");
    expect(await pending(waiting)).toBe(true);
    stop.abort();
    await waiting;
    expect(s.emitter.listenerCount("drain")).toBe(0);
    await write("b");
    expect(s.written).toEqual(["a", "b"]);
    expect(s.emitter.listenerCount("drain")).toBe(0);
  });

  test("受け手が閉じていれば書かない。空の中身も書かない", async () => {
    let closed = false;
    const s = stream(() => false);
    const write = backpressureWriter(s, { closed: () => closed });
    await write("");
    await write(new Uint8Array(0));
    closed = true;
    await write("a");
    expect(s.written).toEqual([]);
  });
});

describe("outputWriter", () => {
  const base = { cwd: "/", stderr: () => {} };

  test("io.write があれば、それを使う", () => {
    const write = async () => {};
    const io: Io = { ...base, stdout: () => {}, write };
    expect(outputWriter(io)).toBe(write);
  });

  test("なければ stdout に書く。バイト列は UTF-8 として読み、文字の途中で区切られていても壊さない", async () => {
    const out: string[] = [];
    const write = outputWriter({ ...base, stdout: (s) => out.push(s) });
    const bytes = Buffer.from("あい");
    await write("x");
    await write(bytes.subarray(0, 4));
    await write(bytes.subarray(4));
    await write("");
    expect(out.join("")).toBe("xあい");
  });
});
