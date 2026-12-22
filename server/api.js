import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { CONTEXT_OPTIONS, DEFAULT_ENDPOINT, MAX_CONTEXT, MODEL, REASONING_OPTIONS } from '../shared/ollama.js';
import { readNdjson } from '../shared/ndjson.js';
import { prepareChat } from './context.js';
import { createHistory } from './history.js';
import { createLibrary } from './library.js';

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJson(req, maxBytes = 8 * 1024 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new Error('Expected a JSON request.');
  }
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > maxBytes) throw new Error('This request exceeds the maximum size.');
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new Error('Invalid JSON request.');
  }
}

function validateSettings({ endpoint, context, reasoning } = {}) {
  let url;
  try {
    url = new URL(String(endpoint).trim());
  } catch {
    throw new Error('Enter a complete Ollama server address, starting with http:// or https://.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP or HTTPS address without credentials, a query, or a fragment.');
  }
  if (context !== 'max' && !CONTEXT_OPTIONS.includes(context)) throw new Error('Select a supported context size.');
  if (!REASONING_OPTIONS.includes(reasoning)) throw new Error('Select a supported reasoning level.');
  return { endpoint: url.href.replace(/\/+$/, ''), context, reasoning };
}

function createSettings(root) {
  const directory = join(root, '.turon');
  const path = join(directory, 'settings.json');
  return {
    async get() {
      try {
        return validateSettings(JSON.parse(await readFile(path, 'utf8')));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return validateSettings({ endpoint: process.env.OLLAMA_BASE_URL || DEFAULT_ENDPOINT, context: 'max', reasoning: 'low' });
      }
    },
    async set(input) {
      const value = validateSettings(input);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const tempPath = join(directory, randomUUID() + '.tmp');
      await writeFile(tempPath, JSON.stringify(value, null, 2), { mode: 0o600 });
      await rename(tempPath, path);
      return value;
    },
  };
}

async function ollamaPost(settings, path, data, signal) {
  let response;
  try {
    response = await fetch(settings.endpoint + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (signal.aborted && error.name !== 'TimeoutError') throw error;
    throw new Error('Could not reach Ollama at ' + settings.endpoint + '. Check that Ollama is running and verify the address in Settings.');
  }

  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    if (path === '/api/show' && response.status === 404) {
      throw new Error('Ollama is reachable, but ' + MODEL + ' was not found. Check the model on the Ollama Mac.');
    }
    throw new Error(detail.error || 'Ollama returned HTTP ' + response.status + '.');
  }
  return response;
}

async function modelContext(settings, signal) {
  const response = await ollamaPost(settings, '/api/show', { model: MODEL }, signal);
  const { model_info: info, details } = await response.json();
  const architecture = info?.['general.architecture'] ?? details?.family;
  const reported = info?.[architecture + '.context_length'];
  return Number.isSafeInteger(reported) && reported >= 2048 ? reported : MAX_CONTEXT;
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length % 2 !== 1 || messages.some((message, index) => (
    message?.role !== (index % 2 === 0 ? 'user' : 'assistant') || typeof message.content !== 'string' || !message.content.trim()
  ))) {
    throw new Error('Send a conversation ending with a user question.');
  }
  return messages.map(({ role, content }) => ({ role, content }));
}

async function streamChat(req, res, settings, library, disconnected) {
  const { messages: input } = (await readJson(req)) ?? {};
  const messages = validateMessages(input);
  const { documents } = await library.refresh();
  const passages = documents.flatMap((document) => document.passages);

  const begin = () => res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
  });
  const emit = async (event) => {
    disconnected.throwIfAborted();
    if (!res.write(JSON.stringify(event) + '\n')) await once(res, 'drain', { signal: disconnected });
  };

  const maximum = await modelContext(settings, AbortSignal.any([disconnected, AbortSignal.timeout(7000)]));
  const context = settings.context === 'max' ? maximum : Math.min(maximum, settings.context);
  const prepared = prepareChat(messages, passages, context);
  const upstream = await ollamaPost(settings, '/api/chat', {
    model: MODEL,
    messages: prepared.messages,
    stream: true,
    think: settings.reasoning,
    options: { num_ctx: context, num_predict: prepared.outputTokens },
  }, disconnected);

  begin();
  await emit({ type: 'sources', sources: prepared.sources });
  let complete = false;
  for await (const chunk of readNdjson(upstream.body)) {
    if (chunk.error) throw new Error(chunk.error);
    if (chunk.message?.content) await emit({ type: 'delta', text: chunk.message.content });
    if (chunk.done) {
      await emit({ type: 'done', reason: chunk.done_reason, promptTokens: chunk.prompt_eval_count, context });
      complete = true;
      break;
    }
  }
  if (!complete) throw new Error('Ollama closed the stream before completing the reply. You can retry the question.');
  res.end();
}

