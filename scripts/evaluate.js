import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApiHandler } from '../server/api.js';
import { readNdjson } from '../shared/ndjson.js';
import { cases, fixtures } from './uzbek-cases.js';

const root = await mkdtemp(join(await realpath(tmpdir()), 'turon-uzbek-'));
const server = createServer(createApiHandler(root));
try {
  await mkdir(join(root, 'library'));
  for (const [path, text] of Object.entries(fixtures)) await writeFile(join(root, 'library', path), text);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const status = await (await fetch(url + '/api/status')).json();
  if (!status.connected) throw new Error(status.error);
  console.log('Analyzing fictional documents with ' + status.model + ' in a temporary library.');
  let previous;
  while (true) {
    const info = await (await fetch(url + '/api/library')).json();
    if (info.error) throw new Error(info.error);
    const failure = info.documents.find(d => d.analysis.error);
    if (failure) throw new Error(failure.analysis.error);
    const done = info.documents.filter(d => ['Ready', 'Indexed'].includes(d.analysis.stage)).length;
    if (done !== previous) console.log(done + ' of ' + info.documents.length + ' files analyzed.');
    previous = done;
    if (done === Object.keys(fixtures).length) {
      if (info.embeddings.error) console.warn(info.embeddings.error);
      break;
    }
    await delay(2000);
  }
  let passed = 0;
  const mode = process.argv.includes('--deep') ? 'deep' : 'fast';
  for (const { question, files, answer } of cases) {
    const started = performance.now();
    const response = await fetch(url + '/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, messages: [{ role: 'user', content: question }] }),
    });
    let content = '';
    let sources = [];
    console.log('\n' + question);
    for await (const event of readNdjson(response.body)) {
      if (event.error) throw new Error(event.error);
      if (event.type === 'progress') console.log('  ' + event.stage);
      if (event.type === 'delta') content += event.text;
      if (event.type === 'sources') sources = event.sources;
    }
    const ids = Array.from(content.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)).flatMap(m => m[1].split(',').map(Number));
    const cited = sources.filter(s => ids.includes(s.id)).map(s => s.path);
    const match = answer.test(content.trim().split('\n')[0]) && files.every(f => cited.includes(f));
    if (match) passed++;
    console.log(content + '\n' + (match ? 'Matched' : 'Review manually') + ' · ' + files.join(', ') + ' · ' + ((performance.now() - started) / 1000).toFixed(1) + ' s');
  }
  console.log('\n' + passed + '/' + cases.length + ' matched the expected first-line pattern and cited files. Check the explanations manually.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections();
  await rm(root, { recursive: true, force: true });
}
