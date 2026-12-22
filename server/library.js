import { open, readdir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const extensions = new Set(['.txt', '.text', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.log', '.rst']);
const stopWords = new Set('a an and are as at be by can could did do does for from had has have how i in is it its me my of on or our please should tell than that the their them then there these they this to us was were what when where which who why will with would you your'.split(' '));

export function terms(text) {
  return text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function searchTerms(text) {
  return terms(text).filter((term) => !stopWords.has(term));
}

function makePassages(text, path) {
  const lines = text.split('\n').flatMap((line, index) => (
    (line.match(/[\s\S]{1,1000}/gu) ?? ['']).map((part) => ({ part, line: index + 1 }))
  ));
  const titleTerms = new Set(terms(path));
  const passages = [];

  for (let start = 0; start < lines.length;) {
    let end = start;
    let size = 0;
    while (end < lines.length && size + lines[end].part.length <= 2400) {
      size += lines[end++].part.length + 1;
    }

    const excerpt = lines.slice(start, end);
    const first = excerpt.findIndex(({ part }) => part.trim());
    if (first !== -1) {
      const last = excerpt.findLastIndex(({ part }) => part.trim());
      const content = excerpt.slice(first, last + 1).map(({ part, line }, index) => (
        index > 0 && line !== excerpt[first + index - 1].line ? '\n' + part : part
      )).join('').trim();
      const frequencies = new Map();
      let length = 0;
      for (const term of terms(content)) {
        frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
        length += 1;
      }
      passages.push({
        path, text: content, startLine: excerpt[first].line, endLine: excerpt[last].line,
        frequencies, length, titleTerms,
      });
    }

    if (end === lines.length) break;
    const overlap = end - start > 2 && lines[end - 1].part.length < 450 ? 1 : 0;
    start = end - overlap;
  }

  return passages;
}

async function listFiles(directory, root, files) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) await listFiles(fullPath, root, files);
    if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      files.push({ fullPath, path: relative(root, fullPath) });
    }
  }
}

export function createLibrary(root) {
  const cache = new Map();

  async function refresh() {
    const entries = [];
    // Keep the library rooted in this project even if someone replaces it with a symlink.
    if (await realpath(root).catch(() => null) === resolve(root)) {
      await listFiles(root, root, entries);
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));

    const documents = [];
    const skipped = [];
    for (const { fullPath, path } of entries) {
      try {
        const resolvedPath = await realpath(fullPath);
        if (resolvedPath !== fullPath) continue;
        const file = await stat(fullPath);
        const signature = [file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':');
        let cached = cache.get(path);
        if (cached?.signature !== signature) {
          const handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const bytes = await handle.readFile();
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
            if (text.includes('\0')) throw new Error('Expected a text file');
            cached = { signature, path, text, size: file.size, passages: makePassages(text, path) };
            cache.set(path, cached);
          } finally {
            await handle.close();
          }
        }
        documents.push(cached);
      } catch (error) {
        if (error.code !== 'ENOENT') skipped.push(path);
      }
    }
    const available = new Set(documents.map(({ path }) => path));
    for (const path of cache.keys()) {
      if (!available.has(path)) cache.delete(path);
    }
    return { documents, skipped };
  }

  return { root, refresh };
}

const queryWords = new Set('doc docs document documents file files report reports explain explains mention mentions discuss discusses cover covers describe describes'.split(' '));

export function rankPassages(passages, question, earlierQuestions) {
  const query = new Map();
  for (const [text, weight] of [...earlierQuestions.map((text) => [text, 0.25]), [question, 1]]) {
    for (const term of searchTerms(text)) {
      if (queryWords.has(term)) continue;
      query.set(term, weight);
      // Match simple English plurals such as "loans" against "loan" in the text or title.
      if (/^[a-z]{3,}s$/.test(term) && !term.endsWith('ss')) {
        const singular = term.slice(0, -1);
        query.set(singular, Math.max(query.get(singular) ?? 0, weight * 0.8));
      }
    }
  }
  const frequency = new Map();
  for (const passage of passages) {
    for (const term of query.keys()) {
      if (passage.frequencies.has(term)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    }
  }

  const average = passages.reduce((sum, passage) => sum + passage.length, 0) / passages.length || 1;
  return passages.map((passage) => {
    let score = 0;
    for (const [term, weight] of query) {
      const count = passage.frequencies.get(term) ?? 0;
      const inverseFrequency = Math.log(1 + (passages.length - (frequency.get(term) ?? 0) + 0.5) / ((frequency.get(term) ?? 0) + 0.5));
      score += weight * inverseFrequency * (
        (count * 2.2) / (count + 1.2 * (0.25 + 0.75 * passage.length / average))
        + (passage.titleTerms.has(term) ? 0.7 : 0)
      );
    }
    return { passage, score };
  }).sort((a, b) => b.score - a.score);
}
