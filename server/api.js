import { cyrillic, latin, quality } from './uzbek.js';
import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { Readable } from 'node:stream';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { EMBEDDING_MODEL, CONTEXT_OPTIONS, DEFAULT_CONTEXT, DEFAULT_ENDPOINT, FALLBACK_CONTEXT, FULL_CONTEXT, MAX_CONTEXT, MODEL, REASONING_OPTIONS } from '../shared/ollama.js';
import { readNdjson } from '../shared/ndjson.js';
import { createKnowledge } from './knowledge.js';
import { catalog, investigate, verifyAnswer } from './investigate.js';
import { prepareChat, tokenCount } from './context.js';
import { resolveDocuments } from './document-scope.js';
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

const ollamaStartupMs = 300_000;
const ollamaIdleMs = 90_000;

class OllamaIdleError extends Error { code = 'TIMEOUT'; }

function validateSettings({ endpoint, context, reasoning, model = MODEL } = {}) {
  let url;
  try {
    url = new URL(String(endpoint).trim());
  } catch {
    throw new Error('Enter a complete Ollama server address, starting with http:// or https://.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP or HTTPS address without credentials, a query, or a fragment.');
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Only local Ollama addresses are supported. Use http://127.0.0.1:11434 on this Mac.');
  }
  const contextMode = context === 'max' ? FULL_CONTEXT : context;
  if (![DEFAULT_CONTEXT, FULL_CONTEXT, ...CONTEXT_OPTIONS].includes(contextMode)) throw new Error('Select a supported context size.');
  if (!REASONING_OPTIONS.includes(reasoning)) throw new Error('Select a supported reasoning level.');
  if (typeof model !== 'string' || !model.trim()) throw new Error('Select an Ollama model.');
  model = model.trim();
  if (isCloudModel({}, model)) throw new Error('Choose a model installed locally in Ollama.');
  return { endpoint: url.href.replace(/\/+$/, ''), context: contextMode, reasoning, model };
}

