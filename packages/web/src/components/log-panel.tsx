import { LOG_STATE_LABEL } from "@kantoku/shared";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LogEnd, LogSource } from "../api/log.ts";
import type { StreamState } from "../api/stream.ts";
import { LogFeed, type LogPhase, type LogSnapshot } from "../log/feed.ts";
import type { LineFormat } from "../log/window.ts";
import { ApiText } from "./api-text.tsx";
import { describeError, Empty, ErrorNotice, SlowHint } from "./feedback.tsx";
import { LogLines, type LogLinesHandle } from "./log-lines.tsx";
import { StatusLabel } from "./status.tsx";

/** ログの状態の記録 (LogEnd と、試行の記録の両方にある) */
export type LogRecord = Pick<LogEnd, "state" | "reason">;

const formatBytes = (n: number) =>
  n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;

function streamStatus(stream: StreamState): ReactNode {
  switch (stream.kind) {
    case "open":
      return <StatusLabel tone="active">書き足される分を追いかけています</StatusLabel>;
    case "paused":
      return <StatusLabel tone="neutral">タブが見えない間は、止めています</StatusLabel>;
    case "waiting":
      return (
        <StatusLabel tone="warn">
          接続が切れたので、続きから繋ぎ直します（{stream.failures} 回目）
          {stream.reason === "error" && (
            <>
              : <ApiText>{describeError(stream.error)}</ApiText>
            </>
          )}
        </StatusLabel>
      );
    default:
      return stream.kind === "connecting" && stream.failures > 0 ? (
        <StatusLabel tone="warn">続きから繋ぎ直しています（{stream.failures} 回目）</StatusLabel>
      ) : (
        <StatusLabel tone="neutral">接続しています</StatusLabel>
      );
  }
}

function endStatus({ state, missing }: LogEnd): ReactNode {
  if (missing) return <StatusLabel tone="neutral">試行は終わっています。ログはありません</StatusLabel>;
  if (state === "complete") return <StatusLabel tone="ok">終わりまで記録されています</StatusLabel>;
  if (state === "unknown") {
    return (
      <StatusLabel tone="warn">
        試行は終わっています。ログがそろっているかは、記録がなく分かりません
      </StatusLabel>
    );
  }
  return <StatusLabel tone="warn">試行は終わっています。ログはそろっていません</StatusLabel>;
}

function PhaseStatus({ phase, first }: { phase: LogPhase; first: boolean }) {
  // つながる前に切り替えると、待った時間を SlowHint が数え直す
  if (first && (phase.kind === "loading" || (phase.kind === "following" && isFirstTry(phase.stream)))) {
    return (
      <StatusLabel tone="neutral">
        読み込んでいます
        <SlowHint />
      </StatusLabel>
    );
  }
  switch (phase.kind) {
    case "loading":
      return <StatusLabel tone="neutral">読み込んでいます</StatusLabel>;
    case "following":
      return streamStatus(phase.stream);
    case "held":
      return <StatusLabel tone="warn">続きの受け取りを止めています。末尾ではありません</StatusLabel>;
    case "ended":
      return endStatus(phase.end);
    case "failed":
      return <StatusLabel tone="bad">読み込みを止めました</StatusLabel>;
  }
}

const isFirstTry = (stream: StreamState) => stream.kind === "connecting" && stream.failures === 0;

/** ログが欠けているときの説明。欠けていなければ何も出さない */
function LossNotice({ state, reason }: LogRecord) {
  if (state !== "incomplete" && state !== "cut") return null;
  return (
    <div className="notice notice-warn">
      <p className="notice-title">このログは{LOG_STATE_LABEL[state]}</p>
      {reason && (
        <p>
          <ApiText>{reason}</ApiText>
        </p>
      )}
    </div>
  );
}

/** 本文に 1 行もないときの説明 */
function NoRows({
  snapshot,
  kind,
  verified,
}: {
  snapshot: LogSnapshot;
  kind: LogSource["kind"];
  verified: boolean;
}) {
  const { phase, waiting, earlierBytes, formatted, hasLater } = snapshot;
  if (waiting || phase.kind === "failed") return null;
  if (phase.kind === "ended" && phase.end.missing) {
    return kind === "verify" ? (
      <Empty title="検証のログはありません">
        <p>
          {verified
            ? "検証は実行しましたが、ログのファイルが見つかりません。"
            : "この試行には、検証を実行した記録がありません。"}
        </p>
      </Empty>
    ) : (
      <Empty title="エージェントのログはありません">
        <p>ログのファイルが見つかりません。</p>
      </Empty>
    );
  }
  if (formatted && (earlierBytes > 0 || hasLater)) {
    return (
      <Empty title="この範囲に、整形して表示できる行がありません">
        <p>「そのまま」に切り替えるか、前の部分を読むと見られます。</p>
      </Empty>
    );
  }
  if (phase.kind === "ended") return <Empty title="ログは空です" />;
  return (
    <Empty title="まだ何も書かれていません">
      <p>{kind === "verify" ? "検証が始まると" : "出力があると"}、ここに出ます。</p>
    </Empty>
  );
}

