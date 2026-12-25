// Search aliases only. The original spelling remains authoritative.
const letters = {
  а:'a', б:'b', в:'v', г:'g', д:'d', е:'e', ё:'yo', ж:'j', з:'z', и:'i', й:'y', к:'k',
  л:'l', м:'m', н:'n', о:'o', п:'p', р:'r', с:'s', т:'t', у:'u', ф:'f', х:'x', ц:'ts',
  ч:'ch', ш:'sh', щ:'shch', ъ:"'", ы:'i', ь:'', э:'e', ю:'yu', я:'ya',
  ў:"o'", қ:'q', ғ:"g'", ҳ:'h',
};

const latinLetter = /\p{Script=Latin}/u;
const cyrLetter = /\p{Script=Cyrillic}/u;
const word = /[\p{L}\p{M}]+(?:['‘’ʻʼ]+[\p{L}\p{M}]+)*/gu;
const confusable = { а:'a', в:'b', г:'r', с:'c', е:'e', н:'h', і:'i', ј:'j', к:'k', м:'m', о:'o', п:'n', р:'p', ѕ:'s', т:'t', х:'x', у:'y' };
const letterCount = (value, script) => [...value].filter(ch => script.test(ch) && /\p{L}/u.test(ch)).length;

export const cyrillic = value => cyrLetter.test(value);

// Treat isolated Cyrillic glyphs in predominantly Latin words as possible
// OCR substitutions. Never use these guesses to change a source or citation.
export function suggestion(token) {
  if (!cyrillic(token) || !latinLetter.test(token)) return;
  if (letterCount(token, latinLetter) <= letterCount(token, cyrLetter)) return;
  const guess = token.replace(/\p{Script=Cyrillic}/gu, ch => {
    const replacement = confusable[ch.toLowerCase()];
    return !replacement ? ch : ch === ch.toUpperCase() ? replacement.toUpperCase() : replacement;
  });
  if (!cyrillic(guess)) return guess;
}

function transliterate(token) {
  if (!cyrillic(token)) return token;
  if (latinLetter.test(token)) return suggestion(token) ?? token;
  return token.replace(/^е|(?<=[аеёиоуыэюяъь])е/gu, 'ye')
    .replace(/[а-яёўқғҳ]/gu, c => letters[c] ?? c);
}

export function latin(value) {
  return value.normalize('NFC').toLowerCase().replace(/[‘’ʻʼ`´ʹ]/gu, "'").replace(word, transliterate);
}

export function quality(text, details = false) {
  let latinWords = 0, cyrillicWords = 0, mixed = 0, count = 0, characters = 0;
  const issues = [];
  const lines = text.split('\n');
  function report(kind, index, match, guess) {
    count++;
    if (details) issues.push({ kind, line: index + 1, column: match.index + 1, token: match[0], guess });
  }
  for (const [i, line] of lines.entries()) {
    for (const match of line.matchAll(word)) {
      const token = match[0];
      if (!cyrillic(token)) {
        if (latinLetter.test(token)) latinWords++;
        continue;
      }
      characters += letterCount(token, cyrLetter);
      if (!latinLetter.test(token)) { cyrillicWords++; continue; }
      mixed++;
      report('Mixed scripts', i, match, suggestion(token));
    }
    for (const match of line.matchAll(/\uFFFD+|[\u00ad\u200b\ufeff]|\p{L}+[01]\p{L}+/gu)) {
      report(match[0].includes('\uFFFD') ? 'Unreadable character' : match[0].length === 1 ? 'Hidden character' : 'Digit inside word', i, match);
    }
    const split = /\p{L}{2,}-\s*$/u.exec(line);
    const continuation = split && /^\s*\p{Ll}[\p{L}\p{M}]*/u.exec(lines[i + 1] ?? '');
    if (continuation) {
      split[0] += '\n' + continuation[0];
      report('Possible split word', i, split);
    }
  }
  if (details) issues.sort((a,b) => a.line - b.line || a.column - b.column);
  return { count, characters, mixed, latinWords, cyrillicWords, ...(details && { issues }) };
}

export function spellingAid(text) {
  if (!cyrillic(text)) return '';
  const hints = new Set();
  let full = false;
  for (const [token] of text.matchAll(word)) {
    if (!cyrillic(token)) continue;
    if (!latinLetter.test(token)) full = true;
    const guess = suggestion(token);
    if (guess) hints.add(token + ' → ' + guess);
  }
  return [hints.size ? 'Possible OCR spellings (verify): ' + [...hints].join(', ') : '',
    full ? 'Latin search alias: ' + latin(text) : ''].filter(Boolean).join('\n');
}

export const scriptHint = 'Uzbek Cyrillic and Latin are equivalent scripts. Match meanings across both. Latin aliases are spelling aids only. Preserve names, variables and numerical values from originals. ';
