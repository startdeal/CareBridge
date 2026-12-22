import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const port = Number(process.env.WEB_PORT ?? 5180);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The real app and the demo may run side by side (see --bypass-lock in package.json), so each keeps its own cache.
  cacheDir: `node_modules/.vite-${port}`,
  server: { port, strictPort: true, proxy: { '/api': process.env.API_URL ?? 'http://localhost:4100' } },
  build: { sourcemap: false, assetsInlineLimit: 0 },
});
