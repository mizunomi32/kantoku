import { useQuery } from "@tanstack/react-query";
import { healthQuery } from "../api/client.ts";
import { useSteadyError } from "../api/steady-error.ts";
import { ApiText } from "../components/api-text.tsx";
import { ErrorNotice, Loading } from "../components/feedback.tsx";
import { Page } from "../components/page.tsx";
import { StatusLabel } from "../components/status.tsx";

/** 接続先の daemon の情報 */
export function HealthPage() {
  // daemon が止まったことが、開いたままの画面でも分かるように、読み直し続ける (見えていないタブでは止まる)
  const query = useQuery({ ...healthQuery, refetchInterval: 15_000 });
  const { data, refetch } = query;
  const error = useSteadyError(query);
  return (
    <Page title="接続先の daemon">
      {error && <ErrorNotice title="daemon の情報を読めませんでした" error={error} onRetry={refetch} />}
      {!data && !error && <Loading />}
      {data && (
        <dl className="facts">
          <dt>状態</dt>
          <dd>
            {error ? (
              <StatusLabel tone="warn">確かめられません（下は最後に読めた内容）</StatusLabel>
            ) : (
              <StatusLabel tone="ok">接続しています</StatusLabel>
            )}
          </dd>
          <dt>リポジトリ</dt>
          <dd>
            <code>
              <ApiText>{data.repo}</ApiText>
            </code>
          </dd>
          <dt>版</dt>
          <dd>
            <ApiText>{data.version}</ApiText>
          </dd>
          <dt>プロセス</dt>
          <dd>pid {data.pid}</dd>
          <dt>トークン</dt>
          <dd>
            {data.scope === "full"
              ? "すべての操作（実行の投入と取り消しもできます）"
              : "参照のみ（実行の投入と取り消しはできません）"}
          </dd>
        </dl>
      )}
    </Page>
  );
}
