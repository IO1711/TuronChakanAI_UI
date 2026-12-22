import { get, set } from 'idb-keyval';
import { api } from './ui.jsx';

const key = 'turon-conversations-v1';

export async function browserHistory() {
  const chats = await get(key).catch(() => []);
  return Array.isArray(chats) ? chats : [];
}

function mirror(chats) {
  set(key, chats).catch(() => {});
  return chats;
}

async function changeHistory(method, data) {
  const { chats } = await api('/api/history', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  return mirror(chats);
}

export async function loadHistory() {
  const { chats } = await api('/api/history');
  return chats === null ? changeHistory('POST', { chats: await browserHistory() }) : mirror(chats);
}

export function saveHistory(change) {
  return changeHistory('PATCH', change);
}
