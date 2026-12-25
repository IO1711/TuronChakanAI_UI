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

async function setup(t, { context = 'auto', loaded = 131072, reasoning = 'low', models = {}, onChat } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'turon-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const requests = [];
  const modelChecks = [];
  const ollama = await listen(t, async (req, res) => {
    if (req.url === '/api/ps' && req.method === 'GET') {
      if (loaded === null) return res.writeHead(404).end();
      return res.end(JSON.stringify({ models: loaded ? [{ name: MODEL, context_length: loaded }] : [] }));
    }
    if (req.url === '/api/tags') {
      return res.end(JSON.stringify({ models: [{ name: MODEL }, ...Object.entries(models).map(([name, entry]) => ({ name, ...entry }))] }));
    }
    if (req.url === '/api/show') {
      let body = '';
      for await (const part of req) body += part;
      const { model } = JSON.parse(body);
      modelChecks.push(model);
      const entry = model === MODEL
        ? { model_info: { 'general.architecture': 'gptoss', 'gptoss.context_length': 131072 } }
        : models[model];
      if (!entry) return res.writeHead(404).end('{}');
      return res.end(JSON.stringify(entry));
    }
    if (req.url !== '/api/chat') return res.writeHead(404).end();
    let body = '';
    for await (const part of req) body += part;
    const payload = JSON.parse(body);
    requests.push(payload);
    res.setHeader('Content-Type', 'application/x-ndjson');
    if (onChat) return onChat(res, payload);
    res.end('{"message":{"content":"Hello"},"done":true}\n');
  });

  const endpoint = 'http://localhost:' + ollama.address().port;
  await mkdir(join(root, '.turon'));
  await writeFile(join(root, '.turon/settings.json'), JSON.stringify({ endpoint, context, reasoning }));
  let handler;
  localApi().configureServer({ config: { root }, middlewares: { use(fn) { handler = fn; } } });
  const app = await listen(t, handler);
  const address = 'http://127.0.0.1:' + app.address().port;
  async function chat({ signal, onEvent, question = 'Hi' } = {}) {
    const response = await fetch(address + '/api/chat', {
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
  return { address, chat, endpoint, modelChecks, requests, ollama, root };
}

test('switches from the legacy default to a locally installed Qwen model', async (t) => {
  const qwen = 'qwen2.5:0.5b';
  const { address, chat, endpoint, modelChecks, requests } = await setup(t, {
    models: {
      [qwen]: { model_info: { 'general.architecture': 'qwen2', 'qwen2.context_length': 32768 }, capabilities: ['completion'] },
      'embedding:latest': { capabilities: ['embedding'] },
      'model:cloud': { capabilities: ['completion'] },
      'remote-alias:latest': { remote_host: 'http://remote.example', remote_model: 'upstream' },
    },
  });
  const saved = await (await fetch(address + '/api/settings')).json();
  assert.equal(saved.model, MODEL);
  const { models } = await (await fetch(address + '/api/models')).json();
  assert.deepEqual(models, [MODEL, qwen]);

  const choose = (model) => fetch(address + '/api/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...saved, endpoint, model, context: 'full' }),
  });
  const updated = await (await choose(qwen)).json();
  assert.equal(updated.model, qwen);
  const status = await (await fetch(address + '/api/status')).json();
  assert.deepEqual(status, { connected: true, model: qwen, maximum: 32768, reasoningLevels: [] });
  const events = await chat();
  assert.equal(events.at(-1).type, 'done');
  assert.equal(requests[0].model, qwen);
  assert.equal(requests[0].options.num_ctx, 32768);
  assert.equal('think' in requests[0], false);
  assert.ok(modelChecks.every((name) => name === qwen));

  assert.equal((await choose('model:cloud')).status, 400);
  assert.equal((await choose('remote-alias:latest')).status, 200);
  const blocked = await chat();
  assert.match(blocked.at(-1).error, /installed locally/);
  assert.equal(requests.length, 1);
});

test('gives small Qwen a short plain-text prompt while preserving verbatim citations', async (t) => {
  const model = 'local-uzbek:latest';
  const { address, chat, root, requests } = await setup(t, {
    loaded: 0,
    models: {
      [model]: { model_info: { 'general.architecture': 'qwen2', 'qwen2.context_length': 32768, 'general.parameter_count': 494000000 } },
    },
  });
  const saved = await (await fetch(address + '/api/settings')).json();
  assert.ok((await fetch(address + '/api/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...saved, model }),
  })).ok);
  const directory = join(root, 'library');
  await mkdir(directory);
  const text = 'Arizani topshirish muddati oyning 15-kuni.';
  await writeFile(join(directory, 'muddat.txt'), text);

  const question = 'Arizani qachon topshirish kerak?';
  const events = await chat({ question });
  const request = requests[0];
  assert.equal(request.options.num_ctx, 4096);
  assert.equal(request.options.num_predict, 1024);
  assert.match(request.messages[0].content, /Start with one short standalone paragraph answering directly/);
  const prompt = request.messages.at(-1).content;
  assert.match(prompt, /\[1\] muddat\.txt \(line 1\)\n> Arizani topshirish muddati oyning 15-kuni\./);
  assert.ok(prompt.endsWith(question));
  assert.doesNotMatch(prompt, /"text":|JSON/);
  const [source] = events.find((event) => event.type === 'sources').sources;
  assert.equal(source.text, text);
  assert.equal(source.startLine, 1);
});

test('sends the full library in one request when it fits', async (t) => {
  const { chat, root, requests } = await setup(t, { context: 'max', reasoning: 'medium' });
  const folder = join(root, 'library');
  await mkdir(folder);
  await writeFile(join(folder, 'first.txt'), Array.from({ length: 150 }, (_, i) => 'Section ' + i + '. A descriptive statement belongs here.').join('\n'));
  await writeFile(join(folder, 'last.txt'), 'Filing closes on the fifteenth day.');
  const events = await chat({ question: 'Where does it say exceptions apply?' });
  assert.equal(requests.length, 1);
  const prompt = requests[0].messages.at(-1).content;
  assert.match(prompt, /Section 0\./);
  assert.match(prompt, /Section 149\./);
  assert.match(prompt, /Filing closes on the fifteenth day\./);
  const sources = events.find(e => e.type === 'sources').sources;
  assert.deepEqual(new Set(sources.map(source => source.path)), new Set(['first.txt', 'last.txt']));
  assert.equal(requests[0].options.num_ctx, 131072);
  assert.equal(requests[0].think, 'medium');
  assert.ok(events.some(e => e.stage === 'Sending the full text in one request'));
});

test('lets the model set each boundary and retain evidence for the final answer', async (t) => {
  const reviews = [];
  const kept = [];
  const { chat, root, requests } = await setup(t, { context: 4096, onChat(res, payload) {
    if (!payload.format) {
      return res.end(JSON.stringify({
        message: { content: 'Yes. Extensions are available [' + kept.at(-1) + '].\n\nThe rule covers overnight staff.' }, done: true,
      }) + '\n');
    }
    const range = payload.format.properties.through.anyOf[1];
    const first = range.minimum;
    const last = range.maximum;
    const through = reviews.length === 0 ? first : last;
    const prompt = payload.messages.at(-1).content;
    const lastRelevant = /\[(\d+)\] last\.txt \(line 1\)\n> Overnight staff have 48 extra hours\./.exec(prompt);
    if (reviews.length === 0) kept.push(first);
    if (lastRelevant && Number(lastRelevant[1]) <= through) kept.push(Number(lastRelevant[1]));
    reviews.push({ first, last, through });
    return res.end(JSON.stringify({ message: { content: JSON.stringify({ through: through === last ? 'end' : through, keep: [...new Set(kept)] }) }, done: true }) + '\n');
  } });
  const folder = join(root, 'library');
  await mkdir(folder);
  const paragraphs = Array.from({ length: 190 }, (_, i) =>
    'Clause ' + i + ' applies to department schedules, maintenance records, and routine inventory updates from the central office.');
  await writeFile(join(folder, 'first.txt'), paragraphs.join('\n'));
  await writeFile(join(folder, 'last.txt'), 'Overnight staff have 48 extra hours.');
  const events = await chat({ question: 'Is anyone allowed extra time?' });
  assert.ok(reviews.length >= 3);
  assert.ok(reviews[0].last > reviews[0].through);
  for (let i = 1; i < reviews.length; i++) {
    assert.equal(reviews[i].first, reviews[i - 1].through + 1);
  }
  assert.equal(events.find(e => e.stage === 'Model finished the review').detail.reviewed, reviews.at(-1).last);
  const sources = events.find(e => e.type === 'sources').sources;
  assert.deepEqual(sources.map(({ id }) => id), kept);
  assert.equal(sources.at(-1).text, 'Overnight staff have 48 extra hours.');
  const final = requests.at(-1);
  assert.equal(final.format, undefined);
  assert.match(final.messages.at(-1).content, /Overnight staff have 48 extra hours/);
  assert.doesNotMatch(final.messages.at(-1).content, /Clause 42 applies/);
  assert.match(events.filter(e => e.type === 'delta').map(e => e.text).join(''), /^Yes\./);
});

test('each reference preserves one verbatim selection with its exact line and nearby text', async (t) => {
  const { chat, root, requests } = await setup(t);
  const folder = join(root, 'library');
  await mkdir(folder);
  const text = 'Fees\r\n\r\nBefore. A loan costs 2.5% per year. After.\r\nException for students.';
  await writeFile(join(folder, 'rates.txt'), text);
  const events = await chat({ question: 'Loan costs?' });
  const sources = events.find(e => e.type === 'sources').sources;
  const selected = sources.find(source => source.text.includes('2.5%'));
  assert.equal(selected.text, 'A loan costs 2.5% per year.');
  assert.equal(selected.startLine, 3);
  assert.equal(selected.endLine, 3);
  assert.equal(selected.before + selected.text + selected.after, text.replaceAll('\r\n', '\n'));
  const input = requests[0].messages.at(-1).content;
  assert.ok(input.includes('[' + selected.id + '] rates.txt (line 3)\n> ' + selected.text));
  assert.doesNotMatch(input, /"before":|"after":/);
});

test('matches a warm 128K localhost model and accepts an answer without thinking', async (t) => {
  const { chat, requests } = await setup(t);
  const events = await chat();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.num_ctx, 131072);
  assert.equal(requests[0].stream, true);
  assert.equal(requests[0].model, MODEL);
  assert.equal(requests[0].think, 'low');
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
