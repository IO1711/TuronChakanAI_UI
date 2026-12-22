import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { build, preview } from 'vite';
import { localApi } from './api.js';
import { createSharedAccess } from './shared-access.js';

async function share() {
  const connector = spawnSync('cloudflared', ['--version'], { stdio: 'ignore' });
  if (connector.error?.code === 'ENOENT') throw new Error('Install Cloudflare Tunnel first with brew install cloudflared.');
  if (connector.error || connector.status !== 0) throw new Error('Could not start cloudflared. Check that cloudflared --version runs in this Terminal.');

  const { TURON_SHARE_PASSWORD: customPassword, ...connectorEnv } = process.env;
  const password = customPassword || randomBytes(18).toString('base64url');
  if (password.length < 12) throw new Error('TURON_SHARE_PASSWORD must be at least 12 characters.');

  const root = fileURLToPath(new URL('..', import.meta.url));
  const outDir = join(root, '.turon', 'share-dist');
  await build({ root, build: { outDir } });

  const sharing = createSharedAccess(root, password);
  const server = await preview({
    root,
    configFile: false,
    plugins: [localApi(sharing)],
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0, cors: false, allowedHosts: ['.trycloudflare.com'] },
  });

  const port = server.httpServer.address().port;
  const connectorProcess = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + port], {
    env: connectorEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stopping = false;
  let link;
  let timedOut = false;
  const stop = () => {
    stopping = true;
    connectorProcess.kill();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const timeout = setTimeout(() => {
    timedOut = true;
    connectorProcess.kill();
  }, 60000);

  for (const stream of [connectorProcess.stdout, connectorProcess.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      const url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i.exec(line)?.[0];
      if (url && !link) {
        link = url;
        sharing.setUrl(url);
        clearTimeout(timeout);
        console.log('\nPublic URL  ' + url + '\nUsername    visitor\nPassword    ' + password + '\n\nKeep this Terminal open. Press Ctrl+C to stop sharing.\n');
      } else if (!link) {
        console.log(line);
      }
    });
  }

  try {
    await new Promise((resolve, reject) => {
      connectorProcess.once('error', reject);
      connectorProcess.once('close', (code) => {
        if (stopping) return resolve();
        if (timedOut) return reject(new Error('Cloudflare did not provide a public link within 60 seconds.'));
        reject(new Error('Cloudflare Tunnel exited with code ' + code + '. Run npm run share to start a new link.'));
      });
    });
  } finally {
    clearTimeout(timeout);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    server.httpServer.closeAllConnections();
    await server.close();
  }
}

share().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
