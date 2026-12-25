import { blocksFor, original } from './sections.js';
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function* splitForWindow(text, tokenLimit, countTokens) {
  let offset = 0;
  while (offset < text.length) {
    let end = text.length;
    while (countTokens(text.slice(offset, end)) > tokenLimit) {
      const midpoint = offset + Math.floor((end - offset) / 2);
      const whitespace = text.lastIndexOf(' ', midpoint);
      end = whitespace > offset ? whitespace + 1 : midpoint;
      if (end <= offset) throw new Error('The context window is too small to read this text.');
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      if (end <= offset) throw new Error('The context window is too small to read this text.');
    }
    const part = text.slice(offset, end);
    const quote = part.trim();
    if (quote) yield { quote, offset: offset + part.indexOf(quote) };
    offset = end;
  }
}

export function documentEvidence(documents, tokenLimit, countTokens) {
  const spans = [];
  for (const document of documents) {
    const { path, text } = document;
    if (/\.(md|markdown)$/i.test(path)) {
      for (const block of blocksFor(document, tokenLimit, countTokens)) {
        spans.push(original(document, block, spans.length + 1, countTokens, tokenLimit));
      }
      continue;
    }
    const label = path.replace(/[\r\n]/g, ' ');
    let offset = 0;
    for (const [lineIndex, line] of text.split('\n').entries()) {
      const lineNumber = lineIndex + 1;
      for (const { segment, index } of sentences.segment(line)) {
        for (const part of splitForWindow(segment, tokenLimit, countTokens)) {
          const id = spans.length + 1;
          const start = offset + index + part.offset;
          const end = start + part.quote.length;
          const prompt = '[' + id + '] ' + label + ' (line ' + lineNumber + ')\n> ' + part.quote;
          spans.push({
            id, prompt, tokens: countTokens(prompt) + 2,
            source: {
              id, path, startLine: lineNumber, endLine: lineNumber, text: part.quote,
              before: text.slice(Math.max(0, start - 200), start),
              after: text.slice(end, end + 200),
            },
          });
        }
      }
      offset += line.length + 1;
    }
  }
  return spans;
}

// Input order is document order or the order chosen by the reading model.
// This function only checks how much can fit in the context window.
export function fitEvidence(items, budget, { start = 0, consecutive = true } = {}) {
  const spans = [];
  let tokens = 0;
  for (let index = start; index < items.length; index++) {
    const span = items[index];
    if (tokens + span.tokens > budget) {
      if (consecutive) break;
      continue;
    }
    spans.push(span);
    tokens += span.tokens;
  }
  return spans;
}
