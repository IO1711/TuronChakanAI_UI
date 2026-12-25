import { quality } from './uzbek.js';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync, renameSync, openSync, closeSync, fsyncSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

// VACUUM INTO snapshots the committed SQLite view, including WAL pages. Do
// this BEFORE any schema change or library reconciliation. Never overwrite a
// previous snapshot and never mark this installation upgraded on failure.
export function snapshot(db, dir, label) {
  const folder = join(dir, 'backups');
  const name = 'before-' + label + '-' + Date.now() + '-' + randomUUID() + '.sqlite';
  const temp = join(folder, name + '.partial');
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw new Error();
    chmodSync(folder, 0o700);
    closeSync(openSync(temp, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(temp);
    const copy = new DatabaseSync(temp, { readOnly: true });
    try {
      const checks = copy.prepare('PRAGMA integrity_check').all();
      if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw new Error();
      for (const table of ['sections', 'analysis_jobs', 'analysis_passes', 'analysis_events', 'latin_vectors', 'document_sources', 'revision_state']) {
        if (!has(db, table)) continue;
        const query = 'SELECT count(*) AS n FROM ' + table;
        if (db.prepare(query).get().n !== copy.prepare(query).get().n) throw new Error();
      }
    } finally { copy.close(); }
    const fd = openSync(temp, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, join(folder, name));
    return name;
  } catch {
    throw new Error('Knowledge backup could not be verified. Analysis is paused. Check disk space and access to .turon/backups, then refresh Library.');
  }
}

function has(db, name) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function initializeDatabase(db, dir) {
  db.exec('PRAGMA busy_timeout=3000');
  if (has(db, 'revision_state')) return;
  const priorFormats = has(db, 'format_upgrade');
  const existing = ['sections', 'analysis_jobs', 'analysis_passes'].some(name => has(db, name));
  const backup = existing ? snapshot(db, dir, 'incremental') : null;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sections (
        path TEXT, version TEXT, firstId INTEGER, lastId INTEGER, total INTEGER,
        block TEXT, quote TEXT, card TEXT, vector BLOB, PRIMARY KEY(path,firstId));
      CREATE TABLE IF NOT EXISTS analysis_jobs (path TEXT PRIMARY KEY, version TEXT, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS analysis_passes (path TEXT PRIMARY KEY, version TEXT, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS analysis_events (id INTEGER PRIMARY KEY, stats TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS latin_vectors (path TEXT, version TEXT, firstId INTEGER, vector BLOB NOT NULL, PRIMARY KEY(path,firstId));
      CREATE TABLE IF NOT EXISTS format_upgrade (backup TEXT);
      CREATE TABLE document_sources (path TEXT PRIMARY KEY, version TEXT NOT NULL, text TEXT NOT NULL, absentAt INTEGER);
      CREATE TABLE revision_state (upgrade TEXT, replacement TEXT);
    `);
    // Older aliases applied phonetic transcription to embedded OCR
    // glyphs. Regenerate only those secondary vectors, never the original.
    if (priorFormats) {
      const reset = db.prepare('DELETE FROM latin_vectors WHERE path=? AND firstId=?');
      for (const { path, state } of db.prepare('SELECT path,state FROM analysis_passes').all()) {
        const passes = JSON.parse(state);
        let changed = false;
        for (const row of db.prepare('SELECT firstId,quote FROM sections WHERE path=?').all(path)) {
          if (!quality(row.quote).mixed) continue;
          reset.run(path, row.firstId);
          const unit = passes.units[row.firstId];
          if (unit?.latinEmbedding) {
            delete unit.latinEmbedding;
            changed = true;
          }
        }
        if (changed) db.prepare('UPDATE analysis_passes SET state=? WHERE path=?').run(JSON.stringify(passes), path);
      }
    }
    if (!priorFormats) db.prepare('INSERT INTO format_upgrade VALUES (?)').run(backup);
    db.prepare('INSERT INTO revision_state VALUES (?,NULL)').run(backup);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
