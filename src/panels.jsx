import React, { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, FileText, FolderOpen, RefreshCw } from 'lucide-react';
import { EMBEDDING_MODEL, CONTEXT_OPTIONS, DEFAULT_CONTEXT, FULL_CONTEXT } from '../shared/ollama.js';
import { LiveAnalysis } from './logs.jsx';
import { api, CopyButton, Dialog, IconButton } from './ui.jsx';

export function SettingsPanel({ value, status, close, onSave, checkConnection }) {
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [models, setModels] = useState([]);
  const [modelError, setModelError] = useState('');
  const [loadingModels, setLoadingModels] = useState(true);
  const [modelRefresh, setModelRefresh] = useState(0);
  const serverChanged = draft.endpoint !== value.endpoint;
  const checkedModel = !serverChanged && draft.model === status.model;
  const maximum = checkedModel ? status.maximum : undefined;
  const reasoningLevels = checkedModel ? status.reasoningLevels ?? [] : [];

  useEffect(() => {
    const controller = new AbortController();
    setLoadingModels(true);
    setModelError('');
    api('/api/models', { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setModels(result.models);
    }).catch((failure) => {
      if (!controller.signal.aborted) setModelError(failure.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingModels(false);
    });
    return () => controller.abort();
  }, [modelRefresh, value.endpoint]);

  async function submit(event) {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const saved = await api('/api/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
      });
      await onSave(saved);
      close();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog title="Settings" close={close}>
      <form className="settings-form" onSubmit={submit}>
        <label>Ollama server<input type="url" value={draft.endpoint} required onChange={(event) => setDraft({ ...draft, endpoint: event.target.value })} /></label>
        <p className="help-text">Only Ollama on this Mac can receive library data. Semantic search uses {EMBEDDING_MODEL}.</p>
        <div className="connection-detail">
          <span><i className={'status-dot ' + (status.connected ? 'online' : '')} />{status.checking ? 'Checking Ollama…' : status.connected ? status.model + ' is available' : 'Saved model unavailable'}</span>
          <button type="button" className="text-button" disabled={status.checking} onClick={checkConnection}>Check connection</button>
        </div>
        {status.error && <p className="help-text">{status.error}</p>}
        <div className="model-picker">
          <label>Ollama model
            <select value={draft.model} disabled={serverChanged || loadingModels} onChange={(event) => setDraft({ ...draft, model: event.target.value })}>
              {!models.includes(draft.model) && <option value={draft.model}>{draft.model}</option>}
              {models.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <IconButton icon={RefreshCw} label="Refresh model list" disabled={serverChanged || loadingModels} onClick={() => setModelRefresh((current) => current + 1)} />
        </div>
        {serverChanged
          ? <p className="help-text">Save the new server address, then reopen Settings to see its models.</p>
          : modelError ? <p className="help-text">{modelError}</p>
            : !loadingModels && !models.length && <p className="help-text">Install a local chat model in Ollama, then refresh the list.</p>}
        <label>Context window
          <select value={draft.context} onChange={(event) => {
            const value = event.target.value;
            setDraft({ ...draft, context: [DEFAULT_CONTEXT, FULL_CONTEXT].includes(value) ? value : Number(value) });
          }}>
            <option value={DEFAULT_CONTEXT}>{maximum ? 'Automatic (up to ' + maximum.toLocaleString() + ' tokens)' : 'Automatic'}</option>
            <option value={FULL_CONTEXT}>Always allocate model maximum{maximum ? ' (' + maximum.toLocaleString() + ' tokens)' : ''}</option>
            {CONTEXT_OPTIONS.filter((size) => !maximum || size < maximum || size === draft.context).map((size) => (
              <option key={size} value={size}>{size.toLocaleString()} tokens</option>
            ))}
          </select>
        </label>
        <p className="help-text">This setting controls chat. Analysis starts at maximum context and reasoning. It can reduce context after memory errors or lower reasoning for a stalled step.</p>
        {!!reasoningLevels.length && (
          <label>Reasoning effort
            <select value={reasoningLevels.includes(draft.reasoning) ? draft.reasoning : ''} onChange={(event) => setDraft({ ...draft, reasoning: event.target.value })}>
              {!reasoningLevels.includes(draft.reasoning) && <option value="" disabled>Model default</option>}
              {reasoningLevels.map((level) => <option key={level} value={level}>{level[0].toUpperCase() + level.slice(1)}</option>)}
            </select>
          </label>
        )}
        {error && <p className="message-error" role="alert">{error}</p>}
        <footer className="dialog-actions"><button type="button" className="secondary-button" onClick={close}>Cancel</button><button className="primary-button" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button></footer>
      </form>
    </Dialog>
  );
}

export function LibraryPanel({ library, shared, close, refresh, showLogs, onPreview, onAsk }) {
  const [document, setDocument] = useState(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');

  const [report, setReport] = useState('');
  async function repairKnowledge() {
    setReport('');
    const result = await refresh('repair');
    if (!result) return;
    const pending = result.documents.reduce((n, d) => n + (d.analysis?.formats?.remaining ?? 0), 0);
    setReport(pending ? 'Saved sections awaiting repair · ' + pending : 'Scan complete. No extra reviews needed.');
  }
  const indexed = library.documents.filter(({ analysis }) => ['Ready', 'Indexed'].includes(analysis?.stage)).length;
  const canRetry = !!library.embeddings?.error || library.documents.some(({ analysis }) => analysis?.error);

  async function openDocument(path) {
    setOpening(true);
    setError('');
    try {
      const opened = await api('/api/document?' + new URLSearchParams({ file: path }));
      setDocument(opened);
      if (opened.text.trim()) onPreview(opened.path);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setOpening(false);
    }
  }

  return (
    <Dialog title="Document library" close={close} drawer>
      {document ? (
        <div className="drawer-content">
          <button type="button" className="text-button inline-button" onClick={() => setDocument(null)}><ArrowLeft size={15} /> All documents</button>
          <h3 className="document-name">{document.path}</h3>
          {document.text.trim() && <button type="button" className="secondary-button ask-document" onClick={() => onAsk(document.path)}>Ask about this document</button>}
          <QualityPreview document={document} onUpdate={updated => {
            setDocument(current => current === document ? updated : current);
            refresh('poll');
          }} />
        </div>
      ) : (
        <div className="drawer-content">
          {shared
            ? <p className="help-text">These documents are shared by the host.</p>
            : <p className="help-text">Add UTF-8 text, Markdown, CSV, or JSON files to the project’s <code>library/</code> folder.</p>}
          {library.root && <div className="folder-path"><FolderOpen size={17} aria-hidden="true" /><code title={library.root}>{library.root}</code><CopyButton text={library.root} label="Copy folder path" /></div>}
          {!shared && library.backup && <section className="backup-notice">
            <strong>Upgrade backup verified</strong>
            <small>Saved before updating your knowledge library</small>
            <code>.turon/backups/{library.backup}</code>
          </section>}
          {!shared && library.replacement && <section className="backup-notice">
            <strong>Last replacement backup verified</strong>
            <code>.turon/backups/{library.replacement}</code>
          </section>}
          <div className="document-list-heading">
            <h3>{library.documents.length} {library.documents.length === 1 ? 'document' : 'documents'}</h3>
            <IconButton icon={RefreshCw} label="Refresh library" onClick={refresh} disabled={library.loading} className={library.loading ? 'spinning' : ''} />
          </div>
          {!!library.documents.length && (
            <section className="index-state" aria-label="Local analysis">
              <strong>{indexed} of {library.documents.length} analyzed</strong>
              <progress value={indexed} max={library.documents.length} />
              <p>Five local passes study the document, extract sections, check links, verify rules and generate practice questions. Progress is saved during chat pauses.</p>
              {library.embeddings?.error && <>
                <p>{library.embeddings.error} The model can still browse sections.</p>
                <div className="folder-path"><code>ollama pull {EMBEDDING_MODEL}</code><CopyButton text={'ollama pull ' + EMBEDDING_MODEL} label="Copy install command" /></div>
              </>}
              {!shared && <div className="index-actions">
                <button type="button" className="text-button" onClick={showLogs}>Analysis logs</button>
                <button type="button" className="text-button" onClick={repairKnowledge} disabled={library.loading}>Repair knowledge</button>
                {canRetry && <button type="button" className="text-button" onClick={() => refresh('retry')}>Retry analysis</button>}
              </div>}
              {!shared && report && <p role="status">{report}</p>}
            </section>
          )}
          {library.documents.map(({ path, size, analysis }) => (
            <button className="document-row" type="button" key={path} onClick={() => openDocument(path)} disabled={opening}>
              <FileText size={18} aria-hidden="true" /><span><b>{path}</b><small>{size < 1024 ? size + ' B' : (size / 1024).toFixed(1) + ' KB'}</small>
                {analysis && <small className="analysis-state">{analysis.pass && 'Pass ' + analysis.pass + '/5 · '}{analysis.stage}{analysis.pass && (analysis.percent ? ' · ' + analysis.percent + '% saved' : analysis.activity ? ' · First checkpoint pending' : '')}
                  {!!analysis.count && ' · ' + analysis.count + (analysis.count === 1 ? ' section' : ' sections')}
                  {analysis.stage === 'Ready' && ' · Semantic search'}
                </small>}
                {!!analysis?.quality?.count && <small className="quality-alert">{analysis.quality.count} possible text {analysis.quality.count === 1 ? 'issue' : 'issues'} · View quality scan</small>}
                {analysis?.revision && <small>Last edit · {analysis.revision.kept} sections kept · {analysis.revision.changed} previous sections affected</small>}
                {!shared && analysis?.formats && <FormatStatus formats={analysis.formats} quality={analysis.quality} />}
                {analysis?.activity && <LiveAnalysis event={analysis.activity} />}
                {analysis?.pass && <small>
                  {analysis.detail?.first && 'Blocks ' + analysis.detail.first + '–' + analysis.detail.last + ' of ' + analysis.total + ' · '}
                  {analysis.context && analysis.context.toLocaleString() + ' context · '}No generation cap
                </small>}
                {!!analysis?.recovered && <small>{analysis.recovered} recovered {analysis.recovered === 1 ? 'part' : 'parts'} saved for verification</small>}
                {analysis?.error && <small className="message-error">{analysis.error}</small>}
              </span><ArrowRight size={15} aria-hidden="true" />
            </button>
          ))}
          {!library.loading && !library.documents.length && <p className="library-empty">No documents in the folder yet.</p>}
          {library.skipped?.length > 0 && <p className="message-error">Could not read {library.skipped.join(', ')}. Check that the files are UTF-8 text.</p>}
          {(error || library.error) && <p className="message-error" role="alert">{error || library.error}</p>}
        </div>
      )}
    </Dialog>
  );
}

function CorrectionForm({ document, issue, offset, cancel, finish }) {
  const [draft, setDraft] = useState(issue.token);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const input = React.useRef(null);
  const hidden = issue.kind === 'Hidden character';
  const split = issue.token.includes('\n');
  const Field = split ? 'textarea' : 'input';
  const end = offset + issue.token.length;
  const url = '/api/document?' + new URLSearchParams({ file: document.path });
  const invalid = draft === issue.token || (!hidden && !draft.trim()) || /[\r\n]/.test(draft);
  useEffect(() => {
    input.current.focus();
    input.current.select();
    input.current.closest('form').scrollIntoView({ block: 'nearest' });
  }, []);

  async function submit(reload) {
    if (busy || (!reload && invalid)) return;
    setBusy(true);
    const { line, column, token } = issue;
    try {
      const updated = await api(url, reload ? undefined : {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: document.revision, line, column, token, replacement: draft }),
      });
      finish(updated, reload);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  }

  return (
    <form className="correction-form" onSubmit={event => { event.preventDefault(); submit(false); }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (!busy) cancel();
        }
      }}>
      <p className="correction-context">
        {offset > 70 && '…'}{document.text.slice(Math.max(0, offset - 70), offset)}
        <mark>{hidden ? '[hidden character]' : issue.token}</mark>
        {document.text.slice(end, end + 70)}{end + 70 < document.text.length && '…'}
      </p>
      <label>Your correction
        <Field ref={input} value={draft} disabled={busy} onChange={event => setDraft(event.target.value)}
          autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      </label>
      {hidden && <p>Clear the field to remove the hidden character, or type its replacement.</p>}
      {split && <p>Type the complete word on one line to join the two parts.</p>}
      {error && <p className="message-error" role="alert">{error.message}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={cancel}>Cancel</button>
        {error?.status === 409
          ? <button type="button" className="secondary-button" disabled={busy} onClick={() => submit(true)}>Reload document</button>
          : <button className="primary-button" type="submit" disabled={busy || invalid}>
              {busy ? 'Saving…' : hidden && !draft ? 'Remove character' : 'Save correction'}
            </button>}
      </div>
    </form>
  );
}

