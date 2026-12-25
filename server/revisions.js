import { createHash } from 'node:crypto';
import { snapshot } from './upgrade.js';
import { blocksFor } from './sections.js';
import { tokenCount } from './context.js';
import { scan } from './formats.js';
import { newPasses } from './passes.js';

export const documentKey = (path, version) => createHash('sha256').update(JSON.stringify([path, version])).digest('hex');
const tables = ['analysis_passes', 'analysis_jobs', 'sections', 'latin_vectors', 'document_sources'];
const layout = doc => blocksFor(doc, 850, tokenCount);
const intersects = (range, block) => range.start < block.end && range.end > block.start;
const contents = (doc, block) => doc.text.slice(block.start, block.end);

// Compare document text and interpretation context, not model notes, file
// offsets or line numbers. A changed table header or the other half of a
// split formula can change an otherwise identical row's meaning.
function identity(doc, block) {
  const { rows, math } = scan(doc);
  return JSON.stringify([block.context, contents(doc, block),
    rows.filter(r => intersects(r, block)).map(r => r.label.replace(/Row \d+:/, 'Row:')),
    math.filter(r => intersects(r, block)).map(r => contents(doc, r))]);
}

function mapBlocks(old, previous, doc, blocks) {
  const locations = new Map();
  for (const [i, block] of blocks.entries()) {
    const key = identity(doc, block);
    if (!locations.has(key)) locations.set(key, []);
    locations.get(key).push(i + 1);
  }
  const ids = new Map();
  let shift = 0;
  for (const [i, block] of previous.entries()) {
    const choices = locations.get(identity(old, block));
    if (!choices?.length) continue;
    const expected = i + 1 + shift;
    const index = choices.indexOf(expected);
    const [id] = choices.splice(index < 0 ? 0 : index, 1);
    ids.set(i + 1, id);
    shift = id - i - 1;
  }
  return ids;
}

function contiguous(ids, first, last) {
  const start = ids.get(first);
  if (!start) return false;
  for (let i = first + 1; i <= last; i++) if (ids.get(i) !== start + i - first) return false;
  return true;
}

export function frontier(rows) {
  let last = 0;
  for (const row of rows) {
    if (row.firstId !== last + 1) break;
    last = row.lastId;
  }
  return last;
}

// Preserve an unfinished split queue separately from earlier newly opened
// gaps. Each draft has already been validated for its contiguous block range.
function moveJobs(job, first, previous, blocks, ids) {
  const jobs = [];
  while (job) {
    const start = job.startId ?? first;
    const last = job.pending.at(-1)?.last ?? job.drafts.at(-1)?.through;
    const next = job.later;
    if (last && contiguous(ids, start, last)) {
      const moved = { ...job, startId: ids.get(start) };
      delete moved.later;
      if (job.verifyThrough) moved.verifyThrough = ids.get(job.verifyThrough);
      moved.drafts = job.drafts.map(d => ({ ...d, through: ids.get(d.through) }));
      moved.pending = job.pending.map(p => {
        const part = { ...p, first: ids.get(p.first), last: ids.get(p.last) };
        if (p.start !== undefined) {
          const shift = blocks[part.first - 1].start - previous[p.first - 1].start;
          part.start += shift;
          part.end += shift;
        }
        return part;
      });
      jobs.push(moved);
    } else {
      // Preserve complete unaffected draft groups if the edit was inside
      // the wider queue. A fragment with more of its block pending is unsafe.
      let cursor = start;
      for (let i = 0; i < job.drafts.length;) {
        const end = job.drafts[i].through;
        const group = [];
        while (job.drafts[i]?.through === end) group.push(job.drafts[i++]);
        if (job.pending[0]?.first !== end && contiguous(ids, cursor, end)) {
          jobs.push({ startId: ids.get(cursor), pending: [], split: true,
            drafts: group.map(d => ({ ...d, through: ids.get(end) })) });
        }
        cursor = end + 1;
      }
    }
    job = next;
  }
  return jobs.sort((a,b) => b.startId - a.startId).reduce((later, entry) => ({ ...entry, later }), null);
}

function translatedEnd(old, doc, end, previous, blocks, ids) {
  if (end === old.text.length) return doc.text.length;
  if (old.text.slice(0, end) === doc.text.slice(0, end)) return end;
  for (const [i, block] of previous.entries()) {
    const target = blocks[ids.get(i + 1) - 1];
    if (target && block.end >= end) return target.start + Math.max(0, end - block.start);
  }
  // Edits inside the final partially studied block may have no later
  // anchor. Keep the last matching prefix and read from that boundary.
  for (let i = previous.length - 1; i >= 0; i--) {
    const target = blocks[ids.get(i+1) - 1];
    if (target && previous[i].end <= end) return target.end;
  }
  return 0;
}

