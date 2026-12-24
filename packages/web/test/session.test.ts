// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { apiFailure, stubFetch } from "./helpers.ts";

let stop: (() => void) | undefined;

/** 画面を開いたときと同じく、モジュールを読み直してから URL を見る */
async function open(url: string) {
  // 前に開いた画面が、先にトークンを受け取ってしまわないように
  stop?.();
  window.history.replaceState(null, "", url);
  vi.resetModules();
  const { session } = await import("../src/session.ts");
  const { watchTokenInUrl } = await import("../src/token-url.ts");
  stop = watchTokenInUrl();
  return session;
}

beforeEach(() => window.sessionStorage.clear());
afterEach(() => {
  stop?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("#token= を受け取って sessionStorage に入れ、履歴を増やさずに URL から消す", async () => {
  const length = window.history.length;
  const session = await open("/runs/r1?x=1#token=abc-_123");
  expect(session.state).toMatchObject({ token: "abc-_123", rejected: false });
  expect(window.sessionStorage.getItem("kantoku.token")).toBe("abc-_123");
  expect(window.location.href).toBe("http://localhost:3000/runs/r1?x=1");
  expect(window.history.length).toBe(length);
});

test("# の後ろのほかの部分は残す", async () => {
  await open("/#a=1&token=abc&b");
  expect(window.location.hash).toBe("#a=1&b");
});

test("読み直しても、sessionStorage のトークンを使い続ける", async () => {
  await open("/#token=abc");
  expect((await open("/")).state.token).toBe("abc");
});

/** リンクのトークンを、応答を返すまで待たせながら確かめさせる */
function stubCheck() {
  const answers: ((res: Response | Promise<Response>) => void)[] = [];
  const sent = stubFetch(() => new Promise((resolve) => answers.push(resolve)));
  return { answers, sent };
}

test("開いたままの画面で URL だけが変わったら、使えることを確かめてから替える。URL からはすぐに消す", async () => {
  const { answers, sent } = stubCheck();
  const session = await open("/#token=old");
  expect(sent).toHaveLength(0);
  const { version } = session.state;
  window.location.hash = "#token=new";
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(window.location.href).toBe("http://localhost:3000/");
  expect(sent[0]?.url).toBe("http://localhost:3000/api/health");
  expect(sent[0]?.headers.get("Authorization")).toBe("Bearer new");
  expect(session.state).toMatchObject({ token: "old", version, checking: true });
  answers[0]?.(Response.json({ ok: true }));
  await vi.waitFor(() => expect(session.state).toMatchObject({ token: "new", checking: false }));
  expect(session.state.version).toBeGreaterThan(version);
  expect(window.sessionStorage.getItem("kantoku.token")).toBe("new");
});

type Answer = () => Response | Promise<Response>;
const UNREACHABLE: [string, Answer][] = [
  ["つながらない", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["中継のエラー", () => new Response("", { status: 502 })],
];

test.each<[string, Answer, string]>([
  ["断られた", () => apiFailure(401, "unauthorized"), "refused"],
  ...UNREACHABLE.map(([name, answer]): [string, Answer, string] => [name, answer, "unchecked"]),
])(
  "リンクのトークンが使えない (%s) なら、今のトークンを使い続け、理由を残す",
  async (_name, answer, unusedLink) => {
    const next = unusedLink === "unchecked" ? "bad" : undefined;
    const { answers } = stubCheck();
    window.sessionStorage.setItem("kantoku.token", "good");
    const session = await open("/#token=bad");
    const { version } = session.state;
    expect(session.state.checking).toBe(true);
    answers[0]?.(answer());
    await vi.waitFor(() => expect(session.state.checking).toBe(false));
    expect(session.state).toMatchObject({ token: "good", rejected: false, version, unusedLink });
    // 残したトークンは、ブラウザに置かず、状態にも出さない
    expect(
      JSON.stringify([session.state, { ...window.sessionStorage }, { ...window.localStorage }]),
    ).not.toContain("bad");
    // 今のトークンが断られたら、確かめられなかったものだけを使う
    session.reject("good");
    expect(session.state.token).toBe(next);
    expect(session.state.rejected).toBe(next === undefined);
    // それも断られたら、もう試さない
    session.reject("bad");
    expect(session.state).toMatchObject({ rejected: true, checking: false });
    expect(session.state.token).toBeUndefined();
  },
);

test.each(UNREACHABLE)(
  "確かめている間に今のトークンが断られ、確かめられなかった (%s) なら、リンクのトークンを使う",
  async (_name, answer) => {
    const { answers } = stubCheck();
    const session = await open("/#token=old");
    window.location.hash = "#token=new";
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    session.reject("old");
    expect(session.state).toMatchObject({ checking: true, rejected: true });
    answers[0]?.(answer());
    await vi.waitFor(() =>
      expect(session.state).toMatchObject({ token: "new", checking: false, rejected: false }),
    );
  },
);

test("確かめられなかったトークンは、そのあと別のトークンを受け取ったら忘れる", async () => {
  const { answers } = stubCheck();
  const session = await open("/#token=old");
  window.location.hash = "#token=first";
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  answers[0]?.(new Response("", { status: 502 }));
  await vi.waitFor(() => expect(session.state.unusedLink).toBe("unchecked"));
  window.location.hash = "#token=second";
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  expect(session.state.unusedLink).toBeUndefined();
  // あとのリンクの答えを待つ。前のリンクのものは使わない
  session.reject("old");
  expect(session.state).toMatchObject({ checking: true });
  expect(session.state.token).toBeUndefined();
  answers[1]?.(apiFailure(401, "unauthorized"));
  await vi.waitFor(() => expect(session.state.checking).toBe(false));
  expect(session.state.token).toBeUndefined();
});

test("確かめられなかったトークンは、トークンの形でないリンクを開いても忘れない", async () => {
  const { answers } = stubCheck();
  const session = await open("/#token=old");
  window.location.hash = "#token=good";
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  answers[0]?.(new Response("", { status: 502 }));
  await vi.waitFor(() => expect(session.state.unusedLink).toBe("unchecked"));
  window.location.hash = "#token=%";
  await vi.waitFor(() => expect(session.state.unusedLink).toBe("refused"));
  session.reject("old");
  expect(session.state).toMatchObject({ token: "good", rejected: false });
});

test("続けて別のリンクを開いたら、あとのものだけを使う", async () => {
  const { answers } = stubCheck();
  const session = await open("/#token=old");
  for (const [i, token] of ["first", "second"].entries()) {
    window.location.hash = `#token=${token}`;
    await vi.waitFor(() => expect(answers).toHaveLength(i + 1));
  }
  answers[1]?.(Response.json({ ok: true }));
  await vi.waitFor(() => expect(session.state.token).toBe("second"));
  answers[0]?.(Response.json({ ok: true }));
  await new Promise((resolve) => setImmediate(resolve));
  expect(session.state.token).toBe("second");
});

test("確かめている間に今のトークンが断られ、別のリンクを開いたら、遅れて届いた前の答えでは替えない", async () => {
  const { answers } = stubCheck();
  const session = await open("/#token=old");
  window.location.hash = "#token=first";
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  session.reject("old");
  window.location.hash = "#token=second";
  await vi.waitFor(() => expect(session.state.token).toBe("second"));
  answers[0]?.(Response.json({ ok: true }));
  await new Promise((resolve) => setImmediate(resolve));
  expect(session.state.token).toBe("second");
});

test.each(["/#token=", "/#token=a%20b", "/#token=%E3%81%82", "/#token=%"])(
  "トークンの形でないもの (%s) は、URL からは消すが使わない",
  async (url) => {
    window.sessionStorage.setItem("kantoku.token", "kept");
    const session = await open(url);
    expect(session.state).toMatchObject({ token: "kept", unusedLink: "refused" });
    expect(window.location.hash).toBe("");
  },
);

test("断られたトークンを捨てる。もう別のトークンに替わっていれば、遅れて届いた 401 では捨てない", async () => {
  const session = await open("/#token=old");
  session.accept("new");
  session.reject("old");
  expect(session.state).toMatchObject({ token: "new", rejected: false });
  session.reject("new");
  expect(session.state.token).toBeUndefined();
  expect(session.state.rejected).toBe(true);
  expect(window.sessionStorage.getItem("kantoku.token")).toBeNull();
});

test("sessionStorage を使えなくても、開いている間は使える", async () => {
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  expect((await open("/#token=abc")).state.token).toBe("abc");
  expect(window.location.hash).toBe("");
});
