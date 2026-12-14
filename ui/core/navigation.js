async function loadSkillGovernance(force = false) {
  if (state.skillLoading) return;
  if (!force && state.skillStatus && state.skillLinks) return;
  state.skillLoading = true;
  state.skillError = null;
  renderBody();
  try {
    const [stRes, linkRes] = await Promise.allSettled([
      runCliJsonAction({ action: 'skill-status', ...(force ? { force: true } : {}) }, 45000),
      runCliJsonAction({ action: 'skill-link-status', ...(force ? { force: true } : {}) }, 45000),
    ]);
    if (stRes.status === 'fulfilled') {
      state.skillStatus = stRes.value.data;
      state.skillCachedFlags.status = Boolean(stRes.value.raw && stRes.value.raw.cached);
    }
    if (linkRes.status === 'fulfilled') {
      state.skillLinks = linkRes.value.data;
      state.skillCachedFlags.links = Boolean(linkRes.value.raw && linkRes.value.raw.cached);
    }
    if (stRes.status === 'rejected' && linkRes.status === 'rejected') {
      const err = stRes.reason || linkRes.reason;
      state.skillError = err instanceof Error ? err.message : String(err);
    }
  } catch (err) {
    state.skillError = err instanceof Error ? err.message : String(err);
  } finally {
    state.skillLoading = false;
    renderBody();
  }
}

async function openSessionTarget(sessionId, tier = 'workflow', hostName = undefined) {
  if (!sessionId) return;
  const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
  state.tab = 'sessions';
  state.sessionTier = tier;
  renderTabs();
  if (!state.data.sessions) {
    await loadActiveTab();
    if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) return;
  }
  if (tier === 'workflow') {
    state.wfArtifact = null;
    state.wfDetail = { loading: true, error: null, id: sessionId, data: null };
    renderBody();
    try {
      const data = await api('GET', '/api/v1/sessions/workflow', { query: { id: sessionId } });
      if ((typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) || !state.wfDetail || state.wfDetail.id !== sessionId) return;
      state.wfDetail = { loading: false, error: null, id: sessionId, data };
    } catch (err) {
      if ((typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) || !state.wfDetail || state.wfDetail.id !== sessionId) return;
      state.wfDetail = { loading: false, error: err instanceof Error ? err.message : String(err), id: sessionId, data: null };
    }
    renderBody();
  } else if (tier === 'managed') {
    state.managedDetailId = sessionId;
    renderBody();
  } else if (tier === 'host') {
    const reqTools = Boolean(state.hostIncludeTools);
    state.hostDetail = { loading: true, error: null, session: sessionId, host: hostName, page: 1, includeTools: reqTools, data: null };
    renderBody();
    try {
      const data = await api('GET', '/api/v1/sessions/host/show', {
        query: {
          session: sessionId,
          ...(hostName ? { host: hostName } : {}),
          ...(state.sessionAllProjects ? { allProjects: true } : {}),
          ...(reqTools ? { includeTools: true } : {}),
          limit: 30,
          page: 1,
        },
      });
      if ((typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) || !state.hostDetail || state.hostDetail.session !== sessionId || state.hostDetail.page !== 1) return;
      state.hostDetail = { loading: false, error: null, session: sessionId, host: hostName || (data && data.host), page: 1, includeTools: reqTools, data };
    } catch (err) {
      if ((typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) || !state.hostDetail || state.hostDetail.session !== sessionId || state.hostDetail.page !== 1) return;
      state.hostDetail = { loading: false, error: err instanceof Error ? err.message : String(err), session: sessionId, host: hostName, page: 1, includeTools: reqTools, data: null };
    }
    renderBody();
  }
}

function renderNoticeBanner() {
  if (!state.notice) return '';
  return `<div class="notice ${state.notice.tone}">
    <div style="min-width:0;flex:1;">
      <div style="font-weight:600;${state.notice.detail ? 'margin-bottom:2px;' : ''}">${escapeHtml(state.notice.title)}</div>
      ${state.notice.detail ? `<div class="muted" style="white-space:pre-wrap;">${escapeHtml(state.notice.detail)}</div>` : ''}
    </div>
    <button class="btn sm ghost" type="button" id="btn-close-notice" style="padding:0 6px;">×</button>
  </div>`;
}

function bindNoticeClose() {
  const btn = $('btn-close-notice');
  if (btn) {
    btn.addEventListener('click', () => {
      state.notice = null;
      renderBody();
    });
  }
}

