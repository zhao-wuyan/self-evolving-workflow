function tabBadge(id) {
  if (id === 'triage' && state.data && state.data.triage) {
    const d = state.data.triage;
    const changes = Array.isArray(d.pendingChanges) ? d.pendingChanges.length : 0;
    const conflicts = Array.isArray(d.conflicts) ? d.conflicts.length : (Array.isArray(d.openConflicts) ? d.openConflicts.length : 0);
    const reminders = Array.isArray(d.reminders) ? d.reminders.length : 0;
    const unharvested = Array.isArray(d.unharvested) ? d.unharvested.length : 0;
    const pendingCloseouts = (Array.isArray(d.closeoutJobs) ? d.closeoutJobs : []).filter((j) => !isJobDone(j)).length;
    const pendingHooks = (Array.isArray(d.hookJobs) ? d.hookJobs : []).filter((j) => !isJobDone(j)).length;
    const pendingCands = (Array.isArray(d.harvests) ? d.harvests : []).reduce(
      (acc, h) => acc + ((h && Array.isArray(h.candidates) ? h.candidates : []).filter(isHarvestCandidatePending).length),
      0,
    );
    return changes + conflicts + reminders + unharvested + pendingCloseouts + pendingHooks + pendingCands;
  }
  const c = state.overview && state.overview.counts;
  if (!c) return 0;
  if (id === 'triage') {
    return (Number(c.pendingChanges) || 0)
      + (Number(c.openConflicts) || 0)
      + (Number(c.openReminders) || 0)
      + (Number(c.pendingCloseouts) || 0)
      + (Number(c.unharvestedSessions) || 0);
  }
  if (id === 'kb') return (Number(c.constraints) || 0) + (Number(c.references) || 0) + (Number(c.episodic) || 0);
  if (id === 'telemetry') return (Number(c.lintP0) || 0) + (Number(c.lintP1) || 0) + (Number(c.lintP2) || 0);
  if (id === 'sessions') return (Number(c.workflowSessionsOpen) || 0) + (Number(c.managedAgentsActive) || 0) + (Number(c.hostSessions) || 0);
  if (id === 'codegraph') return 0;
  return 0;
}

function renderRefreshButton() {
  const btn = $('btn-refresh');
  if (!btn) return;
  if (state.refreshing) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.textContent = tr('刷新中…', 'Refreshing…');
    return;
  }
  btn.disabled = false;
  btn.removeAttribute('aria-busy');
  btn.textContent = state.refreshFeedback === 'ok'
    ? tr('已刷新', 'Refreshed')
    : tr('刷新', 'Refresh');
}

function extractWsPathBasename(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const normalized = rawPath.trim().replace(/[\\/]+$/, '');
  if (!normalized || /^[A-Za-z]:$/.test(normalized)) return '';
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return /^[A-Za-z]:$/.test(last) ? '' : last;
}

function formatTransportLabel(transport) {
  if (transport === 'ssh') return 'SSH';
  if (transport === 'lan-relay') return 'LAN';
  if (transport === 'terminal-relay') return 'Terminal';
  if (transport === 'wsl') return 'WSL';
  return '';
}

function formatWorkspaceHeaderMeta(st) {
  const ws = st && st.workspace;
  const project = ws && typeof ws.project === 'string' ? ws.project.trim() : '';
  const name = ws && typeof ws.name === 'string' ? ws.name.trim() : '';
  const branch = ws && typeof ws.branch === 'string' ? ws.branch.trim() : '';
  const path = ws && typeof ws.path === 'string' ? ws.path.trim() : '';
  const hostName = ws && typeof ws.hostName === 'string' ? ws.hostName.trim() : '';
  const hostKind = ws && typeof ws.hostKind === 'string' ? ws.hostKind : '';
  const isRemote = Boolean(hostKind && hostKind !== 'local') || Boolean(ws && ws.hostId && ws.hostId !== 'local');
  const transportLabel = formatTransportLabel(st && st.transport);
  const pathBase = extractWsPathBasename(path);

  let primary = 'Evolve Studio';
  if (project) {
    primary = project;
  } else if (name && (!branch || name !== branch)) {
    primary = name;
  } else if (pathBase && (!branch || pathBase !== branch)) {
    primary = pathBase;
  } else if (name) {
    primary = name;
  }

  const worktreeSub = name && name !== primary && name !== branch ? `/ ${name}` : '';
  const branchPill = branch && branch !== primary ? branch : '';
  const remotePill = isRemote
    ? [hostName || (ws && ws.hostId) || tr('远程', 'Remote'), transportLabel].filter(Boolean).join(' · ')
    : '';

  const tipLines = [];
  if (isRemote) {
    tipLines.push(`${tr('主机', 'Host')}: ${hostName || (ws && ws.hostId) || tr('远程', 'Remote')}${ws && ws.remoteEndpointHost ? ` (${ws.remoteEndpointHost})` : ''}`);
  }
  if (project) {
    tipLines.push(`${tr('项目', 'Project')}: ${project}`);
  }
  if (name && name !== project && name !== branch) {
    tipLines.push(`${tr('工作区', 'Workspace')}: ${name}`);
  } else if (!project && name) {
    tipLines.push(`${tr('工作区', 'Workspace')}: ${name}`);
  }
  if (branch) {
    tipLines.push(`${tr('分支', 'Branch')}: ${branch}`);
  }
  if (path) {
    tipLines.push(`${tr('路径', 'Path')}: ${path}`);
  }
  if (state.switchingWorkspace) {
    tipLines.push(tr('状态: 正在切换工作区…', 'Status: Switching workspace…'));
  } else if (st && st.state === 'connected') {
    const ver = st.version ? ` · Evolve ${st.version}` : '';
    const trTag = transportLabel ? ` · ${transportLabel}` : '';
    tipLines.push(tr(`状态: 已连接${ver}${trTag}`, `Status: Connected${ver}${trTag}`));
  } else if (st && st.state === 'error') {
    tipLines.push(tr('状态: 连接异常', 'Status: Connection error'));
  } else {
    tipLines.push(tr('状态: 未连接', 'Status: Disconnected'));
  }

  return {
    primary,
    worktreeSub,
    branchPill,
    remotePill,
    tooltip: tipLines.join('\n'),
  };
}

function renderHeader() {
  const st = state.status;
  const dot = $('status-dot');
  dot.className = 'dot ' + (
    state.switchingWorkspace
      ? 'switching'
      : st && st.state === 'connected'
        ? 'ok'
        : st && st.state === 'error'
          ? 'err'
          : ''
  );
  const wsProgress = $('ws-progress');
  if (wsProgress) {
    wsProgress.hidden = !state.switchingWorkspace;
  }
  const meta = formatWorkspaceHeaderMeta(st);
  $('ws-name').textContent = meta.primary;
  const sub = $('ws-worktree');
  if (sub) {
    if (meta.worktreeSub) {
      sub.textContent = meta.worktreeSub;
      sub.hidden = false;
    } else {
      sub.textContent = '';
      sub.hidden = true;
    }
  }
  const br = $('ws-branch');
  if (meta.branchPill) {
    br.textContent = meta.branchPill;
    br.hidden = false;
  } else {
    br.textContent = '';
    br.hidden = true;
  }
  const rem = $('ws-remote');
  if (rem) {
    if (meta.remotePill) {
      rem.textContent = meta.remotePill;
      rem.hidden = false;
    } else {
      rem.textContent = '';
      rem.hidden = true;
    }
  }
  const wsMetaEl = $('ws-meta');
  if (wsMetaEl) {
    if (meta.tooltip) {
      wsMetaEl.dataset.tip = meta.tooltip;
    } else {
      delete wsMetaEl.dataset.tip;
    }
    if (typeof activeTooltipTarget !== 'undefined' && activeTooltipTarget === wsMetaEl && tooltipEl && !tooltipEl.hidden) {
      tooltipEl.textContent = meta.tooltip;
    }
  }
  renderRefreshButton();
}

function renderTabs() {
  const nav = $('tabs');
  nav.innerHTML = TABS.map((t) => {
    const n = tabBadge(t.id);
    const label = state.lang === 'en' ? t.en : t.zh;
    return `<button type="button" class="tab ${state.tab === t.id ? 'active' : ''}" data-tab="${t.id}">
      <span>${label}</span>
      ${n > 0 ? `<span class="pill">${n}</span>` : ''}
    </button>`;
  }).join('');
  nav.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTab = btn.dataset.tab;
      state.tab = nextTab;
      state.kbTopicDropdownOpen = false;
      state.kbTopicFilter = '';
      renderTabs();
      if (!state.tabDirty[nextTab] && state.data[nextTab]) {
        renderBody();
        return;
      }
      void loadActiveTab({ force: Boolean(state.tabDirty[nextTab] && state.data[nextTab]) });
    });
  });
}