/** 1 つの試行のログ。source が変わったら、key を変えて作り直す */
export function LogPanel({
  source,
  format,
  recorded,
  verified,
  onEnded,
}: {
  source: LogSource;
  /** 行ごとの整形。なければ、制御文字を見える形にするだけ */
  format: LineFormat | undefined;
  /** 試行の記録にあるログの状態。書き出しが終わる前でも、欠けたと分かれば付く */
  recorded: LogRecord | undefined;
  /** 検証を実行した記録がある */
  verified: boolean;
  /** 試行が終わったと分かった */
  onEnded(): void;
}) {
  const [feed] = useState(() => new LogFeed(source, format));
  const snapshot = useSyncExternalStore(feed.subscribe, feed.getSnapshot);
  const [atEnd, setAtEnd] = useState(true);
  const lines = useRef<LogLinesHandle>(null);
  const { phase, rows, earlierBytes, hasLater, reading, readError } = snapshot;

  useEffect(() => {
    feed.start();
    return () => feed.stop();
  }, [feed]);
  useEffect(() => feed.setFormat(format), [feed, format]);
  const ended = phase.kind === "ended";
  const notifyEnded = useRef(onEnded);
  notifyEnded.current = onEnded;
  useEffect(() => {
    if (ended) notifyEnded.current();
  }, [ended]);

  const changeAtEnd = (value: boolean) => {
    feed.setAtEnd(value);
    setAtEnd(value);
  };
  // 押したボタンが消えると、フォーカスが行き場をなくすので、本文に移す
  const pressed = useRef(false);
  useEffect(() => {
    if (!pressed.current) return;
    if (document.activeElement === document.body) lines.current?.focus();
    if (reading === undefined) pressed.current = false;
  });
  const loadEarlier = () => {
    pressed.current = true;
    // いちばん上に移ってから足す。足した分は、見ているところのすぐ上に入る
    lines.current?.toStart();
    void feed.loadEarlier();
  };
  const loadLater = () => {
    pressed.current = true;
    lines.current?.toEnd();
    void feed.loadLater();
  };
  const goToEnd = () => {
    feed.toEnd();
    lines.current?.toEnd();
    // このボタンは消えるので、フォーカスを本文に移す
    lines.current?.focus();
  };
  const loss = phase.kind === "ended" ? phase.end : recorded;

  return (
    <>
      {loss && <LossNotice {...loss} />}
      {phase.kind === "failed" && (
        <ErrorNotice title="ログを読めませんでした" error={phase.error} onRetry={() => feed.start()} />
      )}
      {readError && (
        <ErrorNotice
          title={readError.side === "earlier" ? "前の部分を読めませんでした" : "続きを読めませんでした"}
          error={readError.error}
          onRetry={readError.side === "earlier" ? loadEarlier : loadLater}
        />
      )}
      {earlierBytes > 0 && (
        <div className="log-bar">
          <p>これより前の {formatBytes(earlierBytes)} は表示していません</p>
          <button type="button" aria-disabled={reading !== undefined} onClick={loadEarlier}>
            {reading === "earlier" ? "読み込んでいます…" : "前の部分を読む"}
          </button>
        </div>
      )}
      <div className="log-frame">
        <LogLines
          handle={lines}
          rows={rows}
          formatted={snapshot.formatted}
          hasLater={hasLater}
          onAtEnd={changeAtEnd}
        />
        {rows.length === 0 && <NoRows snapshot={snapshot} kind={source.kind} verified={verified} />}
      </div>
      <div className="log-bar log-foot">
        <p role="status">
          <PhaseStatus phase={phase} first={snapshot.waiting && rows.length === 0} />
          {ended && hasLater && "（この先に、表示していない部分があります）"}
        </p>
        {hasLater && (
          <button type="button" aria-disabled={reading !== undefined} onClick={loadLater}>
            {reading === "later" ? "読み込んでいます…" : "続きを読む"}
          </button>
        )}
        {(hasLater || (!atEnd && rows.length > 0)) && (
          <button type="button" onClick={goToEnd}>
            末尾へ
          </button>
        )}
      </div>
    </>
  );
}
