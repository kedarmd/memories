import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { SharedCoreClient } from './shared-core.ts';
import { browserProjectListInput, browserTaskPageInput } from './storage.ts';

const DEFAULT_WEB_ROOT = fileURLToPath(new URL('../web-dist/', import.meta.url));
const MAX_URL_BYTES = 2_048;
const id = z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const taskScope = z.object({ projectId: id }).strict();
const searchScope = z.object({ projectId: id, query: z.string().trim().min(1).max(500), taskId: id.optional() }).strict();
const mimeTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};

type BrowserOperation = 'browser-projects' | 'project-list' | 'project-preview' | 'project-register' | 'project-update-preview' | 'project-update' | 'project-archive' | 'project-restore' | 'project-restore-preview' | 'browser-project' | 'browser-tasks' | 'browser-task' | 'browser-knowledge' | 'browser-search' | 'browser-review-resolve' | 'browser-chat';
export type BrowserCore = Pick<SharedCoreClient, 'call'>;
export type BrowserServer = {
  server: Server;
  token: string;
  origin: string;
  setOrigin(value: string): void;
  close(): Promise<void>;
};

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'content-length': body.length,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  });
  response.end(body);
}

function setSecurityHeaders(response: ServerResponse, asset = false): void {
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('x-frame-options', 'DENY');
  response.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  response.setHeader('cache-control', asset ? 'public, max-age=31536000, immutable' : 'no-store');
}

function safeTokenMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const actualHash = createHash('sha256').update(actual).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function staticPath(urlPath: string, webRoot: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolved = resolve(webRoot, relative);
  if (resolved !== webRoot && !resolved.startsWith(`${webRoot}${sep}`)) return null;
  return resolved;
}

