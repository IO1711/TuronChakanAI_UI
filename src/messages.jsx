import React, { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { BookOpen, FileText, PencilLine, RotateCcw } from 'lucide-react';
import { CopyButton, IconButton } from './ui.jsx';
import { ReplyProgress } from './logs.jsx';

const marker = /\[(\d+(?:\s*,\s*\d+)*)\]/g;
const sourceIds = match => match[1].split(',').map(Number);
const sourceTitle = source => source.path + ' · ' + source.startLine + '\n' + source.text;

export function citedSources(text, sources = []) {
  const ids = new Set(Array.from(text.matchAll(marker)).flatMap(sourceIds));
  return sources.filter(({ id }) => ids.has(id));
}

function remarkCitations(sources) {
  return (tree) => {
    function transform(node) {
      if (!node.children || ['link', 'linkReference', 'code', 'inlineCode'].includes(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== 'text') {
          transform(child);
          return [child];
        }
        const nodes = [];
        let offset = 0;
        for (const match of child.value.matchAll(marker)) {
          const ids = sourceIds(match);
          if (!ids.every(id => sources.has(id))) continue;
          if (match.index > offset) nodes.push({ type: 'text', value: child.value.slice(offset, match.index) });
          for (const id of ids) {
            nodes.push({ type: 'link', url: '#source-' + id, children: [{ type: 'text', value: String(id) }] });
          }
          offset = match.index + match[0].length;
        }
        if (!nodes.length) return [child];
        if (offset < child.value.length) nodes.push({ type: 'text', value: child.value.slice(offset) });
        return nodes;
      });
    }
    transform(tree);
  };
}

const Markdown = memo(function Markdown({ content, sources, onSource }) {
  const sourceMap = new Map(sources?.map((source) => [source.id, source]));
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, [remarkCitations, sourceMap]]}
        skipHtml
        disallowedElements={['img']}
        components={{
          a({ href, children }) {
            const source = sourceMap.get(Number(/^#source-(\d+)$/.exec(href ?? '')?.[1]));
            if (source) {
              return <button className="citation" title={sourceTitle(source)} type="button" aria-label={'Source ' + source.id + ', ' + source.path} onClick={() => onSource(source)}>{source.id}</button>;
            }
            return <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
          },
          pre({ node, children }) {
            const code = node.children.find((child) => child.tagName === 'code');
            const language = code?.properties?.className?.[0]?.replace('language-', '') ?? 'Code';
            const text = code?.children.map((child) => child.value ?? '').join('').replace(/\n$/, '') ?? '';
            return (
              <div className="code-block">
                <div className="code-bar"><span>{language}</span><CopyButton text={text} label="Copy code" /></div>
                <pre>{children}</pre>
              </div>
            );
          },
          table({ children }) {
            return <div className="table-frame"><table>{children}</table></div>;
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

export const Message = memo(function Message({ message, live, progress, editable, retryable, onEdit, onRetry, onSource, onChooseDocument }) {
  if (message.role === 'user') {
    return (
      <article className="user-turn" aria-label="Your message">
        <div className="user-message">
          {message.document && <span className="message-document"><FileText size={14} aria-hidden="true" />{message.document}</span>}
          {message.content}
        </div>
        <div className="message-actions">
          <CopyButton text={message.content} label="Copy message" />
          {editable && <IconButton icon={PencilLine} label="Edit message" onClick={() => onEdit(message)} />}
        </div>
      </article>
    );
  }

  const references = citedSources(message.content, message.sources);
  return (
    <article className="assistant-turn" aria-label="Turon Library reply">
      <span className="message-mark"><BookOpen size={17} aria-hidden="true" /></span>
      <div className="assistant-body">
        <div className="assistant-name">Turon Library</div>
        {message.document && <span className="message-document"><FileText size={14} aria-hidden="true" />{message.document}</span>}
        {live && progress && <ReplyProgress stage={progress.entries.at(-1)?.stage} startedAt={progress.startedAt} />}
        {message.content && <Markdown content={message.content} sources={message.sources} onSource={onSource} />}
        {retryable && !!message.documentChoices?.length && (
          <div className="references" aria-label="Choose a document">
            {message.documentChoices.map((path) => (
              <button type="button" key={path} className="source-chip" title={path} onClick={() => onChooseDocument(path)}>
                <FileText size={14} aria-hidden="true" /><span>{path}</span>
              </button>
            ))}
          </div>
        )}
        {message.error && <p className="message-error" role="alert">{message.error}</p>}
        {message.stopped && <p className="message-meta">Generation stopped</p>}
        {message.reason === 'length' && <p className="message-meta">The model reached the response limit.</p>}
        {!!references.length && !live && (
          <div className="references">
            <span>Sources</span>
            {references.map((source) => (
              <button type="button" key={source.id} className="source-chip" title={sourceTitle(source)} onClick={() => onSource(source)}>
                <FileText size={14} aria-hidden="true" /><b>{source.id}</b><span>{source.path}</span>
              </button>
            ))}
          </div>
        )}
        {!live && (
          <div className="message-actions">
            {message.content && <CopyButton text={message.content} label="Copy answer" />}
            {retryable && message.reason !== 'clarification' && <IconButton icon={RotateCcw} label={message.error || message.stopped ? 'Retry answer' : 'Regenerate answer'} onClick={onRetry} />}
          </div>
        )}
      </div>
    </article>
  );
});
