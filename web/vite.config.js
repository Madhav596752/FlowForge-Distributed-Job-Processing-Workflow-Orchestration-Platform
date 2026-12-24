import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export default defineConfig(({ mode }) => {
  // Load root .env so the Vite dev proxy follows PORT / API_URL automatically.
  const env = loadEnv(mode, repoRoot, '');
  const apiTarget = env.API_URL || `http://localhost:${env.PORT || 3100}`;

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      // The browser calls /api/* on the Vite dev server; Vite forwards to the API (no CORS needed in dev).
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/api/, ''),
        },
      },
    },
  };
});
