import { type FormEvent, useEffect, useRef, useState } from "react";
import { parseToken, session } from "../session.ts";
import { Page } from "./page.tsx";

/** トークンがないか、断られたときに出す入力欄 */
export function TokenForm({ rejected }: { rejected: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => input.current?.focus(), []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const token = parseToken(input.current?.value ?? "");
    if (token) {
      session.accept(token, true);
    } else {
      setInvalid(true);
      input.current?.focus();
    }
  };

  return (
    <main className="token">
      <Page title="kantoku に接続">
        {rejected && (
          <div className="notice notice-bad" role="alert">
            <p className="notice-title">トークンが受け付けられませんでした</p>
            <p>
              トークンは daemon
              を起動するたびに変わります。起動し直したときは、新しいトークンを使ってください。
            </p>
          </div>
        )}
        <form onSubmit={submit}>
          <label htmlFor="token">トークン</label>
          {/* name は付けない。スクリプトが動かずに送信されても、トークンが URL に入らないようにするため */}
          <input
            id="token"
            ref={input}
            type="password"
            autoComplete="off"
            aria-invalid={invalid}
            aria-describedby={invalid ? "token-error token-hint" : "token-hint"}
            onChange={() => setInvalid(false)}
          />
          {invalid && (
            <p id="token-error" className="field-error" role="alert">
              トークンの形ではありません。トークンの文字列だけを入れてください。
            </p>
          )}
          <p id="token-hint" className="hint">
            リポジトリで <code>kantoku web</code> を実行して表示される URL
            を開けば、入力は要りません。手で入れるなら、
            <code>.kantoku/daemon.json</code> の <code>token</code>（すべての操作）か <code>readToken</code>
            （参照のみ）の値です。このタブを閉じるまで、ブラウザに置いておきます。
          </p>
          <button type="submit" className="primary">
            接続する
          </button>
        </form>
      </Page>
    </main>
  );
}
