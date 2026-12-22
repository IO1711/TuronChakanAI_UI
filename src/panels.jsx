import React, { useState } from 'react';
import { ArrowLeft, ArrowRight, FileText, FolderOpen, RefreshCw } from 'lucide-react';
import { CONTEXT_OPTIONS, DEFAULT_CONTEXT, FULL_CONTEXT, MODEL, REASONING_OPTIONS } from '../shared/ollama.js';
import { api, CopyButton, Dialog, IconButton } from './ui.jsx';

export function SettingsPanel({ value, status, close, onSave, checkConnection }) {
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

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
        <div className="connection-detail">
          <span><i className={'status-dot ' + (status.connected ? 'online' : '')} />{status.checking ? 'Checking Ollama…' : status.connected ? MODEL + ' is available' : 'Ollama is offline'}</span>
          <button type="button" className="text-button" disabled={status.checking} onClick={checkConnection}>Check connection</button>
        </div>
        {status.error && <p className="help-text">{status.error}</p>}
        <label>Context window
          <select value={draft.context} onChange={(event) => {
            const value = event.target.value;
            setDraft({ ...draft, context: [DEFAULT_CONTEXT, FULL_CONTEXT].includes(value) ? value : Number(value) });
          }}>
            <option value={DEFAULT_CONTEXT}>Automatic (up to {status.maximum.toLocaleString()} tokens)</option>
            <option value={FULL_CONTEXT}>Always allocate model maximum ({status.maximum.toLocaleString()} tokens)</option>
            {CONTEXT_OPTIONS.filter((size) => size < status.maximum || size === draft.context).map((size) => (
              <option key={size} value={size}>{size.toLocaleString()} tokens</option>
            ))}
          </select>
        </label>
        <p className="help-text">Automatic reuses the context already loaded in Ollama when it fits the prompt. Otherwise it selects a window based on prompt size.</p>
        <label>Reasoning effort
          <select value={draft.reasoning} onChange={(event) => setDraft({ ...draft, reasoning: event.target.value })}>
            {REASONING_OPTIONS.map((level) => <option key={level} value={level}>{level[0].toUpperCase() + level.slice(1)}</option>)}
          </select>
        </label>
        {error && <p className="message-error" role="alert">{error}</p>}
        <footer className="dialog-actions"><button type="button" className="secondary-button" onClick={close}>Cancel</button><button className="primary-button" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button></footer>
      </form>
    </Dialog>
  );
}

export function LibraryPanel({ library, shared, close, refresh, onPreview, onAsk }) {
  const [document, setDocument] = useState(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');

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
          <pre className="document-text">{document.text || 'This file is empty.'}</pre>
        </div>
      ) : (
        <div className="drawer-content">
          {shared
            ? <p className="help-text">These documents are shared by the host.</p>
            : <p className="help-text">Add UTF-8 text, Markdown, CSV, or JSON files to the project’s <code>library/</code> folder.</p>}
          {library.root && <div className="folder-path"><FolderOpen size={17} aria-hidden="true" /><code title={library.root}>{library.root}</code><CopyButton text={library.root} label="Copy folder path" /></div>}
          <div className="document-list-heading">
            <h3>{library.documents.length} {library.documents.length === 1 ? 'document' : 'documents'}</h3>
            <IconButton icon={RefreshCw} label="Refresh library" onClick={refresh} disabled={library.loading} className={library.loading ? 'spinning' : ''} />
          </div>
          {library.documents.map(({ path, size }) => (
            <button className="document-row" type="button" key={path} onClick={() => openDocument(path)} disabled={opening}>
              <FileText size={18} aria-hidden="true" /><span><b>{path}</b><small>{size < 1024 ? size + ' B' : (size / 1024).toFixed(1) + ' KB'}</small></span><ArrowRight size={15} aria-hidden="true" />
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

export function SourcePanel({ source, close }) {
  const lines = source.startLine === source.endLine ? 'Line ' + source.startLine : 'Lines ' + source.startLine + '–' + source.endLine;
  return (
    <Dialog title={'Source ' + source.id} close={close} drawer>
      <div className="drawer-content">
        <div className="source-heading"><FileText size={21} aria-hidden="true" /><h3 className="document-name">{source.path}</h3></div>
        <p className="help-text">{lines}</p>
        <pre className="document-text">{source.text}</pre>
      </div>
    </Dialog>
  );
}
