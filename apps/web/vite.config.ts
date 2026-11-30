import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Assets stay as separate files (no data: inlining) so the strict
// content security policy only ever needs img-src and style-src 'self'.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    proxy: {
      // Development convenience only; the served app is same-origin.
      '/api': 'http://localhost:18080',
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
});