function renderDisconnected() {
  const st = state.status;
  const ws = st && st.workspace;
  const isRemote = Boolean(ws && ((ws.hostKind && ws.hostKind !== 'local') || (ws.hostId && ws.hostId !== 'local')));
  const hostLabel = (ws && (ws.hostName || ws.hostId)) || '';
  const hostSuffix = hostLabel ? ` (${hostLabel})` : '';
  const errCode = (st && st.errorCode) || '';
  const rawErr = (st && st.error) || '';
  const triedBin = (st && st.remoteBin) || 'evolve';
  const isEnvMissing = errCode === 'evolve_missing' || errCode === 'node_missing' || errCode === 'cli_outdated';
  const retryLabel = isEnvMissing ? tr('重新检测', 'Re-check') : tr('重新连接', 'Reconnect');
  const body = $('body');

  let title = '';
  let summary = '';
  let steps = [];
  let checkCmd = '';

  if (errCode === 'evolve_missing') {
    title = isRemote
      ? tr(`远端主机${hostSuffix}未检测到 evolve CLI`, `evolve CLI not found on remote host${hostSuffix}`)
      : tr('本机未检测到 evolve CLI', 'evolve CLI not found on this machine');
    summary = isRemote
      ? tr(
          `Evolve Studio 需要在目标主机运行 evolve 后端以读取知识库、会话与代码图谱（当前尝试的命令：${triedBin}）。`,
          `Evolve Studio runs the evolve backend on the target host to read KB, sessions, and CodeGraph (tried command: ${triedBin}).`,
        )
      : tr(
          `未能启动本机 evolve CLI（当前尝试的命令：${triedBin}）。`,
          `Could not launch local evolve CLI (tried command: ${triedBin}).`,
        );
    steps = isRemote
      ? [
          tr('在远端主机安装 <code>self-evolving-workflow</code>，并确保 <code>evolve</code> 位于默认 <code>PATH</code> 中。', 'Install <code>self-evolving-workflow</code> on the remote host and ensure <code>evolve</code> is on <code>PATH</code>.'),
          tr('若已安装但不在默认 <code>PATH</code>，可在 Orca <code>Settings → Plugins → Evolve Studio</code> 中填写 <code>remoteEvolveBin</code> 绝对路径。', 'If already installed outside default <code>PATH</code>, set <code>remoteEvolveBin</code> to its full path in <code>Settings → Plugins → Evolve Studio</code>.'),
        ]
      : [
          tr('在本机安装 <code>self-evolving-workflow</code>，并确保 <code>evolve</code> 位于 <code>PATH</code> 中。', 'Install <code>self-evolving-workflow</code> locally and ensure <code>evolve</code> is on <code>PATH</code>.'),
          tr('若使用自定义路径，可在插件设置 <code>evolveBin</code> 中填写完整启动命令。', 'If installed at a custom location, configure <code>evolveBin</code> in plugin settings.'),
        ];
    checkCmd = 'which evolve && evolve --version';
  } else if (errCode === 'node_missing') {
    title = isRemote
      ? tr(`远端主机${hostSuffix}未检测到 Node.js`, `Node.js not found on remote host${hostSuffix}`)
      : tr('本机未检测到 Node.js', 'Node.js not found');
    summary = tr(
      '远程桥接与 evolve CLI 依赖远端主机上的 Node.js 运行时，当前未能从远端终端启动 node。',
      'The remote bridge and evolve CLI require Node.js on the remote host, but `node` could not be started.',
    );
    steps = [
      tr('在远端主机安装 Node.js（建议 >= 20），并确保交互式 Shell 的 <code>PATH</code> 可直接执行 <code>node</code>。', 'Install Node.js (>= 20 recommended) on the remote host and ensure <code>node</code> is available in shell <code>PATH</code>.'),
      tr('安装并确认 <code>evolve</code> CLI 可用后，点击下方「重新检测」。', 'Once both <code>node</code> and <code>evolve</code> are ready, click Re-check below.'),
    ];
    checkCmd = 'which node && node -v';
  } else if (errCode === 'cli_outdated') {
    title = isRemote
      ? tr(`远端主机${hostSuffix} Evolve CLI 版本过旧`, `Outdated Evolve CLI on remote host${hostSuffix}`)
      : tr('本机 Evolve CLI 版本过旧', 'Outdated local Evolve CLI');
    summary = tr(
      '当前目标主机上的 evolve CLI 不支持面板后端协议（evolve kb ui / EVOLVE_PANEL_TOKEN）。',
      'The installed evolve CLI does not support the panel backend protocol (evolve kb ui / EVOLVE_PANEL_TOKEN).',
    );
    steps = [
      tr('请将目标主机上的 <code>self-evolving-workflow</code> 升级到最新版本。', 'Upgrade <code>self-evolving-workflow</code> on the target host to the latest version.'),
      tr('升级完成后点击下方「重新检测」。', 'Click Re-check below once upgraded.'),
    ];
    checkCmd = 'evolve --version';
  } else if (errCode === 'ssh_failed') {
    title = tr(`无法通过 SSH 连接远程主机${hostSuffix}`, `SSH connection failed${hostSuffix}`);
    summary = tr(
      '未能使用免密 SSH 连接目标主机。',
      'Could not establish a non-interactive SSH connection to the remote host.',
    );
    steps = [
      tr('在 <code>Settings → Plugins → Evolve Studio</code> 的 <code>remoteSshTargets</code> 或本机 <code>~/.ssh/config</code> 中配置免密 SSH 目标。', 'Configure passwordless SSH in plugin setting <code>remoteSshTargets</code> or <code>~/.ssh/config</code>.'),
      tr('若是 Orca Paired Server，也可将 <code>remoteTransport</code> 设为 <code>auto</code> 或 <code>terminal</code> 走零 SSH 桥接。', 'For Orca Paired Servers, you can also set <code>remoteTransport</code> to <code>auto</code> or <code>terminal</code> for zero-SSH bridging.'),
    ];
  } else if (st && st.state === 'error') {
    title = isRemote
      ? tr(`无法连接远程 Evolve 服务${hostSuffix}`, `Cannot connect to remote Evolve backend${hostSuffix}`)
      : tr('无法连接本机 Evolve 服务', 'Cannot connect to local Evolve backend');
    summary = isRemote
      ? tr('远程主机当前不可达或桥接启动超时。请确认远端服务器在线，以及已安装 Node.js 与 evolve CLI。', 'The remote host is unreachable or bridge startup timed out. Verify the remote server is online and has Node.js and evolve CLI installed.')
      : tr('启动本机 Evolve 后端失败，请检查 evolve CLI 配置或展开下方错误详情。', 'Failed to start local Evolve backend. Check your evolve CLI setup or inspect error details below.');
  } else {
    title = isRemote
      ? tr(`未连接到远程工作区${hostSuffix}`, `Remote workspace disconnected${hostSuffix}`)
      : tr('未连接到本地工作区', 'No local workspace connected');
    summary = isRemote
      ? tr('请确保远程主机在线并已安装 Node.js 与 evolve CLI；若需静默 SSH 隧道，可在插件设置中配置 remoteSshTargets 或 ~/.ssh/config。', 'Ensure the remote host is online with Node.js and evolve CLI installed. For silent SSH tunnels, configure remoteSshTargets or ~/.ssh/config.')
      : tr('请点击顶部「目录」选择本地项目工作区，并确保当前仓库已安装或初始化 self-evolving-workflow。', 'Click Workspace in the top bar to select a local project and ensure self-evolving-workflow is initialized.');
  }

  const cacheNote = st && st.errorCached
    ? `<div class="disconnect-cache-note">${escapeHtml(
        isEnvMissing
          ? tr(
              '已缓存此主机检测结果（重启后也保持），切换工作区不会重复探测。安装或修改设置后请点击「重新检测」。',
              'Cached for this host (persisted across restarts) to avoid repeated probing. Click Re-check after installing or updating settings.',
            )
          : tr(
              '已暂存此主机连接失败状态，切换工作区不会自动重连。确认恢复后请手动点击「重新连接」。',
              'Failure state is cached for this session so workspace switches will not re-probe automatically. Click Reconnect when ready.',
            ),
      )}</div>`
    : '';

  const stepsHtml = steps.length
    ? `<ol class="disconnect-steps">${steps.map((s) => `<li>${s}</li>`).join('')}</ol>`
    : '';

  const cmdHtml = checkCmd
    ? `<div class="disconnect-cmd-row">
        <code class="disconnect-cmd-code" data-tip="${escapeHtml(checkCmd)}">${escapeHtml(checkCmd)}</code>
        <button id="btn-copy-check-cmd" class="btn sm" type="button">${tr('复制排查命令', 'Copy check cmd')}</button>
      </div>`
    : '';

  const showRawInline = !steps.length && !isEnvMissing && errCode !== 'ssh_failed' && rawErr;
  const detailsHtml = rawErr && !showRawInline
    ? `<details class="disconnect-details">
        <summary>${tr('查看原始错误信息', 'Show raw error details')}</summary>
        <pre class="disconnect-details-pre">${escapeHtml(rawErr)}</pre>
      </details>`
    : '';

  body.innerHTML = `<div class="card">
    <div class="card-title">${escapeHtml(title)}</div>
    <div class="muted">${escapeHtml(showRawInline ? rawErr : summary)}</div>
    ${stepsHtml}
    ${cmdHtml}
    ${cacheNote}
    ${detailsHtml}
    <div style="display:flex;gap:6px;flex-wrap:wrap;">
      <button id="btn-retry" class="btn primary" type="button">${escapeHtml(retryLabel)}</button>
    </div>
  </div>`;
  $('btn-retry').addEventListener('click', () => void reconnect());
  const copyCmdBtn = $('btn-copy-check-cmd');
  if (copyCmdBtn && checkCmd) {
    copyCmdBtn.addEventListener('click', () => {
      void copyText(checkCmd).then((ok) => {
        if (!ok) return;
        copyCmdBtn.textContent = tr('已复制', 'Copied');
        setTimeout(() => {
          copyCmdBtn.textContent = tr('复制排查命令', 'Copy check cmd');
        }, 1200);
      });
    });
  }
}

const SNAPSHOT_STORAGE_KEY = 'panelSnapshotsV1';
const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEM_WORKSPACES = 4;
const MAX_STORED_WORKSPACES = 3;

const workspaceMemoryCache = new Map();
const workspaceIdToPath = new Map();
const workspaceMetaCache = new Map();
let persistedSnapshots = {};
let activeWsPath = '';
let activeWsId = '';
let tabLoadSeq = 0;
let refreshSeq = 0;
let prefetchGen = 0;
let prefetchTimer = null;
let sseMutationTimer = null;
let ssePendingFromWatcher = false;
let persistSnapshotTimer = null;
let refreshFeedbackTimer = null;
let wsSwitchFallbackTimer = null;

function getCurrentWsPath() {
  return (state.status && state.status.workspace && state.status.workspace.path) || activeWsPath || '';
}

function getCurrentWsId() {
  return (state.status && state.status.workspace && state.status.workspace.workspaceId) || activeWsId || '';
}

