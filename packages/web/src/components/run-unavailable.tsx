import { ApiFailure } from "../api/request.ts";
import { Empty, ErrorNotice } from "./feedback.tsx";

/** 実行の記録を 1 度も読めていないとき */
export function RunUnavailable({ error, onRetry }: { error: Error; onRetry: () => unknown }) {
  return error instanceof ApiFailure && error.code === "run_not_found" ? (
    <Empty title="この実行の記録はありません">
      <p>別のリポジトリの daemon につないでいるか、URL が違うかもしれません。</p>
    </Empty>
  ) : (
    <ErrorNotice title="実行を読めませんでした" error={error} onRetry={onRetry} />
  );
}
