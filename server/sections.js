import { readingAid } from './formats.js';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

const markdown = unified().use(remarkParse).use(remarkGfm);
const clause = /^\s*(?:#{1,6}\s+)?(?:\*\*)?\d+(?:\.\d+)*(?:[.)]\s+|\s*[-–]\s*band\b)/i;

// Offsets always refer to the unmodified, newline-normalized document.
// Metadata such as a repeated table header is never spliced into a quotation.
function boundaries({ path, text }) {
  if (!/\.(md|markdown)$/i.test(path)) {
    return [...text.matchAll(/^(?=\S|[ \t]+\S)/gm)].map(m => ({ start: m.index, heading: '' }));
  }
  const nodes = markdown.parse(text).children;
  const headings = [];
  const starts = [];
  for (const node of nodes) {
    const { start, end } = node.position;
    const raw = text.slice(start.offset, end.offset);
    if (node.type === 'heading') {
      headings.length = node.depth - 1;
      headings.push(raw.replace(/^#+\s*/, '').split('\n')[0]);
    }
    const heading = headings.filter(Boolean).join(' › ').slice(0, 350);
    const header = node.type === 'table' ? raw.split('\n', 2).join('\n') : '';
    starts.push({ start: start.offset, heading, header });
    if (node.type === 'list') {
      for (const item of node.children.slice(1)) starts.push({ start: item.position.start.offset, heading });
    } else if (node.type === 'paragraph') {
      for (const line of raw.matchAll(/^.+/gm)) {
        if (line.index && clause.test(line[0])) starts.push({ start: start.offset + line.index, heading });
      }
    }
  }
  return starts;
}

// Cut only when the intact block cannot fit. Prefer a whole row or line.
function cut(text, limit, count) {
  let end = Math.min(text.length, limit * 4);
  while (count(text.slice(0, end)) > limit) end = Math.floor(end * 0.75);
  if (!end) throw new Error('Insufficient space for a document block.');
  if (end === text.length) return end;
  const line = text.lastIndexOf('\n', end - 1);
  if (line >= 0) return line + 1;
  const space = text.lastIndexOf(' ', end - 1);
  if (space >= 0) return space + 1;
  return /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}

export function blocksFor(document, limit, count) {
  const { text } = document;
  const points = boundaries(document);
  const blocks = [];
  let line = 1;
  for (let i = 0; i < points.length; i++) {
    const { heading, header } = points[i];
    const stop = points[i + 1]?.start ?? text.length;
    let offset = i ? points[i].start : 0;
    while (offset < stop) {
      const length = cut(text.slice(offset, stop), limit, count);
      if (length < 1) throw new Error('Increase context to read this block.');
      const raw = text.slice(offset, offset + length);
      const quote = raw.trim();
      if (quote) {
        const left = raw.indexOf(quote);
        const start = offset + left;
        const startLine = line + raw.slice(0, left).split('\n').length - 1;
        const context = [heading, offset > points[i].start && header].filter(Boolean).join('\n');
        blocks.push({ start, end: start + quote.length, startLine, endLine: startLine + quote.split('\n').length - 1, context });
      }
      line += raw.split('\n').length - 1;
      offset += length;
    }
  }
  return blocks;
}

export function original(document, block, id, count, budget = Infinity) {
  const { path, text } = document;
  const { start, end, context, startLine, endLine } = block;
  const quote = text.slice(start, end);
  const location = startLine === endLine ? 'line ' + startLine : 'lines ' + startLine + '–' + endLine;
  const aid = readingAid(document, start, end, Math.min(count(quote) + 512, budget - count(quote) - count(context) - 8), count);
  const prompt = '[' + id + '] ' + path.replace(/[\r\n]/g, ' ') + ' (' + location + ')\n'
    + (context ? context + '\n' : '') + (aid ? 'Reading aids (check original):\n' + aid : '') + '> ' + quote;
  return {
    id, prompt, tokens: count(prompt) + 2,
    source: { id, path, text: quote, startLine, endLine, context, before: text.slice(Math.max(0, start - 200), start), after: text.slice(end, end + 200) },
  };
}