export function createSettings(root) {
  const directory = join(root, '.turon');
  const path = join(directory, 'settings.json');
  return {
    async get() {
      try {
        const saved = JSON.parse(await readFile(path, 'utf8'));
        // Previously saved LAN addresses must never receive background document data.
        if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(saved.endpoint).hostname)) saved.endpoint = DEFAULT_ENDPOINT;
        return validateSettings(saved);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return validateSettings({ endpoint: process.env.OLLAMA_BASE_URL || DEFAULT_ENDPOINT, context: DEFAULT_CONTEXT, reasoning: 'medium' });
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

function requestLoopback(url, options, body) {
  const request = url.protocol === 'https:' ? requestHttps : requestHttp;
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { ...options, agent: false, autoSelectFamily: true }, (incoming) => {
      const status = incoming.statusCode;
      if (status < 200 || status > 599) {
        incoming.resume();
        reject(new Error('Unexpected HTTP status ' + status));
        return;
      }
      const empty = [204, 205, 304].includes(status);
      if (empty) incoming.resume();
      resolve(new Response(empty ? null : Readable.toWeb(incoming), { status }));
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

async function ollamaRequest(settings, path, signal, data) {
  const url = new URL(settings.endpoint + path);
  const body = JSON.stringify(data);
  const options = {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
    signal,
  };
  let response;
  try {
    // The app and Ollama commonly run on the same Mac, even for public visitors.
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Local Ollama required.');
    response = await requestLoopback(url, options, body);
  } catch (error) {
    if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason;
    const cause = error.cause ?? error;
    if (signal.aborted || cause.code === 'UND_ERR_HEADERS_TIMEOUT') {
      throw new OllamaIdleError('Ollama timed out while waiting for ' + path + ' to respond.');
    }
    const detail = cause.code ? ' (' + cause.code + ')' : '';
    throw new Error('Could not reach Ollama at ' + settings.endpoint + path + detail + '. Check that Ollama is running on the app server and verify the address in Settings.');
  }

  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    if (path === '/api/show' && response.status === 404) {
      if (data.model === EMBEDDING_MODEL) throw Object.assign(new Error('Semantic model missing. Run ollama pull ' + EMBEDDING_MODEL + ' on this Mac.'), { httpStatus: 404 });
      throw Object.assign(new Error('Ollama is reachable, but ' + settings.model + ' was not found. Install it or choose a different model in Settings.'), { httpStatus: 404 });
    }
    throw Object.assign(new Error(detail.error || 'Ollama returned HTTP ' + response.status + '.'), { httpStatus: response.status });
  }
  return response;
}

function isCloudModel(entry, name) {
  return Boolean(entry.remote_host || entry.remote_model || /(?:[:-]cloud)(?::latest)?$/i.test(name));
}

function canChat({ capabilities }) {
  return !Array.isArray(capabilities) || !capabilities.length || capabilities.includes('completion');
}

async function installedModels(settings, signal) {
  const response = await ollamaRequest(settings, '/api/tags', signal);
  const { models } = await response.json();
  if (!Array.isArray(models)) throw new Error('The Ollama server did not return an installed model list.');
  const names = new Set();
  for (const entry of models) {
    const name = entry?.name || entry?.model;
    if (typeof name === 'string' && name && !isCloudModel(entry, name) && canChat(entry) && !name.startsWith('qwen3-embedding:')) names.add(name);
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}

async function modelDetails(settings, signal) {
  const response = await ollamaRequest(settings, '/api/show', signal, { model: settings.model });
  const entry = await response.json();
  if (isCloudModel(entry, settings.model)) throw new Error('Choose a model installed locally in Ollama.');
  if (!canChat(entry)) throw new Error(settings.model + ' does not support chat. Choose a chat model in Settings.');
  const { model_info: info, details, thinking } = entry;
  const architecture = info?.['general.architecture'] ?? details?.family;
  const gptOss = architecture === 'gptoss' || settings.model === MODEL;
  const reported = info?.[architecture + '.context_length'];
  const maximum = Number.isSafeInteger(reported) && reported >= 2048 ? reported : gptOss ? MAX_CONTEXT : FALLBACK_CONTEXT;
  const reasoningLevels = Array.isArray(thinking?.values)
    ? REASONING_OPTIONS.filter((level) => thinking.values.includes(level))
    : gptOss ? REASONING_OPTIONS : [];
  const parameters = info?.['general.parameter_count'];
  const compact = /^qwen2\.5:0\.5b(?:-|$)/i.test(settings.model)
    || (architecture === 'qwen2' && Number.isSafeInteger(parameters) && parameters > 0 && parameters <= 600_000_000);
  return { model: settings.model, maximum, reasoningLevels, compact };
}

async function runningModel(settings, signal) {
  try {
    const check = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
    const response = await ollamaRequest(settings, '/api/ps', check);
    const { models } = await response.json();
    const model = models.find(({ name, model }) => name === settings.model || model === settings.model);
    if (!model) return { modelState: 'not loaded' };
    const loadedContext = model.context_length;
    return { modelState: 'loaded', loadedContext: Number.isSafeInteger(loadedContext) && loadedContext > 0 ? loadedContext : undefined };
  } catch {
    // /api/ps is optional. A proxy or older server may only expose show and chat.
    return { modelState: 'unknown' };
  }
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length % 2 !== 1 || messages.some((message, index) => (
    message?.role !== (index % 2 === 0 ? 'user' : 'assistant') || typeof message.content !== 'string' || !message.content.trim()
  ))) {
    throw new Error('Send a conversation ending with a user question.');
  }
  return messages.map(({ role, content }) => ({ role, content }));
}

function chatMetrics(chunk) {
  const milliseconds = (value) => Number.isFinite(value) ? value / 1e6 : undefined;
  return {
    totalMs: milliseconds(chunk.total_duration),
    loadMs: milliseconds(chunk.load_duration),
    promptMs: milliseconds(chunk.prompt_eval_duration),
    generationMs: milliseconds(chunk.eval_duration),
    promptTokens: chunk.prompt_eval_count,
    cachedTokens: chunk.prompt_eval_cached_count,
    generatedTokens: chunk.eval_count,
  };
}

const noop = async () => {};
const bounded = (signal, ms = 7000) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);

async function checkEmbedding(settings, signal) {
  const response = await ollamaRequest(settings, '/api/show', bounded(signal), { model: EMBEDDING_MODEL });
  const entry = await response.json();
  if (isCloudModel(entry, EMBEDDING_MODEL) || (entry.capabilities && !entry.capabilities.includes('embedding'))) {
    throw new Error('Use a local embedding model.');
  }
}

async function embed(settings, input, signal) {
  const response = await ollamaRequest(settings, '/api/embed', bounded(signal, 75000), {
    model: EMBEDDING_MODEL, input, truncate: false, options: { num_ctx: 8192 },
  });
  const { embeddings } = await response.json();
  if (!Array.isArray(embeddings) || embeddings.length !== input.length || embeddings.some(v =>
    !Array.isArray(v) || !v.length || v.length !== embeddings[0].length || !v.every(Number.isFinite))) {
    throw new Error('Invalid local embeddings.');
  }
  return embeddings;
}

class ReadingError extends Error {}

async function structured(settings, prepared, io, format, reasoning) {
  const { content, chunk } = await runOllama(settings, prepared, io, { reasoning, format });
  if (!format && chunk.done_reason !== 'length' && content.trim()) return { summary: content.trim() };
  try {
    if (!format) throw new Error();
    const result = JSON.parse(content);
    if (!result || typeof result !== 'object') throw new Error();
    return result;
  } catch {
    const error = new ReadingError(chunk.done_reason === 'length'
      ? 'The model reached its reading limit. Try a larger context or lower reasoning.'
      : 'The model returned an invalid reading decision. Retry or select a different local model.');
    error.code = content.trim() ? 'INVALID' : 'EMPTY';
    if (chunk.done_reason === 'length') {
      error.code = 'OUTPUT_LIMIT';
      error.partial = content;
    }
    throw error;
  }
}

function indexClient() {
  return {
    checkEmbedding, embed,
    async inspect(settings, signal) {
      const { maximum, reasoningLevels } = await modelDetails(settings, bounded(signal));
      // Chat settings do not restrict offline analysis.
      return { context: maximum, high: reasoningLevels.at(-1), reasoningLevels };
    },
    infer: settings => async (prepared, format, reasoning, disconnected) => {
      try {
        return await structured(settings, prepared, { disconnected, emit: noop, progress: noop }, format, reasoning);
      } catch (error) {
        if (/input.*too long|exceeds.*context|context (?:length|window).*exceeded/i.test(error.message)) error.code = 'CONTEXT';
        throw error;
      }
    },
  };
}


async function streamChat(req, res, settingsStore, library, knowledge, disconnected) {
  const started = performance.now();
  const { messages: input, documentPath, previousDocuments, mode } = (await readJson(req)) ?? {};
  const messages = validateMessages(input);
  if (mode !== undefined && !['fast', 'deep'].includes(mode)) throw new Error('Invalid review mode.');
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
  });
  const emit = async (event) => {
    disconnected.throwIfAborted();
    if (!res.write(JSON.stringify(event) + '\n')) await once(res, 'drain', { signal: disconnected });
  };
  const progress = (stage, detail) => emit({
    type: 'progress', stage, detail, serverMs: Math.round(performance.now() - started),
  });

  await progress('Loading app settings');
  const settings = await settingsStore.get();
  await progress('Scanning the document library');
  const { documents, skipped } = await library.refresh();
  knowledge.sync(documents, settings, false, skipped);
  await emit({ type: 'library', documents: documents.length });
  const scope = resolveDocuments(documents, messages.at(-1).content, { documentPath, previousDocuments });
  if (scope.choices) {
    await progress('Waiting for the user to choose a document');
    await emit({ type: 'document-choices', paths: scope.choices.slice(0, 8).map(({ path }) => path) });
    await emit({
      type: 'delta',
      text: scope.unavailable
        ? 'That file is missing or has no readable text. Choose another file from the library.'
        : 'Which document do you mean? Choose a file below or give me part of its name.',
    });
    await emit({ type: 'done', reason: 'clarification' });
    res.end();
    return;
  }
  const document = scope.document;
  const readable = document && (documentPath || !mode) ? [document] : documents.filter(({ text }) => text.trim());
  if (document && !documentPath && mode) {
    messages.at(-1).content += '\nReferenced document: ' + JSON.stringify(document.path);
  }
  if (document) {
    await progress('Identified the document', { document: document.path });
    await emit({ type: 'document', path: document.path });
  }
  await progress('Checking the model in Ollama', {
    model: settings.model, documents: readable.length, unreadable: skipped.length,
  });
  const [{ maximum, reasoningLevels, compact }, running] = await Promise.all([
    modelDetails(settings, AbortSignal.any([disconnected, AbortSignal.timeout(7000)])),
    runningModel(settings, disconnected),
  ]);
  const reasoning = reasoningLevels.includes(settings.reasoning) ? settings.reasoning : undefined;
  const limit = typeof settings.context === 'number' ? Math.min(maximum, settings.context) : maximum;
  await progress('Preparing the prompt', { ...running, contextLimit: limit, reasoning });
  await yieldToEventLoop();
  disconnected.throwIfAborted();
  const io = { disconnected, emit, progress };
  const high = reasoningLevels.includes('high') ? 'high' : reasoning;
  const deep = mode === 'deep';
  const context = settings.context === DEFAULT_CONTEXT ? Math.min(limit, compact ? 4096 : 16384) : limit;
  const request = async (stage, prepared, format, complex) => {
    const effort = complex || deep ? high : reasoning;
    await progress(stage, { promptTokens: prepared.promptTokens, reasoning: effort });
    return structured(settings, prepared, io, format, effort);
  };
  const semantic = async query => {
    try {
      await progress('Searching by meaning on this Mac', { model: EMBEDDING_MODEL });
      await checkEmbedding(settings, disconnected);
      const prompts = [query];
      if (cyrillic(query) || latin(query) !== query.toLowerCase()) prompts.push(latin(query));
      return await embed(settings, prompts.map(text => 'Instruct: Retrieve the rules, exceptions and definitions that apply to this Uzbek scenario.\nQuery: ' + text), disconnected);
    } catch {
      disconnected.throwIfAborted();
      await progress('Semantic search unavailable, using the local directory');
    }
  };
  let prepared;
  const research = readable.length && (mode || readable.some(doc => /\.(md|markdown)$/i.test(doc.path) || knowledge.status(doc.path).count));
  if (research && !deep) {
    const { ready, rows } = catalog(readable, knowledge, settings);
    await progress('Opened the local knowledge base', { indexed: ready, pending: readable.length - ready, sections: rows.length });
    if (ready < readable.length) await progress('Including original text for files still being analyzed');
    try {
      const options = { messages, context, request, progress };
      const picked = await investigate({ ...options, rows, semantic, focus: document?.path });
      if (picked) prepared = await verifyAnswer({ ...options, ...picked });
    } catch (error) {
      if (!(error instanceof ReadingError) && !error.message.includes('too long for the selected context')) throw error;
      await progress('Repeating the review with original text', { reason: error.message });
    }
    if (!prepared) await progress('Broadening the investigation to all original text');
  }
  if (!prepared) {
    const plan = prepareChat(messages, readable, limit, {
      adaptive: settings.context === DEFAULT_CONTEXT, compact,
      loadedContext: research ? context : running.loadedContext,
    });
    prepared = plan;
    if (plan.next) {
      while (true) {
        disconnected.throwIfAborted();
        const part = plan.next();
        await progress('Model reviewing a document part', { first: part.first, last: part.last, total: plan.total });
        const decision = await structured(settings, part, io, part.format, deep ? high : reasoning);
        const review = part.accept(decision);
        await progress(review.done ? 'Model finished the review' : 'Model requested the next part', {
          reviewed: review.reviewed, kept: review.kept, total: plan.total,
        });
        if (review.done) break;
      }
      prepared = plan.finish();
    } else if (prepared.sources.length) {
      await progress('Sending the full text in one request', { documents: readable.length, excerpts: prepared.sources.length });
    }
    if (research && prepared.spans?.length) {
      try {
        prepared = await verifyAnswer({ messages, context: prepared.answer.context, request, progress, spans: prepared.spans, exhaustive: true });
      } catch (error) {
        if (!(error instanceof ReadingError) && !error.message.includes('too long for the selected context')) throw error;
        await progress('Separate verification unavailable. Asking the model to check the original text directly', { reason: error.message });
      }
    }
  }

  await progress('Waiting for Ollama’s first output', {
    context: prepared.answer.context,
    promptTokens: prepared.answer.promptTokens,
    excerpts: prepared.sources.length,
    historyTurns: (prepared.answer.messages.length - 2) / 2,
    responseBudget: prepared.answer.outputTokens,
  });
  const { chunk } = await runOllama(settings, prepared.answer, io, { reasoning: deep ? high : reasoning, sources: prepared.sources });
  await emit({ type: 'done', reason: chunk.done_reason, metrics: chatMetrics(chunk) });
  res.end();
}

