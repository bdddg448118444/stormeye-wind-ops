#!/usr/bin/env node
// Automated Pre-Deploy Gate & Cloudflare Pages Packager (`npm run deploy:prep`)
// 1. Runs all unit tests (`npm test`)
// 2. Builds clean static `dist/` (`npm run build`)
// 3. Audits every file in `dist/` for OPSEC leaks, source maps, Google trackers, debug globals, and 4-file CSP parity
// 4. Packages `release/stormeye-cloudflare-pages.zip` (POSIX `/` paths, scrubbed timestamps, `index.html` at zip root)

import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');
const RELEASE_DIR = join(ROOT, 'release');
const ZIP_OUT = join(RELEASE_DIR, 'stormeye-cloudflare-pages.zip');

function step(label, fn) {
  process.stdout.write(`• ${label}... `);
  const res = fn();
  console.log(res ?? 'OK');
}

function walkFiles(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Deterministic PKWARE-compliant ZIP writer:
 * - Always uses forward slashes (`/`) per APPNOTE §4.4.17.1 (PowerShell 5.1 Compress-Archive emits `\` which breaks Linux/Cloudflare unpackers).
 * - Scrubs local file modification timestamps to fixed DOS epoch 1980-01-01 00:00:00 (zero build-clock OPSEC leak, reproducible SHA-256).
 */
function buildDeterministicZip(rootDir, outFile) {
  const relFiles = walkFiles(rootDir)
    .map((abs) => ({ abs, name: relative(rootDir, abs).split('\\').join('/') }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  if (!relFiles.some((f) => f.name === 'index.html')) {
    throw new Error('Zip root is missing index.html');
  }
  if (relFiles.some((f) => f.name.includes('\\') || f.name.startsWith('/'))) {
    throw new Error('Zip entry contains non-portable path separator');
  }

  const DOS_TIME = 0x0000; // 00:00:00
  const DOS_DATE = 0x0021; // 1980-01-01
  const EXT_MODE_FILE = (0o100644 << 16) >>> 0;

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { abs, name } of relFiles) {
    const raw = readFileSync(abs);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? deflated : raw;
    const crc = crc32(raw);
    const nameBuf = Buffer.from(name, 'utf8');

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // UNIX + 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(EXT_MODE_FILE, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, body);
    centralParts.push(central);
    offset += local.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(relFiles.length, 8);
  eocd.writeUInt16LE(relFiles.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outFile, Buffer.concat([...localParts, centralBuf, eocd]));
  return relFiles.length;
}

step('Running unit test suite', () => {
  execSync('npm test', { cwd: ROOT, stdio: 'pipe' });
  return 'PASSED';
});

step('Building production static bundle', () => {
  execSync('npm run build', { cwd: ROOT, stdio: 'pipe' });
  return 'BUILT';
});

step('Running cybersecurity, CSP parity & OPSEC bundle audit', () => {
  if (!existsSync(DIST)) throw new Error('dist/ missing after build');
  const required = ['index.html', '_headers', '_redirects', 'us-states.geojson', 'favicon.svg'];
  for (const r of required) {
    if (!existsSync(join(DIST, r))) throw new Error(`Missing required dist/${r}`);
  }

  const html = readFileSync(join(DIST, 'index.html'), 'utf8');
  const metaMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"\s*\/>/.exec(html);
  if (!metaMatch) {
    throw new Error('dist/index.html is missing production Content-Security-Policy meta tag');
  }
  const metaCsp = metaMatch[1];
  if (!html.includes('name="referrer" content="no-referrer"')) {
    throw new Error('dist/index.html is missing referrer=no-referrer meta tag');
  }
  if (/googleapis\.com|gstatic\.com/i.test(html)) {
    throw new Error('dist/index.html still references external Google Fonts');
  }

  const pubHeaders = readFileSync(join(ROOT, 'public', '_headers'), 'utf8');
  const distHeaders = readFileSync(join(DIST, '_headers'), 'utf8');
  if (pubHeaders !== distHeaders) {
    throw new Error('public/_headers and dist/_headers differ');
  }
  for (const h of ['Content-Security-Policy:', 'X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff', 'Referrer-Policy: no-referrer']) {
    if (!distHeaders.includes(h)) throw new Error(`dist/_headers missing "${h}"`);
  }

  // Enforce strict CSP parity across dist/index.html (vite.config.ts), public/_headers, vercel.json, and scripts/serve-local.mjs.
  const expectedHttpCsp = `${metaCsp}; frame-ancestors 'none'; upgrade-insecure-requests`;
  const expectedLocalCsp = `${metaCsp}; frame-ancestors 'none'`;

  const headersCspMatch = /^\s*Content-Security-Policy:\s*(.+)$/m.exec(distHeaders);
  if (!headersCspMatch || headersCspMatch[1].trim() !== expectedHttpCsp) {
    throw new Error('CSP drift detected between dist/index.html (vite.config.ts) and public/_headers');
  }

  const vercel = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8'));
  const vercelCsp = vercel.headers?.[0]?.headers?.find((x) => x.key === 'Content-Security-Policy')?.value;
  if (vercelCsp !== expectedHttpCsp) {
    throw new Error('CSP drift detected between vercel.json and public/_headers');
  }

  const serveLocalTxt = readFileSync(join(ROOT, 'scripts', 'serve-local.mjs'), 'utf8');
  const localLinesMatch = /const CSP = \[([\s\S]*?)\]\.join\('; '\);/.exec(serveLocalTxt);
  const localCsp = localLinesMatch
    ? Array.from(localLinesMatch[1].matchAll(/"([^"]+)"/g), (m) => m[1]).join('; ')
    : '';
  if (localCsp !== expectedLocalCsp) {
    throw new Error('CSP drift detected between scripts/serve-local.mjs and vite.config.ts');
  }

  const username = userInfo().username;
  const host = hostname();
  const home = homedir();
  const rootName = basename(ROOT);
  const genericHostNames = new Set(['localhost', 'desktop', 'laptop', 'macbook', 'ubuntu', 'debian', 'windows']);
  const forbiddenLiterals = [
    username && username.length >= 3 ? username : null,
    host && host.length >= 4 && !genericHostNames.has(host.toLowerCase()) ? host : null,
    rootName && rootName.length >= 4 ? rootName : null,
    ROOT,
    ROOT.replace(/\\/g, '/'),
    home,
    home.replace(/\\/g, '/'),
    'C:\\Users',
    'C:/Users',
    'googleapis.com',
    'gstatic.com',
    'sourceMappingURL=',
    '__windTracker',
    '__mapRender',
  ].filter(Boolean);

  const files = walkFiles(DIST);
  const woff2Count = files.filter((f) => f.endsWith('.woff2')).length;
  if (woff2Count < 2) throw new Error(`Expected >=2 self-hosted .woff2 fonts in dist/assets, found ${woff2Count}`);

  for (const f of files) {
    if (f.endsWith('.map')) throw new Error(`Forbidden source map emitted: ${relative(ROOT, f)}`);
    if (/\.(html|js|mjs|css|json|geojson|svg|txt)$/i.test(f) || f.endsWith('_headers') || f.endsWith('_redirects')) {
      const txt = readFileSync(f, 'utf8');
      for (const bad of forbiddenLiterals) {
        if (txt.toLowerCase().includes(bad.toLowerCase())) {
          throw new Error(`OPSEC check failed: found "${bad}" inside ${relative(ROOT, f)}`);
        }
      }
    }
  }
  return `CLEAN (${files.length} files, 0 leaks, 4-file CSP parity OK, ${woff2Count} self-hosted fonts)`;
});

step('Packaging Cloudflare Pages upload archive', () => {
  mkdirSync(RELEASE_DIR, { recursive: true });
  if (existsSync(ZIP_OUT)) rmSync(ZIP_OUT, { force: true });
  const entryCount = buildDeterministicZip(DIST, ZIP_OUT);
  const sz = (statSync(ZIP_OUT).size / 1024).toFixed(1);
  const sha = createHash('sha256').update(readFileSync(ZIP_OUT)).digest('hex');
  return `${relative(ROOT, ZIP_OUT)} (${entryCount} POSIX entries · ${sz} KB · sha256:${sha})`;
});

console.log('\nREADY FOR ZERO-KEY STATIC UPLOAD:');
console.log(`  Folder: ${DIST}`);
console.log(`  Zip:    ${ZIP_OUT}`);
