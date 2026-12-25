import test from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { advanceAnalysis } from '../server/analysis.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, stat, realpath, readFile, readdir, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApiHandler, repetitionGuard } from '../server/api.js';
import { calculate } from '../server/calculator.js';
import { rankByMeaning } from '../server/investigate.js';
import { scan, protectedEnd, readingAid } from '../server/formats.js';
import { latin, quality, spellingAid } from '../server/uzbek.js';
import { blocksFor, original } from '../server/sections.js';
import { tokenCount } from '../server/context.js';
import { fixtures, cases } from '../scripts/uzbek-cases.js';
import { EMBEDDING_MODEL } from '../shared/ollama.js';

test('calculator accepts bounded arithmetic, rejects invalid inputs and never evaluates JavaScript', () => {
  assert.equal(calculate('8000000 * 50 / 100 - 2000000'), 2000000);
  assert.equal(calculate('round(1000*(1+0.1)^2)'), 1210);
  assert.equal(calculate('-2^2 + 3 * (5 - 2)'), 5);
  assert.equal(calculate('0.1 + 0.2'), 0.3);
  for (const code of ['Math.pow(2,3)', 'process.exit()', '1 / 0', '1 % 4', '9^99999', '()', '2e4', '5+']) {
    assert.throws(() => calculate(code));
  }
});

test('Markdown preserves tables, hierarchy, formulas and every original line through splitting', () => {
  const text = '# Kredit\n\n## Foiz\n\n| Nom | Foiz |\n| --- | --- |\n' + '| A | 35% |\n'.repeat(110)
    + '\n### Hisob\n\n$$\nQ = D × 0.5 − M\n$$\n\nD — daromad. M — majburiyat.';
  const blocks = blocksFor({ path: 'shart.md', text }, 90, tokenCount);
  const table = blocks.filter(b => text.slice(b.start, b.end).includes('| A |'));
  assert.ok(table.length > 2);
  assert.ok(table.slice(1).every(b => b.context.includes('Kredit › Foiz') && b.context.includes('| Nom | Foiz |')));
  assert.ok(blocks.some(b => text.slice(b.start, b.end).includes('$$\nQ = D × 0.5 − M\n$$')));
  assert.equal(blocks.map(b => text.slice(b.start, b.end)).join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
  for (const b of blocks) {
    assert.equal(b.startLine, text.slice(0, b.start).split('\n').length);
    assert.equal(b.endLine, text.slice(0, b.end).split('\n').length);
  }
});

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function setup(t, { embedding = true, decide, onStudy, onPass } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'turon-local-'));
  const dir = join(root, 'library');
  await mkdir(dir);
  await mkdir(join(root, '.turon'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const studied = [];
  const embedded = [];
  const requests = [];
  const endpoint = await listen(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = body && JSON.parse(body);
    const send = val => res.end(JSON.stringify(val) + '\n');
    if (req.url === '/api/ps') return send({ models: [] });
    if (req.url === '/api/show') {
      if (data.model === EMBEDDING_MODEL) {
        if (!embedding) return res.writeHead(404).end('{}');
        return send({ capabilities: ['embedding'] });
      }
      return send({ capabilities: ['completion'] });
    }
    if (req.url === '/api/embed') {
      embedded.push(...data.input);
      return send({ embeddings: data.input.map(x => x.includes('Instruct:') || x.includes('Valyuta.md') ? [1, 0] : [0, 1]) });
    }
    if (req.url !== '/api/chat') return res.writeHead(404).end('{}');
    const input = data.messages.at(-1).content;
    let reply;
    const props = data.format?.properties ?? {};
    const pass = !data.format && data.options.num_predict === -1 ? 'summary'
      : props.uzbek ? 'review' : ['links', 'review', 'questions'].find(k => props[k]);
    if (pass) {
      assert.equal(data.options.num_predict, -1);
      if (!data.messages[0].content.includes('Do not repeat') && !data.messages[0].content.includes('scope first')) assert.equal(data.think, 'high');
      const result = onPass?.(pass, data, input, res);
      if (result === false) return;
      if (result) reply = result;
      else if (pass === 'summary') reply = 'Qoidalar';
      else if (pass === 'links') reply = { links: [] };
      else if (props.uzbek) reply = JSON.parse(input.split('Notes:\n').at(-1));
      else if (pass === 'review') reply = { review: JSON.parse(input.split('Notes:\n').at(-1)) };
      else reply = { questions: ['Menga ham ruxsat bormi?'] };
    } else if (props.sections) {
      const path = input.split('\n')[0].slice(10);
      studied.push(path);
      assert.equal(data.think, 'high');
      const through = onStudy?.(res, input, data) ?? Number([...input.matchAll(/^\[(\d+)\]/gm)].at(-1)[1]);
      if (through === false) return;
      reply = { sections: [{ through, title: 'Shart', uzbek: 'Generated note ' + path, rule: 'Qoida', conditions: '',
        exceptions: '', scenarios: 'Qancha?', related: path === 'Muddat.md' ? 'Yosh.md' : '' }] };
    } else {
      requests.push(data);
      reply = decide?.(data, input) ?? 'Ha. [1]\n\nIzoh. [1]';
    }
    send({ message: { content: typeof reply === 'string' ? reply : JSON.stringify(reply) }, done: true });
  });
  await writeFile(join(root, '.turon/settings.json'), JSON.stringify({ endpoint, reasoning: 'medium', context: 'auto' }));
  let url;
  async function restart() { url = await listen(t, createApiHandler(root)); }
  await restart();
  const library = async () => (await fetch(url + '/api/library')).json();
  async function waitFor(stage) {
    let info;
    for (let i = 0; i < 110; i++) {
      info = await library();
      if (info.documents.length && info.documents.every(doc => doc.analysis.stage === stage)) return info;
      await delay(50);
    }
    assert.fail(JSON.stringify(info));
  }
  async function chat(question, mode = 'fast') {
    const response = await fetch(url + '/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, messages: [{ role: 'user', content: question }] }),
    });
    const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.at(-1).type, 'done', JSON.stringify(events.at(-1)));
    return events;
  }
  return { root, dir, get url() { return url; }, chat, library, waitFor, studied, embedded, requests, restart };
}

test('local index survives restart, refreshes only modified documents and deletes retired evidence', async t => {
  const s = await setup(t);
  for (const path of ['Yosh.md', 'Muddat.md']) await writeFile(join(s.dir, path), fixtures[path]);
  await s.waitFor('Ready');
  assert.equal(s.embedded.length, 2);
  assert.equal(s.studied.length, 2);
  assert.equal((await stat(join(s.root, '.turon/knowledge.sqlite'))).mode & 0o777, 0o600);
  await s.restart();
  await s.waitFor('Ready');
  await delay(350);
  assert.equal(s.studied.length, 2);
  await writeFile(join(s.dir, 'Yosh.md'), '# Updated\n\nYangi shart.');
  await s.waitFor('Ready');
  assert.deepEqual(s.studied.slice(2), ['Yosh.md']);
  await rm(join(s.dir, 'Muddat.md'));
  assert.equal((await s.library()).documents.length, 1);
  await writeFile(join(s.dir, 'Muddat.md'), fixtures['Muddat.md']);
  await s.waitFor('Ready');
  // A brief remove/reinsert (e.g. Finder replacing a file) reuses the index.
  assert.equal(s.studied.length, 3);
  await rm(join(s.dir, 'Muddat.md'));
  await s.library();
  const db = new DatabaseSync(join(s.root, '.turon/knowledge.sqlite'));
  db.prepare('UPDATE document_sources SET absentAt=? WHERE path=?').run(Date.now() - 61000, 'Muddat.md');
  await s.library();
  assert.equal(db.prepare("SELECT count(*) AS n FROM sections WHERE path='Muddat.md'").get().n, 0);
  db.close();
});

