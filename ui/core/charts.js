function renderKnowledgeLineageSvg(lineage, conflicts, filterMode = 'all') {
  const rawEdges = [];
  if (filterMode !== 'conflicts' && Array.isArray(lineage)) {
    for (const e of lineage) {
      if (e && e.from_id && e.to_id) {
        const kind = String(e.relation || 'lineage');
        rawEdges.push({
          from: String(e.from_id),
          to: String(e.to_id),
          kind,
          label: tRel(kind),
          reason: String(e.reason || ''),
          leftKind: '',
          rightKind: '',
          isConflict: false,
        });
      }
    }
  }
  if (filterMode !== 'lineage' && Array.isArray(conflicts)) {
    for (const c of conflicts) {
      if (c && c.left_id && c.right_id) {
        const rel = String(c.relation || 'conflict').toLowerCase();
        const st = String(c.status || '').toLowerCase();
        const isResolved = Boolean(st && st !== 'open' && st !== 'contested');
        const kind = isResolved ? 'resolved' : (rel === 'overlap' ? 'overlap' : 'conflict');
        rawEdges.push({
          from: String(c.left_id),
          to: String(c.right_id),
          kind,
          label: isResolved ? (tStatus(st) || tr('已裁决', 'Resolved')) : tRel(kind),
          reason: String(isResolved ? (c.resolution_rationale || c.reason || '') : (c.reason || '')),
          leftKind: String(c.left_kind || ''),
          rightKind: String(c.right_kind || ''),
          isConflict: true,
          isResolved,
        });
      }
    }
  }
  if (!rawEdges.length) return '';

  const edgeMap = new Map();
  const nodeHints = new Map();
  const inDeg = new Map();
  const outDeg = new Map();
  const nodeSeverity = new Map();
  const nodeHasActiveConflict = new Set();
  const kindCounts = new Map();
  const severityRank = { conflict: 5, overlap: 4, supersedes: 3, promotes_to: 2, consolidates: 2, promotes_tier: 2, resolved: 0.5 };

  for (const e of rawEdges) {
    kindCounts.set(e.kind, (kindCounts.get(e.kind) || 0) + 1);
    const key = `${e.from}\0${e.to}\0${e.kind}`;
    const prev = edgeMap.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      edgeMap.set(key, { ...e, count: 1 });
    }
    if (!nodeHints.has(e.from) || e.leftKind || e.reason) {
      nodeHints.set(e.from, { kind: e.leftKind, reason: e.reason });
    }
    if (!nodeHints.has(e.to) || e.rightKind) {
      nodeHints.set(e.to, { kind: e.rightKind, reason: '' });
    }
    outDeg.set(e.from, (outDeg.get(e.from) || 0) + 1);
    inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
    const rank = severityRank[e.kind] || 1;
    if (e.isConflict && !e.isResolved) {
      nodeHasActiveConflict.add(e.from);
      nodeHasActiveConflict.add(e.to);
    }
    for (const nid of [e.from, e.to]) {
      const cur = nodeSeverity.get(nid);
      if (!cur || rank > cur.rank) nodeSeverity.set(nid, { kind: e.kind, rank });
    }
  }

  const uniqueEdges = Array.from(edgeMap.values());
  const allNodes = Array.from(new Set(uniqueEdges.flatMap((e) => [e.from, e.to])));
  if (allNodes.length < 2) return '';

  const scoreNode = (id) => {
    const deg = (inDeg.get(id) || 0) + (outDeg.get(id) || 0);
    const sev = (nodeSeverity.get(id) && nodeSeverity.get(id).rank) || 0;
    return sev * 1000 + deg;
  };

  let leftAll = [];
  let midAll = [];
  let rightAll = [];
  for (const id of allNodes) {
    const i = inDeg.get(id) || 0;
    const o = outDeg.get(id) || 0;
    if (o > 0 && i === 0) leftAll.push(id);
    else if (i > 0 && o === 0) rightAll.push(id);
    else midAll.push(id);
  }
  if (!leftAll.length && !rightAll.length) {
    midAll.sort((a, b) => scoreNode(b) - scoreNode(a));
    const half = Math.ceil(midAll.length / 2);
    leftAll = midAll.slice(0, half);
    rightAll = midAll.slice(half);
    midAll = [];
  } else {
    if (!leftAll.length && midAll.length) { leftAll = midAll; midAll = []; }
    if (!rightAll.length && midAll.length) { rightAll = midAll; midAll = []; }
  }

  leftAll.sort((a, b) => scoreNode(b) - scoreNode(a));
  midAll.sort((a, b) => scoreNode(b) - scoreNode(a));
  rightAll.sort((a, b) => scoreNode(b) - scoreNode(a));

  const MAX_COL = 7;
  const leftNodes = leftAll.slice(0, MAX_COL);
  const midNodes = midAll.slice(0, MAX_COL);
  const rightNodes = rightAll.slice(0, MAX_COL);
  const hiddenLeft = Math.max(0, leftAll.length - leftNodes.length);
  const hiddenRight = Math.max(0, rightAll.length - rightNodes.length);
  const hiddenMid = Math.max(0, midAll.length - midNodes.length);
  const hasMid = midNodes.length > 0;

  const W = 540;
  const colW = hasMid ? 152 : 228;
  const leftX = 8;
  const midX = 194;
  const rightX = W - colW - 8;
  const nodeH = 30;
  const rowGap = 7;
  const rowPitch = nodeH + rowGap;
  const topY = 26;
  const hasFooter = hiddenLeft > 0 || hiddenRight > 0 || hiddenMid > 0;
  const bottomPad = hasFooter ? 24 : 12;
  const maxRows = Math.max(1, leftNodes.length, midNodes.length, rightNodes.length);
  const bodyH = maxRows * rowPitch - rowGap;
  const H = topY + bodyH + bottomPad;

  const pos = new Map();
  const placeCol = (ids, x, colIdx) => {
    const colH = ids.length ? ids.length * rowPitch - rowGap : 0;
    const startY = Math.round(topY + (bodyH - colH) / 2);
    ids.forEach((id, i) => {
      const y = startY + i * rowPitch;
      pos.set(id, { x, y, midY: y + nodeH / 2, col: colIdx });
    });
  };
  placeCol(leftNodes, leftX, 0);
  if (hasMid) placeCol(midNodes, midX, 1);
  placeCol(rightNodes, rightX, hasMid ? 2 : 1);

  const labelIndex = buildKnowledgeLabelIndex();
  const metaMap = new Map();
  for (const id of [...leftNodes, ...midNodes, ...rightNodes]) {
    metaMap.set(id, resolveKnowledgeNodeMeta(id, nodeHints.get(id) || {}, labelIndex));
  }

  const colorFor = (kind) => {
    if (kind === 'conflict') return '#ef4444';
    if (kind === 'overlap') return '#f59e0b';
    if (kind === 'resolved') return '#64748b';
    if (kind === 'promotes_to') return '#22c55e';
    if (kind === 'supersedes') return '#f59e0b';
    if (kind === 'consolidates') return '#a78bfa';
    if (kind === 'promotes_tier') return '#14b8a6';
    return '#60a5fa';
  };

  const visibleEdges = uniqueEdges.filter((e) => pos.has(e.from) && pos.has(e.to));
  const showInlineLabels = visibleEdges.length <= 3;

  const edgesSvg = visibleEdges.map((e) => {
    const p1 = pos.get(e.from);
    const p2 = pos.get(e.to);
    const stroke = colorFor(e.kind);
    const dashAttr = e.kind === 'resolved'
      ? ' stroke-dasharray="2 3"'
      : (e.kind === 'conflict' || e.kind === 'overlap' ? ' stroke-dasharray="4 3"' : '');
    const opacity = e.kind === 'conflict'
      ? '0.82'
      : (e.kind === 'overlap' ? '0.62' : (e.kind === 'resolved' ? '0.45' : '0.78'));
    const width = e.kind === 'conflict' ? '1.6' : (e.kind === 'resolved' ? '1.15' : '1.35');
    let pathD = '';
    let labelX = 0;
    let labelY = 0;
    if (p1.col < p2.col) {
      const x1 = p1.x + colW;
      const x2 = p2.x - 4;
      const cx = Math.round((x1 + x2) / 2);
      pathD = `M ${x1} ${p1.midY} C ${cx} ${p1.midY}, ${cx} ${p2.midY}, ${x2} ${p2.midY}`;
      labelX = cx;
      labelY = Math.round((p1.midY + p2.midY) / 2);
    } else if (p1.col > p2.col) {
      const x1 = p1.x;
      const x2 = p2.x + colW + 4;
      const cx = Math.round((x1 + x2) / 2);
      pathD = `M ${x1} ${p1.midY} C ${cx} ${p1.midY}, ${cx} ${p2.midY}, ${x2} ${p2.midY}`;
      labelX = cx;
      labelY = Math.round((p1.midY + p2.midY) / 2);
    } else {
      const sideX = p1.col === 0 ? p1.x + colW + 20 : p1.x - 20;
      const startX = p1.col === 0 ? p1.x + colW : p1.x;
      pathD = `M ${startX} ${p1.midY} C ${sideX} ${p1.midY}, ${sideX} ${p2.midY}, ${startX} ${p2.midY}`;
      labelX = sideX;
      labelY = Math.round((p1.midY + p2.midY) / 2);
    }
    const mFrom = metaMap.get(e.from);
    const mTo = metaMap.get(e.to);
    const tip = `${mFrom ? mFrom.label : e.from} → ${mTo ? mTo.label : e.to} (${e.label})${e.reason ? `\n${e.reason}` : ''}`;
    const inlineLabel = showInlineLabels
      ? `<rect x="${labelX - 24}" y="${labelY - 8}" width="48" height="15" rx="4" fill="var(--bg)" stroke="${stroke}" stroke-opacity="0.45" stroke-width="0.8" />
         <text x="${labelX}" y="${labelY + 2.5}" text-anchor="middle" fill="${stroke}" font-size="9.5" font-family="var(--font-sans)">${escapeHtml(shortLabel(e.label, 8))}</text>`
      : '';
    return `<g>
      <title>${escapeHtml(tip)}</title>
      <path d="${pathD}" fill="none" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${width}"${dashAttr} marker-end="url(#kb-lin-arrow)" />
      ${inlineLabel}
    </g>`;
  }).join('');

  const renderNodeBox = (id) => {
    const pt = pos.get(id);
    const meta = metaMap.get(id);
    const deg = (inDeg.get(id) || 0) + (outDeg.get(id) || 0);
    const sev = nodeSeverity.get(id);
    const accent = sev ? colorFor(sev.kind) : 'var(--primary)';
    const showCount = deg > 1 || pt.col === (hasMid ? 2 : 1);
    const countText = String(deg);
    const countBoxW = showCount ? Math.max(20, countText.length * 7 + 10) : 0;
    const maxUnits = hasMid ? (showCount ? 14 : 18) : (showCount ? 23 : 28);
    const displayLabel = truncateVisual(meta ? meta.label : id, maxUnits);
    const fontFamily = meta && !meta.isFallbackHash ? 'var(--font-sans)' : 'var(--font-mono)';
    const isCandidate = Boolean(meta && meta.isCandidate);
    const hasActiveConflict = nodeHasActiveConflict.has(id);
    const clickAttrs = isCandidate
      ? (hasActiveConflict ? 'data-jump-triage-conflicts="1"' : '')
      : `data-lint-target="${escapeHtml(id)}" data-lint-scope="${escapeHtml(state.telemetryScope || 'local')}"`;
    const actionHint = isCandidate
      ? (hasActiveConflict
        ? tr('点击前往「待处理 → 冲突」裁决', 'Click to resolve in Inbox → Conflicts')
        : tr('已裁决历史候选（见下方按目标分组）', 'Resolved historical candidate (see grouped list below)'))
      : tr('点击查看知识详情', 'Click to inspect entry');
    const tooltip = `${meta ? meta.label : id}${meta && meta.label !== id ? `\n${id}` : ''}\n${tr(`关联 ${deg} 条关系`, `${deg} relation(s)`)}\n${actionHint}`;
    return `<g class="cg-node" ${clickAttrs}>
      <title>${escapeHtml(tooltip)}</title>
      <rect x="${pt.x}" y="${pt.y}" width="${colW}" height="${nodeH}" rx="6" fill="var(--card)" stroke="var(--border)" stroke-width="1" />
      <rect x="${pt.x + 1}" y="${pt.y + 4}" width="3" height="${nodeH - 8}" rx="1.5" fill="${accent}" />
      <text x="${pt.x + 11}" y="${pt.y + 19}" text-anchor="start" fill="var(--fg)" font-size="11" font-family="${fontFamily}">${escapeHtml(displayLabel)}</text>
      ${showCount ? `<rect x="${pt.x + colW - countBoxW - 6}" y="${pt.y + 7}" width="${countBoxW}" height="16" rx="4" fill="var(--muted)" />
        <text x="${pt.x + colW - countBoxW / 2 - 6}" y="${pt.y + 18.5}" text-anchor="middle" fill="var(--muted-fg)" font-size="10" font-family="var(--font-mono)">${countText}</text>` : ''}
    </g>`;
  };

  const nodesSvg = [...leftNodes, ...midNodes, ...rightNodes].map(renderNodeBox).join('');

  const leftAllCandidates = leftAll.length > 0 && leftAll.every((id) => id.startsWith('candidate:'));
  const leftAllResolvedOnly = leftAllCandidates && leftAll.every((id) => !nodeHasActiveConflict.has(id));
  const leftHeader = leftAllCandidates
    ? `${leftAllResolvedOnly ? tr('已裁决候选', 'Resolved Candidates') : tr('冲突候选', 'Candidates')} (${leftAll.length})`
    : `${tr('来源节点', 'Sources')} (${leftAll.length})`;
  const rightHeader = `${tr('受影响目标', 'Targets')} (${rightAll.length})`;
  const midHeader = `${tr('中转节点', 'Intermediate')} (${midAll.length})`;

  const legendDefs = [
    { key: 'conflict', label: tRel('conflict'), color: '#ef4444', dashed: true },
    { key: 'overlap', label: tRel('overlap'), color: '#f59e0b', dashed: true },
    { key: 'resolved', label: tr('已裁决', 'Resolved'), color: '#64748b', dashed: true },
    { key: 'promotes_to', label: tRel('promotes_to'), color: '#22c55e', dashed: false },
    { key: 'supersedes', label: tRel('supersedes'), color: '#f59e0b', dashed: false },
    { key: 'consolidates', label: tRel('consolidates'), color: '#a78bfa', dashed: false },
    { key: 'promotes_tier', label: tRel('promotes_tier'), color: '#14b8a6', dashed: false },
  ];
  const activeLegends = legendDefs.filter((l) => (kindCounts.get(l.key) || 0) > 0);
  const otherCount = Array.from(kindCounts.entries())
    .filter(([k]) => !legendDefs.some((l) => l.key === k))
    .reduce((sum, [, n]) => sum + n, 0);
  if (otherCount > 0) {
    activeLegends.push({ key: 'other', label: tr('合并/拆分', 'Merges/Splits'), color: '#60a5fa', dashed: false, count: otherCount });
  }

  return `<div class="cg-graph-wrap">
    <svg class="cg-graph-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${tr('知识血缘与冲突关系图', 'Knowledge lineage and conflict graph')}">
      <defs>
        <marker id="kb-lin-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
          <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--muted-fg)" fill-opacity="0.72" />
        </marker>
      </defs>
      <text x="${leftX + 4}" y="15" text-anchor="start" fill="var(--muted-fg)" font-size="10.5">${escapeHtml(leftHeader)}</text>
      ${hasMid ? `<text x="${midX + 4}" y="15" text-anchor="start" fill="var(--muted-fg)" font-size="10.5">${escapeHtml(midHeader)}</text>` : ''}
      <text x="${rightX + 4}" y="15" text-anchor="start" fill="var(--muted-fg)" font-size="10.5">${escapeHtml(rightHeader)}</text>
      ${edgesSvg}
      ${nodesSvg}
      ${hiddenLeft > 0 ? `<text x="${leftX + 4}" y="${H - 7}" text-anchor="start" fill="var(--muted-fg)" font-size="10">${escapeHtml(tr(`+${hiddenLeft} 更多来源（见下方按目标分组）`, `+${hiddenLeft} more sources (see grouped list below)`))}</text>` : ''}
      ${hiddenRight > 0 ? `<text x="${rightX + colW - 4}" y="${H - 7}" text-anchor="end" fill="var(--muted-fg)" font-size="10">+${hiddenRight} ${tr('更多目标', 'more targets')}</text>` : ''}
    </svg>
  </div>
  <div class="chip-bar" style="gap:10px;font-size:10.5px;color:var(--muted-fg);">
    ${activeLegends.map((l) => {
      const cnt = typeof l.count === 'number' ? l.count : (kindCounts.get(l.key) || 0);
      const swatch = l.dashed
        ? `width:12px;height:0;border-top:2px dashed ${l.color};display:inline-block;`
        : `width:10px;height:2px;background:${l.color};display:inline-block;`;
      return `<span style="display:inline-flex;align-items:center;gap:4px;"><span style="${swatch}"></span>${escapeHtml(l.label)} <span class="mono">${cnt}</span></span>`;
    }).join('')}
  </div>`;
}

