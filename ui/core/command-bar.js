let cmdDebounceTimer = null;

function buildKbExportCompositePrompt(selectedIds) {
  const ids = Array.isArray(selectedIds) ? selectedIds : [];
  if (!ids.length) return { prompt: '', scopeLabel: '' };
  const has = (id) => ids.includes(id);
  const parts = [];
  if (has('notion')) parts.push(tr('Notion 增量同步', 'Notion sync'));
  if (has('local_bundle')) parts.push(tr('Markdown / JSON 快照导出', 'Markdown / JSON bundle'));
  if (has('custom_exporter')) parts.push(tr('自定义导出适配器脚手架', 'Custom exporter scaffold'));
  const scopeLabel = state.lang === 'en'
    ? `${parts.join(' · ')} (ew-knowledge-curate)`
    : `${parts.join(' · ')}（ew-knowledge-curate）`;
  const prompt = state.lang === 'en'
    ? [
        `Use the ew-knowledge-curate skill to handle knowledge export in this workspace.`,
        `Selected scope: ${parts.join(', ')}.`,
        '',
        'Guardrails:',
        '- Preview the export plan or dry-run diff first and wait for my confirmation before pushing remote writes or writing files.',
      ].join('\n')
    : [
        '请按 ew-knowledge-curate 技能处理当前工作区的知识库增量导出任务。',
        `本次导出范围：${parts.join('、')}。`,
        '',
        '约束：',
        '- 请先汇报预演结果或适配器方案，等我确认后再执行远端推送或落盘写入。',
      ].join('\n');
  return { prompt, scopeLabel };
}