function normalizeWsPathForCompare(p) {
  if (typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (!trimmed) return '';
  const isWinStyle = /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\/.test(trimmed) || trimmed.includes('\\');
  let norm = trimmed.replace(/\\/g, '/');
  if (norm.length > 3 || (!isWinStyle && norm.length > 1)) {
    norm = norm.replace(/\/+$/, '');
  }
  return isWinStyle ? norm.toLowerCase() : norm;
}

function isSameWorkspaceRef(reqPath, reqId) {
  const curPath = getCurrentWsPath();
  const curId = getCurrentWsId();
  if (reqPath && curPath) return normalizeWsPathForCompare(curPath) === normalizeWsPathForCompare(reqPath);
  if (reqId && curId) return curId === reqId;
  if (!reqPath && !reqId) return true;
  return normalizeWsPathForCompare(curPath) === normalizeWsPathForCompare(reqPath) && curId === reqId;
}

function saveWorkspaceToMemory(wsPath, wsId) {
  if (!wsPath) return;
  const effectiveId = wsId || (state.status && state.status.workspace && state.status.workspace.workspaceId) || '';
  if (effectiveId) workspaceIdToPath.set(effectiveId, wsPath);
  const hasAnyData = Boolean(
    state.overview
    || state.codeOverview
    || (state.wfDetail && state.wfDetail.data)
    || (state.data && Object.keys(state.data).some((k) => Boolean(state.data[k]))),
  );
  if (!hasAnyData) return;
  if (workspaceMemoryCache.has(wsPath)) workspaceMemoryCache.delete(wsPath);
  workspaceMemoryCache.set(wsPath, {
    workspaceId: effectiveId,
    overview: state.overview,
    data: { ...state.data },
    wikiChanges: Array.isArray(state.wikiChanges) ? [...state.wikiChanges] : [],
    codeOverview: state.codeOverview,
    exportersLoaded: state.exportersLoaded,
    wfDetail: (state.wfDetail && !state.wfDetail.loading && state.wfDetail.data)
      ? { loading: false, error: null, id: state.wfDetail.id, data: state.wfDetail.data }
      : null,
    wfDetailCache: (state.wfDetailCache && typeof state.wfDetailCache === 'object') ? { ...state.wfDetailCache } : {},
    wfSelectedStepId: state.wfSelectedStepId || null,
    wfArtifactsExpanded: (state.wfArtifactsExpanded && typeof state.wfArtifactsExpanded === 'object') ? { ...state.wfArtifactsExpanded } : {},
    wfProgressExpanded: (state.wfProgressExpanded && typeof state.wfProgressExpanded === 'object') ? { ...state.wfProgressExpanded } : {},
    wfExecProgress: (state.wfExecProgress && state.wfExecProgress.data)
      ? {
          sessionId: state.wfExecProgress.sessionId,
          runId: state.wfExecProgress.runId,
          loading: false,
          error: null,
          data: state.wfExecProgress.data,
        }
      : null,
    managedDetailId: state.managedDetailId || null,
    hostDetail: (state.hostDetail && !state.hostDetail.loading && state.hostDetail.data)
      ? { ...state.hostDetail, loading: false }
      : null,
    kbDetail: (state.kbDetail && !state.kbDetail.loading && state.kbDetail.data)
      ? { ...state.kbDetail, loading: false }
      : null,
    savedAt: Date.now(),
  });
  while (workspaceMemoryCache.size > MAX_MEM_WORKSPACES) {
    const oldest = workspaceMemoryCache.keys().next().value;
    if (oldest !== undefined) workspaceMemoryCache.delete(oldest);
  }
}

function findSnapshotSource(wsPath, wsId) {
  let resolvedPath = wsPath || (wsId && workspaceIdToPath.get(wsId)) || '';
  if (resolvedPath) {
    const mem = workspaceMemoryCache.get(resolvedPath);
    if (mem) return { path: resolvedPath, src: mem };
    const stored = persistedSnapshots && persistedSnapshots[resolvedPath];
    if (stored) return { path: resolvedPath, src: stored };
  }
  if (wsId) {
    for (const [p, entry] of workspaceMemoryCache.entries()) {
      if (entry && entry.workspaceId === wsId) {
        workspaceIdToPath.set(wsId, p);
        return { path: p, src: entry };
      }
    }
    if (persistedSnapshots && typeof persistedSnapshots === 'object') {
      for (const [p, entry] of Object.entries(persistedSnapshots)) {
        if (entry && entry.workspaceId === wsId) {
          workspaceIdToPath.set(wsId, p);
          return { path: p, src: entry };
        }
      }
    }
  }
  return null;
}

function hydrateWorkspaceSnapshot(wsPath, wsId) {
  const found = findSnapshotSource(wsPath, wsId);
  const src = found && found.src;
  if (!src || typeof src !== 'object') return false;
  if (typeof src.savedAt === 'number' && Date.now() - src.savedAt > SNAPSHOT_TTL_MS) return false;
  if (found.path && !activeWsPath) activeWsPath = found.path;
  let restored = false;
  if (!state.overview && src.overview) {
    state.overview = src.overview;
    restored = true;
  }
  const srcData = src.data && typeof src.data === 'object' ? src.data : null;
  if (srcData) {
    for (const key of ['triage', 'kb', 'telemetry', 'exporters', 'sessions', 'codegraph', 'doctor']) {
      if (!state.data[key] && srcData[key]) {
        state.data[key] = srcData[key];
        restored = true;
      }
    }
  }
  if ((!state.wikiChanges || !state.wikiChanges.length) && Array.isArray(src.wikiChanges)) {
    state.wikiChanges = src.wikiChanges;
  }
  if (!state.codeOverview && src.codeOverview) {
    state.codeOverview = src.codeOverview;
    if (!state.data.codegraph) state.data.codegraph = [];
    restored = true;
  }
  if (src.exportersLoaded && Array.isArray(state.data.exporters)) {
    state.exportersLoaded = true;
  }
  if (!state.wfDetail && src.wfDetail && src.wfDetail.data) {
    state.wfDetail = { loading: false, error: null, id: src.wfDetail.id, data: src.wfDetail.data };
    restored = true;
  }
  if (src.wfDetailCache && typeof src.wfDetailCache === 'object') {
    state.wfDetailCache = { ...src.wfDetailCache };
  }
  if (!state.wfSelectedStepId && src.wfSelectedStepId) {
    state.wfSelectedStepId = src.wfSelectedStepId;
  }
  if (src.wfArtifactsExpanded && typeof src.wfArtifactsExpanded === 'object') {
    state.wfArtifactsExpanded = { ...src.wfArtifactsExpanded };
  }
  if (src.wfProgressExpanded && typeof src.wfProgressExpanded === 'object') {
    state.wfProgressExpanded = { ...src.wfProgressExpanded };
  }
  if (!state.wfExecProgress && src.wfExecProgress && src.wfExecProgress.data) {
    state.wfExecProgress = {
      sessionId: src.wfExecProgress.sessionId,
      runId: src.wfExecProgress.runId,
      loading: false,
      error: null,
      data: src.wfExecProgress.data,
    };
  }
  if (!state.managedDetailId && src.managedDetailId) {
    state.managedDetailId = src.managedDetailId;
  }
  if (!state.hostDetail && src.hostDetail && src.hostDetail.data) {
    state.hostDetail = { ...src.hostDetail, loading: false };
  }
  if (!state.kbDetail && src.kbDetail && src.kbDetail.data) {
    state.kbDetail = { ...src.kbDetail, loading: false };
  }
  return restored;
}

function buildPersistableSnapshot() {
  const data = {};
  if (state.data.triage) data.triage = state.data.triage;
  if (state.data.kb && !state.kbQuery && (state.kbPage || 1) === 1 && state.kbScope === 'local' && state.kbKind === 'all' && state.kbStatus === 'active' && state.kbTier === 'top' && !state.kbTopic && !state.kbWithinFuzzyId) {
    const rawResults = Array.isArray(state.data.kb.results) ? state.data.kb.results : [];
    data.kb = {
      ...state.data.kb,
      results: rawResults.slice(0, 20).map((it) => ({
        ...it,
        content: typeof it.content === 'string' ? it.content.slice(0, 240) : it.content,
        snippet: typeof it.snippet === 'string' ? it.snippet.slice(0, 200) : it.snippet,
      })),
    };
  }
  if (state.data.exporters) data.exporters = state.data.exporters;
  if (state.data.doctor) data.doctor = state.data.doctor;
  if (state.codeOverview) data.codegraph = [];
  const snap = {
    workspaceId: getCurrentWsId() || '',
    overview: state.overview || null,
    data,
    wikiChanges: Array.isArray(state.wikiChanges) ? state.wikiChanges.slice(0, 15).map((ch) => ({
      ...ch,
      before: typeof ch.before === 'string' ? ch.before.slice(0, 400) : ch.before,
      after: typeof ch.after === 'string' ? ch.after.slice(0, 400) : ch.after,
    })) : [],
    codeOverview: state.codeOverview || null,
    exportersLoaded: Boolean(state.exportersLoaded),
    savedAt: Date.now(),
  };
  try {
    if (JSON.stringify(snap).length > 48_000) {
      delete snap.data.kb;
      snap.wikiChanges = [];
      snap.codeOverview = null;
    }
    if (JSON.stringify(snap).length > 48_000) {
      delete snap.data.triage;
    }
  } catch {}
  return snap;
}

function applyBootstrapSnapshot(boot, force) {
  if (!boot || typeof boot !== 'object') return { overviewFresh: false, activeTabFresh: false };
  const snap = boot.snapshot && typeof boot.snapshot === 'object' ? boot.snapshot : {};
  const fresh = boot.fresh && typeof boot.fresh === 'object' ? boot.fresh : {};
  if (snap.overview) {
    state.overview = snap.overview;
  }
  if (snap.triage) {
    state.data.triage = snap.triage;
    if (!force && fresh.triage) state.tabDirty.triage = false;
  }
  if (Array.isArray(snap.wikiChanges)) {
    state.wikiChanges = snap.wikiChanges;
  }
  if (
    snap.kb
    && !state.kbQuery
    && (state.kbPage || 1) === 1
    && state.kbScope === 'local'
    && state.kbKind === 'all'
    && state.kbStatus === 'active'
    && (state.kbTier || 'top') === 'top'
    && !state.kbTopic
    && !state.kbWithinFuzzyId
  ) {
    state.data.kb = snap.kb;
    state.kbPagination = (snap.kb && snap.kb.pagination) || null;
    if (!force && fresh.kb) state.tabDirty.kb = false;
  }
  if (snap.sessions && !state.sessionAllProjects) {
    state.data.sessions = snap.sessions;
    if (!force && fresh.sessions) state.tabDirty.sessions = false;
  }
  if (snap.telemetry && state.telemetryScope === 'local' && !state.telemetrySince) {
    state.data.telemetry = snap.telemetry;
    if (!force && fresh.telemetry) state.tabDirty.telemetry = false;
  }
  if (snap.exporters) {
    state.data.exporters = Array.isArray(snap.exporters)
      ? snap.exporters
      : (Array.isArray(snap.exporters.exporters) ? snap.exporters.exporters : []);
    state.exportersLoaded = true;
  }
  if (snap.codeOverview) {
    state.codeOverview = snap.codeOverview;
    if (!state.data.codegraph) state.data.codegraph = [];
    if (!force && fresh.codegraph) state.tabDirty.codegraph = false;
  }
  if (snap.doctor) {
    state.data.doctor = snap.doctor;
    if (!force && fresh.doctor) state.tabDirty.doctor = false;
  }
  return {
    overviewFresh: Boolean(!force && fresh.overview && snap.overview),
    activeTabFresh: Boolean(!force && fresh[state.tab] && state.data[state.tab]),
  };
}

function schedulePersistSnapshot() {
  const wsPath = getCurrentWsPath();
  if (!wsPath) return;
  saveWorkspaceToMemory(wsPath, getCurrentWsId());
  if (persistSnapshotTimer) clearTimeout(persistSnapshotTimer);
  persistSnapshotTimer = setTimeout(() => {
    persistSnapshotTimer = null;
    try {
      if (!window.orca || !window.orca.storage || typeof window.orca.storage.set !== 'function') return;
      const curPath = getCurrentWsPath();
      if (!curPath) return;
      const next = { ...(persistedSnapshots || {}) };
      next[curPath] = buildPersistableSnapshot();
      const entries = Object.entries(next)
        .filter(([, v]) => v && typeof v.savedAt === 'number' && Date.now() - v.savedAt <= SNAPSHOT_TTL_MS)
        .sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0))
        .slice(0, MAX_STORED_WORKSPACES);
      persistedSnapshots = Object.fromEntries(entries);
      void window.orca.storage.set(SNAPSHOT_STORAGE_KEY, persistedSnapshots).catch(() => {});
    } catch {}
  }, 800);
}

function cancelIdlePrefetch() {
  prefetchGen += 1;
  if (prefetchTimer) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
}

function scheduleIdlePrefetch(wsPath) {
  if (!wsPath || !state.status || state.status.state !== 'connected') return;
  cancelIdlePrefetch();
  const gen = prefetchGen;
  prefetchTimer = setTimeout(() => {
    prefetchTimer = null;
    void runIdlePrefetch(wsPath, gen);
  }, 180);
}

