import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const mac = process.platform === 'darwin' && process.arch === 'arm64';
test('Mac download starts without npm, Node or source files', { skip: !mac, timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'Turon Library test '));
  const launcher = join(root, 'Start Turon.command');
  const ollama = createServer((req, res) => {
    if (req.url === '/api/show') return res.end('{}');
    if (req.url === '/api/ps') return res.end('{"models":[]}');
    if (req.url === '/api/chat') {
      return res.end(JSON.stringify({ message: { content: 'Rates vary. [2]\n\n## Summary\nCheck the rate. [2]' }, done: true }) + '\n');
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      child.kill();
      await once(child, 'exit');
    }
    ollama.close();
    ollama.closeAllConnections();
    await rm(root, { force: true, recursive: true });
  });
  await once(ollama, 'listening');
  await cp('portable', join(root, 'portable'), { recursive: true });
  await cp('Start Turon.command', launcher);
  const env = {
    HOME: root, PATH: '/usr/bin:/bin', TURON_NO_OPEN: '1', TURON_PORT: '0',
    OLLAMA_BASE_URL: 'http://127.0.0.1:' + ollama.address().port,
  };
  child = spawn(launcher, [], { env, cwd: tmpdir() });
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  let url;
  for await (const line of createInterface({ input: child.stdout })) {
    url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (url) break;
  }
  assert.ok(url, errors);
  const html = await (await fetch(url)).text();
  assert.match(html, /Turon Library/);
  const assets = Array.from(html.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g), m => m[1]);
  assert.ok(assets.length >= 2);
  for (const asset of assets) assert.equal((await fetch(url + asset)).status, 200);
  const example = join(root, 'library', 'example.txt');
  await writeFile(example, 'Loan details. Rates vary. See the terms.');
  const library = await (await fetch(url + '/api/library')).json();
  assert.equal(library.documents[0].path, 'example.txt');
  const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const history = await fetch(url + '/api/history', post({ chats: [] }));
  assert.ok(history.ok);
  assert.deepEqual(JSON.parse(await readFile(join(root, '.turon/chats.json'), 'utf8')), []);
  for (const path of ['/library/example.txt', '/.turon/chats.json', '/portable/server/main.mjs']) {
    assert.equal((await fetch(url + path)).status, 404);
  }
  const question = { id: 'q', role: 'user', content: 'Loans?' };
  const chat = await fetch(url + '/api/chat', post({ messages: [question] }));
  const events = (await chat.text()).trim().split('\n').map(line => JSON.parse(line));
  const source = events.find(event => event.type === 'sources').sources[1];
  const content = events.find(event => event.type === 'delta').text;
  assert.match(content, /## Summary/);
  assert.equal(source.text, 'Rates vary.');
  const reply = { id: 'a', role: 'assistant', content, sources: [source] };
  const change = { action: 'save', chat: { id: 'chat', title: 'Loan', messages: [question, reply] }, previousMessageId: null };
  assert.ok((await fetch(url + '/api/history', { ...post(change), method: 'PATCH' })).ok);
  await writeFile(example, 'The file has changed.');
  const saved = await (await fetch(url + '/api/history')).json();
  assert.deepEqual(saved.chats[0].messages[1].sources[0], {
    id: 2, path: 'example.txt', startLine: 1, endLine: 1, text: 'Rates vary.', before: 'Loan details. ', after: ' See the terms.',
  });
  const runtime = join(root, '.turon/runtime/node');
  const before = await stat(runtime);
  const second = await promisify(execFile)(launcher, [], { env: { ...env, TURON_PORT: new URL(url).port } });
  assert.match(second.stdout, /already running/);
  assert.equal((await stat(runtime)).mtimeMs, before.mtimeMs);
});
