import { build } from 'vite';

// Both outputs are committed so GitHub's Download ZIP works offline.
const license = { fileName: 'THIRD-PARTY.md' };
await build({ build: { outDir: 'portable/web', license } });
await build({
  configFile: false,
  publicDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: true,
    outDir: 'portable/server',
    target: 'node24',
    rollupOptions: {
      input: { main: 'server/portable.js', evaluate: 'scripts/evaluate.js' },
      output: { entryFileNames: '[name].mjs', chunkFileNames: 'chunks/[name]-[hash].mjs' },
    },
    license,
  },
});