function getCmdQuickSkillActions(query) {
  const counts = state.overview && state.overview.counts;
  const triageData = state.data && state.data.triage;
  let triageBadge = 0;
  if (triageData) {
    const cands = (Array.isArray(triageData.harvests) ? triageData.harvests : []).reduce(
      (acc, h) => acc + ((h.candidates || []).filter(isHarvestCandidatePending).length),
      0,
    );
    const chgs = (Array.isArray(triageData.pendingChanges) ? triageData.pendingChanges : []).length;
    const confs = (Array.isArray(triageData.conflicts) ? triageData.conflicts : (Array.isArray(triageData.openConflicts) ? triageData.openConflicts : [])).length;
    const rems = (Array.isArray(triageData.reminders) ? triageData.reminders : []).length;
    triageBadge = cands + chgs + confs + rems;
  } else if (counts) {
    triageBadge = (Number(counts.pendingChanges) || 0) + (Number(counts.openConflicts) || 0) + (Number(counts.openReminders) || 0);
  }
  const lintBadge = counts ? ((Number(counts.lintP0) || 0) + (Number(counts.lintP1) || 0) + (Number(counts.lintP2) || 0)) : 0;

  const actions = [
    {
      id: 'quick-triage-all',
      title: tr('待处理综合治理（候选 · 冲突 · 变更 · 提醒）', 'Unified Inbox Triage (Candidates · Conflicts · Reminders)'),
      desc: tr('拉起单个 Agent，在弹框中自由组合当前积压项一次清空', 'Combine pending candidates, conflicts, Wiki changes & reminders in one Agent run'),
      skill: 'ew-knowledge',
      badge: triageBadge > 0 ? String(triageBadge) : '',
      badgeTone: triageBadge > 0 ? 'warn' : '',
      keywords: 'triage inbox 待处理 综合 治理 候选 冲突 提醒 变更 ew-knowledge curate candidate conflict reminder',
      run: async () => {
        let data = state.data && state.data.triage;
        if (!data && state.status && state.status.state === 'connected') {
          try {
            data = await api('GET', '/api/v1/triage');
            state.data.triage = data;
          } catch {}
        }
        if (typeof openTriageCompositeLaunchModal === 'function') {
          openTriageCompositeLaunchModal(data || {}, 'default');
        }
      },
    },
    {
      id: 'quick-telemetry-curate',
      title: tr('知识库健康巡检与整理', 'Knowledge Health Curation & Lint'),
      desc: tr('组合排查 Lint 告警、零命中热点、待晋升记忆与遥测信号', 'Combine Lint findings, zero-hit hotspots, promotion candidates, and analytics signals'),
      skill: 'ew-knowledge-curate',
      badge: lintBadge > 0 ? String(lintBadge) : '',
      badgeTone: lintBadge > 0 ? 'warn' : '',
      keywords: 'telemetry health lint curate 健康 巡检 整理 告警 零命中 新鲜度 ew-knowledge-curate',
      run: async () => {
        let data = state.data && state.data.telemetry;
        if (!data && state.status && state.status.state === 'connected') {
          try {
            data = await api('GET', '/api/v1/telemetry', { query: { scope: state.telemetryScope || 'local' } });
            state.data.telemetry = data;
          } catch {}
        }
        if (typeof openTelemetryCurateLaunchModal === 'function') {
          openTelemetryCurateLaunchModal(data || {}, 'all');
        }
      },
    },
    {
      id: 'quick-kb-export',
      title: tr('知识库增量导出（Notion / Markdown / 自定义）', 'Export Knowledge Bundle (Notion / Markdown / Custom)'),
      desc: tr('按 ew-knowledge-curate 执行 --dry-run 预演、同步 Notion 或搭建导出器', 'Preview and sync to Notion, export Markdown/JSON, or scaffold custom exporter'),
      skill: 'ew-knowledge-curate',
      keywords: 'export notion markdown json adapter 导出 增量 同步 飞书 confluence ew-knowledge-curate',
      run: () => {
        openLaunchAgentModal({
          title: tr('Agent 执行知识库增量导出', 'Export Knowledge w/ Agent'),
          scopeOptions: [
            {
              id: 'notion',
              label: tr('Notion 增量同步', 'Notion Sync'),
              skill: 'ew-knowledge-curate',
              desc: tr('先 --dry-run 核对增删改，再增量同步到 Notion Database', 'Dry-run and incrementally sync to Notion Database'),
              selected: true,
            },
            {
              id: 'local_bundle',
              label: tr('Markdown / JSON 快照', 'Markdown / JSON Snapshot'),
              skill: 'ew-knowledge-curate',
              desc: tr('导出本地只读 Markdown 包或标准 JSON IR', 'Export local Markdown bundle or JSON IR snapshot'),
              selected: false,
            },
            {
              id: 'custom_exporter',
              label: tr('自定义导出器', 'Custom Exporter'),
              skill: 'ew-knowledge-curate',
              desc: tr('基于模板在 .evolve/exporters/ 创建新导出适配器', 'Scaffold a custom exporter plugin under .evolve/exporters/'),
              selected: false,
            },
          ],
          promptBuilder: buildKbExportCompositePrompt,
        });
      },
    },
    {
      id: 'quick-workflow-evolve',
      title: tr('Skill 自我演进评估', 'Run /workflow-evolve Assessment'),
      desc: tr('收集近期宿主历史与信号，区分真实 Skill 缺陷并提出最小化改进', 'Analyze recent host history & signals for confirmed Skill/process improvements'),
      skill: '/workflow-evolve',
      keywords: 'evolve workflow-evolve skill 演进 自演进 信号 复盘 优化 改进',
      run: () => {
        const prompt = typeof buildProjectSkillEvolvePrompt === 'function'
          ? buildProjectSkillEvolvePrompt()
          : (state.lang === 'en'
            ? 'Run /workflow-evolve to review recent run history, reminders, and signals for confirmed Skill/process defects, and wait for my approval before editing any Skill files.'
            : '请运行 /workflow-evolve 排查近期运行历史、提醒与信号中的真实 Skill/流程缺陷，先输出最小化改进建议等我明确批准后再修改 Skill 文件。');
        openLaunchAgentModal({
          title: tr('Agent 执行 /workflow-evolve', 'Run /workflow-evolve w/ Agent'),
          scopeLabel: tr('项目 Skill 自我演进（/workflow-evolve）', 'Project Skill evolution (/workflow-evolve)'),
          prompt,
        });
      },
    },
    {
      id: 'quick-skill-design',
      title: tr('创建、重构或校验 Skill 包', 'Author, Refactor, or Validate Skill'),
      desc: tr('按 ew-skill-design 规范编写新 Skill、瘦身重构或修复契约校验', 'Author new Skill packages, consolidate instructions, or fix contract checks'),
      skill: 'ew-skill-design',
      keywords: 'skill design author create refactor validate 编写 创建 新建 重构 校验 契约 ew-skill-design',
      run: () => {
        openLaunchAgentModal({
          title: tr('Agent 编写或重构 Skill', 'Design / Refactor Skill w/ Agent'),
          scopeLabel: tr('Skill 包设计与契约校验（ew-skill-design）', 'Skill authoring & validation (ew-skill-design)'),
          prompt: state.lang === 'en'
            ? [
                'Use the ew-skill-design skill to help me author, refactor, or validate a Skill package in this workspace.',
                '',
                'Guardrails:',
                '- Inspect current workspace Skills first and confirm the target Skill ID and plan with me before editing.',
              ].join('\n')
            : [
                '请按 ew-skill-design 技能协助我编写、重构或校验当前项目的 Skill 包。',
                '',
                '约束：',
                '- 请先检查项目现有 Skill 状态，与我确认目标 Skill ID 和方案后再开始编辑。',
              ].join('\n'),
        });
      },
    },
    {
      id: 'quick-openviking',
      title: tr('OpenViking 跨项目知识与同步', 'OpenViking Global Knowledge & Sync'),
      desc: tr('规划项目 Wiki 与 OpenViking 全局记忆/资料库的分工、检索与同步', 'Coordinate project Wiki with OpenViking global memories, resources & sync'),
      skill: 'ew-openviking',
      keywords: 'openviking global memory sync experience 跨项目 全局 记忆 同步 资料入库 ew-openviking',
      run: () => {
        openLaunchAgentModal({
          title: tr('Agent 处理 OpenViking 知识同步', 'OpenViking Knowledge Sync w/ Agent'),
          scopeLabel: tr('跨项目知识分工与同步（ew-openviking）', 'Cross-project knowledge & sync (ew-openviking)'),
          prompt: state.lang === 'en'
            ? [
                'Use the ew-openviking skill (coordinating with ew-knowledge for project Wiki governance) to inspect current OpenViking backend status and cross-project knowledge sync needs.',
                '',
                'Guardrails:',
                '- Summarize current state and propose next actions first, and wait for my confirmation before writing or syncing.',
              ].join('\n')
            : [
                '请按 ew-openviking 技能（配合 ew-knowledge）检查当前 OpenViking 知识后端状态与跨项目知识同步需求。',
                '',
                '约束：',
                '- 请先汇报现状与同步方案，等我确认后再执行写入或同步。',
              ].join('\n'),
        });
      },
    },
  ];

  const trimmed = String(query || '').trim().toLowerCase();
  if (!trimmed) return actions;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return actions.filter((act) => {
    const hay = `${act.title} ${act.desc} ${act.skill} ${act.keywords}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

function getCmdFlatItems() {
  const items = [];
  const cb = state.cmdBar;
  if (!cb.query) {
    for (const act of getCmdQuickSkillActions('')) {
      items.push({ source: 'action', item: act });
    }
    return items;
  }
  for (const hit of cb.kbHits) {
    items.push({ source: 'kb', item: hit });
  }
  for (const hit of cb.codeHits) {
    items.push({ source: 'code', item: hit });
  }
  for (const act of getCmdQuickSkillActions(cb.query)) {
    items.push({ source: 'action', item: act });
  }
  return items;
}

function renderCommandBarList() {
  const listEl = $('cmd-list');
  if (!listEl) return;
  const cb = state.cmdBar;
  const renderActionRows = (actions, startIdx) => actions.map((act, offset) => {
    const i = startIdx + offset;
    const sel = i === cb.activeIndex ? 'selected' : '';
    const toneCls = act.badgeTone ? ` ${escapeHtml(act.badgeTone)}` : '';
    return `<div class="cmd-item ${sel}" data-cmd-idx="${i}" data-cmd-action="${escapeHtml(act.id)}">
      <div class="row-main">
        <div class="row-body">
          <span class="row-title clamp-2">${escapeHtml(act.title)}</span>
          <div class="muted clamp-2" style="font-size:11px;">${escapeHtml(act.desc)}</div>
        </div>
        <div class="row-aside">
          ${act.badge ? `<span class="pill${toneCls}">${escapeHtml(act.badge)}</span>` : ''}
          <span class="pill mono">${escapeHtml(act.skill)}</span>
        </div>
      </div>
    </div>`;
  }).join('');

  if (cb.error) {
    listEl.innerHTML = `<div class="muted" style="padding:10px;color:var(--danger);">${escapeHtml(cb.error)}</div>`;
    return;
  }
  if (cb.loading) {
    listEl.innerHTML = `<div class="muted" style="padding:12px;text-align:center;">${tr('正在检索知识库与代码图谱…', 'Searching Knowledge & CodeGraph…')}</div>`;
    return;
  }
  if (!cb.query) {
    const quickActions = getCmdQuickSkillActions('');
    if (cb.activeIndex >= quickActions.length) cb.activeIndex = 0;
    listEl.innerHTML = `
      <div class="cmd-hint-bar">${tr('输入关键词即时检索 Wiki、工作记忆与代码图谱，或直接选择快捷 Skill 动作', 'Type to search Wiki, Memory & CodeGraph, or pick a quick Skill action below')}</div>
      <div class="cmd-group-label">${tr('快捷 Skill 动作', 'Quick Skill Actions')}</div>
      ${renderActionRows(quickActions, 0)}`;
    listEl.querySelectorAll('[data-cmd-idx]').forEach((el) => {
      el.addEventListener('click', () => {
        selectCmdItem(Number(el.dataset.cmdIdx));
      });
    });
    return;
  }
  const matchedActions = getCmdQuickSkillActions(cb.query);
  const flat = getCmdFlatItems();
  const ovCounts = state.overview && state.overview.counts;
  const localKbTotal = ovCounts
    ? (Number(ovCounts.constraints) || 0) + (Number(ovCounts.references) || 0) + (Number(ovCounts.episodic) || 0)
    : 0;
  const activeBackend = cb.kbBackend && cb.kbBackend.active ? String(cb.kbBackend.active) : '';
  const backendWarnHtml = (cb.kbHits.length === 0 && activeBackend && activeBackend !== 'local' && localKbTotal > 0)
    ? `<div class="notice warn" style="margin:6px 8px;" data-cmd-backend-warn="1">
        <div style="min-width:0;flex:1;font-size:11px;">
          <strong>${tr(`知识检索后端 (${escapeHtml(activeBackend)}) 返回 0 条`, `KB search backend (${escapeHtml(activeBackend)}) returned 0 hits`)}</strong>
          <div class="muted">${tr(`本地仍有 ${localKbTotal} 条知识，请检查后端同步或切回本地检索。`, `${localKbTotal} local record(s) exist; verify backend sync or switch to local.`)}</div>
        </div>
      </div>`
    : '';
  if (flat.length === 0) {
    listEl.innerHTML = `${backendWarnHtml}<div class="muted" style="padding:12px;text-align:center;">${tr('未找到匹配条目、代码符号或快捷动作', 'No matching knowledge items, symbols, or actions')}</div>`;
    return;
  }
  if (cb.activeIndex >= flat.length) cb.activeIndex = 0;
  let idx = 0;
  let html = backendWarnHtml;
  if (cb.kbHits.length) {
    html += `<div class="cmd-group-label">${tr('知识库（Wiki 与记忆）', 'Knowledge (Wiki & Memory)')}</div>`;
    html += cb.kbHits.map((h) => {
      const i = idx++;
      const sel = i === cb.activeIndex ? 'selected' : '';
      const preview = typeof stripMarkdownPreview === 'function'
        ? stripMarkdownPreview(h.snippet || h.content || '', 100)
        : String(h.snippet || h.content || '').slice(0, 100);
      return `<div class="cmd-item ${sel}" data-cmd-idx="${i}">
        <div class="row-main">
          <div class="row-body">
            <span class="row-title clamp-2">${escapeHtml(formatKbTitle(h))}</span>
            ${preview ? `<div class="muted clamp-2" style="font-size:11px;">${escapeHtml(preview)}</div>` : ''}
          </div>
          <div class="row-aside">
            ${typeof renderKbStorageBadge === 'function' ? renderKbStorageBadge(h) : ''}
            <span class="pill">${escapeHtml(tEpiType(h.type) || tKind(h.kind || h.storageKind) || 'kb')}</span>
          </div>
        </div>
      </div>`;
    }).join('');
  }
  if (cb.codeHits.length) {
    html += `<div class="cmd-group-label">${tr('代码图谱（CodeGraph）', 'CodeGraph Symbols')}</div>`;
    html += cb.codeHits.map((h) => {
      const i = idx++;
      const sel = i === cb.activeIndex ? 'selected' : '';
      return `<div class="cmd-item ${sel}" data-cmd-idx="${i}">
        <div class="row-main">
          <div class="row-body">
            <span class="row-title mono">${escapeHtml(h.qualifiedName || h.name || h.id)}</span>
            <div class="muted mono">${escapeHtml(h.filePath || '')}${h.startLine ? `:L${h.startLine}` : ''}</div>
          </div>
          <div class="row-aside">
            <span class="pill">${escapeHtml(h.kind || 'symbol')}</span>
          </div>
        </div>
      </div>`;
    }).join('');
  }
  if (matchedActions.length) {
    html += `<div class="cmd-group-label">${tr('快捷 Skill 动作', 'Quick Skill Actions')}</div>`;
    html += renderActionRows(matchedActions, idx);
    idx += matchedActions.length;
  }
  listEl.innerHTML = html;
  listEl.querySelectorAll('[data-cmd-idx]').forEach((el) => {
    el.addEventListener('click', () => {
      selectCmdItem(Number(el.dataset.cmdIdx));
    });
  });
}

function selectCmdItem(index) {
  const flat = getCmdFlatItems();
  const entry = flat[index];
  if (!entry) return;
  closeCommandBar();
  if (entry.source === 'action') {
    if (entry.item && typeof entry.item.run === 'function') {
      void entry.item.run();
    }
  } else if (entry.source === 'kb') {
    const h = entry.item;
    void openKbItem({ id: h.rawId || h.id, scope: h.scope || state.kbScope, kind: h.kind });
  } else {
    const h = entry.item;
    void openCodeSymbol(h.id, h.filePath);
  }
}

async function runCommandBarSearch(query) {
  const trimmed = query.trim();
  state.cmdBar.query = trimmed;
  state.cmdBar.activeIndex = 0;
  state.cmdBar.error = null;
  if (!trimmed) {
    state.cmdBar.loading = false;
    state.cmdBar.kbHits = [];
    state.cmdBar.kbBackend = null;
    state.cmdBar.codeHits = [];
    renderCommandBarList();
    return;
  }
  state.cmdBar.loading = true;
  renderCommandBarList();
  try {
    const [kbRes, codeRes] = await Promise.allSettled([
      api('GET', '/api/v1/kb/search', { query: { q: trimmed, mode: 'merged', scope: state.kbScope, limit: 8 } }),
      api('GET', '/api/v1/code/search', { query: { q: trimmed, limit: 8 } }),
    ]);
    if (state.cmdBar.query !== trimmed) return;
    if (kbRes.status === 'rejected' && codeRes.status === 'rejected') {
      const err = kbRes.reason || codeRes.reason;
      state.cmdBar.error = err instanceof Error ? err.message : String(err);
      state.cmdBar.kbHits = [];
      state.cmdBar.kbBackend = null;
      state.cmdBar.codeHits = [];
    } else {
      state.cmdBar.kbHits = kbRes.status === 'fulfilled' && kbRes.value && Array.isArray(kbRes.value.results)
        ? kbRes.value.results
        : [];
      state.cmdBar.kbBackend = kbRes.status === 'fulfilled' && kbRes.value && kbRes.value.knowledge_backend && typeof kbRes.value.knowledge_backend === 'object'
        ? kbRes.value.knowledge_backend
        : null;
      state.cmdBar.codeHits = codeRes.status === 'fulfilled' && Array.isArray(codeRes.value)
        ? codeRes.value
        : [];
    }
  } catch (err) {
    state.cmdBar.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (state.cmdBar.query === trimmed) {
      state.cmdBar.loading = false;
      renderCommandBarList();
    }
  }
}

function openCommandBar() {
  state.cmdBar.open = true;
  const backdrop = $('cmd-backdrop');
  backdrop.hidden = false;
  const input = $('cmd-input');
  input.value = state.cmdBar.query;
  renderCommandBarList();
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

function closeCommandBar() {
  state.cmdBar.open = false;
  $('cmd-backdrop').hidden = true;
  if (state.sseRefreshPending && !isInteractiveFormActive()) {
    state.sseRefreshPending = false;
    void refreshAll();
  }
}
