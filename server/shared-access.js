import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { createHistory } from './history.js';

const cookieName = '__Host-turon-guest';
const digest = (value) => createHash('sha256').update(value).digest();

export function createSharedAccess(root, password) {
  const expectedCredentials = digest('visitor:' + password);
  const guests = new Map();
  let publicUrl;

  return {
    setUrl(url) {
      publicUrl = new URL(url);
    },

    authorize(req, res) {
      const needsOrigin = !['GET', 'HEAD'].includes(req.method) || req.headers.origin;
      if (!publicUrl || req.headers.host !== publicUrl.host || (needsOrigin && req.headers.origin !== publicUrl.origin)) {
        res.writeHead(403, { 'Cache-Control': 'no-store' }).end('Open the public Turon Library link.');
        return null;
      }

      const authorization = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(req.headers.authorization ?? '');
      if (!authorization || !timingSafeEqual(digest(Buffer.from(authorization[1], 'base64')), expectedCredentials)) {
        res.writeHead(401, {
          'WWW-Authenticate': 'Basic realm="Turon Library", charset="UTF-8"',
          'Cache-Control': 'no-store',
        }).end('Sign in to Turon Library.');
        return null;
      }

      const cookie = req.headers.cookie?.split(';').map((value) => value.trim()).find((value) => value.startsWith(cookieName + '='));
      const guestId = cookie?.slice(cookieName.length + 1);
      if (guests.has(guestId)) return guests.get(guestId);

      const id = randomUUID();
      const history = createHistory(join(root, '.turon', 'shared', id));
      guests.set(id, history);
      res.setHeader('Set-Cookie', cookieName + '=' + id + '; Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict');
      return history;
    },
  };
}