async function prefetchOneTab(tabId, wsPath, gen) {
  if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
  if (!state.status || state.status.state !== 'connected') return;
  try {
    if (tabId === 'kb') {
      if (state.data.kb && !state.tabDirty.kb) return;
      if (state.kbQuery || (state.kbPage || 1) !== 1 || (state.kbTier || 'top') !== 'top' || state.kbTopic || state.kbWithinFuzzyId) return;
      const listed = await api('GET', '/api/v1/kb/list', {
        query: {
          scope: state.kbScope || 'local',
          limit: 40,
          page: 1,
          status: state.kbStatus || 'active',
          ...(state.kbKind && state.kbKind !== 'all' ? { kind: state.kbKind } : {}),
        },
      });
      if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
      state.data.kb = listed;
      state.kbPagination = (listed && listed.pagination) || null;
      state.tabDirty.kb = false;
    } else if (tabId === 'triage') {
      if (state.data.triage && !state.tabDirty.triage) return;
      const [triageRes, changesRes] = await Promise.allSettled([
        api('GET', '/api/v1/triage'),
        api('GET', '/api/v1/wiki/changes', { query: { scope: 'project' } }),
      ]);
      if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
      if (triageRes.status === 'fulfilled') {
        state.data.triage = triageRes.value;
        state.wikiChanges = changesRes.status === 'fulfilled' && Array.isArray(changesRes.value)
          ? changesRes.value
          : [];
        state.tabDirty.triage = false;
      }
    } else if (tabId === 'sessions') {
      if (state.data.sessions && !state.tabDirty.sessions) return;
      const sess = await api('GET', '/api/v1/sessions', {
        query: {
          ...(state.sessionAllProjects ? { allProjects: true } : {}),
          limit: 40,
        },
      });
      if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
      state.data.sessions = sess || {};
      state.tabDirty.sessions = false;
    } else if (tabId === 'doctor') {
      if (state.data.doctor && !state.tabDirty.doctor) return;
      const doc = await api('GET', '/api/v1/doctor');
      if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
      state.data.doctor = doc;
      state.tabDirty.doctor = false;
    } else if (tabId === 'codegraph') {
      if (!isFeatureSupported('codeOverview')) return;
      if (state.codeOverview && !state.tabDirty.codegraph) return;
      const ov = await api('GET', '/api/v1/code/overview');
      if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
      state.codeOverview = ov;
      if (!state.data.codegraph) state.data.codegraph = [];
      state.tabDirty.codegraph = false;
    } else if (tabId === 'telemetry') {
      if (state.data.telemetry && !state.tabDirty.telemetry) return;
      const tasks = [
        api('GET', '/api/v1/telemetry', { query: { scope: state.telemetryScope || 'local' } }),
        state.exportersLoaded ? Promise.resolve(null) : api('GET', '/api/v1/exporters'),
      ];
      const [telRes, expRes] = await Promise.allSettled(tasks);
      if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
      if (telRes.status === 'fulfilled') {
        state.data.telemetry = telRes.value;
        state.tabDirty.telemetry = false;
      }
      if (expRes.status === 'fulfilled' && expRes.value) {
        state.data.exporters = Array.isArray(expRes.value)
          ? expRes.value
          : (Array.isArray(expRes.value.exporters) ? expRes.value.exporters : []);
        state.exportersLoaded = true;
      }
    }
    if ((state.tab === tabId || (state.tab === 'telemetry' && (tabId === 'kb' || tabId === 'triage'))) && !isInteractiveFormActive()) {
      renderBody();
    }
    schedulePersistSnapshot();
  } catch {
    // Best-effort prefetch; errors surface when the user opens the tab
  }
}

async function runIdlePrefetch(wsPath, gen) {
  const priority = ['kb', 'triage', 'sessions', 'doctor', 'codegraph', 'telemetry'].filter((id) => id !== state.tab);
  for (let i = 0; i < priority.length; i += 2) {
    if (gen !== prefetchGen || getCurrentWsPath() !== wsPath) return;
    if (isInteractiveFormActive()) return;
    const batch = priority.slice(i, i + 2);
    await Promise.allSettled(batch.map((tabId) => prefetchOneTab(tabId, wsPath, gen)));
    if (i + 2 < priority.length) {
      await new Promise((r) => setTimeout(r, 60));
    }
  }
}

function renderWorkspaceSkeleton(body, mode) {
  let label;
  if (mode === 'switch') {
    const meta = formatWorkspaceHeaderMeta(state.status);
    const targetName = meta && meta.primary && meta.primary !== 'Evolve Studio' ? meta.primary : '';
    label = targetName
      ? tr(`正在切换至 ${targetName}…`, `Switching to ${targetName}…`)
      : tr('正在切换工作区…', 'Switching workspace…');
  } else if (mode === 'connect') {
    label = tr('正在连接本机 Evolve 服务…', 'Connecting to local Evolve backend…');
  } else {
    label = tr('加载中…', 'Loading…');
  }
  body.innerHTML = `<div class="ws-loading-shell" role="status" aria-live="polite">
    <div class="ws-loading-bar">
      <span class="ws-spinner" aria-hidden="true"></span>
      <span>${escapeHtml(label)}</span>
    </div>
    <div class="skel-card" aria-hidden="true">
      <div class="skel-row"><span class="skel-line title"></span><span class="skel-pill"></span></div>
      <div class="skel-line wide"></div>
      <div class="skel-line mid"></div>
    </div>
    <div class="skel-card" aria-hidden="true">
      <div class="skel-row"><span class="skel-line title"></span><span class="skel-pill"></span></div>
      <div class="skel-line wide"></div>
      <div class="skel-line short"></div>
    </div>
  </div>`;
}

function renderBody() {
  const body = $('body');
  if (state.switchingWorkspace && !state.data[state.tab]) {
    renderWorkspaceSkeleton(body, 'switch');
    return;
  }
  if (!state.status) {
    if (state.data[state.tab]) {
      const d = state.data[state.tab];
      const counts = state.overview && state.overview.counts;
      if (state.tab === 'triage') { renderTriageTab(body, d, counts); return; }
      if (state.tab === 'kb') { renderKbTab(body, d, counts); return; }
      if (state.tab === 'telemetry') { renderTelemetryTab(body, d, counts); return; }
      if (state.tab === 'sessions') { renderSessionsTab(body, d, counts); return; }
      if (state.tab === 'codegraph') { renderCodeGraphTab(body, d, counts); return; }
      if (state.tab === 'doctor') { renderDoctorTab(body, d, counts); return; }
    }
    renderWorkspaceSkeleton(body, 'connect');
    return;
  }
  if (state.status.state !== 'connected') {
    renderDisconnected();
    return;
  }
  if (state.error) {
    body.innerHTML = `<div class="card">
      <div class="card-title">${tr('加载失败', 'Load Failed')}</div>
      <div class="muted">${escapeHtml(state.error)}</div>
    </div>`;
    return;
  }
  if (!state.data[state.tab] && (state.loading || state.tabDirty[state.tab])) {
    renderWorkspaceSkeleton(body, 'tab');
    return;
  }

  const d = state.data[state.tab];
  const counts = state.overview && state.overview.counts;

  if (state.tab === 'triage') { renderTriageTab(body, d, counts); return; }
  if (state.tab === 'kb') { renderKbTab(body, d, counts); return; }
  if (state.tab === 'telemetry') { renderTelemetryTab(body, d, counts); return; }
  if (state.tab === 'sessions') { renderSessionsTab(body, d, counts); return; }
  if (state.tab === 'codegraph') { renderCodeGraphTab(body, d, counts); return; }
  if (state.tab === 'doctor') { renderDoctorTab(body, d, counts); return; }
}

let kbTopicsLoadingScope = '';

async function loadKbTopics(scope, force = false) {
  const targetScope = scope || 'local';
  if (!force && state.kbTopicsScope === targetScope && Array.isArray(state.kbTopics)) return;
  if (kbTopicsLoadingScope === targetScope) return;
  if (!isFeatureSupported('kbTierFilter')) return;
  kbTopicsLoadingScope = targetScope;
  const reqWs = getCurrentWsPath();
  try {
    let topics = null;
    try {
      const res = await api('GET', '/api/v1/kb/topics', {
        ...(force ? { bypassCache: true } : {}),
        query: { scope: targetScope },
      });
      if (res && Array.isArray(res.topics)) topics = res.topics;
    } catch {
      topics = [];
    }
    if (getCurrentWsPath() !== reqWs) return;
    state.kbTopics = Array.isArray(topics) ? topics : [];
    state.kbTopicsScope = targetScope;
    if (state.tab === 'kb' && !isInteractiveFormActive()) {
      renderBody();
    }
  } finally {
    if (kbTopicsLoadingScope === targetScope) kbTopicsLoadingScope = '';
  }
}

let workspaceTerminalsSeq = 0;
async function loadWorkspaceTerminals(force = false) {
  if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') return;
  const reqWs = getCurrentWsPath();
  const seq = ++workspaceTerminalsSeq;
  if (!state.workspaceTerminalsLoaded) {
    state.workspaceTerminalsLoading = true;
    if (state.tab === 'sessions' && state.sessionTier === 'terminals') renderBody();
  }
  try {
    const res = await window.orca.plugin.request('panel.listWorkspaceTerminals', { force: Boolean(force) }, { timeoutMs: 12000 });
    if (seq !== workspaceTerminalsSeq || getCurrentWsPath() !== reqWs) return;
    state.workspaceTerminalsLoaded = true;
    state.workspaceTerminalsAvailable = Boolean(res && res.available !== false);
    state.workspaceTerminals = Array.isArray(res && res.terminals) ? res.terminals : [];
    state.workspaceTerminalsError = (res && res.available === false && res.reason) ? String(res.reason) : null;
  } catch (err) {
    if (seq !== workspaceTerminalsSeq || getCurrentWsPath() !== reqWs) return;
    state.workspaceTerminalsLoaded = true;
    state.workspaceTerminalsAvailable = false;
    state.workspaceTerminalsError = err instanceof Error ? err.message : String(err);
  } finally {
    if (seq === workspaceTerminalsSeq && getCurrentWsPath() === reqWs) {
      state.workspaceTerminalsLoading = false;
      if (state.tab === 'sessions') renderBody();
    }
  }
}