function QualityPreview({ document, onUpdate }) {
  const [editing, setEditing] = useState(null);
  const [notice, setNotice] = useState('');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(null);
  const { quality, text } = document;
  const lineStarts = React.useMemo(() => [0, ...Array.from(text.matchAll(/\n/g), m => m.index + 1)], [text]);
  const target = React.useRef(null);
  useEffect(() => {
    if (selected) target.current?.scrollIntoView({ block: 'center' });
  }, [selected]);
  const offset = selected ? lineStarts[selected.line - 1] + selected.column - 1 : 0;
  const size = 8;
  function finish(updated, reload) {
    setEditing(null);
    setSelected(null);
    setPage(Math.min(page, Math.max(0, Math.ceil(updated.quality.count / size) - 1)));
    setNotice(updated.warning || (reload ? 'Document reloaded. Check the current findings.' : 'Correction saved to file.'));
    onUpdate(updated);
  }
  return <>
    {quality && <section className="quality-scan" aria-label="Document quality scan">
      <h3>Quality scan</h3>
      <p>{quality.count ? quality.count + ' possible text issues' : 'No common conversion issues detected'} · {quality.mixed} mixed-script words · {quality.characters} Cyrillic letters</p>
      {notice && <p className="correction-notice" role="status">{notice}</p>}
      {!!quality.count && <>
        <p>Select a finding to highlight it. Suggestions can be wrong. Saving changes only this occurrence in the original file.</p>
        {quality.issues.slice(page * size, (page + 1) * size).map((issue, index) => (
          <div className="quality-row" key={index}>
            <button className="quality-finding" type="button" aria-pressed={selected === issue}
              disabled={!!editing} onClick={() => setSelected(issue)}>
              <small>Line {issue.line}, column {issue.column} · {issue.kind}</small>
              <span>{Array.from(issue.token).map((c, i) =>
                issue.kind === 'Hidden character' ? 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
                : c === '\n' ? '↵ ' : /\p{Script=Cyrillic}/u.test(c) ? <mark key={i}>{c}</mark> : c)}
                {issue.guess && <b> → {issue.guess}</b>}
              </span>
            </button>
            <button type="button" className="text-button correct-button" disabled={!!editing}
              aria-label={'Correct at line ' + issue.line + ', column ' + issue.column}
              onClick={() => { setNotice(''); setSelected(null); setEditing(issue); }}>Correct</button>
            {editing === issue && <CorrectionForm document={document} issue={issue}
              offset={lineStarts[issue.line - 1] + issue.column - 1} cancel={() => setEditing(null)} finish={finish} />}
          </div>
        ))}
        {quality.count > size && <div className="quality-pages">
          <button className="text-button" disabled={!!editing || page === 0} onClick={() => setPage(page - 1)}>Previous</button>
          <span>{page + 1} / {Math.ceil(quality.count / size)}</span>
          <button className="text-button" disabled={!!editing || (page + 1) * size >= quality.count} onClick={() => setPage(page + 1)}>Next</button>
        </div>}
      </>}
    </section>}
    <pre className="document-text">{selected ? <>{text.slice(0, offset)}<mark ref={target}>{selected.token}</mark>{text.slice(offset + selected.token.length)}</> : text || 'This file is empty.'}</pre>
  </>;
}