// Detect a stuck stream without imposing a total generation or time limit.
// The rolling sample is transient and never enters the index or logs.
export function repetitionGuard() {
  let tail = '';
  let untilCheck = 512;
  return text => {
    if (!text) return;
    tail = (tail + text).slice(-8192);
    untilCheck -= text.length;
    if (untilCheck > 0 || tail.length < 4096) return;
    untilCheck = 512;
    for (let size = 1; size <= tail.length / 8; size++) {
      if (tail.at(-1) !== tail.at(-1 - size)) continue;
      if (tail.endsWith(tail.slice(-size).repeat(Math.ceil(4096 / size)))) {
        throw Object.assign(new Error('Ollama repeated the same output. Saved analysis is intact.'), { code: 'REPETITION' });
      }
    }
  };
}

async function runOllama(settings, prepared, { disconnected, emit, progress }, { reasoning, sources, format }) {
  const idle = new AbortController();
  const signal = AbortSignal.any([disconnected, idle.signal]);
  const guard = prepared.outputTokens === -1 ? repetitionGuard() : null;
  const internal = Boolean(format || guard);
  let receivedThinking = false;
  let receivedAnswer = false;
  let content = '';
  // Long originals may take several minutes just to evaluate. Allow for
  // prompt processing before applying the usual silent-server watchdog.
  const promptMs = guard ? (prepared.promptTokens ?? prepared.messages.reduce((sum, msg) => sum + tokenCount(msg.content), 0)) * 50 : 0;
  let timer = setTimeout(() => {
    idle.abort(new OllamaIdleError(guard
      ? 'Ollama did not begin this analysis step. The last checkpoint is saved.'
      : 'Ollama passed the model check, but /api/chat sent no output in 5 minutes. Check the prompt size in Logs and run ollama ps on the host.'));
  }, ollamaStartupMs + promptMs);

  // Keep the browser and any tunnel active during loading and prompt evaluation.
  // Status checks must never extend Ollama's deadline.
  let lastStatus;
  const heartbeat = setInterval(async () => {
    if (signal.aborted) return;
    if (guard) {
      if (!receivedThinking && !receivedAnswer) {
        const status = await runningModel(settings, signal);
        prepared.onStatus?.(status.modelState);
      }
      return;
    }
    if (internal) {
      try {
        await emit({ type: 'heartbeat' });
      } catch (error) {
        idle.abort(error);
      }
      return;
    }
    const status = await runningModel(settings, signal);
    if (signal.aborted || receivedThinking || receivedAnswer) return;
    const stage = status.modelState === 'loaded' ? 'Model loaded, waiting for first output'
      : status.modelState === 'not loaded' ? 'Waiting for Ollama to load the model'
      : 'Waiting for Ollama’s first output';
    try {
      if (stage !== lastStatus) await progress(stage, status);
      else await emit({ type: 'heartbeat' });
      lastStatus = stage;
    } catch (error) {
      idle.abort(error);
    }
  }, 15_000);

  try {
    const upstream = await ollamaRequest(settings, '/api/chat', signal, {
      model: settings.model,
      messages: prepared.messages,
      stream: true,
      think: reasoning,
      format,
      options: { num_ctx: prepared.context, num_predict: prepared.outputTokens, ...(internal ? { temperature: 0 } : {}), ...prepared.options },
    });

    if (!internal) {
      await progress('Ollama opened the stream');
      await emit({ type: 'sources', sources });
    }
    for await (const chunk of readNdjson(upstream.body)) {
      if (chunk.error) throw Object.assign(new Error(chunk.error), { code: 'STREAM_ERROR' });
      if (chunk.message?.thinking || chunk.message?.content) {
        prepared.onTokens?.(chunk.message.thinking, chunk.message.content);
        guard?.(chunk.message.thinking || chunk.message.content);
        if (!receivedThinking && !receivedAnswer) {
          if (!internal) clearInterval(heartbeat);
          clearTimeout(timer);
          timer = setTimeout(() => {
            idle.abort(new OllamaIdleError('Ollama stopped sending output for 90 seconds. You can retry this reply.'));
          }, ollamaIdleMs);
        } else {
          timer.refresh();
        }
      }
      if (chunk.message?.thinking) {
        if (!receivedThinking) {
          receivedThinking = true;
          if (!internal) await progress('Receiving model thinking');
        }
        if (!internal) await emit({ type: 'thinking', text: chunk.message.thinking });
      }
      if (chunk.message?.content) {
        if (!receivedAnswer) {
          receivedAnswer = true;
          if (!internal) await progress('Streaming the answer');
        }
        if (internal) {
          content += chunk.message.content;
          prepared.onContent?.(chunk.message.content);
        }
        else await emit({ type: 'delta', text: chunk.message.content });
      }
      if (chunk.done) {
        prepared.onMetrics?.(chatMetrics(chunk));
        return { chunk, content };
      }
    }
    throw new Error('Ollama closed the stream before completing the reply. You can retry the question.');
  } catch (error) {
    if (idle.signal.aborted) throw idle.signal.reason;
    throw error;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timer);
  }
}

