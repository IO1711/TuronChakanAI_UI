import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { quality } from './uzbek.js';

export const fileRevision = bytes => createHash('sha256').update(bytes).digest('hex');

function conflict() {
  return Object.assign(new Error('This document changed. Reload it and check the finding again.'), { status: 409 });
}

// Locations refer to the preview's UTF-16 columns and normalized newlines.
// Splice the original bytes so a BOM and even mixed line endings survive.
export function prepareCorrection(path, document, change) {
  if (!document || document.revision !== change?.revision) throw conflict();
  const { line, column, token, replacement } = change;
  const issue = quality(document.text, true).issues.find(i =>
    i.line === line && i.column === column && i.token === token);
  if (!issue) throw conflict();
  if (typeof replacement !== 'string' || !replacement.isWellFormed() || /[\0\r\n]/.test(replacement)
      || replacement === token || (!replacement.trim() && issue.kind !== 'Hidden character')) {
    throw new Error('Enter a different correction on one line.');
  }
  const { bytes } = readOriginal(path);
  if (fileRevision(bytes) !== document.revision) throw conflict();
  const raw = bytes.toString('utf8');
  const lines = raw.matchAll(/\r\n?|\n/g);
  let start = raw.startsWith('\uFEFF') ? 1 : 0;
  for (let i = 1; i < line; i++) {
    const match = lines.next().value;
    start = match.index + match[0].length;
  }
  start += column - 1;
  const end = start + token.length + (token.includes('\n') && raw.startsWith('\r\n', start + token.indexOf('\n')) ? 1 : 0);
  if (raw.slice(start, end).replace(/\r\n?/g, '\n') !== token) throw conflict();
  const edited = raw.slice(0, start) + replacement + raw.slice(end);
  if (!edited.trim()) throw new Error('This correction would leave the document empty.');
  const result = Buffer.from(edited);
  return { bytes: result, save: () => replaceOriginal(path, bytes, result) };
}

function readOriginal(path) {
  if (realpathSync(path) !== path) throw conflict();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw conflict();
    return { info, bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

// Called synchronously inside the index transaction, after backup verification.
function replaceOriginal(path, original, edited) {
  const temp = join(dirname(path), '.turon-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, edited);
      const { info, bytes } = readOriginal(path);
      if (!bytes.equals(original)) throw conflict();
      if (!(info.mode & 0o222)) throw new Error('This document is read-only.');
      fchmodSync(fd, info.mode & 0o777);
      fsyncSync(fd);
      const current = lstatSync(path);
      if (info.ino !== current.ino || info.ctimeMs !== current.ctimeMs || realpathSync(path) !== path) throw conflict();
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* Never remove the original. */ }
    throw error;
  }
}
