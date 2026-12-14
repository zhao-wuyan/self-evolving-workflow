async function openFileInOrca(filePath, extra) {
  if (!filePath) return;
  try {
    const payload = { path: filePath };
    if (extra && typeof extra.basePath === 'string') payload.basePath = extra.basePath;
    const res = await window.orca.plugin.request('panel.openFile', payload);
    if (!res || !res.opened) {
      state.notice = {
        tone: 'ok',
        title: (res && res.reason) || tr('当前客户端不支持直接打开编辑器', 'This client cannot open editor tabs directly'),
        detail: filePath,
      };
      renderBody();
    }
  } catch (err) {
    state.notice = {
      tone: 'err',
      title: tr('无法打开文件', 'Failed to open file'),
      detail: `${filePath} — ${err instanceof Error ? err.message : String(err)}`,
    };
    renderBody();
  }
}

function stripUndefinedDeep(value) {
  if (Array.isArray(value)) return value.map(stripUndefinedDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = stripUndefinedDeep(v);
    }
    return out;
  }
  return value;
}

const DEFAULT_API_TIMEOUT_MS = 35_000;
const LONG_API_TIMEOUT_MS = 115_000;
const LONG_API_PATHS = new Set([
  '/api/v1/sessions/host/harvest',
  '/api/v1/sessions/host/sync',
  '/api/v1/sessions/managed/turn',
  '/api/v1/code/rebuild',
]);

async function api(method, path, options = {}) {
  const payload = { method, path };
  if (options.query && typeof options.query === 'object') {
    const cleanQuery = {};
    for (const [k, v] of Object.entries(options.query)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v) && v.length === 0) continue;
      cleanQuery[k] = v;
    }
    if (Object.keys(cleanQuery).length > 0) payload.query = cleanQuery;
  }
  if (options.body && typeof options.body === 'object') {
    payload.body = stripUndefinedDeep(options.body);
  }
  if (options.bypassCache === true) {
    payload.bypassCache = true;
  }
  const effectiveTimeoutMs = typeof options.timeoutMs === 'number'
    ? options.timeoutMs
    : (LONG_API_PATHS.has(path) ? LONG_API_TIMEOUT_MS : DEFAULT_API_TIMEOUT_MS);
  const res = await window.orca.plugin.request('panel.request', payload, { timeoutMs: effectiveTimeoutMs });
  if (res.status >= 400) {
    const msg = res.data && typeof res.data === 'object' && 'error' in res.data
      ? res.data.error
      : `HTTP ${res.status}`;
    throw new Error(String(msg));
  }
  if (method === 'POST') {
    state.lastLocalMutationAt = Date.now();
  }
  return res.data;
}

function renderInlineDiff(beforeStr, afterStr) {
  const a = beforeStr ? String(beforeStr).replace(/\r\n/g, '\n').split('\n') : [];
  const b = afterStr ? String(afterStr).replace(/\r\n/g, '\n').split('\n') : [];
  const MAX_LINES = 160;
  const out = [];
  if (a.length === 0) {
    for (const line of b.slice(0, MAX_LINES)) out.push({ kind: 'add', text: line });
    if (b.length > MAX_LINES) out.push({ kind: 'ctx', text: tr(`… 已省略后续 ${b.length - MAX_LINES} 行`, `… ${b.length - MAX_LINES} more lines omitted`) });
  } else if (b.length === 0) {
    for (const line of a.slice(0, MAX_LINES)) out.push({ kind: 'del', text: line });
    if (a.length > MAX_LINES) out.push({ kind: 'ctx', text: tr(`… 已省略后续 ${a.length - MAX_LINES} 行`, `… ${a.length - MAX_LINES} more lines omitted`) });
  } else {
    const aSlice = a.slice(0, MAX_LINES);
    const bSlice = b.slice(0, MAX_LINES);
    const n = aSlice.length;
    const m = bSlice.length;
    if (n * m <= 25600) {
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          dp[i][j] = aSlice[i] === bSlice[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (aSlice[i] === bSlice[j]) {
          out.push({ kind: 'ctx', text: aSlice[i] });
          i += 1;
          j += 1;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          out.push({ kind: 'del', text: aSlice[i] });
          i += 1;
        } else {
          out.push({ kind: 'add', text: bSlice[j] });
          j += 1;
        }
      }
      while (i < n) { out.push({ kind: 'del', text: aSlice[i] }); i += 1; }
      while (j < m) { out.push({ kind: 'add', text: bSlice[j] }); j += 1; }
    } else {
      for (const line of aSlice) out.push({ kind: 'del', text: line });
      for (const line of bSlice) out.push({ kind: 'add', text: line });
    }
    if (a.length > MAX_LINES || b.length > MAX_LINES) {
      out.push({ kind: 'ctx', text: tr('… Diff 过长已截断展示', '… Diff truncated') });
    }
  }
  if (out.length === 0) {
    return `<div class="diff-box"><div class="diff-line diff-ctx">${tr('（无文本差异）', '(No textual diff)')}</div></div>`;
  }
  return `<div class="diff-box">${out.map((row) => {
    const cls = row.kind === 'add' ? 'diff-add' : row.kind === 'del' ? 'diff-del' : 'diff-ctx';
    const prefix = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';
    return `<div class="diff-line ${cls}">${prefix} ${escapeHtml(row.text)}</div>`;
  }).join('')}</div>`;
}