async function openKbItem(target) {
  const id = typeof target === 'string' ? target : (target && target.id);
  if (!id) return;
  const scope = (typeof target === 'object' && target.scope) ? target.scope : state.kbScope;
  const kind = (typeof target === 'object' && target.kind && target.kind !== 'all') ? target.kind : undefined;
  const switchingTab = state.tab !== 'kb';
  state.tab = 'kb';
  state.kbDetail = { loading: true, error: null, id, scope, kind, data: null, editing: false, confirmDelete: false, rawMode: false, expandedBody: false, copiedBody: false, copiedId: false, lastFeedback: '' };
  renderTabs();
  renderBody();
  if (switchingTab && !state.data.kb) {
    void loadActiveTab();
  }
  try {
    const query = { id, resolved: true, includeMembers: true };
    if (scope) query.scope = scope;
    if (kind) query.kind = kind;
    const detail = await api('GET', '/api/v1/kb/item', { query });
    if (state.kbDetail && state.kbDetail.id === id) {
      state.kbDetail = { loading: false, error: null, id, scope, kind, data: detail, editing: false, confirmDelete: false, rawMode: false, expandedBody: false, copiedBody: false, copiedId: false, lastFeedback: '' };
      renderBody();
    }
  } catch (err) {
    if (state.kbDetail && state.kbDetail.id === id) {
      state.kbDetail.loading = false;
      state.kbDetail.error = err instanceof Error ? err.message : String(err);
      renderBody();
    }
  }
}

function normalizeNeighborList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (raw && (Array.isArray(raw.nodes) ? raw.nodes : Array.isArray(raw.neighbors) ? raw.neighbors : Array.isArray(raw.items) ? raw.items : [])) || [];
  return list
    .map((item) => (item && item.node ? item.node : item))
    .filter((n) => n && typeof n === 'object' && n.id);
}

function shortLabel(str, maxLen) {
  const s = String(str || '');
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function formatTopicLabel(topic, maxLen) {
  const raw = String(topic || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .trim();
  const display = cleaned || raw;
  return typeof maxLen === 'number' && maxLen > 0 ? shortLabel(display, maxLen) : display;
}

function truncateVisual(str, maxUnits) {
  const text = String(str || '');
  if (!text || !maxUnits) return text;
  let units = 0;
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) || 0;
    const w = code > 0x2e7f ? 1.85 : 1;
    if (units + w > maxUnits) {
      return `${out.trimEnd()}…`;
    }
    units += w;
    out += ch;
  }
  return text;
}

const DYNAMIC_LABEL_DELIM_RE = /[-_./:\\\s()[\]]/;

function dynamicCharWidth(ch) {
  const code = ch.codePointAt(0) || 0;
  return code > 0x2e7f ? 1.85 : 1;
}

function measureCharsVisual(chars) {
  let w = 0;
  for (let i = 0; i < chars.length; i += 1) w += dynamicCharWidth(chars[i]);
  return w;
}

function sliceCharsVisual(chars, maxUnits) {
  let w = 0;
  const out = [];
  for (let i = 0; i < chars.length; i += 1) {
    const cw = dynamicCharWidth(chars[i]);
    if (w + cw > maxUnits) break;
    w += cw;
    out.push(chars[i]);
  }
  return out.join('');
}

function commonPrefixChars(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}

function commonSuffixChars(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
  return i;
}

function snapDynamicPrefixCut(chars, rawLen) {
  if (rawLen <= 0) return 0;
  const len = chars.length;
  const clamped = Math.min(rawLen, Math.max(0, len - 2));
  if (clamped <= 0) return 0;
  if (DYNAMIC_LABEL_DELIM_RE.test(chars[clamped - 1])) return clamped;
  if (clamped < len && DYNAMIC_LABEL_DELIM_RE.test(chars[clamped])) return clamped;
  for (let i = clamped - 2; i >= 2; i -= 1) {
    if (DYNAMIC_LABEL_DELIM_RE.test(chars[i])) return i + 1;
  }
  return clamped >= 6 ? clamped : 0;
}

function snapDynamicSuffixCut(chars, rawLen) {
  if (rawLen <= 0) return 0;
  const len = chars.length;
  const clamped = Math.min(rawLen, Math.max(0, len - 2));
  if (clamped <= 0) return 0;
  const start = len - clamped;
  if (DYNAMIC_LABEL_DELIM_RE.test(chars[start])) return clamped;
  if (start > 0 && DYNAMIC_LABEL_DELIM_RE.test(chars[start - 1])) return clamped;
  for (let i = start + 1; i <= len - 3; i += 1) {
    if (DYNAMIC_LABEL_DELIM_RE.test(chars[i])) return len - i;
  }
  return clamped >= 6 ? clamped : 0;
}