async function loadActiveTab(opts = {}) {
  if (!state.status || state.status.state !== 'connected') {
    renderBody();
    return;
  }
  const reqTab = state.tab;
  const reqWs = getCurrentWsPath();
  const reqWsId = getCurrentWsId();
  const force = Boolean(opts && opts.force);
  const seq = ++tabLoadSeq;
  const reqExtra = force ? { bypassCache: true } : {};

  state.error = null;
  if (!state.data[reqTab]) {
    state.loading = true;
  }
  renderBody();
  try {
    if (reqTab === 'triage') {
      const [triageRes, changesRes] = await Promise.allSettled([
        api('GET', '/api/v1/triage', reqExtra),
        api('GET', '/api/v1/wiki/changes', { ...reqExtra, query: { scope: 'project' } }),
      ]);
      if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
      if (triageRes.status === 'rejected') throw triageRes.reason;
      state.data.triage = triageRes.value;
      state.wikiChanges = changesRes.status === 'fulfilled' && Array.isArray(changesRes.value)
        ? changesRes.value
        : [];
      renderTabs();
    } else if (reqTab === 'kb') {
      const canFilterTiers = isFeatureSupported('kbTierFilter');
      if (!canFilterTiers) sanitizeUnsupportedFeatureState();
      const kbStorage = state.kbStorage || 'all';
      const effectiveKind = kbStorage === 'memory'
        ? 'episodic'
        : (kbStorage === 'wiki' && state.kbKind === 'episodic' ? 'all' : (state.kbKind || 'all'));
      const fetchWikiPair = kbStorage === 'wiki' && effectiveKind === 'all';
      const kbParams = { scope: state.kbScope, limit: 40, page: state.kbPage || 1 };
      if (!fetchWikiPair && effectiveKind && effectiveKind !== 'all') kbParams.kind = effectiveKind;
      if (canFilterTiers) {
        if (state.kbWithinFuzzyId) {
          kbParams.withinFuzzyId = state.kbWithinFuzzyId;
        } else if (kbStorage !== 'wiki' && state.kbTier && state.kbTier !== 'top') {
          kbParams.tier = state.kbTier;
        }
        if (kbStorage !== 'wiki' && state.kbTopic) kbParams.topic = state.kbTopic;
        if (kbStorage !== 'wiki' && (effectiveKind === 'all' || effectiveKind === 'episodic')) {
          void loadKbTopics(state.kbScope, force);
        }
      }
      const mergeWikiLists = (cItems, rItems) => {
        const seen = new Set();
        const merged = [];
        for (const it of [...cItems, ...rItems]) {
          if (!it || typeof it !== 'object') continue;
          const k = String(it.rawId || it.id || '');
          if (k && seen.has(k)) continue;
          if (k) seen.add(k);
          merged.push(it);
        }
        return merged;
      };
      if (state.kbQuery) {
        const mode = state.kbSearchMode === 'context' ? 'context' : 'merged';
        if (fetchWikiPair && mode === 'merged') {
          const [cRes, rRes] = await Promise.allSettled([
            api('GET', '/api/v1/kb/search', {
              ...reqExtra,
              query: { ...kbParams, kind: 'constraint', q: state.kbQuery, mode: 'merged', from: 'kb' },
            }),
            api('GET', '/api/v1/kb/search', {
              ...reqExtra,
              query: { ...kbParams, kind: 'reference', q: state.kbQuery, mode: 'merged', from: 'kb' },
            }),
          ]);
          if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
          if (cRes.status === 'rejected' && rRes.status === 'rejected') throw cRes.reason;
          const cVal = cRes.status === 'fulfilled' ? cRes.value : null;
          const rVal = rRes.status === 'fulfilled' ? rRes.value : null;
          const primaryRes = cVal || rVal;
          state.kbPagination = null;
          state.kbContextSummary = null;
          state.kbSearchBackend = (primaryRes && primaryRes.knowledge_backend && typeof primaryRes.knowledge_backend === 'object')
            ? primaryRes.knowledge_backend
            : null;
          const cResults = Array.isArray(cVal && cVal.results) ? cVal.results.filter((it) => it.source !== 'code') : [];
          const rResults = Array.isArray(rVal && rVal.results) ? rVal.results.filter((it) => it.source !== 'code') : [];
          const merged = mergeWikiLists(cResults, rResults).sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
          state.data.kb = { results: merged };
        } else {
          const res = await api('GET', '/api/v1/kb/search', {
            ...reqExtra,
            query: {
              ...kbParams,
              q: state.kbQuery,
              mode,
              from: 'kb',
              ...(canFilterTiers && kbStorage !== 'wiki' && state.kbExpandFuzzy && !state.kbWithinFuzzyId ? { expandFuzzy: true } : {}),
            },
          });
          if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
          state.kbPagination = null;
          state.kbSearchBackend = (res && res.knowledge_backend && typeof res.knowledge_backend === 'object')
            ? res.knowledge_backend
            : null;
          if (mode === 'context') {
            const cList = kbStorage === 'memory' ? [] : (Array.isArray(res && res.constraints) ? res.constraints : []);
            const rList = kbStorage === 'memory' ? [] : (Array.isArray(res && res.references) ? res.references : []);
            const eList = kbStorage === 'wiki' ? [] : (Array.isArray(res && res.episodic) ? res.episodic : []);
            state.kbContextSummary = {
              constraints: cList.length,
              references: rList.length,
              episodic: eList.length,
              notice: typeof (res && res.constraints_notice) === 'string' ? res.constraints_notice : '',
            };
            state.data.kb = { results: [...cList, ...rList, ...eList] };
          } else {
            state.kbContextSummary = null;
            const results = Array.isArray(res && res.results)
              ? res.results.filter((item) => item.source !== 'code' && matchesKbStorageFilter(item, kbStorage))
              : [];
            state.data.kb = { results };
          }
        }
      } else if (fetchWikiPair) {
        state.kbContextSummary = null;
        state.kbSearchBackend = null;
        const [cRes, rRes] = await Promise.allSettled([
          api('GET', '/api/v1/kb/list', {
            ...reqExtra,
            query: { ...kbParams, kind: 'constraint', status: state.kbStatus || 'active' },
          }),
          api('GET', '/api/v1/kb/list', {
            ...reqExtra,
            query: { ...kbParams, kind: 'reference', status: state.kbStatus || 'active' },
          }),
        ]);
        if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
        if (cRes.status === 'rejected' && rRes.status === 'rejected') throw cRes.reason;
        const cVal = cRes.status === 'fulfilled' ? cRes.value : null;
        const rVal = rRes.status === 'fulfilled' ? rRes.value : null;
        const cItems = Array.isArray(cVal && cVal.results) ? cVal.results : [];
        const rItems = Array.isArray(rVal && rVal.results) ? rVal.results : [];
        const cPag = cVal && cVal.pagination;
        const rPag = rVal && rVal.pagination;
        const hasPrev = Boolean((cPag && cPag.previousPage) || (rPag && rPag.previousPage));
        const hasNext = Boolean((cPag && cPag.nextPage) || (rPag && rPag.nextPage));
        const curPage = state.kbPage || 1;
        state.data.kb = { results: mergeWikiLists(cItems, rItems) };
        state.kbPagination = (hasPrev || hasNext)
          ? { page: curPage, previousPage: hasPrev ? Math.max(1, curPage - 1) : null, nextPage: hasNext ? curPage + 1 : null }
          : null;
      } else {
        state.kbContextSummary = null;
        state.kbSearchBackend = null;
        const listed = await api('GET', '/api/v1/kb/list', {
          ...reqExtra,
          query: { ...kbParams, status: state.kbStatus || 'active' },
        });
        if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
        state.data.kb = listed;
        state.kbPagination = (listed && listed.pagination) || null;
      }
    } else if (reqTab === 'telemetry') {
      const sinceIso = resolveTelemetrySinceIso(state.telemetrySince);
      const needExporters = !state.exportersLoaded || force;
      const [telRes, expRes] = await Promise.allSettled([
        api('GET', '/api/v1/telemetry', {
          ...reqExtra,
          query: {
            scope: state.telemetryScope || 'local',
            ...(sinceIso ? { since: sinceIso } : {}),
          },
        }),
        needExporters ? api('GET', '/api/v1/exporters', reqExtra) : Promise.resolve(null),
      ]);
      if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
      if (telRes.status === 'rejected') throw telRes.reason;
      state.data.telemetry = telRes.value;
      if (needExporters && expRes.status === 'fulfilled' && expRes.value) {
        state.data.exporters = Array.isArray(expRes.value)
          ? expRes.value
          : (expRes.value && Array.isArray(expRes.value.exporters) ? expRes.value.exporters : []);
        state.exportersLoaded = true;
      }
    } else if (reqTab === 'sessions') {
      const tasks = [
        api('GET', '/api/v1/sessions', {
          ...reqExtra,
          query: {
            ...(state.sessionAllProjects ? { allProjects: true } : {}),
            limit: 40,
          },
        }),
        state.sessionTier === 'managed'
          ? api('GET', '/api/v1/sessions/managed', reqExtra).catch(() => null)
          : Promise.resolve(null),
        state.sessionTier === 'host' && (state.hostFilter || state.hostSignalsOnly)
          ? api('GET', '/api/v1/sessions/host', {
              ...reqExtra,
              query: {
                ...(state.hostFilter ? { host: state.hostFilter } : {}),
                ...(state.hostSignalsOnly ? { signalsOnly: true } : {}),
                ...(state.sessionAllProjects ? { allProjects: true } : {}),
                limit: 40,
              },
            }).catch(() => null)
          : Promise.resolve(null),
      ];
      const [sessRes, managedRes, hostFilterRes] = await Promise.allSettled(tasks);
      if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
      if (sessRes.status === 'rejected') throw sessRes.reason;
      const mergedSessions = sessRes.value || {};
      if (managedRes.status === 'fulfilled' && managedRes.value) {
        mergedSessions.managed = managedRes.value;
      }
      state.data.sessions = mergedSessions;
      state.data.hostSessionsOverride = (hostFilterRes.status === 'fulfilled' && Array.isArray(hostFilterRes.value))
        ? hostFilterRes.value
        : null;
      void loadWorkspaceTerminals(force);
      if (state.wfDetail && state.wfDetail.id && typeof loadWorkflowDetail === 'function') {
        void loadWorkflowDetail(state.wfDetail.id, { silent: true, forceProgress: force });
      } else if (state.wfDetail && state.wfDetail.data && typeof loadWorkflowExecutionProgress === 'function') {
        void loadWorkflowExecutionProgress(state.wfDetail.data, force);
      }
    } else if (reqTab === 'codegraph') {
      const canOverview = isFeatureSupported('codeOverview');
      const needOverview = canOverview && (!state.codeOverview || state.tabDirty.codegraph || force);
      const tasks = [
        needOverview
          ? api('GET', '/api/v1/code/overview', reqExtra).catch(() => null)
          : Promise.resolve(canOverview ? state.codeOverview : null),
        state.codeQuery
          ? api('GET', '/api/v1/code/search', {
              ...reqExtra,
              query: {
                q: state.codeQuery,
                limit: 30,
                ...(state.codePathFilter ? { path: state.codePathFilter } : {}),
              },
            })
          : Promise.resolve([]),
      ];
      const [ovRes, hitsRes] = await Promise.allSettled(tasks);
      if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
      state.codeOverview = ovRes.status === 'fulfilled' ? ovRes.value : state.codeOverview;
      state.data.codegraph = hitsRes.status === 'fulfilled' && Array.isArray(hitsRes.value) ? hitsRes.value : [];
    } else if (reqTab === 'doctor') {
      const doc = await api('GET', '/api/v1/doctor', reqExtra);
      if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
      state.data.doctor = doc;
    }
    if (seq !== tabLoadSeq || !isSameWorkspaceRef(reqWs, reqWsId)) return;
    state.tabDirty[reqTab] = false;
    schedulePersistSnapshot();
  } catch (err) {
    if (seq === tabLoadSeq && state.tab === reqTab) {
      state.error = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (seq === tabLoadSeq && state.tab === reqTab) {
      state.loading = false;
      renderBody();
    }
  }
}

async function refreshAll(force = false, opts = {}) {
  const isManual = Boolean(opts && opts.manual);
  if (isManual && state.refreshing) return;
  const myRefreshSeq = ++refreshSeq;
  if (isManual) {
    if (refreshFeedbackTimer) {
      clearTimeout(refreshFeedbackTimer);
      refreshFeedbackTimer = null;
    }
    state.refreshing = true;
    state.refreshFeedback = '';
    renderRefreshButton();
  }
  try {
    cancelIdlePrefetch();
    if (force) {
      markAllTabsDirty();
      state.skillLearningsCache = {};
      state.exportersLoaded = false;
      state.kbTopics = null;
      state.kbTopicsScope = '';
    }
    const hasExplicitStatus = Boolean(opts && opts.status);
    const needStatusCheck = !hasExplicitStatus && (
      !state.status
      || state.status.state !== 'connected'
      || Boolean(opts && opts.checkStatus)
    );
    let bootstrapFresh = { overviewFresh: false, activeTabFresh: false };
    if (hasExplicitStatus) {
      state.status = opts.status;
    } else if (needStatusCheck) {
      try {
        const boot = await window.orca.plugin.request('panel.bootstrap');
        if (myRefreshSeq !== refreshSeq) return;
        if (boot && boot.status) {
          state.status = boot.status;
          bootstrapFresh = applyBootstrapSnapshot(boot, force);
        } else {
          const nextStatus = await window.orca.plugin.request('panel.status');
          if (myRefreshSeq !== refreshSeq) return;
          state.status = nextStatus;
        }
      } catch {
        if (myRefreshSeq !== refreshSeq) return;
        try {
          const nextStatus = await window.orca.plugin.request('panel.status');
          if (myRefreshSeq !== refreshSeq) return;
          state.status = nextStatus;
        } catch (err) {
          if (myRefreshSeq !== refreshSeq) return;
          state.error = err instanceof Error ? err.message : String(err);
        }
      }
    }
    if (myRefreshSeq !== refreshSeq) return;
    const wsPath = (state.status && state.status.workspace && state.status.workspace.path) || '';
    const wsId = (state.status && state.status.workspace && state.status.workspace.workspaceId) || '';
    if (wsPath) activeWsPath = wsPath;
    if (wsId) activeWsId = wsId;
    if (wsId && wsPath) workspaceIdToPath.set(wsId, wsPath);
    if (wsId && state.status && state.status.workspace) {
      workspaceMetaCache.set(wsId, { ...state.status.workspace });
    }
    sanitizeUnsupportedFeatureState();
    renderHeader();

    if (!state.status || state.status.state !== 'connected') {
      state.switchingWorkspace = false;
      state.switchingFromCache = false;
      state.loading = false;
      state.overview = null;
      renderHeader();
      renderTabs();
      renderBody();
      return;
    }

    if ((wsPath || wsId) && !state.data[state.tab]) {
      hydrateWorkspaceSnapshot(wsPath, wsId);
    }

    renderTabs();
    if (state.data[state.tab]) {
      renderBody();
    }
    void loadActivityTasks();

    const overviewPromise = bootstrapFresh.overviewFresh
      ? Promise.resolve()
      : api('GET', '/api/v1/overview', force ? { bypassCache: true } : {})
          .then((ov) => {
            if (myRefreshSeq !== refreshSeq || getCurrentWsPath() !== wsPath) return;
            state.overview = ov;
            renderTabs();
            if (state.tab === 'triage' && state.data.triage && !isInteractiveFormActive()) {
              renderBody();
            }
          })
          .catch(() => {
            if (myRefreshSeq !== refreshSeq || getCurrentWsPath() !== wsPath) return;
            if (!state.overview) {
              state.overview = null;
              renderTabs();
            }
          });

    const tabPromise = bootstrapFresh.activeTabFresh
      ? Promise.resolve()
      : loadActiveTab({ force });
    await Promise.allSettled([overviewPromise, tabPromise]);
    if (myRefreshSeq !== refreshSeq || getCurrentWsPath() !== wsPath) return;
    state.switchingWorkspace = false;
    state.switchingFromCache = false;
    state.lastRefreshFinishedAt = Date.now();
    renderHeader();
    schedulePersistSnapshot();
    scheduleIdlePrefetch(wsPath);
  } finally {
    if (myRefreshSeq === refreshSeq && state.switchingWorkspace) {
      state.switchingWorkspace = false;
      state.switchingFromCache = false;
      renderHeader();
    }
    if (isManual) {
      state.refreshing = false;
      state.refreshFeedback = state.error ? '' : 'ok';
      renderRefreshButton();
      if (state.refreshFeedback === 'ok') {
        refreshFeedbackTimer = setTimeout(() => {
          refreshFeedbackTimer = null;
          state.refreshFeedback = '';
          renderRefreshButton();
        }, 1200);
      }
    }
  }
}

async function reconnect() {
  const retryBtn = $('btn-retry');
  if (retryBtn) {
    const errCode = (state.status && state.status.errorCode) || '';
    const isEnvMissing = errCode === 'evolve_missing' || errCode === 'node_missing' || errCode === 'cli_outdated';
    retryBtn.disabled = true;
    retryBtn.textContent = isEnvMissing ? tr('检测中…', 'Checking…') : tr('重连中…', 'Reconnecting…');
  }
  markAllTabsDirty();
  try {
    const nextStatus = await window.orca.plugin.request('panel.reconnect', {});
    await refreshAll(true, { status: nextStatus });
  } catch (err) {
    state.status = {
      ...(state.status || {}),
      state: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
    renderHeader();
    renderBody();
  }
}

$('btn-refresh').addEventListener('click', () => void refreshAll(true, { checkStatus: true, manual: true }));
$('btn-activity').addEventListener('click', () => {
  if (state.activity.open) closeActivityDrawer();
  else openActivityDrawer();
});
$('activity-close').addEventListener('click', () => closeActivityDrawer());
$('activity-backdrop').addEventListener('click', (e) => {
  if (e.target === $('activity-backdrop')) closeActivityDrawer();
});
$('activity-refresh').addEventListener('click', () => void loadActivityTasks());
$('activity-clear').addEventListener('click', async () => {
  try {
    await window.orca.plugin.request('panel.clearTasks', {});
    await loadActivityTasks();
  } catch {}
});
$('btn-cmdk').addEventListener('click', () => openCommandBar());
$('cmd-close').addEventListener('click', () => closeCommandBar());
$('cmd-backdrop').addEventListener('click', (e) => {
  if (e.target === $('cmd-backdrop')) closeCommandBar();
});
$('cmd-input').addEventListener('input', (e) => {
  const val = e.target.value;
  clearTimeout(cmdDebounceTimer);
  cmdDebounceTimer = setTimeout(() => void runCommandBarSearch(val), 180);
});
$('cmd-input').addEventListener('keydown', (e) => {
  const flat = getCmdFlatItems();
  if (e.key === 'Escape') {
    e.preventDefault();
    closeCommandBar();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (flat.length) {
      state.cmdBar.activeIndex = (state.cmdBar.activeIndex + 1) % flat.length;
      renderCommandBarList();
    }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (flat.length) {
      state.cmdBar.activeIndex = (state.cmdBar.activeIndex - 1 + flat.length) % flat.length;
      renderCommandBarList();
    }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    selectCmdItem(state.cmdBar.activeIndex);
  }
});
const agentLaunchCloseBtn = $('agent-launch-close');
if (agentLaunchCloseBtn) {
  agentLaunchCloseBtn.addEventListener('click', closeLaunchAgentModal);
}
const agentLaunchBackdrop = $('agent-launch-backdrop');
if (agentLaunchBackdrop) {
  agentLaunchBackdrop.addEventListener('click', (e) => {
    if (e.target === e.currentTarget && !state.agentLaunch.launching) closeLaunchAgentModal();
  });
}
const artifactCloseBtn = $('artifact-close');
if (artifactCloseBtn) {
  artifactCloseBtn.addEventListener('click', () => {
    if (typeof closeArtifactModal === 'function') closeArtifactModal();
  });
}
const artifactBackBtn = $('artifact-back-btn');
if (artifactBackBtn) {
  artifactBackBtn.addEventListener('click', () => {
    if (typeof goBackArtifactModal === 'function') goBackArtifactModal();
  });
}
const artifactBackdrop = $('artifact-backdrop');
if (artifactBackdrop) {
  artifactBackdrop.addEventListener('click', (e) => {
    if (e.target === e.currentTarget && typeof closeArtifactModal === 'function') closeArtifactModal();
  });
}
const artifactTargetLangSel = $('artifact-target-lang');
if (artifactTargetLangSel) {
  artifactTargetLangSel.addEventListener('change', () => {
    if (!state.artifactModal) return;
    const fallbackLang = typeof getDefaultArtifactTargetLang === 'function' ? getDefaultArtifactTargetLang() : 'zh-CN';
    const nextLang = artifactTargetLangSel.value || fallbackLang;
    state.artifactModal.targetLang = nextLang;
    state.artifactModal.translateError = null;
    state.artifactModal.view = (state.artifactModal.translations && state.artifactModal.translations[nextLang]) ? 'translated' : 'original';
    if (typeof renderArtifactModal === 'function') renderArtifactModal();
  });
}
const artifactTranslateBtn = $('artifact-translate-btn');
if (artifactTranslateBtn) {
  artifactTranslateBtn.addEventListener('click', () => {
    if (typeof translateActiveArtifact === 'function') void translateActiveArtifact();
  });
}
const artifactToggleViewBtn = $('artifact-toggle-view');
if (artifactToggleViewBtn) {
  artifactToggleViewBtn.addEventListener('click', () => {
    const m = state.artifactModal;
    if (!m || !m.open) return;
    const fallbackLang = typeof getDefaultArtifactTargetLang === 'function' ? getDefaultArtifactTargetLang() : 'zh-CN';
    const lang = m.targetLang || fallbackLang;
    if (!m.translations || !m.translations[lang]) return;
    m.view = m.view === 'translated' ? 'original' : 'translated';
    if (typeof renderArtifactModal === 'function') renderArtifactModal();
  });
}
const artifactToggleRawBtn = $('artifact-toggle-raw');
if (artifactToggleRawBtn) {
  artifactToggleRawBtn.addEventListener('click', () => {
    const m = state.artifactModal;
    if (!m || !m.open) return;
    m.rawMode = !m.rawMode;
    if (typeof renderArtifactModal === 'function') renderArtifactModal();
  });
}
const artifactModalBody = $('artifact-modal-body');
if (artifactModalBody) {
  artifactModalBody.addEventListener('click', (e) => {
    const jsonActBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-json-tree-action]') : null;
    if (jsonActBtn && jsonActBtn.dataset && jsonActBtn.dataset.jsonTreeAction) {
      e.preventDefault();
      const act = jsonActBtn.dataset.jsonTreeAction;
      const nodes = artifactModalBody.querySelectorAll('details.json-node');
      nodes.forEach((el) => {
        if (act === 'expand-all') el.open = true;
        else if (act === 'collapse-all') el.open = el.dataset.jsonDepth === '0';
      });
      return;
    }
    const kbBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-open-kb]') : null;
    if (kbBtn && kbBtn.dataset && kbBtn.dataset.openKb) {
      e.preventDefault();
      const targetId = kbBtn.dataset.openKb;
      if (typeof closeArtifactModal === 'function') closeArtifactModal();
      void openKbItem({ id: targetId, scope: state.kbScope });
      return;
    }
    const mdFileBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-open-md-file]') : null;
    if (mdFileBtn && mdFileBtn.dataset && mdFileBtn.dataset.openMdFile) {
      e.preventDefault();
      const target = mdFileBtn.dataset.openMdFile;
      const m = state.artifactModal;
      if (m && m.sessionId && typeof findMatchingSessionArtifact === 'function') {
        const matched = findMatchingSessionArtifact(m.artifactMap, target, m.artifactPath || '', m.runId || '');
        if (matched && typeof openArtifactModal === 'function') {
          void openArtifactModal(m.sessionId, matched.id, matched.label || matched.path, matched.runId || m.runId || '', { pushHistory: true });
          return;
        }
      }
      void openFileInOrca(target, { basePath: (m && m.sourcePath) || '' });
      return;
    }
    const link = e.target && typeof e.target.closest === 'function' ? e.target.closest('a[data-ext-url]') : null;
    if (!link) return;
    const url = link.dataset && link.dataset.extUrl;
    if (url && window.orca && window.orca.shell && typeof window.orca.shell.openExternal === 'function') {
      e.preventDefault();
      void window.orca.shell.openExternal(url).catch(() => {});
    }
  });
}
const artifactCopyBtn = $('artifact-copy-btn');
if (artifactCopyBtn) {
  artifactCopyBtn.addEventListener('click', () => {
    if (typeof copyActiveArtifactText === 'function') void copyActiveArtifactText();
  });
}
const artifactOpenEditorBtn = $('artifact-open-editor-btn');
if (artifactOpenEditorBtn) {
  artifactOpenEditorBtn.addEventListener('click', async () => {
    const m = state.artifactModal;
    if (!m || !m.open || !m.text || typeof openMarkdownInEditor !== 'function') return;
    const opened = await openMarkdownInEditor({
      id: m.kbId || (m.sessionId ? `${m.sessionId}-${m.id}` : m.id),
      title: m.title || m.id,
      meta: m.meta || '',
      storage: m.storage || '',
      kbId: m.kbId || '',
      kbScope: m.kbScope || state.kbScope || 'local',
      sourcePath: m.sourcePath || '',
      sessionId: m.sessionId || '',
      runId: m.runId || '',
      artifactPath: m.artifactPath || '',
      artifactMap: Array.isArray(m.artifactMap) ? m.artifactMap : [],
      text: m.text,
      rawMode: Boolean(m.rawMode),
    });
    if (opened && typeof closeArtifactModal === 'function') {
      closeArtifactModal();
    } else if (!opened) {
      state.notice = {
        tone: 'warn',
        title: tr('无法打开主工作区阅读标签页', 'Cannot open main editor reader tab'),
        detail: tr('仅桌面端 Orca 关联本地工作区时支持宽屏标签页预览。', 'Wide editor tab preview requires Orca Desktop with an active local workspace.'),
      };
      renderBody();
    }
  });
}
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (state.cmdBar.open) closeCommandBar();
    else openCommandBar();
  } else if (e.key === 'Escape' && state.artifactModal && state.artifactModal.open) {
    if (typeof closeArtifactModal === 'function') closeArtifactModal();
  } else if (e.key === 'Escape' && state.agentLaunch && state.agentLaunch.open) {
    if (state.agentLaunch.modelDropdownOpen) {
      closeModelDropdown(true);
    } else if (!state.agentLaunch.launching) {
      closeLaunchAgentModal();
    }
  } else if (e.key === 'Escape' && state.activity.open) {
    closeActivityDrawer();
  } else if (e.key === 'Escape' && state.cmdBar.open) {
    closeCommandBar();
  } else if (e.key === 'Escape' && state.kbTopicDropdownOpen) {
    state.kbTopicDropdownOpen = false;
    state.kbTopicFilter = '';
    renderBody();
  } else if (e.key === 'Escape') {
    closeAllSkillActionMenus(null);
  }
});
document.addEventListener('click', (e) => {
  if (typeof document.querySelectorAll === 'function') {
    const insideSkillMenu = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-skill-menu]') : null;
    if (!insideSkillMenu) closeAllSkillActionMenus(null);
  }
  if (state.agentLaunch && state.agentLaunch.modelDropdownOpen) {
    const modelPicker = $('agent-launch-model-picker');
    if (!modelPicker || typeof modelPicker.contains !== 'function' || !e.target || !modelPicker.contains(e.target)) {
      closeModelDropdown(false);
    }
  }
  if (!state.kbTopicDropdownOpen) return;
  const picker = $('kb-topic-picker');
  if (picker && typeof picker.contains === 'function' && e.target && picker.contains(e.target)) return;
  state.kbTopicDropdownOpen = false;
  state.kbTopicFilter = '';
  renderBody();
});
window.addEventListener('resize', () => {
  if (state.agentLaunch && state.agentLaunch.open && state.agentLaunch.modelDropdownOpen) {
    positionModelPopover();
  }
});