test('model can ignore the top semantic result, calculate and verify against the verbatim source', async t => {
  let inspection = 0;
  let selected;
  const s = await setup(t, { decide(data, input) {
    const schema = data.format?.properties;
    if (schema?.concepts) {
      assert.ok(input.indexOf('Valyuta.md /') < input.indexOf('Limit.md /'));
      selected = Number(/\[(\d+)\] Limit\.md/.exec(input)[1]);
      return { concepts: ['qarz yuki'], read: [selected] };
    }
    assert.doesNotMatch(input, /Generated note|Valyuta\.md/);
    assert.match(input, /Qolgan limit/);
    if (schema?.action && !inspection++) return { action: 'calculate', expressions: ['8000000*0.5-2000000'] };
    assert.match(input, /= 2000000/);
    if (schema?.action) return { action: 'verify', keep: [selected], finding: '2 mln' };
    if (schema?.verdict) {
      assert.equal(data.think, 'high');
      return { verdict: 'supported', sources: [selected], conclusion: '2 mln' };
    }
    return '2 000 000 so‘m.\n\nLimitdan oldingi to‘lov ayiriladi [' + selected + '].';
  } });
  for (const path of ['Limit.md', 'Valyuta.md']) await writeFile(join(s.dir, path), fixtures[path]);
  await s.waitFor('Ready');
  const events = await s.chat(cases[1].question);
  assert.ok(events.some(e => e.stage === 'Ran the local calculator'));
  const sources = events.find(e => e.type === 'sources').sources;
  assert.equal(sources.length, 1);
  assert.equal(sources[0].text, fixtures['Limit.md']);
  assert.equal(sources[0].startLine, 1);
  assert.ok(sources[0].endLine > 1);
});

test('missing embedding model retains local notes, follows cross-file links and expands failed verification', async t => {
  let verify = 0;
  let read = 0;
  const s = await setup(t, { embedding: false, decide(data, input) {
    const schema = data.format?.properties;
    if (schema?.concepts) {
      assert.match(input, /Yosh\.md → 2/);
      return { read: [1] };
    }
    if (schema?.action && !read++) return { action: 'read', keep: [1], read: [2] };
    if (schema?.action) return { action: 'verify', keep: [1, 2], finding: 'Yo‘q' };
    if (schema?.verdict) {
      assert.match(input, /65/);
      assert.match(input, /4 yil/);
      if (!verify++) return { verdict: 'expand' };
      return { verdict: 'supported', sources: [1, 2], conclusion: 'Yo‘q' };
    }
  } });
  for (const path of ['Muddat.md', 'Yosh.md']) await writeFile(join(s.dir, path), fixtures[path]);
  const info = await s.waitFor('Indexed');
  assert.match(info.embeddings.error, /ollama pull/);
  const events = await s.chat(cases[5].question);
  assert.ok(events.some(e => e.stage?.includes('Broadening')));
  assert.equal(verify, 2);
  const deep = await s.chat(cases[5].question, 'deep');
  assert.equal(deep.some(e => e.stage === 'Choosing sections by meaning'), false);
  assert.equal(verify, 3);
});

