import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { renderMermaidSVG } from 'beautiful-mermaid';
import { z } from 'zod';

(globalThis as unknown as Record<string, unknown>).__evolveMermaidEngine = { renderMermaidSVG };

type EventHandler = (payload: unknown) => void;
type RequestOptions = { timeoutMs?: number };

interface ProxyRequestPayload {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number | boolean | string[] | undefined>;
  body?: Record<string, unknown>;
  bypassCache?: boolean;
}

interface ProxyResponsePayload {
  status: number;
  data: unknown;
}

interface ToolDeepLinkPayload {
  tab?: string;
  workspace?: string;
  itemId?: string;
  sessionId?: string;
  sessionTier?: string;
}

function readMeta(name: string): string | null {
  const el = document.querySelector(`meta[name="${name}"]`);
  return el?.getAttribute('content') ?? null;
}

function parseQueryDeepLink(): ToolDeepLinkPayload | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab') || undefined;
    const itemId = params.get('itemId') || undefined;
    const sessionId = params.get('sessionId') || undefined;
    const sessionTier = params.get('tier') || params.get('sessionTier') || undefined;
    const workspace = params.get('workspace') || undefined;
    if (!tab && !itemId && !sessionId && !workspace) return null;
    return { tab, itemId, sessionId, sessionTier, workspace };
  } catch {
    return null;
  }
}

function extractMcpJson(result: unknown): unknown {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  const firstText = r.content?.find(item => item.type === 'text')?.text;
  if (r.isError) {
    throw new Error(firstText || 'MCP tool call failed');
  }
  if (r.structuredContent !== undefined) return r.structuredContent;
  if (firstText) {
    try {
      return JSON.parse(firstText);
    } catch {
      return firstText;
    }
  }
  return undefined;
}