function renderKindDistributionSvg(kindCounts) {
  if (!Array.isArray(kindCounts) || kindCounts.length === 0) return '';
  const total = kindCounts.reduce((acc, item) => acc + (item.count || 0), 0);
  if (total <= 0) return '';
  const palette = ['#60a5fa', '#34d399', '#fbbf24', '#a78bfa', '#f472b6', '#38bdf8', '#94a3b8'];
  const top = kindCounts.slice(0, 6);
  const rest = kindCounts.slice(6).reduce((acc, item) => acc + (item.count || 0), 0);
  const segments = rest > 0 ? [...top, { kind: 'other', count: rest }] : top;
  let cursor = 0;
  const barW = 340;
  const rects = segments.map((seg, idx) => {
    const w = Math.max(4, Math.round((seg.count / total) * barW));
    const x = cursor;
    cursor += w;
    const clampedW = Math.max(0, Math.min(w, barW - x));
    return `<rect x="${x}" y="0" width="${clampedW}" height="8" fill="${palette[idx % palette.length]}"><title>${escapeHtml(seg.kind)}: ${seg.count}</title></rect>`;
  }).join('');
  const legend = segments.map((seg, idx) =>
    `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--muted-fg);font-family:var(--font-mono);">
      <span style="width:7px;height:7px;border-radius:2px;background:${palette[idx % palette.length]};display:inline-block;"></span>
      ${escapeHtml(seg.kind)} ${seg.count}
    </span>`
  ).join('');
  return `<div style="display:flex;flex-direction:column;gap:6px;">
    <svg class="chart-svg" viewBox="0 0 ${barW} 8" preserveAspectRatio="none" role="img" aria-label="${tr('符号类型分布', 'Symbol kind distribution')}" style="width:100%;height:8px;border-radius:4px;overflow:hidden;">
      <rect x="0" y="0" width="${barW}" height="8" fill="var(--muted)"></rect>
      ${rects}
    </svg>
    <div class="chip-bar" style="gap:8px;">${legend}</div>
  </div>`;
}

