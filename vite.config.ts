/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const PROD_META_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: https://mesonet.agron.iastate.edu https://*.rainviewer.com https://*.cartocdn.com; connect-src 'self' https://api.open-meteo.com https://geocoding-api.open-meteo.com https://api.weather.gov https://www.spc.noaa.gov https://api.rainviewer.com https://*.rainviewer.com https://mesonet.agron.iastate.edu https://api.met.no https://basemaps.cartocdn.com https://*.basemaps.cartocdn.com https://*.cartocdn.com https://airfire-data-exports.s3.us-west-2.amazonaws.com; worker-src 'self' blob:; child-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'none'";

// base './' makes dist/ work on root domains AND sub-paths (GitHub Pages).
export default defineConfig({
  base: './',
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'prod-csp-meta',
      transformIndexHtml(html, ctx) {
        if (!ctx.bundle) return html; // keep Vite HMR inline preamble unblocked in dev
        return html.replace(
          '<meta name="referrer" content="no-referrer" />',
          `<meta name="referrer" content="no-referrer" />\n    <meta http-equiv="Content-Security-Policy" content="${PROD_META_CSP}" />`,
        );
      },
      generateBundle(_opts, bundle) {
        const stripMapRef = (src: string) =>
          src
            .replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]*/g, '')
            .replace(/\/\*# sourceMappingURL=[\s\S]*?\*\//g, '');
        for (const item of Object.values(bundle)) {
          if (item.type === 'chunk') {
            item.code = stripMapRef(item.code);
          } else if (item.type === 'asset' && /\.(?:m?js|css)$/i.test(item.fileName)) {
            const raw = typeof item.source === 'string' ? item.source : new TextDecoder().decode(item.source);
            if (raw.includes('sourceMappingURL=')) item.source = stripMapRef(raw);
          }
        }
      },
    },
  ],
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1600,
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