function clearWsSwitchFallbackTimer() {
  if (wsSwitchFallbackTimer) {
    clearTimeout(wsSwitchFallbackTimer);
    wsSwitchFallbackTimer = null;
  }
}

function resetWorkspaceViewState() {
  state.overview = null;
  state.data = {};
  state.wikiChanges = [];
  state.error = null;
  state.notice = null;
  state.kbDetail = null;
  state.kbFormMode = null;
  state.kbStagedChange = null;
  state.kbContextSummary = null;
  state.kbSearchBackend = null;
  state.kbPage = 1;
  state.kbTier = 'top';
  state.kbTopic = '';
  state.kbTopicDropdownOpen = false;
  state.kbTopicFilter = '';
  state.kbWithinFuzzyId = '';
  state.kbWithinFuzzyLabel = '';
  state.kbExpandFuzzy = false;
  state.kbTopics = null;
  state.kbTopicsScope = '';
  state.codeOverview = null;
  state.codePathFilter = '';
  state.codeSelected = null;
  state.codeBreadcrumbs = [];
  state.wfDetail = null;
  state.wfDetailCache = {};
  state.wfSelectedStepId = null;
  state.wfArtifactsExpanded = {};
  state.wfProgressExpanded = {};
  state.wfExecProgress = null;
  state.wfArtifact = null;
  state.managedDetailId = null;
  state.agentLogs = [];
  state.modelFormOpen = false;
  state.llmProbeResult = null;
  state.skillStatus = null;
  state.skillLinks = null;
  state.skillValidate = null;
  state.skillLearnings = null;
  state.skillLearningsCache = {};
  state.skillCachedFlags = { status: false, links: false, validate: false };
  state.skillError = null;
  state.skillUpdateConfirm = false;
  state.skillUpdateResult = null;
  state.exportersLoaded = false;
  markAllTabsDirty();
  state.hostDetail = null;
  state.hostSearchResults = null;
  state.workspaceTerminals = [];
  state.workspaceTerminalsLoaded = false;
  state.workspaceTerminalsAvailable = true;
  state.workspaceTerminalsLoading = false;
  state.workspaceTerminalsError = null;
  state.exportResult = null;
  state.telemetryShowResolvedConflicts = false;
  state.closeoutFilter = 'pending';
  state.candidateFilter = 'pending';
  state.hookJobFilter = 'pending';
  state.triageOpen = { diffId: null, publishKey: null, routeKey: null, conflictId: null };
  state.conflictItemCache = {};
  state.conflictView.collapsedGroups = {};
  state.conflictView.confirmBatchKey = null;
  state.conflictView.batchBusy = false;
  state.conflictView.batchProgress = '';
  state.agentLaunch.modelsCache = {};
  if (state.agentLaunch.open) closeLaunchAgentModal();
  if (state.artifactModal && state.artifactModal.open) closeArtifactModal();
}