function symbolLabel(sym, fallbackId) {
  if (!sym || typeof sym !== 'object') return String(fallbackId || '');
  return String(sym.qualifiedName || sym.title || sym.name || fallbackId || sym.id || '');
}

function renderFileDepGraphSvg(files, fileEdges) {
  if (!Array.isArray(fileEdges) || fileEdges.length === 0) return '';
  const edgeList = fileEdges.slice(0, 14);
  const nodeSet = new Set();
  for (const e of edgeList) {
    if (e.from) nodeSet.add(e.from);
    if (e.to) nodeSet.add(e.to);
  }
  const nodePaths = Array.from(nodeSet).slice(0, 10);
  if (nodePaths.length < 2) return '';
  const fileMap = new Map((files || []).map((f) => [f.path, f]));
  const W = 540;
  const H = nodePaths.length <= 3 ? 132 : 196;
  const cx = Math.round(W / 2);
  const cy = Math.round(H / 2);
  const rx = nodePaths.length <= 3 ? 172 : 190;
  const ry = nodePaths.length <= 3 ? 44 : 74;
  const nodeW = 136;
  const nodeH = 24;
  const pos = new Map();
  if (nodePaths.length === 2) {
    pos.set(nodePaths[0], { x: Math.round(W * 0.25), y: cy });
    pos.set(nodePaths[1], { x: Math.round(W * 0.75), y: cy });
  } else {
    nodePaths.forEach((p, i) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * i) / nodePaths.length;
      const x = Math.round(cx + rx * Math.cos(angle));
      const y = Math.round(cy + ry * Math.sin(angle));
      pos.set(p, { x, y });
    });
  }
  const edgesSvg = edgeList
    .filter((e) => pos.has(e.from) && pos.has(e.to))
    .map((e) => {
      const p1 = pos.get(e.from);
      const p2 = pos.get(e.to);
      const mx = Math.round((p1.x + p2.x) / 2);
      const my = Math.round((p1.y + p2.y) / 2 - 10);
      return `<g>
        <path d="M ${p1.x} ${p1.y} Q ${mx} ${my}, ${p2.x} ${p2.y}" fill="none" stroke="var(--muted-fg)" stroke-opacity="0.55" stroke-width="${Math.min(2.2, 1 + (e.weight || 1) * 0.12)}" marker-end="url(#cg-dep-arrow)" />
        <text x="${mx}" y="${my - 2}" text-anchor="middle" fill="var(--muted-fg)" font-size="10.5" font-family="var(--font-mono)">${e.weight}</text>
      </g>`;
    }).join('');
  const nodesSvg = nodePaths.map((p) => {
    const pt = pos.get(p);
    const base = p.split('/').pop() || p;
    const meta = fileMap.get(p);
    const x = Math.max(6, Math.min(W - nodeW - 6, pt.x - Math.round(nodeW / 2)));
    const y = Math.max(6, Math.min(H - nodeH - 6, pt.y - Math.round(nodeH / 2)));
    return `<g class="cg-node" data-filter-file="${escapeHtml(p)}">
      <title>${escapeHtml(p)}${meta ? ` (${meta.symbols} symbols)` : ''}</title>
      <rect x="${x}" y="${y}" width="${nodeW}" height="${nodeH}" rx="5" fill="var(--card)" stroke="var(--border)" stroke-width="1" />
      <text x="${x + nodeW / 2}" y="${y + 15.5}" text-anchor="middle" fill="var(--fg)" font-size="11" font-family="var(--font-mono)">${escapeHtml(shortLabel(base, 18))}</text>
    </g>`;
  }).join('');
  return `<div class="cg-graph-wrap">
    <svg class="cg-graph-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${tr('文件依赖拓扑图', 'File dependency graph')}">
      <defs>
        <marker id="cg-dep-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--muted-fg)" fill-opacity="0.75" />
        </marker>
      </defs>
      ${edgesSvg}
      ${nodesSvg}
    </svg>
  </div>`;
}

