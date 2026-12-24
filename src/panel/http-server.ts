import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { InputError, NotFoundError } from '../common.js';
import {
  createPanelApiDispatcher,
  PANEL_API_CAPABILITIES,
  PANEL_API_VERSION,
} from './api-router.js';
import type { PanelServerOptions } from './context.js';
import {
  categoriesForPanelMutationPath,
  categoriesForStudioAction,
  PanelExternalStateWatcher,
} from './external-watcher.js';
import { createPanelServices, type PanelServices } from './index.js';

export { PANEL_API_CAPABILITIES, PANEL_API_VERSION };
export const PANEL_TOKEN_ENV = 'EVOLVE_PANEL_TOKEN';

export interface PanelHttpServerOptions extends PanelServerOptions {
  host?: string;
  port?: number;
  token?: string;
  html?: string;
  htmlPath?: string;
  services?: PanelServices;
  externalWatcherDebounceMs?: number;
  externalWatcherCooldownMs?: number;
}

export interface PanelHttpServerHandle {
  server: Server;
  token: string;
  host: string;
  port: number;
  url: string;
  services: PanelServices;
  start: () => Promise<{ url: string; host: string; port: number; token: string }>;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PANEL_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
].join('; ');

function isLoopbackHostHeader(value: string | undefined): boolean {
  if (!value) return true;
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(value.trim());
}

function isAllowedOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1');
  } catch {
    return false;
  }
}

export function assertLoopbackBindHost(host: string | undefined): string {
  const normalized = (host ?? '127.0.0.1').trim();
  if (!normalized || !/^(?:127\.0\.0\.1|localhost|::1|\[::1\])$/i.test(normalized)) {
    throw new InputError(`Panel server only binds to loopback hosts (received: ${host})`);
  }
  return normalized === '[::1]' ? '::1' : normalized;
}

const PANEL_TOKEN_RE = /^[A-Za-z0-9._~-]{32,256}$/;

export function validatePanelToken(raw: string): string {
  if (typeof raw !== 'string' || !PANEL_TOKEN_RE.test(raw)) {
    throw new InputError('Panel token must be 32-256 URL-safe ASCII characters (A-Za-z0-9._~-)');
  }
  return raw;
}