function beginWorkspaceSwitch(nextWs, opts = {}) {
  const fromHostEvent = Boolean(opts && opts.fromHostEvent);
  clearWsSwitchFallbackTimer();
  cancelIdlePrefetch();
  if (sseMutationTimer) {
    clearTimeout(sseMutationTimer);
    sseMutationTimer = null;
  }
  ssePendingFromWatcher = false;
  const prevPath = getCurrentWsPath();
  const prevId = getCurrentWsId();
  if (prevPath) saveWorkspaceToMemory(prevPath, prevId);

  const nextId = (nextWs && nextWs.workspaceId) || '';
  const knownPath = (nextWs && nextWs.path) || (nextId && workspaceIdToPath.get(nextId)) || '';
  if (nextId && nextWs && nextWs.path) {
    workspaceIdToPath.set(nextId, nextWs.path);
    workspaceMetaCache.set(nextId, { ...nextWs });
  }
  activeWsId = nextId;
  activeWsPath = knownPath;
  tabLoadSeq += 1;
  workspaceTerminalsSeq += 1;
  refreshSeq += 1;
  if (typeof invalidateWorkflowDetailRequests === 'function') {
    invalidateWorkflowDetailRequests();
  }

  resetWorkspaceViewState();

  const isDisconnectedNext = !fromHostEvent && Boolean(!nextWs || nextWs.remoteReason || !nextWs.path);
  if (isDisconnectedNext) {
    state.switchingWorkspace = false;
    state.switchingFromCache = false;
    state.loading = false;
    state.status = {
      ...(state.status || { version: null, apiVersion: null, capabilities: [] }),
      state: 'disconnected',
      workspace: nextWs || null,
      error: (nextWs && nextWs.remoteReason) || null,
    };
  } else {
    state.switchingWorkspace = true;
    const prevStatus = state.status;
    state.status = {
      ...(prevStatus || { version: null, apiVersion: null, capabilities: [] }),
      state: 'connected',
      workspace: {
        ...(nextWs || {}),
        ...(knownPath && !(nextWs && nextWs.path) ? { path: knownPath } : {}),
      },
      error: null,
    };
    const hydrated = hydrateWorkspaceSnapshot(knownPath, nextId);
    state.switchingFromCache = Boolean(hydrated);
    state.loading = !hydrated;
  }

  renderHeader();
  renderTabs();
  renderBody();

  if (fromHostEvent && !isDisconnectedNext) {
    wsSwitchFallbackTimer = setTimeout(() => {
      wsSwitchFallbackTimer = null;
      if (state.switchingWorkspace) {
        void refreshAll(false, { checkStatus: true });
      }
    }, 700);
  }
}

window.orca.plugin.on('backend.status', (next) => {
  if (
    state.switchingWorkspace
    && activeWsId
    && next
    && next.workspace
    && next.workspace.workspaceId
    && next.workspace.workspaceId !== activeWsId
  ) {
    return;
  }
  state.status = next;
  if (next && next.workspace) {
    if (next.workspace.workspaceId) activeWsId = next.workspace.workspaceId;
    if (next.workspace.path) activeWsPath = next.workspace.path;
    if (next.workspace.workspaceId && next.workspace.path) {
      workspaceIdToPath.set(next.workspace.workspaceId, next.workspace.path);
    }
  }
  if (next && next.state !== 'connected') {
    state.switchingWorkspace = false;
    state.switchingFromCache = false;
    state.loading = false;
  }
  renderHeader();
  renderBody();
});

if (window.orca && typeof window.orca.on === 'function') {
  try {
    window.orca.on('workspace.changed', (payload) => {
      if (state.autoFollowWorkspace === false) return;
      const ctx = payload && typeof payload === 'object' ? payload.context : null;
      const nextId = ctx && typeof ctx.workspaceId === 'string' ? ctx.workspaceId : '';
      const curId = getCurrentWsId();
      if (!ctx || !nextId) {
        if (curId || activeWsPath) {
          beginWorkspaceSwitch(null, { fromHostEvent: true });
        }
        return;
      }
      if (!curId && !activeWsPath && !state.status) {
        activeWsId = nextId;
        return;
      }
      if (nextId === curId) return;
      const knownMeta = workspaceMetaCache.get(nextId);
      const previewWs = {
        workspaceId: nextId,
        kind: (knownMeta && knownMeta.kind) || null,
        project: (knownMeta && knownMeta.project) || null,
        name: ctx.displayName || (knownMeta && knownMeta.name) || null,
        branch: ctx.branch || (knownMeta && knownMeta.branch) || null,
        path: workspaceIdToPath.get(nextId) || (knownMeta && knownMeta.path) || null,
        hostId: (knownMeta && knownMeta.hostId) || null,
        remoteReason: (knownMeta && knownMeta.remoteReason) || null,
      };
      beginWorkspaceSwitch(previewWs, { fromHostEvent: true });
    });
  } catch {}
}

