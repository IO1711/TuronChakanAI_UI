import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowDownRight, ArrowUp, BookOpen, ChevronRight, Command, Cpu,
  Download, FileSearch, Files, Layers3, LibraryBig, ListChecks, Menu, MessageSquare,
  MoreHorizontal, PencilLine, Plus, Search, Settings2, Square, Terminal, Trash2, X,
} from 'lucide-react';
import { DEFAULT_CONTEXT, DEFAULT_ENDPOINT, FALLBACK_CONTEXT, MAX_CONTEXT, MODEL } from '../shared/ollama.js';
import { readNdjson } from '../shared/ndjson.js';
import { citedSources, Message } from './messages.jsx';
import { browserHistory, loadHistory, saveHistory } from './history.js';
import { LogsPanel } from './logs.jsx';
import { LibraryPanel, SettingsPanel, SourcePanel } from './panels.jsx';
import { api, Dialog, IconButton } from './ui.jsx';
import deskImage from './library-desk.jpg';

const defaults = { endpoint: DEFAULT_ENDPOINT, context: DEFAULT_CONTEXT, reasoning: 'medium', model: MODEL };
const starters = [
  { title: 'Summarize', prompt: 'Summarize the main points in my library.', icon: ListChecks },
  { title: 'Find a detail', prompt: 'Which document explains ', icon: FileSearch },
  { title: 'Compare documents', prompt: 'Compare what my documents say about ', icon: Layers3 },
];

function Welcome({ onPrompt }) {
  return (
    <div className="welcome">
      <section className="welcome-hero">
        <img src={deskImage} alt="" className="hero-image" />
        <div className="hero-copy">
          <span className="hero-icon"><BookOpen size={20} aria-hidden="true" /></span>
          <h1>Ask your library.</h1>
          <p>Find answers in your documents, with references you can open and check.</p>
        </div>
      </section>
      <section className="starters" aria-label="Suggested questions">
        {starters.map(({ title, prompt, icon: Icon }) => (
          <button type="button" className="starter" key={title} onClick={() => onPrompt(prompt)}>
            <Icon size={17} aria-hidden="true" />
            <span>{title}</span>
            <ArrowDownRight size={15} className="starter-arrow" aria-hidden="true" />
          </button>
        ))}
      </section>
    </div>
  );
}

function modelMessages(messages) {
  const turns = [];
  for (let index = messages.length - 3, size = messages.at(-1).content.length; index >= 0; index -= 2) {
    const [user, answer] = messages.slice(index, index + 2);
    if (!answer?.content || answer.error) continue;
    size += user.content.length + answer.content.length;
    if (size > 900000) break;
    turns.unshift({ role: user.role, content: user.content }, { role: answer.role, content: answer.content });
  }
  turns.push({ role: 'user', content: messages.at(-1).content });
  return turns;
}

