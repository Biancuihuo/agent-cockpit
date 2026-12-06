import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxies the API and WebSocket to the local mock (node mock-server.mjs).
export default defineConfig({
  base: '/',
  plugins: [react()],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    target: ['es2021', 'safari15'],
    sourcemap: false,
    chunkSizeWarningLimit: 800,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:5180',
      '/ws': { target: 'ws://127.0.0.1:5180', ws: true },
    },
  },
});