test('refuses off-Mac endpoints before any documents can be sent', async t => {
  const { url } = await setup(t);
  const response = await fetch(url + '/api/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'http://192.168.1.1:11434', context: 'auto', reasoning: 'low' }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Only local/);
});

test('a chat interrupts background study and resumes at the model’s first unread block', { timeout: 10000 }, async t => {
  const starts = [];
  const blocked = Promise.withResolvers();
  let cancelled;
  const s = await setup(t, { onStudy(res, input) {
    const first = Number(/^\[(\d+)\]/m.exec(input)[1]);
    starts.push(first);
    if (starts.length === 1) return 2;
    if (starts.length === 2) {
      cancelled = once(res, 'close');
      blocked.resolve();
      return false;
    }
  }, decide(data) {
    if (data.format?.properties.verdict) return { verdict: 'supported', sources: [1], conclusion: 'Ha' };
  } });
  await writeFile(join(s.dir, 'Ariza.md'), fixtures['Ariza.md']);
  await s.library();
  await blocked.promise;
  await s.chat(cases[3].question, 'deep');
  await cancelled;
  const info = await s.waitFor('Ready');
  assert.deepEqual(starts, [1, 3, 3]);
  assert.equal(info.documents[0].analysis.count, 2);
});

function note(through, title = 'Shart') {
  return { through, title, uzbek: 'Yoshni tekshirish', rule: 'Qoida', conditions: '', exceptions: '', scenarios: '', related: '' };
}

function truncate(res, content = '{"sections":[') {
  res.end(JSON.stringify({ message: { content }, done: true, done_reason: 'length' }) + '\n');
  return false;
}

test('pre-upgrade rows and vectors survive splitting, restart and verification with unlimited generation', async t => {
  const calls = [];
  const checks = [];
  const s = await setup(t, { onStudy(res, input, data) {
    const { minimum, maximum } = data.format.properties.sections.items.properties.through;
    calls.push([minimum, maximum, data.options.num_ctx, data.options.num_predict]);
    assert.doesNotMatch(input, /SAVED TEXT/);
    if (calls.length === 1) return truncate(res);
    if (calls.length === 3) {
      res.writeHead(503).end(JSON.stringify({ error: 'Simulated restart' }));
      return false;
    }
    return maximum;
  }, decide(data, input) {
    if (data.format?.properties.verifiedSections) {
      checks.push(input);
      return { verifiedSections: [note(3), note(5)] };
    }
  } });
  const path = 'old.md';
  const text = 'SAVED TEXT\n\nF1\n\nF2\n\nF3\n\nF4';
  await writeFile(join(s.dir, path), text);
  const file = join(s.root, '.turon/knowledge.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const digest = createHash('sha256').update(text).digest('hex');
  const key = JSON.stringify([1, digest, 'gpt-oss:20b', EMBEDDING_MODEL]);
  db.exec('CREATE TABLE sections (path TEXT, version TEXT, firstId INTEGER, lastId INTEGER, total INTEGER, block TEXT, quote TEXT, card TEXT, vector BLOB, PRIMARY KEY(path,firstId))');
  const firstBlock = blocksFor({ path, text }, 850, tokenCount)[0];
  db.prepare('INSERT INTO sections VALUES (?,?,?,?,?,?,?,?,?)').run(path, key, 1, 1, 5, JSON.stringify(firstBlock), 'SAVED TEXT', JSON.stringify(note(1)), new Float32Array([0.8, 0.6]));
  const original = db.prepare('SELECT * FROM sections WHERE firstId=1').get();
  const failure = (await s.waitFor('Retry pending')).documents[0].analysis;
  assert.equal(failure.last, 1);
  assert.equal(failure.recovered, 1);
  assert.match(failure.error, /Simulated restart/);
  await s.restart();
  await s.waitFor('Ready');
  assert.deepEqual(calls, [
    [2, 5, 131072, -1],
    [2, 3, 131072, -1], [4, 5, 131072, -1], [4, 5, 131072, -1],
  ]);
  assert.equal(checks.length, 1);
  assert.match(checks[0], /F1[\s\S]*F4/);
  assert.doesNotMatch(checks[0], /SAVED TEXT/);
  assert.deepEqual(db.prepare('SELECT * FROM sections WHERE firstId=1').get(), original);
  assert.equal(s.embedded.length, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM analysis_jobs').get().n, 0);
  assert.deepEqual(db.prepare('SELECT quote FROM sections ORDER BY firstId').all().map(r => r.quote), ['SAVED TEXT', 'F1\n\nF2', 'F3\n\nF4']);
});

test('retains complete JSON cards before a cutoff and restarts failed verification without studying them again', async t => {
  const starts = [];
  let checks = 0;
  const s = await setup(t, { onStudy(res, input, data) {
    const { minimum, maximum } = data.format.properties.sections.items.properties.through;
    starts.push(minimum);
    if (minimum === 1) return truncate(res, '{"sections":[' + JSON.stringify(note(2, 'A } B')) + ',{"through":3,"title":"unfinished');
    return maximum;
  }, onPass(pass, data, input) {
    if (pass !== 'review') return;
    if (checks < 2) assert.match(input, /A } B/);
    assert.doesNotMatch(input, /unfinished/);
    if (++checks === 1) return { review: {} };
    if (checks === 2) {
      assert.equal(data.think, 'medium');
      assert.ok(data.format.properties.uzbek);
    }
  } });
  await writeFile(join(s.dir, 'Ariza.md'), fixtures['Ariza.md']);
  const info = await s.waitFor('Ready');
  assert.equal(info.documents[0].analysis.count, 2);
  assert.deepEqual(starts, [1, 3]);
  assert.equal(checks, 3);
  assert.equal(s.embedded.length, 2);
});

test('splits a difficult single block with stable offsets, then verifies against the original', async () => {
  const doc = { path: 'uzun.md', text: 'Hisoblash tartibi. '.repeat(50).trim() };
  const item = { doc, blocks: blocksFor(doc, 850, tokenCount), last: 0 };
  assert.equal(item.blocks.length, 1);
  const fragments = [];
  let attempts = 0;
  const infer = async ({ messages, outputTokens }, schema) => {
    assert.equal(outputTokens, -1);
    if (++attempts === 1) throw Object.assign(new Error('truncated'), { code: 'OUTPUT_LIMIT' });
    const text = messages[1].content.split('New blocks:\n[1] \n')[1].slice(0, -1);
    if (schema.properties.verifiedSections) {
      assert.equal(text, doc.text);
      return { verifiedSections: [note(1)] };
    }
    fragments.push(text);
    return { sections: [note(1)] };
  };
  for (let step = 0; step < 4; step++) {
    const { job, rows } = await advanceAnalysis(item, '', { context: 4096 }, infer, new AbortController().signal);
    item.job = job;
    if (step === 3) {
      assert.equal(job, null);
      assert.equal(rows[0].quote, doc.text);
    } else assert.deepEqual(rows, []);
  }
  assert.equal(fragments.length, 2);
  assert.equal(fragments.join(''), doc.text);
});

test('a verification cutoff commits the checked prefix and resumes only the outstanding notes', async () => {
  const doc = { path: 'qoidalar.md', text: 'Checked content.\n\nRemaining content.' };
  const item = { doc, blocks: blocksFor(doc, 850, tokenCount), last: 0, job: { pending: [], drafts: [note(1), note(2)] } };
  let calls = 0;
  const infer = async ({ messages }, schema) => {
    const range = schema.properties.verifiedSections.items.properties.through;
    if (!calls++) {
      assert.equal(range.minimum, 1);
      throw Object.assign(new Error('truncated'), {
        code: 'OUTPUT_LIMIT', partial: '{"verifiedSections":[' + JSON.stringify(note(1)) + ',{"through":',
      });
    }
    assert.equal(range.minimum, 2);
    assert.doesNotMatch(messages[1].content, /Checked content/);
    return { verifiedSections: [note(2)] };
  };
  for (let step = 1; step <= 2; step++) {
    const { rows, job } = await advanceAnalysis(item, '', { context: 32768 }, infer, new AbortController().signal);
    item.job = job;
    item.last = rows.at(-1).last;
    assert.equal(item.last, step);
  }
  assert.equal(item.job, null);
});

test('all five passes use maximum effort, step down only after memory errors, and feed verified questions into search', async t => {
  const passes = [];
  const attempts = [];
  const s = await setup(t, {
    onPass(pass, data, input, res) {
      const { num_ctx: context } = data.options;
      if (pass === 'summary') {
        attempts.push(context);
        if (context > 16384) {
          res.writeHead(500).end(JSON.stringify({ error: 'model requires more system memory than is available' }));
          return false;
        }
        assert.ok(input.includes(fixtures['Yosh.md']));
      }
      assert.equal(context, 16384);
      passes.push(pass);
      if (pass === 'review') {
        assert.match(input, /65 dan oshmasligi/);
        return { review: note(2, 'Checked finding') };
      }
      if (pass === 'questions') {
        assert.match(input, /Checked finding/);
        return { questions: ['Nevaram nomidan topshirsam bo‘ladimi?'] };
      }
    },
    onStudy(res, input, data) {
      assert.equal(data.options.num_ctx, 16384);
      assert.equal(data.options.num_predict, -1);
      assert.match(input, /Qoidalar/);
      passes.push('sections');
    },
  });
  await writeFile(join(s.dir, 'Yosh.md'), fixtures['Yosh.md']);
  await s.waitFor('Ready');
  assert.deepEqual(attempts, [131072, 65536, 32768, 16384]);
  assert.deepEqual(passes, ['summary', 'sections', 'links', 'review', 'questions']);
  assert.match(s.embedded[0], /Nevaram/);
  assert.match(s.embedded[0], /Checked finding/);
  await s.restart();
  await s.waitFor('Ready');
  await delay(150);
  assert.equal(passes.length, 5);
});

test('streams more than six cards over more than 24 blocks and saves completed cards before disconnect', {timeout: 15000}, async t => {
  const attempts = [];
  const s = await setup(t, { onStudy(res, input, data) {
    const array = data.format.properties.sections;
    const { minimum, maximum } = array.items.properties.through;
    attempts.push(minimum);
    assert.equal(array.maxItems, undefined);
    assert.equal(maximum, 32);
    assert.equal(data.options.num_predict, -1);
    assert.ok(!data.messages[0].content.includes('100 words'));
    if (minimum !== 1) return maximum;
    assert.ok(tokenCount(input) > 4096);
    const cards = Array.from({length: 8}, (_, i) => note(i + 1, 'A } B " [ { \\ ' + i));
    const content = '{"sections":[' + cards.map(c => JSON.stringify(c)).join(',') + ',{"through":9,';
    for (let i = 0; i < content.length; i += 13) {
      res.write(JSON.stringify({ message: { content: content.slice(i, i + 13) } }) + '\n');
    }
    res.end();
    return false;
  } });
  await writeFile(join(s.dir, 'many.md'), Array.from({length: 32}, (_, i) => i + ' ' + 'daromad. '.repeat(58)).join('\n\n'));
  const info = await s.waitFor('Retry pending');
  assert.equal(info.documents[0].analysis.last, 8);
  await s.restart();
  const final = await s.waitFor('Ready');
  assert.deepEqual(attempts, [1, 9]);
  assert.equal(final.documents[0].analysis.count, 9);
});

test('restart resumes only outstanding pass and preserves model links to different documents', async t => {
  const stages = [];
  let interrupted = false;
  const s = await setup(t, { onPass(pass, data, input, res) {
    stages.push(pass);
    if (pass === 'links' && input.startsWith('Document: A.md')) {
      assert.match(input, /B\.md/);
      return { links: [{ target: 1, relationship: 'istisno' }] };
    }
    if (pass === 'review' && input.startsWith('Document: A.md')) {
      assert.match(input, /Linked original in B.md: Maxsus qoida/);
      if (!interrupted) {
        interrupted = true;
        res.writeHead(503).end('{"error":"restart now"}');
        return false;
      }
    }
  } });
  await writeFile(join(s.dir, 'A.md'), 'Asosiy qoida.');
  await writeFile(join(s.dir, 'B.md'), 'Maxsus qoida.');
  await s.library();
  for (let i = 0; i < 100 && !interrupted; i++) await delay(30);
  assert.ok(interrupted);
  await delay(350);
  const info = await s.library();
  assert.equal(info.documents[0].analysis.pass, 4);
  const previous = stages.slice();
  await s.restart();
  await s.waitFor('Ready');
  assert.deepEqual(stages.slice(previous.length), ['review', 'questions']);
  assert.equal(s.studied.length, 2);
  assert.ok(s.embedded.some(value => value.includes('B.md — istisno')));
});

test('stuck generation protection accepts long varied text and stops a repeating loop', () => {
  const guard = repetitionGuard();
  for (let i = 0; i < 10000; i++) guard('Text ' + i + ' changes on every line.\n');
  assert.throws(() => guard('I must repeat. '.repeat(800)), /repeated/);
});

test('a looping short overview adapts reasoning once per request and manual retry preserves the task', async t => {
  const calls = [];
  const s = await setup(t, { onPass(pass, data, input, res) {
    if (pass !== 'summary') return;
    calls.push(data);
    if (calls.length > 3) return 'Tayyor';
    res.end(JSON.stringify({ message: { thinking: 'I repeat. '.repeat(600) } }) + '\n');
    return false;
  } });
  await writeFile(join(s.dir, 'tiny.md'), '# Nizom\nQoida.');
  const status = (await s.waitFor('Needs retry')).documents[0].analysis;
  assert.equal(status.percent, 0);
  assert.match(status.error, /repeated/);
  assert.deepEqual(calls.map(x => x.think), ['high', 'medium', 'low']);
  assert.ok(calls.every(x => !x.format && x.options.num_predict === -1));
  await fetch(s.url + '/api/library/retry', { method: 'POST' });
  await s.waitFor('Ready');
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map(x => JSON.stringify(x))).size, 4);
  const { events } = await (await fetch(s.url + '/api/analysis')).json();
  assert.deepEqual(events.filter(x => x.reason === 'repeat').map(x => x.action), ['manual', 'lower', 'lower']);
});

