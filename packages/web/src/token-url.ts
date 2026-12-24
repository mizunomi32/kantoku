import { isAccepted } from "./api/request.ts";
import { parseToken, session } from "./session.ts";

/** いま確かめている、リンクのトークン */
let candidate: string | undefined;

/**
 * リンクで受け取ったトークンを使う。使っているトークンがあれば、daemon が受け付けることを確かめてから替える。
 * 他人の作ったリンクや古いリンクを開いただけで、使えるトークンを失わないようにするため。
 * 受け付けられないか、確かめられなければ、そのことを画面に出して、今のトークンを使い続ける。
 * 確かめられなかったものは、今のトークンが断られたら使う
 */
async function receive(token: string): Promise<void> {
  const current = session.state.token;
  if (current === undefined) {
    // 前のリンクをまだ確かめていても、その答えでは替えない
    candidate = undefined;
    return session.accept(token);
  }
  if (current === token) {
    candidate = undefined;
    return session.stopChecking();
  }
  candidate = token;
  session.startChecking();
  const accepted = await isAccepted(token);
  // 確かめている間に、別のリンクを開いた
  if (candidate !== token) return;
  candidate = undefined;
  // 確かめている間に今のトークンが断られていれば、初めから持っていなかったときと同じ
  if (accepted || (accepted === undefined && session.state.token === undefined)) session.accept(token);
  else if (accepted === undefined) session.stopChecking("unchecked", token);
  else session.stopChecking("refused");
}

/**
 * URL の #token=... を受け取り、すぐに URL から消す。履歴の項目は、増やさずに今のものを書き換える。
 * トークンの形でないものも URL からは消すが、使わない
 */
function takeTokenFromUrl(): void {
  const parts = window.location.hash.slice(1).split("&");
  const found = parts.find((p) => p.startsWith("token="));
  if (found === undefined) return;
  const rest = parts.filter((p) => !p.startsWith("token=")).join("&");
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, "", `${pathname}${search}${rest ? `#${rest}` : ""}`);
  let raw = found.slice("token=".length);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // % の使い方が正しくない。下の確認で断られる
  }
  const token = parseToken(raw);
  if (token) void receive(token);
  else if (session.state.token !== undefined && candidate === undefined) session.stopChecking("refused");
}

/**
 * 開くときと、開いたままの画面で URL だけが変わったときに、トークンを受け取る。
 * 開いているタブに `kantoku web` の URL を貼り付けても、# より後ろしか違わなければ、画面は読み直されない。
 * ルーターが URL を読む前に消せるよう、ルーターを作るより先に呼ぶ
 */
export function watchTokenInUrl(): () => void {
  takeTokenFromUrl();
  window.addEventListener("popstate", takeTokenFromUrl, true);
  window.addEventListener("hashchange", takeTokenFromUrl, true);
  return () => {
    window.removeEventListener("popstate", takeTokenFromUrl, true);
    window.removeEventListener("hashchange", takeTokenFromUrl, true);
  };
}
