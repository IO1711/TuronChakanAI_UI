import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { localApi } from './server/api.js';

export default defineConfig({
  plugins: [react(), localApi()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    cors: false,
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/library/**', '**/.turon/**'],
    },
  },
  preview: { host: '127.0.0.1', port: 5173, strictPort: true, cors: false },
});