test('live activity, failure and persisted diagnostics exclude private content, settings and arbitrary log fields', async t => {
  let stream;
  let restarted = false;
  const s = await setup(t, { onPass(pass, data, input, res) {
    if (pass !== 'summary') return;
    if (restarted) {
      res.end(JSON.stringify({ message: { content: 'PRIVATE_OUTPUT' }, done: true, eval_count: 30, prompt_eval_count: 120,
        eval_duration: 2e9, total_duration: 'PRIVATE_DURATION', load_duration: 'PRIVATE_LOAD' }) + '\n');
      return false;
    }
    stream = res;
    res.write(JSON.stringify({ message: { thinking: 'PRIVATE_THOUGHT' } }) + '\n');
    return false;
  } });
  await writeFile(join(s.dir, 'PRIVATE_FILE.md'), 'PRIVATE_DOCUMENT');
  await writeFile(join(s.root, '.turon', 'chats.json'), JSON.stringify({ question: 'PRIVATE_QUESTION' }));
  const check = async () => {
    const response = await fetch(s.url + '/api/analysis/diagnostics');
    assert.match(response.headers.get('content-disposition'), /attachment; filename="turon-diagnostics.json"/);
    const raw = await response.text();
    assert.doesNotMatch(raw, /PRIVATE|127\.0\.0|\.md|gpt-oss|\.turon|[a-f0-9]{64}/);
    return JSON.parse(raw);
  };
  let status;
  for (let i = 0; i < 80; i++) {
    status = (await s.library()).documents[0].analysis;
    if (status.activity?.phase === 'thinking') break;
    await delay(20);
  }
  assert.equal(status.percent, 0);
  assert.equal(status.activity.phase, 'thinking');
  const live = (await check()).active;
  assert.ok(live.generatedTokens > 0 && live.estimated && live.promptTokens > 0);
  stream.end(JSON.stringify({ error: 'PRIVATE_ERROR PRIVATE_FILE.md PRIVATE_KEY' }) + '\n');
  await s.waitFor('Retry pending');
  assert.equal((await check()).events[0].reason, 'upstream');
  restarted = true;
  await s.restart();
  await s.waitFor('Ready');
  const db = new DatabaseSync(join(s.root, '.turon/knowledge.sqlite'));
  db.prepare('INSERT INTO analysis_events(stats) VALUES (?)').run(JSON.stringify({
    context: 'PRIVATE_CONTEXT', phase: 'PRIVATE_PHASE', pass: ['PRIVATE_PASS'], action: 'PRIVATE_ACTION',
    tokensPerSecond: 'PRIVATE_SPEED', reason: 'PRIVATE_REASON', extra: 'PRIVATE_EXTRA', generatedTokens: { value: 'PRIVATE_TOKEN' },
  }));
  db.close();
  const { events } = await check();
  assert.equal(events.at(-1).reason, 'upstream');
  const overview = events.find(e => e.pass === 1 && e.action === 'saved');
  assert.equal(overview.tokensPerSecond, 15);
  assert.equal(overview.generatedTokens, 30);
  assert.equal(overview.estimated, false);
  const shared = await listen(t, createApiHandler(s.root, { authorize: () => ({}) }));
  for (const path of ['/api/analysis', '/api/analysis/diagnostics']) {
    assert.equal((await fetch(shared + path)).status, 403);
  }
});

test('a real context overflow shrinks the source and resumes from the saved overview offset across restart', async t => {
  const doc = 'Boshlanish. ' + 'Har bir qoida tekshiriladi. '.repeat(125) + 'Yakun.';
  const inputs = [];
  const s = await setup(t, { onPass(pass, data, input, res) {
    if (pass !== 'summary') return;
    inputs.push(input.split('Original:\n').at(-1));
    if (inputs.length === 1) {
      res.writeHead(400).end(JSON.stringify({ error: 'input too long for context' }));
      return false;
    }
    if (inputs.length === 3) {
      res.writeHead(503).end(JSON.stringify({ error: 'Service unavailable' }));
      return false;
    }
    return 'Saved overview';
  } });
  await writeFile(join(s.dir, 'overview.md'), doc);
  const interrupted = (await s.waitFor('Retry pending')).documents[0].analysis;
  assert.equal(interrupted.pass, 1);
  assert.ok(interrupted.percent > 0 && interrupted.percent < 20);
  assert.equal(inputs[0], doc);
  assert.ok(inputs[1].length < doc.length);
  await s.restart();
  await s.waitFor('Ready');
  assert.equal(inputs.length, 4);
  assert.equal(inputs[1] + inputs[3], doc);
  assert.equal(inputs[2], inputs[3]);
  assert.equal(s.studied.length, 1);
});