// Existing overviews are orientation only. Update them with edits rather
// than rereading the entire source. Unread continuations stay in pass one.
function moveOverview(passes, old, doc, previous, blocks, ids) {
  const overview = passes.overview;
  if (!overview.length) return;
  const oldEnd = overview.at(-1).end;
  const end = translatedEnd(old, doc, oldEnd, previous, blocks, ids);
  if (!end) {
    passes.overview = [];
    delete passes.amendments;
    return;
  }
  if (old.text.slice(0, oldEnd) === doc.text.slice(0, end)) return;
  const kept = new Set();
  const oldKept = new Set();
  for (const [from, to] of ids) {
    if (previous[from-1].start < oldEnd && blocks[to-1].start < end) {
      kept.add(to);
      oldKept.add(from);
    }
  }
  const removed = previous.filter((b,i) => b.start < oldEnd && !oldKept.has(i + 1)).map(b => old.text.slice(b.start, Math.min(oldEnd, b.end)));
  const added = blocks.filter((b,i) => b.start < end && !kept.has(i + 1)).map(b => doc.text.slice(b.start, Math.min(end, b.end)));
  let offset = 0;
  for (const note of overview) {
    offset = Math.max(offset, Math.min(end, translatedEnd(old, doc, note.end, previous, blocks, ids)));
    note.end = offset;
  }
  if (removed.length || added.length) {
    (passes.amendments ??= []).push({ offset: 0, text: [
      ...removed.map(text => 'Retired excerpt (remove): ' + text),
      ...added.map(text => 'Current excerpt (use): ' + text),
    ].join('\n') });
  }
}

function plan(db, path, before, doc, version) {
  const rows = db.prepare('SELECT s.*, l.vector AS alias FROM sections s LEFT JOIN latin_vectors l USING(path,version,firstId) WHERE s.path=? ORDER BY firstId').all(path);
  const state = db.prepare('SELECT state FROM analysis_passes WHERE path=?').get(path);
  const passes = state ? JSON.parse(state.state) : newPasses();
  const job = db.prepare('SELECT state FROM analysis_jobs WHERE path=?').get(path);
  const blocks = layout(doc);
  const old = before.text === undefined ? null : { path, text: before.text };
  const previous = old ? layout(old) : [];
  const ids = old ? mapBlocks(old, previous, doc, blocks) : new Map();
  const kept = [], units = {}, remap = new Map();
  const used = new Set();
  for (const row of rows) {
    const block = JSON.parse(row.block);
    let first = ids.get(row.firstId);
    const width = row.lastId - row.firstId;
    if (!old) {
      // Updating before the first baseline scan: only reuse provable
      // whole-section matches from the quotes in the older database.
      const index = blocks.findIndex((b, i) => !used.has(i + 1) && b.context === block.context && blocks[i + width]
        && doc.text.slice(b.start, blocks[i + width].end) === row.quote);
      if (index < 0) continue;
      first = index + 1;
    } else if (!contiguous(ids, row.firstId, row.lastId)) continue;
    const last = first + width;
    if (Array.from({length: width + 1}, (_, i) => first + i).some(id => used.has(id))) continue;
    const tail = blocks[last - 1];
    const location = { ...blocks[first - 1], end: tail.end, endLine: tail.endLine };
    const quote = contents(doc, location);
    if (quote !== row.quote) continue;
    for (let i = first; i <= last; i++) used.add(i);
    const card = JSON.parse(row.card);
    if ('through' in card) card.through = last;
    const unit = passes.units[row.firstId];
    if (unit) {
      units[first] = unit;
      for (const review of [...unit.reviews, ...(unit.repair?.reviews ?? [])]) {
        if ('through' in review) review.through = last;
      }
    }
    kept.push({ first, last, block: JSON.stringify(location), quote, card: JSON.stringify(card), vector: row.vector, alias: row.alias });
    remap.set(row.firstId, first);
  }
  if (old) moveOverview(passes, old, doc, previous, blocks, ids);
  else passes.overview = kept.length ? [{ end: doc.text.length, summary: kept.map(r => JSON.parse(r.card).title).join('\n') }] : [];
  const pending = job && old ? moveJobs(JSON.parse(job.state), frontier(rows) + 1, previous, blocks, ids) : null;
  passes.units = units;
  passes.revision = { kept: kept.length, changed: rows.length - kept.length, blocks: blocks.length - used.size };
  // A retry's prompt fingerprint and budget belonged to the old input.
  delete passes.retries;
  delete passes.retry;
  const total = blocks.length;
  const oldTotal = previous.length || rows[0]?.total || 0;
  const oldEnds = new Map(rows.map(row => [remap.get(row.firstId), row.lastId]));
  const byPosition = kept.slice().sort((a,b) => a.first - b.first);
  function coverage(last) {
    if (last >= oldTotal) return total;
    // Don't mark previously unseen targets as compared.
    let through = 0;
    for (const row of byPosition) {
      if (row.first !== through + 1) break;
      if (oldEnds.get(row.first) > last) break;
      through = row.last;
    }
    return through;
  }
  return { path, version, passes, pending, kept, total, remap, coverage,
    oldKey: documentKey(path, before.version), key: documentKey(path, version) };
}

