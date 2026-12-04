/**
 * Canvas Command Center — local read-only proxy
 * File: proxy/server.js
 *
 * WHY THIS EXISTS
 *   GitHub Pages can only serve static files. A Canvas Access Token must never
 *   be placed in browser-side JavaScript, so the browser talks to THIS small
 *   server on your own computer, and this server adds the token when it calls
 *   Canvas. The token never leaves your machine except in requests to Canvas.
 *
 * SAFETY MODEL (v3)
 *   - The /api/v1 passthrough is GET-ONLY. It never forwards a write.
 *   - Read routes: the Canvas API allowlist (ALLOWED_PATHS),
 *     /download/:course_id/:file_id (one course file), and
 *     /export/:course_id/:export_id (one finished .imscc).
 *   - ONE write exception: POST /create-export/:course_id asks Canvas to build
 *     a course export. It is a named route, not a passthrough, and the proxy
 *     fixes the request body itself, so the browser cannot choose what is sent.
 *     A content export does NOT alter course content: no page, assignment,
 *     module, file or setting changes. It creates an export job and a
 *     downloadable file. Nothing else may be written through this proxy.
 *   - The download route serves file CONTENT, not just metadata. It is reachable
 *     from whatever ALLOWED_ORIGINS permits, so adding a public origin there
 *     lets any page on that origin pull this user's Canvas files. Keep
 *     ALLOWED_ORIGINS empty (same-origin only) unless you need otherwise.
 *   - Binds to 127.0.0.1 only, so other computers on your network can't reach it.
 *   - CORS is limited to the origins you list in ALLOWED_ORIGINS.
 *
 * REQUIREMENTS
 *   Node.js 18+ (uses the built-in fetch). No npm packages needed.
 *
 * RUN
 *   node proxy/server.js          (from the repository root)
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// 1. Configuration — loaded from proxy/.env (git-ignored) or real env vars.
// ---------------------------------------------------------------------------
loadDotEnv(path.join(__dirname, '.env'));

const CANVAS_BASE_URL = (process.env.CANVAS_BASE_URL || '').replace(/\/+$/, '');
const CANVAS_TOKEN = process.env.CANVAS_TOKEN || '';
const PORT = Number(process.env.PORT || 8787);
const HOST = '127.0.0.1';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const MAX_PAGES = Number(process.env.MAX_PAGES || 20); // pagination safety cap
// Refuse very large files rather than buffering them in memory. Raise if needed.
const MAX_DOWNLOAD_BYTES = Number(process.env.MAX_DOWNLOAD_BYTES || 100 * 1024 * 1024);
// Course exports (.imscc) are whole courses, so they run much larger than one file.
const MAX_EXPORT_BYTES = Number(process.env.MAX_EXPORT_BYTES || 500 * 1024 * 1024);

// The static dashboard lives one folder up (the repository root).
const SITE_ROOT = path.resolve(__dirname, '..');

// Allowlisted READ ONLY Canvas endpoints. Anything else is rejected with 403.
// Each regex is matched against the path AFTER /api/v1.
const ALLOWED_PATHS = [
  /^\/users\/self$/,                                   // GET /api/v1/users/self
  /^\/courses$/,                                       // GET /api/v1/courses
  /^\/courses\/\d+$/,                                  // GET /api/v1/courses/:id
  /^\/courses\/\d+\/modules$/,                         // GET .../modules
  /^\/courses\/\d+\/modules\/\d+\/items$/,             // GET .../modules/:id/items
  /^\/courses\/\d+\/pages$/,                           // GET .../pages
  /^\/courses\/\d+\/pages\/[A-Za-z0-9_\-%.]+$/,        // GET .../pages/:url_or_id
  /^\/courses\/\d+\/assignments$/,                     // GET .../assignments
  /^\/courses\/\d+\/discussion_topics$/,               // GET .../discussion_topics
  /^\/courses\/\d+\/quizzes$/,                         // GET .../quizzes (Classic Quizzes)
  /^\/courses\/\d+\/files$/,                           // GET .../files
  /^\/courses\/\d+\/content_exports$/,                 // GET .../content_exports (list past exports)
  /^\/courses\/\d+\/content_exports\/\d+$/,            // GET .../content_exports/:id (poll one)
];

// ---------------------------------------------------------------------------
// 2. Startup checks — fail loudly instead of guessing.
// ---------------------------------------------------------------------------
if (!CANVAS_BASE_URL || CANVAS_BASE_URL.includes('PLACEHOLDER')) {
  console.error('✖ CANVAS_BASE_URL is not set. Copy proxy/.env.example to proxy/.env and fill it in.');
  process.exit(1);
}
if (!CANVAS_TOKEN || CANVAS_TOKEN.includes('PLACEHOLDER')) {
  console.error('✖ CANVAS_TOKEN is not set. Put your token in proxy/.env (never in the website code).');
  process.exit(1);
}
if (typeof fetch !== 'function') {
  console.error('✖ This proxy needs Node.js 18 or newer (built-in fetch). Run: node --version');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 3. HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const origin = req.headers.origin;

  // CORS: only echo back origins you've explicitly allowed.
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    // Chrome's Private/Local Network Access checks: a public HTTPS page
    // (GitHub Pages) calling 127.0.0.1 must be explicitly permitted.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }

  // Create-export: the single write this proxy performs. See SAFETY MODEL.
  if (url.pathname.startsWith('/create-export/')) {
    if (origin && !isAllowedOrigin(origin)) {
      return sendJson(res, 403, { error: `Origin ${origin} is not in ALLOWED_ORIGINS.` });
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Use POST to create an export.' });
    }
    return createExport(url, res);
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(origin && isAllowedOrigin(origin) ? 204 : 403);
    return res.end();
  }

  // Health check used by the dashboard's "Test connection" button.
  if (url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, mode: 'read-only', canvas: CANVAS_BASE_URL, downloads: true, exports: true, createExports: true });
  }

  if (url.pathname.startsWith('/api/v1/')) {
    if (origin && !isAllowedOrigin(origin)) {
      return sendJson(res, 403, { error: `Origin ${origin} is not in ALLOWED_ORIGINS.` });
    }
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'This proxy is READ ONLY. Only GET is allowed.' });
    }
    return proxyCanvas(url, res);
  }

  // Course export download: streams one .imscc Canvas already built. READ ONLY.
  // Separate from /download because an export's attachment is not a course file,
  // so it cannot be looked up through /courses/:id/files/:id.
  if (url.pathname.startsWith('/export/')) {
    if (origin && !isAllowedOrigin(origin)) {
      return sendJson(res, 403, { error: `Origin ${origin} is not in ALLOWED_ORIGINS.` });
    }
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'This proxy is READ ONLY. Only GET is allowed.' });
    }
    return proxyExport(url, res);
  }

  // File download: streams ONE course file's bytes. READ ONLY.
  if (url.pathname.startsWith('/download/')) {
    if (origin && !isAllowedOrigin(origin)) {
      return sendJson(res, 403, { error: `Origin ${origin} is not in ALLOWED_ORIGINS.` });
    }
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'This proxy is READ ONLY. Only GET is allowed.' });
    }
    return proxyDownload(url, res);
  }

  // Anything else: serve the static dashboard (so http://127.0.0.1:8787 works
  // without GitHub Pages at all — the simplest, most reliable option).
  return serveStatic(url.pathname, res);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Canvas Command Center proxy  (READ ONLY)');
  console.log(`  Dashboard : http://${HOST}:${PORT}/`);
  console.log(`  Canvas    : ${CANVAS_BASE_URL}`);
  console.log(`  Origins   : ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : '(same-origin only)'}`);
  console.log(`  Downloads : /download/:course_id/:file_id  (cap ${Math.round(MAX_DOWNLOAD_BYTES / 1048576)} MB)`);
  console.log(`  Exports   : /export/:course_id/:export_id  (cap ${Math.round(MAX_EXPORT_BYTES / 1048576)} MB)`);
  console.log('  WRITE     : POST /create-export/:course_id  (builds a .imscc; changes no course content)');
  console.log('  Stop with Ctrl+C');
  console.log('');
});

// ---------------------------------------------------------------------------
// 4. Canvas proxying with pagination
// ---------------------------------------------------------------------------
async function proxyCanvas(url, res) {
  const apiPath = url.pathname.slice('/api/v1'.length);
  if (!ALLOWED_PATHS.some((re) => re.test(apiPath))) {
    return sendJson(res, 403, { error: `Endpoint not allowlisted: /api/v1${apiPath}` });
  }

  // ?all=1 tells the proxy to follow Canvas pagination (Link: rel="next").
  const followPages = url.searchParams.get('all') === '1';
  url.searchParams.delete('all');

  let next = `${CANVAS_BASE_URL}/api/v1${apiPath}${url.search}`;
  const collected = [];
  let pages = 0;

  try {
    while (next) {
      pages += 1;
      const upstream = await fetch(next, {
        headers: {
          Authorization: `Bearer ${CANVAS_TOKEN}`, // token added HERE, server-side only
          Accept: 'application/json',
        },
      });

      const text = await upstream.text();
      let body;
      try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }

      if (!upstream.ok) {
        // Pass Canvas's error through, with a hint for the common cases.
        return sendJson(res, upstream.status, {
          error: 'Canvas returned an error',
          status: upstream.status,
          hint: hintFor(upstream.status),
          canvas: body,
        });
      }

      if (!followPages || !Array.isArray(body)) {
        return sendJson(res, 200, body);
      }

      collected.push(...body);
      next = parseNextLink(upstream.headers.get('link'));
      if (pages >= MAX_PAGES) {
        console.warn(`⚠ Stopped after ${MAX_PAGES} pages for ${apiPath}. Raise MAX_PAGES if needed.`);
        break;
      }
    }
    return sendJson(res, 200, collected);
  } catch (err) {
    return sendJson(res, 502, { error: 'Could not reach Canvas', detail: String(err.message || err) });
  }
}

// ---------------------------------------------------------------------------
// 3b. Create a course export  — THE ONLY WRITE IN THIS PROXY
// ---------------------------------------------------------------------------
// POST /api/v1/courses/:id/content_exports asks Canvas to build a .imscc.
// The body is built HERE, not taken from the browser, so this route can only
// ever request a common cartridge for one course and nothing else.
async function createExport(url, res) {
  const m = /^\/create-export\/(\d+)$/.exec(url.pathname);
  if (!m) return sendJson(res, 400, { error: 'Expected /create-export/:course_id' });
  const courseId = m[1];

  try {
    const body = new URLSearchParams({
      export_type: 'common_cartridge',
      skip_notifications: 'true',     // don't email the user when it finishes
    });
    const made = await fetch(`${CANVAS_BASE_URL}/api/v1/courses/${courseId}/content_exports`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CANVAS_TOKEN}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    const text = await made.text();
    let parsed; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
    if (!made.ok) {
      return sendJson(res, made.status, {
        error: 'Canvas would not start the export', status: made.status,
        hint: made.status === 403
          ? 'Your Canvas role may not allow exporting this course.'
          : hintFor(made.status),
        canvas: parsed,
      });
    }
    console.log(`  → created export ${parsed && parsed.id} for course ${courseId}`);
    return sendJson(res, 200, parsed);
  } catch (err) {
    return sendJson(res, 502, { error: 'Could not reach Canvas', detail: String(err.message || err) });
  }
}

// ---------------------------------------------------------------------------
// 4a. Course export downloads
// ---------------------------------------------------------------------------
// Canvas builds a .imscc when someone runs Settings -> Export Course Content.
// This streams an export that ALREADY EXISTS. It does not create one: creating
// an export is a POST, and this proxy stays GET-only on purpose.
async function proxyExport(url, res) {
  const m = /^\/export\/(\d+)\/(\d+)$/.exec(url.pathname);
  if (!m) return sendJson(res, 400, { error: 'Expected /export/:course_id/:export_id' });
  const [, courseId, exportId] = m;

  try {
    const metaRes = await fetch(`${CANVAS_BASE_URL}/api/v1/courses/${courseId}/content_exports/${exportId}`, {
      headers: { Authorization: `Bearer ${CANVAS_TOKEN}`, Accept: 'application/json' },
    });
    if (!metaRes.ok) {
      return sendJson(res, metaRes.status, {
        error: 'Canvas returned an error', status: metaRes.status, hint: hintFor(metaRes.status),
      });
    }
    const exp = await metaRes.json();
    if (exp.workflow_state !== 'exported') {
      return sendJson(res, 409, {
        error: `That export is "${exp.workflow_state}", not finished.`,
        hint: 'Wait for Canvas to finish building it, then try again.',
      });
    }
    if (!exp.attachment || !exp.attachment.url) {
      return sendJson(res, 404, { error: 'That export has no downloadable file (it may have expired).' });
    }
    const size = Number(exp.attachment.size || 0);
    if (size > MAX_EXPORT_BYTES) {
      return sendJson(res, 413, {
        error: `That export is ${size} bytes; the cap is ${MAX_EXPORT_BYTES}.`,
        hint: 'Raise MAX_EXPORT_BYTES in proxy/.env to allow it.',
      });
    }

    // The attachment URL carries a short-lived verifier. Used here, never sent
    // to the browser.
    const binRes = await fetch(exp.attachment.url);
    if (!binRes.ok) {
      return sendJson(res, binRes.status, { error: 'Could not fetch the export file from Canvas.' });
    }
    const buf = Buffer.from(await binRes.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    return res.end(buf);
  } catch (err) {
    return sendJson(res, 502, { error: 'Could not reach Canvas', detail: String(err.message || err) });
  }
}

// ---------------------------------------------------------------------------
// 4b. File downloads
// ---------------------------------------------------------------------------
async function proxyDownload(url, res) {
  const m = /^\/download\/(\d+)\/(\d+)$/.exec(url.pathname);
  if (!m) return sendJson(res, 400, { error: 'Expected /download/:course_id/:file_id' });
  const [, courseId, fileId] = m;

  try {
    // Look the file up THROUGH its course, so a bare file id can't reach a file
    // in some other course the token happens to have access to.
    const metaRes = await fetch(`${CANVAS_BASE_URL}/api/v1/courses/${courseId}/files/${fileId}`, {
      headers: { Authorization: `Bearer ${CANVAS_TOKEN}`, Accept: 'application/json' },
    });
    if (!metaRes.ok) {
      return sendJson(res, metaRes.status, {
        error: 'Canvas returned an error', status: metaRes.status, hint: hintFor(metaRes.status),
      });
    }
    const file = await metaRes.json();
    const size = Number(file.size || 0);
    if (size > MAX_DOWNLOAD_BYTES) {
      return sendJson(res, 413, {
        error: `That file is ${size} bytes; the cap is ${MAX_DOWNLOAD_BYTES}.`,
        hint: 'Raise MAX_DOWNLOAD_BYTES in proxy/.env to allow it.',
      });
    }

    // file.url carries a short-lived verifier token. It is used HERE and is
    // never sent to the browser.
    const binRes = await fetch(file.url);
    if (!binRes.ok) {
      return sendJson(res, binRes.status, { error: 'Could not fetch the file body from Canvas.' });
    }
    const buf = Buffer.from(await binRes.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': file['content-type'] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    return res.end(buf);
  } catch (err) {
    return sendJson(res, 502, { error: 'Could not reach Canvas', detail: String(err.message || err) });
  }
}

// Canvas pagination: Link: <https://...&page=2>; rel="next", <...>; rel="last"
function parseNextLink(header) {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (m) {
      // Only follow links that stay on your Canvas host.
      return m[1].startsWith(CANVAS_BASE_URL) ? m[1] : null;
    }
  }
  return null;
}

function hintFor(status) {
  if (status === 401) return 'Token missing, expired, or revoked. Request a new token and update proxy/.env.';
  if (status === 403) return 'Your Canvas role may lack permission for this endpoint, or Canvas rate-limited you ("Rate Limit Exceeded") — check the message below.';
  if (status === 404) return 'Not found — check the course/page ID, or the feature may be disabled in this course.';
  if (status === 429) return 'Rate limited — wait a moment and retry.';
  return undefined;
}

// ---------------------------------------------------------------------------
// 5. Helpers
// ---------------------------------------------------------------------------
function isAllowedOrigin(origin) {
  const o = origin.replace(/\/+$/, '');
  return o === `http://${HOST}:${PORT}` || o === `http://localhost:${PORT}` || ALLOWED_ORIGINS.includes(o);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.md': 'text/plain; charset=utf-8',
};

function serveStatic(pathname, res) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    // A malformed escape such as "/%E0%A4" would otherwise throw and crash the proxy.
    res.writeHead(400); return res.end('Bad request');
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(SITE_ROOT, '.' + rel);
  // Block path traversal, never serve the proxy folder (it holds .env), and
  // refuse any dot-file or dot-folder anywhere in the path (.git/, .env, .github/).
  const hasDotSegment = path.relative(SITE_ROOT, file).split(path.sep).some((seg) => seg.startsWith('.'));
  if (!file.startsWith(SITE_ROOT + path.sep) || file.startsWith(__dirname) || hasDotSegment) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    // no-store: this is a local dev server, and without it browsers heuristically
    // cache the JS/CSS and keep serving an old build after every edit.
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store, must-revalidate',
    });
    res.end(data);
  });
}

// Minimal .env reader (KEY=value per line, # comments). Real env vars win.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    const val = m[2].replace(/^["']|["']$/g, '');
    if (!(m[1] in process.env)) process.env[m[1]] = val;
  }
}