function buildQueryString(query?: Record<string, string | number | boolean | string[] | undefined>): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== null && String(item) !== '') {
          params.append(k, String(item));
        }
      }
    } else {
      params.set(k, String(v));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

function detectInitialTheme(): 'light' | 'dark' {
  try {
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
  } catch {
    // ignore
  }
  return 'dark';
}

function createUniversalHostRuntime() {
  const httpToken = readMeta('evolve-token');
  const httpApiBase = readMeta('evolve-api-base') || '/api/v1';
  const mode: 'http' | 'mcp' = httpToken ? 'http' : 'mcp';

  const listeners = new Map<string, Set<EventHandler>>();
  const settingsListeners = new Set<(change: { key: string; newValue: unknown }) => void>();
  let activeWorkspace: string | undefined;
  let currentTheme: 'light' | 'dark' = detectInitialTheme();
  let currentLocale = navigator.language || 'zh-CN';
  let prefsCache: Record<string, unknown> | null = null;
  let prefsLoadPromise: Promise<Record<string, unknown>> | null = null;
  let taskPollTimer: ReturnType<typeof setInterval> | null = null;
  let sse: EventSource | null = null;
  let pendingDeepLink: ToolDeepLinkPayload | null = parseQueryDeepLink();

  const emit = (event: string, payload: unknown) => {
    const handlers = listeners.get(event);
    if (!handlers) return;
    for (const fn of [...handlers]) {
      try {
        fn(payload);
      } catch {
        // isolate subscriber errors
      }
    }
  };

  const applyTheme = (theme: 'light' | 'dark') => {
    currentTheme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = currentTheme;
    document.documentElement.style.colorScheme = currentTheme;
    try {
      applyDocumentTheme(currentTheme);
    } catch {
      // ignore outside MCP host
    }
    emit('host.theme', { theme: currentTheme });
  };

  applyTheme(currentTheme);

  let mcpApp: App | null = null;
  let mcpConnectPromise: Promise<void> | null = null;
  let hostCapabilities: Record<string, unknown> = {};

  function dispatchDeepLink(payload: ToolDeepLinkPayload) {
    if (payload.workspace && payload.workspace !== activeWorkspace) {
      activeWorkspace = payload.workspace;
    }
    if (payload.itemId) {
      emit('panel.command', { command: 'open-kb', id: payload.itemId });
    } else if (payload.sessionId) {
      emit('panel.command', { command: 'open-session', sessionId: payload.sessionId, tier: payload.sessionTier });
    } else if (payload.tab) {
      const normalized = payload.tab === 'plugins' ? 'doctor' : payload.tab;
      emit('panel.command', { command: 'switch-tab', tab: normalized });
    }
  }

  function initMcpApp(): Promise<void> {
    if (mode !== 'mcp') return Promise.resolve();
    if (mcpConnectPromise) return mcpConnectPromise;

    mcpApp = new App(
      { name: 'Evolve Studio', version: '1.0.0' },
      {},
      { autoResize: true },
    );

    const handleHostContext = (ctx: {
      theme?: string;
      locale?: string;
      styles?: { variables?: Record<string, string | undefined> };
    } | null | undefined) => {
      if (!ctx) return;
      if (ctx.theme === 'light' || ctx.theme === 'dark') {
        applyTheme(ctx.theme);
      }
      if (ctx.locale && typeof ctx.locale === 'string') {
        currentLocale = ctx.locale;
        (window as unknown as { orca: { locale: string } }).orca.locale = ctx.locale;
      }
      if (ctx.styles?.variables) {
        try {
          applyHostStyleVariables(ctx.styles.variables);
        } catch {
          // ignore
        }
      }
    };

    mcpApp.ontoolinput = params => {
      const args = (params?.arguments ?? {}) as Record<string, unknown>;
      const link: ToolDeepLinkPayload = {
        tab: typeof args.tab === 'string' ? args.tab : undefined,
        workspace: typeof args.workspace === 'string' ? args.workspace : undefined,
        itemId: typeof args.id === 'string' ? args.id : undefined,
        sessionId: typeof args.sessionId === 'string' ? args.sessionId : undefined,
        sessionTier: typeof args.tier === 'string' ? args.tier : undefined,
      };
      if (link.tab || link.workspace || link.itemId || link.sessionId) {
        pendingDeepLink = link;
        dispatchDeepLink(link);
      }
    };

    mcpApp.ontoolresult = result => {
      const sc = result?.structuredContent as Record<string, unknown> | undefined;
      if (!sc || typeof sc !== 'object') return;
      const link: ToolDeepLinkPayload = {
        tab: typeof sc.tab === 'string' ? sc.tab : undefined,
        workspace: typeof sc.workspace === 'string' ? sc.workspace : undefined,
        itemId: typeof sc.itemId === 'string' ? sc.itemId : undefined,
        sessionId: typeof sc.sessionId === 'string' ? sc.sessionId : undefined,
        sessionTier: typeof sc.sessionTier === 'string' ? sc.sessionTier : undefined,
      };
      if (link.tab || link.workspace || link.itemId || link.sessionId) {
        pendingDeepLink = link;
        dispatchDeepLink(link);
      }
    };

    mcpApp.onhostcontextchanged = ctx => {
      handleHostContext(ctx as Parameters<typeof handleHostContext>[0]);
    };

    mcpConnectPromise = mcpApp.connect().then(() => {
      hostCapabilities = (mcpApp?.getHostCapabilities() ?? {}) as Record<string, unknown>;
      handleHostContext(mcpApp?.getHostContext() as Parameters<typeof handleHostContext>[0]);
    }).catch(err => {
      mcpConnectPromise = null;
      throw err;
    });

    return mcpConnectPromise;
  }

  function ensureHttpSse() {
    if (mode !== 'http' || !httpToken || sse || typeof EventSource === 'undefined') return;
    sse = new EventSource(`${httpApiBase}/events?token=${encodeURIComponent(httpToken)}`);
    sse.addEventListener('mutation', evt => {
      try {
        emit('panel.event', { event: 'mutation', data: JSON.parse((evt as MessageEvent).data) });
      } catch {
        emit('panel.event', { event: 'mutation', data: {} });
      }
    });
    sse.addEventListener('agent', evt => {
      try {
        emit('panel.event', { event: 'agent', data: JSON.parse((evt as MessageEvent).data) });
      } catch {
        emit('panel.event', { event: 'agent', data: (evt as MessageEvent).data });
      }
    });
    sse.addEventListener('task', evt => {
      try {
        emit('panel.event', { event: 'task', data: JSON.parse((evt as MessageEvent).data) });
      } catch {
        // ignore
      }
    });
  }

  async function dispatchApi(req: ProxyRequestPayload, timeoutMs = 35_000): Promise<ProxyResponsePayload> {
    if (mode === 'http') {
      ensureHttpSse();
      const q = { ...(req.query ?? {}) };
      if (activeWorkspace && q.workspace === undefined) q.workspace = activeWorkspace;
      const url = `${req.path}${buildQueryString(q)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method: req.method,
          headers: {
            'X-Evolve-Token': httpToken!,
            ...(req.body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(req.method === 'POST' ? { body: JSON.stringify(req.body ?? {}) } : {}),
          signal: controller.signal,
        });
        const text = await res.text();
        let data: unknown = undefined;
        try {
          data = text ? JSON.parse(text) : undefined;
        } catch {
          data = text;
        }
        return { status: res.status, data };
      } finally {
        clearTimeout(timer);
      }
    }

    await initMcpApp();
    if (!mcpApp) throw new Error('MCP App client unavailable');
    const raw = await mcpApp.callServerTool({
      name: 'evolve_app_http_proxy',
      arguments: {
        method: req.method,
        path: req.path,
        ...(req.query ? { query: req.query } : {}),
        ...(req.body ? { body: req.body } : {}),
        ...(activeWorkspace ? { workspace: activeWorkspace } : {}),
      },
    });
    const parsed = extractMcpJson(raw) as ProxyResponsePayload | undefined;
    if (parsed && typeof parsed === 'object' && typeof parsed.status === 'number') {
      return parsed;
    }
    return { status: 200, data: parsed };
  }

  async function unwrapApi<T = unknown>(req: ProxyRequestPayload, timeoutMs = 35_000): Promise<T> {
    const res = await dispatchApi(req, timeoutMs);
    if (res.status >= 400) {
      const msg = res.data && typeof res.data === 'object' && 'error' in (res.data as Record<string, unknown>)
        ? String((res.data as { error: unknown }).error)
        : `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return res.data as T;
  }

  function startMcpTaskPoller(actionName: string) {
    if (mode !== 'mcp' || taskPollTimer) return;
    taskPollTimer = setInterval(() => {
      void unwrapApi<{ tasks?: Array<{ status?: string }> }>({ method: 'GET', path: '/api/v1/studio/tasks' })
        .then(snap => {
          emit('panel.event', { event: 'task', data: snap });
          const stillRunning = Array.isArray(snap?.tasks) && snap.tasks.some(t => t.status === 'running');
          if (!stillRunning && taskPollTimer) {
            clearInterval(taskPollTimer);
            taskPollTimer = null;
            emit('panel.event', { event: 'mutation', data: { action: actionName } });
          }
        })
        .catch(() => {
          if (taskPollTimer) {
            clearInterval(taskPollTimer);
            taskPollTimer = null;
          }
        });
    }, 1200);
  }

  async function loadPrefs(): Promise<Record<string, unknown>> {
    if (prefsCache) return prefsCache;
    if (!prefsLoadPromise) {
      prefsLoadPromise = unwrapApi<Record<string, unknown>>({ method: 'GET', path: '/api/v1/studio/prefs' })
        .then(data => {
          prefsCache = data && typeof data === 'object' ? data : {};
          return prefsCache;
        })
        .catch(() => {
          prefsCache = {};
          return prefsCache;
        })
        .finally(() => {
          prefsLoadPromise = null;
        });
    }
    return prefsLoadPromise;
  }

  async function savePref(key: string, value: unknown): Promise<void> {
    const cur = await loadPrefs();
    cur[key] = value;
    try {
      await unwrapApi({ method: 'POST', path: '/api/v1/studio/prefs', body: { key, value } });
    } catch {
      // keep in-memory cache even if server write fails
    }
  }

  async function handlePluginRequest(method: string, input?: unknown, opts?: RequestOptions): Promise<unknown> {
    const timeoutMs = opts?.timeoutMs ?? 35_000;
    const payload = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

    switch (method) {
      case 'panel.status': {
        const status = await unwrapApi<{ workspace?: { path?: string } }>({ method: 'GET', path: '/api/v1/studio/status' }, timeoutMs);
        if (status?.workspace?.path) activeWorkspace = status.workspace.path;
        return status;
      }
      case 'panel.bootstrap': {
        const status = await unwrapApi<{ workspace?: { path?: string } }>({ method: 'GET', path: '/api/v1/studio/status' }, timeoutMs);
        if (status?.workspace?.path) activeWorkspace = status.workspace.path;
        const [overviewRes, triageRes, changesRes] = await Promise.allSettled([
          unwrapApi({ method: 'GET', path: '/api/v1/overview', query: { scope: 'local' } }, timeoutMs),
          unwrapApi({ method: 'GET', path: '/api/v1/triage' }, timeoutMs),
          unwrapApi({ method: 'GET', path: '/api/v1/wiki/changes', query: { scope: 'project' } }, timeoutMs),
        ]);
        const result = {
          status,
          snapshot: {
            ...(overviewRes.status === 'fulfilled' ? { overview: overviewRes.value } : {}),
            ...(triageRes.status === 'fulfilled' ? { triage: triageRes.value } : {}),
            ...(changesRes.status === 'fulfilled' ? { wikiChanges: changesRes.value } : {}),
          },
          fresh: {
            overview: overviewRes.status === 'fulfilled',
            triage: triageRes.status === 'fulfilled',
          },
        };
        if (pendingDeepLink) {
          const link = pendingDeepLink;
          pendingDeepLink = null;
          setTimeout(() => dispatchDeepLink(link), 0);
        }
        return result;
      }
      case 'panel.request': {
        return dispatchApi(payload as unknown as ProxyRequestPayload, timeoutMs);
      }
      case 'panel.runAction': {
        return unwrapApi({ method: 'POST', path: '/api/v1/studio/action', body: payload }, Math.max(timeoutMs, 115_000));
      }
      case 'panel.startAction': {
        const res = await unwrapApi<{ taskId: string; started: boolean }>({ method: 'POST', path: '/api/v1/studio/action/start', body: payload }, timeoutMs);
        const actionName = typeof payload.action === 'string' ? payload.action : 'action';
        if (mode === 'mcp') {
          startMcpTaskPoller(actionName);
        }
        return res;
      }
      case 'panel.tasks': {
        return unwrapApi({ method: 'GET', path: '/api/v1/studio/tasks' }, timeoutMs);
      }
      case 'panel.cancelTask': {
        return unwrapApi({ method: 'POST', path: '/api/v1/studio/tasks/cancel', body: payload }, timeoutMs);
      }
      case 'panel.clearTasks': {
        return unwrapApi({ method: 'POST', path: '/api/v1/studio/tasks/clear', body: {} }, timeoutMs);
      }
      case 'panel.reconnect': {
        if (typeof payload.root === 'string' && payload.root.trim()) {
          const selected = await unwrapApi<{ current: string }>({
            method: 'POST',
            path: '/api/v1/workspaces/select',
            body: { root: payload.root.trim() },
          }, timeoutMs);
          activeWorkspace = selected.current;
        }
        const status = await unwrapApi<{ workspace?: unknown }>({ method: 'GET', path: '/api/v1/studio/status' }, timeoutMs);
        if (status?.workspace) {
          emit('workspace.switched', status.workspace);
        }
        emit('backend.status', status);
        return status;
      }
      case 'panel.openFile': {
        const resolved = await unwrapApi<{ ok: boolean; resolvedPath?: string; fileUri?: string; reason?: string }>({
          method: 'POST',
          path: '/api/v1/studio/resolve-file',
          body: {
            path: typeof payload.path === 'string' ? payload.path : '',
            ...(typeof payload.basePath === 'string' ? { basePath: payload.basePath } : {}),
          },
        }, timeoutMs);
        if (!resolved.ok || !resolved.fileUri) {
          return { opened: false, reason: resolved.reason || 'File not found' };
        }
        if (mode === 'mcp' && mcpApp) {
          try {
            const openRes = await mcpApp.request(
              {
                method: 'com.google.antigravity/toggle-aux-pane',
                params: { tabType: 'fileView', uri: resolved.fileUri },
              },
              z.object({ isError: z.boolean().optional() }).passthrough(),
            );
            if (!openRes?.isError) {
              return { opened: true };
            }
          } catch {
            // Host does not support toggle-aux-pane (e.g. global view or non-Antigravity host)
          }
        }
        try {
          if (resolved.resolvedPath && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(resolved.resolvedPath);
          }
        } catch {
          // ignore clipboard denial in sandbox
        }
        return {
          opened: false,
          reason: mode === 'mcp'
            ? '当前视图不支持直开文件标签，已复制完整路径'
            : '浏览器模式不支持直开编辑器标签，已复制完整路径',
        };
      }
      case 'panel.openMarkdownPreview': {
        return { opened: false, fallback: true, reason: 'inline_modal' };
      }
      case 'panel.previewHeartbeat':
      case 'panel.cleanupPreview':
      case 'panel.focusKb': {
        return { ok: true };
      }
      case 'panel.getWorkflowExecutionProgress': {
        return unwrapApi({ method: 'POST', path: '/api/v1/studio/workflow-progress', body: payload }, timeoutMs);
      }
      case 'panel.readRunFile': {
        return unwrapApi({ method: 'POST', path: '/api/v1/studio/run-file', body: payload }, timeoutMs);
      }
      case 'panel.translateText': {
        return unwrapApi({ method: 'POST', path: '/api/v1/studio/translate', body: payload }, Math.max(timeoutMs, 115_000));
      }
      case 'panel.getAgentLaunchPref': {
        const prefs = await loadPrefs();
        return prefs.agentLaunchPref ?? null;
      }
      case 'panel.saveAgentLaunchPref': {
        await savePref('agentLaunchPref', payload);
        return { saved: true, pref: payload };
      }
      case 'panel.listOrcaAgents': {
        const agents: Array<{ id: string; name: string; default: boolean }> = [];
        if (mode === 'mcp') {
          await initMcpApp();
          if (hostCapabilities.message) {
            agents.push({ id: 'antigravity-chat', name: 'Antigravity · 当前对话', default: true });
            agents.push({ id: 'antigravity-new', name: 'Antigravity · 后台新会话', default: false });
          }
          if (hostCapabilities.updateModelContext) {
            agents.push({ id: 'antigravity-context', name: 'Antigravity · 附加至下条消息上下文', default: agents.length === 0 });
          }
        }
        try {
          const managed = await unwrapApi<{ providers?: Array<{ id: string; label?: string; available?: boolean }> }>({
            method: 'GET',
            path: '/api/v1/sessions/managed',
          }, timeoutMs);
          for (const provider of managed?.providers ?? []) {
            if (provider.available === false) continue;
            agents.push({
              id: `managed:${provider.id}`,
              name: `${provider.label || provider.id} (Managed CLI)`,
              default: agents.length === 0,
            });
          }
        } catch {
          // ignore managed provider probe errors
        }
        return {
          available: agents.length > 0,
          agents,
          ...(agents.length === 0 ? { reason: '未检测到可用对话宿主或本机 CLI Agent（Claude / Codex / Agy）' } : {}),
        };
      }
      case 'panel.listOrcaAgentModels': {
        const agent = typeof payload.agent === 'string' ? payload.agent : '';
        return { available: true, agent, models: [] };
      }
      case 'panel.launchOrcaAgent': {
        const agent = typeof payload.agent === 'string' ? payload.agent : '';
        const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
        if (!prompt) return { launched: false, agent, error: 'Prompt is empty' };
        if (agent === 'antigravity-chat' && mcpApp) {
          await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text: prompt }] });
          return { launched: true, agent, surface: 'chat', detail: '已发送至当前 Antigravity 对话' };
        }
        if (agent === 'antigravity-new' && mcpApp) {
          const res = await mcpApp.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: prompt }],
            _meta: { 'com.google.antigravity/message': { target: 'new' } },
          } as Parameters<App['sendMessage']>[0]);
          const convId = (res as { _meta?: Record<string, { conversationId?: string }> } | undefined)
            ?._meta?.['com.google.antigravity/message']?.conversationId;
          return {
            launched: true,
            agent,
            surface: 'background',
            ...(convId ? { sessionId: convId } : {}),
            detail: '已新建 Antigravity 后台会话执行',
          };
        }
        if (agent === 'antigravity-context' && mcpApp) {
          await mcpApp.updateModelContext({ content: [{ type: 'text', text: prompt }] });
          return { launched: true, agent, surface: 'context', detail: '已附加至下条用户消息上下文胶囊' };
        }
        if (agent.startsWith('managed:')) {
          const provider = agent.slice('managed:'.length);
          const created = await unwrapApi<{ id: string }>({
            method: 'POST',
            path: '/api/v1/sessions/managed',
            body: {
              provider,
              mode: 'write',
              ...(typeof payload.model === 'string' && payload.model ? { model: payload.model } : {}),
            },
          }, timeoutMs);
          void unwrapApi({
            method: 'POST',
            path: '/api/v1/sessions/managed/turn',
            body: { sessionId: created.id, prompt },
          }, 120_000).catch(() => undefined);
          return {
            launched: true,
            agent,
            surface: 'managed',
            sessionId: created.id,
            detail: '已启动受管后台代理（可在「会话 → 后台代理」追踪日志）',
          };
        }
        return { launched: false, agent, error: `Unsupported agent target: ${agent}` };
      }
      case 'panel.listWorkspaceTerminals': {
        return { available: false, terminals: [], reason: 'not_supported' };
      }
      case 'panel.focusTerminal': {
        return { focused: false, terminalHandle: String(payload.terminalHandle || ''), error: 'Not supported in this host' };
      }
      default:
        throw new Error(`Unsupported studio bridge method: ${method}`);
    }
  }

  const hostShim = {
    locale: currentLocale,
    plugin: {
      request: handlePluginRequest,
      on(event: string, handler: EventHandler) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(handler);
        return () => listeners.get(event)?.delete(handler);
      },
    },
    on(_event: string, _handler: EventHandler) {
      return () => undefined;
    },
    storage: {
      async get(key: string) {
        const prefs = await loadPrefs();
        return prefs[key] ?? null;
      },
      async set(key: string, value: unknown) {
        await savePref(key, value);
      },
    },
    settings: {
      async get(key: string) {
        if (key === 'readerMode') return 'modal';
        if (key === 'autoFollowWorkspace') return false;
        const prefs = await loadPrefs();
        return prefs[`setting:${key}`] ?? null;
      },
      async set(key: string, value: unknown) {
        await savePref(`setting:${key}`, value);
        for (const fn of settingsListeners) {
          try {
            fn({ key, newValue: value });
          } catch {
            // ignore
          }
        }
      },
      onDidChange(handler: (change: { key: string; newValue: unknown }) => void) {
        settingsListeners.add(handler);
        return () => settingsListeners.delete(handler);
      },
    },
    shell: {
      async openExternal(url: string) {
        if (!/^https?:\/\//i.test(url)) return;
        if (mode === 'mcp' && mcpApp && hostCapabilities.openLinks) {
          await mcpApp.openLink({ url });
          return;
        }
        window.open(url, '_blank', 'noopener,noreferrer');
      },
    },
  };

  const studioHostApi = {
    mode,
    getTheme: () => currentTheme,
    setTheme: (next: 'light' | 'dark') => {
      applyTheme(next);
      void savePref('uiTheme', next);
    },
    toggleTheme: () => {
      const next = currentTheme === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      void savePref('uiTheme', next);
      return next;
    },
    hasHostMessaging: () => mode === 'mcp' && Boolean(hostCapabilities.message || hostCapabilities.updateModelContext),
    sendChatContext: async (text: string) => {
      if (mode !== 'mcp' || !mcpApp) return false;
      if (hostCapabilities.updateModelContext) {
        await mcpApp.updateModelContext({ content: [{ type: 'text', text }] });
        return true;
      }
      if (hostCapabilities.message) {
        await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
        return true;
      }
      return false;
    },
    selectWorkspace: async (root: string) => handlePluginRequest('panel.reconnect', { root }),
    onThemeChange: (handler: (theme: 'light' | 'dark') => void) => {
      return hostShim.plugin.on('host.theme', payload => {
        const t = (payload as { theme?: 'light' | 'dark' })?.theme;
        if (t === 'light' || t === 'dark') handler(t);
      });
    },
  };

  // Restore saved theme override in HTTP mode
  if (mode === 'http') {
    void loadPrefs().then(prefs => {
      if (prefs.uiTheme === 'light' || prefs.uiTheme === 'dark') {
        applyTheme(prefs.uiTheme);
      }
    });
  } else {
    void initMcpApp().catch(() => undefined);
  }

  (window as unknown as Record<string, unknown>).orca = hostShim;
  (window as unknown as Record<string, unknown>).evolveStudioHost = studioHostApi;
}

createUniversalHostRuntime();
