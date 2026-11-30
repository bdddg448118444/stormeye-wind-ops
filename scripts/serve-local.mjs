#!/usr/bin/env node
// Local-only static server for the built app.
//
// Design goals (this is the "air tight on this machine" path, not a web host):
//  - binds loopback only, so nothing on the LAN can reach it;
//  - rejects any request whose Host is not 127.0.0.1/localhost/[::1] (DNS-rebinding guard);
//  - sends the exact CSP and security headers that public/_headers & vercel.json enforce;
//  - serves only regular files inside dist/ (no traversal, no symlinks, no directory listing);
//  - never caches index.html, caches content-hashed assets forever.
//
// Zero dependencies on purpose: it must keep working when npm/node_modules drifts.

import { createReadStream, existsSync, lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = Number(argValue('--port', process.env.STORMEYE_PORT ?? 8787));
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Invalid port: ${argValue('--port', process.env.STORMEYE_PORT ?? '')} (expected 1..65535).`);
  process.exit(1);
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const rawHost = String(argValue('--host', '127.0.0.1')).trim().replace(/^\[|\]$/g, '').toLowerCase();
if (!LOOPBACK_HOSTS.has(rawHost)) {
  console.error(`Refusing non-loopback --host "${rawHost}". Allowed: 127.0.0.1, localhost, ::1`);
  process.exit(1);
}
const HOST = rawHost;
const OPEN = !args.includes('--no-open');

if (!existsSync(join(DIST, 'index.html'))) {
  console.error(`No build at ${DIST}\nRun "npm run build" first.`);
  process.exit(1);
}

// Keep in exact parity with public/_headers, vercel.json, and vite.config.ts.
// (`upgrade-insecure-requests` is omitted here because this local server runs plain HTTP on loopback.)
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https://mesonet.agron.iastate.edu https://*.rainviewer.com https://*.cartocdn.com",
  "connect-src 'self' https://api.open-meteo.com https://geocoding-api.open-meteo.com https://api.weather.gov https://www.spc.noaa.gov https://api.rainviewer.com https://*.rainviewer.com https://mesonet.agron.iastate.edu https://api.met.no https://basemaps.cartocdn.com https://*.basemaps.cartocdn.com https://*.cartocdn.com https://airfire-data-exports.s3.us-west-2.amazonaws.com",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy':
    'accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'X-DNS-Prefetch-Control': 'off',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function send(res, status, headers) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end();
}

function hostAllowed(req) {
  const host = (req.headers.host ?? '').toLowerCase();
  const bare = host.replace(/:\d+$/, '');
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '[::1]';
}

function insideDist(target) {
  const rel = relative(DIST, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function regularFileStat(target) {
  try {
    const st = lstatSync(target);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { Allow: 'GET, HEAD' });
  if (!hostAllowed(req)) return send(res, 403, { 'Content-Type': 'text/plain' });

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
  } catch {
    return send(res, 400, { 'Content-Type': 'text/plain' });
  }

  if (pathname.includes('\0')) return send(res, 400, { 'Content-Type': 'text/plain' });
  const rel = pathname.replace(/^\/+/, '');
  const parts = rel ? rel.split(/[\\/]/) : [];
  if (parts.some((seg) => seg === '..' || WIN_RESERVED_RE.test(seg))) {
    return send(res, 403, { 'Content-Type': 'text/plain' });
  }

  let file = resolve(DIST, rel || 'index.html');
  if (!insideDist(file) || WIN_RESERVED_RE.test(basename(file))) {
    return send(res, 403, { 'Content-Type': 'text/plain' });
  }

  // SPA fallback: extensionless routes render the app shell.
  let st = regularFileStat(file);
  if (!st) {
    if (extname(rel) === '') {
      file = join(DIST, 'index.html');
      st = regularFileStat(file);
    }
    if (!st) return send(res, 404, { 'Content-Type': 'text/plain' });
  }

  const ext = extname(file).toLowerCase();
  const hashedAsset = pathname.startsWith('/assets/');
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Cache-Control': hashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate',
    'Content-Length': String(st.size),
  };

  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is busy. Try: npm run local -- --port 8788`);
  else console.error(err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const urlHost = HOST === '::1' ? '[::1]' : HOST;
  const url = `http://${urlHost}:${PORT}/`;
  console.log(`StormEye local  ${url}`);
  console.log(`serving ${DIST}`);
  console.log('loopback only · CSP locked · Ctrl+C to stop');
  if (OPEN) {
    if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
    } else if (process.platform === 'darwin') {
      execFile('open', [url], () => {});
    } else {
      execFile('xdg-open', [url], () => {});
    }
  }
});