function preview({ path, text, revision, warning }) {
  return { path, text, revision, warning, quality: quality(text, true) };
}

export function createApiHandler(root, sharing) {
  const settings = createSettings(root);
  const localHistory = createHistory(join(root, '.turon'));
  const library = createLibrary(join(root, 'library'));
  const knowledge = createKnowledge(root, indexClient());

  return async (req, res, next) => {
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
      if (route === 'GET /api/analysis' || route === 'GET /api/analysis/diagnostics') {
        if (sharing) return sendJson(res, 403, { error: 'Only the host can access analysis logs.' });
        let report;
        try { report = knowledge.diagnostics(); }
        catch { return sendJson(res, 503, { error: 'Analysis statistics are unavailable.' }); }
        if (route.endsWith('/diagnostics')) {
          res.setHeader('Content-Disposition', 'attachment; filename="turon-diagnostics.json"');
        }
        return sendJson(res, 200, report);
      }
      if (sharing && ['PUT /api/settings', 'GET /api/models'].includes(route)) return sendJson(res, 403, { error: 'Only the host can manage model settings.' });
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
          ? { model: value.model, context: value.context, reasoning: value.reasoning, shared: true }
          : value);
      }
      if (route === 'PUT /api/settings') return sendJson(res, 200, await settings.set(await readJson(req)));
      if (route === 'GET /api/models') {
        const value = await settings.get();
        const models = await installedModels(value, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        return sendJson(res, 200, { models });
      }
      if (route === 'GET /api/status') {
        const value = await settings.get();
        try {
          const { model, maximum, reasoningLevels } = await modelDetails(value, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
          return sendJson(res, 200, { connected: true, model, maximum, reasoningLevels });
        } catch (error) {
          const detail = sharing ? 'Ollama is unavailable on the host Mac.' : error.message;
          return sendJson(res, 200, { connected: false, model: value.model, error: detail });
        }
      }
      if (route === 'GET /api/library' || (!sharing && ['POST /api/library/retry', 'POST /api/library/repair'].includes(route))) {
        const config = await settings.get();
        const { documents, skipped } = await library.refresh();
        knowledge.sync(documents, config, route.endsWith('/retry'), skipped, route.endsWith('/repair'));
        return sendJson(res, 200, {
          root: sharing ? undefined : library.root, backup: sharing ? undefined : knowledge.backup(), replacement: sharing ? undefined : knowledge.replacement(), skipped, embeddings: sharing ? undefined : knowledge.embeddings(),
          documents: documents.map(({ path, size }) => {
            const analysis = knowledge.status(path);
            if (sharing) { delete analysis.error; delete analysis.activity; delete analysis.quality; delete analysis.revision; }
            return { path, size, analysis };
          }),
        });
      }
      if (route === 'PATCH /api/document') {
        if (sharing) return sendJson(res, 403, { error: 'Only the host can correct documents.' });
        const change = await readJson(req);
        const config = await settings.get();
        const edited = await library.correct(url.searchParams.get('file'), change, (before, after, skipped, save) => {
          // Record the original even when the preview was opened before the first library poll.
          knowledge.sync(before, config, false, skipped);
          knowledge.sync(after, config, false, skipped, false, save);
        });
        return sendJson(res, 200, preview(edited));
      }
      if (route === 'GET /api/document') {
        const { documents } = await library.refresh();
        const document = documents.find(({ path }) => path === url.searchParams.get('file'));
        return document
          ? sendJson(res, 200, sharing ? { path: document.path, text: document.text } : preview(document))
          : sendJson(res, 404, { error: 'This document is no longer in the library.' });
      }
      if (route === 'POST /api/chat') {
        knowledge.pause();
        try {
          return await streamChat(req, res, settings, library, knowledge, signal);
        } finally {
          knowledge.resume();
        }
      }
      sendJson(res, 404, { error: 'Unknown API endpoint.' });
    } catch (error) {
      if (signal.aborted || res.writableEnded) return;
      const detail = sharing && !(error instanceof OllamaIdleError)
        ? 'The host app could not complete this request. Try again or contact the host.'
        : error.message;
      if (res.headersSent) res.end(JSON.stringify({ type: 'error', error: detail }) + '\n');
      else sendJson(res, error.status === 409 ? 409 : 400, { error: detail });
    }
  };
}

export function localApi(sharing) {
  function install(server) {
    server.middlewares.use(createApiHandler(server.config.root, sharing));
  }
  return { name: 'turon-local-api', configureServer: install, configurePreviewServer: install };
}
