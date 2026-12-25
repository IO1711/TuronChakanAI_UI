import React, { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { actions, phases, reasons } from '../shared/activity.js';
import { api, CopyButton, Dialog } from './ui.jsx';

const detailLabels = {
  indexed: 'files indexed', pending: 'files pending', sections: 'sections', concepts: 'topics',
  ids: 'section IDs', files: 'files', arithmetic: 'calculation',
  model: 'model', document: 'document', documents: 'documents', unreadable: 'unreadable files',
  modelState: 'model status', loadedContext: 'context tokens loaded',
  context: 'context tokens requested', contextLimit: 'context token limit', promptTokens: 'estimated prompt tokens',
  reasoning: 'reasoning', excerpts: 'excerpts sent',
  historyTurns: 'prior turns', responseBudget: 'token response budget', reason: 'finish reason',
  first: 'first source ID', last: 'last source ID', total: 'source spans', reviewed: 'spans reviewed', kept: 'spans kept',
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
    const label = detailLabels[key] ?? key;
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

export function LogsPanel({ trace, close, shared, initialAnalysis }) {
  const [analysis, setAnalysis] = useState(!shared && initialAnalysis);
  const elapsed = useElapsed(trace?.startedAt, trace?.endedAt);
  const metrics = metricRows.filter(([, key]) => Number.isFinite(trace?.metrics?.[key]));
  const timingText = metrics.map(([label, key, isDuration]) => (
    [label, isDuration ? duration(trace.metrics[key]) : trace.metrics[key].toLocaleString()]
  ));

  return (
    <Dialog title={shared ? 'Reply logs' : 'Logs'} close={close} drawer>
      <div className="drawer-content">
        {!shared && <div className="log-tabs" role="group" aria-label="Log type">
          <button aria-pressed={!analysis} onClick={() => setAnalysis(false)}>Reply</button>
          <button aria-pressed={analysis} onClick={() => setAnalysis(true)}>Analysis</button>
        </div>}
        {analysis && !shared ? <AnalysisLogs /> : !trace ? <p className="help-text">Send a message to see its progress, model thinking, and timings here.</p> : (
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
            {!!trace.thinking && (
              <section className="trace-section" aria-label="Model thinking">
                <div className="trace-heading">
                  <h3>Model thinking</h3>
                  <CopyButton text={trace.thinking} label="Copy model thinking" />
                </div>
                <pre className="trace-thinking" tabIndex={0}>{trace.thinking}</pre>
              </section>
            )}
            {!!timingText.length && (
              <section className="trace-section">
                <h3>Final answer timings</h3>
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

const passNames = ['', 'Overview', 'Sections', 'References', 'Verification', 'Practice questions', 'Embeddings'];

function tokenStats(event) {
  const prefix = event.estimated ? '≈' : '';
  return [
    event.reasoning && event.reasoning + ' reasoning',
    event.promptTokens != null && prefix + event.promptTokens.toLocaleString() + ' input tokens',
    event.generatedTokens != null && prefix + event.generatedTokens.toLocaleString() + ' generated',
    event.tokensPerSecond != null && prefix + event.tokensPerSecond + ' tokens/s',
  ].filter(Boolean).join(' · ');
}

export function LiveAnalysis({ event }) {
  return <small className="analysis-live">
    <span className="thinking-dot" aria-hidden="true" /> {phases[event.phase]} · {duration(event.elapsedMs)}
    {event.quietMs > 5000 && ' · Last token ' + duration(event.quietMs) + ' ago'}
    {tokenStats(event) && <><br />{tokenStats(event)}</>}
  </small>;
}

function AnalysisLogs() {
  const [report, setReport] = useState(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const result = await api('/api/analysis', { signal: controller.signal });
        setReport(result);
        setOffline(false);
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      }
      if (!controller.signal.aborted) timer = setTimeout(load, 1000);
    }
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);
  const live = report?.active;
  return <>
    {offline ? <p className="message-error">Cannot refresh analysis logs. Reconnecting…</p> :
      <section className="analysis-now">
        <strong>{!report ? 'Reading logs…' : live ? passNames[live.pass] + ' in progress' : 'No analysis running'}</strong>
        {live && <LiveAnalysis event={live} />}
        {live?.context && <small>{live.context.toLocaleString()} context tokens</small>}
      </section>}
    <div className="trace-section">
      <a className="secondary-button export-diagnostics" href="/api/analysis/diagnostics" download="turon-diagnostics.json">
        <Download size={15} aria-hidden="true" /> Export diagnostics
      </a>
      <p className="help-text">Downloads technical statistics and status codes to this Mac. Excludes filenames, documents, chat, model text and raw errors.</p>
    </div>
    <section className="trace-section">
      <h3>Recent activity</h3>
      <p className="help-text">Last 100 attempts, newest first. ≈ marks estimates until Ollama reports counts.</p>
      <ol className="trace-timeline analysis-timeline">
        {report?.events.map((event, i) => <li key={i}>
          <time>{duration(event.elapsedMs)}</time>
          <div>
            <strong>{passNames[event.pass]} · {actions[event.action]}</strong>
            {event.reason && <small className="failure-cause">{reasons[event.reason]}{event.httpStatus && ' (HTTP ' + event.httpStatus + ')'}</small>}
            {event.reason && <small>{phases[event.phase]}</small>}
            {!!event.context && <small>{event.context.toLocaleString()} context tokens</small>}
            {tokenStats(event) && <small>{tokenStats(event)}</small>}
            <small>{[['Load', 'loadMs'], ['Prompt', 'promptMs'], ['First token', 'firstTokenMs'], ['Generation', 'generationMs']]
              .filter(([, key]) => event[key] != null).map(([label, key]) => label + ' ' + duration(event[key])).join(' · ')}</small>
          </div>
        </li>)}
      </ol>
    </section>
  </>;
}