function downloadChat(chat) {
  const turns = chat.messages.map((message) => {
    const refs = message.sources?.map((source) => '- [' + source.id + '] ' + source.path + ', lines ' + source.startLine + '–' + source.endLine);
    return '## ' + (message.role === 'user' ? 'You' : 'Turon Library') + '\n\n' + message.content
      + (refs?.length ? '\n\n' + refs.join('\n') : '');
  });
  const blob = new Blob(['# ' + chat.title + '\n\n' + turns.join('\n\n') + '\n'], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), {
    href: url, download: (chat.title.replace(/[\\/:*?"<>|]/g, '-').trim().slice(0, 65) || 'conversation') + '.md',
  });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function App() {
  const [chats, setChats] = useState([]);
  const historyWrites = useRef(Promise.resolve());
  const [selectedId, setSelectedId] = useState(null);
  const [ready, setReady] = useState(false);
  const [storageError, setStorageError] = useState('');
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState('');
  const [attachedDocument, setAttachedDocument] = useState(null);
  const [viewedDocument, setViewedDocument] = useState(null);
  const [editing, setEditing] = useState(null);
  const [panel, setPanel] = useState(null);
  const [nameDraft, setNameDraft] = useState('');
  const [savingDialog, setSavingDialog] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [below, setBelow] = useState(false);
  const [mode, setMode] = useState('fast');
  const [live, setLive] = useState(null);
  const [traces, setTraces] = useState(() => new Map());
  const [settings, setSettings] = useState(defaults);
  const [status, setStatus] = useState({ checking: true, connected: false });
  const [library, setLibrary] = useState({ documents: [], loading: true });
  const request = useRef(null);
  const scrollPositions = useRef(new Map());
  const scroller = useRef(null);
  const scrollContent = useRef(null);
  const textarea = useRef(null);
  const search = useRef(null);

  const selected = chats.find((chat) => chat.id === selectedId);
  const streaming = live?.chatId === selectedId ? live : null;
  const pendingReply = streaming?.pendingChange;
  const trace = traces.get(selectedId);
  const messages = selected?.messages ?? [];
  const hasConversation = !!messages.length || !!streaming;
  const reported = status.model === settings.model ? status.maximum : undefined;
  const maximum = reported ?? (settings.model === MODEL ? MAX_CONTEXT : FALLBACK_CONTEXT);
  const context = typeof settings.context === 'number' ? Math.min(maximum, settings.context) : maximum;
  const automaticContext = settings.context === DEFAULT_CONTEXT;
  const shared = settings.shared;
  const SettingsControl = shared ? 'span' : 'button';
  const openSettings = shared ? undefined : () => setPanel({ type: 'settings' });
  const queryText = query.trim().toLocaleLowerCase();
  const matchingChats = chats.filter((chat) => !queryText || [chat.title, ...chat.messages.map(({ content }) => content)].some(
    (value) => value.toLocaleLowerCase().includes(queryText),
  ));

  const checkConnection = useCallback(async () => {
    setStatus((state) => ({ ...state, checking: true }));
    try {
      setStatus({ ...await api('/api/status'), checking: false });
    } catch (error) {
      setStatus({ connected: false, checking: false, error: error.message });
    }
  }, []);

  const refreshLibrary = useCallback(async (action) => {
    if (action !== 'poll') setLibrary((state) => ({ ...state, loading: true }));
    try {
      const result = ['retry', 'repair'].includes(action) ? await api('/api/library/' + action, { method: 'POST' }) : await api('/api/library');
      setLibrary({ ...result, loading: false });
      return result;
    } catch (error) {
      setLibrary((state) => ({ ...state, loading: false, error: error.message }));
    }
  }, []);

  useEffect(() => {
    const timer = setInterval(() => refreshLibrary('poll'), panel?.type === 'library' ? 2500 : 20000);
    return () => clearInterval(timer);
  }, [panel?.type, refreshLibrary]);

  useEffect(() => {
    loadHistory().catch(async (error) => {
      setStorageError('Could not load the local chat file. ' + error.message + ' Showing the browser backup.');
      return browserHistory();
    }).then((saved) => {
      setChats(saved);
      try {
        const lastId = sessionStorage.getItem('turon-active-chat');
        if (saved.some(({ id }) => id === lastId)) setSelectedId(lastId);
      } catch {
        // Chat history is independent of optional session selection.
      }
    }).finally(() => setReady(true));
    api('/api/settings').then(setSettings).catch((error) => setStatus((state) => ({ ...state, error: error.message })));
    checkConnection();
    refreshLibrary();
  }, [checkConnection, refreshLibrary]);

  useEffect(() => {
    if (ready) {
      try {
        sessionStorage.setItem('turon-active-chat', selectedId ?? '');
      } catch {
        // Session selection is optional when browser storage is restricted.
      }
    }
  }, [ready, selectedId]);

  useEffect(() => {
    function keyboard(event) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !panel) {
        event.preventDefault();
        setSidebarOpen(true);
        requestAnimationFrame(() => search.current?.focus());
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [panel]);

  useLayoutEffect(() => {
    const viewport = scroller.current;
    viewport.scrollTop = scrollPositions.current.get(selectedId) ?? 0;
    function measure() {
      setBelow(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 36);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(scrollContent.current);
    viewport.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', measure);
    };
  }, [selectedId]);

  useLayoutEffect(() => {
    const element = textarea.current;
    element.style.height = '0px';
    element.style.height = Math.min(element.scrollHeight, 172) + 'px';
  }, [draft]);

  function commit(change) {
    const result = historyWrites.current.then(async () => {
      try {
        setChats(await saveHistory(change));
        setStorageError('');
        return true;
      } catch (error) {
        setStorageError(error.message);
        return false;
      }
    });
    historyWrites.current = result;
    return result;
  }

  function chooseChat(id) {
    setSelectedId(id);
    setDraft('');
    setAttachedDocument(null);
    setViewedDocument(null);
    setEditing(null);
    setSidebarOpen(false);
  }

  function newChat() {
    chooseChat(null);
    if (!sidebarOpen) textarea.current.focus({ preventScroll: true });
  }

  const showSource = useCallback((source) => setPanel({ type: 'source', source }), []);
  const closePanel = useCallback(() => setPanel(null), []);

  function showLibrary() {
    setSidebarOpen(false);
    setPanel({ type: 'library' });
    refreshLibrary();
  }

  function askAboutDocument(path) {
    setAttachedDocument(path);
    setDraft((current) => current.trim() ? current : 'What is this document about?');
    closePanel();
    requestAnimationFrame(() => textarea.current.focus({ preventScroll: true }));
  }

  async function generate(chat, nextMessages, onStarted) {
    if (request.current || live) return;
    const controller = new AbortController();
    request.current = controller;
    const started = { ...chat, messages: nextMessages };
    const reply = { id: crypto.randomUUID(), role: 'assistant', content: '', sources: [] };
    const trace = { startedAt: performance.now(), entries: [], thinking: '' };
    let frame;
    let waitTimer;
    let finishing = false;
    const watchForReply = () => {
      clearTimeout(waitTimer);
      waitTimer = setTimeout(() => {
        controller.abort(new DOMException('The browser stopped receiving updates from the app server. You can retry the reply.', 'TimeoutError'));
      }, 105000);
    };
    const log = (stage, detail, serverMs) => {
      trace.entries.push({ stage, detail, serverMs, atMs: performance.now() - trace.startedAt });
    };
    const publishTrace = () => {
      const snapshot = { ...trace, entries: [...trace.entries] };
      setTraces((current) => new Map(current).set(chat.id, snapshot));
    };
    const publish = () => {
      frame = undefined;
      publishTrace();
      setLive({ chatId: chat.id, message: { ...reply }, finishing });
    };
    const finish = (stage) => {
      log(stage);
      trace.endedAt = performance.now();
      publishTrace();
    };
    log('Saving the question to chat history');
    setSelectedId(chat.id);
    publish();

    const previousMessageId = chat.messages ? chat.messages.at(-1)?.id ?? '' : null;
    if (!await commit({ action: 'save', chat: started, previousMessageId })) {
      finish('Could not save the question');
      setLive(null);
      request.current = null;
      return;
    }
    onStarted?.();

    try {
      controller.signal.throwIfAborted();
      log('Sending the chat request to the app server');
      publish();
      const previous = nextMessages.findLast((message) => message.role === 'assistant' && !message.error && (message.document || message.sources?.length));
      const previousDocuments = previous?.document ? [previous.document] : previous?.sources?.map(({ path }) => path);
      watchForReply();
      const response = await fetch('/api/chat', {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: modelMessages(nextMessages), mode,
          documentPath: nextMessages.at(-1).document,
          previousDocuments: viewedDocument ? [viewedDocument] : previousDocuments,
        }),
      });
      if (!response.ok) throw new Error((await response.json()).error || 'Could not start the reply.');
      let completed = false;
      for await (const event of readNdjson(response.body)) {
        watchForReply();
        if (event.type === 'heartbeat') continue;
        if (event.type === 'error') throw new Error(event.error);
        if (event.type === 'progress') log(event.stage, event.detail, event.serverMs);
        if (event.type === 'library') setLibrary((state) => ({ ...state, count: event.documents }));
        if (event.type === 'document') reply.document = event.path;
        if (event.type === 'document-choices') reply.documentChoices = event.paths;
        if (event.type === 'sources') reply.sources = event.sources;
        if (event.type === 'thinking') trace.thinking += event.text;
        if (event.type === 'delta') reply.content += event.text;
        if (event.type === 'done') {
          reply.reason = event.reason;
          trace.metrics = event.metrics;
          if (event.reason !== 'clarification') log('Ollama finished generating', event.reason ? { reason: event.reason } : undefined);
          completed = true;
          break;
        }
        frame ??= requestAnimationFrame(publish);
      }
      if (!completed) throw new Error('The reply ended early. You can retry the question.');
      if (!reply.content.trim()) throw new Error('Ollama returned no answer. Try again or select a lower reasoning effort.');
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason?.name !== 'TimeoutError') {
        reply.stopped = true;
        log('Generation stopped');
      } else {
        reply.error = controller.signal.reason?.message ?? error.message;
        trace.error = reply.error;
        log('Reply failed');
      }
    } finally {
      clearTimeout(waitTimer);
      if (frame !== undefined) cancelAnimationFrame(frame);
      finishing = true;
      reply.sources = citedSources(reply.content, reply.sources);
      const change = {
        action: 'save', chat: { ...started, messages: [...nextMessages, reply] },
        previousMessageId: nextMessages.at(-1).id,
      };
      log('Saving the reply to chat history');
      publish();
      if (await commit(change)) {
        finish(reply.stopped ? 'Stopped reply saved' : reply.error ? 'Error saved to chat history' : 'Reply saved');
        setLive(null);
      } else {
        finish('Could not save the reply');
        setLive({ chatId: chat.id, message: reply, pendingChange: change });
      }
      request.current = null;
    }
  }

  function send(event) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !ready || request.current || live) return;
    const title = content.replace(/\s+/g, ' ');
    const chat = selected ?? { id: crypto.randomUUID(), title: title.length > 54 ? title.slice(0, 54).trimEnd() + '…' : title };
    const base = editing ? messages.slice(0, messages.findIndex(({ id }) => id === editing)) : messages;
    const retained = base.at(-1)?.role === 'user' ? base.slice(0, -1) : base;
    const question = { id: crypto.randomUUID(), role: 'user', content };
    if (attachedDocument) question.document = attachedDocument;
    generate(chat, [...retained, question], () => {
      setDraft('');
      setAttachedDocument(null);
      setViewedDocument(null);
      setEditing(null);
    });
  }

  const edit = useCallback((message) => {
    setEditing(message.id);
    setDraft(message.content);
    setAttachedDocument(message.document ?? null);
    textarea.current.focus({ preventScroll: true });
  }, []);

  function retry() {
    if (selected) generate(selected, messages.at(-1)?.role === 'user' ? messages : messages.slice(0, -1));
  }

  function chooseDocument(path) {
    const question = messages.at(-2);
    if (!selected || question?.role !== 'user' || messages.at(-1)?.reason !== 'clarification') return;
    generate(selected, [...messages.slice(0, -2), { ...question, id: crypto.randomUUID(), document: path }]);
  }

  async function saveReply() {
    if (streaming?.saving || !pendingReply) return;
    setLive({ ...streaming, saving: true });
    const saved = await commit(pendingReply);
    if (trace) {
      const endedAt = performance.now();
      const stage = saved ? 'Reply saved' : 'Could not save the reply';
      const entry = { stage, atMs: endedAt - trace.startedAt };
      setTraces((current) => new Map(current).set(streaming.chatId, { ...trace, endedAt, entries: [...trace.entries, entry] }));
    }
    setLive(saved ? null : { ...streaming, saving: false });
  }

  function prompt(value) {
    setDraft(value);
    textarea.current.focus({ preventScroll: true });
  }

  async function rename(event) {
    event.preventDefault();
    const title = nameDraft.trim();
    if (!title || !selected || savingDialog) return;
    setSavingDialog(true);
    if (await commit({ action: 'rename', id: selectedId, title })) closePanel();
    setSavingDialog(false);
  }

  async function deleteChat() {
    if (!selected || savingDialog) return;
    setSavingDialog(true);
    if (await commit({ action: 'delete', id: selectedId })) {
      scrollPositions.current.delete(selectedId);
      setTraces((current) => {
        const next = new Map(current);
        next.delete(selectedId);
        return next;
      });
      chooseChat(null);
      closePanel();
    }
    setSavingDialog(false);
  }

  return (
    <div className="workspace">
      {sidebarOpen && <button className="sidebar-overlay" aria-label="Close sidebar" onClick={() => setSidebarOpen(false)} />}
      <aside className={'sidebar' + (sidebarOpen ? ' sidebar-open' : '')} aria-label="Conversations">
        <div className="brand">
          <div className="brand-mark"><LibraryBig size={21} aria-hidden="true" /></div>
          <div><span className="brand-name">Turon Library</span><span className="brand-subtitle">Document chat</span></div>
          <IconButton icon={X} label="Close sidebar" className="mobile-close" onClick={() => setSidebarOpen(false)} />
        </div>
        <button type="button" className="new-chat" onClick={newChat}><Plus size={18} aria-hidden="true" /> New chat</button>
        <div className="search-field">
          <Search size={16} aria-hidden="true" />
          <input ref={search} placeholder="Search chats" aria-label="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} />
          {query ? <IconButton icon={X} label="Clear search" onClick={() => setQuery('')} /> : <kbd><Command size={11} aria-hidden="true" />K</kbd>}
        </div>
        <button type="button" className="sidebar-link library-link" onClick={showLibrary}>
          <LibraryBig size={17} aria-hidden="true" /> <span>Document library</span>
          <span className="side-count">{library.count ?? library.documents.length}</span>
        </button>
        <div className="history">
          <h2>Conversations</h2>
          {!matchingChats.length && <p className="history-empty">{!ready ? 'Loading chats…' : queryText ? 'No matching chats' : 'Your chats will appear here.'}</p>}
          <nav aria-label="Chat history">
            {matchingChats.map((chat) => (
              <button type="button" key={chat.id} className={'history-chat' + (chat.id === selectedId ? ' selected' : '')} aria-current={chat.id === selectedId ? 'page' : undefined} title={chat.title} onClick={() => chooseChat(chat.id)}>
                <MessageSquare size={15} aria-hidden="true" /><span>{chat.title}</span>
                {live?.chatId === chat.id && !live.pendingChange && <span className="running-dot" aria-label="Generating" />}
              </button>
            ))}
          </nav>
        </div>
        {!shared && (
          <div className="sidebar-footer">
            <button type="button" className="sidebar-link" onClick={() => { setSidebarOpen(false); openSettings(); }}>
              <Settings2 size={17} aria-hidden="true" /><span>Settings</span><ChevronRight size={15} aria-hidden="true" />
            </button>
          </div>
        )}
      </aside>

      <main className="main">
        <header className="topbar">
          <IconButton icon={Menu} label="Open sidebar" className="mobile-menu" onClick={() => setSidebarOpen(true)} />
          <div className="top-title"><MessageSquare size={17} aria-hidden="true" /><span>{selected?.title ?? 'New conversation'}</span></div>
          {selected && <IconButton icon={MoreHorizontal} label="Conversation options" onClick={() => setPanel({ type: 'options' })} />}
          <div className="top-actions">
            <button type="button" className="top-library" onClick={showLibrary}><Files size={16} aria-hidden="true" /><span>Library</span></button>
            <button type="button" className="top-logs" aria-label="Logs" title="Logs" onClick={() => setPanel({ type: 'logs' })}><Terminal size={16} aria-hidden="true" /><span>Logs</span></button>
            <SettingsControl type={shared ? undefined : 'button'} className="connection-badge" title={status.error ?? (shared ? undefined : 'Ollama connection settings')} onClick={openSettings}>
              <i className={'status-dot ' + (status.connected ? 'online' : '')} />
              <span>{status.checking ? 'Connecting…' : status.connected ? 'Ollama connected' : 'Ollama offline'}</span>
            </SettingsControl>
          </div>
        </header>
        <div className="main-body">
          <div ref={scroller} className="scroll-view" onScroll={(event) => scrollPositions.current.set(selectedId, event.currentTarget.scrollTop)}>
            <div ref={scrollContent} className={hasConversation ? 'scroll-content' : 'scroll-content empty-view'}>
              {!hasConversation ? <Welcome onPrompt={prompt} /> : (
                <div className="transcript">
                  {messages.map((message, index) => (
                    <Message key={message.id} message={message} onEdit={edit} onRetry={retry} onSource={showSource} onChooseDocument={chooseDocument}
                      editable={!live && index >= messages.length - 2} retryable={!live && index === messages.length - 1} />
                  ))}
                  {streaming && <Message message={streaming.message} live={!pendingReply} progress={trace} onSource={showSource} />}
                  {pendingReply && (
                    <div className="reply-actions">
                      <button type="button" className="secondary-button" onClick={saveReply} disabled={streaming.saving}>Retry saving reply</button>
                      <button type="button" className="text-button" onClick={() => { setLive(null); setStorageError(''); }} disabled={streaming.saving}>Discard unsaved reply</button>
                    </div>
                  )}
                  {!live && messages.at(-1)?.role === 'user' && <button type="button" className="secondary-button resume" onClick={retry}>Retry answer</button>}
                </div>
              )}
            </div>
          </div>
          <div className="composer-area">
            {below && hasConversation && <button type="button" className="jump-button" onClick={() => scroller.current.scrollTo({ top: scroller.current.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })}><ArrowDown size={15} aria-hidden="true" /> Go to bottom</button>}
            {storageError && <p className="storage-notice" role="alert">{storageError}</p>}
            <form className="composer" onSubmit={send}>
              {editing && <div className="editing-row">Editing message <IconButton icon={X} label="Cancel edit" onClick={() => { setEditing(null); setDraft(''); setAttachedDocument(null); }} /></div>}
              {attachedDocument && (
                <div className="attached-document">
                  <Files size={15} aria-hidden="true" /><span title={attachedDocument}>{attachedDocument}</span>
                  <IconButton icon={X} label="Remove document from question" onClick={() => setAttachedDocument(null)} />
                </div>
              )}
              <textarea
                ref={textarea} rows={1} aria-label="Message"
                placeholder="Ask a question…"
                value={draft} onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form.requestSubmit();
                  }
                }}
              />
              <div className="composer-toolbar">
                <SettingsControl type={shared ? undefined : 'button'} className="model-chip" onClick={openSettings} title={context.toLocaleString() + (automaticContext ? ' token context limit' : ' token context window')}>
                  <Cpu size={15} aria-hidden="true" />
                  <span className="model-chip-name">{settings.model}</span>
                  <span className="model-chip-context">{automaticContext ? 'Auto context' : Math.round(context / 1024) + 'K context'}</span>
                </SettingsControl>
                <select className="review-mode" aria-label="Review mode" title={mode === 'deep' ? 'Review all original text before answering' : 'Let the model investigate the local index and open original text'}
                  value={mode} disabled={!!live} onChange={event => setMode(event.target.value)}>
                  <option value="fast">Fast</option>
                  <option value="deep">Deep review</option>
                </select>
                {streaming && !pendingReply && !streaming.finishing
                  ? <IconButton icon={Square} label="Stop generation" className="send-button stop-button" onClick={() => request.current?.abort()} />
                  : <button type="submit" className="send-button" aria-label="Send message" title={live?.pendingChange ? 'Save or discard the unsaved reply first' : live ? 'Another chat is generating' : 'Send message'} disabled={!draft.trim() || !!live || !ready}><ArrowUp size={19} aria-hidden="true" /></button>}
              </div>
            </form>
            <div className="composer-caption"><span>{mode === 'deep' ? 'Reviews all text in scope.' : 'Checks answers against original text.'}</span><span><kbd>Shift</kbd> + <kbd>Enter</kbd> for a new line</span></div>
          </div>
        </div>
      </main>

      {!shared && panel?.type === 'settings' && <SettingsPanel value={settings} status={status} close={closePanel} checkConnection={checkConnection} onSave={(saved) => { setSettings(saved); checkConnection(); refreshLibrary('retry'); }} />}
      {panel?.type === 'logs' && <LogsPanel shared={shared} initialAnalysis={panel.analysis ?? !trace} trace={trace} close={closePanel} />}
      {panel?.type === 'library' && <LibraryPanel showLogs={() => setPanel({ type: 'logs', analysis: true })} library={library} shared={shared} close={closePanel} refresh={refreshLibrary} onPreview={setViewedDocument} onAsk={askAboutDocument} />}
      {panel?.type === 'source' && <SourcePanel source={panel.source} close={closePanel} />}
      {panel?.type === 'options' && selected && (
        <Dialog title="Conversation options" close={closePanel}>
          <div className="option-list">
            <button type="button" className="option" onClick={() => { setNameDraft(selected.title); setPanel({ type: 'rename' }); }}><PencilLine size={17} /> Rename chat</button>
            <button type="button" className="option" onClick={() => { downloadChat(selected); closePanel(); }}><Download size={17} /> Export Markdown</button>
            <button type="button" className="option danger-text" disabled={!!streaming} onClick={() => setPanel({ type: 'delete' })}><Trash2 size={17} /> Delete chat</button>
          </div>
        </Dialog>
      )}
      {panel?.type === 'rename' && selected && (
        <Dialog key="rename" title="Rename chat" close={closePanel}>
          <form className="settings-form" onSubmit={rename}>
            <label>Chat name<input autoFocus value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} maxLength={140} required /></label>
            {storageError && <p className="message-error" role="alert">{storageError}</p>}
            <footer className="dialog-actions"><button type="button" className="secondary-button" onClick={closePanel}>Cancel</button><button className="primary-button" disabled={savingDialog}>Save name</button></footer>
          </form>
        </Dialog>
      )}
      {panel?.type === 'delete' && selected && (
        <Dialog key="delete" title="Delete chat?" close={closePanel}>
          <p className="delete-copy">“{selected.title}” will be removed from your saved chat history.</p>
          {storageError && <p className="message-error" role="alert">{storageError}</p>}
          <footer className="dialog-actions"><button type="button" className="secondary-button" onClick={closePanel}>Cancel</button><button type="button" className="danger-button" disabled={savingDialog} onClick={deleteChat}>Delete chat</button></footer>
        </Dialog>
      )}
    </div>
  );
}