function expandPrefixOneToken(chars, pCut) {
  if (pCut <= 0) return 0;
  let pos = pCut - 1;
  while (pos > 0 && DYNAMIC_LABEL_DELIM_RE.test(chars[pos])) pos -= 1;
  while (pos > 0 && !DYNAMIC_LABEL_DELIM_RE.test(chars[pos - 1])) pos -= 1;
  return pos;
}

function expandSuffixOneToken(chars, qCut) {
  if (qCut <= 0) return 0;
  const len = chars.length;
  let pos = len - qCut;
  while (pos < len && DYNAMIC_LABEL_DELIM_RE.test(chars[pos])) pos += 1;
  while (pos < len && !DYNAMIC_LABEL_DELIM_RE.test(chars[pos])) pos += 1;
  return len - pos;
}

function compactDynamicLabels(labels, maxUnits = 22) {
  const list = Array.isArray(labels) ? labels.map((x) => String(x ?? '')) : [];
  if (!list.length) return [];
  const cap = Math.max(8, Number(maxUnits) || 22);
  const charList = list.map((s) => Array.from(s));
  const uniqueMap = new Map();
  for (let i = 0; i < list.length; i += 1) {
    if (!uniqueMap.has(list[i])) uniqueMap.set(list[i], charList[i]);
  }
  const uniqueEntries = Array.from(uniqueMap.entries());
  const totalUnique = uniqueEntries.length;
  const majK = Math.max(2, Math.ceil(totalUnique * 0.5));
  const clusterK = totalUnique >= 4 ? Math.max(3, Math.ceil(totalUnique * 0.25)) : 2;
  const collisionMin = Math.max(6, Math.floor(cap * 0.55));
  const resultByText = new Map();

  for (let u = 0; u < totalUnique; u += 1) {
    const [text, chars] = uniqueEntries[u];
    const totalW = measureCharsVisual(chars);
    if (totalW <= cap) {
      resultByText.set(text, text);
      continue;
    }
    if (totalUnique < 2) {
      resultByText.set(text, `${sliceCharsVisual(chars, cap - 1).trimEnd()}…`);
      continue;
    }

    const lcpVals = [];
    const lcsVals = [];
    for (let v = 0; v < totalUnique; v += 1) {
      if (v === u) continue;
      const other = uniqueEntries[v][1];
      lcpVals.push(commonPrefixChars(chars, other));
      lcsVals.push(commonSuffixChars(chars, other));
    }
    lcpVals.sort((a, b) => b - a);
    lcsVals.sort((a, b) => b - a);

    const pMaj = lcpVals[majK - 2] || 0;
    const qMaj = lcsVals[majK - 2] || 0;
    const pCluster = lcpVals[clusterK - 2] || 0;
    const qCluster = lcsVals[clusterK - 2] || 0;
    const pTop = lcpVals[0] || 0;
    const qTop = lcsVals[0] || 0;

    const pRaw = Math.max(
      pMaj >= 3 ? pMaj : 0,
      pCluster >= 6 ? pCluster : 0,
      pTop >= collisionMin ? pTop : 0,
    );
    const qRaw = Math.max(
      qMaj >= 3 ? qMaj : 0,
      qCluster >= 6 ? qCluster : 0,
      qTop >= collisionMin ? qTop : 0,
    );

    let pCut = snapDynamicPrefixCut(chars, pRaw);
    let qCut = snapDynamicSuffixCut(chars, qRaw);

    if (pCut + qCut > chars.length - 2) {
      const overflow = pCut + qCut - (chars.length - 2);
      if (pCut >= qCut) {
        qCut = Math.max(0, qCut - overflow);
        if (pCut + qCut > chars.length - 2) pCut = Math.max(0, chars.length - 2 - qCut);
      } else {
        pCut = Math.max(0, pCut - overflow);
        if (pCut + qCut > chars.length - 2) qCut = Math.max(0, chars.length - 2 - pCut);
      }
    }

    const formatWithPrefixOnly = (cut) => {
      let effCut = cut;
      const coreChars = chars.slice(effCut);
      const coreHead = coreChars.join('').replace(/\.[^./\\]+$/, '');
      if (coreHead.length < 4 && effCut > 0) {
        const nextCut = expandPrefixOneToken(chars, effCut);
        if (nextCut > 0 && measureCharsVisual(chars.slice(nextCut)) + 1 <= cap) {
          effCut = nextCut;
        }
      }
      const rest = chars.slice(effCut);
      if (measureCharsVisual(rest) + 1 <= cap) {
        return `…${rest.join('')}`;
      }
      return null;
    };

    const formatWithSuffixOnly = (cut) => {
      let effCut = cut;
      const coreChars = chars.slice(0, chars.length - effCut);
      if (coreChars.length < 4 && effCut > 0) {
        const nextCut = expandSuffixOneToken(chars, effCut);
        if (nextCut > 0 && measureCharsVisual(chars.slice(0, chars.length - nextCut)) + 1 <= cap) {
          effCut = nextCut;
        }
      }
      const head = chars.slice(0, chars.length - effCut);
      if (measureCharsVisual(head) + 1 <= cap) {
        return `${head.join('').trimEnd()}…`;
      }
      return null;
    };

    let out = null;
    if (pCut === 0 && qCut === 0) {
      out = `${sliceCharsVisual(chars, cap - 1).trimEnd()}…`;
    } else if (pCut > 0 && qCut === 0) {
      out = formatWithPrefixOnly(pCut);
      if (!out) {
        const rest = chars.slice(pCut);
        out = `…${sliceCharsVisual(rest, cap - 2).trimEnd()}…`;
      }
    } else if (qCut > 0 && pCut === 0) {
      out = formatWithSuffixOnly(qCut);
      if (!out) {
        out = `${sliceCharsVisual(chars, cap - 1).trimEnd()}…`;
      }
    } else {
      if (pCut >= qCut) {
        out = formatWithPrefixOnly(pCut) || formatWithSuffixOnly(qCut);
      } else {
        out = formatWithSuffixOnly(qCut) || formatWithPrefixOnly(pCut);
      }
      if (!out) {
        let effP = pCut;
        let effQ = qCut;
        if (chars.length - effP - effQ < 4) {
          const nextP = expandPrefixOneToken(chars, effP);
          if (nextP > 0 && measureCharsVisual(chars.slice(nextP, chars.length - effQ)) + 2 <= cap) {
            effP = nextP;
          } else {
            const nextQ = expandSuffixOneToken(chars, effQ);
            if (nextQ > 0 && measureCharsVisual(chars.slice(effP, chars.length - nextQ)) + 2 <= cap) {
              effQ = nextQ;
            }
          }
        }
        const core = chars.slice(effP, chars.length - effQ);
        if (measureCharsVisual(core) + 2 <= cap) {
          out = `…${core.join('').trim()}…`;
        } else {
          out = `…${sliceCharsVisual(core, cap - 2).trimEnd()}…`;
        }
      }
    }
    resultByText.set(text, out);
  }

  return list.map((s) => resultByText.get(s) ?? s);
}

