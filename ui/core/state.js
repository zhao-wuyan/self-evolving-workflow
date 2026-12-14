const CODE_MODULE_DEFAULTS = ['summary', 'deps', 'hubs'];
const TRIAGE_MODULE_DEFAULTS = ['unharvested', 'closeouts', 'candidates', 'changes', 'appliedChanges', 'conflicts', 'reminders', 'hookJobs'];
const TELEMETRY_MODULE_DEFAULTS = ['overview', 'consolidate', 'queries', 'lint', 'graph', 'export'];
const DOCTOR_MODULE_DEFAULTS = ['connection', 'features', 'storage', 'model', 'hooks', 'backlog', 'exporters', 'rawJson', 'skillAssets', 'skillLinks', 'skillValidate'];

const state = {
  langPref: 'auto',
  lang: resolveUiLang('auto'),
  readerMode: 'editor',
  status: null,
  overview: null,
  tab: 'triage',
  data: {},
  triageFilter: 'all',
  closeoutFilter: 'pending',
  candidateFilter: 'pending',
  hookJobFilter: 'pending',
  wikiChanges: [],
  codeQuery: '',
  codeOverview: null,
  codeLayout: { order: [...CODE_MODULE_DEFAULTS], collapsed: {} },
  codeDepth: 1,
  codePathFilter: '',
  codeGroupByFile: true,
  codeSelected: null,
  codeBreadcrumbs: [],
  telemetryScope: 'local',
  telemetrySince: '',
  telemetryGraphFilter: 'all',
  telemetryShowResolvedConflicts: false,
  consolidateMode: 'auto',
  consolidateForceFold: false,
  exportResult: null,
  sessionTier: 'workflow',
  sessionAllProjects: false,
  wfDetail: null,
  wfDetailCache: {},
  wfSelectedStepId: null,
  wfArtifactsExpanded: {},
  wfProgressExpanded: {},
  wfExecProgress: null,
  wfArtifact: null,
  managedDetailId: null,
  agentLogs: [],
  doctorSection: 'env',
  modelFormOpen: false,
  llmProbeResult: null,
  skillStatus: null,
  skillLinks: null,
  skillValidate: null,
  skillLearnings: null,
  skillLearningsCache: {},
  skillCachedFlags: { status: false, links: false, validate: false },
  skillLoading: false,
  skillError: null,
  skillUpdateConfirm: false,
  skillUpdateResult: null,
  tabDirty: { triage: true, kb: true, telemetry: true, sessions: true, codegraph: true, doctor: true },
  hostQuery: '',
  hostFilter: '',
  hostSignalsOnly: false,
  hostRegex: false,
  hostIncludeTools: false,
  hostPage: 1,
  hostSearchResults: null,
  hostDetail: null,
  workspaceTerminals: [],
  workspaceTerminalsLoaded: false,
  workspaceTerminalsAvailable: true,
  workspaceTerminalsLoading: false,
  workspaceTerminalsError: null,
  kbQuery: '',
  kbSearchMode: 'merged',
  kbScope: 'local',
  kbStorage: 'all',
  kbKind: 'all',
  kbStatus: 'active',
  kbTier: 'top',
  kbTopic: '',
  kbTopicDropdownOpen: false,
  kbTopicFilter: '',
  kbWithinFuzzyId: '',
  kbWithinFuzzyLabel: '',
  kbExpandFuzzy: false,
  kbTopics: null,
  kbTopicsScope: '',
  kbPage: 1,
  kbPagination: null,
  kbContextSummary: null,
  kbSearchBackend: null,
  kbDetail: null,
  kbFormMode: null,
  kbWikiDraft: null,
  kbStagedChange: null,
  cmdBar: { open: false, query: '', loading: false, activeIndex: 0, kbHits: [], kbBackend: null, codeHits: [], error: null },
  activity: { open: false, tasks: [], externalLocks: [], modelContext: null, expandedId: null, watched: {} },
  artifactModal: {
    open: false,
    loading: false,
    error: null,
    sessionId: '',
    id: '',
    title: '',
    meta: '',
    storage: '',
    kbId: '',
    kbScope: 'local',
    text: '',
    truncated: false,
    targetLang: '',
    view: 'original',
    rawMode: false,
    forceMarkdown: false,
    translating: false,
    translateError: null,
    translations: {},
    copied: false,
    history: [],
  },
  conflictView: {
    groupByTarget: true,
    relationFilter: 'all',
    collapsedGroups: {},
    confirmBatchKey: null,
    batchBusy: false,
    batchProgress: '',
  },
  conflictItemCache: {},
  agentLaunch: {
    open: false,
    title: '',
    scopeLabel: '',
    scopeOptions: [],
    promptBuilder: null,
    promptDirty: false,
    prompt: '',
    agentsLoading: false,
    agentsLoaded: false,
    agentsAvailable: true,
    agentsError: null,
    agents: [],
    selectedAgent: '',
    modelsCache: {},
    selectedModel: '',
    selectedEffort: '',
    modelDropdownOpen: false,
    modelFilter: '',
    modelActiveIndex: -1,
    modelByAgent: {},
    prefLoaded: false,
    surface: 'auto',
    focus: true,
    promptExpanded: false,
    launching: false,
    launchError: null,
    copiedFeedback: false,
  },
  loading: false,
  switchingWorkspace: false,
  switchingFromCache: false,
  autoFollowWorkspace: true,
  refreshing: false,
  refreshFeedback: '',
  error: null,
  notice: null,
  runningKey: null,
  triageOpen: { diffId: null, publishKey: null, routeKey: null, conflictId: null },
  triageLayout: { order: [...TRIAGE_MODULE_DEFAULTS], collapsed: {} },
  telemetryLayout: { order: [...TELEMETRY_MODULE_DEFAULTS], collapsed: {} },
  doctorLayout: { order: [...DOCTOR_MODULE_DEFAULTS], collapsed: { rawJson: true } },
  sseRefreshPending: false,
  lastRefreshFinishedAt: 0,
  lastLocalMutationAt: 0,
  exportersLoaded: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function helpIcon(tipText) {
  return `<button type="button" class="help-tip" aria-label="${escapeHtml(tipText)}" data-tip="${escapeHtml(tipText)}">?</button>`;
}

const EPISODIC_MEMORY_TYPES = ['work_fact', 'verified_fix', 'work_method', 'decision', 'error', 'correction', 'preference'];

function isJobDismissed(job) {
  return Boolean(job && job.state === 'dismissed');
}

function isJobDone(job) {
  return Boolean(job && (job.state === 'done' || job.state === 'completed' || job.state === 'dismissed'));
}

function isHarvestCandidateDismissed(cand) {
  const rs = cand && cand.route_state;
  return Boolean(rs && String(rs.status || '').toLowerCase() === 'dismissed');
}

function isHarvestCandidatePending(cand) {
  const rs = cand && cand.route_state;
  if (!rs || !rs.route) return true;
  const st = String(rs.status || '').toLowerCase();
  return st === 'rolled_back' || st === 'pending' || st === 'open';
}

function resolveTelemetrySinceIso(since) {
  if (since === '7d') return new Date(Date.now() - 7 * 86400_000).toISOString();
  if (since === '30d') return new Date(Date.now() - 30 * 86400_000).toISOString();
  return undefined;
}

function formatTelemetrySinceLabel(since) {
  if (since === '7d') return tr('近 7 天', 'Last 7d');
  if (since === '30d') return tr('近 30 天', 'Last 30d');
  return tr('全部时间', 'All time');
}

function getPrimarySkillTarget(skillStatus) {
  const targets = Array.isArray(skillStatus && skillStatus.targets) ? skillStatus.targets : [];
  return targets.find((t) => t && t.host === 'evolve') || targets[0] || null;
}

const tooltipEl = $('floating-tooltip');
let activeTooltipTarget = null;
let tooltipHoverTimer = null;
function cancelTooltipTimer() {
  if (tooltipHoverTimer) {
    clearTimeout(tooltipHoverTimer);
    tooltipHoverTimer = null;
  }
}
function isTooltipSuppressedFor(target) {
  if (!target) return true;
  if (target.classList && target.classList.contains('open')) return true;
  if (typeof target.getAttribute === 'function' && target.getAttribute('aria-expanded') === 'true') return true;
  return false;
}
function showTooltip(target) {
  cancelTooltipTimer();
  const text = target && target.dataset && target.dataset.tip;
  if (!text || isTooltipSuppressedFor(target)) return;
  activeTooltipTarget = target;
  tooltipEl.textContent = text;
  tooltipEl.hidden = false;
  tooltipEl.classList.remove('open');
  const rect = target.getBoundingClientRect();
  const tipRect = tooltipEl.getBoundingClientRect();
  const pad = 8;
  let left = rect.left + rect.width / 2 - tipRect.width / 2;
  left = Math.max(pad, Math.min(window.innerWidth - tipRect.width - pad, left));
  let top = rect.bottom + 6;
  if (top + tipRect.height > window.innerHeight - pad) {
    top = Math.max(pad, rect.top - tipRect.height - 6);
  }
  tooltipEl.style.left = `${Math.round(left)}px`;
  tooltipEl.style.top = `${Math.round(top)}px`;
  requestAnimationFrame(() => tooltipEl.classList.add('open'));
}

function hideTooltip() {
  cancelTooltipTimer();
  activeTooltipTarget = null;
  tooltipEl.classList.remove('open');
  tooltipEl.hidden = true;
}

document.addEventListener('pointerover', (e) => {
  if (e.pointerType === 'touch') return;
  const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (!target || isTooltipSuppressedFor(target)) return;
  if (target === activeTooltipTarget && !tooltipEl.hidden) return;
  cancelTooltipTimer();
  tooltipHoverTimer = setTimeout(() => {
    tooltipHoverTimer = null;
    if (target.isConnected && !isTooltipSuppressedFor(target)) {
      showTooltip(target);
    }
  }, 180);
});
document.addEventListener('pointerout', (e) => {
  if (e.pointerType === 'touch') return;
  const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (target && (!e.relatedTarget || !target.contains(e.relatedTarget))) hideTooltip();
});
document.addEventListener('pointerdown', (e) => {
  const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (target && target.classList && target.classList.contains('help-tip')) return;
  hideTooltip();
}, true);
document.addEventListener('click', (e) => {
  const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (target && target.classList && target.classList.contains('help-tip')) {
    e.preventDefault();
    e.stopPropagation();
    if (activeTooltipTarget === target && !tooltipEl.hidden) {
      hideTooltip();
    } else {
      showTooltip(target);
    }
    return;
  }
  if (!tooltipEl.hidden && (!e.target || !tooltipEl.contains(e.target))) {
    hideTooltip();
  }
});
document.addEventListener('focusin', (e) => {
  const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (target && target.matches(':focus-visible')) showTooltip(target);
});
document.addEventListener('focusout', (e) => {
  const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (target) hideTooltip();
});
window.addEventListener('scroll', hideTooltip, true);

function applyStaticI18n() {
  document.documentElement.lang = state.lang;
  const btnCmdk = $('btn-cmdk');
  if (btnCmdk) {
    btnCmdk.removeAttribute('title');
    btnCmdk.dataset.tip = tr('跨源统一检索知识库、代码图谱与快捷 Skill（Cmd/Ctrl+K）', 'Quick Search across KB, CodeGraph, and Skills (Cmd/Ctrl+K)');
    const touchLbl = btnCmdk.querySelector('.touch-search-label');
    if (touchLbl) touchLbl.textContent = tr('搜索', 'Search');
  }
  const btnRefresh = $('btn-refresh');
  if (btnRefresh) {
    btnRefresh.dataset.tip = tr('跳过缓存强制刷新当前工作区的全部面板数据', 'Bypass cache and force-refresh all panel data for this workspace');
  }
  if (typeof renderRefreshButton === 'function') {
    renderRefreshButton();
  } else {
    const btnRefresh = $('btn-refresh');
    if (btnRefresh) btnRefresh.textContent = tr('刷新', 'Refresh');
  }
  const actTitle = $('activity-title');
  if (actTitle) actTitle.textContent = tr('后台任务与执行日志', 'Background Tasks & Logs');
  const actRefresh = $('activity-refresh');
  if (actRefresh) actRefresh.textContent = tr('刷新', 'Refresh');
  const actClear = $('activity-clear');
  if (actClear) actClear.textContent = tr('清空历史', 'Clear');
  if (typeof renderActivityButton === 'function') renderActivityButton();
  if (state.activity && state.activity.open && typeof renderActivityDrawer === 'function') renderActivityDrawer();
  const cmdInput = $('cmd-input');
  if (cmdInput) {
    cmdInput.placeholder = tr(
      '搜索 Wiki、代码图谱或快捷 Skill 动作… (↑↓选择 · Enter执行 · Esc关闭)',
      'Search Wiki, CodeGraph, or quick Skill actions… (↑↓ select · Enter run · Esc close)',
    );
  }
}

async function setUiLanguage(pref) {
  const normalized = pref === 'zh-CN' || pref === 'en' ? pref : 'auto';
  state.langPref = normalized;
  state.lang = resolveUiLang(normalized);
  applyStaticI18n();
  renderHeader();
  renderTabs();
  renderBody();
  try {
    if (window.orca && window.orca.settings && typeof window.orca.settings.set === 'function') {
      await window.orca.settings.set('language', normalized);
    }
  } catch {}
  try {
    if (window.orca && window.orca.storage && typeof window.orca.storage.set === 'function') {
      await window.orca.storage.set('uiLanguage', normalized);
    }
  } catch {}
}

function resolveReaderMode(pref) {
  return pref === 'modal' ? 'modal' : 'editor';
}

async function setReaderMode(pref) {
  const normalized = resolveReaderMode(pref);
  state.readerMode = normalized;
  renderBody();
  try {
    if (window.orca && window.orca.settings && typeof window.orca.settings.set === 'function') {
      await window.orca.settings.set('readerMode', normalized);
    }
  } catch {}
  try {
    if (window.orca && window.orca.storage && typeof window.orca.storage.set === 'function') {
      await window.orca.storage.set('readerMode', normalized);
    }
  } catch {}
}