test('a diagnostics storage failure cannot return a private path in the download', async t => {
  const s = await setup(t);
  const host = await listen(t, createApiHandler(join(s.root, 'PRIVATE_FOLDER')));
  await writeFile(join(s.root, 'PRIVATE_FOLDER'), 'not a directory');
  const res = await fetch(host + '/api/analysis/diagnostics');
  assert.equal(res.status, 503);
  assert.doesNotMatch(await res.text(), /PRIVATE|turon-local/);
});

async function installPreviousIndex(t, s, files) {
  const db = new DatabaseSync(join(s.root, '.turon/knowledge.sqlite'));
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE sections (path TEXT, version TEXT, firstId INTEGER, lastId INTEGER, total INTEGER, block TEXT, quote TEXT, card TEXT, vector BLOB, PRIMARY KEY(path,firstId));'
    + 'CREATE TABLE analysis_jobs (path TEXT PRIMARY KEY, version TEXT, state TEXT NOT NULL);'
    + 'CREATE TABLE analysis_passes (path TEXT PRIMARY KEY, version TEXT, state TEXT NOT NULL)');
  const entries = [];
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(s.dir, path), text);
    const digest = createHash('sha256').update(text).digest('hex');
    const version = JSON.stringify([1, digest, 'gpt-oss:20b', EMBEDDING_MODEL]);
    const key = createHash('sha256').update(JSON.stringify([path, version])).digest('hex');
    const blocks = blocksFor({ path, text }, 850, tokenCount);
    entries.push({ path, text, blocks, version, key });
  }
  const covered = Object.fromEntries(entries.map(e => [e.key, e.blocks.length]));
  for (const { path, text, blocks, version } of entries) {
    const units = {};
    for (const [i, block] of blocks.entries()) {
      const id = i + 1;
      const quote = text.slice(block.start, block.end);
      const card = note(id, 'Existing ' + id);
      db.prepare('INSERT INTO sections VALUES (?,?,?,?,?,?,?,?,?)').run(path, version, id, id, blocks.length,
        JSON.stringify(block), quote, JSON.stringify(card), new Float32Array([0.6, 0.8]));
      units[id] = { linked: true, links: [], covered, checked: true, reviews: [card], reviewOffset: quote.length,
        practiced: true, questions: ['Saved question'], questionOffset: quote.length };
    }
    const state = { units, overview: [{ end: text.length, summary: 'Existing overview' }] };
    db.prepare('INSERT INTO analysis_passes VALUES (?,?,?)').run(path, version, JSON.stringify(state));
  }
  const state = path => JSON.parse(db.prepare('SELECT state FROM analysis_passes WHERE path=?').get(path).state);
  const save = (path, data) => db.prepare('UPDATE analysis_passes SET state=? WHERE path=?').run(JSON.stringify(data), path);
  return { db, entries, state, save };
}

test('upgrade snapshots a WAL index, repairs only affected reviews and inbound links, then resumes without repeating saved repairs', async t => {
  const reads = [];
  let failed = false;
  const s = await setup(t, { onPass(pass, data, input, res) {
    assert.equal(pass, 'review');
    assert.doesNotMatch(input, /UNRELATED|DO NOT REREAD/);
    const subject = input.split('Original:\n')[1].split('\nContext:')[0];
    reads.push(subject);
    if (subject.startsWith('<table>')) {
      assert.match(input, /C2 \(Limit\)=90/);
      if (!failed) {
        failed = true;
        res.writeHead(503).end('{"error":"service interrupted"}');
        return false;
      }
    }
    if (subject === 'Depends on formula') assert.match(input, /Linked original in A.md: \$\$/);
    return { review: note(1, 'Corrected') };
  } });
  const formula = '$$\nQ = \\frac{D}{2} - M\n$$';
  const table = '<table><tr><th>Name</th><th>Limit</th></tr><tr><td>Sample</td><td>90</td></tr></table>';
  const { db, entries, state, save } = await installPreviousIndex(t, s, {
    'A.md': ['UNRELATED', formula, table, 'Қарз олувчи'].join('\n\n'),
    'B.md': 'Depends on formula', 'C.md': 'DO NOT REREAD',
  });
  assert.equal(entries[0].blocks.length, 4);
  const b = state('B.md');
  b.units[1].links.push({ key: entries[0].key, path: 'A.md', firstId: 2, relationship: 'formula' });
  save('B.md', b);
  const read = db => db.prepare('SELECT * FROM sections ORDER BY path, firstId').all();
  const original = read(db);
  const init = await s.library();
  assert.ok(init.backup);
  const backupPath = join(s.root, '.turon/backups', init.backup);
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  assert.deepEqual(read(backup), original);
  assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal((await stat(backupPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(backup.prepare("SELECT state FROM analysis_passes WHERE path='B.md'").get().state), b);
  backup.close();
  assert.equal(init.documents[0].analysis.formats.remaining, 2);
  for (let i = 0; i < 100 && !failed; i++) await delay(25);
  assert.equal(failed, true);
  await delay(400);
  assert.equal(state('A.md').units[2].repair.done, true);
  assert.equal(state('A.md').units[3].reviews[0].title, 'Existing 3');
  await s.restart();
  const done = await s.waitFor('Ready');
  assert.equal(done.backup, init.backup);
  assert.equal(done.documents[0].analysis.formats.remaining, 0);
  assert.equal(state('A.md').units[3].reviews[0].title, 'Corrected');
  assert.equal(state('A.md').units[3].questions[0], 'Saved question');
  assert.equal(state('B.md').units[1].repair.dependent, true);
  assert.equal(s.studied.length, 0);
  assert.deepEqual(reads.sort(), [formula, table, table, 'Depends on formula'].sort());
  for (const i of [0, 3, 5]) assert.deepEqual(read(db)[i], original[i]);
  assert.equal(s.embedded.filter(input => input.includes('qarz oluvchi')).length, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM latin_vectors').get().n, 1);
  await fetch(s.url + '/api/library/repair', { method: 'POST' });
  await delay(250);
  assert.equal(reads.length, 4);
  assert.equal(s.embedded.length, 4);
  assert.doesNotMatch(JSON.stringify(await (await fetch(s.url + '/api/analysis/diagnostics')).json()), /before-formats-|A\.md|Қарз/);
});

test('upgrade resumes split extraction at the first unread part, leaving the saved overview, draft and old block untouched', async t => {
  const calls = [];
  const s = await setup(t, { onPass(pass) { assert.notEqual(pass, 'summary'); }, onStudy(res, input, data) {
    const range = data.format.properties.sections.items.properties.through;
    calls.push(range.minimum);
    assert.doesNotMatch(input, /SAVED FIRST|SAVED DRAFT/);
    return range.maximum;
  }, decide(data, input) {
    if (data.format?.properties.verifiedSections) {
      assert.match(input, /SAVED DRAFT/);
      return { verifiedSections: [note(2), note(3)] };
    }
  } });
  const { db, entries, state, save } = await installPreviousIndex(t, s, { 'A.md': 'SAVED FIRST\n\nSAVED DRAFT\n\n$$x=y$$' });
  db.exec('DELETE FROM sections WHERE firstId > 1');
  const saved = state('A.md');
  saved.retries = { sections: { stopped: true, failed: ['old'], context: 16384 } };
  delete saved.units[2];
  delete saved.units[3];
  save('A.md', saved);
  const job = { split: true, drafts: [note(2)], pending: [{ first: 3, last: 3 }] };
  db.prepare('INSERT INTO analysis_jobs VALUES (?,?,?)').run('A.md', entries[0].version, JSON.stringify(job));
  const init = await s.library();
  assert.equal(init.documents[0].analysis.last, 1);
  assert.equal(init.documents[0].analysis.recovered, 1);
  const backup = new DatabaseSync(join(s.root, '.turon/backups', init.backup), { readOnly: true });
  assert.deepEqual(JSON.parse(backup.prepare('SELECT state FROM analysis_jobs').get().state), job);
  backup.close();
  await s.waitFor('Ready');
  assert.deepEqual(calls, [3]);
  assert.deepEqual(state('A.md').overview, saved.overview);
  assert.deepEqual(state('A.md').units[1], saved.units[1]);
  assert.equal(db.prepare('SELECT count(*) n FROM sections').get().n, 3);
});

test('failed backup blocks changes before creating any new tables or sending a model request', async t => {
  const s = await setup(t);
  const { db } = await installPreviousIndex(t, s, { 'A.md': '$$a=b$$' });
  const before = db.prepare('SELECT * FROM analysis_passes').all();
  await writeFile(join(s.root, '.turon/backups'), 'directory cannot be created');
  const result = await s.library();
  assert.match(result.error, /backup could not be verified/);
  assert.deepEqual(db.prepare('SELECT * FROM analysis_passes').all(), before);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='format_upgrade'").get().n, 0);
  assert.equal(s.studied.length + s.embedded.length, 0);
});

test('HTML spans, repeated headers and display math survive legacy block boundaries without altering citations', () => {
  const formula = '$$\nQ = \\frac{D}{2}\n\n- M\n$$';
  const table = '<table><thead><tr><th rowspan=2>Ёш</th><th colspan=2>Миқдор</th></tr>'
    + '<tr><th>Min</th><th>Max</th></tr></thead><tbody>'
    + Array.from({ length: 120 }, (_, n) => '<tr><td rowspan="2">' + n + '</td><td>10</td><td>20</td></tr>\n<tr><td>15</td><td>25</td></tr>').join('\n')
    + '</tbody></table>';
  const doc = { path: 'mixed.md', text: 'Old clause\n\n' + formula + '\n\n' + table };
  const blocks = blocksFor(doc, 850, tokenCount);
  const result = scan(doc);
  assert.equal(result.rows.length, 242);
  assert.match(result.rows.at(-1).label, /C1 \(Ёш\)=119.*Миқдор \/ Min\)=15.*Миқдор \/ Max\)=25/);
  assert.equal(protectedEnd(doc, 0, doc.text.indexOf('frac')), doc.text.indexOf('$$'));
  const pieces = blocks.filter(block => block.start < result.math[0].end && block.end > result.math[0].start);
  assert.ok(pieces.length > 1);
  for (const block of pieces) {
    const span = original(doc, block, 1, tokenCount);
    assert.ok(span.prompt.includes(formula));
    assert.equal(span.source.text, doc.text.slice(block.start, block.end));
  }
  const last = blocks.at(-1);
  assert.match(readingAid(doc, last.start, last.end, 131072, tokenCount), /Миқдор \/ Max\)=25/);
  assert.equal(latin('Ўзбекистон ғазнаси Қарз Ҳуқуқ Ечим'), "o'zbekiston g'aznasi qarz huquq yechim");
  assert.equal(latin('O‘zbekiston'), latin('Ўзбекистон'));
  assert.equal(rankByMeaning([{ id: 1, vector: [0.9, 0.1] }, { id: 2, vector: [0, 1], latinVector: [1, 0] }], [[1, 0]])[0].id, 2);
});