function renderCallGraphSvg(symbol, callers, callees) {
  const MAX_SIDE = 6;
  const leftNodes = callers.slice(0, MAX_SIDE);
  const rightNodes = callees.slice(0, MAX_SIDE);
  const rows = Math.max(1, leftNodes.length, rightNodes.length);
  const W = 540;
  const rowH = 30;
  const topY = 26;
  const bottomPad = (callers.length > MAX_SIDE || callees.length > MAX_SIDE) ? 20 : 12;
  const height = Math.max(78, topY + rows * rowH + bottomPad);
  const sideW = 152;
  const centerW = 156;
  const nodeH = 24;
  const leftX = 10;
  const centerX = Math.round((W - centerW) / 2);
  const rightX = W - sideW - 10;
  const bodyHeight = height - topY - bottomPad;
  const centerY = Math.round(topY + (bodyHeight - nodeH) / 2);
  const centerMidY = centerY + nodeH / 2;

  const placeColumn = (nodes, x) => {
    const totalH = nodes.length * rowH;
    const startY = Math.round(topY + (bodyHeight - totalH) / 2 + (rowH - nodeH) / 2);
    return nodes.map((node, i) => ({
      node,
      x,
      y: startY + i * rowH,
      midY: startY + i * rowH + nodeH / 2,
    }));
  };

  const leftPlaced = placeColumn(leftNodes, leftX);
  const rightPlaced = placeColumn(rightNodes, rightX);

  const edges = [
    ...leftPlaced.map((p) => {
      const x1 = p.x + sideW;
      const x2 = centerX - 3;
      const cx = Math.round((x1 + x2) / 2);
      return `<path d="M ${x1} ${p.midY} C ${cx} ${p.midY}, ${cx} ${centerMidY}, ${x2} ${centerMidY}" fill="none" stroke="var(--muted-fg)" stroke-opacity="0.6" stroke-width="1.2" marker-end="url(#cg-arrow)" />`;
    }),
    ...rightPlaced.map((p) => {
      const x1 = centerX + centerW;
      const x2 = p.x - 3;
      const cx = Math.round((x1 + x2) / 2);
      return `<path d="M ${x1} ${centerMidY} C ${cx} ${centerMidY}, ${cx} ${p.midY}, ${x2} ${p.midY}" fill="none" stroke="var(--muted-fg)" stroke-opacity="0.6" stroke-width="1.2" marker-end="url(#cg-arrow)" />`;
    }),
  ].join('');

  const renderNode = (p, w) => {
    const full = symbolLabel(p.node, p.node.id);
    const label = shortLabel(full, 20);
    return `<g class="cg-node" data-symbol-id="${escapeHtml(p.node.id)}" data-symbol-file="${escapeHtml(p.node.filePath || '')}">
      <title>${escapeHtml(full)}</title>
      <rect x="${p.x}" y="${p.y}" width="${w}" height="${nodeH}" rx="5" fill="var(--card)" stroke="var(--border)" stroke-width="1" />
      <text x="${p.x + w / 2}" y="${p.y + 15.5}" text-anchor="middle" fill="var(--fg)" font-size="11" font-family="var(--font-mono)">${escapeHtml(label)}</text>
    </g>`;
  };

  const centerFull = symbolLabel(symbol, symbol.id);
  const centerLabel = shortLabel(centerFull, 20);
  return `<div class="cg-graph-wrap">
    <svg class="cg-graph-svg" viewBox="0 0 ${W} ${height}" role="img" aria-label="${tr('调用关系图', 'Call graph')}">
      <defs>
        <marker id="cg-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--muted-fg)" fill-opacity="0.75" />
        </marker>
      </defs>
      <text x="${leftX + sideW / 2}" y="15" text-anchor="middle" fill="var(--muted-fg)" font-size="11">${tr('调用方', 'Callers')} (${callers.length})</text>
      <text x="${W / 2}" y="15" text-anchor="middle" fill="var(--muted-fg)" font-size="11">${tr('当前符号', 'Current')}</text>
      <text x="${rightX + sideW / 2}" y="15" text-anchor="middle" fill="var(--muted-fg)" font-size="11">${tr('被调方', 'Callees')} (${callees.length})</text>
      ${edges}
      ${leftPlaced.map((p) => renderNode(p, sideW)).join('')}
      ${rightPlaced.map((p) => renderNode(p, sideW)).join('')}
      <g class="cg-node cg-node-center">
        <title>${escapeHtml(centerFull)}</title>
        <rect x="${centerX}" y="${centerY}" width="${centerW}" height="${nodeH}" rx="5" fill="var(--primary)" stroke="var(--primary)" stroke-width="1.2" />
        <text x="${centerX + centerW / 2}" y="${centerY + 15.5}" text-anchor="middle" fill="var(--primary-fg)" font-size="11" font-weight="600" font-family="var(--font-mono)">${escapeHtml(centerLabel)}</text>
      </g>
      ${callers.length > MAX_SIDE ? `<text x="${leftX + sideW / 2}" y="${height - 5}" text-anchor="middle" fill="var(--muted-fg)" font-size="10">+${callers.length - MAX_SIDE} ${tr('更多', 'more')}</text>` : ''}
      ${callees.length > MAX_SIDE ? `<text x="${rightX + sideW / 2}" y="${height - 5}" text-anchor="middle" fill="var(--muted-fg)" font-size="10">+${callees.length - MAX_SIDE} ${tr('更多', 'more')}</text>` : ''}
    </svg>
  </div>`;
}

