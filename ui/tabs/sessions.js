function sessionStatusRank(item) {
  if (!item || typeof item !== 'object') return 4;
  const st = String(item.status || '').toLowerCase();
  if (item.pending_decision || st === 'blocked' || st === 'waiting' || st === 'needs_decision') return 0;
  if (st === 'running' || st === 'open' || st === 'active' || st === 'in_progress') return 1;
  if (st === 'failed' || st === 'error') return 2;
  if (st === 'completed' || st === 'done' || st === 'closed' || st === 'cancelled' || st === 'aborted') return 4;
  return 3;
}

function sessionTimestampMs(item) {
  if (!item || typeof item !== 'object') return 0;
  const raw = item.updated_at || item.updatedAt || item.last_activity_at || item.lastActivityAt || item.completed_at || item.completedAt || item.created_at || item.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function sortSessionsByPriority(list) {
  if (!Array.isArray(list) || list.length <= 1) return Array.isArray(list) ? list : [];
  return list
    .map((item, idx) => ({ item, idx, rank: sessionStatusRank(item), ts: sessionTimestampMs(item) }))
    .sort((a, b) => (a.rank - b.rank) || (b.ts - a.ts) || (a.idx - b.idx))
    .map((x) => x.item);
}

let artifactModalSeq = 0;
let artifactCopyTimer = null;
let wfProgressSeq = 0;
let wfDetailSeq = 0;

function invalidateWorkflowDetailRequests() {
  wfDetailSeq += 1;
  wfProgressSeq += 1;
}

function matchesSessionWorkspace(reqPath, reqId) {
  if (typeof isSameWorkspaceRef === 'function') return isSameWorkspaceRef(reqPath, reqId);
  const curPath = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
  return curPath === reqPath;
}

function workflowProgressFingerprint(prog) {
  if (!prog || typeof prog !== 'object') return '';
  try {
    const { scannedAt, ...rest } = prog;
    return JSON.stringify(rest);
  } catch {
    return '';
  }
}

async function loadWorkflowDetail(id, opts = {}) {
  if (!id) return;
  const silent = Boolean(opts && opts.silent);
  const forceProgress = Boolean(opts && opts.forceProgress);
  const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
  const reqWsId = typeof getCurrentWsId === 'function' ? getCurrentWsId() : '';
  const cached = (state.wfDetailCache && state.wfDetailCache[id])
    || (state.wfDetail && state.wfDetail.id === id && state.wfDetail.data ? state.wfDetail.data : null);
  if (silent && !forceProgress && !cached && state.wfDetail && state.wfDetail.id === id && state.wfDetail.loading) {
    return;
  }
  const seq = ++wfDetailSeq;
  const prevSerialized = cached ? (() => { try { return JSON.stringify(cached); } catch { return ''; } })() : '';

  if (cached) {
    const wasAlreadyShowing = Boolean(state.wfDetail && state.wfDetail.id === id && !state.wfDetail.loading && state.wfDetail.data);
    state.wfDetail = { loading: false, error: null, id, data: cached };
    if (!state.wfSelectedStepId && Array.isArray(cached.steps) && cached.steps.length) {
      const focusStep = cached.steps.find((st) => st.status === 'running') || cached.steps[cached.steps.length - 1];
      state.wfSelectedStepId = focusStep ? focusStep.id : null;
    }
    if (!silent && !wasAlreadyShowing) {
      renderBody();
    }
  } else if (!silent || (state.wfDetail && state.wfDetail.id === id && !state.wfDetail.data)) {
    if (!silent) {
      state.wfArtifact = null;
      state.wfSelectedStepId = null;
      state.wfExecProgress = null;
    }
    state.wfDetail = { loading: true, error: null, id, data: null };
    if (!silent) renderBody();
  }

  let changed = !cached;
  try {
    const data = await api('GET', '/api/v1/sessions/workflow', {
      query: { id },
      ...(forceProgress ? { bypassCache: true } : {}),
    });
    if (seq !== wfDetailSeq || !matchesSessionWorkspace(reqWs, reqWsId) || !state.wfDetail || state.wfDetail.id !== id) return;
    const nextSerialized = (() => { try { return JSON.stringify(data); } catch { return ''; } })();
    changed = !prevSerialized || !nextSerialized || prevSerialized !== nextSerialized || Boolean(state.wfDetail.loading);
    if (!state.wfDetailCache || typeof state.wfDetailCache !== 'object') state.wfDetailCache = {};
    state.wfDetailCache[id] = data;
    const cacheKeys = Object.keys(state.wfDetailCache);
    if (cacheKeys.length > 10) {
      delete state.wfDetailCache[cacheKeys[0]];
    }
    state.wfDetail = { loading: false, error: null, id, data };
    if (data && Array.isArray(data.steps) && data.steps.length) {
      const keepExisting = state.wfSelectedStepId && data.steps.some((st) => st.id === state.wfSelectedStepId);
      if (!keepExisting) {
        const focusStep = data.steps.find((st) => st.status === 'running') || data.steps[data.steps.length - 1];
        state.wfSelectedStepId = focusStep ? focusStep.id : null;
        changed = true;
      }
    }
    void loadWorkflowExecutionProgress(data, true, { silent: Boolean(cached) });
  } catch (err) {
    if (seq !== wfDetailSeq || !matchesSessionWorkspace(reqWs, reqWsId) || !state.wfDetail || state.wfDetail.id !== id) return;
    if (!cached) {
      state.wfDetail = { loading: false, error: err instanceof Error ? err.message : String(err), id, data: null };
      changed = true;
    }
  }
  if (changed) renderBody();
}

function resolveWorkflowProgressRuns(s) {
  if (!s || typeof s !== 'object') {
    return { planRunId: '', planRunIds: [], executeRun: null, executeRunIds: [], executeRuns: [] };
  }
  const steps = Array.isArray(s.steps) ? s.steps : [];
  const runs = Array.isArray(s.runs) ? s.runs : [];
  const planRunIds = [];
  const executeRuns = [];
  const execRunObjs = [];
  const seenPlanIds = new Set();
  const seenExecIds = new Set();
  let lastPlanRunId = '';

  for (const st of steps) {
    if (!st || !st.id) continue;
    const stepKey = String(st.command || st.id || '');
    const stRuns = runs.filter((r) => r && String(r.step_id || '') === String(st.id));
    if (/plan/i.test(stepKey)) {
      for (const r of stRuns) {
        const rid = r && r.id ? String(r.id) : '';
        if (!rid) continue;
        lastPlanRunId = rid;
        if (!seenPlanIds.has(rid)) {
          seenPlanIds.add(rid);
          planRunIds.push(rid);
        }
      }
    } else if (/execute/i.test(stepKey)) {
      for (const r of stRuns) {
        const rid = r && r.id ? String(r.id) : '';
        if (!rid || seenExecIds.has(rid)) continue;
        seenExecIds.add(rid);
        execRunObjs.push(r);
        executeRuns.push({
          runId: rid,
          stepId: String(st.id),
          ...(lastPlanRunId ? { planRunId: lastPlanRunId } : {}),
          ...(r.status ? { status: String(r.status) } : {}),
          ...(r.started_at ? { startedAt: String(r.started_at) } : {}),
        });
      }
    }
  }

  const latestPlanRunId = planRunIds.length ? planRunIds[planRunIds.length - 1] : '';
  const activeExecRun = execRunObjs.find((r) => r.status === 'running' || r.status === 'blocked')
    || (execRunObjs.length ? execRunObjs[execRunObjs.length - 1] : null);
  return {
    planRunId: latestPlanRunId,
    planRunIds,
    executeRun: activeExecRun || null,
    executeRunIds: executeRuns.map((e) => e.runId),
    executeRuns,
  };
}

async function loadWorkflowExecutionProgress(wfData, force = false, opts = {}) {
  if (!wfData || !wfData.id) return;
  if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') return;
  const silent = Boolean(opts && opts.silent);
  const sessionId = String(wfData.id);
  const { planRunId, planRunIds, executeRun, executeRunIds, executeRuns } = resolveWorkflowProgressRuns(wfData);
  const executeRunId = executeRun && executeRun.id ? String(executeRun.id) : '';
  const runIdsKey = (planRunIds.length || executeRuns.length)
    ? `${planRunIds.join(',')}|${executeRuns.map((e) => `${e.runId}:${e.status || ''}`).join(',')}`
    : executeRunId;
  if (!planRunId && !executeRunId) {
    if (state.wfExecProgress && state.wfExecProgress.sessionId === sessionId) {
      state.wfExecProgress = null;
    }
    return;
  }
  const existing = state.wfExecProgress;
  const sameRunSet = Boolean(existing && existing.sessionId === sessionId && existing.runId === executeRunId && (!existing.runIdsKey || existing.runIdsKey === runIdsKey));
  if (!force && sameRunSet && existing.loading) {
    return;
  }
  const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
  const reqWsId = typeof getCurrentWsId === 'function' ? getCurrentWsId() : '';
  const seq = ++wfProgressSeq;
  const keepExistingData = sameRunSet ? existing.data : null;
  const prevFp = keepExistingData ? workflowProgressFingerprint(keepExistingData) : '';
  const showLoadingFlag = !silent || !keepExistingData;
  state.wfExecProgress = {
    sessionId,
    runId: executeRunId,
    runIdsKey,
    loading: showLoadingFlag,
    error: null,
    data: keepExistingData,
  };
  if (showLoadingFlag) renderBody();
  let changed = showLoadingFlag;
  try {
    const payload = { sessionId };
    if (planRunId) payload.planRunId = planRunId;
    if (planRunIds.length) payload.planRunIds = planRunIds;
    if (executeRunId) payload.executeRunId = executeRunId;
    if (executeRunIds.length) payload.executeRunIds = executeRunIds;
    if (executeRuns.length) payload.executeRuns = executeRuns;
    if (executeRun && executeRun.status) payload.executeRunStatus = String(executeRun.status);
    if (executeRun && executeRun.started_at) payload.executeStartedAt = String(executeRun.started_at);
    const data = await window.orca.plugin.request('panel.getWorkflowExecutionProgress', payload, { timeoutMs: 12000 });
    if (
      seq !== wfProgressSeq
      || !matchesSessionWorkspace(reqWs, reqWsId)
      || !state.wfDetail
      || state.wfDetail.id !== sessionId
    ) return;
    const nextData = data && typeof data === 'object' ? data : null;
    const nextFp = nextData ? workflowProgressFingerprint(nextData) : '';
    changed = showLoadingFlag || !prevFp || prevFp !== nextFp;
    state.wfExecProgress = {
      sessionId,
      runId: executeRunId,
      runIdsKey,
      loading: false,
      error: null,
      data: nextData,
    };
  } catch (err) {
    if (
      seq !== wfProgressSeq
      || !matchesSessionWorkspace(reqWs, reqWsId)
      || !state.wfDetail
      || state.wfDetail.id !== sessionId
    ) return;
    state.wfExecProgress = {
      sessionId,
      runId: executeRunId,
      runIdsKey,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
      data: keepExistingData,
    };
    changed = showLoadingFlag;
  }
  if (changed) renderBody();
}

function getDefaultArtifactTargetLang() {
  return state.lang === 'en' ? 'en' : 'zh-CN';
}

function artifactLangShortLabel(code) {
  if (code === 'zh-CN') return state.lang === 'en' ? 'Chinese' : '中文';
  if (code === 'en') return state.lang === 'en' ? 'English' : '英文';
  if (code === 'ja') return state.lang === 'en' ? 'Japanese' : '日文';
  if (code === 'ko') return state.lang === 'en' ? 'Korean' : '韩文';
  return code;
}

function renderArtifactModal() {
  const backdrop = $('artifact-backdrop');
  if (!backdrop) return;
  const m = state.artifactModal;
  if (!m || !m.open) {
    backdrop.hidden = true;
    return;
  }
  backdrop.hidden = false;
  const targetLang = m.targetLang || getDefaultArtifactTargetLang();
  m.targetLang = targetLang;
  const cachedTrans = (m.translations && m.translations[targetLang]) || null;
  const showingTranslated = m.view === 'translated' && Boolean(cachedTrans && cachedTrans.text);

  const titleEl = $('artifact-modal-title');
  const metaEl = $('artifact-modal-meta');
  const backBtn = $('artifact-back-btn');
  const langSel = $('artifact-target-lang');
  const transBtn = $('artifact-translate-btn');
  const transLabel = $('artifact-translate-label');
  const toggleBtn = $('artifact-toggle-view');
  const rawBtn = $('artifact-toggle-raw');
  const copyBtn = $('artifact-copy-btn');
  const openEditorBtn = $('artifact-open-editor-btn');
  const bannerEl = $('artifact-modal-banner');
  const bodyEl = $('artifact-modal-body');
  const displayText = showingTranslated && cachedTrans ? cachedTrans.text : (m.text || '');
  const isMd = Boolean(!m.loading && !m.error && displayText && (m.forceMarkdown || isMarkdownArtifact(m.title || m.id, m.meta, displayText)));
  const parsedJson = (!m.loading && !m.error && displayText && !isMd && typeof parseJsonArtifact === 'function')
    ? parseJsonArtifact(m.title || m.id, m.meta, displayText)
    : null;
  const isStructured = isMd || Boolean(parsedJson);
  const useMdRender = isMd && !m.rawMode;
  const useJsonRender = Boolean(parsedJson) && !m.rawMode;

  if (titleEl) titleEl.textContent = m.title || m.id || 'report.md';
  if (metaEl) metaEl.textContent = m.meta || '';
  if (backBtn) {
    const hist = Array.isArray(m.history) ? m.history : [];
    const prev = hist.length ? hist[hist.length - 1] : null;
    backBtn.hidden = !prev;
    if (prev) {
      const prevTitle = prev.title || prev.id || '';
      backBtn.dataset.tip = prevTitle
        ? tr(`返回上一篇：${prevTitle}`, `Back to: ${prevTitle}`)
        : tr('返回上一篇', 'Back');
    }
  }
  if (langSel) {
    if (langSel.value !== targetLang) langSel.value = targetLang;
    langSel.disabled = Boolean(m.loading || m.translating);
    if (typeof syncCustomSelect === 'function') syncCustomSelect(langSel);
  }
  if (transBtn && transLabel) {
    const langShort = artifactLangShortLabel(targetLang);
    transBtn.disabled = Boolean(m.loading || m.translating || !m.text);
    transBtn.dataset.tip = tr(
      `使用已配置的外部模型将内容只读翻译为${langShort}展示，绝不修改源文件`,
      `Read-only LLM translation into ${langShort} for display only; source file is never modified`,
    );
    if (m.translating) {
      transLabel.textContent = tr('翻译中…', 'Translating…');
    } else if (cachedTrans) {
      transLabel.textContent = tr(`已译(${langShort})`, `Translated (${langShort})`);
    } else {
      transLabel.textContent = tr(`译成${langShort}`, `To ${langShort}`);
    }
  }
  if (toggleBtn) {
    if (cachedTrans && !m.loading) {
      toggleBtn.hidden = false;
      toggleBtn.textContent = showingTranslated ? tr('看原文', 'Original') : tr('看译文', 'Translated');
    } else {
      toggleBtn.hidden = true;
    }
  }
  if (rawBtn) {
    if (isStructured && !m.loading) {
      rawBtn.hidden = false;
      rawBtn.textContent = m.rawMode
        ? (parsedJson ? tr('树形', 'Tree') : tr('渲染', 'Rendered'))
        : tr('源码', 'Raw');
      rawBtn.dataset.tip = m.rawMode
        ? (parsedJson ? tr('切换回可折叠 JSON 树视图', 'Switch back to collapsible JSON tree') : tr('切换回 Markdown 排版视图', 'Switch back to rendered Markdown view'))
        : tr('查看原始纯文本', 'Inspect raw source text');
    } else {
      rawBtn.hidden = true;
    }
  }
  if (copyBtn) {
    copyBtn.disabled = Boolean(m.loading || !m.text);
    copyBtn.textContent = m.copied ? tr('已复制', 'Copied') : tr('复制', 'Copy');
    copyBtn.dataset.tip = tr('复制当前显示的原文或译文内容', 'Copy the currently displayed text');
  }
  if (openEditorBtn) {
    openEditorBtn.hidden = true;
    openEditorBtn.disabled = Boolean(m.loading || !m.text);
  }
  if (bannerEl) {
    if (m.translateError) {
      bannerEl.hidden = false;
      bannerEl.className = 'artifact-modal-banner err';
      bannerEl.innerHTML = `<span>${escapeHtml(tr('翻译失败：', 'Translation failed: ') + m.translateError)}</span>`;
    } else if (showingTranslated && cachedTrans) {
      bannerEl.hidden = false;
      bannerEl.className = 'artifact-modal-banner';
      const modelTag = cachedTrans.model ? ` (${cachedTrans.model})` : '';
      const cacheTag = cachedTrans.cached ? tr(' · 命中缓存', ' · cached') : '';
      bannerEl.innerHTML = `<span>${escapeHtml(tr(
        `只读译文${modelTag}${cacheTag} · 仅用于展示，未修改源文件`,
        `Read-only translation${modelTag}${cacheTag} · Display only, source file untouched`,
      ))}</span>`;
    } else {
      bannerEl.hidden = true;
      bannerEl.innerHTML = '';
    }
  }
  if (bodyEl) {
    if (m.loading) {
      bodyEl.innerHTML = `<div class="muted">${tr('正在读取产物内容…', 'Loading artifact…')}</div>`;
    } else if (m.error) {
      bodyEl.innerHTML = `<div class="err-box">${escapeHtml(m.error)}</div>`;
    } else if (useMdRender) {
      const truncHtml = (!showingTranslated && m.truncated)
        ? `<div class="muted" style="margin-top:8px;font-size:11px;">${escapeHtml(tr('…（后端返回内容已截断）', '…(truncated by backend)'))}</div>`
        : '';
      bodyEl.innerHTML = `${renderArtifactMarkdown(displayText)}${truncHtml}`;
    } else if (useJsonRender && typeof renderJsonTree === 'function') {
      const truncHtml = (!showingTranslated && m.truncated)
        ? `<div class="muted" style="margin-top:8px;font-size:11px;">${escapeHtml(tr('…（后端返回内容已截断）', '…(truncated by backend)'))}</div>`
        : '';
      bodyEl.innerHTML = `${renderJsonTree(parsedJson.value)}${truncHtml}`;
    } else {
      const truncNote = (!showingTranslated && m.truncated)
        ? `\n${tr('…（后端返回内容已截断）', '…(truncated by backend)')}`
        : '';
      bodyEl.innerHTML = `<pre class="artifact-doc-text${showingTranslated ? ' is-translated' : ''}">${escapeHtml(displayText + truncNote)}</pre>`;
    }
  }
  if (typeof enhanceCustomSelects === 'function') {
    enhanceCustomSelects(backdrop);
  }
}

function closeArtifactModal() {
  artifactModalSeq += 1;
  if (artifactCopyTimer) {
    clearTimeout(artifactCopyTimer);
    artifactCopyTimer = null;
  }
  state.artifactModal = {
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
  };
  if (typeof hideTooltip === 'function') hideTooltip();
  renderArtifactModal();
}

function snapshotArtifactModalState(m) {
  if (!m || !m.open || m.loading) return null;
  return {
    sessionId: m.sessionId || '',
    runId: m.runId || '',
    artifactPath: m.artifactPath || '',
    artifactMap: Array.isArray(m.artifactMap) ? m.artifactMap : [],
    id: m.id || '',
    title: m.title || '',
    meta: m.meta || '',
    storage: m.storage || '',
    kbId: m.kbId || '',
    kbScope: m.kbScope || 'local',
    sourcePath: m.sourcePath || '',
    text: m.text || '',
    truncated: Boolean(m.truncated),
    targetLang: m.targetLang || '',
    view: m.view || 'original',
    rawMode: Boolean(m.rawMode),
    forceMarkdown: Boolean(m.forceMarkdown),
    translations: m.translations && typeof m.translations === 'object' ? m.translations : {},
  };
}

function goBackArtifactModal() {
  const m = state.artifactModal;
  if (!m || !m.open || !Array.isArray(m.history) || m.history.length === 0) return;
  artifactModalSeq += 1;
  if (artifactCopyTimer) {
    clearTimeout(artifactCopyTimer);
    artifactCopyTimer = null;
  }
  const nextHistory = m.history.slice(0, -1);
  const prev = m.history[m.history.length - 1];
  state.artifactModal = {
    open: true,
    loading: false,
    error: null,
    ...prev,
    translating: false,
    translateError: null,
    copied: false,
    history: nextHistory,
  };
  if (typeof hideTooltip === 'function') hideTooltip();
  renderArtifactModal();
}

function buildWorkflowArtifactRefs(wfData) {
  if (!wfData || typeof wfData !== 'object') return [];
  const raw = wfData.artifacts;
  const aliases = (wfData.aliases && typeof wfData.aliases === 'object') ? wfData.aliases : {};
  const aliasById = new Map();
  for (const [k, v] of Object.entries(aliases)) {
    if (v) aliasById.set(String(v), k);
  }
  const out = [];
  if (Array.isArray(raw)) {
    for (const a of raw) {
      if (!a || typeof a !== 'object') continue;
      const id = String(a.id || a.artifact_id || a.alias || '');
      const path = String(a.path || '');
      if (!id || !path) continue;
      const runId = String(a.run_id || a.runId || '');
      const label = runId ? `${runId} / ${path}` : (a.alias || path || id);
      out.push({ id, path, runId, label });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [artKey, a] of Object.entries(raw)) {
      if (!a || typeof a !== 'object') continue;
      const id = String(a.id || artKey);
      const path = String(a.path || '');
      if (!id || !path) continue;
      const runId = String(a.run_id || a.runId || '');
      const alias = aliasById.get(id);
      const label = runId ? `${runId} / ${path}` : (alias ? `${alias} (${path})` : path);
      out.push({ id, path, runId, label });
    }
  }
  return out;
}

async function openMarkdownInEditor(opts = {}) {
  const text = String(opts.text || '');
  if (!text) return false;
  if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') {
    return false;
  }
  try {
    const res = await window.orca.plugin.request('panel.openMarkdownPreview', {
      id: String(opts.id || opts.kbId || 'preview'),
      title: String(opts.title || opts.id || 'Evolve Reader'),
      meta: String(opts.meta || ''),
      text,
      rawMode: Boolean(opts.rawMode),
      storage: opts.storage === 'wiki' || opts.storage === 'memory' ? opts.storage : '',
      kbId: String(opts.kbId || ''),
      kbScope: String(opts.kbScope || 'local'),
      sourcePath: String(opts.sourcePath || ''),
      sessionId: String(opts.sessionId || ''),
      runId: String(opts.runId || ''),
      artifactPath: String(opts.artifactPath || ''),
      artifactMap: Array.isArray(opts.artifactMap) ? opts.artifactMap : [],
    }, { timeoutMs: 15000 });
    return Boolean(res && res.opened);
  } catch {
    return false;
  }
}

