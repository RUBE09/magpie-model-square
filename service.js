import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateSnapshot } from './scripts/manual-update.mjs';

export const DEFAULT_PORT = 4389;

const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function allowedPort(value) {
  const port = Number(value ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('模型广场服务端口无效。');
  return port;
}

function sameSecret(received, expected) {
  const left = Buffer.from(String(received ?? ''));
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function responseHeaders(origin) {
  const headers = { 'cache-control': 'no-store', vary: 'Origin', 'x-content-type-options': 'nosniff' };
  if (origin) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-headers'] = 'Authorization, Content-Type';
    headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
  }
  return headers;
}

function json(response, status, payload, origin) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...responseHeaders(origin),
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function validUiOrigin(value) {
  if (!value) return null;
  const origin = new URL(value);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.origin !== value) {
    throw new Error('页面来源无效。');
  }
  return origin.origin;
}

function staticFile(root, pathname) {
  if (pathname === '/app.bundle.js') return path.join(root, 'page', 'app.bundle.js');
  if (pathname === '/bridge.js') return path.join(root, 'page', 'bridge.js');
  if (pathname === '/style.css') return path.join(root, 'page', 'style.css');
  if (pathname === '/icon.svg') return path.join(root, 'page', 'icon.svg');
  const icon = pathname.match(/^\/icons\/([a-z0-9-]+\.svg)$/);
  if (icon) return path.join(root, 'page', 'icons', icon[1]);
  return null;
}

export function createModelSquareService({
  root = path.dirname(fileURLToPath(import.meta.url)),
  options = {},
  update = updateSnapshot,
} = {}) {
  const port = allowedPort(options.port);
  const token = randomBytes(32).toString('hex');
  let server;
  let updating = false;

  const serverPort = () => server?.address()?.port ?? port;

  async function servePage(request, response, url, origin, host) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      json(response, 405, { ok: false, error: 'Method not allowed' }, origin);
      return;
    }
    const uiOrigin = validUiOrigin(url.searchParams.get('uiOrigin'));
    const nonce = randomBytes(16).toString('base64');
    const origins = [...new Set([`http://${host}`, ...(uiOrigin ? [uiOrigin] : [])])].join(' ');
    const payload = JSON.stringify({ token, version: 1 }).replaceAll('<', '\\u003c');
    let html = await readFile(path.join(root, 'page', 'view.html'), 'utf8');
    html = html.replace('</head>', `<script nonce="${nonce}">window.__MODEL_SQUARE__=${payload};</script></head>`);
    const headers = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'self' ${origins}; connect-src 'self' ${origins}; script-src 'self' ${origins} 'nonce-${nonce}'; style-src 'self' ${origins} 'unsafe-inline'; img-src 'self' ${origins} data:; font-src 'self' ${origins}; object-src 'none'; base-uri 'none'; form-action 'none'`,
    };
    if (origin) headers['access-control-allow-origin'] = origin;
    response.writeHead(200, headers);
    response.end(request.method === 'HEAD' ? undefined : html);
  }

  async function serveAsset(request, response, pathname, origin) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      json(response, 405, { ok: false, error: 'Method not allowed' }, origin);
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      json(response, 400, { ok: false, error: 'Bad path' }, origin);
      return;
    }
    const file = staticFile(root, decoded);
    if (!file) {
      json(response, 404, { ok: false, error: 'Not found' }, origin);
      return;
    }
    let data;
    try {
      data = await readFile(file);
    } catch {
      json(response, 404, { ok: false, error: 'Not found' }, origin);
      return;
    }
    response.writeHead(200, {
      ...responseHeaders(origin),
      'content-type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
      'content-length': data.length,
    });
    response.end(request.method === 'HEAD' ? undefined : data);
  }

  async function handle(request, response) {
    const host = request.headers.host || '';
    const url = new URL(request.url || '/', `http://${host || '127.0.0.1'}`);
    const actual = serverPort();
    const expectedHosts = [`127.0.0.1:${actual}`, `localhost:${actual}`];
    if (!expectedHosts.includes(host)) {
      json(response, 403, { ok: false, error: 'Invalid host' });
      return;
    }
    const requestOrigin = request.headers.origin || '';
    const allowedOrigins = new Set(['', 'null', ...expectedHosts.map((name) => `http://${name}`)]);
    if (!allowedOrigins.has(requestOrigin)) {
      json(response, 403, { ok: false, error: 'Invalid origin' });
      return;
    }
    const origin = requestOrigin || null;
    if (request.method === 'OPTIONS') {
      response.writeHead(204, responseHeaders(origin));
      response.end();
      return;
    }
    if (url.pathname === '/_model_square/health' && request.method === 'GET') {
      json(response, 200, { app: 'magpie-model-square', protocol: 1 }, origin);
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      await servePage(request, response, url, origin, host);
      return;
    }
    if (url.pathname === '/api/update') {
      if (request.method !== 'POST') {
        json(response, 405, { ok: false, error: 'Method not allowed' }, origin);
        return;
      }
      const authorization = request.headers.authorization || '';
      const received = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
      if (!sameSecret(received, token)) {
        json(response, 401, { ok: false, error: 'Unauthorized' }, origin);
        return;
      }
      if (Number(request.headers['content-length'] || 0) > 4096) {
        json(response, 413, { ok: false, error: 'Request too large' }, origin);
        return;
      }
      if (updating) {
        json(response, 409, { ok: false, error: '已有更新正在进行，请稍候。' }, origin);
        return;
      }
      updating = true;
      request.resume();
      try {
        const summary = await update({ root });
        json(response, 200, { ok: true, summary }, origin);
      } catch (error) {
        json(response, 500, { ok: false, error: String(error?.message || error).slice(0, 2000) }, origin);
      } finally {
        updating = false;
      }
      return;
    }
    await serveAsset(request, response, url.pathname, origin);
  }

  return {
    get port() {
      return serverPort();
    },
    start() {
      if (server) return Promise.resolve({ port: serverPort() });
      server = createServer((request, response) => {
        handle(request, response).catch((error) => {
          if (!response.headersSent) json(response, 500, { ok: false, error: String(error?.message || error) });
          else response.end();
        });
      });
      return new Promise((resolve, reject) => {
        server.once('error', (error) => {
          server = undefined;
          reject(error);
        });
        server.listen(port, '127.0.0.1', () => resolve({ port: serverPort() }));
      });
    },
    close() {
      if (!server) return Promise.resolve();
      const active = server;
      server = undefined;
      return new Promise((resolve) => active.close(() => resolve()));
    },
  };
}

let sharedService;
let sharedStarting;

async function healthy(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/_model_square/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return false;
    const payload = await response.json();
    return payload?.app === 'magpie-model-square' && payload?.protocol === 1;
  } catch {
    return false;
  }
}

async function ensureSharedService(options) {
  if (sharedService) return;
  sharedStarting ??= (async () => {
    const service = createModelSquareService({ root: path.dirname(fileURLToPath(import.meta.url)), options });
    try {
      await service.start();
      sharedService = service;
    } catch (error) {
      if (error?.code === 'EADDRINUSE' && await healthy(service.port)) return;
      throw error;
    }
  })().finally(() => {
    sharedStarting = undefined;
  });
  await sharedStarting;
}

export default {
  id: 'magpie-model-square',
  async server(_input, options = {}) {
    await ensureSharedService(options);
    return {};
  },
};
