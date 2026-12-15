import { defineConfig } from 'vite';

const api = 'http://localhost:8787';

export default defineConfig({
  root: 'web',
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022' },
  server: {
    port: 5173,
    proxy: {
      '/api': api,
      '/images': api,
    },
  },
});