async function openMarkdownReader(opts = {}) {
  const mode = typeof resolveReaderMode === 'function' ? resolveReaderMode(state.readerMode) : (state.readerMode || 'editor');
  if (mode === 'editor' && !opts.forceModal) {
    const opened = await openMarkdownInEditor(opts);
    if (opened) return true;
  }
  openInlineTextModal(opts);
  return false;
}

function openInlineTextModal(opts = {}) {
  const text = String(opts.text || '');
  if (!text) return;
  artifactModalSeq += 1;
  if (artifactCopyTimer) {
    clearTimeout(artifactCopyTimer);
    artifactCopyTimer = null;
  }
  const defaultLang = (state.artifactModal && state.artifactModal.targetLang) || getDefaultArtifactTargetLang();
  state.artifactModal = {
    open: true,
    loading: false,
    error: null,
    sessionId: '',
    id: String(opts.id || 'document'),
    title: String(opts.title || opts.id || 'document'),
    meta: String(opts.meta || ''),
    storage: opts.storage === 'wiki' || opts.storage === 'memory' ? opts.storage : '',
    kbId: String(opts.kbId || ''),
    kbScope: String(opts.kbScope || 'local'),
    sourcePath: String(opts.sourcePath || ''),
    text,
    truncated: false,
    targetLang: defaultLang,
    view: 'original',
    rawMode: Boolean(opts.rawMode),
    forceMarkdown: Boolean(opts.forceMarkdown),
    translating: false,
    translateError: null,
    translations: {},
    copied: false,
    history: [],
  };
  if (typeof hideTooltip === 'function') hideTooltip();
  renderArtifactModal();
}

