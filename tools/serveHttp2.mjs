#!/usr/bin/env node
// HTTP/2 static file server for the dist folder.
// Run: node tools/serveHttp2.mjs [port]
// On first run it generates a localhost TLS cert (requires openssl).
// Falls back to HTTP/1.1 if TLS cert cannot be created.
import { execSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGzip, createBrotliCompress } from 'node:zlib';

const ROOT = resolve(join(fileURLToPath(import.meta.url), '..', '..'));
const DIST = join(ROOT, 'dist');
const CERT_DIR = join(ROOT, '.cert');
const PORT = parseInt(process.argv[2] || '4173', 10);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function lookupMime(p) {
  return MIME[extname(p).toLowerCase()] || 'application/octet-stream';
}

// SPA-like routes: serve index.html for these game entry points
const GAME_ROUTES = new Set(['/studio']);
const LOCALE_PREFIXES = ['/cn'];

function resolveRoute(pathname) {
  // Strip query string
  const q = pathname.indexOf('?');
  const clean = q === -1 ? pathname : pathname.slice(0, q);

  // Locale-prefixed game routes
  for (const prefix of LOCALE_PREFIXES) {
    if (clean.startsWith(prefix)) {
      const sub = clean.slice(prefix.length) || '/';
      // /cn/studio → index.html
      if (GAME_ROUTES.has(sub)) return 'index.html';
      // /cn/ or /cn → cn/index.html
      if (sub === '/' || sub === '') {
        const localeIndex = `${prefix}/index.html`;
        if (existsSync(join(DIST, localeIndex))) return localeIndex;
      }
      // /cn/gallery → site/cn/gallery.html
      const file = `site${prefix}${sub}`;
      if (sub.endsWith('.html')) {
        if (existsSync(join(DIST, file))) return file;
      } else {
        const htmlFile = `${file}.html`;
        if (existsSync(join(DIST, htmlFile))) return htmlFile;
      }
    }
  }

  // Root game routes
  if (clean === '/') return 'index.html';
  if (clean === '/studio') return 'index.html';
  if (clean.startsWith('/gallery')) return 'site/gallery.html';
  if (clean.startsWith('/home')) return 'site/home.html';

  // Exact file
  const stripped = clean.startsWith('/') ? clean.slice(1) : clean;
  if (stripped && existsSync(join(DIST, stripped))) return stripped;

  // 404
  return '404.html';
}

function findOpenssl() {
  const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
  ];
  for (const c of candidates) {
    try {
      execSync(`"${c}" version`, { stdio: 'ignore', timeout: 5000 });
      return c;
    } catch { /* try next */ }
  }
  return null;
}

function ensureCert() {
  mkdirSync(CERT_DIR, { recursive: true });
  const keyPath = join(CERT_DIR, 'localhost-key.pem');
  const certPath = join(CERT_DIR, 'localhost-cert.pem');
  if (existsSync(keyPath) && existsSync(certPath)) return { key: keyPath, cert: certPath };

  console.log('Generating localhost TLS certificate...');
  const openssl = findOpenssl();
  if (!openssl) {
    console.warn('OpenSSL not found — falling back to HTTP/1.1');
    return null;
  }

  const subj = '/CN=localhost/O=Claude of Tanks Dev/OU=Local Development';
  try {
    execSync(
      `"${openssl}" req -x509 -newkey rsa:2048 -keyout "${keyPath}" -out "${certPath}" -days 3650 -nodes -subj "${subj}" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"`,
      { stdio: 'pipe', timeout: 10000 },
    );
    console.log('TLS certificate generated');
    return { key: keyPath, cert: certPath };
  } catch (err) {
    console.warn('Certificate generation failed, falling back to HTTP/1.1:', err.message);
    return null;
  }
}

function compressionType(acceptEncoding) {
  if (!acceptEncoding) return null;
  if (acceptEncoding.includes('br')) return 'br';
  if (acceptEncoding.includes('gzip')) return 'gzip';
  return null;
}

async function tryServeCompressed(filePath, enc, res) {
  const compressed = `${filePath}.${enc}`;
  if (!existsSync(compressed)) return false;
  res.setHeader('Content-Encoding', enc);
  res.setHeader('Content-Type', lookupMime(filePath));
  res.setHeader('Vary', 'Accept-Encoding');
  const stream = createReadStream(compressed);
  return new Promise((resolve, reject) => {
    stream.pipe(res);
    stream.on('end', () => resolve(true));
    stream.on('error', reject);
  });
}

async function serveFile(filePath, req, res) {
  if (!existsSync(filePath)) return false;

  const ext = extname(filePath).toLowerCase();
  const cacheMaxAge = ext === '.html' ? 0 : 86400; // 1 day for assets

  res.setHeader('Content-Type', lookupMime(filePath));
  if (cacheMaxAge > 0) {
    res.setHeader('Cache-Control', `public, max-age=${cacheMaxAge}, immutable`);
  } else {
    res.setHeader('Cache-Control', 'no-cache');
  }

  // Try pre-compressed
  if (cacheMaxAge > 0) {
    const enc = compressionType(req.headers['accept-encoding'] || '');
    if (enc === 'br') {
      const ok = await tryServeCompressed(filePath, 'br', res);
      if (ok) return true;
    }
    if (enc === 'gzip') {
      const ok = await tryServeCompressed(filePath, 'gz', res);
      if (ok) return true;
    }
  }

  // Fallback: stream raw
  return new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.pipe(res);
    stream.on('end', () => resolve(true));
    stream.on('error', reject);
  });
}

function createRequestHandler() {
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'https://localhost');
      const origin = req.headers['origin'];
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET');
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      const file = resolveRoute(url.pathname);
      const filePath = join(DIST, file);

      const ok = await serveFile(filePath, req, res);
      if (!ok) {
        res.statusCode = 404;
        const nf = join(DIST, '404.html');
        if (existsSync(nf)) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          createReadStream(nf).pipe(res);
        } else {
          res.end('Not found');
        }
      }
    } catch (err) {
      console.error(`  [${req.method}] ${req.url} — ${err.message}`);
      try {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end('Internal server error');
        } else if (!res.writableEnded) {
          res.end();
        }
      } catch (_) { /* stream already destroyed */ }
    }
  };
}

// --- Main ---
if (!existsSync(DIST)) {
  console.error('dist/ folder not found. Run `npm run build` first.');
  process.exit(1);
}

const cert = ensureCert();
const handler = createRequestHandler();

if (cert) {
  const server = createSecureServer(
    { key: readFileSync(cert.key), cert: readFileSync(cert.cert), allowHTTP1: true },
    handler,
  );
  server.listen(PORT, () => {
    console.log(`\n  Claude of Tanks (HTTP/2)\n  https://localhost:${PORT}/\n`);
    console.log('  Note: accept the self-signed certificate warning in your browser.\n');
  });
} else {
  const server = createServer(handler);
  server.listen(PORT, () => {
    console.log(`\n  Claude of Tanks (HTTP/1.1)\n  http://localhost:${PORT}/\n`);
  });
}