function buildKnowledgeLabelIndex() {
  const map = new Map();
  const kbItems = state && state.data && state.data.kb && Array.isArray(state.data.kb.results)
    ? state.data.kb.results
    : [];
  for (const item of kbItems) {
    if (!item || typeof item !== 'object') continue;
    const title = formatKbTitle(item);
    if (!title) continue;
    const meta = {
      title,
      kind: item.kind || item.storageKind || 'kb',
      isCandidate: false,
    };
    const rawId = item.rawId ? String(item.rawId) : '';
    const id = item.id ? String(item.id) : '';
    if (id) map.set(id, meta);
    if (rawId) {
      map.set(rawId, meta);
      if (rawId.startsWith('entries/')) map.set(rawId.slice('entries/'.length), meta);
      else if (item.kind === 'constraint' || item.kind === 'reference' || item.storageKind === 'wiki') {
        map.set(`entries/${rawId}`, meta);
      }
    }
  }
  const harvests = state && state.data && state.data.triage && Array.isArray(state.data.triage.harvests)
    ? state.data.triage.harvests
    : [];
  for (const h of harvests) {
    if (!h || !Array.isArray(h.candidates)) continue;
    const closeoutId = String(h.closeoutId || '');
    for (const cand of h.candidates) {
      if (!cand || typeof cand !== 'object') continue;
      const cid = String(cand.id || cand.candidate_id || '');
      if (!cid) continue;
      const rawTitle = String(cand.title || cand.content || '').replace(/\s+/g, ' ').trim();
      const title = rawTitle ? shortLabel(rawTitle, 72) : '';
      if (!title) continue;
      const meta = {
        title,
        kind: String(cand.candidate_kind || 'candidate'),
        isCandidate: true,
      };
      if (closeoutId) map.set(`candidate:${closeoutId}:${cid}`, meta);
      map.set(`candidate:${cid}`, meta);
      map.set(cid, meta);
    }
  }
  return map;
}