async function openArtifactModal(sessionId, artifactId, displayTitle, explicitRunId = '', opts = {}) {
  if (!sessionId || !artifactId) return;
  const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
  const seq = ++artifactModalSeq;
  const defaultLang = (state.artifactModal && state.artifactModal.targetLang) || getDefaultArtifactTargetLang();
  const wfData = state.wfDetail && state.wfDetail.id === sessionId ? state.wfDetail.data : null;
  const builtRefs = buildWorkflowArtifactRefs(wfData);
  const artifactMap = builtRefs.length
    ? builtRefs
    : ((state.artifactModal && Array.isArray(state.artifactModal.artifactMap)) ? state.artifactModal.artifactMap : []);
  let nextHistory = [];
  if (opts && opts.pushHistory && state.artifactModal && state.artifactModal.open) {
    const existing = Array.isArray(state.artifactModal.history) ? state.artifactModal.history : [];
    const snap = snapshotArtifactModalState(state.artifactModal);
    nextHistory = snap ? [...existing, snap] : existing;
  }
  const preferEditor = !(opts && opts.pushHistory)
    && (typeof resolveReaderMode === 'function' ? resolveReaderMode(state.readerMode) : (state.readerMode || 'editor')) === 'editor';
  if (!preferEditor) {
    state.artifactModal = {
      open: true,
      loading: true,
      error: null,
      sessionId,
      runId: String(explicitRunId || ''),
      artifactPath: '',
      artifactMap,
      id: artifactId,
      title: displayTitle || artifactId,
      meta: '',
      storage: '',
      kbId: '',
      kbScope: 'local',
      sourcePath: '',
      text: '',
      truncated: false,
      targetLang: defaultLang,
      view: 'original',
      rawMode: false,
      forceMarkdown: false,
      translating: false,
      translateError: null,
      translations: {},
      copied: false,
      history: nextHistory,
    };
    renderArtifactModal();
  }
  try {
    const cleanTargetRel = String(artifactId || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const isRunRelPath = /^(?:evidence|outputs|work)\//i.test(cleanTargetRel);
    const isRunScopedFile = isRunRelPath || cleanTargetRel === 'report.md' || cleanTargetRel === 'knowledge-reads.json';
    const matchedSealedByPath = isRunScopedFile
      ? artifactMap.find((a) => a && String(a.path || '').replace(/\\/g, '/').replace(/^\.\//, '') === cleanTargetRel && (!explicitRunId || a.runId === explicitRunId))
      : null;
    const queryArtifactId = matchedSealedByPath ? matchedSealedByPath.id : artifactId;
    const canReadRunLocal = Boolean(
      explicitRunId
      && isRunScopedFile
      && window.orca
      && window.orca.plugin
      && typeof window.orca.plugin.request === 'function',
    );
    let res = null;
    if (isRunScopedFile && !matchedSealedByPath && canReadRunLocal) {
      const localRes = await window.orca.plugin.request('panel.readRunFile', {
        sessionId,
        runId: String(explicitRunId),
        relativePath: cleanTargetRel,
      }, { timeoutMs: 12000 });
      if (localRes && localRes.found && typeof localRes.content === 'string') {
        res = localRes;
      }
    }
    if (!res) {
      try {
        res = await api('GET', '/api/v1/sessions/artifact', {
          query: { sessionId, artifactId: queryArtifactId },
        });
      } catch (apiErr) {
        if (canReadRunLocal) {
          const fallbackRes = await window.orca.plugin.request('panel.readRunFile', {
            sessionId,
            runId: String(explicitRunId),
            relativePath: cleanTargetRel,
          }, { timeoutMs: 12000 }).catch(() => null);
          if (fallbackRes && fallbackRes.found && typeof fallbackRes.content === 'string') {
            res = fallbackRes;
          } else {
            throw apiErr;
          }
        } else {
          throw apiErr;
        }
      }
    }
    if (seq !== artifactModalSeq || (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs)) return;
    const text = (res && typeof res.content === 'string') ? res.content : JSON.stringify(res, null, 2);
    const metaParts = [];
    if (res && res.path) metaParts.push(res.path);
    if (res && typeof res.sizeBytes === 'number') metaParts.push(`${res.sizeBytes} B`);
    if (res && res.sha256) metaParts.push(shortHash(res.sha256));
    const meta = metaParts.join(' · ');
    const title = displayTitle || artifactId;
    const matchedMeta = matchedSealedByPath || artifactMap.find((a) => a.id === queryArtifactId || (res && res.artifactId && a.id === res.artifactId));
    const runMatch = /\b(run-\d+[a-z0-9_-]*)\b/i.exec(`${title} ${artifactId}`);
    const runId = String(explicitRunId || (matchedMeta && matchedMeta.runId) || (runMatch ? runMatch[1] : ''));
    const logicalArtifactPath = String((res && res.path) || (matchedMeta && matchedMeta.path) || '');
    const cleanRelPath = logicalArtifactPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const exactSourcePath = (res && (res.filePath || res.relativePath))
      ? String(res.filePath || res.relativePath)
      : (sessionId && runId && cleanRelPath && !cleanRelPath.startsWith('..')
        ? `.evolve/runs/${sessionId}/${runId}/${cleanRelPath}`
        : '');
    if (preferEditor) {
      const isMd = isMarkdownArtifact(title, meta, text);
      const isJson = !isMd && typeof parseJsonArtifact === 'function' && Boolean(parseJsonArtifact(title, meta, text));
      const opened = await openMarkdownInEditor({
        id: `${sessionId}-${artifactId}`,
        title,
        meta,
        text,
        sourcePath: exactSourcePath,
        sessionId,
        runId,
        artifactPath: logicalArtifactPath,
        artifactMap,
        rawMode: !(isMd || isJson),
      });
      if (opened) {
        if (state.artifactModal && state.artifactModal.open) closeArtifactModal();
        return;
      }
    }
    state.artifactModal = {
      open: true,
      loading: false,
      error: null,
      sessionId,
      runId,
      artifactPath: logicalArtifactPath,
      artifactMap,
      id: artifactId,
      title,
      meta,
      storage: '',
      kbId: '',
      kbScope: 'local',
      sourcePath: exactSourcePath,
      text,
      truncated: Boolean(res && res.truncated),
      targetLang: defaultLang,
      view: 'original',
      rawMode: false,
      forceMarkdown: false,
      translating: false,
      translateError: null,
      translations: {},
      copied: false,
      history: nextHistory,
    };
  } catch (err) {
    if (seq !== artifactModalSeq || (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs)) return;
    state.artifactModal = {
      open: true,
      loading: false,
      error: err instanceof Error ? err.message : String(err),
      sessionId,
      runId: String(explicitRunId || ''),
      artifactPath: '',
      artifactMap,
      id: artifactId,
      title: displayTitle || artifactId,
      meta: '',
      storage: '',
      kbId: '',
      kbScope: 'local',
      sourcePath: '',
      text: '',
      truncated: false,
      targetLang: defaultLang,
      view: 'original',
      rawMode: false,
      forceMarkdown: false,
      translating: false,
      translateError: null,
      translations: {},
      copied: false,
      history: nextHistory,
    };
  }
  renderArtifactModal();
}

async function translateActiveArtifact() {
  const m = state.artifactModal;
  if (!m || !m.open || m.loading || m.translating || !m.text) return;
  const targetLang = m.targetLang || getDefaultArtifactTargetLang();
  if (m.translations && m.translations[targetLang]) {
    m.view = 'translated';
    m.translateError = null;
    renderArtifactModal();
    return;
  }
  if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') return;
  const seq = artifactModalSeq;
  m.translating = true;
  m.translateError = null;
  renderArtifactModal();
  try {
    const res = await window.orca.plugin.request(
      'panel.translateText',
      { text: m.text, targetLang, title: m.title || m.id },
      { timeoutMs: 125000 },
    );
    if (seq !== artifactModalSeq || !state.artifactModal || !state.artifactModal.open) return;
    if (res && res.translated && typeof res.text === 'string') {
      state.artifactModal.translations = {
        ...(state.artifactModal.translations || {}),
        [targetLang]: { text: res.text, model: res.model || '', cached: Boolean(res.cached) },
      };
      state.artifactModal.view = 'translated';
      state.artifactModal.translateError = null;
    } else {
      state.artifactModal.translateError = (res && res.error) || tr('模型未返回译文', 'No translation returned by model');
    }
  } catch (err) {
    if (seq !== artifactModalSeq || !state.artifactModal || !state.artifactModal.open) return;
    state.artifactModal.translateError = err instanceof Error ? err.message : String(err);
  } finally {
    if (seq === artifactModalSeq && state.artifactModal && state.artifactModal.open) {
      state.artifactModal.translating = false;
      renderArtifactModal();
    }
  }
}

async function copyActiveArtifactText() {
  const m = state.artifactModal;
  if (!m || !m.open || !m.text) return;
  const targetLang = m.targetLang || getDefaultArtifactTargetLang();
  const cachedTrans = (m.translations && m.translations[targetLang]) || null;
  const content = (m.view === 'translated' && cachedTrans && cachedTrans.text) ? cachedTrans.text : m.text;
  const copied = await copyTextSilently(content);
  if (copied) {
    m.copied = true;
    renderArtifactModal();
    if (artifactCopyTimer) clearTimeout(artifactCopyTimer);
    artifactCopyTimer = setTimeout(() => {
      artifactCopyTimer = null;
      if (state.artifactModal) {
        state.artifactModal.copied = false;
        renderArtifactModal();
      }
    }, 1500);
  }
}

const SESSIONS_CHEVRON_SVG = '<svg class="row-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>';
const WF_SEALED_ARTIFACTS_FOLD_THRESHOLD = 6;
const WF_ARTIFACT_LABEL_MAX_UNITS = 22;

function buildArtifactChipTip(fullLabel, path, runId) {
  const lines = [String(fullLabel || '')];
  const p = String(path || '').trim();
  const r = String(runId || '').trim();
  if (p && p !== fullLabel) {
    lines.push(r ? `${r} / ${p}` : p);
  } else if (r && !String(fullLabel || '').includes(r)) {
    lines.push(r);
  }
  lines.push(tr('点击在阅读器中打开产物（支持只读 LLM 翻译）', 'Click to open artifact in reader (read-only LLM translation)'));
  return lines.filter(Boolean).join('\n');
}

function formatTipFileNames(files, maxShow = 4) {
  const list = Array.isArray(files)
    ? files.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').trim()).filter(Boolean)
    : [];
  if (!list.length) return [];
  const shown = list.slice(0, maxShow);
  const partsList = shown.map((p) => p.split('/').filter(Boolean));
  const baseCounts = new Map();
  for (const parts of partsList) {
    const base = parts[parts.length - 1] || '';
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  const labels = partsList.map((parts, idx) => {
    const base = parts[parts.length - 1] || shown[idx];
    if ((baseCounts.get(base) || 0) <= 1 || parts.length <= 1) return base;
    for (let depth = 2; depth <= parts.length; depth += 1) {
      const candidate = parts.slice(-depth).join('/');
      const collides = partsList.some((other, oIdx) => oIdx !== idx && other.slice(-depth).join('/') === candidate);
      if (!collides) return depth < parts.length ? `…/${candidate}` : candidate;
    }
    return shown[idx];
  });
  const lines = labels.map((name) => `  · ${name}`);
  if (list.length > shown.length) {
    lines.push(tr(`  + 其余 ${list.length - shown.length} 个文件`, `  + ${list.length - shown.length} more files`));
  }
  return lines;
}

function buildTaskProgressTip(task) {
  const lines = [`${task.id}${task.title && task.title !== task.id ? ` · ${task.title}` : ''}`];
  const sourceLabels = {
    'task-results': tr('已完成（task-results.json）', 'Completed (task-results.json)'),
    execution: tr('已记录（execution.json）', 'Recorded (execution.json)'),
    progress: tr('实时进度（progress.json）', 'Live progress (progress.json)'),
    'evidence-summary': tr(`已完成（${task.summaryPath || 'evidence/summaries'}）`, `Completed (${task.summaryPath || 'evidence/summaries'})`),
    'worktree-diff': tr('检测到关联文件改动（进行中）', 'Active file changes detected'),
    frontier: tr('当前前沿波次（前置依赖已满足）', 'Current frontier wave (prerequisites met)'),
    plan: tr('待执行（来自规划）', 'Pending (from plan)'),
  };
  const statusLine = task.status === 'blocked'
    ? tr('状态：已阻塞', 'Status: Blocked')
    : task.status === 'failed'
      ? tr('状态：失败', 'Status: Failed')
      : (sourceLabels[task.source] || tStatus(task.status || 'pending'));
  lines.push(statusLine);
  if (task.completedInRunId) {
    lines.push(tr(`完成于：${task.completedInRunId}`, `Completed in: ${task.completedInRunId}`));
  }
  if (task.worktreeName) {
    lines.push(tr(
      `工作树：${task.worktreeName}${task.worktreeBranch ? ` (${task.worktreeBranch})` : ''}`,
      `Worktree: ${task.worktreeName}${task.worktreeBranch ? ` (${task.worktreeBranch})` : ''}`,
    ));
  }
  if (Array.isArray(task.matchedFiles) && task.matchedFiles.length) {
    const totalPlanned = Array.isArray(task.files) && task.files.length >= task.matchedFiles.length
      ? `${task.matchedFiles.length}/${task.files.length}`
      : `${task.matchedFiles.length}`;
    lines.push(tr(`命中变更 (${totalPlanned}):`, `Matched changes (${totalPlanned}):`));
    lines.push(...formatTipFileNames(task.matchedFiles, 4));
  } else if (Array.isArray(task.files) && task.files.length) {
    lines.push(tr(`计划文件 (${task.files.length}):`, `Planned files (${task.files.length}):`));
    lines.push(...formatTipFileNames(task.files, 4));
  }
  if (Array.isArray(task.dependsOn) && task.dependsOn.length) {
    lines.push(tr(`前置依赖：${task.dependsOn.join(', ')}`, `Depends on: ${task.dependsOn.join(', ')}`));
  }
  if (task.verification) {
    lines.push(tr(`验证：${shortLabel(task.verification, 96)}`, `Verification: ${shortLabel(task.verification, 96)}`));
  }
  return lines.filter(Boolean).join('\n');
}

function findRunProgressSummary(prog, runId) {
  if (!prog || !runId || !Array.isArray(prog.runs)) return null;
  return prog.runs.find((r) => r && r.runId === runId) || null;
}

function resolveProgressGroupForRun(prog, runId) {
  if (!prog || !prog.available) return null;
  const groups = Array.isArray(prog.groups) ? prog.groups : [];
  if (groups.length && runId) {
    const matched = groups.find((g) => g && (
      g.executeRunId === runId
      || (Array.isArray(g.runs) && g.runs.some((r) => r && r.runId === runId))
    ));
    if (matched) return matched;
  }
  return prog;
}

function resolveProgressGroupForStep(prog, st, stepRuns) {
  if (!prog || !prog.available || !st) return null;
  const groups = Array.isArray(prog.groups) ? prog.groups : [];
  if (!groups.length) return prog;
  if (Array.isArray(stepRuns) && stepRuns.length) {
    for (let i = stepRuns.length - 1; i >= 0; i -= 1) {
      const rid = stepRuns[i] && stepRuns[i].id;
      if (!rid) continue;
      const matched = groups.find((g) => g && (
        g.executeRunId === rid
        || (Array.isArray(g.runs) && g.runs.some((r) => r && r.runId === rid))
      ));
      if (matched) return matched;
    }
  }
  const byStep = groups.find((g) => g && Array.isArray(g.stepIds) && g.stepIds.includes(st.id));
  if (byStep) return byStep;
  if (!Array.isArray(stepRuns) || !stepRuns.length) return null;
  return prog;
}

function resolveExecuteStepDisplay(st, stepRuns, groupData) {
  if (!st || !/execute/i.test(String(st.command || st.id || ''))) return null;
  if (!groupData || !(groupData.totalTasks > 0)) return null;
  const total = groupData.totalTasks || 0;
  const lastStepRun = Array.isArray(stepRuns) && stepRuns.length ? stepRuns[stepRuns.length - 1] : null;
  const runSummary = lastStepRun ? findRunProgressSummary(groupData, lastStepRun.id) : null;
  const done = runSummary ? (runSummary.cumulativeCompleted || 0) : (groupData.completedTasks || 0);
  const remaining = Math.max(0, total - done);
  const stNorm = String(st.status || '').toLowerCase();
  const runExecStatus = runSummary ? runSummary.executionStatus : groupData.executionStatus;
  const isPartial = stNorm === 'completed' && total > 0 && ((done > 0 && done < total) || runExecStatus === 'partial');
  const lastRunStatus = lastStepRun ? String(lastStepRun.status || '').toLowerCase() : '';
  const isActiveStep = stNorm === 'running' || stNorm === 'blocked' || lastRunStatus === 'running' || lastRunStatus === 'blocked';
  const groupWaves = Array.isArray(groupData.waves) ? groupData.waves : [];
  const activeWaveObj = groupWaves.find((w) => w.id === groupData.activeWaveId)
    || groupWaves.find((w) => w.status === 'running')
    || null;
  const phases = Array.isArray(groupData.phases) ? groupData.phases : [];
  const phaseSummaryText = phases.length >= 2
    ? phases.map((p) => `${p.phase} ${p.completedCount}/${p.totalCount}`).join(' · ')
    : '';
  return {
    total,
    done,
    remaining,
    waveCount: groupWaves.length,
    isPartial,
    isActiveStep,
    activeWave: isActiveStep ? activeWaveObj : null,
    runSummary,
    phaseSummaryText,
  };
}

function renderWorkflowExecutionProgressBlock(progressState, run) {
  if (!progressState || !run) return '';
  if (progressState.loading && !progressState.data) {
    return `<div class="wf-progress-box">
      <div class="muted" style="font-size:11px;">${tr('正在扫描波次与任务进度…', 'Scanning wave & task progress…')}</div>
    </div>`;
  }
  const rootProg = progressState.data;
  if (!rootProg || !rootProg.available) return '';
  const prog = resolveProgressGroupForRun(rootProg, run.id);
  if (!prog || !Array.isArray(prog.waves) || !prog.waves.length) return '';
  if (prog.executeRunId && prog.executeRunId !== run.id) {
    const histRun = findRunProgressSummary(prog, run.id);
    if (!histRun) return '';
    const histDone = histRun.cumulativeCompleted || 0;
    const histTotal = histRun.totalTasks || prog.totalTasks || 0;
    const delivered = Array.isArray(histRun.completedTaskIds) ? histRun.completedTaskIds : [];
    const histCls = histTotal > 0 && histDone >= histTotal ? 'ok' : histDone > 0 ? 'warn' : '';
    const histTip = delivered.length
      ? tr(
          `${run.id} 交付任务 (${delivered.length}): ${delivered.join(', ')}\n截至本轮累计：${histDone}/${histTotal}`,
          `${run.id} delivered (${delivered.length}): ${delivered.join(', ')}\nCumulative through this run: ${histDone}/${histTotal}`,
        )
      : tr(`截至 ${run.id} 累计进度：${histDone}/${histTotal}`, `Cumulative progress through ${run.id}: ${histDone}/${histTotal}`);
    return `<div class="wf-run-delivery-note" data-tip="${escapeHtml(histTip)}">
      <span class="muted">${tr('本轮交付', 'Delivered')}</span>
      <span class="pill ${histCls}">${delivered.length} ${tr('个任务', 'tasks')}</span>
      <span class="muted">·</span>
      <span class="muted">${tr('截至本轮累计', 'Cumulative')}</span>
      <span class="pill ${histCls}">${histDone}/${histTotal}</span>
    </div>`;
  }
  const total = prog.totalTasks || 0;
  const done = prog.completedTasks || 0;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const activeWave = prog.waves.find((w) => w.id === prog.activeWaveId) || prog.waves.find((w) => w.status === 'running') || null;
  const siblingWorktrees = Array.isArray(prog.worktrees) ? prog.worktrees.filter((w) => !w.isCurrent) : [];
  const activeWorktrees = siblingWorktrees.length
    ? siblingWorktrees
    : (Array.isArray(prog.worktrees) ? prog.worktrees.filter((w) => w.matchedTasks && w.matchedTasks.length > 0) : []);

  const wtHtml = activeWorktrees.length
    ? `<div class="wf-wt-list">
        ${activeWorktrees.map((wt) => {
          const tipLines = [
            `${wt.name}${wt.branch ? ` (${wt.branch})` : ''}`,
            wt.path,
            wt.dirtyCount ? tr(`未提交改动：${wt.dirtyCount} 个文件`, `Uncommitted changes: ${wt.dirtyCount} files`) : '',
            wt.recentCommitCount ? tr(`本轮新增提交：${wt.recentCommitCount} 次`, `Commits since run start: ${wt.recentCommitCount}`) : '',
            wt.matchedTasks && wt.matchedTasks.length ? tr(`关联任务：${wt.matchedTasks.join(', ')}`, `Matched tasks: ${wt.matchedTasks.join(', ')}`) : '',
            ...(wt.matchedFiles && wt.matchedFiles.length
              ? [tr(`命中文件 (${wt.matchedFiles.length}):`, `Matched files (${wt.matchedFiles.length}):`), ...formatTipFileNames(wt.matchedFiles, 5)]
              : []),
          ].filter(Boolean).join('\n');
          const badges = [];
          if (!wt.isCurrent) badges.push(`<span class="pill warn">${tr('其他 Worktree', 'Other Worktree')}</span>`);
          if (wt.dirtyCount > 0) badges.push(`<span class="pill">${wt.dirtyCount} ${tr('改动', 'dirty')}</span>`);
          if (wt.recentCommitCount > 0) badges.push(`<span class="pill ok">${wt.recentCommitCount} ${tr('提交', 'commits')}</span>`);
          return `<div class="wf-wt-row" data-tip="${escapeHtml(tipLines)}">
            <div class="wf-wt-head">
              <span class="mono wf-wt-name">${escapeHtml(wt.name)}${wt.branch ? ` <span class="muted">(${escapeHtml(wt.branch)})</span>` : ''}</span>
              <span class="chip-bar" style="gap:3px;">${badges.join('')}</span>
            </div>
            ${(wt.matchedTasks && wt.matchedTasks.length) ? `<div class="muted mono wf-wt-sub">${tr('命中', 'Matched')}: ${escapeHtml(wt.matchedTasks.join(', '))}</div>` : (wt.mentionedInPlan ? `<div class="muted wf-wt-sub">${tr('规划中指定的目标工作树', 'Target worktree referenced in plan')}</div>` : '')}
          </div>`;
        }).join('')}
      </div>`
    : '';

  const progFoldKey = `${progressState.sessionId || ''}:${run.id || ''}`;
  const progExpandedMap = (state.wfProgressExpanded && typeof state.wfProgressExpanded === 'object')
    ? state.wfProgressExpanded
    : {};
  const isRunLive = run.status === 'running' || run.status === 'blocked';
  const isPartialSealed = !isRunLive && total > 0 && ((done > 0 && done < total) || prog.executionStatus === 'partial');
  const countPillCls = done === total && total > 0
    ? 'ok'
    : (activeWave || isPartialSealed || done > 0)
      ? 'warn'
      : '';
  const isProgOpen = Object.prototype.hasOwnProperty.call(progExpandedMap, progFoldKey)
    ? Boolean(progExpandedMap[progFoldKey])
    : (isRunLive || isPartialSealed || prog.waves.length <= 3);
  const phases = Array.isArray(prog.phases) ? prog.phases : [];
  const phaseBarHtml = phases.length >= 2
    ? `<div class="wf-phase-bar">
        ${phases.map((p) => {
          const pCls = p.status === 'completed' ? 'ok' : (p.status === 'running' || p.status === 'partial') ? 'warn' : p.status === 'blocked' ? 'err' : '';
          const pMark = p.status === 'completed' ? '✓' : p.status === 'partial' ? '◐' : p.status === 'running' ? '●' : p.status === 'blocked' ? '!' : '○';
          const pTip = tr(
            `阶段 ${p.phase} · ${tStatus(p.status)}（${p.completedCount}/${p.totalCount} 任务 · ${p.waveCount} 波次）`,
            `Phase ${p.phase} · ${tStatus(p.status)} (${p.completedCount}/${p.totalCount} tasks · ${p.waveCount} waves)`,
          );
          return `<span class="pill wf-phase-pill ${pCls}" data-tip="${escapeHtml(pTip)}"><span class="wf-phase-mark">${pMark}</span><span>${escapeHtml(p.phase)}</span><span class="mono">${p.completedCount}/${p.totalCount}</span></span>`;
        }).join('')}
      </div>`
    : '';

  return `<details class="kb-fold wf-progress-fold" data-wf-progress-fold="${escapeHtml(progFoldKey)}"${isProgOpen ? ' open' : ''}>
    <summary class="kb-fold-summary">
      <span class="kb-fold-left">
        <span class="kb-fold-title">${tr('波次与任务进度', 'Wave & Task Progress')}</span>
        <span class="pill ${countPillCls}">${done}/${total}</span>
        ${activeWave ? `<span class="pill warn">W${escapeHtml(String(activeWave.order))}/${prog.waves.length}</span>` : `<span class="pill">${prog.waves.length} ${tr('波次', 'waves')}</span>`}
      </span>
      <span class="kb-fold-right">
        <button type="button" class="btn sm ghost" data-wf-progress-refresh="1" ${progressState.loading ? 'disabled' : ''} data-tip="${tr('重新扫描磁盘证据与关联 Worktree 变更以刷新波次进度', 'Rescan run evidence and linked worktree activity to refresh wave progress')}">${progressState.loading ? tr('扫描中…', 'Scanning…') : tr('刷新进度', 'Refresh')}</button>
      </span>
    </summary>
    <div class="kb-fold-body wf-progress-body">
      <div class="wf-progress-track" aria-hidden="true"><div class="wf-progress-fill${isPartialSealed ? ' partial' : ''}" style="width:${pct}%;"></div></div>
      ${phaseBarHtml}
      ${wtHtml}
      <div class="wf-wave-list">
        ${prog.waves.map((w) => {
          const wDotCls = w.status === 'completed' ? 'ok' : w.status === 'running' ? 'warn' : w.status === 'blocked' ? 'err' : '';
          const wPillCls = w.status === 'completed' ? 'ok' : w.status === 'running' ? 'warn' : w.status === 'blocked' ? 'err' : '';
          const wStatusText = w.status === 'completed'
            ? tr('已完成', 'Done')
            : w.status === 'running'
              ? tr('执行中', 'Active')
              : w.status === 'blocked'
                ? tr('已阻塞', 'Blocked')
                : tr('待执行', 'Pending');
          const waveName = w.name && w.name.toLowerCase() !== String(w.id || '').toLowerCase() ? w.name : '';
          return `<div class="wf-wave-row${w.status === 'running' ? ' active' : ''}">
            <div class="wf-wave-label" data-tip="${escapeHtml(`Wave ${w.order}${waveName ? `: ${waveName}` : ''} (${w.completedCount}/${w.totalCount})`)}">
              <span class="wf-step-dot ${wDotCls}"></span>
              <span class="mono" style="font-weight:600;">W${escapeHtml(String(w.order))}</span>
              ${w.phase ? `<span class="pill">${escapeHtml(w.phase)}</span>` : ''}
              ${waveName ? `<span class="muted wf-wave-name">${escapeHtml(shortLabel(waveName, 20))}</span>` : ''}
            </div>
            <div class="chip-bar wf-wave-tasks">
              ${(w.tasks || []).map((t) => {
                const tCls = t.status === 'completed' ? 'ok' : t.status === 'active' ? 'warn' : (t.status === 'blocked' || t.status === 'failed') ? 'err' : '';
                const tMark = t.status === 'completed' ? '✓' : t.status === 'active' ? '●' : (t.status === 'blocked' || t.status === 'failed') ? '!' : '○';
                const tag = t.source === 'worktree-diff' ? tr('改动中', 'editing') : '';
                const canOpen = Boolean(t.summaryPath || prog.planRunId);
                const openArt = t.summaryPath ? t.summaryPath : `outputs/tasks/${t.id}.json`;
                const openRun = t.summaryPath ? (t.completedInRunId || run.id) : (prog.planRunId || run.id);
                const openLabel = `${openRun} / ${t.id}${t.title && t.title !== t.id ? ` · ${shortLabel(t.title, 32)}` : ''}`;
                return `<button type="button" class="link-chip wf-task-chip ${tCls}"${canOpen ? ` data-wf-artifact="${escapeHtml(openArt)}" data-wf-run-id="${escapeHtml(openRun)}" data-wf-artifact-label="${escapeHtml(openLabel)}"` : ''} data-tip="${escapeHtml(buildTaskProgressTip(t))}"><span class="wf-task-mark">${tMark}</span><span>${escapeHtml(t.id)}</span>${tag ? `<span class="wf-task-tag">${escapeHtml(tag)}</span>` : ''}</button>`;
              }).join('')}
            </div>
            <div class="chip-bar wf-wave-status">
              <span class="muted mono" style="font-size:10px;">${w.completedCount}/${w.totalCount}</span>
              <span class="pill ${wPillCls}">${escapeHtml(wStatusText)}</span>
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>
  </details>`;
}

function renderSessionWfDetailInner(wfDet, wfArt) {
  if (!wfDet) return '';
  if (wfDet.loading) return `<div class="muted">${tr('正在加载会话详情…', 'Loading session details…')}</div>`;
  if (wfDet.error) {
    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
      <div class="muted" style="color:var(--danger);flex:1;min-width:0;">${escapeHtml(wfDet.error)}</div>
      <button type="button" class="btn sm ghost" data-wf-retry="${escapeHtml(wfDet.id || '')}">${tr('重试', 'Retry')}</button>
    </div>`;
  }
  if (!wfDet.data) return '';
  const s = wfDet.data;
    const steps = Array.isArray(s.steps) ? s.steps : [];
    const runs = Array.isArray(s.runs) ? s.runs : [];
    const aliases = (s.aliases && typeof s.aliases === 'object') ? s.aliases : {};
    const aliasByArtId = new Map();
    for (const [aliasName, targetArtId] of Object.entries(aliases)) {
      if (targetArtId) aliasByArtId.set(String(targetArtId), aliasName);
    }
    const artifacts = Array.isArray(s.artifacts)
      ? s.artifacts.map((a) => {
          const id = a.id || a.artifact_id || a.alias;
          const alias = a.alias || '';
          const fullLabel = alias && id && alias !== id
            ? `${alias} (${id})`
            : (alias || a.path || a.kind || id || a.artifact_id);
          return {
            id,
            runId: a.run_id || a.runId || '',
            path: a.path || '',
            fullLabel: String(fullLabel || id || ''),
          };
        }).filter((a) => Boolean(a.id))
      : (s.artifacts && typeof s.artifacts === 'object')
        ? Object.keys(s.artifacts).map((artKey) => {
            const meta = s.artifacts[artKey] || {};
            const alias = aliasByArtId.get(artKey) || meta.alias || '';
            const fullLabel = alias && alias !== artKey ? `${alias} (${artKey})` : artKey;
            return {
              id: artKey,
              runId: meta.run_id || meta.runId || '',
              path: meta.path || '',
              fullLabel: String(fullLabel),
            };
          })
        : [];
    const artifactDisplayLabels = typeof compactDynamicLabels === 'function'
      ? compactDynamicLabels(artifacts.map((a) => a.fullLabel), WF_ARTIFACT_LABEL_MAX_UNITS)
      : artifacts.map((a) => shortLabel(a.fullLabel, WF_ARTIFACT_LABEL_MAX_UNITS));
    const sessionFoldKey = String(s.id || wfDet.id || '');
    const expandedMap = (state.wfArtifactsExpanded && typeof state.wfArtifactsExpanded === 'object')
      ? state.wfArtifactsExpanded
      : {};
    const isArtifactsOpen = Object.prototype.hasOwnProperty.call(expandedMap, sessionFoldKey)
      ? Boolean(expandedMap[sessionFoldKey])
      : artifacts.length <= WF_SEALED_ARTIFACTS_FOLD_THRESHOLD;
    const wfProgState = (state.wfExecProgress && state.wfExecProgress.sessionId === sessionFoldKey)
      ? state.wfExecProgress
      : null;
    const wfProgData = wfProgState && wfProgState.data && wfProgState.data.available ? wfProgState.data : null;
    const wfActiveWaveObj = wfProgData && Array.isArray(wfProgData.waves)
      ? (wfProgData.waves.find((w) => w.id === wfProgData.activeWaveId) || wfProgData.waves.find((w) => w.status === 'running') || null)
      : null;
    const pendingStepDec = steps.find((st) => st.decision_ref && !st.decision && st.status !== 'skipped');
    const pendingDecId = (pendingStepDec && pendingStepDec.decision_ref)
      || (typeof s.pending_decision === 'string' ? s.pending_decision : (s.pending_decision && s.pending_decision.id))
      || (Array.isArray(s.decisions) ? ((s.decisions.find((dec) => dec.status === 'pending') || {}).id || null) : null);
    const activeRun = runs.find((r) => r.status === 'running' || r.status === 'blocked') || (s.active_run ? { id: s.active_run, status: 'running' } : null);
    const wfResumeBtnHtml = s.status !== 'completed' ? renderSkillActionButton({
      id: 'wf-resume',
      label: tr('续跑会话', 'Resume'),
      tip: tr(`拉起 Agent 按 /ew-orchestrate --resume ${s.id} 接续工作流`, `Launch Agent with /ew-orchestrate --resume ${s.id}`),
    }) : '';
    return `
      <div class="card-head">
        <div class="chip-bar" style="flex:1;">
          <span class="pill ${statusPillClass(s.status)}">${escapeHtml(tStatus(s.status || 'unknown'))}</span>
          ${typeof s.orchestration_revision === 'number' ? `<span class="pill">rev ${s.orchestration_revision}</span>` : ''}
          ${s.current_step ? `<span class="pill">${tr('当前步', 'step')}:${escapeHtml(s.current_step)}</span>` : ''}
          ${activeRun ? `<span class="pill warn">run:${escapeHtml(activeRun.id)}</span>` : ''}
        </div>
        ${s.status !== 'completed' ? `<div style="display:flex;gap:4px;align-items:center;">${wfResumeBtnHtml}<button class="btn sm ok" type="button" id="btn-wf-complete" data-tip="${tr('结束当前工作流会话，冻结证据并自动排队知识收尾提炼', 'Complete this workflow session, freeze evidence, and queue knowledge closeout')}">${s.openviking ? tr('完成会话并同步 OpenViking', 'Complete & sync OpenViking') : tr('完成会话', 'Complete')}</button></div>` : ''}
      </div>
      ${s.objective ? `<div class="muted">${escapeHtml(s.objective)}</div>` : ''}
      ${s.openviking ? `<div class="notice ${s.status === 'completed' && ['failed', 'conflict'].includes(s.openviking.publication?.state) ? 'err' : s.status === 'completed' && s.openviking.publication?.state === 'pending' ? 'warn' : s.status === 'completed' && ['published', 'no_change'].includes(s.openviking.publication?.state) ? 'ok' : ''}">${(() => {
        const publication = s.openviking.publication;
        if (s.status !== 'completed') return tr('完成会话后将按项目策略同步 OpenViking，包括已审批的 Wiki 和明确共享的记忆。', 'Completing this session syncs approved Wiki changes and explicitly shared memories according to project policy.');
        if (!publication) return tr('本地会话已完成，OpenViking 发布状态不可用。', 'Session completed locally; OpenViking publication status is unavailable.');
        if (publication.state === 'published') return tr(`OpenViking 已发布，版本 ${String(publication.release_id || '').slice(0, 12)}`, `Published to OpenViking, release ${String(publication.release_id || '').slice(0, 12)}`);
        if (publication.state === 'no_change') return tr('OpenViking 同步完成，没有需要发布的变更。', 'OpenViking sync completed; no changes needed publishing.');
        if (publication.state === 'abandoned') return tr('已放弃本次 OpenViking 发布，本地成果已保留。', 'OpenViking publication was abandoned; local results were kept.');
        if (publication.state === 'running') return tr('OpenViking 正在发布。确认原进程中断后，可用 openviking finish 恢复。', 'OpenViking publication is running. After confirming the original process stopped, resume with openviking finish.');
        const target = `--session ${s.id} --actor operator --expected-orchestration-revision ${s.orchestration_revision}`;
        if (publication.state === 'pending') return tr(`本地会话已完成，OpenViking 待发布。核对同步内容后运行 evolve openviking finish ${target}。若只保留本地成果，可用 openviking abandon 并加 --confirm。`, `Session completed locally; OpenViking publication is pending. Review changes, then run evolve openviking finish ${target}. To keep only local results, use openviking abandon with --confirm.`);
        return tr(`本地会话已完成，OpenViking ${publication.state === 'conflict' ? '发布冲突' : '发布失败'}（${publication.error || ''}）。解决后运行 evolve openviking finish ${target}`, `Session completed locally; OpenViking ${publication.state === 'conflict' ? 'publication conflict' : 'publication failure'} (${publication.error || ''}). Resolve it, then run evolve openviking finish ${target}`);
      })()}</div>` : ''}
      ${s.definition_of_done ? `<div class="muted" style="font-size:11px;">DoD: ${escapeHtml(s.definition_of_done)}</div>` : ''}
      ${steps.length ? `<div class="lineage-grid">
        <div class="muted">${tr(`步骤时间线与 Run 证据（${steps.length} 步 · ${runs.length} 次运行，点击步骤展开）`, `Step Timeline & Run Evidence (${steps.length} steps · ${runs.length} runs)`)}:</div>
        <div class="wf-timeline">
          ${steps.map((st, idx) => {
            const stepRuns = runs.filter((r) => r.step_id === st.id);
            const isStepOpen = state.wfSelectedStepId === st.id;
            const isExecStep = /execute/i.test(String(st.command || st.id || ''));
            const stepProgGroup = isExecStep ? resolveProgressGroupForStep(wfProgData, st, stepRuns) : null;
            const execDisplay = resolveExecuteStepDisplay(st, stepRuns, stepProgGroup);
            const effectiveStepStatus = (execDisplay && execDisplay.isPartial) ? 'partial' : (st.status || '');
            const dotCls = effectiveStepStatus === 'partial'
              ? 'partial'
              : effectiveStepStatus === 'completed'
                ? 'ok'
                : effectiveStepStatus === 'running'
                  ? 'warn'
                  : effectiveStepStatus === 'failed'
                    ? 'err'
                    : '';
            const stepStatusTip = (execDisplay && execDisplay.isPartial)
              ? tr(
                  `引擎步骤状态为「已完成」（本轮 Run 已封存并放行下一步），但计划任务仅完成 ${execDisplay.done}/${execDisplay.total}，剩余 ${execDisplay.remaining} 个待执行`,
                  `Engine step status is Completed (run sealed to advance), but only ${execDisplay.done}/${execDisplay.total} planned tasks are done (${execDisplay.remaining} remaining)`,
                )
              : '';
            const renderRunEvidence = (run) => {
              const kr = run.knowledge_reads;
              const krQueries = (kr && Array.isArray(kr.queries)) ? kr.queries : [];
              const krReads = (kr && Array.isArray(kr.reads)) ? kr.reads : [];
              const krFeedback = (kr && Array.isArray(kr.feedback)) ? kr.feedback : [];
              const priorsReuse = Array.isArray(run.priors_reuse) ? run.priors_reuse : [];
              const runArts = (s.artifacts && !Array.isArray(s.artifacts))
                ? Object.entries(s.artifacts)
                    .map(([artKey, a]) => (a && (a.run_id === run.id || a.runId === run.id)
                      ? { id: a.id || artKey, path: a.path || '', fullLabel: String(a.path || a.id || artKey) }
                      : null))
                    .filter(Boolean)
                : [];
              const runArtLabels = typeof compactDynamicLabels === 'function'
                ? compactDynamicLabels(runArts.map((a) => a.fullLabel), WF_ARTIFACT_LABEL_MAX_UNITS)
                : runArts.map((a) => shortLabel(a.fullLabel, WF_ARTIFACT_LABEL_MAX_UNITS));
              const runProgGroup = isExecStep ? resolveProgressGroupForRun(wfProgData, run.id) : null;
              const runSummary = runProgGroup ? findRunProgressSummary(runProgGroup, run.id) : null;
              const runTotal = runProgGroup ? (runProgGroup.totalTasks || 0) : 0;
              const runDone = runSummary
                ? (runSummary.cumulativeCompleted || 0)
                : (runProgGroup && runProgGroup.executeRunId === run.id ? (runProgGroup.completedTasks || 0) : 0);
              const runStatusNorm = String(run.status || '').toLowerCase();
              const isRunSealedLike = runStatusNorm === 'sealed' || runStatusNorm === 'completed' || runStatusNorm === 'done';
              const isRunPartial = isExecStep && isRunSealedLike && runTotal > 0 && (
                (runDone > 0 && runDone < runTotal)
                || (runSummary ? runSummary.executionStatus === 'partial' : (runProgGroup && runProgGroup.executeRunId === run.id && runProgGroup.executionStatus === 'partial'))
              );
              const runVerdictHtml = isRunPartial
                ? `<span class="pill warn" data-tip="${escapeHtml(tr(
                    `本轮 Run 封存 verdict 为「${tStatus(run.verdict || 'done')}」，累计完成 ${runDone}/${runTotal} 个计划任务${runSummary && runSummary.completedTaskIds.length ? `（本轮交付 ${runSummary.completedTaskIds.length} 个）` : ''}，剩余 ${Math.max(0, runTotal - runDone)} 个留待后续阶段`,
                    `Run sealed with verdict "${tStatus(run.verdict || 'done')}", ${runDone}/${runTotal} planned tasks completed cumulatively${runSummary && runSummary.completedTaskIds.length ? ` (${runSummary.completedTaskIds.length} delivered in this run)` : ''}; ${Math.max(0, runTotal - runDone)} remaining`,
                  ))}">${escapeHtml(tr('部分交付', 'Partial'))}</span>`
                : (run.verdict ? `<span class="pill ${run.verdict === 'done' ? 'ok' : 'warn'}">${escapeHtml(tStatus(run.verdict))}</span>` : '');
              return `<div class="wf-run-card">
                <div class="card-head">
                  <div class="chip-bar">
                    <span class="mono" style="font-weight:600;">${escapeHtml(run.id)}</span>
                    <span class="pill ${statusPillClass(run.status)}">${escapeHtml(tStatus(run.status || ''))}</span>
                    ${runVerdictHtml}
                  </div>
                  <button type="button" class="link-chip" data-wf-artifact="report.md" data-wf-run-id="${escapeHtml(run.id)}" data-wf-artifact-label="${escapeHtml(`${run.id} / report.md`)}" data-tip="${tr('在阅读器中查看 report.md，支持只读多语言翻译', 'Open report.md in reader with read-only translation')}">report.md</button>
                </div>
                ${(run.started_at || run.finished_at) ? `<div class="muted mono" style="font-size:10.5px;">${escapeHtml(formatDisplayTimeRange(run.started_at, run.finished_at))}</div>` : ''}
                ${run.summary ? `<div class="muted" style="font-size:11.5px;">${escapeHtml(run.summary)}</div>` : ''}
                ${isExecStep ? renderWorkflowExecutionProgressBlock(wfProgState, run) : ''}
                ${(krQueries.length || krReads.length || krFeedback.length || priorsReuse.length) ? `<div class="lineage-grid" style="padding-top:5px;">
                  <div class="muted" style="font-size:11px;">${tr('知识命中溯源', 'Knowledge Reads')}: ${krQueries.length} ${tr('检索', 'queries')} · ${krReads.length} ${tr('精读', 'reads')} · ${krFeedback.length} ${tr('反馈', 'feedback')}${priorsReuse.length ? ` · ${priorsReuse.length} ${tr('先验复用', 'priors')}` : ''}</div>
                  ${krReads.length ? `<div class="chip-bar">
                    ${krReads.slice(0, 10).map((rd) => {
                      const kid = rd.id || rd.entry || rd.knowledge_id || '';
                      return kid ? `<button type="button" class="link-chip" data-open-kb="${escapeHtml(kid)}">${escapeHtml(shortLabel(kid, 24))}</button>` : '';
                    }).join('')}
                  </div>` : ''}
                </div>` : ''}
                ${runArts.length ? `<div class="chip-bar wf-artifact-chips">
                  <span class="muted" style="font-size:11px;">${tr('Run 产物', 'Run Artifacts')}:</span>
                  ${runArts.map((a, aIdx) => `<button type="button" class="link-chip wf-artifact-chip" data-wf-artifact="${escapeHtml(a.id)}" data-wf-run-id="${escapeHtml(run.id)}" data-wf-artifact-label="${escapeHtml(`${run.id} / ${a.fullLabel}`)}" data-tip="${escapeHtml(buildArtifactChipTip(a.fullLabel, a.path, run.id))}"><span class="wf-artifact-chip-text">${escapeHtml(runArtLabels[aIdx] || a.fullLabel)}</span></button>`).join('')}
                </div>` : ''}
              </div>`;
            };
            return `<div class="wf-step-item ${isStepOpen ? 'active' : ''}">
              <div class="wf-step-head" data-wf-step="${escapeHtml(st.id)}">
                <div style="display:flex;align-items:center;gap:7px;min-width:0;">
                  <span class="wf-step-dot ${dotCls}"></span>
                  <span class="mono" style="font-weight:600;">${idx + 1}. ${escapeHtml(st.command || st.id)}</span>
                  <span class="muted mono" style="font-size:10.5px;">${escapeHtml(st.id)}</span>
                </div>
                <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                  ${execDisplay ? `<span class="pill ${execDisplay.done === execDisplay.total ? 'ok' : 'warn'}" data-tip="${escapeHtml(tr(`已识别 ${execDisplay.done}/${execDisplay.total} 个任务${execDisplay.phaseSummaryText ? `（${execDisplay.phaseSummaryText}）` : ''}${execDisplay.activeWave ? ` · 当前 Wave ${execDisplay.activeWave.order}/${execDisplay.waveCount}` : execDisplay.remaining > 0 ? ` · 剩余 ${execDisplay.remaining} 个待执行` : ''}`, `${execDisplay.done}/${execDisplay.total} tasks${execDisplay.phaseSummaryText ? ` (${execDisplay.phaseSummaryText})` : ''}${execDisplay.activeWave ? ` · active Wave ${execDisplay.activeWave.order}/${execDisplay.waveCount}` : execDisplay.remaining > 0 ? ` · ${execDisplay.remaining} remaining` : ''}`))}">${execDisplay.done}/${execDisplay.total}${execDisplay.activeWave ? ` · W${execDisplay.activeWave.order}` : ''}</span>` : ''}
                  ${st.decision ? `<span class="pill">${escapeHtml(tVerdict(st.decision))}${typeof st.confidence === 'number' ? ` ${st.confidence}%` : ''}</span>` : ''}
                  ${stepRuns.length ? `<span class="pill">${stepRuns.length} run</span>` : ''}
                  <span class="pill ${statusPillClass(effectiveStepStatus)}"${stepStatusTip ? ` data-tip="${escapeHtml(stepStatusTip)}"` : ''}>${escapeHtml(tStatus(effectiveStepStatus))}</span>
                </div>
              </div>
              ${isStepOpen ? `<div class="wf-step-body">
                ${stepRuns.length
                  ? stepRuns.slice().reverse().map(renderRunEvidence).join('')
                  : `<div class="muted" style="font-size:11px;">${tr('该步骤尚未分配执行 Run', 'No runs allocated for this step yet')}</div>`}
              </div>` : ''}
            </div>`;
          }).join('')}
        </div>
      </div>` : ''}
      ${(s.boundary_contract || (Array.isArray(s.goals) && s.goals.length)) ? `<details class="lineage-grid">
        <summary class="muted" style="cursor:pointer;font-size:11px;">${tr('目标与边界契约', 'Goals & Boundary Contract')} (${Array.isArray(s.goals) ? `${s.goals.length} ${tr('个目标', 'goals')}` : tr('边界', 'boundary')})</summary>
        ${Array.isArray(s.goals) && s.goals.length ? s.goals.map((g) => `<div class="muted" style="font-size:11px;margin-top:4px;"><span class="pill">${escapeHtml(g.id || 'G')}</span> ${escapeHtml(g.goal || '')}${g.done_when ? ` — <span class="mono">${escapeHtml(g.done_when)}</span>` : ''}</div>`).join('') : ''}
        ${s.boundary_contract ? `<pre class="code-preview" style="margin-top:6px;max-height:130px;">${escapeHtml(JSON.stringify(s.boundary_contract, null, 2))}</pre>` : ''}
      </details>` : ''}
      ${artifacts.length ? `<details class="kb-fold wf-artifacts-fold" data-wf-artifacts-fold="${escapeHtml(sessionFoldKey)}"${isArtifactsOpen ? ' open' : ''}>
        <summary class="kb-fold-summary">
          <span class="kb-fold-left">
            <span class="kb-fold-title">${tr('封存产物', 'Sealed Artifacts')}</span>
            <span class="pill">${artifacts.length}</span>
          </span>
          <span class="kb-fold-right">
            <span class="muted wf-artifacts-hint wf-fold-hint-closed">${tr('点击展开', 'Expand')}</span>
            <span class="muted wf-artifacts-hint wf-fold-hint-open">${tr('点击收起', 'Collapse')}</span>
          </span>
        </summary>
        <div class="kb-fold-body wf-artifacts-body">
          <div class="chip-bar wf-artifact-chips">
            ${artifacts.map((a, aIdx) => `<button type="button" class="link-chip wf-artifact-chip" data-wf-artifact="${escapeHtml(a.id)}"${a.runId ? ` data-wf-run-id="${escapeHtml(a.runId)}"` : ''} data-wf-artifact-label="${escapeHtml(a.fullLabel)}" data-tip="${escapeHtml(buildArtifactChipTip(a.fullLabel, a.path, a.runId))}"><span class="wf-artifact-chip-text">${escapeHtml(artifactDisplayLabels[aIdx] || a.fullLabel)}</span></button>`).join('')}
          </div>
        </div>
      </details>` : ''}
      ${pendingDecId ? `<form id="wf-decide-form" class="inline-form" data-decision-id="${escapeHtml(pendingDecId)}">
        <div class="field-label">${tr('待决门禁', 'Pending Decision')} (${escapeHtml(pendingDecId)})</div>
        <div class="field-row">
          <select class="select" name="verdict" style="width:118px;">
            <option value="proceed">${tVerdict('proceed')}</option>
            <option value="fix">${tVerdict('fix')}</option>
            <option value="escalate">${tVerdict('escalate')}</option>
          </select>
          <input class="input" name="summary" placeholder="${tr('决策依据摘要', 'Decision summary')}" required />
        </div>
        <div class="field-row">
          <input class="input" name="targetStepId" placeholder="${tr('可选目标步骤 ID（fix 时填写）', 'Optional target step ID (for fix)')}" style="flex:1;" />
          <input class="input" name="confidence" type="number" min="0" max="100" placeholder="${tr('置信度 0-100', 'Confidence 0-100')}" style="width:118px;flex:none;" />
          <button class="btn sm primary" type="submit">${tr('提交决策', 'Submit')}</button>
        </div>
      </form>` : ''}
      ${activeRun ? `<form id="wf-transition-form" class="inline-form">
        <div class="field-label">${tr('流转活跃 Run', 'Transition Active Run')} (${escapeHtml(activeRun.id)})</div>
        <div class="field-row">
          <select class="select" name="status" style="width:110px;">
            <option value="cancelled">${tStatus('cancelled')}</option>
            <option value="blocked">${tStatus('blocked')}</option>
            <option value="failed">${tStatus('failed')}</option>
            <option value="running">${tStatus('running')}</option>
          </select>
          <input class="input" name="reason" placeholder="${tr('状态变更原因', 'Transition reason')}" required />
          <button class="btn sm" type="submit">${tr('流转', 'Apply')}</button>
        </div>
      </form>` : ''}`;
}

function renderSessionManagedDetailInner(ag) {
  if (!ag) return '';
  const busyAg = state.runningKey === `ag-op:${ag.id}`;
  const turns = Array.isArray(ag.turns) ? ag.turns : [];
  return `
    <div class="meta-line">
      <span>${tr('提供商', 'Provider')}: ${escapeHtml(ag.provider)}</span>
      <span>${tr('模式', 'Mode')}: ${escapeHtml(ag.mode || 'analysis')}</span>
      ${ag.worktree && ag.worktree.branch ? `<span>${tr('分支', 'Branch')}: ${escapeHtml(ag.worktree.branch)}</span>` : ''}
    </div>
    <div class="muted mono" style="font-size:10.5px;word-break:break-all;">CWD: ${escapeHtml(ag.effectiveCwd || ag.cwd || '')}</div>
    ${ag.status !== 'closed' ? `<div class="field-row" style="justify-content:flex-end;">
      <button class="btn sm" type="button" data-ag-interrupt="${escapeHtml(ag.id)}" ${busyAg ? 'disabled' : ''} data-tip="${tr('向托管 Agent 发送中断信号，停止当前运行中的回合', 'Send an interrupt signal to stop the active managed agent turn')}">${tr('中断', 'Interrupt')}</button>
      <button class="btn sm danger" type="button" data-ag-close="${escapeHtml(ag.id)}" data-ag-has-wt="${ag.worktree ? '1' : '0'}" ${busyAg ? 'disabled' : ''} data-tip="${tr('终止该托管 Agent 会话（若绑定临时 Worktree 将一并清理）', 'Close this managed agent session and clean up its temporary worktree if present')}">${ag.worktree ? tr('关闭并清理 Worktree', 'Close & Clean Worktree') : tr('关闭', 'Close')}</button>
    </div>` : ''}
    ${turns.length ? `<div class="lineage-grid">
      <div class="muted">${tr('历史回合', 'Turns')} (${turns.length}):</div>
      <pre class="code-preview" style="max-height:200px;">${escapeHtml(turns.map((t) => `[${t.turnId || '?'}] (${tStatus(t.status || '')})\nPrompt: ${t.promptPreview || ''}\nOutput: ${t.outputPreview || ''}`).join('\n---\n'))}</pre>
    </div>` : `<div class="muted">${tr('尚无执行回合', 'No turns recorded yet')}</div>`}`;
}

function renderSessionHostDetailInner(hostDet) {
  if (!hostDet) return '';
  if (hostDet.loading) return `<div class="muted">${tr('正在读取会话记录…', 'Loading transcript…')}</div>`;
  if (hostDet.error) return `<div class="muted" style="color:var(--danger);">${escapeHtml(hostDet.error)}</div>`;
  if (!hostDet.data) return '';
  const entries = Array.isArray(hostDet.data.entries) ? hostDet.data.entries : [];
  const total = hostDet.data.total ?? entries.length;
  const curPage = hostDet.page || 1;
  const totalPages = Math.max(1, Math.ceil(total / 30));
  const hKey = `host-harvest:${hostDet.session}`;
  const hostEvolveBtnHtml = renderSkillActionButton({
    id: 'host-evolve',
    label: tr('演进分析', 'Evolve'),
    tip: tr('拉起 Agent 按 /workflow-evolve 复盘此宿主会话是否存在可复用的 Skill 缺陷', 'Launch Agent to run /workflow-evolve on this host session'),
  });
  return `
    <div class="card-head">
      <span class="muted mono">${tr(`共 ${total} 条 · 第 ${curPage}/${totalPages} 页`, `${total} entries · Page ${curPage}/${totalPages}`)}</span>
      <div style="display:flex;gap:4px;align-items:center;">
        <button class="btn sm ghost" type="button" data-host-page="${curPage - 1}" ${curPage <= 1 ? 'disabled' : ''}>${tr('上一页', 'Prev')}</button>
        <button class="btn sm ghost" type="button" data-host-page="${curPage + 1}" ${curPage >= totalPages ? 'disabled' : ''}>${tr('下一页', 'Next')}</button>
        ${hostEvolveBtnHtml}
        <button class="btn sm" type="button" data-host-harvest="${escapeHtml(hostDet.session)}" data-host-name="${escapeHtml(hostDet.host || '')}" ${state.runningKey === hKey ? 'disabled' : ''} data-tip="${tr('从该宿主历史对话中提取经验候选，进入「待处理」审核', 'Extract knowledge candidates from this host transcript into Inbox')}">${state.runningKey === hKey ? tr('提炼中…', 'Harvesting…') : tr('提炼候选', 'Harvest')}</button>
      </div>
    </div>
    ${hostDet.data.path ? `<div class="muted mono" style="font-size:10.5px;word-break:break-all;">${escapeHtml(hostDet.data.path)}</div>` : ''}
    <div class="detail-body" style="max-height:260px;">
      ${entries.length ? entries.map((ent) => `<div style="margin-bottom:6px;padding-bottom:6px;border-bottom:1px solid var(--border);">
        <div class="mono muted">${escapeHtml(ent.role || ent.type || 'msg')}${ent.kind ? ` (${escapeHtml(ent.kind)})` : ''}${ent.timestamp ? ` · ${escapeHtml(formatDisplayTime(ent.timestamp))}` : ''}</div>
        <div>${escapeHtml(String(ent.content || ent.text || '').slice(0, 480))}</div>
      </div>`).join('') : `<div class="muted">${tr('无对话正文', 'No transcript messages')}</div>`}
    </div>
    ${totalPages > 1 ? `<div class="card-foot">
      <span class="muted mono" style="font-size:11px;">${tr(`第 ${curPage}/${totalPages} 页`, `Page ${curPage}/${totalPages}`)}</span>
      <div style="display:flex;gap:4px;align-items:center;">
        <button class="btn sm ghost" type="button" data-host-page="${curPage - 1}" ${curPage <= 1 ? 'disabled' : ''}>${tr('上一页', 'Prev')}</button>
        <button class="btn sm ghost" type="button" data-host-page="${curPage + 1}" ${curPage >= totalPages ? 'disabled' : ''}>${tr('下一页', 'Next')}</button>
      </div>
    </div>` : ''}`;
}

function buildWfResumePrompt(s) {
  const sid = s && s.id ? String(s.id) : (state.wfDetail ? String(state.wfDetail.id) : '');
  const obj = s && s.objective ? String(s.objective) : '';
  if (state.lang === 'en') {
    return [
      `Use /ew-orchestrate --resume ${sid} to inspect and continue this workflow session.`,
      obj ? `Objective: ${obj}` : '',
    ].filter(Boolean).join('\n');
  }
  return [
    `请使用 /ew-orchestrate --resume ${sid} 接续处理这个工作流会话。`,
    obj ? `会话目标：${obj}` : '',
  ].filter(Boolean).join('\n');
}

function buildHostEvolvePrompt(hd) {
  const sid = hd && hd.session ? String(hd.session) : '';
  const hostName = hd && hd.host ? String(hd.host) : '';
  const hostFlag = hostName ? ` --host ${hostName}` : '';
  if (state.lang === 'en') {
    return [
      `Run /workflow-evolve --session ${sid}${hostFlag} to analyze this host conversation.`,
      '',
      'Guardrails:',
      '- Present the diagnosis first and wait for my explicit approval before editing any Skill files.',
    ].join('\n');
  }
  return [
    `请运行 /workflow-evolve --session ${sid}${hostFlag} 复盘分析这段宿主会话。`,
    '',
    '约束：',
    '- 请先输出诊断结论与建议，等我明确批准后再修改任何 Skill 文件。',
  ].join('\n');
}

function renderSessionsTab(body, d, counts) {
  const wf = sortSessionsByPriority((d && d.workflow && d.workflow.sessions) || []);
  const managedSessions = sortSessionsByPriority((d && d.managed && Array.isArray(d.managed.sessions)) ? d.managed.sessions : []);
  const workspaceTerminals = Array.isArray(state.workspaceTerminals) ? state.workspaceTerminals : [];
  const termBySessionId = new Map();
  for (const term of workspaceTerminals) {
    if (term && term.orcaSessionId && term.terminalHandle) {
      termBySessionId.set(String(term.orcaSessionId), term);
    }
  }
  const host = Array.isArray(state.data.hostSessionsOverride)
    ? state.data.hostSessionsOverride
    : ((d && d.host && d.host.sessions) || []);
  const hostSignals = (d && d.host && Array.isArray(d.host.signals)) ? d.host.signals : [];
  const hostCursors = (d && d.host && d.host.cursors && typeof d.host.cursors === 'object') ? d.host.cursors : {};
  const tier = state.sessionTier || 'workflow';
  const wfDet = state.wfDetail;
  const wfArt = state.wfArtifact;
  const hostDet = state.hostDetail;
  const hostSearch = state.hostSearchResults;
  const CHEVRON_SVG = SESSIONS_CHEVRON_SVG;
  const renderWfDetailInner = () => renderSessionWfDetailInner(wfDet, wfArt);
  const renderManagedDetailInner = renderSessionManagedDetailInner;
  const renderHostDetailInner = () => renderSessionHostDetailInner(hostDet);

  const visibleWf = wf.slice(0, 20);
  const visibleHost = host.slice(0, 25);
  const wfMatchedInline = Boolean(wfDet && visibleWf.some((s) => s.id === wfDet.id));
  const hostMatchedInline = Boolean(hostDet && (hostSearch
    ? hostSearch.slice(0, 20).some((h) => (h.session || h.sessionId || '') === hostDet.session)
    : visibleHost.some((s) => (s.session || s.sessionId || s.id) === hostDet.session)));
  const wfFallbackHtml = (tier === 'workflow' && wfDet && !wfMatchedInline)
    ? `<div class="drawer-card">
        <div class="card-head"><span class="card-title mono">${escapeHtml(wfDet.id || 'Workflow')}</span><button class="btn sm ghost" type="button" id="btn-wf-close">${tr('收起', 'Close')}</button></div>
        ${renderWfDetailInner()}
      </div>` : '';
  const hostFallbackHtml = (tier === 'host' && hostDet && !hostMatchedInline)
    ? `<div class="drawer-card">
        <div class="card-head"><span class="card-title mono">${escapeHtml(hostDet.host || 'host')} · ${escapeHtml(hostDet.session || '')}</span><button class="btn sm ghost" type="button" id="btn-host-close">${tr('收起', 'Close')}</button></div>
        ${renderHostDetailInner()}
      </div>` : '';

  body.innerHTML = `
    ${renderNoticeBanner()}
    <div class="chip-bar" role="group" aria-label="${tr('会话层级切换', 'Session tier')}">
      <button type="button" class="chip ${tier === 'workflow' ? 'active' : ''}" data-session-tier="workflow">${tr('工作流', 'Workflow')} (${wf.length})</button>
      <button type="button" class="chip ${tier === 'terminals' ? 'active' : ''}" data-session-tier="terminals">${tr('终端', 'Terminals')} (${workspaceTerminals.length})</button>
      <button type="button" class="chip ${tier === 'managed' ? 'active' : ''}" data-session-tier="managed">${tr('后台代理', 'Agents')} (${managedSessions.length})</button>
      <button type="button" class="chip ${tier === 'host' ? 'active' : ''}" data-session-tier="host">${tr('宿主历史', 'Host')} (${host.length})</button>
    </div>
    ${tier === 'workflow' ? `
      ${wfFallbackHtml}
      <div class="card">
        <div class="card-head"><span class="card-title">${tr('工作流会话', 'Workflow Sessions')}</span><span class="pill">${wf.length}</span></div>
        ${visibleWf.length ? visibleWf.map((s) => {
          const isOpen = Boolean(wfDet && wfDet.id === s.id);
          return `<div class="row-item accordion ${isOpen ? 'expanded' : ''}">
            <div class="row-main row-toggle" data-wf-id="${escapeHtml(s.id)}" aria-expanded="${isOpen ? 'true' : 'false'}">
              <div class="row-body">
                <span class="row-title clamp-2">${escapeHtml(s.objective || s.title || s.id)}</span>
                <div class="mono muted">${escapeHtml(s.id)} · ${tr('步骤', 'steps')} ${s.completed_steps ?? 0}/${s.step_count ?? 0}${s.pending_decision ? ` · ${tr('待裁决', 'Decision')}` : ''}</div>
              </div>
              <div class="row-aside">
                <span class="pill ${statusPillClass(s.status)}">${escapeHtml(tStatus(s.status))}</span>
                ${CHEVRON_SVG}
              </div>
            </div>
            ${isOpen ? `<div class="row-expand">${renderWfDetailInner()}</div>` : ''}
          </div>`;
        }).join('') : `<div class="muted">${tr('暂无工作流会话', 'No workflow sessions yet')}</div>`}
      </div>
    ` : ''}
    ${tier === 'terminals' ? `
      <div class="card">
        <div class="card-head">
          <span class="card-title">${tr('当前工作区终端会话', 'Workspace Terminal Sessions')} ${helpIcon(tr('列出当前 Orca 工作区中活跃的终端与 Agent 会话，点击「跳终端」可直接聚焦切换到对应终端标签页。', 'Lists active terminals and agent sessions in the current Orca workspace. Click Focus to jump straight to that terminal tab.'))}</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <button class="btn sm" type="button" id="btn-term-refresh" ${state.workspaceTerminalsLoading ? 'disabled' : ''} data-tip="${tr('重新扫描当前工作区正在运行的 Orca 终端与 Agent 会话', 'Rescan active Orca terminals and agent sessions in this workspace')}">${state.workspaceTerminalsLoading ? tr('刷新中…', 'Refreshing…') : tr('刷新终端', 'Refresh')}</button>
            <span class="pill">${workspaceTerminals.length}</span>
          </div>
        </div>
        ${state.workspaceTerminalsError ? `<div class="err-box">${escapeHtml(state.workspaceTerminalsError)}</div>` : ''}
        ${state.workspaceTerminalsLoading && !workspaceTerminals.length
          ? `<div class="muted">${tr('正在读取当前工作区终端…', 'Loading workspace terminals…')}</div>`
          : (workspaceTerminals.length ? workspaceTerminals.map((term) => {
            const stKey = String(term.state || '').toLowerCase();
            const stText = stKey === 'working'
              ? tr('运行中', 'Working')
              : (stKey === 'blocked' || stKey === 'waiting')
                ? tr('待处理', 'Waiting')
                : stKey === 'done'
                  ? tr('已完成', 'Done')
                  : (term.connected === false ? tr('已断开', 'Offline') : tr('终端', 'Terminal'));
            const stCls = stKey === 'working'
              ? 'warn'
              : (stKey === 'blocked' || stKey === 'waiting')
                ? 'err'
                : stKey === 'done'
                  ? 'ok'
                  : '';
            const busyFocus = state.runningKey === `focus-term:${term.terminalHandle}`;
            return `<div class="row-item">
              <div class="row-main">
                <div class="row-body">
                  <span class="row-title clamp-2">${escapeHtml(term.title || term.terminalHandle)}</span>
                  <div class="mono muted">${escapeHtml([term.agent || 'shell', term.orcaSessionId ? shortLabel(term.orcaSessionId, 16) : shortLabel(term.terminalHandle, 18)].filter(Boolean).join(' · '))}</div>
                  ${term.preview ? `<div class="muted clamp-2" style="font-size:11px;">${escapeHtml(term.preview)}</div>` : ''}
                </div>
                <div class="row-aside">
                  <span class="pill ${stCls}">${escapeHtml(stText)}</span>
                  <button class="btn sm" type="button" data-focus-terminal="${escapeHtml(term.terminalHandle)}" ${busyFocus ? 'disabled' : ''} data-tip="${tr('一键切换到此 Orca 终端标签页', 'Jump directly to this Orca terminal tab')}">${busyFocus ? tr('切换中…', 'Focusing…') : tr('跳终端', 'Focus')}</button>
                </div>
              </div>
            </div>`;
          }).join('') : `<div class="muted">${tr('当前工作区暂未检测到活跃的 Orca 终端', 'No active Orca terminals detected in this workspace')}</div>`)}
      </div>
    ` : ''}
    ${tier === 'managed' ? `
      <div class="card">
        <div class="card-head">
          <span class="card-title">${tr('Evolve 后台代理观测', 'Background Managed Agents')} ${helpIcon(tr('展示由 Evolve CLI / 编排流派发的受管子代理会话，支持查看回合与中断/清理；新建代理与 Worktree 请直接使用 Orca 原生入口。', 'Observes Evolve CLI managed agents with turn history and interrupt/close controls. Create new agents/worktrees natively in Orca.'))}</span>
          <span class="pill">${managedSessions.length}</span>
        </div>
        ${managedSessions.length ? managedSessions.map((ag) => {
          const isOpen = state.managedDetailId === ag.id;
          return `<div class="row-item accordion ${isOpen ? 'expanded' : ''}">
            <div class="row-main row-toggle" data-ag-id="${escapeHtml(ag.id)}" aria-expanded="${isOpen ? 'true' : 'false'}">
              <div class="row-body">
                <span class="row-title mono">${escapeHtml(ag.id)}</span>
                <div class="mono muted">${escapeHtml(ag.provider)} · ${escapeHtml(tMode(ag.mode || 'analysis'))} · ${(ag.turns || []).length} ${tr('回合', 'turns')}</div>
              </div>
              <div class="row-aside">
                <span class="pill ${statusPillClass(ag.status)}">${escapeHtml(tStatus(ag.status))}</span>
                ${CHEVRON_SVG}
              </div>
            </div>
            ${isOpen ? `<div class="row-expand">${renderManagedDetailInner(ag)}</div>` : ''}
          </div>`;
        }).join('') : `<div class="muted">${tr('当前无 Evolve 后台受管代理；日常启动代理或创建隔离 Worktree 请直接使用 Orca 原生功能。', 'No active Evolve background agents. Launch agents and worktrees natively in Orca.')}</div>`}
      </div>
      ${state.agentLogs.length ? `<div class="card">
        <div class="card-head">
          <span class="card-title">${tr('实时代理事件流', 'Live Agent SSE Log')}</span>
          <div style="display:flex;gap:4px;align-items:center;">
            <span class="pill">${state.agentLogs.length}</span>
            <button class="btn sm ghost" type="button" id="btn-clear-ag-logs">${tr('清空', 'Clear')}</button>
          </div>
        </div>
        <pre class="code-preview" style="max-height:180px;">${escapeHtml(state.agentLogs.slice(-80).join('\n'))}</pre>
      </div>` : ''}
    ` : ''}
    ${tier === 'host' ? `
      ${hostFallbackHtml}
      <div class="card">
        <div class="card-head">
          <span class="card-title">${tr('宿主历史会话', 'Host Transcripts')}</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <button class="btn sm" type="button" id="btn-host-sync" ${state.runningKey === 'host-sync' ? 'disabled' : ''} data-tip="${tr('扫描本机 AI 宿主会话记录，增量同步最新对话历史', 'Scan local AI host transcripts and incrementally sync new sessions')}">${state.runningKey === 'host-sync' ? tr('同步中…', 'Syncing…') : (state.hostFilter ? `${tr('同步', 'Sync')} ${escapeHtml(state.hostFilter)}` : tr('同步全部', 'Sync All'))}</button>
            <span class="pill">${host.length}</span>
          </div>
        </div>
        <div class="chip-bar">
          ${[
            { id: '', label: tr('全部宿主', 'All hosts') },
            { id: 'codex', label: 'codex' },
            { id: 'claude', label: 'claude' },
            { id: 'agy', label: 'agy' },
          ].map((h) => `<button type="button" class="chip ${state.hostFilter === h.id ? 'active' : ''}" data-host-filter="${h.id}">${h.label}</button>`).join('')}
        </div>
        <form id="host-search-form" class="search-row">
          <input id="host-search-input" class="input" type="search" placeholder="${tr('搜索宿主对话历史…', 'Search host transcripts…')}" value="${escapeHtml(state.hostQuery)}" />
          <button class="btn" type="submit">${tr('搜索', 'Search')}</button>
        </form>
        <div class="field-row" style="gap:10px;">
          <label class="check-label"><input type="checkbox" id="chk-host-all-projects" ${state.sessionAllProjects ? 'checked' : ''} /> ${tr('跨项目', 'All projects')}</label>
          <label class="check-label"><input type="checkbox" id="chk-host-signals" ${state.hostSignalsOnly ? 'checked' : ''} /> ${tr('仅含信号', 'Signals only')}</label>
          <label class="check-label"><input type="checkbox" id="chk-host-regex" ${state.hostRegex ? 'checked' : ''} /> ${tr('正则', 'Regex')}</label>
          <label class="check-label"><input type="checkbox" id="chk-host-tools" ${state.hostIncludeTools ? 'checked' : ''} /> ${tr('含工具调用', 'Include tools')}</label>
        </div>
        ${hostSearch ? `
          <div class="card-head" style="padding-top:2px;">
            <span class="muted">${tr('搜索结果', 'Search Results')} (${hostSearch.length})</span>
            <button class="btn sm ghost" type="button" id="btn-host-search-clear">${tr('返回全部', 'Show All')}</button>
          </div>
          ${hostSearch.length ? hostSearch.slice(0, 20).map((hit) => {
            const sid = hit.session || hit.sessionId || '';
            const isOpen = Boolean(hostDet && hostDet.session === sid);
            return `<div class="row-item accordion ${isOpen ? 'expanded' : ''}">
              <div class="row-main row-toggle" data-host-session="${escapeHtml(sid)}" data-host-name="${escapeHtml(hit.host || '')}" aria-expanded="${isOpen ? 'true' : 'false'}">
                <div class="row-body">
                  <div class="row-title clamp-2">${escapeHtml(String(hit.snippet || hit.content || sid).slice(0, 140))}</div>
                  <div class="mono muted">${escapeHtml(hit.host || '')} · ${escapeHtml(sid)}</div>
                </div>
                <div class="row-aside">
                  <span class="pill">${escapeHtml(hit.host || 'host')}</span>
                  ${CHEVRON_SVG}
                </div>
              </div>
              ${isOpen ? `<div class="row-expand">${renderHostDetailInner()}</div>` : ''}
            </div>`;
          }).join('') : `<div class="muted">${tr('无匹配历史片段', 'No matching transcript hits')}</div>`}
        ` : (visibleHost.length ? visibleHost.map((s) => {
          const sid = s.session || s.sessionId || s.id;
          const isOpen = Boolean(hostDet && hostDet.session === sid);
          const matchedTerm = sid ? termBySessionId.get(String(sid)) : null;
          const busyFocus = Boolean(matchedTerm && state.runningKey === `focus-term:${matchedTerm.terminalHandle}`);
          return `<div class="row-item accordion ${isOpen ? 'expanded' : ''}">
            <div class="row-main row-toggle" data-host-session="${escapeHtml(sid)}" data-host-name="${escapeHtml(s.host || '')}" aria-expanded="${isOpen ? 'true' : 'false'}">
              <div class="row-body">
                <span class="row-title clamp-2">${escapeHtml(s.title || sid)}</span>
                <div class="mono muted">${escapeHtml(sid)} · ${tr('消息', 'msgs')}:${s.message_count ?? '?'}${s.error_count ? ` · ${tr('错误', 'err')}:${s.error_count}` : ''}</div>
              </div>
              <div class="row-aside">
                ${matchedTerm ? `<button class="btn sm" type="button" data-focus-terminal="${escapeHtml(matchedTerm.terminalHandle)}" ${busyFocus ? 'disabled' : ''} data-tip="${tr('一键切换到关联的在线 Orca 终端', 'Jump to the live Orca terminal running this session')}">${busyFocus ? tr('切换中…', 'Focusing…') : tr('跳终端', 'Focus')}</button>` : ''}
                <span class="pill ${s.error_count > 0 ? 'err' : ''}">${escapeHtml(s.host || 'host')}</span>
                ${CHEVRON_SVG}
              </div>
            </div>
            ${isOpen ? `<div class="row-expand">${renderHostDetailInner()}</div>` : ''}
          </div>`;
        }).join('') : `<div class="muted">${tr('暂无宿主历史会话', 'No host transcripts found')}</div>`)}
      </div>
      ${(hostSignals.length || Object.keys(hostCursors).length) ? `<details class="card">
        <summary class="card-title" style="cursor:pointer;">${tr('宿主同步游标与自进化信号', 'Host Cursors & Evolve Signals')} (${hostSignals.length} ${tr('信号', 'signals')} · ${Object.keys(hostCursors).length} ${tr('游标', 'cursors')})</summary>
        ${hostSignals.length ? `<div class="lineage-grid" style="margin-top:6px;">
          ${hostSignals.slice(0, 12).map((sig) => `<div class="row-item">
            <div class="row-main">
              <div class="row-body">
                <div class="row-title clamp-2">${escapeHtml(sig.summary || sig.snippet || sig.signal || sig.id || '')}</div>
                <div class="mono muted">${escapeHtml(sig.host || '')} · ${escapeHtml(sig.session || '')}</div>
              </div>
              <div class="row-aside">
                <span class="pill warn">${escapeHtml(tKind(sig.kind || sig.type || 'signal'))}</span>
              </div>
            </div>
          </div>`).join('')}
        </div>` : ''}
        ${Object.keys(hostCursors).length ? `<pre class="code-preview" style="margin-top:6px;max-height:140px;">${escapeHtml(JSON.stringify(hostCursors, null, 2))}</pre>` : ''}
      </details>` : ''}
    ` : ''}`;

  bindSessionsTabEvents(body);
}

let hostSearchSeq = 0;

function bindSessionsTabEvents(body) {
  bindNoticeClose();
  body.querySelectorAll('[data-session-tier]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTier = btn.dataset.sessionTier || 'workflow';
      if (nextTier === state.sessionTier) return;
      state.sessionTier = nextTier;
      const hasBase = Boolean(state.data.sessions && !state.tabDirty.sessions);
      if (hasBase && nextTier === 'workflow') {
        renderBody();
        return;
      }
      if (nextTier === 'terminals') {
        renderBody();
        if (typeof loadWorkspaceTerminals === 'function') {
          void loadWorkspaceTerminals(!state.workspaceTerminalsLoaded);
        }
        return;
      }
      if (hasBase && nextTier === 'host' && !state.hostFilter && !state.hostSignalsOnly) {
        renderBody();
        return;
      }
      if (hasBase && nextTier === 'managed') {
        if (state.data.sessions.managed) {
          renderBody();
          return;
        }
        renderBody();
        const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
        void api('GET', '/api/v1/sessions/managed')
          .then((managed) => {
            if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
            if (managed && state.data.sessions) {
              state.data.sessions.managed = managed;
              if (state.tab === 'sessions' && state.sessionTier === 'managed') renderBody();
            }
          })
          .catch(() => {});
        return;
      }
      void loadActiveTab();
    });
  });
  body.querySelectorAll('[data-wf-step]').forEach((el) => {
    el.addEventListener('click', () => {
      const sid = el.dataset.wfStep;
      state.wfSelectedStepId = state.wfSelectedStepId === sid ? null : sid;
      renderBody();
    });
  });
  body.querySelectorAll('[data-open-kb]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void openKbItem({ id: btn.dataset.openKb, scope: state.kbScope });
    });
  });
  body.querySelectorAll('[data-wf-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.wfId;
      if (state.wfDetail && state.wfDetail.id === id) {
        wfDetailSeq += 1;
        state.wfDetail = null;
        state.wfSelectedStepId = null;
        state.wfExecProgress = null;
        state.wfArtifact = null;
        renderBody();
        return;
      }
      state.wfArtifact = null;
      state.wfSelectedStepId = null;
      state.wfExecProgress = null;
      void loadWorkflowDetail(id);
    });
  });
  body.querySelectorAll('[data-wf-retry]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.wfRetry || (state.wfDetail && state.wfDetail.id) || '';
      if (!id) return;
      void loadWorkflowDetail(id, { forceProgress: true });
    });
  });
  const wfCloseBtn = $('btn-wf-close');
  if (wfCloseBtn) {
    wfCloseBtn.addEventListener('click', () => {
      invalidateWorkflowDetailRequests();
      state.wfDetail = null;
      state.wfArtifact = null;
      renderBody();
    });
  }
  const wfArtCloseBtn = $('btn-wf-art-close');
  if (wfArtCloseBtn) {
    wfArtCloseBtn.addEventListener('click', () => {
      state.wfArtifact = null;
      renderBody();
    });
  }
  body.querySelectorAll('[data-wf-progress-fold]').forEach((detailsEl) => {
    detailsEl.addEventListener('toggle', () => {
      const k = detailsEl.dataset.wfProgressFold || '';
      if (!k) return;
      if (!state.wfProgressExpanded || typeof state.wfProgressExpanded !== 'object') {
        state.wfProgressExpanded = {};
      }
      state.wfProgressExpanded[k] = Boolean(detailsEl.open);
    });
  });
  body.querySelectorAll('[data-wf-progress-refresh]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (state.wfDetail && state.wfDetail.data) {
        void loadWorkflowExecutionProgress(state.wfDetail.data, true);
      }
    });
  });
  body.querySelectorAll('[data-wf-artifacts-fold]').forEach((detailsEl) => {
    detailsEl.addEventListener('toggle', () => {
      const sid = detailsEl.dataset.wfArtifactsFold || '';
      if (!sid) return;
      if (!state.wfArtifactsExpanded || typeof state.wfArtifactsExpanded !== 'object') {
        state.wfArtifactsExpanded = {};
      }
      state.wfArtifactsExpanded[sid] = Boolean(detailsEl.open);
    });
  });
  body.querySelectorAll('[data-wf-artifact]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!state.wfDetail) return;
      const reqSessionId = state.wfDetail.id;
      const artifactId = btn.dataset.wfArtifact;
      const label = btn.dataset.wfArtifactLabel || artifactId;
      const runId = btn.dataset.wfRunId || '';
      void openArtifactModal(reqSessionId, artifactId, label, runId);
    });
  });
  bindSkillActionButtons(body, {
    'wf-resume': () => {
      if (!state.wfDetail || !state.wfDetail.data) return;
      const s = state.wfDetail.data;
      openLaunchAgentModal({
        title: tr('Agent 续跑工作流会话', 'Resume Workflow Session w/ Agent'),
        scopeLabel: tr(`工作流 ${s.id}（ew-orchestrate）`, `Workflow ${s.id} (ew-orchestrate)`),
        prompt: buildWfResumePrompt(s),
      });
    },
    'host-evolve': () => {
      if (!state.hostDetail) return;
      openLaunchAgentModal({
        title: tr('Agent 执行 /workflow-evolve 分析', 'Analyze Session w/ /workflow-evolve'),
        scopeLabel: tr(
          `宿主会话 ${shortLabel(state.hostDetail.session, 24)}${state.hostDetail.host ? ` (${state.hostDetail.host})` : ''}`,
          `Host session ${shortLabel(state.hostDetail.session, 24)}${state.hostDetail.host ? ` (${state.hostDetail.host})` : ''}`,
        ),
        prompt: buildHostEvolvePrompt(state.hostDetail),
      });
    },
  });

  const wfCompleteBtn = $('btn-wf-complete');
  if (wfCompleteBtn && state.wfDetail) {
    wfCompleteBtn.addEventListener('click', async () => {
      if (!state.wfDetail) return;
      const wfId = state.wfDetail.id;
      const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
      wfCompleteBtn.disabled = true;
      try {
        const rev = state.wfDetail.data && typeof state.wfDetail.data.orchestration_revision === 'number'
          ? state.wfDetail.data.orchestration_revision
          : undefined;
        await api('POST', '/api/v1/sessions/workflow/complete', {
          body: {
            sessionId: wfId,
            ...(rev !== undefined ? { revision: rev } : {}),
          },
        });
        if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
        state.notice = { tone: 'ok', title: tr('工作流会话已完结并触发收尾入队', 'Workflow session completed & closeout queued'), detail: wfId };
        if (state.wfDetail && state.wfDetail.id === wfId) state.wfDetail = null;
        await refreshAll();
      } catch (err) {
        if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
        state.notice = { tone: 'err', title: tr('完结会话失败', 'Failed to complete session'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  }
  const wfDecideForm = $('wf-decide-form');
  if (wfDecideForm && state.wfDetail && state.wfDetail.data) {
    wfDecideForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.wfDetail || !state.wfDetail.data) return;
      const fd = new FormData(wfDecideForm);
      const decisionId = wfDecideForm.dataset.decisionId;
      if (!decisionId) return;
      const targetStepId = String(fd.get('targetStepId') || '').trim();
      const confRaw = String(fd.get('confidence') || '').trim();
      const confidence = confRaw !== '' && Number.isFinite(Number(confRaw)) ? Number(confRaw) : undefined;
      const rev = typeof state.wfDetail.data.orchestration_revision === 'number' ? state.wfDetail.data.orchestration_revision : undefined;
      const wfId = state.wfDetail.id;
      const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
      try {
        await api('POST', '/api/v1/sessions/workflow/decide', {
          body: {
            sessionId: wfId,
            decisionId,
            verdict: String(fd.get('verdict') || 'proceed'),
            summary: String(fd.get('summary') || '').trim(),
            ...(rev !== undefined ? { revision: rev } : {}),
            ...(targetStepId ? { targetStepId } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
          },
        });
        if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
        state.notice = { tone: 'ok', title: tr('决策已提交', 'Decision submitted'), detail: decisionId };
        try {
          const fresh = await api('GET', '/api/v1/sessions/workflow', { query: { id: wfId } });
          if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
          if (state.wfDetail && state.wfDetail.id === wfId) {
            state.wfDetail = { loading: false, error: null, id: wfId, data: fresh };
          }
        } catch {
          if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
          if (state.wfDetail && state.wfDetail.id === wfId) state.wfDetail = null;
        }
        await refreshAll();
      } catch (err) {
        if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
        state.notice = { tone: 'err', title: tr('提交决策失败', 'Failed to submit decision'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  }
  const wfTransForm = $('wf-transition-form');
  if (wfTransForm && state.wfDetail && state.wfDetail.data) {
    wfTransForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.wfDetail || !state.wfDetail.data) return;
      const fd = new FormData(wfTransForm);
      const runs = Array.isArray(state.wfDetail.data.runs) ? state.wfDetail.data.runs : [];
      const activeRun = runs.find((r) => r.status === 'running' || r.status === 'blocked') || (state.wfDetail.data.active_run ? { id: state.wfDetail.data.active_run } : null);
      if (!activeRun) return;
      const rev = typeof state.wfDetail.data.orchestration_revision === 'number' ? state.wfDetail.data.orchestration_revision : undefined;
      const runRev = typeof activeRun.revision === 'number' ? activeRun.revision : undefined;
      const wfId = state.wfDetail.id;
      const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
      try {
        await api('POST', '/api/v1/sessions/workflow/transition', {
          body: {
            sessionId: wfId,
            runId: activeRun.id,
            status: String(fd.get('status') || 'cancelled'),
            reason: String(fd.get('reason') || '').trim(),
            ...(rev !== undefined ? { revision: rev } : {}),
            ...(runRev !== undefined ? { runRevision: runRev } : {}),
          },
        });
        if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
        state.notice = { tone: 'ok', title: tr('Run 状态已流转', 'Run transitioned'), detail: activeRun.id };
        try {
          const fresh = await api('GET', '/api/v1/sessions/workflow', { query: { id: wfId } });
          if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
          if (state.wfDetail && state.wfDetail.id === wfId) {
            state.wfDetail = { loading: false, error: null, id: wfId, data: fresh };
          }
        } catch {
          if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
          if (state.wfDetail && state.wfDetail.id === wfId) state.wfDetail = null;
        }
        await refreshAll();
      } catch (err) {
        if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
        state.notice = { tone: 'err', title: tr('流转 Run 失败', 'Failed to transition run'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  }
  body.querySelectorAll('[data-ag-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.dataset.agId;
      state.managedDetailId = state.managedDetailId === id ? null : id;
      renderBody();
    });
  });
  body.querySelectorAll('[data-ag-interrupt]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sessionId = btn.dataset.agInterrupt;
      state.runningKey = `ag-op:${sessionId}`;
      renderBody();
      try {
        await api('POST', '/api/v1/sessions/managed/interrupt', { body: { sessionId, reason: 'Interrupted from Evolve Studio' } });
        state.runningKey = null;
        state.notice = { tone: 'ok', title: tr('已发送中断信号', 'Interrupt signal sent'), detail: sessionId };
        await refreshAll();
      } catch (err) {
        state.runningKey = null;
        state.notice = { tone: 'err', title: tr('中断代理失败', 'Failed to interrupt agent'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      } finally {
        state.runningKey = null;
      }
    });
  });
  body.querySelectorAll('[data-ag-close]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sessionId = btn.dataset.agClose;
      const removeWorktree = btn.dataset.agHasWt === '1';
      state.runningKey = `ag-op:${sessionId}`;
      renderBody();
      try {
        await api('POST', '/api/v1/sessions/managed/close', { body: { sessionId, removeWorktree } });
        if (state.managedDetailId === sessionId) state.managedDetailId = null;
        state.runningKey = null;
        state.notice = { tone: 'ok', title: tr('已关闭代理会话', 'Agent session closed'), detail: sessionId };
        await refreshAll();
      } catch (err) {
        state.runningKey = null;
        state.notice = { tone: 'err', title: tr('关闭代理会话失败', 'Failed to close agent session'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      } finally {
        state.runningKey = null;
      }
    });
  });
  const clearLogsBtn = $('btn-clear-ag-logs');
  if (clearLogsBtn) {
    clearLogsBtn.addEventListener('click', () => {
      state.agentLogs = [];
      renderBody();
    });
  }
  const hostSyncBtn = $('btn-host-sync');
  if (hostSyncBtn) {
    hostSyncBtn.addEventListener('click', async () => {
      state.runningKey = 'host-sync';
      state.notice = null;
      renderBody();
      try {
        await api('POST', '/api/v1/sessions/host/sync', {
          body: { host: state.hostFilter || 'all' },
          timeoutMs: 115000,
        });
        state.notice = { tone: 'ok', title: tr(`宿主历史同步完成 (${state.hostFilter || '全部'})`, `Host history synced (${state.hostFilter || 'all'})`), detail: '' };
      } catch (err) {
        state.notice = { tone: 'err', title: tr('同步宿主历史失败', 'Failed to sync host history'), detail: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        await refreshAll();
      }
    });
  }
  body.querySelectorAll('[data-host-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.hostFilter = btn.dataset.hostFilter || '';
      state.hostSearchResults = null;
      void loadActiveTab();
    });
  });
  const chkAllProj = $('chk-host-all-projects');
  if (chkAllProj) {
    chkAllProj.addEventListener('change', () => {
      state.sessionAllProjects = chkAllProj.checked;
      state.hostSearchResults = null;
      void loadActiveTab();
    });
  }
  const chkSig = $('chk-host-signals');
  if (chkSig) {
    chkSig.addEventListener('change', () => {
      state.hostSignalsOnly = chkSig.checked;
      state.hostSearchResults = null;
      void loadActiveTab();
    });
  }
  const chkRegex = $('chk-host-regex');
  if (chkRegex) {
    chkRegex.addEventListener('change', () => {
      state.hostRegex = chkRegex.checked;
    });
  }
  const chkTools = $('chk-host-tools');
  if (chkTools) {
    chkTools.addEventListener('change', () => {
      state.hostIncludeTools = chkTools.checked;
      if (state.hostDetail && state.hostDetail.session) {
        void loadHostDetailPage(state.hostDetail.session, state.hostDetail.host, state.hostDetail.page || 1);
      }
    });
  }
  const loadHostDetailPage = async (session, hostName, pageNum) => {
    const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
    const p = Math.max(1, Number(pageNum) || 1);
    const reqTools = Boolean(state.hostIncludeTools);
    state.hostDetail = { loading: true, error: null, session, host: hostName, page: p, includeTools: reqTools, data: null };
    renderBody();
    try {
      const data = await api('GET', '/api/v1/sessions/host/show', {
        query: {
          session,
          ...(hostName ? { host: hostName } : {}),
          ...(state.sessionAllProjects ? { allProjects: true } : {}),
          ...(reqTools ? { includeTools: true } : {}),
          page: p,
          limit: 30,
        },
      });
      if (
        (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs)
        || !state.hostDetail
        || state.hostDetail.session !== session
        || state.hostDetail.page !== p
        || Boolean(state.hostDetail.includeTools) !== reqTools
      ) return;
      state.hostDetail = { loading: false, error: null, session, host: hostName || (data && data.host), page: p, includeTools: reqTools, data };
    } catch (err) {
      if (
        (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs)
        || !state.hostDetail
        || state.hostDetail.session !== session
        || state.hostDetail.page !== p
      ) return;
      state.hostDetail = { loading: false, error: err instanceof Error ? err.message : String(err), session, host: hostName, page: p, includeTools: reqTools, data: null };
    }
    renderBody();
  };
  const hostSearchForm = $('host-search-form');
  if (hostSearchForm) {
    hostSearchForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = $('host-search-input').value.trim();
      state.hostQuery = q;
      const seq = ++hostSearchSeq;
      if (!q) {
        state.hostSearchResults = null;
        renderBody();
        return;
      }
      const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
      try {
        const res = await api('GET', '/api/v1/sessions/host/search', {
          query: {
            q,
            ...(state.hostFilter ? { host: state.hostFilter } : {}),
            ...(state.sessionAllProjects ? { allProjects: true } : {}),
            ...(state.hostSignalsOnly ? { signalsOnly: true } : {}),
            ...(state.hostRegex ? { regex: true } : {}),
            ...(state.hostIncludeTools ? { includeTools: true } : {}),
            limit: 20,
          },
        });
        if (seq !== hostSearchSeq || (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs)) return;
        state.hostSearchResults = Array.isArray(res) ? res : (res && (res.hits || res.results || res.matches)) || [];
      } catch (err) {
        if (seq !== hostSearchSeq || (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs)) return;
        state.notice = { tone: 'err', title: tr('搜索宿主历史失败', 'Failed to search host history'), detail: err instanceof Error ? err.message : String(err) };
      }
      renderBody();
    });
  }
  const hostSearchInput = $('host-search-input');
  if (hostSearchInput) {
    hostSearchInput.addEventListener('search', () => {
      if (!hostSearchInput.value.trim() && (state.hostQuery || state.hostSearchResults)) {
        hostSearchSeq += 1;
        state.hostQuery = '';
        state.hostSearchResults = null;
        renderBody();
      }
    });
  }
  const hostSearchClear = $('btn-host-search-clear');
  if (hostSearchClear) {
    hostSearchClear.addEventListener('click', () => {
      hostSearchSeq += 1;
      state.hostQuery = '';
      state.hostSearchResults = null;
      renderBody();
    });
  }
  body.querySelectorAll('[data-host-session]').forEach((el) => {
    el.addEventListener('click', () => {
      const session = el.dataset.hostSession;
      const hostName = el.dataset.hostName || undefined;
      if (!session) return;
      if (state.hostDetail && state.hostDetail.session === session) {
        state.hostDetail = null;
        renderBody();
        return;
      }
      void loadHostDetailPage(session, hostName, 1);
    });
  });
  body.querySelectorAll('[data-host-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.hostDetail) return;
      void loadHostDetailPage(state.hostDetail.session, state.hostDetail.host, Number(btn.dataset.hostPage));
    });
  });
  const hostCloseBtn = $('btn-host-close');
  if (hostCloseBtn) {
    hostCloseBtn.addEventListener('click', () => {
      state.hostDetail = null;
      renderBody();
    });
  }
  const termRefreshBtn = $('btn-term-refresh');
  if (termRefreshBtn) {
    termRefreshBtn.addEventListener('click', () => {
      if (typeof loadWorkspaceTerminals === 'function') {
        void loadWorkspaceTerminals(true);
      }
    });
  }
  body.querySelectorAll('[data-focus-terminal]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const handle = btn.dataset.focusTerminal;
      if (!handle || !window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') return;
      const runKey = `focus-term:${handle}`;
      state.runningKey = runKey;
      state.notice = null;
      renderBody();
      try {
        const res = await window.orca.plugin.request('panel.focusTerminal', { terminalHandle: handle }, { timeoutMs: 12000 });
        state.runningKey = null;
        if (!res || !res.focused) {
          state.notice = {
            tone: 'err',
            title: tr('切换终端失败', 'Failed to focus terminal'),
            detail: (res && res.error) || tr('目标终端可能已关闭，请刷新终端列表', 'Target terminal may have closed; refresh the terminal list'),
          };
        }
      } catch (err) {
        state.runningKey = null;
        state.notice = {
          tone: 'err',
          title: tr('切换终端失败', 'Failed to focus terminal'),
          detail: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (state.runningKey === runKey) state.runningKey = null;
        renderBody();
      }
    });
  });
  body.querySelectorAll('[data-host-harvest]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sessionId = btn.dataset.hostHarvest;
      const hostName = btn.dataset.hostName || undefined;
      state.runningKey = `host-harvest:${sessionId}`;
      state.notice = null;
      renderBody();
      try {
        await api('POST', '/api/v1/sessions/host/harvest', {
          body: { sessionId, ...(hostName ? { host: hostName } : {}) },
          timeoutMs: 115000,
        });
        state.notice = { tone: 'ok', title: tr('宿主会话提炼完成，可在「待处理」查看候选', 'Host session harvested — review candidates in Inbox'), detail: sessionId };
      } catch (err) {
        state.notice = { tone: 'err', title: tr('宿主会话提炼失败', 'Failed to harvest host session'), detail: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        await refreshAll();
      }
    });
  });
  return;
}