function tokensEqual(expected: string, candidate: string | undefined): boolean {
  if (!candidate) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function safeHtmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function resolveDefaultHtmlPath(): string | undefined {
  const envPath = process.env.EVOLVE_APP_HTML?.trim();
  if (envPath && existsSync(envPath)) return envPath;
  const candidates = [
    fileURLToPath(new URL('../app-panel.html', import.meta.url)),
    fileURLToPath(new URL('../../dist/app-panel.html', import.meta.url)),
  ];
  return candidates.find(candidate => existsSync(candidate));
}

function loadPanelHtml(options: PanelHttpServerOptions, token: string): string {
  let html: string | undefined = options.html;
  if (!html) {
    const targetPath = options.htmlPath ?? resolveDefaultHtmlPath();
    if (!targetPath || !existsSync(targetPath)) {
      throw new NotFoundError('Compiled Evolve Studio bundle (dist/app-panel.html) not found. Run `npm run build` first.');
    }
    html = readFileSync(targetPath, 'utf8');
  }
  const metaTag = `<meta name="evolve-token" content="${safeHtmlAttribute(token)}">\n<meta name="evolve-api-base" content="/api/v1">`;
  if (html.includes('</head>')) {
    return html.replace('</head>', `${metaTag}\n</head>`);
  }
  return `${metaTag}\n${html}`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw new InputError('Request body exceeds 2 MiB limit');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InputError('Invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InputError('JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function qStr(url: URL, key: string): string | undefined {
  const value = url.searchParams.get(key);
  return value !== null && value !== '' ? value : undefined;
}

export function createPanelServer(root: string, options: PanelHttpServerOptions = {}): PanelHttpServerHandle {
  const bindHost = assertLoopbackBindHost(options.host);
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new InputError(`Invalid port: ${requestedPort}`);
  }
  const token = options.token !== undefined
    ? validatePanelToken(options.token)
    : randomBytes(24).toString('hex');
  const ownsServices = !options.services;
  const services = options.services ?? createPanelServices(root, options);
  const dispatcher = createPanelApiDispatcher(services);
  const sseClients = new Map<ServerResponse, ReturnType<typeof setInterval>>();
  let activeUrl = `http://${bindHost === '::1' ? '[::1]' : bindHost}:${requestedPort}`;
  let activePort = requestedPort;

  const removeSseClient = (client: ServerResponse) => {
    const timer = sseClients.get(client);
    if (timer === undefined) return;
    clearInterval(timer);
    sseClients.delete(client);
    if (sseClients.size === 0) {
      externalWatcher.stop();
    }
  };

  const broadcastEvent = (eventName: string, data: unknown) => {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [client] of [...sseClients.entries()]) {
      try {
        client.write(payload);
      } catch {
        removeSseClient(client);
      }
    }
  };

  const externalWatcher = new PanelExternalStateWatcher(services.manager.getRoot(), {
    debounceMs: options.externalWatcherDebounceMs,
    selfWriteCooldownMs: options.externalWatcherCooldownMs,
    onMutation: event => {
      broadcastEvent('mutation', event);
    },
  });

  const unsubscribeWorkspace = services.manager.onWorkspaceChange(nextRoot => {
    externalWatcher.setWorkspace(nextRoot);
  });
  const unsubscribeAgent = services.manager.getAgentManager().onEvent(event => {
    broadcastEvent('agent', event);
  });
  const unsubscribeStudio = services.studio.onEvent((eventName, data) => {
    if (eventName === 'mutation' && data && typeof data === 'object') {
      const payload = data as { action?: unknown; workspace?: unknown };
      const ws = typeof payload.workspace === 'string' && payload.workspace
        ? payload.workspace
        : services.manager.getRoot();
      const action = typeof payload.action === 'string' ? payload.action : undefined;
      externalWatcher.recordSelfMutation(ws, categoriesForStudioAction(action));
    }
    broadcastEvent(eventName, data);
  });

  const server = createServer(async (req, res) => {
    try {
      if (!isLoopbackHostHeader(req.headers.host)) {
        return json(res, 403, { error: 'Non-loopback Host header rejected' });
      }
      const fetchSite = req.headers['sec-fetch-site'];
      if (typeof fetchSite === 'string' && !['same-origin', 'same-site', 'none'].includes(fetchSite)) {
        return json(res, 403, { error: 'Cross-site request rejected' });
      }
      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin)) {
        return json(res, 403, { error: 'Cross-origin request rejected' });
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'public, max-age=3600' });
        res.end();
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = loadPanelHtml(options, token);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': PANEL_CSP,
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (!url.pathname.startsWith('/api/v1/')) {
        return json(res, 404, { error: 'Not found' });
      }

      const headerToken = typeof req.headers['x-evolve-token'] === 'string' ? req.headers['x-evolve-token'] : undefined;
      const sseToken = url.pathname === '/api/v1/events' ? qStr(url, 'token') : undefined;
      if (!tokensEqual(token, headerToken ?? sseToken)) {
        return json(res, 401, { error: 'Missing or invalid X-Evolve-Token' });
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, workspace: services.manager.getRoot() })}\n\n`);
        const timer = setInterval(() => {
          try {
            res.write(': keepalive\n\n');
          } catch {
            removeSseClient(res);
          }
        }, 25_000);
        sseClients.set(res, timer);
        externalWatcher.setWorkspace(services.manager.getRoot());
        externalWatcher.start();
        const cleanupClient = () => removeSseClient(res);
        res.once('close', cleanupClient);
        req.once('aborted', cleanupClient);
        return;
      }

      if (req.method !== 'GET' && req.method !== 'POST') {
        return json(res, 405, { error: 'Method not allowed' });
      }

      const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
      const requestedWs = (typeof body?.workspace === 'string' && body.workspace.trim())
        || qStr(url, 'workspace');
      const workspaceBeforeDispatch = services.manager.getRoot();
      let targetWorkspace = workspaceBeforeDispatch;
      if (requestedWs && url.pathname !== '/api/v1/workspaces/select') {
        try {
          targetWorkspace = services.manager.resolveWorkspace(requestedWs);
        } catch {
          // Let dispatcher validate and return a 400 InputError
          targetWorkspace = workspaceBeforeDispatch;
        }
      }
      const result = await dispatcher.dispatch({
        method: req.method,
        path: url.pathname,
        query: url,
        body,
        ...(url.pathname !== '/api/v1/workspaces/select' && !requestedWs
          ? { workspace: workspaceBeforeDispatch }
          : {}),
      });
      if (result.status === 200 && result.mutated) {
        const mutatedWorkspace = url.pathname === '/api/v1/workspaces/select'
          ? services.manager.getRoot()
          : targetWorkspace;
        externalWatcher.recordSelfMutation(
          mutatedWorkspace,
          categoriesForPanelMutationPath(url.pathname, body),
        );
        broadcastEvent('mutation', { path: url.pathname, workspace: mutatedWorkspace });
      }
      return json(res, result.status, result.data);
    } catch (error) {
      if (error instanceof InputError) {
        return json(res, 400, { error: error.message });
      }
      if (error instanceof NotFoundError) {
        return json(res, 404, { error: error.message });
      }
      return json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  const handle: PanelHttpServerHandle = {
    server,
    token,
    host: bindHost,
    get port() {
      return activePort;
    },
    get url() {
      return activeUrl;
    },
    services,
    start: () => new Promise((resolveStart, rejectStart) => {
      const onError = (error: Error) => {
        server.off('error', onError);
        rejectStart(error);
      };
      server.once('error', onError);
      server.listen(requestedPort, bindHost, () => {
        server.off('error', onError);
        const addr = server.address();
        activePort = typeof addr === 'object' && addr ? addr.port : requestedPort;
        const hostLabel = bindHost === '::1' ? '[::1]' : bindHost;
        activeUrl = `http://${hostLabel}:${activePort}`;
        resolveStart({ url: activeUrl, host: bindHost, port: activePort, token });
      });
    }),
    close: async () => {
      unsubscribeAgent();
      unsubscribeStudio();
      unsubscribeWorkspace();
      externalWatcher.close();
      for (const [client, timer] of sseClients.entries()) {
        clearInterval(timer);
        try {
          client.destroy();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      if (ownsServices) {
        await services.close();
      }
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      }
    },
  };

  return handle;
}
