import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const isText = (value) => typeof value === 'string' && value.trim().length > 0;

function validSource(source) {
  return Number.isSafeInteger(source?.id) && source.id > 0
    && isText(source.path) && typeof source.text === 'string'
    && (source.before === undefined || typeof source.before === 'string')
    && (source.after === undefined || typeof source.after === 'string')
    && Number.isSafeInteger(source.startLine) && source.startLine > 0
    && Number.isSafeInteger(source.endLine) && source.endLine >= source.startLine;
}

function validChat(chat) {
  return isText(chat?.id) && isText(chat.title) && Array.isArray(chat.messages)
    && chat.messages.every((message, index) => (
      isText(message?.id) && typeof message.content === 'string'
      && message.role === (index % 2 === 0 ? 'user' : 'assistant')
      && (message.document === undefined || isText(message.document))
      && (message.documentChoices === undefined || (Array.isArray(message.documentChoices) && message.documentChoices.every(isText)))
      && (message.sources === undefined || (Array.isArray(message.sources) && message.sources.every(validSource)))
    ));
}

function validHistory(chats) {
  return Array.isArray(chats) && chats.every(validChat)
    && new Set(chats.map(({ id }) => id)).size === chats.length;
}

function applyChange(chats, change) {
  switch (change?.action) {
    case 'save': {
      const { chat, previousMessageId } = change;
      if (!validChat(chat)) throw new Error('Invalid conversation.');
      const current = chats.find(({ id }) => id === chat.id);
      if (previousMessageId !== (current ? current.messages.at(-1)?.id ?? '' : null)) {
        if (current && JSON.stringify(current.messages) === JSON.stringify(chat.messages)) return chats;
        throw new Error('This conversation changed in another window. Reopen the app to refresh your chat history.');
      }
      const saved = current ? { ...chat, title: current.title } : chat;
      return [saved, ...chats.filter(({ id }) => id !== chat.id)];
    }
    case 'rename': {
      const { id, title } = change;
      if (!isText(id) || !isText(title)) throw new Error('Enter a name for the conversation.');
      if (!chats.some((chat) => chat.id === id)) throw new Error('This conversation is no longer in the chat file.');
      return chats.map((chat) => chat.id === id ? { ...chat, title: title.trim() } : chat);
    }
    case 'delete':
      if (!isText(change.id)) throw new Error('Missing conversation ID.');
      return chats.filter(({ id }) => id !== change.id);
    default:
      throw new Error('Unknown chat history action.');
  }
}

export function createHistory(directory) {
  const file = join(directory, 'chats.json');
  let pendingWrite = Promise.resolve();

  async function read() {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('Could not read .turon/chats.json. Check its file permissions.');
    }

    let chats;
    try {
      chats = JSON.parse(text);
    } catch {
      throw new Error('.turon/chats.json contains invalid JSON. Restore it from a backup or fix the file.');
    }
    if (!validHistory(chats)) throw new Error('.turon/chats.json has an invalid chat history format.');
    return chats;
  }

  function update(change) {
    const write = pendingWrite.then(async () => {
      const current = await read();
      const chats = change(current);
      if (chats === current) return chats;
      const temporary = join(directory, randomUUID() + '.tmp');
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temporary, JSON.stringify(chats, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
        await rename(temporary, file);
      } catch {
        await rm(temporary, { force: true }).catch(() => {});
        throw new Error('Could not save .turon/chats.json. Check disk space and permissions.');
      }
      return chats;
    });
    pendingWrite = write.catch(() => {});
    return write;
  }

  return {
    async get() {
      await pendingWrite;
      return read();
    },
    initialize(chats) {
      if (!validHistory(chats)) throw new Error('The browser chat history has an invalid format.');
      return update((current) => current ?? chats);
    },
    change(input) {
      return update((current) => {
        if (!current) throw new Error('The chat file is missing. Reopen the app to restore it from the browser backup.');
        return applyChange(current, input);
      });
    },
  };
}