export function localApi(sharing) {
  function install(server) {
    const root = server.config.root;
    const settings = createSettings(root);
    const localHistory = createHistory(join(root, '.turon'));
    const library = createLibrary(join(root, 'library'));

    server.middlewares.use(async (req, res, next) => {
      const history = sharing ? sharing.authorize(req, res) : localHistory;
      if (!history) return;
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!url.pathname.startsWith('/api/')) return next();

      const host = req.headers.host ?? '';
      const origin = req.headers.origin;
      if (!sharing && (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host) || (origin && origin !== 'http://' + host))) {
        return sendJson(res, 403, { error: 'Open this app through its local address.' });
      }

      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const { signal } = controller;
      try {
        const route = req.method + ' ' + url.pathname;
        if (sharing && route === 'PUT /api/settings') return sendJson(res, 403, { error: 'Only the host can change settings.' });
        if (sharing && route === 'POST /api/history') return sendJson(res, 403, { error: 'Shared chats begin with a new history.' });
        if (route === 'GET /api/history') {
          const chats = await history.get();
          return sendJson(res, 200, { chats: sharing ? chats ?? [] : chats });
        }
        if (route === 'POST /api/history') {
          const { chats } = (await readJson(req, Infinity)) ?? {};
          return sendJson(res, 200, { chats: await history.initialize(chats) });
        }
        if (route === 'PATCH /api/history') {
          const change = await readJson(req, sharing ? 8 * 1024 * 1024 : Infinity);
          if (sharing) await history.initialize([]);
          return sendJson(res, 200, { chats: await history.change(change) });
        }
        if (route === 'GET /api/settings') {
          const value = await settings.get();
          return sendJson(res, 200, sharing
            ? { context: value.context, reasoning: value.reasoning, shared: true }
            : value);
        }
        if (route === 'PUT /api/settings') return sendJson(res, 200, await settings.set(await readJson(req)));
        if (route === 'GET /api/status') {
          const value = await settings.get();
          try {
            const maximum = await modelContext(value, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
            return sendJson(res, 200, { connected: true, maximum });
          } catch (error) {
            const detail = sharing ? 'Ollama is unavailable on the host Mac.' : error.message;
            return sendJson(res, 200, { connected: false, maximum: MAX_CONTEXT, error: detail });
          }
        }
        if (route === 'GET /api/library') {
          const { documents, skipped } = await library.refresh();
          return sendJson(res, 200, {
            root: sharing ? undefined : library.root, skipped,
            documents: documents.map(({ path, size }) => ({ path, size })),
          });
        }
        if (route === 'GET /api/document') {
          const { documents } = await library.refresh();
          const document = documents.find(({ path }) => path === url.searchParams.get('file'));
          return document
            ? sendJson(res, 200, { path: document.path, text: document.text })
            : sendJson(res, 404, { error: 'This document is no longer in the library.' });
        }
        if (route === 'POST /api/chat') return await streamChat(req, res, await settings.get(), library, signal);
        sendJson(res, 404, { error: 'Unknown API endpoint.' });
      } catch (error) {
        if (signal.aborted || res.writableEnded) return;
        const detail = sharing ? 'The host app could not complete this request. Try again or contact the host.' : error.message;
        if (res.headersSent) res.end(JSON.stringify({ type: 'error', error: detail }) + '\n');
        else sendJson(res, 400, { error: detail });
      }
    });
  }
  return { name: 'turon-local-api', configureServer: install, configurePreviewServer: install };
}
