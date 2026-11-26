import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Raiz do front = esta pasta; o build vai para dist/web (servido pelo Fastify, assets em /assets/).
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/',
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('../dist/web', import.meta.url)),
    emptyOutDir: true,
    assetsDir: 'assets',
    target: 'es2020',
  },
  server: {
    // `npm exec vite -- --config web/vite.config.ts` em desenvolvimento, com o servidor na 3020.
    proxy: { '/api': { target: 'http://127.0.0.1:3020', changeOrigin: false } },
  },
});
