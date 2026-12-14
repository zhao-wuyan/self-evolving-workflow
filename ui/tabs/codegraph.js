function renderCodeGraphTab(body, d, counts) {
  const hits = Array.isArray(d) ? d : [];
  const ov = state.codeOverview;
  const sel = state.codeSelected;
  const busyRebuild = state.runningKey === 'cg-rebuild';
  const crumbsHtml = state.codeBreadcrumbs.length
    ? `<div class="cg-breadcrumbs">
        ${state.codeBreadcrumbs.map((b, i) => `
          ${i > 0 ? '<span class="muted">›</span>' : ''}
          <button type="button" class="cg-crumb ${i === state.codeBreadcrumbs.length - 1 ? 'active' : ''}" data-crumb-idx="${i}">${escapeHtml(shortLabel(b.name, 20))}</button>
        `).join('')}
      </div>`
    : '';
  let symbolDetailHtml = '';
  if (sel) {
    if (sel.loading) {
      symbolDetailHtml = `<div class="drawer-card">
        <div class="card-head">
          <span class="card-title">${tr('符号详情与调用图', 'Symbol Details & Call Graph')}</span>
          <button class="btn sm ghost" type="button" id="btn-cg-detail-close">${tr('关闭', 'Close')}</button>
        </div>
        <div class="muted">${tr(`正在加载符号与 ${state.codeDepth} 跳调用关系…`, `Loading symbol and ${state.codeDepth}-hop callers/callees…`)}</div>
      </div>`;
    } else if (sel.error) {
      symbolDetailHtml = `<div class="drawer-card">
        <div class="card-head">
          <span class="card-title">${tr('加载符号失败', 'Failed to load symbol')}</span>
          <button class="btn sm ghost" type="button" id="btn-cg-detail-close">${tr('关闭', 'Close')}</button>
        </div>
        <div class="muted" style="color:var(--danger);">${escapeHtml(sel.error)}</div>
      </div>`;
    } else if (sel.symbol) {
      const sym = sel.symbol;
      const filePath = sym.filePath || sym.path || '';
      const lineInfo = sym.startLine ? `:L${sym.startLine}${sym.endLine ? `-${sym.endLine}` : ''}` : '';
      symbolDetailHtml = `<div class="drawer-card">
        <div class="card-head">
          <span class="card-title mono" style="min-width:0;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(sym.qualifiedName || sym.title || sym.name || sym.id)}</span>
          <div style="display:flex;gap:4px;flex-shrink:0;">
            ${filePath ? `<button class="btn sm" type="button" data-open-file="${escapeHtml(filePath)}" data-tip="${tr('在宿主编辑器打开该符号所在源码文件（不支持时自动复制路径）', 'Open the source file containing this symbol in host editor (copies path as fallback)')}">${tr('打开源码', 'Open File')}</button>` : ''}
            <button class="btn sm ghost" type="button" id="btn-cg-detail-close">${tr('关闭', 'Close')}</button>
          </div>
        </div>
        ${crumbsHtml}
        <div class="toolbar-row">
          <div class="meta-line">
            ${sym.kind ? `<span class="pill">${escapeHtml(sym.kind)}</span>` : ''}
            ${filePath ? `<span>${escapeHtml(filePath)}${lineInfo}</span>` : ''}
          </div>
          <div class="chip-bar">
            ${[1, 2, 3].map((dp) => `<button type="button" class="chip ${state.codeDepth === dp ? 'active' : ''}" data-cg-depth="${dp}">${dp} ${tr('跳', dp === 1 ? 'hop' : 'hops')}</button>`).join('')}
          </div>
        </div>
        ${renderCallGraphSvg(sym, sel.callers || [], sel.callees || [])}
        ${sym.signature ? `<div class="lineage-grid"><div class="muted">${tr('签名', 'Signature')}</div><div class="mono" style="word-break:break-word;">${escapeHtml(sym.signature)}</div></div>` : ''}
        ${sym.docstring ? `<div class="lineage-grid"><div class="muted">${tr('文档', 'Docstring')}</div><div style="white-space:pre-wrap;">${escapeHtml(sym.docstring)}</div></div>` : ''}
        ${sym.content ? `<pre class="code-preview">${escapeHtml(String(sym.content).slice(0, 3000))}</pre>` : ''}
        <div class="lineage-grid">
          <div class="field-row">
            <span class="muted">${tr('调用方', 'Callers')} (${(sel.callers || []).length}):</span>
            ${(sel.callers || []).length ? sel.callers.slice(0, 14).map((n) => `<button type="button" class="link-chip" data-symbol-id="${escapeHtml(n.id)}" data-symbol-file="${escapeHtml(n.filePath || '')}">${escapeHtml(n.qualifiedName || n.name || n.id)}</button>`).join('') : `<span class="muted">${tr('无', 'None')}</span>`}
          </div>
          <div class="field-row">
            <span class="muted">${tr('被调方', 'Callees')} (${(sel.callees || []).length}):</span>
            ${(sel.callees || []).length ? sel.callees.slice(0, 14).map((n) => `<button type="button" class="link-chip" data-symbol-id="${escapeHtml(n.id)}" data-symbol-file="${escapeHtml(n.filePath || '')}">${escapeHtml(n.qualifiedName || n.name || n.id)}</button>`).join('') : `<span class="muted">${tr('无', 'None')}</span>`}
          </div>
        </div>
      </div>`;
    }
  }

  const modDefs = {};
  if (ov && ov.indexed) {
    modDefs.summary = {
      id: 'summary',
      titleHtml: `${escapeHtml(tr('代码图谱总览', 'CodeGraph Overview'))} ${helpIcon(tr('直接只读聚合本地 CodeGraph SQLite 索引（无后台轮询、无重解析开销）。支持点击标题折叠或拖拽调整模块顺序。', 'Reads local CodeGraph SQLite index directly. Drag to reorder cards.'))}`,
      badgeHtml: `<span class="pill">${escapeHtml(`${ov.stats.files} ${tr('文件', 'files')} · ${ov.stats.symbols} ${tr('符号', 'symbols')}`)}</span>`,
      controlsHtml: '',
      bodyHtml: `
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;">
          <div class="metric"><div class="metric-label">${tr('文件数', 'Files')}</div><div class="metric-val">${ov.stats.files}</div></div>
          <div class="metric"><div class="metric-label">${tr('符号数', 'Symbols')}</div><div class="metric-val">${ov.stats.symbols}</div></div>
          <div class="metric"><div class="metric-label">${tr('调用/引用边', 'Edges')}</div><div class="metric-val">${ov.stats.edges}</div></div>
        </div>
        ${renderKindDistributionSvg(ov.kindCounts)}
        <div class="field-row" style="justify-content:flex-end;">
          <button id="btn-cg-sync" class="btn sm" type="button" ${busyRebuild ? 'disabled' : ''} data-tip="${tr('仅重新解析自上次索引以来有改动的代码文件', 'Incrementally re-index files changed since the last build')}">${tr('增量同步', 'Sync')}</button>
          <button id="btn-cg-build" class="btn sm" type="button" ${busyRebuild ? 'disabled' : ''} data-tip="${tr('从头全量扫描仓库源码并重建 CodeGraph 索引', 'Scan the entire repository and rebuild the CodeGraph index from scratch')}">${tr('全量重建', 'Rebuild')}</button>
        </div>`,
    };
    if (ov.fileEdges && ov.fileEdges.length) {
      modDefs.deps = {
        id: 'deps',
        titleHtml: `${escapeHtml(tr('模块依赖拓扑图', 'File Dependencies'))} ${helpIcon(tr('展示工作区跨文件调用/引用权重最高的模块关系，点击文件节点可筛选该文件内的符号。', 'Shows highest-weight cross-file dependencies. Click a file node to filter its symbols.'))}`,
        badgeHtml: `<span class="pill">${escapeHtml(`${ov.fileEdges.length} ${tr('边', 'edges')}`)}</span>`,
        controlsHtml: '',
        bodyHtml: renderFileDepGraphSvg(ov.files, ov.fileEdges),
      };
    }
    if (ov.hubs && ov.hubs.length) {
      modDefs.hubs = {
        id: 'hubs',
        titleHtml: `${escapeHtml(tr('核心热点符号', 'Core Hub Symbols'))} ${helpIcon(tr('按被引用/被调用次数排序的核心符号，点击即可展开多跳交互调用图。', 'Most referenced symbols ranked by callers. Click to explore call graph.'))}`,
        badgeHtml: `<span class="pill">${escapeHtml(String(ov.hubs.length))}</span>`,
        controlsHtml: '',
        bodyHtml: ov.hubs.map((h) => `<div class="row-item clickable" data-symbol-id="${escapeHtml(h.id)}" data-symbol-file="${escapeHtml(h.filePath || '')}">
          <div class="row-main">
            <div class="row-body">
              <span class="row-title mono clamp-2">${escapeHtml(h.qualifiedName || h.name)}</span>
              <div class="mono muted">${escapeHtml(h.filePath)}:L${h.startLine}-${h.endLine}</div>
            </div>
            <div class="row-aside">
              <span class="pill ok">← ${h.callers}</span>
              <span class="pill">${escapeHtml(h.kind)}</span>
            </div>
          </div>
        </div>`).join(''),
      };
    }
  }
  const { visibleIds: visibleModIds, html: overviewHtml } = renderReorderableModules(modDefs, state.codeLayout, {
    modAttr: 'cg-mod',
    toggleAttr: 'cg-toggle-mod',
    moveAttr: 'cg-move',
    dirAttr: 'cg-dir',
  });

  const renderHitsList = () => {
    if (!hits.length) {
      return `<div class="muted" style="margin-bottom:6px;">${state.codeQuery || state.codePathFilter ? tr('未找到匹配符号', 'No matching symbols') : tr('输入关键词查找，或点击快捷入口探索：', 'Type keywords to search, or pick a quick entry:')}</div>
        <div class="chip-bar">
          ${['activate', 'worker', 'panel', 'render', 'src'].map((kw) => `<button type="button" class="chip" data-cg-quick="${kw}">${kw}</button>`).join('')}
        </div>`;
    }
    if (state.codeGroupByFile) {
      const groups = new Map();
      for (const h of hits) {
        const fp = h.filePath || 'unknown';
        if (!groups.has(fp)) groups.set(fp, []);
        groups.get(fp).push(h);
      }
      return Array.from(groups.entries()).map(([fp, list]) => `<div class="lineage-grid" style="padding-top:6px;">
        <div class="card-head">
          <span class="mono" style="font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(fp)}</span>
          <div style="display:flex;gap:4px;align-items:center;flex-shrink:0;">
            <span class="pill">${list.length}</span>
            <button class="btn sm ghost" type="button" data-open-file="${escapeHtml(fp)}">${tr('打开', 'Open')}</button>
          </div>
        </div>
        ${list.map((h) => `<div class="row-item clickable" data-symbol-id="${escapeHtml(h.id)}" data-symbol-file="${escapeHtml(h.filePath || '')}">
          <div class="row-main">
            <div class="row-body">
              <span class="row-title mono clamp-2">${escapeHtml(h.qualifiedName || h.name)}</span>
              <div class="mono muted">L${h.startLine}-${h.endLine}</div>
            </div>
            <div class="row-aside">
              <span class="pill">${escapeHtml(h.kind)}</span>
            </div>
          </div>
        </div>`).join('')}
      </div>`).join('');
    }
    return hits.map((h) => `<div class="row-item clickable" data-symbol-id="${escapeHtml(h.id)}" data-symbol-file="${escapeHtml(h.filePath || '')}">
      <div class="row-main">
        <div class="row-body">
          <span class="row-title mono clamp-2">${escapeHtml(h.qualifiedName)}</span>
          <div class="mono muted">${escapeHtml(h.filePath)}:L${h.startLine}-${h.endLine}</div>
        </div>
        <div class="row-aside">
          <span class="pill">${escapeHtml(h.kind)}</span>
          <button class="btn sm ghost" type="button" data-open-file="${escapeHtml(h.filePath)}">${tr('打开', 'Open')}</button>
        </div>
      </div>
    </div>`).join('');
  };

  const isFiltering = Boolean(state.codeQuery || state.codePathFilter);
  const searchCardHtml = `<div class="card">
    <div class="card-head">
      <span class="card-title">${isFiltering ? tr('检索结果', 'Search Results') : tr('代码图谱符号', 'CodeGraph Symbols')} ${isFiltering ? `<span class="pill">${hits.length}</span>` : ''}</span>
      <div style="display:flex;gap:4px;align-items:center;">
        ${hits.length ? `<button id="btn-cg-group-toggle" class="btn sm ghost" type="button">${state.codeGroupByFile ? tr('按文件分组', 'Group by File') : tr('扁平列表', 'Flat List')}</button>` : ''}
        ${isFiltering ? `<button id="btn-cg-reset-search" class="btn sm ghost" type="button">${tr('返回总览', 'Overview')}</button>` : ''}
        ${!isFiltering && !(ov && ov.indexed) ? `<button id="btn-cg-sync" class="btn sm" type="button" ${busyRebuild ? 'disabled' : ''} data-tip="${tr('仅重新解析自上次索引以来有改动的代码文件', 'Incrementally re-index files changed since the last build')}">${tr('增量同步', 'Sync')}</button><button id="btn-cg-build" class="btn sm" type="button" ${busyRebuild ? 'disabled' : ''} data-tip="${tr('从头全量扫描仓库源码并重建 CodeGraph 索引', 'Scan the entire repository and rebuild the CodeGraph index from scratch')}">${tr('全量重建', 'Rebuild')}</button>` : ''}
      </div>
    </div>
    ${state.codePathFilter ? `<div class="chip-bar">
      <span class="muted" style="font-size:11px;">${tr('文件筛选', 'File filter')}:</span>
      <span class="pill">${escapeHtml(state.codePathFilter)}</span>
      <button class="btn sm ghost" type="button" id="btn-cg-clear-path">${tr('清除文件', 'Clear')}</button>
    </div>` : ''}
    ${renderHitsList()}
  </div>`;

  body.innerHTML = `
    ${renderNoticeBanner()}
    <form id="cg-form" class="search-row">
      <input id="cg-input" class="input" type="search" placeholder="${tr('搜索符号名或文件路径…', 'Search symbols or file paths…')}" value="${escapeHtml(state.codeQuery)}" />
      <button class="btn" type="submit">${tr('查找', 'Find')}</button>
    </form>
    ${symbolDetailHtml}
    ${isFiltering ? searchCardHtml : (overviewHtml || searchCardHtml)}`;

  bindNoticeClose();
  $('cg-form').addEventListener('submit', (e) => {
    e.preventDefault();
    state.codeQuery = $('cg-input').value.trim();
    void loadActiveTab();
  });
  $('cg-input').addEventListener('search', () => {
    if (!$('cg-input').value.trim() && state.codeQuery) {
      state.codeQuery = '';
      void loadActiveTab();
    }
  });
  const resetSearchBtn = $('btn-cg-reset-search');
  if (resetSearchBtn) {
    resetSearchBtn.addEventListener('click', () => {
      state.codeQuery = '';
      state.codePathFilter = '';
      void loadActiveTab();
    });
  }
  bindReorderableModules(body, visibleModIds, state.codeLayout, {
    modAttr: 'cg-mod',
    toggleAttr: 'cg-toggle-mod',
    moveAttr: 'cg-move',
    dirAttr: 'cg-dir',
    storageKey: 'codeGraphLayout',
  });
  const runRebuild = async (mode) => {
    state.runningKey = 'cg-rebuild';
    state.notice = null;
    renderBody();
    try {
      await api('POST', '/api/v1/code/rebuild', { body: { mode }, timeoutMs: 110000 });
      state.notice = { tone: 'ok', title: mode === 'build' ? tr('代码图谱全量重建完成', 'CodeGraph full rebuild complete') : tr('代码图谱增量同步完成', 'CodeGraph incremental sync complete'), detail: '' };
    } catch (err) {
      state.notice = { tone: 'err', title: tr('代码图谱更新失败', 'CodeGraph update failed'), detail: err instanceof Error ? err.message : String(err) };
    } finally {
      state.runningKey = null;
      await refreshAll();
    }
  };
  const syncBtn = $('btn-cg-sync');
  if (syncBtn) syncBtn.addEventListener('click', () => void runRebuild('sync'));
  const buildBtn = $('btn-cg-build');
  if (buildBtn) buildBtn.addEventListener('click', () => void runRebuild('build'));
  const groupBtn = $('btn-cg-group-toggle');
  if (groupBtn) {
    groupBtn.addEventListener('click', () => {
      state.codeGroupByFile = !state.codeGroupByFile;
      renderBody();
    });
  }
  const clearPathBtn = $('btn-cg-clear-path');
  if (clearPathBtn) {
    clearPathBtn.addEventListener('click', () => {
      state.codePathFilter = '';
      void loadActiveTab();
    });
  }
  body.querySelectorAll('[data-cg-quick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.codeQuery = btn.dataset.cgQuick;
      void loadActiveTab();
    });
  });
  body.querySelectorAll('[data-filter-file]').forEach((el) => {
    el.addEventListener('click', () => {
      const fp = el.dataset.filterFile;
      state.codePathFilter = fp;
      if (!state.codeQuery) {
        const stem = (fp.split('/').pop() || fp).replace(/\.[^.]+$/, '');
        state.codeQuery = stem;
      }
      void loadActiveTab();
    });
  });
  body.querySelectorAll('[data-cg-depth]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextDepth = Number(btn.dataset.cgDepth) || 1;
      if (nextDepth === state.codeDepth) return;
      state.codeDepth = nextDepth;
      if (state.codeSelected && state.codeSelected.id) {
        void openCodeSymbol(state.codeSelected.id, '', state.codeBreadcrumbs.length - 1);
      } else {
        renderBody();
      }
    });
  });
  const closeCgBtn = $('btn-cg-detail-close');
  if (closeCgBtn) {
    closeCgBtn.addEventListener('click', () => {
      state.codeSelected = null;
      state.codeBreadcrumbs = [];
      renderBody();
    });
  }
  body.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      void openFileInOrca(btn.dataset.openFile);
    });
  });
  body.querySelectorAll('[data-symbol-id]').forEach((el) => {
    el.addEventListener('click', () => {
      void openCodeSymbol(el.dataset.symbolId, el.dataset.symbolFile || '');
    });
  });
  body.querySelectorAll('[data-crumb-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.crumbIdx);
      const target = state.codeBreadcrumbs[idx];
      if (target) void openCodeSymbol(target.id, '', idx);
    });
  });
  return;
}
