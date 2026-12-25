import { basename, extname } from 'node:path';
import { searchTerms, terms } from './library.js';

const genericWords = new Set('about attached content contents doc docs document documents draft file files final give information main mean one ones overview point points report reports say summarize summarise summary text version'.split(' '));
const documentReference = /\b(?:this|that|the|attached|above)\s+(?:document|doc|file|text|report)\b/i;
const libraryWide = /\b(?:compar(?:e|ing|ison)|contrast|across|all (?:the |my )?(?:files|docs|documents)|each (?:file|doc|document))\b/i;
const overview = /\b(?:summari[sz]\w*|summary|overview|what\b[^?]*\babout\s*[?.!]*$)/i;
const documentLookup = /\b(?:which|what)\s+(?:of\s+(?:the|my)\s+)?(?:documents?|files?|docs?|reports?)\b/i;

const splitName = (text) => text.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');
const phrase = (text) => ' ' + terms(splitName(text)).join(' ') + ' ';
const usefulTerms = (text) => searchTerms(splitName(text)).filter((word) => !genericWords.has(word));

function nameScore(path, questionPhrase, keywords, allowPartial) {
  const name = basename(path);
  const stem = basename(name, extname(name));
  const fullTitle = phrase(stem);
  if (path !== name && questionPhrase.includes(phrase(path))) return 150;
  if (questionPhrase.includes(phrase(name))) return 100;
  if (!usefulTerms(stem).length) return 0;
  if (questionPhrase.includes(fullTitle)) return 50 + Math.min(49, fullTitle.trim().split(' ').length);

  const titleWords = usefulTerms(stem);
  const scores = keywords.map((word) => {
    if (titleWords.includes(word)) return 3;
    return word.length >= 4 && titleWords.some((titleWord) => titleWord.startsWith(word)) ? 1 : 0;
  });
  return allowPartial || scores.every(Boolean) ? Math.min(49, scores.reduce((sum, score) => sum + score, 0)) : 0;
}

export function resolveDocuments(documents, question, { documentPath, previousDocuments } = {}) {
  const readable = documents.filter(({ text }) => text.trim());
  if (documentPath) {
    const selected = readable.find(({ path }) => path === documentPath);
    return selected ? { document: selected } : { choices: readable, unavailable: true };
  }
  if (!readable.length || libraryWide.test(question) || documentLookup.test(question)) return {};

  const reference = documentReference.test(question);
  const questionPhrase = phrase(question);
  const keywords = [...new Set(usefulTerms(question))];
  const allowPartial = reference || overview.test(question);
  const ranked = readable
    .map((document) => ({ document, score: nameScore(document.path, questionPhrase, keywords, allowPartial) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);

  // A topic like "loans?" can match a filename and still have evidence in other files.
  // Keep explicit paths, filenames, attachments and references to a specific document.
  if (!reference && !overview.test(question) && !/\b(?:document|file|doc|report)\b/i.test(question)
    && !ranked.some(({ score }) => score >= 100)) return {};

  // Keep multiple explicitly named files available for questions involving more than one source.
  if (/\b(?:both|and|versus|vs)\b/i.test(question) && ranked.filter(({ score }) => score >= 50).length > 1) return {};

  const nameMatches = ranked.filter(({ score }) => score === ranked[0]?.score).map(({ document }) => document);
  if (nameMatches.length === 1) return { document: nameMatches[0] };

  const choices = nameMatches.length ? nameMatches : readable;
  if (!reference && !nameMatches.length) return {};
  if (choices.length === 1) return { document: choices[0] };

  const previous = new Set(Array.isArray(previousDocuments) ? previousDocuments : []);
  const priorMatches = choices.filter(({ path }) => previous.has(path));
  if (priorMatches.length === 1) return { document: priorMatches[0] };

  return { choices: priorMatches.length ? priorMatches : choices };
}