function resolveKnowledgeNodeMeta(rawId, hint = {}, index = null) {
  const id = String(rawId || '');
  const lookup = index || buildKnowledgeLabelIndex();
  const hit = lookup.get(id) || (id.startsWith('entries/') ? lookup.get(id.slice('entries/'.length)) : null);
  if (hit && hit.title) {
    return {
      id,
      label: hit.title,
      kind: hit.kind,
      kindLabel: tKind(hit.kind) || '',
      isCandidate: Boolean(hit.isCandidate || id.startsWith('candidate:')),
      isFallbackHash: false,
    };
  }
  if (id.startsWith('candidate:')) {
    const parts = id.split(':');
    const tail = (parts[2] || parts[1] || id).slice(-6);
    const reasonMatch = String(hint && hint.reason ? hint.reason : '').match(/Harvest candidate \(([^)]+)\)/i);
    const subKind = reasonMatch ? reasonMatch[1].trim() : (hint && hint.kind && hint.kind !== 'candidate' ? hint.kind : '');
    const subLabel = subKind ? tKind(subKind) : '';
    const prefix = subLabel && subLabel !== subKind
      ? tr(`${subLabel}候选`, `${subLabel} cand`)
      : tr('提炼候选', 'Candidate');
    return {
      id,
      label: `${prefix} #${tail}`,
      kind: subKind || 'candidate',
      kindLabel: subLabel || tKind('candidate'),
      isCandidate: true,
      isFallbackHash: true,
    };
  }
  if (id.startsWith('entries/')) {
    return {
      id,
      label: id.slice('entries/'.length),
      kind: 'wiki',
      kindLabel: 'Wiki',
      isCandidate: false,
      isFallbackHash: true,
    };
  }
  const kind = (hint && hint.kind) || '';
  return {
    id,
    label: id,
    kind,
    kindLabel: kind ? tKind(kind) : '',
    isCandidate: false,
    isFallbackHash: /^[0-9a-f-]{16,}$/i.test(id),
  };
}

const KB_WIKI_ICON_SVG = '<svg class="storage-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.2L12.5 5.8V13.5H4V2.5z"/><path d="M9 2.5v3.5h3.5"/><path d="M6.2 8.8h3.6M6.2 11h2.4"/></svg>';
const KB_DB_ICON_SVG = '<svg class="storage-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="8" cy="4.2" rx="4.5" ry="1.8"/><path d="M3.5 4.2v7.6c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4.2"/><path d="M3.5 8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8"/></svg>';

function getKbStorageKind(rec) {
  if (!rec || typeof rec !== 'object') return 'memory';
  if (rec.storageKind === 'wiki') return 'wiki';
  if (rec.storageKind === 'memory') return 'memory';
  if (rec.kind === 'constraint' || rec.kind === 'reference' || rec.kind === 'wiki') return 'wiki';
  if (rec.kind === 'episodic' || rec.kind === 'memory' || rec.recordKind === 'fuzzy') return 'memory';
  const rid = String(rec.rawId || rec.id || '');
  if (rid.startsWith('entries/') || String(rec.path || '').startsWith('wiki/')) return 'wiki';
  return 'memory';
}

function matchesKbStorageFilter(rec, storageFilter) {
  if (!storageFilter || storageFilter === 'all') return true;
  return getKbStorageKind(rec) === storageFilter;
}

function renderKbStorageBadge(rec, opts = {}) {
  const storage = getKbStorageKind(rec);
  const isWiki = storage === 'wiki';
  const label = isWiki
    ? (opts.verbose ? tr('Wiki 文件', 'Wiki File') : 'Wiki')
    : (opts.verbose ? tr('DB 记忆库', 'DB Memory') : 'DB');
  const tip = isWiki
    ? tr('Wiki Markdown 文件（wiki/entries/*.md，受治理草案修改与版本控制）', 'Wiki Markdown file (wiki/entries/*.md, governed via staged proposals)')
    : tr('SQLite 数据库记忆（memory.db，支持热/温/模糊/深层分层与直接编辑）', 'SQLite database memory (memory.db, tiered lifecycle and direct editing)');
  return `<span class="storage-badge ${isWiki ? 'is-wiki' : 'is-db'}" data-tip="${escapeHtml(tip)}">${isWiki ? KB_WIKI_ICON_SVG : KB_DB_ICON_SVG}<span>${escapeHtml(label)}</span></span>`;
}

const MOD_CHEVRON_SVG = '<svg class="row-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>';

function normalizeModuleLayout(saved, defaults, legacyCollapsed = null) {
  const rawOrder = saved && typeof saved === 'object' && Array.isArray(saved.order)
    ? saved.order.filter((id) => defaults.includes(id))
    : [];
  const order = [...new Set([...rawOrder, ...defaults])];
  const collapsed = {};
  const srcCollapsed = (saved && typeof saved === 'object' && saved.collapsed && typeof saved.collapsed === 'object' && !Array.isArray(saved.collapsed))
    ? saved.collapsed
    : (legacyCollapsed && typeof legacyCollapsed === 'object' && !Array.isArray(legacyCollapsed) ? legacyCollapsed : null);
  if (srcCollapsed) {
    for (const id of defaults) {
      if (srcCollapsed[id]) collapsed[id] = true;
    }
  }
  return { order, collapsed };
}