function renderFreshnessChart(wikiAvg, episodicAvg, queriesTotal, zeroHits) {
  const wPct = Math.max(0, Math.min(100, Math.round((wikiAvg || 0) * 100)));
  const ePct = Math.max(0, Math.min(100, Math.round((episodicAvg || 0) * 100)));
  const hitPct = queriesTotal > 0 ? Math.max(0, Math.min(100, Math.round(((queriesTotal - zeroHits) / queriesTotal) * 100))) : 100;
  const bars = [
    { label: tr('Wiki 新鲜度', 'Wiki Fresh'), pct: wPct, color: 'var(--ok)' },
    { label: tr('记忆新鲜度', 'Mem Fresh'), pct: ePct, color: 'var(--primary)' },
    { label: tr('检索命中率', 'Hit Rate'), pct: hitPct, color: hitPct < 70 ? 'var(--warn)' : 'var(--ok)' },
  ];
  return `<div class="health-bars" role="img" aria-label="${tr('知识健康度分布', 'Knowledge health overview')}">
    ${bars.map((b) => `<div class="health-row">
      <span class="health-label">${b.label}</span>
      <svg class="chart-svg" viewBox="0 0 200 8" preserveAspectRatio="none" style="width:100%;height:8px;border-radius:4px;overflow:hidden;">
        <rect x="0" y="0" width="200" height="8" fill="var(--muted)"></rect>
        <rect x="0" y="0" width="${Math.round((b.pct / 100) * 200)}" height="8" fill="${b.color}"></rect>
      </svg>
      <span class="health-val">${b.pct}%</span>
    </div>`).join('')}
  </div>`;
}

