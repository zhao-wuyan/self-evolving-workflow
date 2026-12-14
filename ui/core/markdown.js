function isMarkdownArtifact(title, meta, text) {
  const hint = `${title || ''} ${meta || ''}`.toLowerCase();
  if (/\.(?:md|markdown|mdx)\b/.test(hint)) return true;
  if (/\.(?:json|jsonl|yaml|yml|toml|log|txt|xml|csv|ts|js|css|html)\b/.test(hint)) return false;
  const src = String(text || '').trim();
  if (!src) return false;
  if (/^\s*[\[{]/.test(src)) {
    try { JSON.parse(src); return false; } catch {}
  }
  if (/^---\r?\n[\s\S]+?\r?\n---\r?\n[\s\S]*^#{1,6}\s+/m.test(src)) return true;
  let signals = 0;
  if (/^#{1,6}\s+\S/m.test(src)) signals += 2;
  if (/^```/m.test(src)) signals += 1;
  if (/^\s*[-*+]\s+\S/m.test(src)) signals += 1;
  if (/^\s*\d+\.\s+\S/m.test(src)) signals += 1;
  if (/\*\*[^*\n]+\*\*/.test(src)) signals += 1;
  if (/`[^`\n]+`/.test(src)) signals += 1;
  return signals >= 2;
}

function normalizeWikiLinkTarget(rawTarget) {
  const clean = String(rawTarget || '').trim();
  if (!clean) return '';
  if (clean.includes('/')) return clean;
  if (/^entry-/i.test(clean)) return `entries/${clean}`;
  return clean;
}

function renderMarkdownInline(raw, opts = {}) {
  const enableWikilinks = opts && opts.wikilinks !== false;
  const codeSlots = [];
  const withPlaceholders = String(raw || '').replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  let html = escapeHtml(withPlaceholders);
  if (enableWikilinks) {
    html = html.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (full, rawTarget, rawAlias) => {
      const target = normalizeWikiLinkTarget(rawTarget);
      if (!target) return full;
      let display = rawAlias ? rawAlias.trim() : rawTarget.trim();
      if (!rawAlias && typeof resolveKnowledgeNodeMeta === 'function') {
        const meta = resolveKnowledgeNodeMeta(target);
        if (meta && meta.label && !meta.isFallbackHash) {
          display = shortLabel(meta.label, 42);
        }
      }
      return `<button type="button" class="md-wikilink" data-open-kb="${escapeHtml(target)}" data-tip="${escapeHtml(target)}">${escapeHtml(display)}</button>`;
    });
  }
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label, rawUrl) => {
    const url = rawUrl.replace(/&amp;/g, '&');
    if (/^file:\/\//i.test(url)) {
      let tip = url;
      try {
        tip = decodeURIComponent(url.replace(/^file:\/+/i, (m) => (m.length >= 8 ? '/' : '')).replace(/^\/([a-zA-Z]:\/)/, '$1'));
      } catch {}
      return `<button type="button" class="md-filelink" data-open-md-file="${escapeHtml(url)}" data-tip="${escapeHtml(tip)}">${label}</button>`;
    }
    if (/^(?:https?:|mailto:)/i.test(url)) {
      return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" data-ext-url="${escapeHtml(url)}">${label}</a>`;
    }
    if (!url.startsWith('#') && !url.startsWith('//') && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) {
      return `<button type="button" class="md-filelink" data-open-md-file="${escapeHtml(url)}" data-tip="${escapeHtml(url)}">${label}</button>`;
    }
    return full;
  });
  html = html.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  html = html.replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
  return html.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function renderArtifactMarkdown(rawText, opts = {}) {
  let src = String(rawText || '').replace(/\r\n?/g, '\n');
  const blocks = [];
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(src);
  if (fmMatch && /:/.test(fmMatch[1])) {
    const fmBody = fmMatch[1].trim();
    const fmLines = fmBody ? fmBody.split('\n').length : 0;
    blocks.push(
      `<details class="md-frontmatter"><summary>YAML Frontmatter (${fmLines} ${tr('行', 'lines')})</summary><pre>${escapeHtml(fmBody)}</pre></details>`,
    );
    src = src.slice(fmMatch[0].length);
  }

  const lines = src.split('\n');
  let i = 0;
  const isSpecialStart = (ln, nextLn) => {
    const t = ln.trim();
    if (!t) return true;
    if (/^```/.test(t)) return true;
    if (/^#{1,6}\s+/.test(t)) return true;
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(t)) return true;
    if (/^>\s?/.test(t)) return true;
    if (/^\s*[-*+]\s+/.test(ln) || /^\s*\d+\.\s+/.test(ln)) return true;
    if (ln.includes('|') && typeof nextLn === 'string' && /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(nextLn.trim())) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    const fenceMatch = /^```([^\s`]*)/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeBody = codeLines.join('\n');
      if (lang && typeof renderDiagramBlock === 'function') {
        const diagramHtml = renderDiagramBlock(lang, codeBody);
        if (diagramHtml) {
          blocks.push(diagramHtml);
          continue;
        }
      } else if (lang.toLowerCase() === 'mermaid' && typeof renderMermaidBlock === 'function') {
        const diagramHtml = renderMermaidBlock(codeBody);
        if (diagramHtml) {
          blocks.push(diagramHtml);
          continue;
        }
      }
      blocks.push(
        `<div class="md-code-block">${lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : ''}<pre><code>${escapeHtml(codeBody)}</code></pre></div>`,
      );
      continue;
    }
    const headMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headMatch) {
      const level = headMatch[1].length;
      blocks.push(`<h${level}>${renderMarkdownInline(headMatch[2], opts)}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      blocks.push('<hr/>');
      i += 1;
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(renderMarkdownInline(lines[i].trim().replace(/^>\s?/, ''), opts));
        i += 1;
      }
      blocks.push(`<blockquote>${qLines.join('<br/>')}</blockquote>`);
      continue;
    }
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i + 1].trim())
    ) {
      const headers = splitMarkdownTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitMarkdownTableRow(lines[i]));
        i += 1;
      }
      const colClasses = headers.map((h, ci) => {
        const plainH = stripMarkdownPreview(h, 0);
        let maxCellLen = plainH.length;
        for (const r of rows) {
          const cellLen = stripMarkdownPreview(r[ci] || '', 0).length;
          if (cellLen > maxCellLen) maxCellLen = cellLen;
        }
        if (maxCellLen <= 14) return ' class="md-col-compact"';
        if (maxCellLen <= 28) return ' class="md-col-med"';
        return '';
      });
      const thead = `<thead><tr>${headers.map((h, ci) => `<th${colClasses[ci]}>${renderMarkdownInline(h, opts)}</th>`).join('')}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td${colClasses[ci]}>${renderMarkdownInline(r[ci] || '', opts)}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      blocks.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }
    const ulMatch = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (ulMatch) {
      const items = [];
      while (i < lines.length) {
        const m = /^(\s*)[-*+]\s+(.+)$/.exec(lines[i]);
        if (!m) break;
        const pad = Math.min(Math.floor(m[1].length / 2), 3) * 14;
        items.push(`<li${pad ? ` style="margin-left:${pad}px;"` : ''}>${renderMarkdownInline(m[2], opts)}</li>`);
        i += 1;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    const olMatch = /^(\s*)\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      const items = [];
      while (i < lines.length) {
        const m = /^(\s*)\d+\.\s+(.+)$/.exec(lines[i]);
        if (!m) break;
        const pad = Math.min(Math.floor(m[1].length / 2), 3) * 14;
        items.push(`<li${pad ? ` style="margin-left:${pad}px;"` : ''}>${renderMarkdownInline(m[2], opts)}</li>`);
        i += 1;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    const paraLines = [];
    while (i < lines.length && !isSpecialStart(lines[i], lines[i + 1])) {
      paraLines.push(renderMarkdownInline(lines[i], opts));
      i += 1;
    }
    if (paraLines.length) {
      blocks.push(`<p>${paraLines.join('<br/>')}</p>`);
    } else {
      i += 1;
    }
  }
  const extraClass = opts && opts.compact ? ' kb-md-view' : '';
  return `<div class="md-view${extraClass}">${blocks.join('')}</div>`;
}

function stripMarkdownPreview(rawText, maxLen = 160) {
  let src = String(rawText || '').replace(/\r\n?/g, '\n');
  src = src.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '');
  src = src
    .replace(/```[^\n]*\n([\s\S]*?)```/g, ' $1 ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/\[\[([^\]|\n]+?)\|([^\]\n]+?)\]\]/g, '$2')
    .replace(/\[\[([^\]\n]+?)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/~~([^~\n]+?)~~/g, '$1')
    .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!maxLen || src.length <= maxLen) return src;
  return `${src.slice(0, maxLen - 1)}…`;
}

async function copyTextSilently(text) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
    if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    }
  } catch {
    // Ignore clipboard rejection in restricted frames
  }
  return false;
}

function normalizePosixSegments(raw) {
  const parts = String(raw || '').replace(/\\/g, '/').split('/');
  const out = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length) out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join('/');
}

function resolveLogicalRelativePath(baseFilePath, rawLink) {
  let clean = String(rawLink || '').trim();
  const hashIdx = clean.indexOf('#');
  if (hashIdx >= 0) clean = clean.slice(0, hashIdx);
  const queryIdx = clean.indexOf('?');
  if (queryIdx >= 0) clean = clean.slice(0, queryIdx);
  clean = clean.replace(/\\/g, '/');
  if (!clean) return '';
  const baseNorm = normalizePosixSegments(baseFilePath || '');
  const baseDir = baseNorm.includes('/') ? baseNorm.slice(0, baseNorm.lastIndexOf('/')) : '';
  return normalizePosixSegments(baseDir ? `${baseDir}/${clean}` : clean);
}

function findMatchingSessionArtifact(artifactMap, rawLink, currentArtifactPath, currentRunId) {
  if (!Array.isArray(artifactMap) || artifactMap.length === 0) return null;
  let clean = String(rawLink || '').trim();
  if (!clean || /^file:\/\//i.test(clean) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) return null;
  const hashIdx = clean.indexOf('#');
  if (hashIdx >= 0) clean = clean.slice(0, hashIdx);
  const queryIdx = clean.indexOf('?');
  if (queryIdx >= 0) clean = clean.slice(0, queryIdx);
  const direct = normalizePosixSegments(clean);
  const relativeToCurrent = resolveLogicalRelativePath(currentArtifactPath || '', clean);
  const targets = [relativeToCurrent, direct].filter(Boolean);
  if (!targets.length) return null;

  const matchesPath = (a) => {
    const p = normalizePosixSegments(a && a.path ? a.path : '');
    return Boolean(p && targets.includes(p));
  };
  if (currentRunId) {
    const sameRun = artifactMap.find((a) => a && a.runId === currentRunId && matchesPath(a));
    if (sameRun) return sameRun;
  }
  const allHits = artifactMap.filter(matchesPath);
  if (allHits.length === 1) return allHits[0];
  return null;
}

function parseJsonArtifact(title, meta, text) {
  const src = String(text || '').trim();
  if (!src || src.length > 1500000) return null;
  const first = src[0];
  if (first !== '{' && first !== '[') return null;
  try {
    return { ok: true, value: JSON.parse(src) };
  } catch {
    return null;
  }
}

function renderJsonTree(value, opts = {}) {
  const defaultOpenDepth = typeof opts.defaultOpenDepth === 'number' ? opts.defaultOpenDepth : 2;
  const maxNodes = typeof opts.maxNodes === 'number' ? opts.maxNodes : 2500;
  let renderedCount = 0;
  let truncated = false;

  const renderPrimitive = (v) => {
    if (v === null) return '<span class="json-null">null</span>';
    if (typeof v === 'boolean') return `<span class="json-bool">${v ? 'true' : 'false'}</span>`;
    if (typeof v === 'number') return `<span class="json-num">${escapeHtml(String(v))}</span>`;
    return `<span class="json-str">"${escapeHtml(String(v))}"</span>`;
  };

  const buildNode = (val, keyLabel, depth) => {
    renderedCount += 1;
    if (renderedCount > maxNodes) {
      truncated = true;
      return '';
    }
    const keyHtml = keyLabel !== null
      ? `<span class="json-key">"${escapeHtml(String(keyLabel))}"</span><span class="json-punct">: </span>`
      : '';
    if (val === null || typeof val !== 'object') {
      return `<div class="json-leaf">${keyHtml}${renderPrimitive(val)}</div>`;
    }
    const isArr = Array.isArray(val);
    const entries = isArr ? val.map((item, idx) => [idx, item]) : Object.entries(val);
    const openChar = isArr ? '[' : '{';
    const closeChar = isArr ? ']' : '}';
    if (entries.length === 0) {
      return `<div class="json-leaf">${keyHtml}<span class="json-punct">${openChar}${closeChar}</span></div>`;
    }
    const countLabel = isArr
      ? tr(`${entries.length} 项`, `${entries.length} items`)
      : tr(`${entries.length} 键`, `${entries.length} keys`);
    const previewHint = !isArr && depth > 0
      ? entries.slice(0, 3).map(([k]) => String(k)).join(', ') + (entries.length > 3 ? ', …' : '')
      : '';
    const isOpen = depth < defaultOpenDepth;
    const childrenHtml = entries.map(([k, child]) => buildNode(child, isArr ? null : k, depth + 1)).join('');
    return `<details class="json-node" data-json-depth="${depth}"${isOpen ? ' open' : ''}>
      <summary class="json-summary">${keyHtml}<span class="json-punct">${openChar}</span><span class="json-meta">${escapeHtml(countLabel)}${previewHint ? ` · ${escapeHtml(previewHint)}` : ''}</span><span class="json-punct json-close-inline">${closeChar}</span></summary>
      <div class="json-children">${childrenHtml}</div>
      <div class="json-close-line"><span class="json-punct">${closeChar}</span></div>
    </details>`;
  };

  const rootSummary = Array.isArray(value)
    ? `JSON Array · ${tr(`${value.length} 项`, `${value.length} items`)}`
    : (value && typeof value === 'object')
      ? `JSON Object · ${tr(`${Object.keys(value).length} 键`, `${Object.keys(value).length} keys`)}`
      : 'JSON';
  const treeBody = buildNode(value, null, 0);
  const truncBanner = truncated
    ? `<div class="muted json-trunc-note">${tr(`节点超过 ${maxNodes} 个已截断，可点击右上角「源码」查看完整 JSON。`, `Truncated after ${maxNodes} nodes; switch to Raw to inspect the full JSON.`)}</div>`
    : '';
  return `<div class="json-view">
    <div class="json-toolbar">
      <span class="muted mono json-root-meta">${escapeHtml(rootSummary)}</span>
      <div class="json-toolbar-actions">
        <button type="button" class="btn sm ghost" data-json-tree-action="expand-all">${tr('全部展开', 'Expand All')}</button>
        <button type="button" class="btn sm ghost" data-json-tree-action="collapse-all">${tr('全部折叠', 'Collapse')}</button>
      </div>
    </div>
    <div class="json-tree-root">${treeBody}</div>
    ${truncBanner}
  </div>`;
}
