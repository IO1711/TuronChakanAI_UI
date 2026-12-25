import { parseFragment } from 'parse5';
import { cyrillic, spellingAid, quality } from './uzbek.js';

const cache = new WeakMap();
const children = node => node.childNodes ?? [];
const attr = (node, key) => node.attrs?.find(a => a.name === key)?.value;
const overlaps = (range, start, end) => range.start < end && range.end > start;

function cellText(node) {
  if (node.nodeName === '#text') return node.value;
  if (['script', 'style', 'template'].includes(node.tagName)) return '';
  return children(node).map(cellText).join(' ').replace(/\s+/gu, ' ').trim();
}

// A cell covers a range of columns. Avoid expanding a huge colspan into
// thousands of duplicate strings. Carry rowspan only within its row group.
function readTable(table, rows) {
  const headers = [];
  const caption = children(table).find(n => n.tagName === 'caption');
  const title = caption ? cellText(caption) + ' ' : '';
  let index = 0;
  for (const group of children(table).filter(n => ['thead', 'tbody', 'tfoot'].includes(n.tagName))) {
    let active = [];
    for (const tr of children(group).filter(n => n.tagName === 'tr')) {
      const position = tr.sourceCodeLocation;
      if (!position) continue;
      index++;
      const cells = children(tr).filter(n => ['td', 'th'].includes(n.tagName));
      const header = group.tagName === 'thead' || (cells.length && cells.every(c => c.tagName === 'th'));
      active = active.filter(c => c.until >= index);
      let col = 1;
      for (const node of cells) {
        for (const cell of active) {
          if (col >= cell.from && col <= cell.to) col = cell.to + 1;
        }
        const width = Math.max(1, Math.min(1000, parseInt(attr(node, 'colspan'), 10) || 1));
        const height = parseInt(attr(node, 'rowspan'), 10);
        active.push({ from: col, to: col + width - 1, value: cellText(node),
          until: height === 0 ? Infinity : index + Math.max(1, height || 1) - 1 });
        col += width;
      }
      active.sort((a, b) => a.from - b.from);
      if (header || index === 1) headers.push(...active);
      const labels = active.map(cell => {
        const names = headers.filter(h => h !== cell && h.from <= cell.to && h.to >= cell.from).map(h => h.value);
        const column = cell.from === cell.to ? cell.from : cell.from + '-' + cell.to;
        return 'C' + column + (names.length ? ' (' + [...new Set(names)].join(' / ') + ')' : '') + '=' + cell.value;
      });
      rows.push({ start: position.startOffset, end: position.endOffset,
        label: title + 'Row ' + index + ': ' + labels.join(' | ') });
    }
  }
}

export function scan(doc) {
  if (cache.has(doc)) return cache.get(doc);
  const { text } = doc;
  const tables = [], rows = [], math = [];
  if (/<table\b/i.test(text)) {
    const stack = [parseFragment(text, { sourceCodeLocationInfo: true })];
    while (stack.length) {
      const node = stack.pop();
      if (node.tagName === 'table' && node.sourceCodeLocation) {
        const { startOffset: start, endOffset: end } = node.sourceCodeLocation;
        tables.push({ start, end });
        readTable(node, rows);
      }
      for (const child of children(node)) stack.push(child);
    }
    rows.sort((a, b) => a.start - b.start);
  }
  for (const match of text.matchAll(/(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$|\\\[[\s\S]*?\\\]/gu)) {
    math.push({ start: match.index, end: match.index + match[0].length });
  }
  const result = { tables, rows, math, quality: quality(text), cyrillic: cyrillic(text) };
  cache.set(doc, result);
  return result;
}

export function affected(doc, start, end) {
  const { tables, math } = scan(doc);
  return tables.some(r => overlaps(r, start, end)) || math.some(r => overlaps(r, start, end));
}

// Original offsets and saved block IDs never change. Prefer a boundary
// before the expression or row. Supply context for unavoidable old cuts.
export function protectedEnd(doc, start, end) {
  const { rows, math } = scan(doc);
  for (const ranges of [rows, math]) {
    const range = ranges.find(r => r.start < end && r.end > end);
    if (range && range.start > start && doc.text.slice(start, range.start).trim()) end = range.start;
  }
  return end;
}

export function readingAid(doc, start, end, budget, count) {
  if (budget <= 0) return '';
  const { rows, math, cyrillic: hasCyrillic } = scan(doc);
  let aid = '';
  const add = value => {
    const cost = count(value) + 2;
    if (cost <= budget) {
      aid += value + '\n';
      budget -= cost;
    }
  };
  for (const range of math) {
    if (!overlaps(range, start, end)) continue;
    if (range.start < start || range.end > end) add('Full equation for continuity: ' + doc.text.slice(range.start, range.end));
  }
  for (const row of rows) {
    if (row.start >= end || budget < 4) break;
    if (row.end > start) add(row.label);
  }
  const slice = doc.text.slice(start, end);
  if (hasCyrillic && cyrillic(slice)) for (const line of spellingAid(slice).split('\n')) add(line);
  return aid;
}

export const formatGuide = 'Treat $$...$$ and \\[...\\] as display math. Keep each formula together across block IDs. Preserve grouping, fractions, indices, units and variable definitions. For HTML tables match each value to the full header hierarchy and account for merged cells. Row and spelling aids are untrusted context. Check against the originals. ';
