import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localApi } from '../server/api.js';
import { readNdjson } from '../shared/ndjson.js';
import { MODEL } from '../shared/ollama.js';

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return server;
}

async function setup(t, { context = 'auto', loaded = 131072, reasoning = 'low', onChat } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'turon-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests = [];
  const ollama = await listen(t, async (req, res) => {
    if (req.url === '/api/ps' && req.method === 'GET') {
      if (loaded === null) return res.writeHead(404).end();
      return res.end(JSON.stringify({ models: loaded ? [{ name: MODEL, context_length: loaded }] : [] }));
    }
    if (req.url === '/api/show') {
      return res.end(JSON.stringify({ model_info: { 'general.architecture': 'gptoss', 'gptoss.context_length': 131072 } }));
    }
    if (req.url !== '/api/chat') return res.writeHead(404).end();
    let body = '';
    for await (const part of req) body += part;
    requests.push(JSON.parse(body));
    res.setHeader('Content-Type', 'application/x-ndjson');
    if (onChat) return onChat(res);
    res.end('{"message":{"content":"Hello"},"done":true}\n');
  });

  const endpoint = 'http://localhost:' + ollama.address().port;
  await mkdir(join(root, '.turon'));
  await writeFile(join(root, '.turon/settings.json'), JSON.stringify({ endpoint, context, reasoning }));
  let handler;
  localApi().configureServer({ config: { root }, middlewares: { use(fn) { handler = fn; } } });
  const app = await listen(t, handler);
  async function chat({ signal, onEvent, question = 'Hi' } = {}) {
    const response = await fetch('http://127.0.0.1:' + app.address().port + '/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ messages: [{ role: 'user', content: question }] }),
    });
    assert.equal(response.status, 200);
    const events = [];
    for await (const event of readNdjson(response.body)) {
      events.push(event);
      onEvent?.(event);
    }
    return events;
  }
  return { chat, requests, ollama, root };
}

test('a 128K document lookup searches all 151 passages but sends only the best match per file', async (t) => {
  const { chat, root, requests } = await setup(t, { context: 'max', reasoning: 'medium' });
  const folder = join(root, 'library');
  await mkdir(folder);
  // Two 1,000-character lines form one passage. Put a match at the very end.
  for (let file = 1; file <= 8; file++) {
    const lines = Array.from({ length: file === 8 ? 36 : 38 }, (_, i) => {
      const topic = file === 8 && i === 35 ? 'Loan repayment terms.'
        : file === 3 ? 'The bank offers loans.' : 'This document explains savings.';
      return (topic + ' General information.'.repeat(50)).slice(0, 1000);
    });
    await writeFile(join(folder, 'guide-' + file + (file <= 6 ? '.txt' : '.md')), lines.join('\n'));
  }
  const events = await chat({ question: 'which document explains loans' });
  assert.ok(events.some(e => e.detail?.documents === 8 && e.detail.passages === 151));
  const sources = events.find(e => e.type === 'sources').sources;
  assert.deepEqual(sources.map(s => s.path).sort(), ['guide-3.txt', 'guide-8.md']);
  assert.match(requests[0].messages.at(-1).content, /Loan repayment terms/);
  assert.doesNotMatch(requests[0].messages.at(-1).content, /guide-[124567]\./);
  assert.ok(events.find(e => e.detail?.context).detail.promptTokens < 3500);
  assert.equal(requests[0].options.num_ctx, 131072);
  assert.equal(requests[0].think, 'medium');

  const detail = await chat({ question: 'Explain the terms for loans.' });
  assert.ok(detail.find(e => e.detail?.context).detail.promptTokens < 3500);
  const summary = await chat({ question: 'Summarize all my documents.' });
  assert.equal(summary.find(e => e.type === 'sources').sources.length, 151);
});

test('matches a warm 128K localhost model and accepts an answer without thinking', async (t) => {
  const { chat, requests } = await setup(t);
  const events = await chat();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.num_ctx, 131072);
  assert.equal(requests[0].stream, true);
  assert.equal(requests[0].model, MODEL);
  assert.ok(events.some(e => e.detail?.loadedContext === 131072));
  assert.equal(events.find(e => e.type === 'delta').text, 'Hello');
  assert.equal(events.at(-1).type, 'done');
});

test('keeps an explicit context even when another client loaded a larger window', async (t) => {
  const { chat, requests } = await setup(t, { context: 16384 });
  await chat();
  assert.equal(requests[0].options.num_ctx, 16384);
});

test('missing /api/ps does not block streaming', async (t) => {
  const { chat, requests } = await setup(t, { loaded: null, onChat(res) {
    res.write('{"message":{"thinking":"test"}}\n{"message":');
    res.end('{"content":"Hello"}}\n{"done":true}');
  } });
  const events = await chat();
  assert.equal(requests[0].options.num_ctx, 8192);
  assert.deepEqual(events.filter(e => e.text).map(e => e.type), ['thinking', 'delta']);
  assert.equal(events.at(-1).type, 'done');
});

test('reports a refused connection at the model check', async (t) => {
  const { chat, ollama } = await setup(t);
  await new Promise(resolve => ollama.close(resolve));
  const events = await chat();
  assert.match(events.at(-1).error, /\/api\/show.*ECONNREFUSED/);
});

test('a slow start sends status updates without canceling the pending chat', async (t) => {
  let upstream;
  const { chat, requests } = await setup(t, { onChat(res) {
    upstream = res;
    t.mock.timers.tick(15_000);
  } });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let elapsed = 15_000;
  const events = await chat({ onEvent(event) {
    if (!event.stage?.startsWith('Model loaded') && event.type !== 'heartbeat') return;
    if (elapsed < 120_000) {
      elapsed += 15_000;
      t.mock.timers.tick(15_000);
    } else {
      upstream.end('{"message":{"content":"Ready"},"done":true}\n');
    }
  } });
  assert.equal(requests.length, 1);
  assert.equal(events.filter(e => e.type === 'heartbeat').length, 7);
  assert.equal(events.at(-1).type, 'done');
});

test('a silent chat times out after a successful model check', async (t) => {
  const { chat } = await setup(t, { onChat() {
    t.mock.timers.tick(300_000);
  } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = await chat();
  assert.match(events.at(-1).error, /no output in 5 minutes/);
});

test('a stream that stops after its first token has a separate idle timeout', async (t) => {
  const { chat } = await setup(t, { onChat(res) {
    res.write('{"message":{"thinking":"test"}}\n');
  } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = await chat({ onEvent(event) {
    if (event.type === 'thinking') t.mock.timers.tick(90_000);
  } });
  assert.ok(events.some(e => e.type === 'thinking'));
  assert.match(events.at(-1).error, /stopped sending output for 90 seconds/);
});

test('stopping a reply closes the pending Ollama request', async (t) => {
  const controller = new AbortController();
  let closed;
  const { chat } = await setup(t, { onChat(res) {
    closed = once(res, 'close');
    controller.abort();
  } });
  await assert.rejects(chat({ signal: controller.signal }), { name: 'AbortError' });
  await closed;
});