function FormatStatus({ formats, quality }) {
  const { tables, formulas, cyrillic, aliasesPending, repairs, remaining } = formats;
  const info = [
    !!tables && tables + (tables === 1 ? ' HTML table' : ' HTML tables'),
    !!formulas && formulas + (formulas === 1 ? ' formula' : ' formulas'),
    cyrillic && quality?.cyrillicWords > 0 && (quality.latinWords ? 'Latin and Cyrillic words' : 'Cyrillic text'),
    !!aliasesPending && aliasesPending + ' Latin search entries pending',
    !!repairs && (repairs - remaining) + '/' + repairs + ' repairs saved',
  ].filter(Boolean);
  return info.length ? <small>{info.join(' · ')}</small> : null;
}

export function SourcePanel({ source, close }) {
  const lines = source.startLine === source.endLine ? 'Line ' + source.startLine : 'Lines ' + source.startLine + '–' + source.endLine;
  return (
    <Dialog title={'Source ' + source.id} close={close} drawer>
      <div className="drawer-content">
        <div className="source-heading"><FileText size={21} aria-hidden="true" /><h3 className="document-name">{source.path}</h3></div>
        <div className="source-location">
          <span>{lines}</span>
          <CopyButton text={source.text} label="Copy cited text" />
        </div>
        {source.context && <pre className="document-text source-context">{source.context}</pre>}
        <pre className="document-text source-text">{source.before}<mark>{source.text}</mark>{source.after}</pre>
        <p className="help-text">The highlight shows the exact text saved with this reply. Copying includes only the highlighted text.</p>
      </div>
    </Dialog>
  );
}