function renderReorderableModules(modDefs, layout, opts) {
  const { modAttr, toggleAttr, moveAttr, dirAttr } = opts;
  const baseOrder = Array.isArray(layout && layout.order) ? layout.order : [];
  const extraIds = Object.keys(modDefs || {}).filter((id) => !baseOrder.includes(id));
  const fullOrder = [...baseOrder, ...extraIds];
  if (layout && extraIds.length) layout.order = fullOrder;
  const visibleIds = fullOrder.filter((id) => Boolean(modDefs && modDefs[id]));
  const html = visibleIds.map((id, idx) => {
    const mod = modDefs[id];
    const collapsed = Boolean(layout && layout.collapsed && layout.collapsed[id]);
    const tip = collapsed ? tr('展开此模块', 'Expand section') : tr('收起此模块', 'Collapse section');
    const tag = mod.tag || 'div';
    const extraAttrs = mod.extraAttrs ? ` ${mod.extraAttrs}` : '';
    const rawControls = String(mod.controlsHtml || '').trim();
    const visibleControlsHtml = rawControls.replace(/<button\b[^>]*\brole=["']menuitem["'][^>]*>[\s\S]*?<\/button>/gi, '');
    const controlCount = visibleControlsHtml
      ? ((visibleControlsHtml.match(/<(?:button|select|a)\b/gi) || []).length || 1)
      : 0;
    const headClasses = [
      'cg-mod-head',
      controlCount > 0 ? 'has-controls' : '',
      controlCount > 1 ? 'has-multi-controls' : '',
    ].filter(Boolean).join(' ');
    const manyAttr = controlCount > 2 ? ' data-many-controls="1"' : '';
    return `<${tag}${extraAttrs} class="card cg-mod ${collapsed ? 'collapsed' : ''}" data-${modAttr}="${id}" draggable="true">
      <div class="${headClasses}"${manyAttr}>
        <div class="cg-mod-trigger" data-${toggleAttr}="${id}" aria-expanded="${collapsed ? 'false' : 'true'}">
          <span class="cg-grip" data-tip="${tr('拖拽可调整模块顺序', 'Drag to reorder')}" aria-hidden="true">⋮⋮</span>
          <span class="card-title">${mod.titleHtml}</span>
          ${mod.badgeHtml ? `<span class="cg-mod-badges">${mod.badgeHtml}</span>` : ''}
        </div>
        ${rawControls ? `<div class="cg-mod-actions">${rawControls}</div>` : ''}
        <button class="icon-btn cg-mod-toggle-btn" type="button" data-${toggleAttr}="${id}" data-tip="${tip}" aria-label="${tip}">${MOD_CHEVRON_SVG}</button>
      </div>
      <div class="cg-mod-body"${collapsed ? ' hidden' : ''}>${mod.bodyHtml}</div>
    </${tag}>`;
  }).join('');
  return { visibleIds, html };
}

function bindReorderableModules(body, visibleIds, layout, opts) {
  const { modAttr, toggleAttr, moveAttr, dirAttr, storageKey, toggleAllBtnId } = opts;
  const toCamel = (attr) => attr.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  const modKey = toCamel(modAttr);
  const toggleKey = toCamel(toggleAttr);
  const moveKey = toCamel(moveAttr);
  const dirKey = toCamel(dirAttr);

  const saveLayout = () => {
    try {
      if (window.orca && window.orca.storage && typeof window.orca.storage.set === 'function') {
        void window.orca.storage.set(storageKey, {
          order: [...layout.order],
          collapsed: { ...layout.collapsed },
        }).catch(() => {});
      }
    } catch {}
  };

  const syncToggleAllButton = () => {
    if (!toggleAllBtnId) return;
    const toggleBtn = $(toggleAllBtnId);
    if (!toggleBtn) return;
    const allCollapsedNow = visibleIds.length > 0
      && visibleIds.every((id) => Boolean(layout.collapsed && layout.collapsed[id]));
    toggleBtn.textContent = allCollapsedNow ? tr('全部展开', 'Expand All') : tr('全部收起', 'Collapse All');
    toggleBtn.dataset.tip = allCollapsedNow
      ? tr('展开当前显示的所有卡片模块', 'Expand all visible cards')
      : tr('收起当前显示的所有卡片模块，方便浏览下方内容', 'Collapse all visible cards');
  };

  const applyCollapsedDom = (id, isCollapsed) => {
    const card = body.querySelector(`.cg-mod[data-${modAttr}="${id}"]`);
    if (!card) return;
    card.classList.toggle('collapsed', isCollapsed);
    const modBody = card.querySelector(':scope > .cg-mod-body');
    if (modBody) {
      modBody.hidden = isCollapsed;
      modBody.classList.remove('cg-expanding');
      if (!isCollapsed) {
        modBody.classList.add('cg-expanding');
        modBody.addEventListener('animationend', () => modBody.classList.remove('cg-expanding'), { once: true });
      }
    }
    const trigger = card.querySelector(`.cg-mod-trigger[data-${toggleAttr}]`);
    if (trigger) trigger.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
    const iconBtn = card.querySelector(`button[data-${toggleAttr}]`);
    if (iconBtn) {
      const tip = isCollapsed ? tr('展开此模块', 'Expand section') : tr('收起此模块', 'Collapse section');
      iconBtn.dataset.tip = tip;
      iconBtn.setAttribute('aria-label', tip);
    }
  };

  body.querySelectorAll(`[data-${toggleAttr}]`).forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('.help-tip')) return;
      const id = el.dataset[toggleKey];
      if (!id) return;
      const nextCollapsed = { ...(layout.collapsed || {}) };
      const willCollapse = !nextCollapsed[id];
      if (willCollapse) nextCollapsed[id] = true;
      else delete nextCollapsed[id];
      layout.collapsed = nextCollapsed;
      saveLayout();
      if (typeof hideTooltip === 'function') hideTooltip();
      applyCollapsedDom(id, willCollapse);
      syncToggleAllButton();
    });
  });

  if (toggleAllBtnId) {
    const toggleAllBtn = $(toggleAllBtnId);
    if (toggleAllBtn) {
      toggleAllBtn.addEventListener('click', () => {
        const allCollapsedNow = visibleIds.length > 0
          && visibleIds.every((id) => Boolean(layout.collapsed && layout.collapsed[id]));
        const targetCollapsed = !allCollapsedNow;
        const nextCollapsed = { ...(layout.collapsed || {}) };
        for (const id of visibleIds) {
          if (targetCollapsed) nextCollapsed[id] = true;
          else delete nextCollapsed[id];
          applyCollapsedDom(id, targetCollapsed);
        }
        layout.collapsed = nextCollapsed;
        saveLayout();
        if (typeof hideTooltip === 'function') hideTooltip();
        syncToggleAllButton();
      });
    }
  }

  body.querySelectorAll(`[data-${moveAttr}]`).forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset[moveKey];
      const dir = Number(btn.dataset[dirKey]);
      const visIdx = visibleIds.indexOf(id);
      const targetVisIdx = visIdx + dir;
      if (visIdx < 0 || targetVisIdx < 0 || targetVisIdx >= visibleIds.length) return;
      const otherId = visibleIds[targetVisIdx];
      const order = [...layout.order];
      const a = order.indexOf(id);
      const b = order.indexOf(otherId);
      if (a >= 0 && b >= 0) {
        order[a] = otherId;
        order[b] = id;
        layout.order = order;
        saveLayout();
        if (typeof hideTooltip === 'function') hideTooltip();
        renderBody();
      }
    });
  });

  let draggedId = null;
  body.querySelectorAll(`.cg-mod[data-${modAttr}]`).forEach((cardEl) => {
    cardEl.addEventListener('pointerdown', (e) => {
      const inHead = Boolean(e.target && e.target.closest && e.target.closest('.cg-mod-head'));
      const onInteractive = Boolean(e.target && e.target.closest && e.target.closest('button, input, select, textarea, a, .help-tip'));
      cardEl._allowModDrag = inHead && !onInteractive;
    });
    cardEl.addEventListener('dragstart', (e) => {
      if (cardEl._allowModDrag === false) {
        e.preventDefault();
        return;
      }
      draggedId = cardEl.dataset[modKey];
      cardEl.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggedId || '');
      }
    });
    cardEl.addEventListener('dragend', () => {
      draggedId = null;
      cardEl._allowModDrag = undefined;
      cardEl.classList.remove('dragging');
      body.querySelectorAll('.cg-mod.drag-over').forEach((n) => n.classList.remove('drag-over'));
    });
    cardEl.addEventListener('dragover', (e) => {
      if (!draggedId || draggedId === cardEl.dataset[modKey]) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      cardEl.classList.add('drag-over');
    });
    cardEl.addEventListener('dragleave', () => {
      cardEl.classList.remove('drag-over');
    });
    cardEl.addEventListener('drop', (e) => {
      e.preventDefault();
      cardEl.classList.remove('drag-over');
      const targetId = cardEl.dataset[modKey];
      if (!draggedId || !targetId || draggedId === targetId) return;
      const order = layout.order.filter((x) => x !== draggedId);
      const insertAt = order.indexOf(targetId);
      if (insertAt < 0) return;
      order.splice(insertAt, 0, draggedId);
      layout.order = order;
      saveLayout();
      if (typeof hideTooltip === 'function') hideTooltip();
      renderBody();
    });
  });
}

