import { fileRevision, prepareCorrection } from './correction.js';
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

function decode(path, bytes, signature) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
  if (text.includes('\0')) throw new Error('Expected a text file');
  return { signature, path, text, size: bytes.length, digest: fileRevision(text), revision: fileRevision(bytes) };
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
            const after = await handle.stat();
            if (signature !== [after.ino, after.size, after.mtimeMs, after.ctimeMs].join(':') || bytes.length !== after.size) {
              throw new Error('Document changed during the scan.');
            }
            cached = decode(path, bytes, signature);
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

  // A scan started before a save must never publish an older version after it.
  let pending = Promise.resolve();
  function exclusive(task) {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  }

  function correct(path, change, commit) {
    return exclusive(async () => {
      const { documents, skipped } = await refresh();
      const original = documents.find(doc => doc.path === path);
      if (!original) throw Object.assign(new Error('This file is no longer available in Library.'), { status: 409 });
      const { bytes, save } = prepareCorrection(join(root, original.path), original, change);
      const updated = decode(path, bytes);
      const next = documents.map(doc => doc === original ? updated : doc);
      let saved = false;
      try {
        commit(documents, next, skipped, () => {
          save();
          saved = true;
          cache.delete(path);
        });
      } catch (error) {
        if (!saved) throw error;
        return { ...updated, warning: 'File saved. Refresh Library to retry updating the index.' };
      }
      if (!saved) throw new Error('Could not verify the document backup. Refresh Library and try again.');
      return updated;
    });
  }

  return { root, refresh: () => exclusive(refresh), correct };
}
