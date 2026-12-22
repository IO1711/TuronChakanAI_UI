import React, { useEffect, useState } from 'react';
import { CopyButton, Dialog } from './ui.jsx';

const detailLabels = {
  model: 'model', document: 'document', documents: 'documents', passages: 'passages', unreadable: 'unreadable files',
  context: 'context tokens', reasoning: 'reasoning', excerpts: 'excerpts sent',
  historyTurns: 'prior turns', responseBudget: 'token response budget', reason: 'finish reason',
};
const metricRows = [
  ['Model load', 'loadMs', true],
  ['Prompt evaluation', 'promptMs', true],
  ['Token generation', 'generationMs', true],
  ['Ollama total', 'totalMs', true],
  ['Prompt tokens', 'promptTokens'],
  ['Cached prompt tokens', 'cachedTokens'],
  ['Generated tokens', 'generatedTokens'],
];

function duration(ms) {
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
  return Math.floor(ms / 60000) + ' min ' + Math.floor(ms / 1000 % 60) + ' s';
}

function useElapsed(startedAt, endedAt) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (startedAt === undefined || endedAt !== undefined) return;
    setNow(performance.now());
    const timer = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(timer);
  }, [startedAt, endedAt]);
  return startedAt === undefined ? null : duration(Math.max(0, (endedAt ?? now) - startedAt));
}

function formatDetails(detail) {
  if (!detail) return '';
  return Object.entries(detail).map(([key, value]) => {
    const label = detailLabels[key];
    return typeof value === 'number' ? value.toLocaleString() + ' ' + label : label + ' ' + value;
  }).join(' · ');
}

export function ReplyProgress({ stage, startedAt }) {
  const elapsed = useElapsed(startedAt);
  return (
    <div className="thinking">
      <span className="thinking-dot" aria-hidden="true" />
      <span role="status">{stage}</span>
      {elapsed && <span className="reply-elapsed" aria-hidden="true">{elapsed}</span>}
    </div>
  );
}

export function LogsPanel({ trace, close }) {
  const elapsed = useElapsed(trace?.startedAt, trace?.endedAt);
  const metrics = metricRows.filter(([, key]) => Number.isFinite(trace?.metrics?.[key]));
  const timingText = metrics.map(([label, key, isDuration]) => (
    [label, isDuration ? duration(trace.metrics[key]) : trace.metrics[key].toLocaleString()]
  ));

  return (
    <Dialog title="Reply logs" close={close} drawer>
      <div className="drawer-content">
        {!trace ? <p className="help-text">Send a message to see its progress, model thinking, and timings here.</p> : (
          <>
            <div className="trace-summary">
              <strong role="status">{trace.entries.at(-1)?.stage}</strong>
              <span>{elapsed}</span>
            </div>
            {trace.error && <p className="message-error">{trace.error}</p>}
            <ol className="trace-timeline" aria-label="Request stages">
              {trace.entries.map(({ stage, atMs, serverMs, detail }, index) => (
                <li key={index}>
                  <time>{duration(atMs)}</time>
                  <div>
                    <span>{stage}</span>
                    {detail && <small>{formatDetails(detail)}</small>}
                    {serverMs !== undefined && <small>App server +{duration(serverMs)}</small>}
                  </div>
                </li>
              ))}
            </ol>
            <section className="trace-section" aria-label="Model thinking">
              <div className="trace-heading">
                <h3>Model thinking</h3>
                {!!trace.thinking && <CopyButton text={trace.thinking} label="Copy model thinking" />}
              </div>
              {trace.thinking
                ? <pre className="trace-thinking" tabIndex={0}>{trace.thinking}</pre>
                : <p className="help-text">{trace.endedAt === undefined ? 'Waiting for thinking text from Ollama.' : 'Ollama returned no thinking text this time.'}</p>}
            </section>
            {!!timingText.length && (
              <section className="trace-section">
                <h3>Ollama timings</h3>
                <dl className="trace-metrics">
                  {timingText.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
                </dl>
              </section>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