function renderMemoryTierBar(summary) {
  if (!summary || typeof summary.episodic_hot !== 'number') return '';
  const items = [
    { key: 'hot', label: tTier('hot'), count: summary.episodic_hot || 0, color: '#22c55e' },
    { key: 'warm', label: tTier('warm'), count: summary.episodic_warm || 0, color: '#f59e0b' },
    { key: 'fuzzy', label: tTier('fuzzy'), count: summary.episodic_fuzzy || 0, color: '#a78bfa' },
    { key: 'deep', label: tTier('deep'), count: summary.episodic_deep || 0, color: '#64748b' },
  ];
  const total = items.reduce((acc, it) => acc + it.count, 0);
  if (total <= 0) return '';
  const barW = 340;
  let cursor = 0;
  const nonZero = items.filter((it) => it.count > 0);
  const rects = nonZero.map((seg, idx) => {
    const isLast = idx === nonZero.length - 1;
    const rawW = isLast ? Math.max(0, barW - cursor) : Math.max(4, Math.round((seg.count / total) * barW));
    const x = cursor;
    const w = Math.max(0, Math.min(rawW, barW - x));
    cursor += w;
    return `<rect x="${x}" y="0" width="${w}" height="8" fill="${seg.color}"><title>${escapeHtml(seg.label)}: ${seg.count}</title></rect>`;
  }).join('');
  const legend = items.map((seg) =>
    `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--muted-fg);">
      <span style="width:7px;height:7px;border-radius:2px;background:${seg.color};display:inline-block;"></span>
      ${escapeHtml(seg.label)} <span class="mono">${seg.count}</span>
    </span>`
  ).join('');
  return `<div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">
    <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;">
      <span class="muted">${tr('记忆四层分布', 'Memory Tier Distribution')}</span>
      <span class="mono muted">${total} ${tr('条记忆', 'memories')}</span>
    </div>
    <svg class="chart-svg" viewBox="0 0 ${barW} 8" preserveAspectRatio="none" role="img" aria-label="${tr('记忆四层分布', 'Memory tier distribution')}" style="width:100%;height:8px;border-radius:4px;overflow:hidden;">
      <rect x="0" y="0" width="${barW}" height="8" fill="var(--muted)"></rect>
      ${rects}
    </svg>
    <div class="chip-bar" style="gap:10px;">${legend}</div>
  </div>`;
}