window.orca.plugin.on('workspace.switched', (nextWs) => {
  clearWsSwitchFallbackTimer();
  const nextId = (nextWs && nextWs.workspaceId) || '';
  const nextPath = (nextWs && nextWs.path) || '';
  if (nextId && nextPath) {
    workspaceIdToPath.set(nextId, nextPath);
    workspaceMetaCache.set(nextId, { ...nextWs });
  }
  const alreadyPrepared = Boolean(state.switchingWorkspace && nextId && activeWsId === nextId);
  if (nextWs && (nextWs.remoteReason || !nextWs.path)) {
    beginWorkspaceSwitch(nextWs, { fromHostEvent: false });
    return;
  }
  if (!alreadyPrepared) {
    beginWorkspaceSwitch(nextWs, { fromHostEvent: false });
  } else {
    activeWsPath = nextPath;
    state.status = {
      ...(state.status || { state: 'connected', version: null, apiVersion: null, capabilities: [] }),
      workspace: nextWs,
    };
    if (!state.data[state.tab] && nextPath) {
      const hydrated = hydrateWorkspaceSnapshot(nextPath, nextId);
      if (hydrated) {
        state.switchingFromCache = true;
        state.loading = false;
      }
    }
    renderHeader();
    renderTabs();
    renderBody();
  }
  void refreshAll(false, { checkStatus: true });
});
window.orca.plugin.on('panel.event', (payload) => {
  if (payload && payload.event === 'task') {
    applyActivitySnapshot(payload.data);
    return;
  }
  if (payload && payload.event === 'agent') {
    const line = typeof payload.data === 'object' && payload.data
      ? JSON.stringify(payload.data)
      : String(payload.data ?? '');
    if (line) {
      state.agentLogs = [...state.agentLogs.slice(-149), line];
    }
    if (state.tab === 'sessions' && state.sessionTier === 'managed' && !isInteractiveFormActive()) {
      renderBody();
    }
    return;
  }
  markDirtyForMutation(payload && payload.data);
  if (payload && payload.data && payload.data.source === 'fs-watch') {
    ssePendingFromWatcher = true;
  }
  if (isInteractiveFormActive()) {
    state.sseRefreshPending = true;
    return;
  }
  state.sseRefreshPending = false;
  if (sseMutationTimer) clearTimeout(sseMutationTimer);
  sseMutationTimer = setTimeout(() => {
    sseMutationTimer = null;
    const fromWatcher = ssePendingFromWatcher;
    ssePendingFromWatcher = false;
    if (isInteractiveFormActive()) {
      state.sseRefreshPending = true;
      return;
    }
    const now = Date.now();
    if (!fromWatcher && now - state.lastLocalMutationAt < 1200 && state.lastRefreshFinishedAt >= state.lastLocalMutationAt) {
      return;
    }
    void refreshAll(false);
  }, 350);
});
  const btnWsSwitch = $('btn-ws-switch');
  const wsPickerBar = $('ws-picker-bar');
  const wsPickerSelect = $('ws-picker-select');
  const wsPickerInput = $('ws-picker-input');
  const wsPickerCancel = $('ws-picker-cancel');
  const wsPickerErr = $('ws-picker-err');
  const btnTheme = $('btn-theme');
  const btnSyncChat = $('btn-sync-chat');

  function syncWorkspacePickerOptions() {
    if (!wsPickerSelect) return;
    const list = (state.status && Array.isArray(state.status.workspaces) ? state.status.workspaces : null)
      || (state.overview && Array.isArray(state.overview.workspaces) ? state.overview.workspaces : []);
    const currentRoot = getCurrentWsPath();
    wsPickerSelect.innerHTML = list.map((ws) => {
      const root = ws && ws.root ? String(ws.root) : '';
      const name = ws && ws.name ? String(ws.name) : root;
      const selected = root && root === currentRoot ? ' selected' : '';
      return `<option value="${escapeHtml(root)}"${selected}>${escapeHtml(name)}</option>`;
    }).join('');
    wsPickerSelect.hidden = list.length <= 1;
    if (wsPickerInput && !wsPickerInput.value && currentRoot) {
      wsPickerInput.value = currentRoot;
    }
  }

  async function applyWorkspaceSelection(nextRoot) {
    const trimmed = String(nextRoot || '').trim();
    if (!trimmed) return;
    if (wsPickerErr) {
      wsPickerErr.hidden = true;
      wsPickerErr.textContent = '';
    }
    try {
      if (window.evolveStudioHost && typeof window.evolveStudioHost.selectWorkspace === 'function') {
        await window.evolveStudioHost.selectWorkspace(trimmed);
      } else {
        await window.orca.plugin.request('panel.reconnect', { root: trimmed });
      }
      if (wsPickerBar) wsPickerBar.hidden = true;
    } catch (err) {
      if (wsPickerErr) {
        wsPickerErr.textContent = err instanceof Error ? err.message : String(err);
        wsPickerErr.hidden = false;
      }
    }
  }

  if (btnWsSwitch && wsPickerBar) {
    btnWsSwitch.addEventListener('click', () => {
      const opening = wsPickerBar.hidden;
      wsPickerBar.hidden = !opening;
      if (opening) {
        syncWorkspacePickerOptions();
        if (wsPickerInput) {
          wsPickerInput.value = getCurrentWsPath();
          wsPickerInput.focus();
          wsPickerInput.select();
        }
      }
    });
  }
  if (wsPickerSelect) {
    wsPickerSelect.addEventListener('change', () => {
      if (wsPickerSelect.value) void applyWorkspaceSelection(wsPickerSelect.value);
    });
  }
  if (wsPickerBar) {
    wsPickerBar.addEventListener('submit', (evt) => {
      evt.preventDefault();
      if (wsPickerInput) void applyWorkspaceSelection(wsPickerInput.value);
    });
  }
  if (wsPickerCancel && wsPickerBar) {
    wsPickerCancel.addEventListener('click', () => {
      wsPickerBar.hidden = true;
      if (wsPickerErr) wsPickerErr.hidden = true;
    });
  }
  if (btnTheme && window.evolveStudioHost && typeof window.evolveStudioHost.toggleTheme === 'function') {
    const syncThemeBtn = (t) => {
      btnTheme.textContent = t === 'light' ? '☀' : '☾';
      btnTheme.dataset.tip = t === 'light'
        ? tr('当前浅色主题，点击切换暗色', 'Light theme active — click to switch to dark')
        : tr('当前暗色主题，点击切换浅色', 'Dark theme active — click to switch to light');
    };
    syncThemeBtn(window.evolveStudioHost.getTheme());
    window.evolveStudioHost.onThemeChange(syncThemeBtn);
    btnTheme.addEventListener('click', () => {
      syncThemeBtn(window.evolveStudioHost.toggleTheme());
    });
  }
  if (btnSyncChat && window.evolveStudioHost) {
    const syncChatBtnVisibility = () => {
      btnSyncChat.hidden = !window.evolveStudioHost.hasHostMessaging();
    };
    syncChatBtnVisibility();
    setTimeout(syncChatBtnVisibility, 600);
    btnSyncChat.addEventListener('click', () => {
      const wsPath = getCurrentWsPath() || 'workspace';
      const c = (state.overview && state.overview.counts) || {};
      const summary = `Evolve Studio Workspace: ${wsPath} (Tab: ${state.tab}, Pending Changes: ${c.pendingChanges || 0}, Open Conflicts: ${c.openConflicts || 0}, Open Reminders: ${c.openReminders || 0})`;
      void window.evolveStudioHost.sendChatContext(summary).then((ok) => {
        if (!ok) return;
        state.notice = {
          tone: 'ok',
          title: tr('已同步工作区摘要至宿主对话上下文', 'Workspace summary synced to host conversation'),
          detail: wsPath,
        };
        renderBody();
      });
    });
  }

window.orca.plugin.on('panel.command', (payload) => {
  const cmd = payload && payload.command;
  if (cmd === 'quick-search') {
    openCommandBar();
  } else if (cmd === 'focus-triage') {
    state.tab = 'triage';
    renderTabs();
    void refreshAll();
  } else if (cmd === 'switch-tab' && payload && payload.tab) {
    const valid = TABS.some((t) => t.id === payload.tab);
    state.tab = valid ? payload.tab : 'triage';
    renderTabs();
    void loadActiveTab({ force: false });
  } else if (cmd === 'open-session') {
    state.tab = 'sessions';
    if (payload.tier && ['workflow', 'managed', 'host'].includes(payload.tier)) {
      state.sessionTier = payload.tier;
    }
    renderTabs();
    void loadActiveTab({ force: true });
  } else if (cmd === 'refresh') {
    void refreshAll(true, { checkStatus: true, manual: true });
  } else if (cmd === 'open-kb' && payload && payload.id) {
    void openKbItem({ id: payload.id, scope: payload.scope || state.kbScope });
  }
});

applyStaticI18n();
(async () => {
  try {
    const hasSettings = Boolean(window.orca && window.orca.settings && typeof window.orca.settings.get === 'function');
    const hasStorage = Boolean(window.orca && window.orca.storage && typeof window.orca.storage.get === 'function');
    const [
      settingLang,
      storedLang,
      settingReaderMode,
      storedReaderMode,
      settingAutoFollow,
      savedLayout,
      savedTriageLayout,
      savedTriageCollapsed,
      savedTelemetryLayout,
      savedTelemetryCollapsed,
      savedDoctorLayout,
      savedSnapshots,
      savedAgentLaunchPref,
    ] = await Promise.all([
      hasSettings ? window.orca.settings.get('language').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('uiLanguage').catch(() => null) : Promise.resolve(null),
      hasSettings ? window.orca.settings.get('readerMode').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('readerMode').catch(() => null) : Promise.resolve(null),
      hasSettings ? window.orca.settings.get('autoFollowWorkspace').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('codeGraphLayout').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('triageLayout').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('triageCollapsed').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('telemetryLayout').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('telemetryCollapsed').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('doctorLayout').catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get(SNAPSHOT_STORAGE_KEY).catch(() => null) : Promise.resolve(null),
      hasStorage ? window.orca.storage.get('orcaAgentLaunchPref').catch(() => null) : Promise.resolve(null),
    ]);

    state.autoFollowWorkspace = settingAutoFollow !== false;
    if (hasSettings && typeof window.orca.settings.onDidChange === 'function') {
      try {
        window.orca.settings.onDidChange((change) => {
          if (change && change.key === 'autoFollowWorkspace') {
            state.autoFollowWorkspace = change.newValue !== false;
          }
        });
      } catch {}
    }

    let savedLang = settingLang;
    if ((!savedLang || savedLang === 'auto') && (storedLang === 'zh-CN' || storedLang === 'en' || storedLang === 'auto')) {
      savedLang = storedLang;
    }
    if (savedLang === 'zh-CN' || savedLang === 'en' || savedLang === 'auto') {
      state.langPref = savedLang;
      state.lang = resolveUiLang(savedLang);
      applyStaticI18n();
      renderTabs();
    }
    const savedReaderMode = settingReaderMode === 'editor' || settingReaderMode === 'modal'
      ? settingReaderMode
      : (storedReaderMode === 'editor' || storedReaderMode === 'modal' ? storedReaderMode : 'editor');
    state.readerMode = resolveReaderMode(savedReaderMode);

    if (savedLayout && typeof savedLayout === 'object' && !Array.isArray(savedLayout)) {
      state.codeLayout = normalizeModuleLayout(savedLayout, CODE_MODULE_DEFAULTS);
      if (state.tab === 'codegraph' && state.codeOverview) renderBody();
    }

    if (savedTriageLayout || savedTriageCollapsed) {
      state.triageLayout = normalizeModuleLayout(savedTriageLayout, TRIAGE_MODULE_DEFAULTS, savedTriageCollapsed);
      if (state.tab === 'triage' && state.data.triage) renderBody();
    }

    if (savedTelemetryLayout || savedTelemetryCollapsed) {
      state.telemetryLayout = normalizeModuleLayout(savedTelemetryLayout, TELEMETRY_MODULE_DEFAULTS, savedTelemetryCollapsed);
      if (state.tab === 'telemetry' && state.data.telemetry) renderBody();
    }

    if (savedDoctorLayout && typeof savedDoctorLayout === 'object' && !Array.isArray(savedDoctorLayout)) {
      state.doctorLayout = normalizeModuleLayout(savedDoctorLayout, DOCTOR_MODULE_DEFAULTS);
      if (state.tab === 'doctor' && state.data.doctor) renderBody();
    }

    await hydrateAgentLaunchPrefFromStores(savedAgentLaunchPref);

    if (savedSnapshots && typeof savedSnapshots === 'object' && !Array.isArray(savedSnapshots)) {
      persistedSnapshots = savedSnapshots;
      for (const [p, entry] of Object.entries(savedSnapshots)) {
        if (entry && typeof entry.workspaceId === 'string' && entry.workspaceId) {
          workspaceIdToPath.set(entry.workspaceId, p);
        }
      }
      const wsPath = getCurrentWsPath();
      const wsId = getCurrentWsId();
      if ((wsPath || wsId) && !state.data[state.tab] && hydrateWorkspaceSnapshot(wsPath, wsId)) {
        renderTabs();
        renderBody();
      }
    }
  } catch {}
})();
void refreshAll(false, { checkStatus: true });
