import { initializeDatabase } from './upgrade.js';
import { cyrillic, latin } from './uzbek.js';
import { scan } from './formats.js';
import { reconcile, frontier, documentKey } from './revisions.js';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EMBEDDING_MODEL } from '../shared/ollama.js';
import { failureReason, startActivity, technicalEvent } from './activity.js';
import { prepareAttempt, recoverAttempt } from './recovery.js';
import { reasons } from '../shared/activity.js';
import { blocksFor } from './sections.js';
import { tokenCount } from './context.js';
import { enrich, newPasses, nextPass, runPass, textWindow, planRepairs } from './passes.js';
import { advanceAnalysis, AnalysisLimit, fields } from './analysis.js';

function database(root) {
  const dir = join(root, '.turon');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'knowledge.sqlite');
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  try {
    initializeDatabase(db, dir);
    db.exec('PRAGMA secure_delete=ON');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

const version = (doc, settings) => JSON.stringify([1, doc.digest, settings.model, EMBEDDING_MODEL]);
const describe = (card) => fields.map(k => card[k]).filter(Boolean).join(' | ');
export function embeddingText(row) {
  return [row.path, row.block.context, describe(row.card), row.quote].filter(Boolean).join('\n');
}

function vectorFrom(data) {
  return data ? new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)) : null;
}

function decode(row) {
  return {
    firstId: row.firstId, lastId: row.lastId, path: row.path, block: JSON.parse(row.block), card: JSON.parse(row.card), quote: row.quote,
    vector: vectorFrom(row.vector), latinVector: vectorFrom(row.latinVector),
  };
}

