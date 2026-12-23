import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const port = Number(process.env.WEB_PORT ?? 5180);
// The address the API accepts requests from (its APP_ORIGIN): this dev server on localhost.
const appOrigin = process.env.APP_ORIGIN ?? `http://localhost:${port}`;
// A Cloudflare Quick Tunnel address, used to try the app on a phone: https://<random words>.trycloudflare.com
const TUNNEL_HOST = /^[a-z0-9-]+\.trycloudflare\.com$/;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The real app and the demo may run side by side (see --bypass-lock in package.json), so each keeps its own cache.
  cacheDir: `node_modules/.vite-${port}`,
  server: {
    port,
    strictPort: true,
    // Still listens on this computer only; the tunnel reaches it from here, so nothing is opened to the local network.
    allowedHosts: ['.trycloudflare.com'],
    proxy: {
      '/api': {
        target: process.env.API_URL ?? 'http://localhost:4100',
        // Through the tunnel the browser sends Origin https://<tunnel>, which the API's request check would refuse.
        // A page served by this tunnel is the app itself, so only that exact same-origin case is passed on as the
        // local address. Any other origin is passed through unchanged, and still refused.
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            const host = req.headers.host ?? '';
            if (TUNNEL_HOST.test(host) && req.headers.origin === `https://${host}`) proxyReq.setHeader('origin', appOrigin);
          });
        },
      },
    },
  },
  build: { sourcemap: false, assetsInlineLimit: 0 },
});