function remapLinks(db, revisions) {
  const byKey = new Map(revisions.map(entry => [entry.oldKey, entry]));
  for (const row of db.prepare('SELECT * FROM analysis_passes').all()) {
    const state = JSON.parse(row.state);
    let changed = false;
    for (const [id, unit] of Object.entries(state.units)) {
      let invalid = false;
      for (const link of unit.links) {
        const target = byKey.get(link.key);
        if (!target) continue;
        changed = true;
        if (!target.remap.has(link.firstId)) { invalid = true; break; }
        link.key = target.key;
        link.firstId = target.remap.get(link.firstId);
      }
      if (invalid) {
        // Only an actual incoming dependency needs its cross-check and
        // derived notes refreshed. Its extracted original remains valid.
        delete state.units[id];
        db.prepare('UPDATE sections SET vector=NULL WHERE path=? AND firstId=?').run(row.path, Number(id));
        db.prepare('DELETE FROM latin_vectors WHERE path=? AND firstId=?').run(row.path, Number(id));
        continue;
      }
      for (const target of revisions) {
        if (!Object.hasOwn(unit.covered, target.oldKey)) continue;
        const covered = unit.covered[target.oldKey];
        delete unit.covered[target.oldKey];
        unit.covered[target.key] = target.coverage(covered);
        changed = true;
      }
    }
    if (changed) db.prepare('UPDATE analysis_passes SET state=? WHERE path=?').run(JSON.stringify(state), row.path);
  }
}

function storeRevision(db, entry) {
  const { path, version, passes, pending, kept, total } = entry;
  const insert = db.prepare('INSERT INTO sections VALUES (?,?,?,?,?,?,?,?,?)');
  for (const row of kept) {
    insert.run(path, version, row.first, row.last, total, row.block, row.quote, row.card, row.vector);
    if (row.alias) db.prepare('INSERT INTO latin_vectors VALUES (?,?,?,?)').run(path, version, row.first, row.alias);
  }
  if (pending) db.prepare('INSERT INTO analysis_jobs VALUES (?,?,?)').run(path, version, JSON.stringify(pending));
  db.prepare('INSERT INTO analysis_passes VALUES (?,?,?)').run(path, version, JSON.stringify(passes));
}

// Reconcile a scan in one transaction. Keep missing paths out of chat while
// allowing a brief Finder remove/copy gap. Empty replacement placeholders
// cannot invalidate a previously saved nonempty file.
export function reconcile(db, dir, documents, versions, skipped, interrupt, saveCorrection) {
  const previous = new Map();
  for (const table of tables) {
    const detail = table === 'document_sources' ? ', absentAt' : '';
    for (const row of db.prepare('SELECT DISTINCT path, version' + detail + ' FROM ' + table).all()) previous.set(row.path, row);
  }
  const live = new Map(documents.map(doc => [doc.path, doc]));
  const retire = [], edits = [], missing = [], baselines = [];
  for (const [path, before] of previous) {
    if (skipped.includes(path)) continue;
    const doc = live.get(path);
    if (!doc || !doc.text.trim()) {
      if (doc || before.absentAt === null || Date.now() - before.absentAt < 60000) {
        if (!doc && before.absentAt === null) missing.push(path);
        skipped.push(path);
        continue;
      }
    }
    if (before.version === versions.get(path)) continue;
    retire.push(path);
    if (doc) {
      const [schema, , model, embedding] = JSON.parse(before.version);
      const [nextSchema, , nextModel, nextEmbedding] = JSON.parse(versions.get(path));
      if (schema === nextSchema && model === nextModel && embedding === nextEmbedding) edits.push(path);
    }
  }
  for (const doc of documents) {
    const prev = previous.get(doc.path);
    if (doc.text.trim() && (!prev || prev.absentAt !== null || prev.version !== versions.get(doc.path))) baselines.push(doc);
  }
  if (!retire.length && !baselines.length && !missing.length) return false;
  if (retire.length) interrupt();
  const backup = retire.length ? snapshot(db, dir, 'replacement') : null;
  db.exec('BEGIN IMMEDIATE');
  try {
    const revisions = edits.map(path => {
      const before = db.prepare('SELECT * FROM document_sources WHERE path=?').get(path) ?? previous.get(path);
      return plan(db, path, before, live.get(path), versions.get(path));
    });
    for (const path of retire) {
      for (const table of tables) db.prepare('DELETE FROM ' + table + ' WHERE path=?').run(path);
    }
    for (const entry of revisions) storeRevision(db, entry);
    if (revisions.length) remapLinks(db, revisions);
    for (const path of missing) db.prepare('UPDATE document_sources SET absentAt=? WHERE path=?').run(Date.now(), path);
    for (const doc of baselines) db.prepare('INSERT OR REPLACE INTO document_sources VALUES (?,?,?,NULL)').run(doc.path, versions.get(doc.path), doc.text);
    if (backup) db.prepare('UPDATE revision_state SET replacement=?').run(backup);
    if (saveCorrection) {
      if (!backup) throw new Error('The previous version could not be backed up.');
      saveCorrection();
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return !!retire.length;
}