test('an in-progress review repairs its affected prefix once and continues the unsaved suffix from the old offset', async t => {
  const prefix = '$$Q = x$$\n';
  const suffix = 'Qoida davom etadi.';
  const reads = [];
  const s = await setup(t, { onPass(pass, data, input) {
    if (pass === 'review') reads.push(input.split('Original:\n')[1].split('\nContext:')[0]);
    assert.ok(['review', 'questions'].includes(pass));
  } });
  const { db, state, save } = await installPreviousIndex(t, s, { 'A.md': prefix + suffix });
  const old = state('A.md');
  Object.assign(old.units[1], { checked: false, reviewOffset: prefix.length, practiced: false, questions: [], questionOffset: 0 });
  save('A.md', old);
  db.exec('UPDATE sections SET vector=NULL');
  await s.waitFor('Ready');
  assert.deepEqual(reads, [prefix, suffix]);
  assert.equal(state('A.md').units[1].reviews.length, 2);
  assert.equal(state('A.md').units[1].reviewOffset, prefix.length + suffix.length);
  await s.restart();
  await s.waitFor('Ready');
  assert.equal(reads.length, 2);
});

test('new Cyrillic files get an extra search vector and Cyrillic queries search both spellings', async t => {
  const s = await setup(t, { decide(data) {
    const schema = data.format?.properties;
    if (schema?.concepts) return { read: [1], lookup: true };
    if (schema?.verdict) return { verdict: 'supported', sources: [1], conclusion: 'Ha' };
  } });
  await writeFile(join(s.dir, 'A.md'), 'Қарз олувчи.');
  await s.waitFor('Ready');
  assert.equal(s.embedded.length, 2);
  assert.match(s.embedded[1], /qarz oluvchi/);
  await s.chat('Қарз олувчи ким?');
  assert.match(s.embedded.at(-2), /Қарз олувчи ким/);
  assert.match(s.embedded.at(-1), /qarz oluvchi kim/);
  await s.restart();
  await s.waitFor('Ready');
  assert.equal(s.embedded.length, 4);
});

test('mixed Latin OCR uses n and r while Cyrillic п and г keep their phonetic readings', () => {
  assert.equal(latin('aгiza, mijozпiпg, daгomadi, паспорт, гап'), 'ariza, mijozning, daromadi, pasport, gap');
  const raw = 'Ўзбек тили\nMijozпiпg aгizasi\ndaro-\nmad a\u200bb 0 \uFFFD';
  const scan = quality(raw, true);
  assert.deepEqual(scan.issues.map(issue => issue.kind), ['Mixed scripts', 'Mixed scripts', 'Possible split word', 'Hidden character', 'Unreadable character']);
  assert.equal(scan.mixed, 2);
  assert.equal(scan.cyrillicWords, 2);
  assert.deepEqual(scan.issues.slice(0, 2).map(i => [i.guess, i.line, i.column]), [['Mijozning', 2, 1], ['arizasi', 2, 11]]);
  assert.match(spellingAid('aгiza'), /aгiza → ariza/);
  assert.doesNotMatch(spellingAid('aгiza'), /Latin search alias/);
  assert.equal(quality('To‘lov, g‘oya, Oʻzbekiston, паспорт, гап').count, 0);
});

