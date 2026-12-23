import type { Io } from "./io.ts";

const EXIT_INTERRUPTED = 130;

/**
 * kantoku web。動いている daemon の画面を開く URL を表示する。
 * トークンは # より後ろに入れる (ブラウザはそこをサーバーに送らないので、アクセスの記録などに残らない)。
 * 標準出力には URL だけを出す (そのままほかのコマンドに渡せるように)。説明は標準エラー出力に出す。
 *
 * トークンの入った URL を開けば、そのアドレスにトークンが送られる。なので、見せてよい相手かどうかの判断は、
 * 実行の投入と同じもの (resolveDaemon) を使う
 */
export async function showWebUrl(opts: { repo: string; read: boolean; io: Io }): Promise<number> {
  const { repo, read, io } = opts;
  const { resolveDaemon } = await import("./daemon.ts");
  const found = await resolveDaemon(repo, io);
  if (found.kind === "aborted") {
    io.stderr("\n中断しました\n");
    return EXIT_INTERRUPTED;
  }
  if (found.kind === "unusable") {
    io.stderr(`エラー: ${found.reason}`);
    return 1;
  }
  if (found.kind === "none") {
    if (found.note) io.stderr(found.note);
    io.stderr(
      "エラー: daemon が動いていません。kantoku daemon start で起動してから、もう一度実行してください\n",
    );
    return 1;
  }
  const { info, url, web } = found;
  if (!web) {
    io.stderr(
      `エラー: 動いている daemon（${url}）は、画面を配信していません（画面がビルドされていないか、前の版の daemon です）。\n` +
        "  ソースから動かしているなら pnpm build で画面をビルドし、kantoku daemon stop と kantoku daemon start で起動し直してください\n",
    );
    return 1;
  }
  const token = read ? info.readToken : info.token;
  if (token === undefined) {
    // すべてを許すトークンで代わりにはしない
    io.stderr(
      "エラー: 動いている daemon には参照用のトークンがありません（前の版の daemon です）。kantoku daemon stop と kantoku daemon start で起動し直してください\n",
    );
    return 1;
  }
  io.stdout(`${url}/#token=${token}\n`);
  io.stderr(
    (read
      ? "この URL を知っている人は、実行の記録とログを見られます（実行の投入や取り消しはできません）。\n"
      : "警告: この URL を知っている人は、daemon を動かしている利用者の権限で、任意のコマンドを実行できます。ほかの人に渡さないでください。\n" +
        "  見せるだけなら、kantoku web --read の URL を使ってください\n") +
      "  daemon を起動し直すと、この URL は使えなくなります。もう一度 kantoku web を実行してください\n",
  );
  return 0;
}