async function routeApi(request: IncomingMessage, response: ServerResponse, core: BrowserCore, signal: AbortSignal): Promise<void> {
  const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
  const parts = parsed.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
  const scopedPost = parts.length === 4 && parts[0] === 'api' && parts[1] === 'projects' && ['reviews', 'chat', 'archive', 'restore', 'restore-preview', 'settings', 'settings-preview'].includes(parts[3] ?? '');
  const projectManagementPost = parts.length === 3 && parts[0] === 'api' && parts[1] === 'projects' && ['preview', 'register'].includes(parts[2] ?? '');
  if (request.method !== 'GET' && !(request.method === 'POST' && (scopedPost || projectManagementPost))) {
    sendJson(response, 405, { error: 'method_not_allowed' });
    return;
  }
  let result: unknown;
  let operation: BrowserOperation;
  let input: unknown;
  if (parts.length === 3 && parts[1] === 'projects' && parts[2] === 'preview' && request.method === 'POST') {
    operation = 'project-preview';
    input = z.object({ path: z.string().trim().min(1).max(2_000) }).strict().parse(await readBody(request));
  } else if (parts.length === 3 && parts[1] === 'projects' && parts[2] === 'register' && request.method === 'POST') {
    operation = 'project-register';
    input = z.object({ path: z.string().trim().min(1).max(2_000), id, name: z.string().trim().min(1).max(160), branch: z.string().trim().max(240).nullable(), initialRefresh: z.boolean(), expectedGitRoot: z.string().trim().min(1).max(2_000), expectedIdentity: z.string().regex(/^[a-f0-9]{64}$/u) }).strict().parse(await readBody(request));
  } else if (parts.length === 2 && parts[1] === 'projects') {
    const page = browserProjectListInput.parse(Object.fromEntries(parsed.searchParams));
    if (page.archived) {
      operation = 'project-list';
      input = page;
    } else {
      operation = 'browser-projects';
      input = { offset: page.offset, limit: page.limit };
    }
  } else if (parts.length === 3 && parts[1] === 'projects') {
    operation = 'browser-project';
    input = taskScope.parse({ projectId: parts[2] });
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'tasks') {
    operation = 'browser-tasks';
    input = browserTaskPageInput.parse({ ...Object.fromEntries(parsed.searchParams), projectId: parts[2] });
  } else if (parts.length === 5 && parts[1] === 'projects' && parts[3] === 'tasks') {
    operation = 'browser-task';
    input = { ...taskScope.parse({ projectId: parts[2] }), taskId: id.parse(parts[4]) };
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'knowledge') {
    operation = 'browser-knowledge';
    input = taskScope.parse({ projectId: parts[2] });
  } else if (parts.length === 5 && parts[1] === 'projects' && parts[3] === 'knowledge' && parts[4] === 'sections') {
    operation = 'browser-knowledge';
    input = { ...taskScope.parse({ projectId: parts[2] }), sectionId: id.parse(parsed.searchParams.get('id')) };
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'search') {
    operation = 'browser-search';
    input = searchScope.parse({ projectId: parts[2], query: parsed.searchParams.get('q'), ...(parsed.searchParams.has('taskId') ? { taskId: parsed.searchParams.get('taskId') } : {}) });
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'reviews' && request.method === 'POST') {
    operation = 'browser-review-resolve';
    input = z.object({ projectId: id, reviewId: id, resolution: z.enum(['accept', 'dismiss']), rationale: z.string().trim().min(1).max(1000), reviewer: z.string().trim().min(1).max(120) })
      .strict().refine((value) => value.projectId === parts[2], 'Review project does not match path scope').parse(await readBody(request));
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'chat' && request.method === 'POST') {
    operation = 'browser-chat';
    input = z.object({ projectId: id, query: z.string().trim().min(1).max(500), taskId: id.optional(), allowInference: z.boolean() })
      .strict().refine((value) => value.projectId === parts[2], 'Chat project does not match path scope').parse(await readBody(request));
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'archive' && request.method === 'POST') {
    operation = 'project-archive';
    input = taskScope.parse({ projectId: parts[2] });
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'restore' && request.method === 'POST') {
    operation = 'project-restore';
    input = z.object({ projectId: id, expectedIdentity: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict().parse({ ...await readBody(request) as object, projectId: parts[2] });
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'restore-preview' && request.method === 'POST') {
    operation = 'project-restore-preview';
    input = taskScope.parse({ projectId: parts[2] });
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'settings' && request.method === 'POST') {
    operation = 'project-update';
    input = z.object({ projectId: id, name: z.string().trim().min(1).max(160).optional(), path: z.string().trim().min(1).max(2_000).optional(), branch: z.string().trim().min(1).max(240).optional(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(), expectedIdentity: z.string().regex(/^[a-f0-9]{64}$/u).optional() })
      .strict().refine((value) => value.projectId === parts[2], 'Project settings do not match path scope').parse(await readBody(request));
  } else if (parts.length === 4 && parts[1] === 'projects' && parts[3] === 'settings-preview' && request.method === 'POST') {
    operation = 'project-update-preview';
    input = z.object({ projectId: id, path: z.string().trim().min(1).max(2_000).optional(), branch: z.string().trim().min(1).max(240).optional() })
      .strict().refine((value) => value.projectId === parts[2], 'Project settings do not match path scope').parse(await readBody(request));
  } else {
    if (request.method === 'POST') { sendJson(response, 405, { error: 'method_not_allowed' }); return; }
    sendJson(response, 404, { error: 'not_found' });
    return;
  }
  result = await core.call(operation, input, signal);
  sendJson(response, 200, { result });
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 16_384) throw Object.assign(new Error('Request body is too large'), { code: 'body_too_large' });
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new Error('Invalid JSON body'); }
}

export function createBrowserServer(core: BrowserCore, options: { webRoot?: string } = {}): BrowserServer {
  const webRoot = resolve(options.webRoot ?? DEFAULT_WEB_ROOT);
  if (!existsSync(resolve(webRoot, 'index.html'))) throw new Error(`Browser UI build not found at ${webRoot}; run npm run build:web first`);
  const token = randomBytes(32).toString('base64url');
  let origin = '';
  const server = createServer((request, response) => {
    setSecurityHeaders(response);
    const host = request.headers.host;
    if (!origin || host !== new URL(origin).host) { sendJson(response, 421, { error: 'host_not_allowed' }); return; }
    const rawUrl = request.url ?? '/';
    if (Buffer.byteLength(rawUrl) > MAX_URL_BYTES) { sendJson(response, 414, { error: 'url_too_long' }); return; }
    let url: URL;
    try { url = new URL(rawUrl, origin); } catch { sendJson(response, 400, { error: 'invalid_url' }); return; }
    if (url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET' && request.method !== 'POST') { sendJson(response, 405, { error: 'method_not_allowed' }); return; }
      if ((request.headers.origin && request.headers.origin !== origin) || request.headers['sec-fetch-site'] === 'cross-site') {
        sendJson(response, 403, { error: 'origin_not_allowed' }); return;
      }
      if (request.method === 'GET' && (request.headers['content-length'] && request.headers['content-length'] !== '0' || request.headers['transfer-encoding'])) {
        sendJson(response, 413, { error: 'body_not_allowed' }); return;
      }
      if (request.method === 'POST' && (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '') || Number(request.headers['content-length'] ?? 0) > 16_384)) {
        sendJson(response, 413, { error: 'invalid_or_oversized_body' }); return;
      }
      if (!safeTokenMatch(request.headers.authorization?.replace(/^Bearer\s+/i, ''), token) || !/^Bearer\s+\S+$/i.test(request.headers.authorization ?? '')) {
        sendJson(response, 401, { error: 'unauthorized' }); return;
      }
      const controller = new AbortController();
      const abort = () => { if (!response.writableEnded) controller.abort(); };
      request.once('aborted', abort);
      response.once('close', abort);
      void routeApi(request, response, core, controller.signal).catch((error: unknown) => {
        if (response.destroyed || response.writableEnded) return;
        if (error instanceof z.ZodError) { sendJson(response, 400, { error: 'invalid_request' }); return; }
        if (error instanceof Error && /Unknown (project|task)/u.test(error.message)) { sendJson(response, 404, { error: 'not_found' }); return; }
        sendJson(response, 500, { error: 'internal_error' });
      });
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') { sendJson(response, 405, { error: 'method_not_allowed' }); return; }
    const candidate = staticPath(url.pathname, webRoot);
    let file: string | null = candidate;
    try {
      if (!candidate || !existsSync(candidate)) file = null;
      else {
        file = realpathSync(candidate);
        if (file !== webRoot && !file.startsWith(`${webRoot}${sep}`)) file = null;
      }
    } catch { file = null; }
    if (!file || !statSync(file).isFile()) { sendJson(response, 404, { error: 'not_found' }); return; }
    setSecurityHeaders(response, file !== resolve(webRoot, 'index.html'));
    response.setHeader('content-type', mimeTypes[extname(file)] ?? 'application/octet-stream');
    if (request.method === 'HEAD') { response.end(); return; }
    createReadStream(file).on('error', () => { if (!response.headersSent) sendJson(response, 500, { error: 'asset_read_failed' }); else response.destroy(); }).pipe(response);
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 16;
  return {
    server, token, get origin() { return origin; },
    setOrigin: (value) => { origin = value; },
    close: () => new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose())),
  };
}

export async function listenBrowser(server: BrowserServer, port = 0): Promise<string> {
  await new Promise<void>((resolveListen, reject) => {
    server.server.once('error', reject);
    server.server.listen(port, '127.0.0.1', () => { server.server.removeListener('error', reject); resolveListen(); });
  });
  const address = server.server.address();
  if (!address || typeof address === 'string') throw new Error('Browser server did not bind a TCP port');
  const origin = `http://127.0.0.1:${address.port}`;
  server.setOrigin(origin);
  return `${origin}/#${server.token}`;
}
