import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { memo } from "react";
import { healthQuery, RUN_LIMIT, runsQuery } from "../api/client.ts";
import { pollInterval, useLive } from "../api/live.ts";
import type { RunSummary } from "../api/records.ts";
import { useSteadyError } from "../api/steady-error.ts";
import { ApiText } from "../components/api-text.tsx";
import { Empty, ErrorNotice, Loading } from "../components/feedback.tsx";
import { Announcement, LiveStatus, lostText } from "../components/live-status.tsx";
import { Page } from "../components/page.tsx";
import { RunStatusLabel } from "../components/record-status.tsx";
import { DateTime, Elapsed, FreshContext } from "../components/time.tsx";
import { relativePath } from "../text/path.ts";

/** 別のプロセスが始めた実行のイベントは届かないので、つながっていても、この間隔で読み直す */
const IDLE_POLL_MS = 10_000;

/** 実行の一覧 */
export function RunsPage() {
  const { live, stalled } = useLive(undefined, true);
  const query = useQuery({
    ...runsQuery,
    refetchInterval: (q) =>
      pollInterval(live, q.state.data?.runs.some((r) => r.status === "running") ? 5000 : IDLE_POLL_MS)(q),
  });
  const error = useSteadyError(query);
  const { data: health } = useQuery(healthQuery);
  const runs = query.data?.runs;
  return (
    <Page title="実行の一覧">
      <Announcement>{lostText(live)}</Announcement>
      {health?.scope === "full" && (
        <p className="back">
          <Link to="/new">新しい実行を始める</Link>
        </p>
      )}
      {!runs && error && (
        <ErrorNotice title="実行の一覧を読めませんでした" error={error} onRetry={query.refetch} />
      )}
      {!runs && !error && <Loading />}
      {runs && (
        <FreshContext value={!error && !stalled && live !== "ended"}>
          <LiveStatus live={live} stalled={stalled} error={error} onRetry={query.refetch} />
          {runs.length === 0 ? (
            <Empty title="まだ実行がありません">
              <p>
                リポジトリで <code>kantoku run kantoku.yaml</code> を実行すると、ここに出ます。
              </p>
            </Empty>
          ) : (
            <ul className="runs">
              {runs.map((run) => (
                <RunItem key={run.id} run={run} repo={health?.repo} />
              ))}
            </ul>
          )}
          {runs.length >= RUN_LIMIT && (
            <p className="hint">
              新しいものから {RUN_LIMIT} 件だけを出しています。古いものは <code>kantoku list</code>{" "}
              で見られます。
            </p>
          )}
        </FreshContext>
      )}
    </Page>
  );
}

const RunItem = memo(function RunItem({ run, repo }: { run: RunSummary; repo: string | undefined }) {
  return (
    <li className="run">
      <Link className="row-link" to="/runs/$runId" params={{ runId: run.id }}>
        <ApiText>{run.id}</ApiText>
      </Link>
      <RunStatusLabel status={run.status} allPassed={run.passedCount === run.taskCount} />
      <span>
        {run.passedCount} / {run.taskCount} 成功
      </span>
      <DateTime iso={run.startedAt} />
      <span>
        <Elapsed start={run.startedAt} end={run.endedAt} running={run.status === "running"} />
      </span>
      <span className="muted">
        <ApiText>{relativePath(run.taskFile, repo)}</ApiText>
      </span>
    </li>
  );
});