test('quality findings stay in the local preview and never change source text or diagnostic data', async t => {
  const s = await setup(t);
  const text = 'Confideпtial aгiza';
  await writeFile(join(s.dir, 'A.md'), text);
  const info = await s.waitFor('Ready');
  assert.equal(info.documents[0].analysis.quality.count, 2);
  assert.equal(info.documents[0].analysis.quality.issues, undefined);
  const preview = await (await fetch(s.url + '/api/document?file=A.md')).json();
  assert.equal(preview.text, text);
  assert.equal(preview.quality.issues[1].guess, 'ariza');
  const shared = await listen(t, createApiHandler(s.root, { authorize: () => ({}) }));
  assert.equal((await (await fetch(shared + '/api/document?file=A.md')).json()).quality, undefined);
  const raw = await (await fetch(s.url + '/api/analysis/diagnostics')).text();
  assert.doesNotMatch(raw, /aгiza|ariza|Confide|guess|Mixed scripts|quality/);
});

test('replacements retain both sides of sparse edits, vectors and shifted citations across restart', async t => {
  const seen = [];
  const s = await setup(t, {
    onPass(pass, data, input) {
      assert.doesNotMatch(input, /UNTOUCHED/);
      seen.push(pass);
    },
    onStudy(res, input, data) {
      assert.doesNotMatch(input, /UNTOUCHED/);
      const { minimum, maximum } = data.format.properties.sections.items.properties.through;
      seen.push([minimum, maximum]);
      if (minimum === 5 && !seen.includes('disconnected')) {
        seen.push('disconnected');
        res.writeHead(503).end('{"error":"interrupted"}');
        return false;
      }
      return maximum;
    },
  });
  const path = 'A.md';
  const contents = ['UNTOUCHED ONE', 'daгomad', 'UNTOUCHED TWO', 'mijozпiпg', 'UNTOUCHED THREE'];
  const { db, state } = await installPreviousIndex(t, s, { [path]: contents.join('\n\n'), 'B.md': 'UNTOUCHED DOC' });
  const before = await s.waitFor('Ready');
  const get = db => db.prepare('SELECT * FROM sections WHERE path=? ORDER BY firstId').all(path);
  const baseline = get(db);
  const unchanged = state(path).units[3];
  const revised = ['UNTOUCHED ONE', 'daromad', 'Another condition', 'UNTOUCHED TWO', 'mijozning', 'UNTOUCHED THREE'].join('\n\n');
  await writeFile(join(s.dir, path), revised);
  const start = await s.library();
  assert.equal(start.backup, before.backup);
  assert.ok(start.replacement && start.replacement !== before.backup);
  assert.equal(start.documents[0].analysis.revision.kept, 3);
  const copy = new DatabaseSync(join(s.root, '.turon/backups', start.replacement), { readOnly: true });
  assert.deepEqual(get(copy), baseline);
  assert.equal(copy.prepare('SELECT text FROM document_sources WHERE path=?').get(path).text, contents.join('\n\n'));
  copy.close();
  for (let i = 0; i < 120 && !seen.includes('disconnected'); i++) await delay(25);
  assert.ok(seen.includes('disconnected'), JSON.stringify(seen));
  await delay(100);
  await s.restart();
  const ready = await s.waitFor('Ready');
  assert.equal(ready.replacement, start.replacement);
  assert.deepEqual(seen.filter(Array.isArray), [[2,3], [5,5], [5,5]]);
  assert.equal(seen.filter(x => x === 'summary').length, 1);
  assert.equal(seen.filter(x => x === 'review').length, 2);
  const result = get(db);
  assert.deepEqual(result.map(r => r.firstId), [1,2,4,5,6]);
  assert.equal(JSON.parse(result[2].block).startLine, 7);
  for (const r of result) {
    const loc = JSON.parse(r.block);
    assert.equal(revised.slice(loc.start, loc.end), r.quote);
  }
  assert.deepEqual(result[2].vector, baseline[2].vector);
  assert.deepEqual(state(path).units[4].questions, unchanged.questions);
  assert.equal(s.embedded.filter(e => e.includes('UNTOUCHED')).length, 0);
  assert.equal(s.studied.some(p => p === 'B.md'), false);
  assert.doesNotMatch(await (await fetch(s.url + '/api/analysis/diagnostics')).text(), /replacement-|mijoz|daromad/);
});

test('replacement backup failure leaves the previous sources, jobs and sections intact', async t => {
  const s = await setup(t);
  const file = join(s.dir, 'A.md');
  await writeFile(file, 'Mijozпiпg');
  await s.waitFor('Ready');
  const db = new DatabaseSync(join(s.root, '.turon/knowledge.sqlite'));
  t.after(() => db.close());
  const tables = ['sections','analysis_jobs','document_sources','analysis_passes','latin_vectors'];
  const records = () => tables.map(table => db.prepare('SELECT * FROM ' + table).all());
  const before = records();
  await writeFile(join(s.root, '.turon/backups'), 'blocked');
  await writeFile(file, 'Mijozning');
  const response = await s.library();
  assert.match(response.error, /backup could not be verified/);
  await delay(150);
  assert.deepEqual(records(), before);
  assert.equal(s.studied.length, 1);
});

test('direct dependents are reviewed while unchanged cross-document links follow shifted IDs', async t => {
  const checks = [];
  const s = await setup(t, { onPass(pass, data, input) {
    if (pass === 'review') checks.push(input.split('Original:\n')[1].split('\nContext:')[0]);
  } });
  const { state, save, entries } = await installPreviousIndex(t, s, {
    'A.md': 'Old\n\nStable', 'B.md': 'Direct dependency', 'C.md': 'Unrelated',
  });
  for (const [path, firstId] of [['B.md', 1], ['C.md', 2]]) {
    const saved = state(path);
    saved.units[1].links = [{ key: entries[0].key, firstId, path: 'A.md', relationship: 'definition' }];
    save(path, saved);
  }
  await s.waitFor('Ready');
  await writeFile(join(s.dir, 'A.md'), 'New\n\nNew clause\n\nStable');
  await s.waitFor('Ready');
  assert.deepEqual(checks.sort(), ['Direct dependency','New\n\nNew clause']);
  assert.equal(state('C.md').units[1].links[0].firstId, 3);
  assert.notEqual(state('C.md').units[1].links[0].key, entries[0].key);
  assert.deepEqual(s.studied, ['A.md']);
});

test('a correction during split extraction preserves the later draft and its pending block across restarts', async t => {
  const observed = [];
  let interrupted = false;
  const s = await setup(t, { onStudy(res, input, data) {
    const { minimum, maximum } = data.format.properties.sections.items.properties.through;
    observed.push([minimum, maximum]);
    if (!interrupted) {
      interrupted = true;
      res.writeHead(503).end('{"error":"pause"}');
      return false;
    }
    assert.doesNotMatch(input, /Draft body|Stable saved/);
    return maximum;
  }, decide(data, input) {
    if (data.format?.properties.verifiedSections) {
      assert.match(input, /Draft body/);
      assert.match(input, /OLD DRAFT NOTE/);
      return { verifiedSections: [note(4), note(5)] };
    }
  } });
  const { db, entries, state, save } = await installPreviousIndex(t, s, { 'S.md': 'Bad п\n\nStable saved\n\nDraft body\n\nUnfinished' });
  db.exec('DELETE FROM sections WHERE firstId>2');
  const saved = state('S.md');
  delete saved.units[3];
  delete saved.units[4];
  save('S.md', saved);
  const job = { split: true, pending: [{ first: 4, last: 4 }], drafts: [note(3,'OLD DRAFT NOTE')] };
  db.prepare('INSERT INTO analysis_jobs VALUES (?,?,?)').run('S.md', entries[0].version, JSON.stringify(job));
  await s.waitFor('Retry pending');
  await writeFile(join(s.dir, 'S.md'), 'Corrected\n\nAdded\n\nStable saved\n\nDraft body\n\nUnfinished');
  await s.restart();
  const info = await s.waitFor('Ready');
  assert.equal(info.documents[0].analysis.count, 4);
  assert.deepEqual(observed, [[4,4], [1,2], [5,5]]);
  assert.equal(db.prepare('SELECT count(*) n FROM analysis_jobs').get().n, 0);
  assert.equal(db.prepare('SELECT quote FROM sections WHERE firstId=3').get().quote, 'Stable saved');
});