function isInteractiveFormActive() {
  const ae = document.activeElement;
  if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return true;
  const t = state.triageOpen;
  if (t && (t.publishKey || t.routeKey || t.conflictId)) return true;
  if (state.kbFormMode || state.kbStagedChange) return true;
  if (state.modelFormOpen) return true;
  if (state.kbDetail && (state.kbDetail.editing || state.kbDetail.confirmDelete)) return true;
  if (state.kbTopicDropdownOpen) return true;
  if (state.cmdBar && state.cmdBar.open) return true;
  if (state.agentLaunch && state.agentLaunch.open) return true;
  if (state.conflictView && (state.conflictView.confirmBatchKey || state.conflictView.batchBusy)) return true;
  return false;
}

function shortHash(sha) {
  return sha ? String(sha).slice(0, 12) : 'new';
}

async function runCliJsonAction(payload, timeoutMs = 115000) {
  const res = await window.orca.plugin.request('panel.runAction', payload, { timeoutMs });
  let parsed = null;
  if (res && res.stdout) {
    const trimmed = String(res.stdout).trim();
    const jsonStart = trimmed.indexOf('{');
    const arrStart = trimmed.indexOf('[');
    const startIdx = (jsonStart !== -1 && (arrStart === -1 || jsonStart < arrStart)) ? jsonStart : arrStart;
    if (startIdx !== -1) {
      try {
        parsed = JSON.parse(trimmed.slice(startIdx));
      } catch {
        parsed = null;
      }
    }
  }
  if (!res || !res.ok) {
    const errMsg = (parsed && parsed.error) || (res && (res.stderr || res.stdout)) || tr(`退出码 ${res ? res.exitCode : 'unknown'}`, `Exit code ${res ? res.exitCode : 'unknown'}`);
    throw new Error(String(errMsg).slice(0, 600));
  }
  return { raw: res, data: parsed };
}

function markAllTabsDirty() {
  state.tabDirty = { triage: true, kb: true, telemetry: true, sessions: true, codegraph: true, doctor: true };
}

function markDirtyForMutation(data) {
  const path = data && typeof data === 'object' && typeof data.path === 'string' ? data.path : '';
  const action = data && typeof data === 'object' && typeof data.action === 'string' ? data.action : '';
  if (path.startsWith('/api/v1/reminders/') || path.startsWith('/api/v1/hook-jobs/')) {
    state.tabDirty.triage = true;
    return;
  }
  if (path.startsWith('/api/v1/candidates/') || path.startsWith('/api/v1/wiki/') || path.startsWith('/api/v1/conflicts/')) {
    state.tabDirty.triage = true;
    state.tabDirty.kb = true;
    state.tabDirty.telemetry = true;
    return;
  }
  if (path.startsWith('/api/v1/kb/') || action === 'kb-consolidate') {
    state.tabDirty.kb = true;
    state.tabDirty.telemetry = true;
    state.tabDirty.triage = true;
    state.kbTopics = null;
    state.kbTopicsScope = '';
    return;
  }
  if (path.startsWith('/api/v1/sessions/')) {
    state.tabDirty.sessions = true;
    state.tabDirty.triage = true;
    return;
  }
  if (path.startsWith('/api/v1/code/')) {
    state.tabDirty.codegraph = true;
    return;
  }
  if (path.startsWith('/api/v1/hooks/') || action === 'kb-config') {
    state.tabDirty.doctor = true;
    return;
  }
  markAllTabsDirty();
}