// Use the original sections table and version key so older installations
// resume at exactly the same block. Drafts never become searchable evidence.
function checkpoint(db, item, { rows, job }) {
  const { doc, version: key, total } = item;
  db.exec('BEGIN IMMEDIATE');
  try {
    const insert = db.prepare('INSERT INTO sections VALUES (?,?,?,?,?,?,?,?,NULL)');
    for (const row of rows) {
      insert.run(doc.path, key, row.first, row.last, total, JSON.stringify(row.block), row.quote, JSON.stringify(row.card));
    }
    if (job) db.prepare('INSERT OR REPLACE INTO analysis_jobs VALUES (?,?,?)').run(doc.path, key, JSON.stringify(job));
    else db.prepare('DELETE FROM analysis_jobs WHERE path=? AND version=?').run(doc.path, key);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  item.job = job;
  for (const row of rows) item.rows.push({ path: doc.path, firstId: row.first, lastId: row.last, block: row.block, card: row.card });
  for (const row of rows) if (cyrillic(row.quote)) item.latinPending.add(row.first);
  item.count += rows.length;
  if (rows.length) {
    item.rows.sort((a, b) => a.firstId - b.firstId);
    item.last = frontier(item.rows);
  }
}

function savePasses(db, item) {
  db.prepare('INSERT OR REPLACE INTO analysis_passes VALUES (?,?,?)')
    .run(item.doc.path, item.version, JSON.stringify(item.passes));
}

// Commit replacements with the removal of obsolete search vectors. The
// previous interpretation stays readable until the final repair window.
function commitRepair(db, item, firstId) {
  const args = [item.doc.path, item.version, firstId];
  db.exec('BEGIN IMMEDIATE');
  try {
    const updated = db.prepare('UPDATE sections SET vector=NULL WHERE path=? AND version=? AND firstId=? AND vector IS NOT NULL').run(...args);
    const removed = db.prepare('DELETE FROM latin_vectors WHERE path=? AND version=? AND firstId=?').run(...args);
    savePasses(db, item);
    db.exec('COMMIT');
    item.vectors -= updated.changes;
    if (removed.changes) item.latinPending.add(firstId);
  } catch (error) {
    db.exec('ROLLBACK');
    item.reload = true;
    throw error;
  }
}

// Long model-selected sections may exceed the embedding model's input
// window. Pool all pieces into one normalized vector, retaining progress.
async function embedStep(item, db, settings, embed, checkEmbedding, signal) {
  const alias = item.vectors === item.count;
  item.stage = alias ? 'Indexing Latin spellings' : 'Embedding';
  const args = [item.doc.path, item.version];
  const row = alias
    ? db.prepare('SELECT * FROM sections WHERE path=? AND version=? AND firstId=?').get(...args, item.latinPending.values().next().value)
    : db.prepare('SELECT * FROM sections WHERE path=? AND version=? AND vector IS NULL ORDER BY firstId LIMIT 1').get(...args);
  if (!row) return;
  await checkEmbedding(settings, signal);
  const unit = item.passes.units[row.firstId];
  const original = embeddingText(enrich(decode(row), unit));
  const input = alias ? latin(original) : original;
  const key = alias ? 'latinEmbedding' : 'embedding';
  const pending = unit[key] ?? { offset: 0, budget: 8192, sum: [] };
  const part = textWindow(input.slice(pending.offset), pending.budget);
  let vector;
  try {
    [vector] = await embed(settings, [part], signal);
  } catch (error) {
    if (!/context length|input length|input.*too long|exceeds.*context/i.test(error.message) || pending.budget <= 1) throw error;
    const smaller = Math.floor(Math.min(pending.budget, tokenCount(part)) / 2);
    if (!smaller) throw error;
    pending.budget = smaller;
    unit[key] = pending;
    savePasses(db, item);
    return 'smaller';
  }
  signal.throwIfAborted();
  if (pending.sum.length && pending.sum.length !== vector.length) throw new Error('Embedding dimensions changed during analysis.');
  const sum = vector.map((n, i) => n + (pending.sum[i] ?? 0));
  const offset = pending.offset + part.length;
  if (offset < input.length) {
    unit[key] = { ...pending, offset, sum };
    savePasses(db, item);
    return;
  }
  const magnitude = Math.sqrt(sum.reduce((s, n) => s + n * n, 0)) || 1;
  const vectorData = new Float32Array(sum.map(n => n / magnitude));
  if (alias) {
    db.prepare('INSERT OR REPLACE INTO latin_vectors VALUES (?,?,?,?)').run(...args, row.firstId, vectorData);
    item.latinPending.delete(row.firstId);
  } else {
    db.prepare('UPDATE sections SET vector=? WHERE path=? AND version=? AND firstId=?')
      .run(vectorData, ...args, row.firstId);
    item.vectors++;
  }
  if (unit[key]) {
    delete unit[key];
    savePasses(db, item);
  }
}

const needsEmbedding = item => item.vectors < item.count || item.latinPending.size > 0;

export function createKnowledge(root, { inspect, infer, embed, checkEmbedding }) {
  let db;
  let current = new Map();
  let blocked = false;
  let active;
  let activity;
  let paused = 0;
  let embeddingError = '';
  let retryEmbedding = 0;
  let settings;
  let timer;
  let retryTimer;
  let context;
  const retryMs = 60000;

  function sync(documents, config, retry = false, skipped = [], rescan = false, saveCorrection) {
    db ??= database(root);
    const versions = new Map(documents.map(doc => [doc.path, version(doc, config)]));
    const changed = config.endpoint !== settings?.endpoint || config.model !== settings?.model;
    if (changed || retry) {
      retryEmbedding = 0;
      embeddingError = '';
      if (changed) context = undefined;
    }
    settings = config;
    const unavailable = [...skipped];
    let reload;
    try {
      reload = reconcile(db, join(root, '.turon'), documents, versions, unavailable, () => active?.abort(), saveCorrection);
      blocked = false;
    } catch (error) {
      blocked = true;
      active?.abort();
      throw error;
    }
    const next = new Map();
    for (const doc of documents) {
      if (!doc.text.trim()) continue;
      const key = versions.get(doc.path);
      let item = current.get(doc.path);
      if (reload || item?.version !== key || item.reload) {
        const saved = db.prepare('SELECT max(lastId) AS last, max(total) AS total, count(*) AS count, count(vector) AS vectors FROM sections WHERE path=? AND version=?').get(doc.path, key);
        const recovery = db.prepare('SELECT state FROM analysis_jobs WHERE path=? AND version=?').get(doc.path, key);
        const passes = db.prepare('SELECT state FROM analysis_passes WHERE path=? AND version=?').get(doc.path, key);
        const rows = db.prepare('SELECT firstId, lastId, path, block, card FROM sections WHERE path=? AND version=? ORDER BY firstId').all(doc.path, key).map(decode);
        item = { ...saved, doc, version: key, last: frontier(rows), job: recovery ? JSON.parse(recovery.state) : null, rows,
          key: documentKey(doc.path, key),
          passes: passes ? JSON.parse(passes.state) : newPasses() };
        const aliases = new Set(db.prepare('SELECT firstId FROM latin_vectors WHERE path=? AND version=?').all(doc.path, key).map(r => r.firstId));
        item.latinPending = new Set(rows.filter(r => !aliases.has(r.firstId) && cyrillic(doc.text.slice(r.block.start, r.block.end))).map(r => r.firstId));
        if (Object.values(item.passes.retries ?? {}).some(plan => plan.stopped)) {
          item.failure = { error: 'Automatic retries paused. Open Analysis logs for details, then retry in Library.', until: Infinity };
        }
      }
      // Previously exhausted prompts changed on this upgrade. Give the
      // unfinished unit one new recovery cycle, never clear saved results.
      if (retry || (!item.passes.formats && item.failure && !item.passes.upgradeRetry)) {
        if (!item.passes.formats) item.passes.upgradeRetry = true;
        item.failure = null;
        for (const plan of Object.values(item.passes.retries ?? {})) {
          if (!plan.stopped) continue;
          plan.manual = (plan.manual ?? 0) + 1;
          delete plan.stopped;
          delete plan.failed;
          delete plan.down;
        }
        savePasses(db, item);
      }
      next.set(doc.path, item);
    }
    if (changed || next.size !== current.size || [...next].some(([path, item]) => current.get(path) !== item)) {
      active?.abort();
      const known = new Set([...next.values()].map(item => item.key));
      for (const path of unavailable) {
        const row = db.prepare('SELECT version FROM sections WHERE path=? LIMIT 1').get(path);
        if (row) known.add(documentKey(path, row.version));
      }
      for (const item of next.values()) {
        let dirty = false;
        for (const unit of Object.values(item.passes.units)) {
          const links = unit.links.filter(l => known.has(l.key));
          if (unit.links.length !== links.length) {
            unit.links = links;
            delete unit.embedding;
            delete unit.latinEmbedding;
            dirty = true;
          }
          for (const key of Object.keys(unit.covered)) {
            if (!known.has(key)) { delete unit.covered[key]; dirty = true; }
          }
        }
        if (dirty) savePasses(db, item);
      }
    }
    for (const item of planRepairs([...next.values()], rescan)) savePasses(db, item);
    current = next;
    schedule();
  }

  function schedule() {
    if (!timer && !paused && !active && current.size) {
      timer = setTimeout(() => { timer = null; void work(); }, 50);
      timer.unref();
    }
  }

  async function work() {
    if (blocked || paused || active) return;
    const items = [...current.values()];
    // First produce the complete library directory, then resolve links.
    const queue = items.filter(x => !x.failure || x.failure.until <= Date.now())
      .map(item => ({ item, step: nextPass(item, items) }))
      .filter(({ item, step }) => step || (needsEmbedding(item) && retryEmbedding <= Date.now()))
      .sort((a, b) => (a.step?.pass ?? 6) - (b.step?.pass ?? 6));
    clearTimeout(retryTimer);
    if (!queue.length) {
      const pending = items.map(item => item.failure?.until).filter(Number.isFinite);
      if (retryEmbedding > Date.now() && items.some(needsEmbedding)) pending.push(retryEmbedding);
      if (pending.length) {
        retryTimer = setTimeout(schedule, Math.max(0, Math.min(...pending) - Date.now()));
        retryTimer.unref();
      }
      return;
    }
    const { item, step } = queue[0];
    const controller = active = new AbortController();
    const { signal } = controller;
    activity = item.activity = startActivity(step?.pass ?? 6);
    let attempt, reason, httpStatus, repaired;
    let action = 'saved';
    const initialJob = item.job;
    const initialLast = item.last;
    try {
      if (!step) {
        if (await embedStep(item, db, settings, embed, checkEmbedding, signal) === 'smaller') {
          reason = 'context';
          action = 'smaller';
        }
        embeddingError = '';
      } else {
        item.stage = 'Checking local model';
        const details = await inspect(settings, signal);
        signal.throwIfAborted();
        const retries = item.passes.retries ??= {};
        context = Math.min(context ?? details.context, details.context, retries[step.kind]?.context ?? Infinity);
        attempt = prepareAttempt(item, step, { ...details, context }, activity, infer(settings));
        const { model, ask } = attempt;
        if (step.kind === 'sections') {
          item.blocks ??= blocksFor(item.doc, 850, tokenCount);
          item.total = item.blocks.length;
          // The index can contain saved islands on both sides of an edit.
          // A model request must end before the next saved section or draft.
          const first = item.last + 1;
          const nextSaved = item.rows.find(row => row.firstId > first)?.firstId ?? item.total + 1;
          const waiting = item.job?.startId > first;
          const later = waiting ? item.job : item.job?.later;
          const stop = Math.min(nextSaved, later?.startId ?? Infinity) - 1;
          const segment = { ...item, blocks: item.blocks.slice(0, stop), job: waiting ? null : item.job };
          const save = ({ rows, job }) => {
            signal.throwIfAborted();
            if (job) {
              if (later) job.later = later;
              if (job.startId) job.startId = rows.length ? rows.at(-1).last + 1 : first;
            }
            checkpoint(db, item, { rows, job: job ?? later ?? null });
          };
          const previous = item.rows.find(row => row.lastId === item.last);
          const pending = advanceAnalysis(segment, previous?.card.title ?? '', model, ask, signal, save);
          item.detail = segment.detail;
          item.stage = segment.stage;
          const result = await pending;
          if (result) save(result);
          if (attempt.reason || !attempt.signature) {
            reason = attempt.reason ?? 'context';
            if (result?.job && !result.rows.length) action = 'smaller';
          }
          if (item.last === item.total) delete item.blocks;
        } else {
          const result = await runPass(item, items, step, model, ask, signal);
          repaired = result?.repaired;
          signal.throwIfAborted();
        }
        delete retries[step.kind];
        delete item.passes.retry;
        if (repaired) commitRepair(db, item, repaired);
        else savePasses(db, item);
      }
      item.failure = null;
    } catch (error) {
      if (item.reload) {
        reason = 'storage';
        action = 'manual';
        item.failure = { error: reasons.storage, until: Infinity };
      } else if (signal.aborted) {
        reason = 'interrupted';
        action = 'paused';
      } else {
        reason = attempt?.reason ?? (error instanceof AnalysisLimit ? 'context' : failureReason(error, activity.snapshot().phase));
        httpStatus = error.httpStatus;
        action = 'later';
        if (!step) {
          embeddingError = error.message;
          retryEmbedding = Date.now() + retryMs;
        } else {
          const retries = item.passes.retries ??= {};
          const progressed = item.last !== initialLast || item.job !== initialJob;
          if (progressed) delete retries[step.kind];
          if (attempt && !progressed) {
            const plan = retries[step.kind] = attempt.retry;
            if (reason === 'memory' && context > 2048) {
              context = plan.context = Math.max(2048, 2 ** Math.floor(Math.log2(context - 1)));
              action = 'memory';
            } else if (error instanceof AnalysisLimit || reason === 'memory') {
              action = 'manual';
            } else if (['repeat', 'length', 'context', 'empty', 'invalid', 'idle', 'startup', 'stalled'].includes(reason)) {
              action = recoverAttempt(attempt, reason, step.kind);
            }
            if (action === 'manual') plan.stopped = true;
            if (action === 'later' && attempt.signature) plan.manual = (plan.manual ?? 0) + 1;
          }
          if (attempt) {
            try {
              savePasses(db, item);
            } catch {
              reason = 'storage';
              action = 'manual';
              // Reload the last durable state on the next scan.
              item.reload = true;
            }
          }
          if (action === 'manual' || action === 'later') {
            const message = action === 'manual' ? reasons[reason] + '. Saved work is intact. Retry in Library.' : error.message;
            item.failure = { error: message, until: action === 'manual' ? Infinity : Date.now() + retryMs };
          } else item.failure = null;
        }
      }
    } finally {
      try {
        const stats = activity.snapshot(reason, action, httpStatus);
        db.prepare('INSERT INTO analysis_events(stats) VALUES (?)').run(JSON.stringify(stats));
        db.exec('DELETE FROM analysis_events WHERE id <= (SELECT max(id) - 100 FROM analysis_events)');
      } catch {
        // A diagnostic write must never block analysis or undo a checkpoint.
      }
      item.activity = activity = null;
      item.stage = null;
      item.detail = null;
      active = null;
      schedule();
    }
  }

  return {
    sync,
    backup() {
      return db?.prepare('SELECT upgrade FROM revision_state').get()?.upgrade;
    },
    replacement() {
      return db?.prepare('SELECT replacement FROM revision_state').get()?.replacement;
    },
    diagnostics() {
      db ??= database(root);
      const history = db.prepare('SELECT stats FROM analysis_events ORDER BY id DESC LIMIT 100').all();
      const events = [];
      for (const { stats } of history) {
        try { events.push(technicalEvent(JSON.parse(stats))); } catch { /* Ignore damaged log entries. */ }
      }
      return { version: 1, active: activity?.snapshot() ?? null, events };
    },
    pause() { paused++; active?.abort(); },
    resume() { paused--; schedule(); },
    status(path) {
      const item = current.get(path);
      if (!item) return { stage: 'Empty' };
      const { last, total, count, vectors, failure } = item;
      const items = [...current.values()];
      const step = nextPass(item, items, true);
      const repairs = Object.values(item.passes.units).map(u => u.repair).filter(Boolean);
      const remaining = repairs.filter(r => !r.done).length;
      const { tables, math, cyrillic: hasCyrillic } = scan(item.doc);
      let stage = item.stage;
      if (!stage && !step && !remaining) stage = !needsEmbedding(item) ? 'Ready' : embeddingError ? 'Indexed' : 'Preparing search';
      if (!stage && failure) stage = failure.until === Infinity ? 'Needs retry' : 'Retry pending';
      if (!stage) stage = paused ? 'Paused for chat' : 'Queued';
      const pass = step?.pass;
      const filled = item.rows.reduce((n,r) => n + r.lastId - r.firstId + 1, 0);
      const fraction = !step ? 1 : pass === 1 ? (item.passes.overview.at(-1)?.end ?? 0) / item.doc.text.length
        : pass === 2 ? (total ? filled / total : 0) : item.rows.indexOf(step.row) / count;
      let percent = step ? Math.floor(((pass - 1) + fraction) * 20) : 100;
      if (step && item.passes.revision && total) {
        const saved = item.rows.reduce((sum, row) => {
          const unit = item.passes.units[row.firstId];
          const completed = [true, unit?.linked, unit?.checked, unit?.practiced].filter(Boolean).length;
          return sum + (row.lastId - row.firstId + 1) * completed;
        }, 0);
        const overview = (item.passes.overview.at(-1)?.end ?? 0) / item.doc.text.length;
        percent = Math.min(99, Math.floor((overview + saved / total) * 20));
      }
      return { stage, pass, count, vectors, last, total, revision: item.passes.revision,
        quality: scan(item.doc).quality, detail: item.detail, context, activity: item.activity?.snapshot(),
        formats: { tables: tables.length, formulas: math.length, cyrillic: hasCyrillic, aliasesPending: item.latinPending.size,
          repairs: repairs.length, remaining },
        recovered: item.job?.drafts.length ?? 0, percent, error: failure?.error };
    },
    embeddings() { return { model: EMBEDDING_MODEL, error: embeddingError, available: [...current.values()].some(item => item.vectors) }; },
    read(doc, config) {
      const item = current.get(doc.path);
      if (!item || item.version !== version(doc, config) || !item.total || item.last !== item.total) return [];
      return db.prepare('SELECT s.*, l.vector AS latinVector FROM sections s LEFT JOIN latin_vectors l USING (path, version, firstId) WHERE s.path=? AND s.version=? ORDER BY s.firstId')
        .all(doc.path, item.version).map(row => enrich(decode(row), item.passes.units[row.firstId]));
    },
  };
}