test('partial overview updates the affected part without reading previously saved unchanged text again', async t => {
  const seen = [];
  let interrupted = false;
  const s = await setup(t, { onPass(pass, data, input, res) {
    if (pass !== 'summary') return;
    seen.push(input);
    if (!interrupted) {
      interrupted = true;
      res.writeHead(503).end('{"error":"pause"}');
      return false;
    }
  } });
  const { db, state, save } = await installPreviousIndex(t, s, { 'P.md': 'Old\n\nSAVED PORTION\n\nUnread portion' });
  db.exec('DELETE FROM sections');
  const old = state('P.md');
  old.units = {};
  old.overview[0].end = 'Old\n\nSAVED PORTION\n\n'.length;
  save('P.md', old);
  await s.waitFor('Retry pending');
  await writeFile(join(s.dir, 'P.md'), 'Corrected content\n\nSAVED PORTION\n\nUnread portion');
  await s.restart();
  await s.waitFor('Ready');
  assert.equal(seen.length, 3);
  assert.match(seen[1], /Current excerpt \(use\): Corrected content/);
  assert.match(seen[2], /Unread portion/);
  for (const input of seen) assert.doesNotMatch(input, /SAVED PORTION/);
});

function correctionRequest(preview, issue, replacement) {
  return {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: preview.revision, ...issue, replacement }),
  };
}

test('manual correction saves just one occurrence, with original encoding, permissions and a verified backup', async t => {
  const s = await setup(t);
  await mkdir(join(s.dir, 'Nested'));
  const path = 'Nested/A b.md';
  const file = join(s.dir, path);
  const raw = '\uFEFFQoidalар\r\n\n🗂️ aгiza aгiza.\rdaro-\r\n  mad a\u200bb\n';
  await writeFile(file, raw, { mode: 0o640 });
  const url = s.url + '/api/document?' + new URLSearchParams({ file: path });
  const preview = await (await fetch(url)).json();
  const issue = preview.quality.issues[2];
  assert.equal(issue.token, 'aгiza');
  const request = correctionRequest(preview, issue, 'Arizalar');
  const responses = await Promise.all([fetch(url, request), fetch(url, request)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const edited = await responses.find(r => r.ok).json();
  const expected = raw.replace('aгiza.', 'Arizalar.');
  assert.equal(await readFile(file, 'utf8'), expected);
  assert.equal((await stat(file)).mode & 0o777, 0o640);
  assert.deepEqual(await (await fetch(url)).json(), edited);
  assert.equal(edited.quality.count, preview.quality.count - 1);
  assert.notEqual(edited.revision, preview.revision);
  const info = await s.library();
  const folder = join(s.root, '.turon/backups');
  assert.deepEqual(await readdir(folder), [info.replacement]);
  const copy = new DatabaseSync(join(folder, info.replacement), { readOnly: true });
  assert.equal(copy.prepare('SELECT text FROM document_sources WHERE path=?').get(path).text, preview.text);
  copy.close();

  const split = edited.quality.issues.find(i => i.kind === 'Possible split word');
  assert.equal(split.token, 'daro-\n  mad');
  const joined = await (await fetch(url, correctionRequest(edited, split, 'daromad'))).json();
  const hidden = joined.quality.issues.find(i => i.kind === 'Hidden character');
  assert.ok(hidden);
  const removed = await fetch(url, correctionRequest(joined, hidden, ''));
  assert.equal(removed.status, 200);
  assert.equal(await readFile(file, 'utf8'), expected.replace('daro-\r\n  mad a\u200bb', 'daromad ab'));
  await s.waitFor('Ready');
});

test('corrections reject visitors, forged positions, traversal, symlinks and stale previews', async t => {
  const s = await setup(t);
  const file = join(s.dir, 'A.txt');
  const text = 'Keep aгiza\n';
  await writeFile(file, text);
  const route = '/api/document?file=';
  const url = s.url + route + 'A.txt';
  const preview = await (await fetch(url)).json();
  const issue = preview.quality.issues[0];
  const request = correctionRequest(preview, issue, 'ariza');
  const shared = await listen(t, createApiHandler(s.root, { authorize: () => ({}) }));
  assert.equal((await fetch(shared + route + 'A.txt', request)).status, 403);
  assert.equal((await (await fetch(shared + route + 'A.txt')).json()).revision, undefined);
  assert.equal((await fetch(url, { ...request, headers: { ...request.headers, Origin: 'https://other.example' } })).status, 403);
  assert.equal((await fetch(url, correctionRequest(preview, { column: 1, line: 1, token: 'Keep' }, 'Gone'))).status, 409);
  for (const bad of [null, '', 'aгiza', 'a\nb', '\0', '\uD800']) {
    assert.equal((await fetch(url, correctionRequest(preview, issue, bad))).status, 400);
  }
  const other = join(s.root, 'outside.txt');
  await writeFile(other, text);
  await symlink(other, join(s.dir, 'link.txt'));
  for (const f of ['../outside.txt', 'link.txt']) {
    assert.equal((await fetch(s.url + route + encodeURIComponent(f), request)).status, 409);
  }
  assert.equal(await readFile(other, 'utf8'), text);
  assert.equal(await readFile(file, 'utf8'), text);
  await writeFile(file, 'Keep aгiza\r\n');
  assert.equal((await fetch(url, request)).status, 409);
  assert.equal(await readFile(file, 'utf8'), 'Keep aгiza\r\n');
});

test('manual edits preserve the original if backup fails and roll back the index on file write failure', async t => {
  const s = await setup(t);
  const file = join(s.dir, 'A.md');
  const raw = 'Mijozпiпg';
  await writeFile(file, raw);
  await s.waitFor('Ready');
  const url = s.url + '/api/document?file=A.md';
  const preview = await (await fetch(url)).json();
  const request = correctionRequest(preview, preview.quality.issues[0], 'Mijozning');
  const folder = join(s.root, '.turon/backups');
  await writeFile(folder, 'blocked');
  const blocked = await fetch(url, request);
  assert.match((await blocked.json()).error, /backup could not be verified/);
  assert.equal(await readFile(file, 'utf8'), raw);
  await rm(folder);
  await chmod(file, 0o444);
  const denied = await fetch(url, request);
  assert.match((await denied.json()).error, /read-only/);
  const db = new DatabaseSync(join(s.root, '.turon/knowledge.sqlite'), { readOnly: true });
  assert.equal(db.prepare('SELECT text FROM document_sources').get().text, raw);
  assert.equal(db.prepare('SELECT quote FROM sections').get().quote, raw);
  db.close();
  assert.deepEqual(await readdir(s.dir), ['A.md']);
  assert.equal(await readFile(file, 'utf8'), raw);
  await chmod(file, 0o600);
  assert.equal((await fetch(url, request)).status, 200);
  await s.waitFor('Ready');
  assert.equal(await readFile(file, 'utf8'), 'Mijozning');
});
