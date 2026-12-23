// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";

let stop: (() => void) | undefined;

/** 画面を開いたときと同じく、モジュールを読み直してから URL を見る */
async function open(url: string) {
  // 前に開いた画面が、先にトークンを受け取ってしまわないように
  stop?.();
  window.history.replaceState(null, "", url);
  vi.resetModules();
  const module = await import("../src/session.ts");
  stop = module.watchTokenInUrl();
  return module.session;
}

beforeEach(() => window.sessionStorage.clear());
afterEach(() => {
  stop?.();
  vi.restoreAllMocks();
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

test("開いたままの画面で URL だけが変わっても受け取り、URL から消す", async () => {
  const session = await open("/#token=old");
  const { version } = session.state;
  window.location.hash = "#token=new";
  await vi.waitFor(() => expect(session.state.token).toBe("new"));
  expect(session.state.version).toBeGreaterThan(version);
  expect(window.location.href).toBe("http://localhost:3000/");
});

test.each(["/#token=", "/#token=a%20b", "/#token=%E3%81%82", "/#token=%"])(
  "トークンの形でないもの (%s) は、URL からは消すが使わない",
  async (url) => {
    window.sessionStorage.setItem("kantoku.token", "kept");
    const session = await open(url);
    expect(session.state.token).toBe("kept");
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