const GENERIC_EPISODIC_TITLES = new Set([
  'verified_fix',
  'work_fact',
  'work_method',
  'decision',
  'error',
  'correction',
  'preference',
  'episodic',
  'fuzzy_summary',
]);

function formatKbTitle(item) {
  if (!item) return '';
  const rawTitle = String(item.title || '').trim();
  if (rawTitle && /^fuzzy:(.+)$/i.test(rawTitle)) {
    const topicPart = rawTitle.replace(/^fuzzy:/i, '').trim();
    if (topicPart) return topicPart;
  }
  if (rawTitle && !GENERIC_EPISODIC_TITLES.has(rawTitle.toLowerCase())) {
    return rawTitle;
  }
  const text = String(item.content || item.snippet || '').replace(/\s+/g, ' ').trim();
  if (!text) return rawTitle || String(item.id || '');
  const firstSentence = text.split(/[。！？\n]/)[0].trim();
  return shortLabel(firstSentence || text, 68);
}

function statusPillClass(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'active' || s === 'ready') return 'ok';
  if (s === 'failed' || s === 'error' || s === 'blocked') return 'err';
  if (s === 'running' || s === 'pending' || s === 'open' || s === 'needs_review' || s === 'partial') return 'warn';
  return '';
}

async function openCodeSymbol(symbolId, fallbackFilePath, fromBreadcrumbIndex) {
  if (!symbolId) {
    if (fallbackFilePath) void openFileInOrca(fallbackFilePath);
    return;
  }
  const depth = state.codeDepth || 1;
  state.tab = 'codegraph';
  state.codeSelected = { loading: true, error: null, id: symbolId, depth, symbol: null, callers: [], callees: [] };
  renderTabs();
  renderBody();
  try {
    const [symRes, callersRes, calleesRes] = await Promise.allSettled([
      api('GET', '/api/v1/code/symbol', { query: { id: symbolId } }),
      api('GET', '/api/v1/code/neighbors', { query: { id: symbolId, direction: 'callers', depth } }),
      api('GET', '/api/v1/code/neighbors', { query: { id: symbolId, direction: 'callees', depth } }),
    ]);
    if (!state.codeSelected || state.codeSelected.id !== symbolId || state.codeSelected.depth !== depth) return;
    if (symRes.status !== 'fulfilled' || !symRes.value) {
      const reason = symRes.status === 'rejected' && symRes.reason instanceof Error
        ? symRes.reason.message
        : tr('未能读取该符号详情', 'Failed to load symbol details');
      state.codeSelected = { loading: false, error: reason, id: symbolId, depth, symbol: null, callers: [], callees: [] };
      renderBody();
      return;
    }
    const sym = symRes.value.symbol || symRes.value;
    const callers = callersRes.status === 'fulfilled' ? normalizeNeighborList(callersRes.value) : [];
    const callees = calleesRes.status === 'fulfilled' ? normalizeNeighborList(calleesRes.value) : [];
    const label = symbolLabel(sym, symbolId);
    if (typeof fromBreadcrumbIndex === 'number' && fromBreadcrumbIndex >= 0) {
      state.codeBreadcrumbs = state.codeBreadcrumbs.slice(0, fromBreadcrumbIndex + 1);
    } else {
      const existingIdx = state.codeBreadcrumbs.findIndex((b) => b.id === symbolId);
      if (existingIdx !== -1) {
        state.codeBreadcrumbs = state.codeBreadcrumbs.slice(0, existingIdx + 1);
      } else {
        state.codeBreadcrumbs = [...state.codeBreadcrumbs.slice(-7), { id: symbolId, name: label }];
      }
    }
    state.codeSelected = { loading: false, error: null, id: symbolId, depth, symbol: sym, callers, callees };
    renderBody();
  } catch (err) {
    if (state.codeSelected && state.codeSelected.id === symbolId) {
      state.codeSelected = { loading: false, error: err instanceof Error ? err.message : String(err), id: symbolId, depth, symbol: null, callers: [], callees: [] };
      renderBody();
    }
  }
}
