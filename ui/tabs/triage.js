function parseConflictCandidateRef(rawId) {
  const s = String(rawId || '');
  if (!s.startsWith('candidate:')) return null;
  const parts = s.split(':');
  if (parts.length >= 3) {
    return { closeoutId: parts[1], candidateId: parts.slice(2).join(':') };
  }
  return { closeoutId: '', candidateId: parts[1] || '' };
}

function buildConflictCandidateLookup(harvestCandidates) {
  const byFull = new Map();
  const byCid = new Map();
  for (const cand of harvestCandidates || []) {
    const cid = String(cand.id || cand.candidate_id || '').trim();
    const closeoutId = String(cand.closeoutId || '').trim();
    if (!cid) continue;
    if (closeoutId) byFull.set(`candidate:${closeoutId}:${cid}`, cand);
    if (!byCid.has(cid)) byCid.set(cid, cand);
  }
  return {
    get(rawId) {
      const key = String(rawId || '');
      if (byFull.has(key)) return byFull.get(key);
      const parsed = parseConflictCandidateRef(key);
      if (parsed && parsed.candidateId && byCid.has(parsed.candidateId)) {
        return byCid.get(parsed.candidateId);
      }
      return null;
    },
  };
}

let conflictKbFetchGen = 0;
function ensureConflictKbItemsLoaded(rawIds, force) {
  const uniqueIds = [];
  const seen = new Set();
  for (const raw of rawIds || []) {
    const id = String(raw || '').trim();
    if (!id || id.startsWith('candidate:') || seen.has(id)) continue;
    seen.add(id);
    const cached = state.conflictItemCache[id];
    if (!force && cached && (cached.status === 'ok' || cached.status === 'loading')) continue;
    uniqueIds.push(id);
  }
  if (!uniqueIds.length) return;
  const gen = ++conflictKbFetchGen;
  const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
  const isStale = () => gen !== conflictKbFetchGen || (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs);
  for (const id of uniqueIds) {
    state.conflictItemCache[id] = { status: 'loading' };
  }
  void (async () => {
    const concurrency = 4;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, uniqueIds.length) }, async () => {
      while (cursor < uniqueIds.length) {
        if (isStale()) return;
        const id = uniqueIds[cursor++];
        try {
          const detail = await api('GET', '/api/v1/kb/item', {
            query: { id, resolved: true, includeMembers: false },
          });
          if (isStale()) return;
          const rec = (detail && detail.record) || detail || null;
          if (rec && typeof rec === 'object') {
            state.conflictItemCache[id] = {
              status: 'ok',
              id: rec.id || id,
              rawId: rec.rawId || id,
              title: String(rec.title || '').trim(),
              content: String(rec.content || rec.snippet || '').trim(),
              kind: rec.kind || rec.storageKind || '',
              scope: rec.scope || 'project',
            };
          } else {
            state.conflictItemCache[id] = {
              status: 'err',
              error: tr('未找到条目内容', 'Entry content not found'),
            };
          }
        } catch (err) {
          if (isStale()) return;
          state.conflictItemCache[id] = {
            status: 'err',
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    });
    await Promise.allSettled(workers);
    if (isStale()) return;
    if (state.tab !== 'triage') return;
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    renderBody();
  })();
}

function getConflictTargetTitle(targetId) {
  const id = String(targetId || '');
  if (!id) return tr('证据反馈', 'Evidence');
  const cached = state.conflictItemCache[id];
  if (cached && cached.status === 'ok' && cached.title) return cached.title;
  return id;
}

function extractConflictKindFromReason(reason) {
  const m = String(reason || '').match(/\((constraint|reference|deterministic_check|episodic)\)/i);
  return m ? m[1].toLowerCase() : '';
}

function buildConflictCuratePrompt(list, scopeLabel, candidateLookup) {
  const items = Array.isArray(list) ? list : [];
  const isSingle = items.length === 1;
  if (isSingle) {
    const c = items[0];
    const cid = c.conflict_id || c.id || '';
    const rightTitle = getConflictTargetTitle(c.right_id);
    if (state.lang === 'en') {
      return [
        `Use the ew-knowledge-curate skill to review and resolve knowledge conflict ${cid} (${c.relation || 'conflict'}).`,
        `- Left: ${c.left_id}`,
        `- Right: ${c.right_id || 'evidence'}${rightTitle && rightTitle !== c.right_id ? ` (${rightTitle})` : ''}`,
        '',
        'Guardrails:',
        `- ${workspaceScratchGuardrail()}`,
        '- Inspect the live full texts first and wait for my confirmation before applying any Wiki changes or resolving the conflict.',
      ].join('\n');
    }
    return [
      `请按 ew-knowledge-curate 技能审阅并裁决这条知识冲突：${cid}（关系：${c.relation || 'conflict'}）。`,
      `- 左侧：${c.left_id}`,
      `- 右侧：${c.right_id || '证据反馈'}${rightTitle && rightTitle !== c.right_id ? `（${rightTitle}）` : ''}`,
      '',
      '约束：',
      `- ${workspaceScratchGuardrail()}`,
      '- 请先读取最新原文完成评估并给出裁决方案，等我确认后再执行写入或裁决。',
    ].join('\n');
  }

  const targetIds = Array.from(new Set(items.map((c) => c.right_id).filter(Boolean)));
  const targetSummary = targetIds.length === 1
    ? (() => {
        const rid = targetIds[0];
        const title = getConflictTargetTitle(rid);
        return title && title !== rid
          ? (state.lang === 'en' ? `${rid} (${title})` : `${rid}（${title}）`)
          : rid;
      })()
    : '';
  if (state.lang === 'en') {
    return [
      'Use the ew-knowledge-curate skill to review and resolve unresolved knowledge conflicts in this workspace.',
      scopeLabel ? `Scope: ${scopeLabel}` : '',
      targetSummary ? `Target entry: ${targetSummary}` : '',
      '',
      'Guardrails:',
      `- ${workspaceScratchGuardrail()}`,
      '- Inspect live conflicts and full texts first, then wait for my confirmation before applying any Wiki changes or resolving conflicts.',
    ].filter(Boolean).join('\n');
  }
  return [
    '请按 ew-knowledge-curate 技能整理并裁决当前工作区的未决知识冲突。',
    scopeLabel ? `处理范围：${scopeLabel}` : '',
    targetSummary ? `目标条目：${targetSummary}` : '',
    '',
    '约束：',
    `- ${workspaceScratchGuardrail()}`,
    '- 请先基于最新实时状态核对原文并给出裁决方案，等我确认后再执行写入或裁决。',
  ].filter(Boolean).join('\n');
}

function buildHarvestCandidatesPrompt(candidates) {
  if (state.lang === 'en') {
    return [
      'Use the ew-knowledge skill to review pending harvest candidates in this workspace.',
      '',
      'Guardrails:',
      `- ${workspaceScratchGuardrail()}`,
      '- Inspect live pending candidates first and wait for my confirmation before publishing, staging, or routing any entries.',
    ].join('\n');
  }
  return [
    '请按 ew-knowledge 技能审阅并处理当前工作区的待处理提炼候选。',
    '',
    '约束：',
    `- ${workspaceScratchGuardrail()}`,
    '- 请先基于最新实时状态核对候选并给出分流方案，等我确认后再执行发布、提案或路由操作。',
  ].join('\n');
}

function buildPendingChangesPrompt(changes) {
  if (state.lang === 'en') {
    return [
      'Use the ew-knowledge skill to review pending Wiki change proposals in this workspace.',
      '',
      'Guardrails:',
      '- Inspect live proposal diffs against the current repository first and wait for my confirmation before applying or staging revisions.',
    ].join('\n');
  }
  return [
    '请按 ew-knowledge 技能复核当前工作区的待应用 Wiki 变更提案。',
    '',
    '约束：',
    '- 请先基于最新实时状态核对提案 Diff 与代码库现状并给出结论，等我确认后再执行应用或修订。',
  ].join('\n');
}

function buildRemindersPrompt(reminders, mode) {
  if (mode === 'evolve_signals') {
    if (state.lang === 'en') {
      return [
        'Run /workflow-evolve to investigate open self-evolution signal reminders (evolve_signal) in this workspace.',
        '',
        'Guardrails:',
        '- Inspect live reminders and supporting evidence first, and wait for my explicit approval before modifying any Skill files or acknowledging reminders.',
      ].join('\n');
    }
    return [
      '请按 /workflow-evolve 排查当前工作区的自演进信号（evolve_signal）提醒。',
      '',
      '约束：',
      '- 请先基于最新实时状态核查对应会话与证据并给出诊断方案，等我明确批准后再修改 Skill 文件或确认提醒。',
    ].join('\n');
  }

  if (mode === 'closeout_candidates') {
    if (state.lang === 'en') {
      return [
        'Use the ew-knowledge skill to triage open closeout candidate reminders (closeout_candidate) in this workspace.',
        '',
        'Guardrails:',
        `- ${workspaceScratchGuardrail()}`,
        '- Inspect live reminders and existing KB coverage first, and wait for my confirmation before harvesting, recording, or acknowledging reminders.',
      ].join('\n');
    }
    return [
      '请按 ew-knowledge 技能分诊处理当前工作区的收尾候选提醒（closeout_candidate）。',
      '',
      '约束：',
      `- ${workspaceScratchGuardrail()}`,
      '- 请先基于最新实时状态核对提醒与已有知识库并给出分诊方案，等我确认后再执行提炼、补录或确认消除。',
    ].join('\n');
  }

  if (state.lang === 'en') {
    return [
      'Use ew-knowledge and /workflow-evolve to triage all open reminders (closeout_candidate and evolve_signal) in this workspace.',
      '',
      'Guardrails:',
      `- ${workspaceScratchGuardrail()}`,
      '- Inspect live reminders first and wait for my confirmation before running mutations, editing Skill files, or acknowledging reminders.',
    ].join('\n');
  }
  return [
    '请结合 ew-knowledge 与 /workflow-evolve 分诊处理当前工作区的全部待处理提醒（收尾候选与演进信号）。',
    '',
    '约束：',
    `- ${workspaceScratchGuardrail()}`,
    '- 请先基于最新实时状态完成排查并给出分诊方案，等我确认后再执行写入、修改 Skill 或确认提醒。',
  ].join('\n');
}

function extractTriageActionBuckets(triageData) {
  const d = triageData && typeof triageData === 'object' ? triageData : {};
  const changes = Array.isArray(d.pendingChanges) ? d.pendingChanges : [];
  const conflicts = Array.isArray(d.conflicts) ? d.conflicts : (Array.isArray(d.openConflicts) ? d.openConflicts : []);
  const reminders = Array.isArray(d.reminders) ? d.reminders : [];
  const allHarvestCandidates = (Array.isArray(d.harvests) ? d.harvests : []).flatMap((h) =>
    (h.candidates || []).map((c) => ({ closeoutId: h.closeoutId, sessionId: h.sessionId, ...c })),
  );
  const harvestCandidates = allHarvestCandidates.filter(isHarvestCandidatePending);
  const evolveReminders = reminders.filter((r) => String(r.kind || '').toLowerCase() === 'evolve_signal');
  const closeoutReminders = reminders.filter((r) => String(r.kind || '').toLowerCase() !== 'evolve_signal');
  return {
    changes,
    conflicts,
    reminders,
    harvestCandidates,
    allHarvestCandidates,
    evolveReminders,
    closeoutReminders,
    candidateLookup: buildConflictCandidateLookup(allHarvestCandidates),
  };
}

function buildTriageCompositePrompt(selectedIds, buckets) {
  const ids = Array.isArray(selectedIds) ? selectedIds : [];
  if (!ids.length) {
    return { prompt: '', scopeLabel: '' };
  }
  const b = buckets || extractTriageActionBuckets(state.data && state.data.triage);
  const has = (id) => ids.includes(id);

  // Single-domain selections reuse dedicated fine-grained prompts verbatim.
  if (ids.length === 1) {
    const only = ids[0];
    if (only === 'candidates') {
      return {
        prompt: buildHarvestCandidatesPrompt(b.harvestCandidates),
        scopeLabel: tr(`全部 ${b.harvestCandidates.length} 条提炼候选（ew-knowledge）`, `All ${b.harvestCandidates.length} harvest candidate(s) (ew-knowledge)`),
      };
    }
    if (only === 'changes') {
      return {
        prompt: buildPendingChangesPrompt(b.changes),
        scopeLabel: tr(`${b.changes.length} 条待应用 Wiki 提案（ew-knowledge）`, `${b.changes.length} pending Wiki proposal(s) (ew-knowledge)`),
      };
    }
    if (only === 'conflicts') {
      const realN = b.conflicts.filter((c) => c.relation === 'conflict').length;
      const ovN = b.conflicts.filter((c) => c.relation === 'overlap').length;
      const scopeLabel = tr(`全部 ${b.conflicts.length} 条未决冲突（${realN} 冲突 · ${ovN} 重叠）`, `All ${b.conflicts.length} unresolved (${realN} conflict, ${ovN} overlap)`);
      return {
        prompt: buildConflictCuratePrompt(b.conflicts, scopeLabel, b.candidateLookup),
        scopeLabel,
      };
    }
    if (only === 'reminders_closeout') {
      return {
        prompt: buildRemindersPrompt(b.closeoutReminders, 'closeout_candidates'),
        scopeLabel: tr(`${b.closeoutReminders.length} 条收尾提醒（ew-knowledge）`, `${b.closeoutReminders.length} closeout reminder(s) (ew-knowledge)`),
      };
    }
    if (only === 'reminders_evolve') {
      return {
        prompt: buildRemindersPrompt(b.evolveReminders, 'evolve_signals'),
        scopeLabel: tr(`${b.evolveReminders.length} 条自演进信号（/workflow-evolve）`, `${b.evolveReminders.length} self-evolution signal(s) (/workflow-evolve)`),
      };
    }
  }

  // Selecting both reminder buckets together uses the dedicated combined reminder triage prompt.
  if (ids.length === 2 && has('reminders_closeout') && has('reminders_evolve')) {
    return {
      prompt: buildRemindersPrompt(b.reminders, 'all'),
      scopeLabel: tr(
        `全部 ${b.reminders.length} 条提醒（${b.evolveReminders.length} 演进信号 · ${b.closeoutReminders.length} 收尾候选）`,
        `All ${b.reminders.length} reminders (${b.evolveReminders.length} signal, ${b.closeoutReminders.length} closeout)`,
      ),
    };
  }

  // Multi-domain composite governance prompt ordered along the natural pipeline.
  const skills = [];
  if (has('reminders_closeout') || has('candidates') || has('changes')) skills.push('ew-knowledge');
  if (has('conflicts')) skills.push('ew-knowledge-curate');
  if (has('reminders_evolve')) skills.push('/workflow-evolve');

  const scopeParts = [];
  const stageNames = [];
  if (has('reminders_closeout') && b.closeoutReminders.length) {
    scopeParts.push(tr(`${b.closeoutReminders.length} 条收尾提醒`, `${b.closeoutReminders.length} closeout reminder(s)`));
    stageNames.push(tr('收尾候选提醒（ew-knowledge）', 'Closeout reminders (ew-knowledge)'));
  }
  if (has('candidates') && b.harvestCandidates.length) {
    scopeParts.push(tr(`${b.harvestCandidates.length} 条提炼候选`, `${b.harvestCandidates.length} harvest candidate(s)`));
    stageNames.push(tr('提炼候选分流（ew-knowledge）', 'Harvest candidates (ew-knowledge)'));
  }

  if (has('conflicts') && b.conflicts.length) {
    scopeParts.push(tr(`${b.conflicts.length} 条冲突`, `${b.conflicts.length} conflict(s)`));
    stageNames.push(tr('知识冲突裁决（ew-knowledge-curate）', 'Knowledge conflicts (ew-knowledge-curate)'));
  }
  if (has('changes') && b.changes.length) {
    scopeParts.push(tr(`${b.changes.length} 条 Wiki 变更`, `${b.changes.length} Wiki proposal(s)`));
    stageNames.push(tr('待应用 Wiki 变更复核（ew-knowledge）', 'Pending Wiki proposals (ew-knowledge)'));
  }
  if (has('reminders_evolve') && b.evolveReminders.length) {
    scopeParts.push(tr(`${b.evolveReminders.length} 条演进信号`, `${b.evolveReminders.length} evolve signal(s)`));
    stageNames.push(tr('自演进信号排查（/workflow-evolve）', 'Self-evolution signals (/workflow-evolve)'));
  }

  const scopeLabel = scopeParts.join(' · ');
  const prompt = state.lang === 'en'
    ? [
        `Run a unified governance pass using ${skills.join(' + ')} for the selected backlog in this workspace.`,
        `Selected scope: ${stageNames.join('; ')}.`,
        '',
        'Guardrails:',
        `- ${workspaceScratchGuardrail()}`,
        '- Inspect live state across the selected areas first, coordinate overlapping items cleanly, and wait for my confirmation before applying any KB, Wiki, or Skill changes.',
      ].join('\n')
    : [
        `请协同使用 ${skills.join(' + ')} 对当前工作区已勾选的待处理积压执行一次统一治理。`,
        `本次处理范围：${stageNames.join('；')}。`,
        '',
        '约束：',
        `- ${workspaceScratchGuardrail()}`,
        '- 请先基于最新实时状态统筹排查、去重归并并输出治理方案，等我确认后再执行写入、应用、裁决或 Skill 修改。',
      ].join('\n');

  return { prompt, scopeLabel };
}

function openTriageCompositeLaunchModal(triageData, preset) {
  const b = extractTriageActionBuckets(triageData || (state.data && state.data.triage));
  const options = [];
  if (b.harvestCandidates.length) {
    options.push({
      id: 'candidates',
      label: tr('提炼候选', 'Candidates'),
      count: b.harvestCandidates.length,
      skill: 'ew-knowledge',
      desc: tr('去重归类，决定发布到 Wiki、路由 Skill 或跳过', 'Deduplicate and route candidates to Wiki or Skills'),
    });
  }
  if (b.conflicts.length) {
    const realN = b.conflicts.filter((c) => c.relation === 'conflict').length;
    options.push({
      id: 'conflicts',
      label: tr('知识冲突', 'Conflicts'),
      count: b.conflicts.length,
      badgeTone: realN > 0 ? 'err' : 'warn',
      skill: 'ew-knowledge-curate',
      desc: tr('对比正文裁决冲突，合并要点或批量忽略纯重叠', 'Compare entries, fold incremental points, dismiss overlaps'),
    });
  }
  if (b.changes.length) {
    options.push({
      id: 'changes',
      label: tr('Wiki 变更', 'Wiki Proposals'),
      count: b.changes.length,
      badgeTone: 'warn',
      skill: 'ew-knowledge',
      desc: tr('对照代码库核验待应用 Diff 准确性', 'Verify pending Wiki proposal diffs against repo'),
    });
  }
  if (b.closeoutReminders.length) {
    options.push({
      id: 'reminders_closeout',
      label: tr('收尾提醒', 'Closeout Reminders'),
      count: b.closeoutReminders.length,
      badgeTone: 'warn',
      skill: 'ew-knowledge',
      desc: tr('按会话分诊收尾提醒，避免重复全量提炼', 'Triage closeout reminders without redundant full harvests'),
    });
  }
  if (b.evolveReminders.length) {
    options.push({
      id: 'reminders_evolve',
      label: tr('演进信号', 'Evolve Signals'),
      count: b.evolveReminders.length,
      badgeTone: 'warn',
      skill: '/workflow-evolve',
      desc: tr('回溯证据排查真实 Skill/流程缺陷并评估改进', 'Investigate confirmed Skill/workflow defects via /workflow-evolve'),
    });
  }

  if (!options.length) {
    openLaunchAgentModal({
      title: tr('Agent 知识库巡检', 'Agent Knowledge Review'),
      scopeLabel: tr('当前待处理队列为空（ew-knowledge）', 'Inbox is currently clear (ew-knowledge)'),
      prompt: state.lang === 'en'
        ? 'Use ew-knowledge to review current workspace Wiki and episodic memory health, check if any recent sessions need closeout or cleanup, and present recommendations before making changes.'
        : '当前待处理队列为空，请按 ew-knowledge 技能快速检查工作区 Wiki 与工作记忆是否存在遗漏收尾、过期条目或待整理事项，先给出建议等我确认后再操作。',
    });
    return;
  }

  const hasNonEvolve = options.some((o) => o.id !== 'reminders_evolve');
  const defaultSelected = new Set();
  if (preset === 'candidates') defaultSelected.add('candidates');
  else if (preset === 'conflicts') defaultSelected.add('conflicts');
  else if (preset === 'changes') defaultSelected.add('changes');
  else if (preset === 'reminders') {
    if (b.closeoutReminders.length) defaultSelected.add('reminders_closeout');
    if (b.evolveReminders.length) defaultSelected.add('reminders_evolve');
  } else if (preset === 'evolve_signals') {
    defaultSelected.add('reminders_evolve');
  } else {
    for (const o of options) {
      if (o.id !== 'reminders_evolve' || !hasNonEvolve) {
        defaultSelected.add(o.id);
      }
    }
  }

  const scopeOptions = options.map((o) => ({ ...o, selected: defaultSelected.has(o.id) }));
  const titleByPreset = {
    candidates: tr('Agent 审阅提炼候选', 'Review Harvest Candidates w/ Agent'),
    conflicts: tr('Agent 解决知识冲突', 'Resolve Conflicts w/ Agent'),
    changes: tr('Agent 复核 Wiki 变更', 'Review Wiki Proposals w/ Agent'),
    reminders: tr('Agent 分诊待处理提醒', 'Triage Reminders w/ Agent'),
    evolve_signals: tr('Agent 排查自演进信号', 'Run /workflow-evolve on Signals'),
  };

  openLaunchAgentModal({
    title: titleByPreset[preset] || tr('Agent 综合处理待办', 'Unified Agent Triage'),
    scopeOptions,
    promptBuilder: (selectedIds) => buildTriageCompositePrompt(selectedIds, b),
  });
}

function renderTriageWikiChangeRow(ch) {
  const showDiff = state.triageOpen.diffId === ch.id;
  const busyCh = state.runningKey === `apply:${ch.id}`;
  const isApplied = ch.state === 'applied';
  return `<div class="row-item">
    <div class="row-main">
      <div class="row-body">
        <span class="row-title mono" style="overflow:hidden;text-overflow:ellipsis;">${escapeHtml(ch.entry)}</span>
        <div class="muted mono">${tr('变更', 'change')}:${escapeHtml((ch.id || '').slice(0, 12))} · ${shortHash(ch.beforeSha256)} → ${shortHash(ch.afterSha256)} · ${tr('来源', 'sources')}:${(ch.sources || []).length}${ch.review && ch.review.relationship ? ` · ${escapeHtml(tRel(ch.review.relationship))}` : ''}</div>
        ${ch.review && ch.review.rationale ? `<div class="muted">${escapeHtml(ch.review.rationale)}</div>` : ''}
      </div>
      <div class="row-aside">
        <span class="pill ${isApplied ? 'ok' : 'warn'}">${escapeHtml(isApplied ? tOp('applied') : tOp(ch.operation))}</span>
        <button class="btn sm ghost" type="button" data-toggle-diff="${escapeHtml(ch.id)}">${showDiff ? tr('收起 Diff', 'Hide Diff') : tr('查看 Diff', 'View Diff')}</button>
        ${isApplied
          ? `<button class="btn sm ghost" type="button" data-open-kb="${escapeHtml(ch.entry)}">${tr('查看条目', 'Open Entry')}</button>`
          : `<button class="btn sm ok" type="button" data-apply-change="${escapeHtml(ch.id)}" ${busyCh ? 'disabled' : ''} data-tip="${tr('将此受治理 Wiki 草案正式写入项目 wiki/ 并刷新索引', 'Apply this governed Wiki proposal to wiki/ and update the index')}">${busyCh ? tr('应用中…', 'Applying…') : tr('应用变更', 'Apply')}</button>`}
      </div>
    </div>
    ${Array.isArray(ch.warnings) && ch.warnings.length ? `<div class="notice warn" style="margin-top:6px;">
      <div style="font-weight:600;">${tr('提案校验告警', 'Proposal Warnings')}</div>
      ${ch.warnings.map((w) => `<div style="font-size:11px;">• ${escapeHtml(String(w))}</div>`).join('')}
    </div>` : ''}
    ${showDiff ? renderInlineDiff(ch.before, ch.after) : ''}
  </div>`;
}

function resolveTriageCandidateJump(sessionId, workflowCloseoutSessionIds, tipJumpWorkflow, tipJumpHost) {
  const tier = sessionId && workflowCloseoutSessionIds.has(sessionId) ? 'workflow' : 'host';
  return { tier, tip: tier === 'workflow' ? tipJumpWorkflow : tipJumpHost };
}

function buildTriageCloseoutSections(addTriageSection, ctx) {
  const {
    showOps,
    showCloseoutsSection,
    unharvested,
    closeoutJobs,
    pendingCloseoutJobs,
    doneCloseoutJobs,
    queuedSessionIds,
    tipJumpWorkflow,
  } = ctx;
  const activeTasks = (state.activity && Array.isArray(state.activity.tasks)) ? state.activity.tasks : [];
  const bgHarvestPendingRunning = activeTasks.some((t) => t.status === 'running' && t.action === 'harvest-pending');
  const isBgSessionHarvestRunning = (sid) =>
    bgHarvestPendingRunning || activeTasks.some((t) => t.status === 'running' && t.action === 'harvest-session' && t.context === `session=${sid}`);

  if (showOps && unharvested.length) {
    addTriageSection(
      'unharvested',
      `${tr('未提炼会话', 'Unharvested Sessions')} ${helpIcon(tr('已完结但尚未提炼经验教训的工作流会话。点击「提炼」会在后台运行 evolve kb harvest session 生成待审知识候选，不会直接改代码或 Wiki。', 'Completed workflow sessions not yet harvested. Click Harvest to extract knowledge candidates in background.'))}`,
      '',
      unharvested.map((u) => {
        const queued = queuedSessionIds.has(u.id);
        const busyOne = state.runningKey === `session:${u.id}` || state.runningKey === 'pending' || isBgSessionHarvestRunning(u.id);
        return `<div class="row-item">
          <div class="row-main">
            <div class="row-body">
              <span class="row-title mono" style="overflow:hidden;text-overflow:ellipsis;">${escapeHtml(u.id)}</span>
              <div class="muted">${tr('信号', 'Signals')} ${(u.evolve_signals || []).length}${u.completed_at ? ` · ${escapeHtml(formatDisplayTime(u.completed_at))}` : ''}</div>
              ${Array.isArray(u.evolve_signals) && u.evolve_signals.length ? `<div class="muted mono">${escapeHtml(u.evolve_signals.slice(0, 3).join(', '))}</div>` : ''}
            </div>
            <div class="row-aside">
              ${queued ? `<span class="pill">${tr('已入队', 'Queued')}</span>` : ''}
              <button class="btn sm ghost" type="button" data-jump-session="${escapeHtml(u.id)}" data-jump-tier="workflow" data-tip="${escapeHtml(tipJumpWorkflow)}">${tr('会话', 'Session')}</button>
              <button class="btn sm" type="button" data-harvest-session="${escapeHtml(u.id)}" ${busyOne ? 'disabled' : ''} data-tip="${escapeHtml(tr(`在后台执行 evolve kb harvest session ${u.id}（单步空闲超时默认 5 分钟，随模型 timeoutMs 自动放宽并在串行推进时重置；点击顶栏「任务」查看实时日志）。`, `Run evolve kb harvest session ${u.id} in background (5m default idle timeout per step, scales with model timeoutMs & resets on progress; see Tasks drawer for live logs).`))}">${busyOne ? tr('后台提炼中…', 'Harvesting…') : tr('提炼', 'Harvest')}</button>
            </div>
          </div>
        </div>`;
      }).join(''),
      `<span class="pill warn">${unharvested.length}</span>`,
    );
  }
  if (showCloseoutsSection) {
    const closeoutFilter = state.closeoutFilter === 'done' || state.closeoutFilter === 'all' ? state.closeoutFilter : 'pending';
    const filteredCloseouts = closeoutFilter === 'done'
      ? doneCloseoutJobs
      : closeoutFilter === 'all'
        ? [...pendingCloseoutJobs, ...doneCloseoutJobs]
        : pendingCloseoutJobs;
    const harvestAllDisabled = pendingCloseoutJobs.length === 0 || Boolean(state.runningKey) || bgHarvestPendingRunning;
    const harvestAllTip = pendingCloseoutJobs.length === 0
      ? tr('当前没有未完成的收尾任务需要提炼', 'No pending closeout jobs to harvest')
      : tr('在后台按会话串行提炼待收尾任务（单步空闲超时默认 5 分钟，随模型 timeoutMs 自动放宽并重置），点击顶栏「运行中」可查看实时日志与中止。', 'Harvest pending sessions serially in background (5m default idle timeout per step, scales with model timeoutMs & auto-resets); open Tasks drawer for live logs or cancel.');
    const closeoutFilterBarHtml = `<div class="conflict-filter-bar">
      <div class="chip-bar" style="gap:5px;" role="group" aria-label="${tr('收尾任务状态过滤', 'Closeout job status filter')}">
        ${[
          { id: 'pending', label: `${tr('未完成', 'Pending')} (${pendingCloseoutJobs.length})` },
          { id: 'done', label: `${tr('已完成', 'Completed')} (${doneCloseoutJobs.length})` },
          { id: 'all', label: `${tr('全部', 'All')} (${closeoutJobs.length})` },
        ].map((f) => `<button type="button" class="chip ${closeoutFilter === f.id ? 'active' : ''}" data-closeout-filter="${f.id}">${escapeHtml(f.label)}</button>`).join('')}
      </div>
    </div>`;
    const closeoutRowsHtml = filteredCloseouts.length
      ? filteredCloseouts.map((cl) => `<div class="row-item">
        <div class="row-main">
          <div class="row-body">
            <span class="row-title mono">${escapeHtml(cl.session_id || cl.receipt_id)}</span>
            <div class="muted mono">${tr('回执', 'receipt')}:${escapeHtml((cl.receipt_id || '').slice(0, 12))} · ${tr('尝试', 'attempts')}:${cl.attempts ?? 0}</div>
          </div>
          <div class="row-aside">
            ${cl.session_id ? `<button class="btn sm ghost" type="button" data-jump-session="${escapeHtml(cl.session_id)}" data-jump-tier="workflow" data-tip="${escapeHtml(tipJumpWorkflow)}">${tr('会话', 'Session')}</button>` : ''}
            <span class="pill ${cl.state === 'failed' ? 'err' : isJobDone(cl) ? 'ok' : 'warn'}">${escapeHtml(tStatus(cl.state))}</span>
          </div>
        </div>
        ${cl.last_error ? `<div class="err-box">${escapeHtml(cl.last_error)}</div>` : ''}
      </div>`).join('')
      : `<div class="empty">${closeoutFilter === 'pending'
        ? (doneCloseoutJobs.length
          ? tr(`当前暂无未完成的收尾任务，可切换到「已完成」查看 ${doneCloseoutJobs.length} 条历史记录`, `No pending closeout jobs — switch to Completed to view ${doneCloseoutJobs.length} finished item(s)`)
          : tr('当前暂无未完成的收尾任务', 'No pending closeout jobs'))
        : closeoutFilter === 'done'
          ? tr('当前暂无已完成的收尾任务', 'No completed closeout jobs')
          : tr('当前暂无收尾任务', 'No closeout jobs')}</div>`;
    const closeoutBadgeHtml = pendingCloseoutJobs.length > 0
      ? `<span class="pill warn">${pendingCloseoutJobs.length}</span>${doneCloseoutJobs.length ? `<span class="pill ok">${doneCloseoutJobs.length} ${tr('已完成', 'done')}</span>` : ''}`
      : `<span class="pill ok">${doneCloseoutJobs.length} ${tr('已完成', 'done')}</span>`;
    addTriageSection(
      'closeouts',
      `${tr('收尾任务队列', 'Closeout Queue')} ${helpIcon(tr('执行 session complete 后自动生成的后台知识收尾任务队列。默认仅统计和展示未完成任务，可切换查看已完成历史；点击「全部提炼」会在后台运行 evolve kb harvest pending（不受 2 分钟 RPC 超时限制）。', 'Background closeout queue created by session complete. Defaults to pending jobs with a toggle for completed history. Click Harvest All to run evolve kb harvest pending in background.'))}`,
      `<button class="btn sm" type="button" id="btn-harvest-pending" ${harvestAllDisabled ? 'disabled' : ''} data-tip="${escapeHtml(harvestAllTip)}">${state.runningKey === 'pending' || bgHarvestPendingRunning ? tr('后台执行中…', 'Running…') : tr('全部提炼', 'Harvest All')}</button>`,
      `${closeoutFilterBarHtml}${closeoutRowsHtml}`,
      closeoutBadgeHtml,
    );
  }
}

function buildTriageCandidatesSection(addTriageSection, ctx) {
  const {
    showCandidatesSection,
    harvestCandidates,
    handledHarvestCandidates,
    dismissedHarvestCandidates = [],
    allHarvestCandidates,
    workflowCloseoutSessionIds,
    tipJumpWorkflow,
    tipJumpHost,
  } = ctx;
  if (!showCandidatesSection) return;
  const canDismissCandidates = typeof isFeatureSupported === 'function' && isFeatureSupported('candidatesDismiss');
  const showDismissedFilter = canDismissCandidates || dismissedHarvestCandidates.length > 0;
  const resolvedCount = handledHarvestCandidates.length + dismissedHarvestCandidates.length;
  const candidateFilter = (state.candidateFilter === 'done' && (handledHarvestCandidates.length > 0 || showDismissedFilter))
    || (state.candidateFilter === 'dismissed' && showDismissedFilter)
    || (state.candidateFilter === 'all' && (resolvedCount > 0 || showDismissedFilter))
    ? state.candidateFilter
    : 'pending';
    const filteredCandidates = candidateFilter === 'done'
      ? handledHarvestCandidates
      : candidateFilter === 'dismissed'
        ? dismissedHarvestCandidates
        : candidateFilter === 'all'
          ? [...harvestCandidates, ...handledHarvestCandidates, ...dismissedHarvestCandidates]
          : harvestCandidates;
    const candidatesBtnHtml = harvestCandidates.length ? renderSkillActionButton({
      id: 'triage-candidates',
      label: tr('整理候选', 'Review'),
      tip: tr('拉起 Agent 按 ew-knowledge 分流待处理候选，也可在弹框内顺手勾选冲突、变更或提醒一次处理', 'Launch Agent to triage pending candidates via ew-knowledge (can combine other inbox scopes in modal)'),
    }) : '';
    const candidateFilterBarHtml = (resolvedCount > 0 || showDismissedFilter) ? `<div class="conflict-filter-bar">
      <div class="chip-bar" style="gap:5px;" role="group" aria-label="${tr('提炼候选状态过滤', 'Harvest candidate status filter')}">
        ${[
          { id: 'pending', label: `${tr('未处理', 'Pending')} (${harvestCandidates.length})` },
          { id: 'done', label: `${tr('已路由', 'Handled')} (${handledHarvestCandidates.length})` },
          ...(showDismissedFilter ? [{ id: 'dismissed', label: `${tr('已忽略', 'Dismissed')} (${dismissedHarvestCandidates.length})` }] : []),
          { id: 'all', label: `${tr('全部', 'All')} (${allHarvestCandidates.length})` },
        ].map((f) => `<button type="button" class="chip ${candidateFilter === f.id ? 'active' : ''}" data-candidate-filter="${f.id}">${escapeHtml(f.label)}</button>`).join('')}
      </div>
    </div>` : '';
    const candidateRowsHtml = filteredCandidates.length
      ? filteredCandidates.map((cand, idx) => {
        const cid = String(cand.id || cand.candidate_id || idx);
        const cKey = `${cand.closeoutId}:${cid}`;
        const defaultTitle = String(cand.title || cand.content || cid).slice(0, 80);
        const openPub = state.triageOpen.publishKey === cKey;
        const openRoute = state.triageOpen.routeKey === cKey;
        const busyCand = state.runningKey === `cand:${cKey}`;
        const rs = cand.route_state;
        const dismissed = isHarvestCandidateDismissed(cand);
        const dismissible = isHarvestCandidatePending(cand);
        const routeBadge = dismissed
          ? tStatus('dismissed')
          : rs && rs.route
            ? `${tRoute(rs.route)} · ${tStatus(rs.status || 'routed')}`
            : tKind(String(cand.candidate_kind || 'candidate'));
        const { tier: candJumpTier, tip: candJumpTip } = resolveTriageCandidateJump(cand.sessionId, workflowCloseoutSessionIds, tipJumpWorkflow, tipJumpHost);
        return `<div class="row-item">
          <div class="row-main">
            <div class="row-body">
              <span class="row-title clamp-2">${escapeHtml(defaultTitle)}</span>
              <div class="muted mono">${tr('收尾', 'closeout')}:${escapeHtml(String(cand.closeoutId || '').slice(0, 10))} · id:${escapeHtml(cid.slice(0, 14))}</div>
              ${cand.content && cand.title ? `<div class="muted">${escapeHtml(String(cand.content).slice(0, 180))}</div>` : ''}
              ${dismissed && rs && rs.reason ? `<div class="muted">${tr('忽略原因', 'Reason')}: ${escapeHtml(String(rs.reason))}</div>` : ''}
            </div>
            <div class="row-aside">
              <span class="pill ${!dismissed && rs && (rs.status === 'applied' || rs.status === 'routed') ? 'ok' : ''}">${escapeHtml(routeBadge)}</span>
              ${cand.sessionId ? `<button class="btn sm ghost" type="button" data-jump-session="${escapeHtml(cand.sessionId)}" data-jump-tier="${candJumpTier}" data-tip="${escapeHtml(candJumpTip)}">${tr('会话', 'Session')}</button>` : ''}
              ${dismissed
                ? (canDismissCandidates ? `<button class="btn sm" type="button" data-restore-candidate-id="${escapeHtml(cid)}" data-restore-candidate-closeout="${escapeHtml(cand.closeoutId || '')}" ${busyCand ? 'disabled' : ''} data-tip="${tr('将这条已忽略候选恢复回待处理队列', 'Restore this dismissed candidate back to pending')}">${tr('找回', 'Restore')}</button>` : '')
                : `<button class="btn sm ok" type="button" data-toggle-publish="${escapeHtml(cKey)}" ${busyCand ? 'disabled' : ''} data-tip="${tr('展开表单将该候选发布为正式 Wiki 条目', 'Open form to publish this candidate to Wiki')}">${openPub ? tr('收起', 'Close') : tr('发布', 'Publish')}</button>
              <button class="btn sm" type="button" data-toggle-route="${escapeHtml(cKey)}" ${busyCand ? 'disabled' : ''} data-tip="${tr('将该候选分流至 Wiki、Skill 设计或确定性检查并记录状态', 'Route this candidate to Wiki, Skill design, or deterministic check')}">${openRoute ? tr('收起', 'Close') : tr('路由', 'Route')}</button>
              ${canDismissCandidates && dismissible ? `<button class="btn sm ghost" type="button" data-dismiss-candidate-id="${escapeHtml(cid)}" data-dismiss-candidate-closeout="${escapeHtml(cand.closeoutId || '')}" ${busyCand ? 'disabled' : ''} data-tip="${tr('忽略这条提炼候选并移出待处理，后续可在「已忽略」分组中找回', 'Dismiss this harvest candidate; restore it later from the Dismissed tab')}">${tr('忽略', 'Dismiss')}</button>` : ''}`}
            </div>
          </div>
          ${!dismissed && openPub ? `<form class="inline-form" data-publish-form="${escapeHtml(cKey)}" data-closeout-id="${escapeHtml(cand.closeoutId || '')}" data-candidate-id="${escapeHtml(cid)}">
            <div><label class="field-label">${tr('Wiki 标题', 'Wiki Title')}</label><input class="input" name="title" value="${escapeHtml(defaultTitle)}" required /></div>
            <div class="field-row">
              <input class="input" name="entry" placeholder="${tr('可选条目路径（如 entries/my-guide）', 'Optional entry path (e.g. entries/my-guide)')}" value="${escapeHtml(cand.entry || '')}" />
              <select class="select" name="scope" style="width:104px;">
                <option value="project">${tScope('project')}</option>
                <option value="global">${tScope('global')}</option>
              </select>
            </div>
            <div class="field-row" style="justify-content:flex-end;">
              <button class="btn sm ghost" type="button" data-cancel-triage-form>${tr('取消', 'Cancel')}</button>
              <button class="btn sm primary" type="submit" ${busyCand ? 'disabled' : ''}>${tr('确认发布', 'Publish')}</button>
            </div>
          </form>` : ''}
          ${!dismissed && openRoute ? `<form class="inline-form" data-route-form="${escapeHtml(cKey)}" data-closeout-id="${escapeHtml(cand.closeoutId || '')}" data-candidate-id="${escapeHtml(cid)}">
            <div class="field-row">
              <select class="select" name="route" style="flex:1;">
                <option value="wiki" ${rs && rs.route === 'wiki' ? 'selected' : ''}>${tRoute('wiki')}</option>
                <option value="skill-design" ${rs && rs.route === 'skill-design' ? 'selected' : ''}>${tRoute('skill-design')}</option>
                <option value="skill-addition" ${rs && rs.route === 'skill-addition' ? 'selected' : ''}>${tRoute('skill-addition')}</option>
                <option value="deterministic-check" ${rs && rs.route === 'deterministic-check' ? 'selected' : ''}>${tRoute('deterministic-check')}</option>
                ${canDismissCandidates && dismissible ? `<option value="dismissed" ${rs && rs.route === 'dismissed' ? 'selected' : ''}>${tRoute('dismissed')}</option>` : ''}
              </select>
              <select class="select" name="status" style="flex:1;">
                <option value="routed" ${!rs || rs.status === 'routed' ? 'selected' : ''}>${tStatus('routed')}</option>
                <option value="applied" ${rs && rs.status === 'applied' ? 'selected' : ''}>${tStatus('applied')}</option>
                <option value="rolled_back" ${rs && rs.status === 'rolled_back' ? 'selected' : ''}>${tStatus('rolled_back')}</option>
                ${canDismissCandidates && dismissible ? `<option value="dismissed" ${rs && rs.status === 'dismissed' ? 'selected' : ''}>${tStatus('dismissed')}</option>` : ''}
              </select>
              <select class="select" name="scope" style="width:96px;">
                <option value="project">${tScope('project')}</option>
                <option value="global">${tScope('global')}</option>
              </select>
            </div>
            <div class="field-row">
              <input class="input" name="skillId" placeholder="${tr('可选目标 Skill ID（如 ew-orchestrate）', 'Optional target Skill ID (e.g. ew-orchestrate)')}" value="${escapeHtml((rs && rs.skill_id) || '')}" />
            </div>
            ${canDismissCandidates ? `<div class="field-row">
              <input class="input" name="reason" placeholder="${tr('可选原因（如：重复 / 已被现有条目覆盖）', 'Optional reason (e.g. duplicate / covered by existing entry)')}" value="${escapeHtml((rs && rs.reason) || '')}" />
            </div>` : ''}
            <div class="field-row" style="justify-content:flex-end;">
              <button class="btn sm ghost" type="button" data-cancel-triage-form>${tr('取消', 'Cancel')}</button>
              <button class="btn sm primary" type="submit" ${busyCand ? 'disabled' : ''}>${tr('确认路由', 'Save Route')}</button>
            </div>
          </form>` : ''}
        </div>`;
      }).join('')
      : `<div class="empty">${candidateFilter === 'pending'
        ? (handledHarvestCandidates.length && dismissedHarvestCandidates.length
          ? tr(`当前暂无未处理候选，可切换到「已路由」查看 ${handledHarvestCandidates.length} 条记录，或切换到「已忽略」找回 ${dismissedHarvestCandidates.length} 条记录`, `No pending candidates — switch to Handled (${handledHarvestCandidates.length}) or Dismissed (${dismissedHarvestCandidates.length})`)
          : handledHarvestCandidates.length
            ? tr(`当前暂无未处理候选，可切换到「已路由」查看 ${handledHarvestCandidates.length} 条记录`, `No pending candidates — switch to Handled to view ${handledHarvestCandidates.length} routed item(s)`)
            : dismissedHarvestCandidates.length
              ? tr(`当前暂无未处理候选，可切换到「已忽略」查看或找回 ${dismissedHarvestCandidates.length} 条记录`, `No pending candidates — switch to Dismissed to inspect or restore ${dismissedHarvestCandidates.length} item(s)`)
              : tr('当前暂无提炼候选', 'No harvest candidates'))
        : candidateFilter === 'dismissed'
          ? tr('当前暂无已忽略候选', 'No dismissed candidates')
          : tr('当前筛选下暂无候选记录', 'No candidates in this filter')}</div>`;
    const candBadgeParts = [];
    if (harvestCandidates.length > 0) candBadgeParts.push(`<span class="pill">${harvestCandidates.length}</span>`);
    if (handledHarvestCandidates.length > 0) candBadgeParts.push(`<span class="pill ok">${handledHarvestCandidates.length} ${tr('已路由', 'handled')}</span>`);
    if (dismissedHarvestCandidates.length > 0) candBadgeParts.push(`<span class="pill">${dismissedHarvestCandidates.length} ${tr('已忽略', 'dismissed')}</span>`);
    const candBadgeHtml = candBadgeParts.length
      ? candBadgeParts.join('')
      : `<span class="pill ok">0 ${tr('已路由', 'handled')}</span>`;
    addTriageSection(
      'candidates',
      `${tr('提炼候选', 'Harvest Candidates')} ${helpIcon(canDismissCandidates
        ? tr('从已完成会话中提炼出的经验、规则或 Wiki 建议草案，经审核可发布到 Wiki、路由至 Skill 改进，或忽略移出待办并随时在「已忽略」中找回。', 'Candidates extracted from completed sessions ready to publish, route, or dismiss (restorable anytime from Dismissed).')
        : tr('从已完成会话中提炼出的经验、规则或 Wiki 建议草案，经审核决定发布到 Wiki 或路由至 Skill 改进。默认仅统计未处理候选，已路由项可切换查看。', 'Candidates extracted from completed sessions ready to publish or route. Pending count excludes already-routed/applied candidates.'))}`,
      candidatesBtnHtml,
      `${candidateFilterBarHtml}${candidateRowsHtml}`,
      candBadgeHtml,
    );
}

function buildTriageConflictsSection(addTriageSection, ctx) {
  const {
    showConflicts,
    conflicts,
    allWikiChanges,
    allCandidateLookup,
    workflowCloseoutSessionIds,
    tipJumpWorkflow,
    tipJumpHost,
  } = ctx;
  if (!showConflicts || !conflicts.length) return;
  const candidateLookup = allCandidateLookup;
    ensureConflictKbItemsLoaded(
      conflicts.flatMap((c) => [c.right_id, c.left_id]),
      false,
    );

    const cv = state.conflictView;
    const conflictTotal = conflicts.length;
    const realConflictCount = conflicts.filter((c) => c.relation === 'conflict').length;
    const overlapCount = conflicts.filter((c) => c.relation === 'overlap').length;

    const sortedConflicts = [...conflicts].sort((a, b) => {
      const aRank = a.relation === 'conflict' ? 0 : 1;
      const bRank = b.relation === 'conflict' ? 0 : 1;
      if (aRank !== bRank) return aRank - bRank;
      return String(b.updated_at || b.detected_at || '').localeCompare(String(a.updated_at || a.detected_at || ''));
    });

    const filteredConflicts = sortedConflicts.filter((c) => {
      if (cv.relationFilter === 'conflict') return c.relation === 'conflict';
      if (cv.relationFilter === 'overlap') return c.relation === 'overlap';
      return true;
    });

    const renderConflictSideCard = (rawId, roleLabel, isCandidateSide) => {
      const id = String(rawId || '').trim();
      if (!id) {
        return `<div class="conflict-side">
          <div class="conflict-side-head"><span class="pill">${escapeHtml(roleLabel)}</span></div>
          <div class="muted">${tr('证据反馈类冲突（无右侧目标条目）', 'Evidence feedback conflict (no right-side entry)')}</div>
        </div>`;
      }
      if (isCandidateSide || id.startsWith('candidate:')) {
        const cand = candidateLookup.get(id);
        const parsedRef = parseConflictCandidateRef(id);
        const candKind = (cand && cand.candidate_kind) || '';
        const candTitle = cand && cand.title ? String(cand.title).trim() : '';
        const candContent = cand && cand.content ? String(cand.content).trim() : '';
        const { tier: candJumpTier, tip: candJumpTip } = resolveTriageCandidateJump(cand && cand.sessionId, workflowCloseoutSessionIds, tipJumpWorkflow, tipJumpHost);
        return `<div class="conflict-side">
          <div class="conflict-side-head">
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
              <span class="pill warn">${escapeHtml(roleLabel)}</span>
              ${candKind ? `<span class="pill">${escapeHtml(tKind(candKind))}</span>` : ''}
            </div>
            ${cand && cand.sessionId ? `<button class="btn sm ghost" type="button" data-jump-session="${escapeHtml(cand.sessionId)}" data-jump-tier="${candJumpTier}" data-tip="${escapeHtml(candJumpTip)}">${tr('查看源会话', 'Source Session')}</button>` : ''}
          </div>
          ${candTitle ? `<div class="conflict-side-title">${escapeHtml(candTitle)}</div>` : ''}
          ${candContent
            ? `<div class="conflict-side-body">${escapeHtml(candContent)}</div>`
            : `<div class="muted" style="font-size:11.5px;">${tr('未在近期收尾缓存中找到该候选原文（可通过「Agent解决」或运行 evolve kb closeouts / evolve kb candidates show 读取）。', 'Candidate text not in recent closeout cache (use "Resolve w/ Agent" or run evolve kb closeouts / evolve kb candidates show).')}</div>`}
          <div class="muted mono" style="font-size:10.5px;">${parsedRef && parsedRef.closeoutId ? `closeout:${escapeHtml(parsedRef.closeoutId.slice(0, 10))} · id:${escapeHtml(parsedRef.candidateId.slice(0, 12))}` : escapeHtml(shortLabel(id, 38))}</div>
        </div>`;
      }
      const cached = state.conflictItemCache[id];
      const loadingSide = !cached || cached.status === 'loading';
      const errSide = cached && cached.status === 'err';
      const okSide = cached && cached.status === 'ok';
      return `<div class="conflict-side">
        <div class="conflict-side-head">
          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
            <span class="pill ok">${escapeHtml(roleLabel)}</span>
            ${okSide && cached.kind ? `<span class="pill">${escapeHtml(tKind(cached.kind))}</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:4px;">
            ${errSide ? `<button class="btn sm ghost" type="button" data-retry-conflict-item="${escapeHtml(id)}">${tr('重试', 'Retry')}</button>` : ''}
            <button class="btn sm ghost" type="button" data-open-kb="${escapeHtml(id)}">${tr('在知识库打开', 'Open in KB')}</button>
          </div>
        </div>
        <div class="conflict-side-title">${escapeHtml((okSide && cached.title) ? cached.title : id)}</div>
        ${loadingSide
          ? `<div class="muted" style="font-size:11.5px;">${tr('正在加载已有条目正文…', 'Loading entry content…')}</div>`
          : errSide
            ? `<div class="err-box">${escapeHtml(cached.error || tr('加载条目失败', 'Failed to load entry'))}</div>`
            : `<div class="conflict-side-body">${escapeHtml(cached.content || tr('（条目正文为空）', '(Empty entry body)'))}</div>`}
        <div class="muted mono" style="font-size:10.5px;">${escapeHtml(id)}</div>
      </div>`;
    };

    const renderConflictRow = (c, insideGroup) => {
      const conflictId = c.conflict_id || c.id || '';
      const openConf = Boolean(conflictId) && state.triageOpen.conflictId === conflictId;
      const busyConf = state.runningKey === `conflict:${conflictId}` || cv.batchBusy;
      const isRealConflict = c.relation === 'conflict';
      const cand = candidateLookup.get(c.left_id);
      const leftKb = !String(c.left_id || '').startsWith('candidate:') ? state.conflictItemCache[c.left_id] : null;
      const inferredKind = (cand && cand.candidate_kind) || extractConflictKindFromReason(c.reason) || c.left_kind || '';
      const summaryText = (cand && (cand.title || cand.content))
        ? String(cand.title || cand.content).trim()
        : (leftKb && leftKb.status === 'ok' && leftKb.title)
          ? leftKb.title
          : (c.reason || shortLabel(c.left_id, 48));
      const rightTitle = getConflictTargetTitle(c.right_id);
      const defaultStatus = isRealConflict ? 'resolved_superseded' : 'dismissed';
      const evidenceList = Array.isArray(c.evidence) ? c.evidence : (c.evidence ? [c.evidence] : []);

      return `<div class="row-item">
        <div class="row-main">
          <div class="row-body">
            <div class="chip-bar" style="gap:5px;margin-bottom:2px;">
              <span class="pill ${isRealConflict ? 'err' : 'warn'}">${escapeHtml(tRel(c.relation || 'conflict'))}</span>
              ${inferredKind ? `<span class="pill">${escapeHtml(tKind(inferredKind))}</span>` : ''}
              ${typeof c.score === 'number' ? `<span class="muted mono" style="font-size:10.5px;">${tr('分值', 'score')} ${c.score.toFixed(2)}</span>` : ''}
              ${c.detected_by ? `<span class="muted mono" style="font-size:10.5px;">· ${escapeHtml(c.detected_by)}</span>` : ''}
            </div>
            <div class="row-title clamp-2" style="font-weight:500;">${escapeHtml(shortLabel(summaryText, 160))}</div>
            ${!insideGroup && c.right_id
              ? `<div class="muted" style="font-size:11px;display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                  <span>${tr('对比目标', 'Target')}:</span>
                  <button type="button" class="link-chip" data-open-kb="${escapeHtml(c.right_id)}">${escapeHtml(shortLabel(rightTitle, 44))}</button>
                </div>`
              : ''}
          </div>
          <div class="row-aside">
            <button class="btn sm" type="button" data-toggle-conflict="${escapeHtml(conflictId)}" ${busyConf || !conflictId ? 'disabled' : ''}>${openConf ? tr('收起', 'Close') : tr('对比/裁决', 'Inspect')}</button>
          </div>
        </div>
        ${openConf ? `<div class="inline-form" style="gap:10px;">
          <div class="conflict-compare">
            ${renderConflictSideCard(
              c.left_id,
              String(c.left_id || '').startsWith('candidate:') ? tr('左侧 · 新提炼候选', 'Left · Harvest Candidate') : tr('左侧条目', 'Left Entry'),
              String(c.left_id || '').startsWith('candidate:'),
            )}
            ${renderConflictSideCard(
              c.right_id,
              tr('右侧 · 已有知识条目', 'Right · Existing Entry'),
              false,
            )}
          </div>
          ${evidenceList.length ? `<details class="conflict-evidence">
            <summary>${tr(`查看原始证据引用 (${evidenceList.length} 条)`, `Inspect raw evidence references (${evidenceList.length})`)}</summary>
            <pre class="code-preview" style="max-height:110px;margin-top:6px;">${escapeHtml(JSON.stringify(c.evidence, null, 2))}</pre>
          </details>` : ''}
          <div class="field-row" style="justify-content:space-between;">
            <span class="muted" style="font-size:11px;">${tr('拿不准或需要合并进 Wiki？可交给新 Agent 处理：', 'Unsure or need to merge into Wiki? Delegate to an Agent:')}</span>
            <div class="field-row">
              <button class="btn sm" type="button" data-copy-conflict-prompt="${escapeHtml(conflictId)}" data-tip="${tr('复制该冲突的整理提示词到剪贴板，可粘贴给任意 Agent', 'Copy curation prompt for this conflict to clipboard')}">${tr('复制指令', 'Copy Prompt')}</button>
              <button class="btn sm ai" type="button" data-launch-conflict-agent="${escapeHtml(conflictId)}" data-tip="${tr('打开 Agent 弹框按 ew-knowledge-curate 对比并处理此条冲突', 'Open Agent modal to inspect and resolve this conflict via ew-knowledge-curate')}">${AI_SPARK_HTML}<span>${tr('Agent解决', 'Resolve w/ Agent')}</span></button>
            </div>
          </div>
          <form data-conflict-form="${escapeHtml(conflictId)}" style="display:flex;flex-direction:column;gap:8px;padding-top:8px;border-top:1px solid var(--border);">
            <div class="conflict-hint">${tr('提示：提交裁决仅更新冲突台账状态，不会自动改写 Wiki 文件。若要把候选要点合入 Wiki，请使用上方「Agent解决」走 propose / apply 流程。', 'Note: Submitting only updates the conflict ledger status and does not modify Wiki files. Use "Resolve w/ Agent" above to propose/apply Wiki edits.')}</div>
            <div>
              <label class="field-label">${tr('裁决结论', 'Resolution')}</label>
              <select class="select" name="status">
                <option value="dismissed" ${defaultStatus === 'dismissed' ? 'selected' : ''}>${tr('误报/忽略 (dismissed) — 仅主题沾边，实际不冲突，关闭告警', 'Dismissed — Topic overlap only, not a real conflict')}</option>
                <option value="resolved_superseded" ${defaultStatus === 'resolved_superseded' ? 'selected' : ''}>${tr('已取代 (resolved_superseded) — 已有条目已覆盖，或旧条已被新版替代', 'Superseded — Covered by existing or newer entry')}</option>
                <option value="resolved_merged" ${defaultStatus === 'resolved_merged' ? 'selected' : ''}>${tr('已合并 (resolved_merged) — 已把要点合并进正式 Wiki（可关联下方变更）', 'Merged — Points merged into formal Wiki')}</option>
              </select>
            </div>
            <div class="field-row">
              ${allWikiChanges.length ? `<select class="select" data-change-picker style="flex:1 1 160px;">
                <option value="">${tr('快捷选择已有 Wiki 变更（可选）', 'Pick an existing Wiki Change (optional)')}</option>
                ${allWikiChanges.slice(0, 20).map((ch) => `<option value="${escapeHtml(ch.id)}">${escapeHtml(`${ch.entry || ch.id} (${tStatus(ch.state || 'pending')})`)}</option>`).join('')}
              </select>` : ''}
              <input class="input" name="changeId" style="flex:1 1 150px;" placeholder="${tr('可选关联 Wiki Change ID', 'Optional related Wiki Change ID')}" />
            </div>
            <div><textarea class="textarea" name="rationale" placeholder="${tr('可选裁决说明（如：已有 Wiki 已覆盖此规则）…', 'Optional rationale (e.g. already covered by existing Wiki)…')}"></textarea></div>
            <div class="field-row" style="justify-content:flex-end;">
              <button class="btn sm ghost" type="button" data-cancel-triage-form>${tr('取消', 'Cancel')}</button>
              <button class="btn sm primary" type="submit" ${busyConf ? 'disabled' : ''}>${tr('提交裁决', 'Submit')}</button>
            </div>
          </form>
        </div>` : ''}
      </div>`;
    };

    const renderBatchConfirmBar = (batchKey, targetList, labelText) => {
      if (cv.confirmBatchKey !== batchKey) return '';
      return `<div class="conflict-batch-confirm" data-batch-confirm-box="${escapeHtml(batchKey)}">
        <div>${escapeHtml(labelText)}</div>
        <div class="field-row">
          <input class="input" id="batch-dismiss-rationale" value="${escapeHtml(tr('批量忽略非矛盾的主题重叠告警', 'Batch dismissed non-contradictory topic overlaps'))}" placeholder="${tr('可选说明…', 'Optional rationale…')}" />
          <button class="btn sm ghost" type="button" data-cancel-batch-dismiss ${cv.batchBusy ? 'disabled' : ''}>${tr('取消', 'Cancel')}</button>
          <button class="btn sm primary" type="button" data-exec-batch-dismiss="${escapeHtml(batchKey)}" ${cv.batchBusy ? 'disabled' : ''}>${cv.batchBusy ? escapeHtml(cv.batchProgress || tr('处理中…', 'Working…')) : tr(`确认批量忽略 (${targetList.length})`, `Confirm Dismiss (${targetList.length})`)}</button>
        </div>
      </div>`;
    };

    const groupMap = new Map();
    for (const c of filteredConflicts) {
      const key = c.right_id || '__evidence__';
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key).push(c);
    }
    const groups = Array.from(groupMap.entries()).sort((a, b) => {
      const aHasReal = a[1].some((c) => c.relation === 'conflict') ? 0 : 1;
      const bHasReal = b[1].some((c) => c.relation === 'conflict') ? 0 : 1;
      if (aHasReal !== bHasReal) return aHasReal - bHasReal;
      return b[1].length - a[1].length;
    });

    const useGroupedView = Boolean(cv.groupByTarget) && groups.length > 0;
    const allOverlaps = conflicts.filter((c) => c.relation === 'overlap');
    const resolveDropdownHtml = renderSkillActionMenu({
      id: 'triage-conflicts',
      triggerLabel: tr('解决冲突', 'Resolve'),
      disabled: cv.batchBusy,
      headerText: tr(`${conflictTotal} 条未决（${realConflictCount} 冲突 · ${overlapCount} 重叠）`, `${conflictTotal} unresolved (${realConflictCount} conflict · ${overlapCount} overlap)`),
      items: [
        {
          key: 'conflict-launch-all',
          buttonId: 'btn-conflict-launch-all',
          title: tr('Agent 解决', 'Resolve w/ Agent'),
          badge: tr('推荐', 'Best'),
          desc: tr('打开 Agent 弹框按 curate 批量归类（可顺手组合候选/提醒）', 'Open Agent modal with ew-knowledge-curate (combinable with other scopes)'),
          primary: true,
        },
        {
          key: 'conflict-copy-all',
          buttonId: 'btn-conflict-copy-all',
          title: tr('复制指令', 'Copy Prompt'),
          desc: tr('复制批量整理提示词到剪贴板', 'Copy curation prompt to clipboard'),
        },
        ...(allOverlaps.length > 0 ? [{
          key: 'conflict-dismiss-overlaps',
          extraAttr: 'data-open-batch-dismiss="__all__"',
          title: tr('忽略重叠', 'Dismiss Overlaps'),
          badge: allOverlaps.length,
          badgeTone: 'warn',
          desc: tr('本地批量关闭纯重叠告警，不碰真冲突与 Wiki', 'Batch dismiss overlap-only items locally without touching Wiki'),
        }] : []),
      ],
    });

    const filterBarHtml = `<div class="conflict-filter-bar">
      <div class="chip-bar" style="gap:5px;">
        ${[
          { id: 'all', label: `${tr('全部', 'All')} (${conflictTotal})` },
          { id: 'conflict', label: `${tr('仅冲突', 'Conflicts')} (${realConflictCount})` },
          { id: 'overlap', label: `${tr('仅重叠', 'Overlaps')} (${overlapCount})` },
        ].map((f) => `<button type="button" class="chip ${cv.relationFilter === f.id ? 'active' : ''}" data-conflict-rel-filter="${f.id}">${escapeHtml(f.label)}</button>`).join('')}
      </div>
      <button type="button" class="btn sm ghost" id="btn-conflict-toggle-group" data-tip="${tr('按目标 Wiki 条目分组折叠，快速处理成批重叠告警', 'Group conflicts by target Wiki entry')}">${cv.groupByTarget ? tr('切换平铺列表', 'Flat View') : tr('按目标分组', 'Group by Target')}</button>
    </div>
    ${renderBatchConfirmBar(
      '__all__',
      allOverlaps,
      tr(`将把全部 ${allOverlaps.length} 条「重叠 (overlap)」标记为 dismissed（保留 ${realConflictCount} 条真实冲突待审，不会改写 Wiki）。`, `This will mark all ${allOverlaps.length} overlap items as dismissed (${realConflictCount} real conflict(s) remain untouched; Wiki files will not change).`),
    )}`;

    let conflictBodyHtml = filterBarHtml;
    if (!filteredConflicts.length) {
      conflictBodyHtml += `<div class="empty">${tr('当前筛选条件下暂无冲突记录', 'No conflicts match this filter')}</div>`;
    } else if (useGroupedView) {
      conflictBodyHtml += groups.map(([targetKey, groupItems]) => {
        const isCollapsed = Boolean(cv.collapsedGroups && cv.collapsedGroups[targetKey]);
        const targetId = targetKey === '__evidence__' ? '' : targetKey;
        const targetTitle = targetId ? getConflictTargetTitle(targetId) : tr('证据反馈', 'Evidence Feedback');
        const gReal = groupItems.filter((c) => c.relation === 'conflict').length;
        const gOverlapItems = groupItems.filter((c) => c.relation === 'overlap');
        const gOverlap = gOverlapItems.length;
        return `<div class="conflict-group ${isCollapsed ? 'collapsed' : ''}">
          <div class="conflict-group-head">
            <div class="conflict-group-top">
              <button type="button" class="conflict-group-toggle" data-toggle-conflict-group="${escapeHtml(targetKey)}">
                <svg class="conflict-group-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>
                <span class="row-title clamp-2 conflict-group-title">${escapeHtml(targetTitle)}</span>
              </button>
              ${(gReal > 0 || gOverlap > 0) ? `<div class="conflict-group-badges">
                ${gReal > 0 ? `<span class="pill err">${gReal} ${tr('冲突', 'conflict')}</span>` : ''}
                ${gOverlap > 0 ? `<span class="pill warn">${gOverlap} ${tr('重叠', 'overlap')}</span>` : ''}
              </div>` : ''}
            </div>
            <div class="conflict-group-sub">
              ${targetId && targetTitle !== targetId ? `<span class="muted mono conflict-group-id" data-tip="${escapeHtml(targetId)}">${escapeHtml(targetId)}</span>` : ''}
              <div class="conflict-group-actions">
                ${targetId ? `<button class="btn sm ghost" type="button" data-open-kb="${escapeHtml(targetId)}">${tr('查看 Wiki', 'Open')}</button>` : ''}
                <button class="btn sm ai" type="button" data-launch-group-agent="${escapeHtml(targetKey)}" ${cv.batchBusy ? 'disabled' : ''} data-tip="${tr('打开 Agent 弹框批量归类并处理该目标条目下的全部冲突', 'Open Agent modal to batch-resolve all conflicts for this target entry')}">${AI_SPARK_HTML}<span>${tr('Agent解决', 'Resolve w/ Agent')}</span></button>
                ${gOverlap > 0 ? `<button class="btn sm ghost" type="button" data-open-batch-dismiss="${escapeHtml(targetKey)}" ${cv.batchBusy ? 'disabled' : ''} data-tip="${tr('本地批量关闭本组纯主题重叠告警，不触碰真冲突与 Wiki', 'Batch dismiss overlap-only warnings in this group without modifying Wiki')}">${tr(`忽略重叠 (${gOverlap})`, `Dismiss (${gOverlap})`)}</button>` : ''}
              </div>
            </div>
          </div>
          ${renderBatchConfirmBar(
            targetKey,
            gOverlapItems,
            tr(`将忽略本组 ${gOverlap} 条「重叠」告警（目标：${shortLabel(targetTitle, 36)}），不触碰真实冲突或 Wiki。`, `Dismiss ${gOverlap} overlap item(s) for ${shortLabel(targetTitle, 36)} (real conflicts and Wiki remain untouched).`),
          )}
          ${!isCollapsed ? `<div class="conflict-group-body">${groupItems.map((c) => renderConflictRow(c, true)).join('')}</div>` : ''}
        </div>`;
      }).join('');
    } else {
      conflictBodyHtml += filteredConflicts.map((c) => renderConflictRow(c, false)).join('');
    }

    addTriageSection(
      'conflicts',
      `${tr('知识冲突', 'Knowledge Conflicts')} ${helpIcon(tr('检测到内容矛盾或主题重叠的知识记录。可对比双方正文手动裁决、批量忽略纯重叠，或一键交给新 Agent 按 ew-knowledge-curate 整理。', 'Conflicting or overlapping knowledge records. Compare both sides, batch dismiss overlaps, or delegate to a new Agent via ew-knowledge-curate.'))}`,
      resolveDropdownHtml,
      conflictBodyHtml,
      `${realConflictCount > 0 ? `<span class="pill err">${realConflictCount} ${tr('冲突', 'conflict')}</span>` : ''}<span class="pill warn">${conflicts.length}</span>`,
    );
}

function buildTriageOpsSections(addTriageSection, ctx) {
  const {
    showOps,
    showHookJobsSection,
    reminders,
    hookJobs,
    pendingHookJobs,
    doneHookJobs,
    dismissedHookJobs = [],
    failedHookJobs,
    formatRecommendedCmd,
    tipJumpWorkflow,
    tipJumpHost,
  } = ctx;
  if (showOps && reminders.length) {
    const remindersBtnHtml = renderSkillActionButton({
      id: 'triage-reminders',
      label: tr('处理提醒', 'Triage'),
      tip: tr('打开 Agent 弹框分诊提醒，可分别勾选「收尾提醒」或「演进信号」，也可合并候选与冲突一次处理', 'Open Agent modal to toggle closeout reminders, evolve signals, or combine with other scopes'),
    });
    addTriageSection(
      'reminders',
      `${tr('待处理提醒', 'Reminders')} ${helpIcon(tr('由宿主 Hook 或会话收尾触发的轻量提醒，可交由 Agent 分诊提炼或点击「确认」标记已读。', 'Reminders triggered by host hooks or closeout. Triage with Agent or click Ack to dismiss.'))}`,
      `${reminders.length > 1 ? `<button class="btn sm" type="button" id="btn-ack-all-reminders" data-tip="${tr('将当前所有待处理提醒一键标记为已读并从列表移除', 'Acknowledge and dismiss all open reminders')}">${tr('全部确认', 'Ack All')}</button>` : ''}${remindersBtnHtml}`,
      reminders.map((r) => `<div class="row-item">
        <div class="row-main">
          <div class="row-body">
            <div class="row-title">${escapeHtml(r.summary || r.message || r.id)}</div>
            <div class="muted mono">${escapeHtml(r.host || 'workflow')} · ${escapeHtml(r.session_id || '')}</div>
            ${r.recommended_command ? `<div class="muted mono" style="font-size:10.5px;">${tr('推荐', 'Recommended')}: ${escapeHtml(formatRecommendedCmd(r.recommended_command))}</div>` : ''}
          </div>
          <div class="row-aside">
            <span class="pill warn">${escapeHtml(tKind(r.kind || 'reminder'))}</span>
            ${(() => {
              if (!r.session_id) return '';
              const isHostRem = Boolean(r.host && String(r.host).toLowerCase() !== 'workflow');
              return `<button class="btn sm ghost" type="button" data-jump-session="${escapeHtml(r.session_id)}" data-jump-tier="${isHostRem ? 'host' : 'workflow'}" data-jump-host="${escapeHtml(isHostRem ? r.host : '')}" data-tip="${escapeHtml(isHostRem ? tipJumpHost : tipJumpWorkflow)}">${tr('会话', 'Session')}</button>`;
            })()}
            <button class="btn sm" type="button" data-ack-id="${escapeHtml(r.id)}" data-tip="${tr('标记这条提醒已处理并从列表移除（不会删除会话记录）', 'Acknowledge and dismiss this reminder')}">${tr('确认', 'Ack')}</button>
          </div>
        </div>
      </div>`).join(''),
      `<span class="pill warn">${reminders.length}</span>`,
    );
  }
  if (showHookJobsSection) {
    const canDismissHooks = typeof isFeatureSupported === 'function' && isFeatureSupported('hookJobsDismiss');
    const showDismissedFilter = canDismissHooks || dismissedHookJobs.length > 0;
    const hookJobFilter = state.hookJobFilter === 'done'
      || state.hookJobFilter === 'all'
      || (state.hookJobFilter === 'dismissed' && showDismissedFilter)
      ? state.hookJobFilter
      : 'pending';
    const filteredHookJobs = hookJobFilter === 'done'
      ? doneHookJobs
      : hookJobFilter === 'dismissed'
        ? dismissedHookJobs
        : hookJobFilter === 'all'
          ? [...pendingHookJobs, ...dismissedHookJobs, ...doneHookJobs]
          : pendingHookJobs;
    const hookFilterBarHtml = `<div class="conflict-filter-bar">
      <div class="chip-bar" style="gap:5px;" role="group" aria-label="${tr('Hook 作业状态过滤', 'Hook job status filter')}">
        ${[
          { id: 'pending', label: `${tr('待处理/失败', 'Pending/Failed')} (${pendingHookJobs.length})` },
          ...(showDismissedFilter ? [{ id: 'dismissed', label: `${tr('已忽略', 'Dismissed')} (${dismissedHookJobs.length})` }] : []),
          { id: 'done', label: `${tr('已完成', 'Completed')} (${doneHookJobs.length})` },
          { id: 'all', label: `${tr('全部', 'All')} (${hookJobs.length})` },
        ].map((f) => `<button type="button" class="chip ${hookJobFilter === f.id ? 'active' : ''}" data-hook-job-filter="${f.id}">${escapeHtml(f.label)}</button>`).join('')}
      </div>
    </div>`;
    const hookRowsHtml = filteredHookJobs.length
      ? filteredHookJobs.map((j) => {
        const dismissed = isJobDismissed(j);
        const done = isJobDone(j);
        const pillClass = j.state === 'failed' ? 'err' : dismissed ? '' : done ? 'ok' : 'warn';
        const timeLabel = dismissed && j.dismissed_at
          ? `${tr('已忽略于', 'dismissed')} ${escapeHtml(formatDisplayTime(j.dismissed_at))}`
          : (j.updated_at ? escapeHtml(formatDisplayTime(j.updated_at)) : '');
        return `<div class="row-item">
        <div class="row-main">
          <div class="row-body">
            <span class="row-title mono">${escapeHtml(j.host)} · ${escapeHtml(j.session)}</span>
            <div class="muted mono">${tr('尝试', 'attempts')}:${j.attempts ?? 0}${timeLabel ? ` · ${timeLabel}` : ''}</div>
            ${j.transcript_path ? `<div class="muted mono" style="font-size:10.5px;word-break:break-all;">${escapeHtml(j.transcript_path)}</div>` : ''}
          </div>
          <div class="row-aside">
            ${j.session ? `<button class="btn sm ghost" type="button" data-jump-session="${escapeHtml(j.session)}" data-jump-tier="host" data-jump-host="${escapeHtml(j.host || '')}" data-tip="${escapeHtml(tipJumpHost)}">${tr('会话', 'Session')}</button>` : ''}
            ${j.state === 'failed' ? `<button class="btn sm" type="button" data-retry-hook-id="${escapeHtml(j.id)}" data-tip="${tr('重新入队执行这条失败的 Hook 提取作业', 'Retry this failed hook job')}">${tr('重试', 'Retry')}</button>` : ''}
            ${canDismissHooks && !done ? `<button class="btn sm ghost" type="button" data-dismiss-hook-id="${escapeHtml(j.id)}" data-tip="${tr('忽略这条 Hook 作业并移出待办，后续可在「已忽略」分组中找回', 'Dismiss this hook job; restore it later from the Dismissed tab')}">${tr('忽略', 'Dismiss')}</button>` : ''}
            ${canDismissHooks && dismissed ? `<button class="btn sm" type="button" data-restore-hook-id="${escapeHtml(j.id)}" data-tip="${tr('找回这条已忽略的 Hook 作业并重新入队执行', 'Restore and re-queue this dismissed hook job')}">${tr('找回', 'Restore')}</button>` : ''}
            <span class="pill ${pillClass}">${escapeHtml(tStatus(j.state))}</span>
          </div>
        </div>
        ${j.last_error ? `<div class="err-box">${escapeHtml(j.last_error)}</div>` : ''}
      </div>`;
      }).join('')
      : `<div class="empty">${hookJobFilter === 'pending'
        ? (dismissedHookJobs.length && doneHookJobs.length
          ? tr(`当前暂无失败或排队中的 Hook 作业，可切换到「已忽略」找回 ${dismissedHookJobs.length} 条记录，或切换到「已完成」查看 ${doneHookJobs.length} 条历史`, `No failed or pending hook jobs — switch to Dismissed (${dismissedHookJobs.length}) to restore or Completed (${doneHookJobs.length}) for history`)
          : dismissedHookJobs.length
            ? tr(`当前暂无失败或排队中的 Hook 作业，可切换到「已忽略」查看或找回 ${dismissedHookJobs.length} 条记录`, `No failed or pending hook jobs — switch to Dismissed to inspect or restore ${dismissedHookJobs.length} item(s)`)
            : doneHookJobs.length
              ? tr(`当前暂无失败或排队中的 Hook 作业，可切换到「已完成」查看 ${doneHookJobs.length} 条历史记录`, `No failed or pending hook jobs — switch to Completed to view ${doneHookJobs.length} finished item(s)`)
              : tr('当前暂无待处理的 Hook 作业', 'No pending hook jobs'))
        : hookJobFilter === 'dismissed'
          ? tr('当前暂无已忽略的 Hook 作业', 'No dismissed hook jobs')
          : hookJobFilter === 'done'
            ? tr('当前暂无已完成的 Hook 作业', 'No completed hook jobs')
            : tr('当前暂无 Hook 作业', 'No hook jobs')}</div>`;
    const badgeParts = [];
    if (pendingHookJobs.length > 0) {
      badgeParts.push(`<span class="pill ${failedHookJobs.length ? 'err' : 'warn'}">${pendingHookJobs.length}</span>`);
    }
    if (doneHookJobs.length > 0) {
      badgeParts.push(`<span class="pill ok">${doneHookJobs.length} ${tr('已完成', 'done')}</span>`);
    }
    if (dismissedHookJobs.length > 0) {
      badgeParts.push(`<span class="pill">${dismissedHookJobs.length} ${tr('已忽略', 'dismissed')}</span>`);
    }
    const hookBadgeHtml = badgeParts.length
      ? badgeParts.join('')
      : `<span class="pill ok">0 ${tr('已完成', 'done')}</span>`;
    const dismissAllTip = pendingHookJobs.length === 0
      ? tr('当前没有待处理或失败的 Hook 作业需要忽略', 'No pending or failed hook jobs to dismiss')
      : tr('一键忽略当前所有待处理和失败的 Hook 作业，移出待办且不重新执行；后续可在「已忽略」中找回', 'Dismiss all pending and failed hook jobs without re-running; restore them anytime from Dismissed');
    const restoreAllBtnHtml = canDismissHooks && dismissedHookJobs.length > 0
      ? `<button class="btn sm ghost" type="button" id="btn-restore-hooks" data-tip="${tr('将所有已忽略的 Hook 作业找回并重新入队执行', 'Restore and re-queue all dismissed hook jobs')}">${tr('全部找回', 'Restore All')}</button>`
      : '';
    const dismissAllBtnHtml = canDismissHooks
      ? `<button class="btn sm ghost" type="button" id="btn-dismiss-hooks" ${pendingHookJobs.length === 0 ? 'disabled' : ''} data-tip="${escapeHtml(dismissAllTip)}">${tr('一键忽略', 'Dismiss All')}</button>`
      : '';
    const hookControlsHtml = `${restoreAllBtnHtml}${dismissAllBtnHtml}<button class="btn sm" type="button" id="btn-retry-hooks" ${failedHookJobs.length === 0 ? 'disabled' : ''} data-tip="${failedHookJobs.length === 0 ? tr('当前没有失败的 Hook 作业需要重试', 'No failed hook jobs to retry') : tr('将所有失败的 Hook 后台提取任务重新入队执行', 'Re-queue all failed Hook background jobs')}">${tr('重试全部失败', 'Retry Failed')}</button>`;
    addTriageSection(
      'hookJobs',
      `${tr('Hook 后台作业', 'Hook Jobs')} ${helpIcon(canDismissHooks
        ? tr('各 AI 宿主会话结束 Hook 排队的异步提取任务。可重试失败作业，也可一键忽略移出待办，并随时在「已忽略」中找回。', 'Async extraction jobs queued by host Stop hooks. Retry failures, dismiss unwanted jobs, and restore dismissed jobs anytime.')
        : tr('各 AI 宿主会话结束 Hook 排队的异步提取任务。默认仅统计失败或执行中的作业，可切换查看已完成历史。', 'Async extraction jobs queued by host Stop hooks. Pending count excludes completed jobs; toggle Completed to inspect history.'))}`,
      hookControlsHtml,
      `${hookFilterBarHtml}${hookRowsHtml}`,
      hookBadgeHtml,
    );
  }
}

function renderTriageTab(body, d, counts) {
  const changes = (d && d.pendingChanges) || [];
  const allWikiChanges = Array.isArray(state.wikiChanges) && state.wikiChanges.length ? state.wikiChanges : changes;
  const appliedChanges = allWikiChanges.filter((ch) => ch.state === 'applied');
  const conflicts = (d && (d.conflicts || d.openConflicts)) || [];
  const reminders = (d && d.reminders) || [];
  const unharvested = (d && d.unharvested) || [];
  const closeoutJobs = (d && d.closeoutJobs) || [];
  const pendingCloseoutJobs = closeoutJobs.filter((j) => !isJobDone(j));
  const doneCloseoutJobs = closeoutJobs.filter(isJobDone);
  const hookJobs = (d && d.hookJobs) || [];
  const dismissedHookJobs = hookJobs.filter(isJobDismissed);
  const pendingHookJobs = hookJobs.filter((j) => !isJobDone(j));
  const doneHookJobs = hookJobs.filter((j) => isJobDone(j) && !isJobDismissed(j));
  const failedHookJobs = pendingHookJobs.filter((j) => j.state === 'failed');
  const allHarvestCandidates = ((d && d.harvests) || []).flatMap((h) =>
    (h.candidates || []).map((c) => ({ closeoutId: h.closeoutId, sessionId: h.sessionId, ...c })),
  );
  const harvestCandidates = allHarvestCandidates.filter(isHarvestCandidatePending);
  const dismissedHarvestCandidates = allHarvestCandidates.filter(isHarvestCandidateDismissed);
  const handledHarvestCandidates = allHarvestCandidates.filter((c) => !isHarvestCandidatePending(c) && !isHarvestCandidateDismissed(c));
  const resolvedHarvestCount = handledHarvestCandidates.length + dismissedHarvestCandidates.length;
  const workflowCloseoutSessionIds = new Set(closeoutJobs.map((j) => j.session_id).filter(Boolean));
  const queuedSessionIds = new Set(pendingCloseoutJobs.map((j) => j.session_id));
  const totalPending = changes.length + conflicts.length + reminders.length + unharvested.length + pendingCloseoutJobs.length + pendingHookJobs.length + harvestCandidates.length;
  const opsCount = reminders.length + unharvested.length + pendingCloseoutJobs.length + pendingHookJobs.length;
  const doneOpsCount = doneCloseoutJobs.length + doneHookJobs.length + dismissedHookJobs.length;
  const tf = state.triageFilter || 'all';
  const showChanges = tf === 'all' || tf === 'changes';
  const showHarvests = tf === 'all' || tf === 'harvests';
  const showConflicts = tf === 'all' || tf === 'conflicts';
  const showOps = tf === 'all' || tf === 'ops';
  const showCloseoutsSection = showOps && (pendingCloseoutJobs.length > 0 || (tf === 'ops' && doneCloseoutJobs.length > 0));
  const showCandidatesSection = showHarvests && (harvestCandidates.length > 0 || (tf === 'harvests' && resolvedHarvestCount > 0));
  const showHookJobsSection = showOps && (pendingHookJobs.length > 0 || (tf === 'ops' && (doneHookJobs.length > 0 || dismissedHookJobs.length > 0)));
  const visibleCount = (showChanges ? changes.length + (tf === 'changes' ? appliedChanges.length : 0) : 0)
    + (showHarvests ? harvestCandidates.length + (tf === 'harvests' ? resolvedHarvestCount : 0) : 0)
    + (showConflicts ? conflicts.length : 0)
    + (showOps ? opsCount + (tf === 'ops' ? doneOpsCount : 0) : 0);

  const wsPath = (state.status && state.status.workspace && state.status.workspace.path) || '';
  const pathBase = wsPath ? wsPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
  const projectId = (state.overview && state.overview.projectId) || pathBase || (state.status && state.status.workspace && state.status.workspace.name) || '';
  const formatRecommendedCmd = (cmd) => (projectId ? String(cmd || '').replace(/<project-id>/g, projectId) : String(cmd || ''));
  const tipJumpWorkflow = tr('跳转到「会话 → 工作流」，查看该会话的步骤时间线、Run 证据与产物', 'Jump to Sessions → Workflow to inspect steps, runs, and artifacts');
  const tipJumpHost = tr('跳转到「会话 → 宿主历史」，查看对话正文并可直接一键提炼知识候选', 'Jump to Sessions → Host to read this transcript and harvest candidates');
  const allCandidateLookup = buildConflictCandidateLookup(allHarvestCandidates);

  const modDefs = {};
  const addTriageSection = (secId, titleHtml, controlsHtml, bodyHtml, badgeHtml = '') => {
    modDefs[secId] = { id: secId, titleHtml, badgeHtml, controlsHtml, bodyHtml };
  };

  buildTriageCloseoutSections(addTriageSection, {
    showOps, showCloseoutsSection, unharvested, closeoutJobs, pendingCloseoutJobs, doneCloseoutJobs, queuedSessionIds, tipJumpWorkflow,
  });
  buildTriageCandidatesSection(addTriageSection, {
    showCandidatesSection, harvestCandidates, handledHarvestCandidates, dismissedHarvestCandidates, allHarvestCandidates, workflowCloseoutSessionIds, tipJumpWorkflow, tipJumpHost,
  });
  if (showChanges && changes.length) {
    const changesBtnHtml = renderSkillActionButton({
      id: 'triage-changes',
      label: tr('复核变更', 'Review'),
      tip: tr('拉起 Agent 对照代码库核验 Diff 准确性，也可在弹框中合并其他待处理项', 'Launch Agent to verify proposal diffs against repo (combinable in modal)'),
    });
    addTriageSection(
      'changes',
      `${tr('待应用 Wiki 变更', 'Pending Wiki Changes')} ${helpIcon(tr('由 kb propose 生成的 Wiki 文件变更提案，带 SHA-256 基线校验，核对红绿 Diff 后点击「应用变更」正式写入。', 'Governed Wiki proposals with SHA-256 baseline check. Review diff before applying.'))}`,
      changesBtnHtml,
      changes.map(renderTriageWikiChangeRow).join(''),
      `<span class="pill warn">${changes.length}</span>`,
    );
  }
  if (tf === 'changes' && appliedChanges.length) {
    addTriageSection(
      'appliedChanges',
      tr('已应用 Wiki 变更历史', 'Applied Wiki Changes'),
      '',
      appliedChanges.slice(0, 20).map(renderTriageWikiChangeRow).join(''),
      `<span class="pill ok">${appliedChanges.length}</span>`,
    );
  }
  buildTriageConflictsSection(addTriageSection, {
    showConflicts, conflicts, allWikiChanges, allCandidateLookup, workflowCloseoutSessionIds, tipJumpWorkflow, tipJumpHost,
  });
  buildTriageOpsSections(addTriageSection, {
    showOps, showHookJobsSection, reminders, hookJobs, pendingHookJobs, doneHookJobs, dismissedHookJobs, failedHookJobs, formatRecommendedCmd, tipJumpWorkflow, tipJumpHost,
  });

  const { visibleIds: visibleSectionIds, html: sectionsHtml } = renderReorderableModules(modDefs, state.triageLayout, {
    modAttr: 'triage-sec',
    toggleAttr: 'triage-toggle-sec',
    moveAttr: 'triage-move',
    dirAttr: 'triage-dir',
  });
  const allVisibleCollapsed = visibleSectionIds.length > 0
    && visibleSectionIds.every((id) => Boolean(state.triageLayout.collapsed && state.triageLayout.collapsed[id]));
  const triageActionParts = [];
  if (harvestCandidates.length) triageActionParts.push(tr(`${harvestCandidates.length} 候选`, `${harvestCandidates.length} candidates`));
  if (conflicts.length) triageActionParts.push(tr(`${conflicts.length} 冲突`, `${conflicts.length} conflicts`));
  if (changes.length) triageActionParts.push(tr(`${changes.length} 变更`, `${changes.length} proposals`));
  if (reminders.length) triageActionParts.push(tr(`${reminders.length} 提醒`, `${reminders.length} reminders`));
  const triageActionBarHtml = triageActionParts.length > 0 ? `<div class="triage-action-bar" id="triage-action-bar">
    <div class="triage-action-summary">
      <span class="triage-action-label">${tr('可合并交由 Agent 治理', 'Ready for unified Agent triage')}</span>
      <span class="triage-action-parts">${triageActionParts.map((part) => `<span>${escapeHtml(part)}</span>`).join('<span class="triage-action-sep">·</span>')}</span>
    </div>
    <div class="triage-action-cta">
      ${renderSkillActionButton({
        id: 'triage-composite',
        buttonId: 'btn-triage-launch-all',
        label: tr('Agent 综合处理', 'Agent Triage'),
        tip: tr('拉起单个 Agent，在弹框中自由勾选组合提炼候选、知识冲突、Wiki 变更与提醒一次清空', 'Launch a single Agent and combine candidates, conflicts, Wiki changes, and reminders in one pass'),
      })}
    </div>
  </div>` : '';

  body.innerHTML = `
    ${renderNoticeBanner()}
    ${counts ? `<div class="metrics">
      <div class="metric"><div class="metric-label">${tr('Wiki 草案', 'Wiki Proposals')} ${helpIcon(tr('通过 kb propose 生成、等待人工核对 Diff 后再 apply 写入 wiki/ 的受治理变更。', 'Governed Wiki proposals created via kb propose awaiting Diff review before apply.'))}</div><div class="metric-val">${counts.pendingChanges}</div></div>
      <div class="metric"><div class="metric-label">${tr('待提炼 / 收尾', 'Harvest / Closeout')} ${helpIcon(tr('已完成但尚未提炼出知识候选的会话，以及等待后台执行的收尾任务总数。', 'Completed sessions awaiting harvest plus pending closeout jobs.'))}</div><div class="metric-val">${(Number(counts.unharvestedSessions) || 0) + (Number(counts.pendingCloseouts) || 0)}</div></div>
      <div class="metric"><div class="metric-label">${tr('开放冲突', 'Open Conflicts')} ${helpIcon(tr('检测到的相互矛盾的知识条目，需人工裁决取代、合并或忽略。', 'Detected conflicting knowledge items requiring resolution.'))}</div><div class="metric-val">${counts.openConflicts}</div></div>
      <div class="metric"><div class="metric-label">${tr('待处理提醒', 'Reminders')} ${helpIcon(tr('记忆与知识治理过程中产生的待处理提醒，确认后即归档。', 'Pending reminders from hooks or closeout; acknowledge to archive.'))}</div><div class="metric-val">${counts.openReminders}</div></div>
    </div>` : ''}
    ${triageActionBarHtml}
    <div class="toolbar-row">
      <div class="chip-bar" role="group" aria-label="${tr('待处理分类过滤', 'Inbox category filter')}">
        ${[
          { id: 'all', label: `${tr('全部', 'All')} (${totalPending})` },
          { id: 'changes', label: `${tr('Wiki 草案', 'Wiki Proposals')} (${changes.length}${appliedChanges.length ? `/${allWikiChanges.length}` : ''})` },
          { id: 'harvests', label: `${tr('收尾候选', 'Candidates')} (${harvestCandidates.length}${resolvedHarvestCount ? `/${allHarvestCandidates.length}` : ''})` },
          { id: 'conflicts', label: `${tr('冲突', 'Conflicts')} (${conflicts.length})` },
          { id: 'ops', label: `${tr('提醒/作业', 'Ops & Jobs')} (${opsCount}${doneOpsCount ? `/${opsCount + doneOpsCount}` : ''})` },
        ].map((f) => `<button type="button" class="chip ${tf === f.id ? 'active' : ''}" data-triage-filter="${f.id}">${escapeHtml(f.label)}</button>`).join('')}
      </div>
      ${visibleSectionIds.length >= 2 ? `<button class="btn sm ghost" type="button" id="btn-triage-toggle-all" data-tip="${allVisibleCollapsed ? tr('展开当前显示的所有卡片模块', 'Expand all visible cards') : tr('收起当前显示的所有卡片模块，方便浏览下方内容', 'Collapse all visible cards')}">${allVisibleCollapsed ? tr('全部展开', 'Expand All') : tr('全部收起', 'Collapse All')}</button>` : ''}
    </div>
    ${sectionsHtml}
    ${visibleCount === 0 ? `<div class="empty">${tf === 'all' ? tr('当前工作区一切整洁，暂无待处理条目', 'Workspace is all clear — no pending items') : tr('当前分类下暂无条目', 'No items in this category')}</div>` : ''}`;

  bindTriageTabEvents(body, { d, visibleSectionIds, changes, conflicts, pendingHookJobs, dismissedHookJobs, failedHookJobs, allCandidateLookup });
}

function bindTriageTabEvents(body, ctx) {
  const { d, visibleSectionIds, changes, conflicts, pendingHookJobs = [], dismissedHookJobs = [], failedHookJobs, allCandidateLookup } = ctx;
  bindNoticeClose();
  bindReorderableModules(body, visibleSectionIds, state.triageLayout, {
    modAttr: 'triage-sec',
    toggleAttr: 'triage-toggle-sec',
    moveAttr: 'triage-move',
    dirAttr: 'triage-dir',
    storageKey: 'triageLayout',
    toggleAllBtnId: 'btn-triage-toggle-all',
  });
  body.querySelectorAll('[data-triage-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.triageFilter = btn.dataset.triageFilter || 'all';
      renderBody();
    });
  });
  body.querySelectorAll('[data-closeout-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.closeoutFilter;
      state.closeoutFilter = next === 'done' || next === 'all' ? next : 'pending';
      renderBody();
    });
  });
  body.querySelectorAll('[data-candidate-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.candidateFilter;
      state.candidateFilter = next === 'done' || next === 'dismissed' || next === 'all' ? next : 'pending';
      renderBody();
    });
  });
  body.querySelectorAll('[data-hook-job-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.hookJobFilter;
      state.hookJobFilter = next === 'done' || next === 'dismissed' || next === 'all' ? next : 'pending';
      renderBody();
    });
  });
  body.querySelectorAll('[data-open-kb]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void openKbItem({ id: btn.dataset.openKb, scope: state.kbScope });
    });
  });
  body.querySelectorAll('[data-jump-session]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void openSessionTarget(btn.dataset.jumpSession, btn.dataset.jumpTier || 'workflow', btn.dataset.jumpHost || undefined);
    });
  });
  const runHarvestAction = async (runningKey, payload, label) => {
    state.runningKey = runningKey;
    state.notice = null;
    renderBody();
    try {
      const res = await window.orca.plugin.request('panel.startAction', payload, { timeoutMs: 15000 });
      if (res && res.taskId) {
        state.activity.watched[res.taskId] = label;
      }
      void loadActivityTasks();
    } catch (err) {
      state.notice = { tone: 'err', title: tr(`${label} 启动失败`, `Failed to start ${label}`), detail: err instanceof Error ? err.message : String(err) };
    } finally {
      state.runningKey = null;
      renderBody();
    }
  };
  body.querySelectorAll('[data-harvest-session]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.harvestSession;
      void runHarvestAction(`session:${id}`, { action: 'harvest-session', sessionId: id }, tr(`提炼 ${id}`, `Harvest ${id}`));
    });
  });
  const harvestAllBtn = $('btn-harvest-pending');
  if (harvestAllBtn) {
    harvestAllBtn.addEventListener('click', () => {
      void runHarvestAction('pending', { action: 'harvest-pending' }, tr('批量提炼收尾队列', 'Batch Harvest Closeouts'));
    });
  }
  const ackAllBtn = $('btn-ack-all-reminders');
  if (ackAllBtn) {
    ackAllBtn.addEventListener('click', async () => {
      ackAllBtn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/reminders/ack', { body: {} });
        state.notice = { tone: 'ok', title: tr(`已确认 ${(res && res.acknowledged) ?? '全部'} 条提醒`, `Acknowledged ${(res && res.acknowledged) ?? 'all'} reminders`), detail: '' };
        await refreshAll();
      } catch (err) {
        state.notice = { tone: 'err', title: tr('批量确认提醒失败', 'Failed to acknowledge reminders'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  }
  body.querySelectorAll('[data-ack-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api('POST', '/api/v1/reminders/ack', { body: { id: btn.dataset.ackId } });
        await refreshAll();
      } catch (err) {
        state.notice = { tone: 'err', title: tr('确认提醒失败', 'Failed to acknowledge reminder'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  });
  body.querySelectorAll('[data-toggle-diff]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.toggleDiff;
      state.triageOpen.diffId = state.triageOpen.diffId === id ? null : id;
      renderBody();
    });
  });
  body.querySelectorAll('[data-apply-change]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.applyChange;
      const ch = changes.find((item) => item.id === id);
      if (!ch) return;
      state.runningKey = `apply:${id}`;
      state.notice = null;
      renderBody();
      try {
        const payload = {
          id: ch.id,
          scope: ch.scope === 'global' ? 'global' : 'project',
          expectedBaselineSha256: ch.beforeSha256 ?? null,
        };
        const res = await api('POST', '/api/v1/wiki/apply', { body: payload });
        state.triageOpen.diffId = null;
        state.notice = {
          tone: 'ok',
          title: tr(`已应用 Wiki 变更 ${ch.entry}`, `Applied Wiki change ${ch.entry}`),
          detail: `change:${(res && res.id ? res.id : ch.id).slice(0, 12)}`,
        };
      } catch (err) {
        state.notice = { tone: 'err', title: tr(`应用 ${ch.entry} 失败`, `Failed to apply ${ch.entry}`), detail: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        await refreshAll();
      }
    });
  });
  body.querySelectorAll('[data-toggle-publish]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.togglePublish;
      state.triageOpen.routeKey = null;
      state.triageOpen.publishKey = state.triageOpen.publishKey === key ? null : key;
      renderBody();
    });
  });
  body.querySelectorAll('[data-toggle-route]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleRoute;
      state.triageOpen.publishKey = null;
      state.triageOpen.routeKey = state.triageOpen.routeKey === key ? null : key;
      renderBody();
    });
  });
  body.querySelectorAll('[data-toggle-conflict]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.toggleConflict;
      state.triageOpen.conflictId = state.triageOpen.conflictId === id ? null : id;
      if (state.triageOpen.conflictId) {
        const hit = conflicts.find((c) => (c.conflict_id || c.id) === id);
        if (hit) ensureConflictKbItemsLoaded([hit.right_id, hit.left_id], false);
      }
      renderBody();
    });
  });
  body.querySelectorAll('[data-retry-conflict-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.retryConflictItem;
      if (!id) return;
      ensureConflictKbItemsLoaded([id], true);
      renderBody();
    });
  });
  body.querySelectorAll('[data-conflict-rel-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.conflictView.relationFilter = btn.dataset.conflictRelFilter || 'all';
      renderBody();
    });
  });
  const toggleGroupBtn = $('btn-conflict-toggle-group');
  if (toggleGroupBtn) {
    toggleGroupBtn.addEventListener('click', () => {
      state.conflictView.groupByTarget = !state.conflictView.groupByTarget;
      renderBody();
    });
  }
  body.querySelectorAll('[data-toggle-conflict-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.toggleConflictGroup;
      if (!key) return;
      state.conflictView.collapsedGroups[key] = !state.conflictView.collapsedGroups[key];
      renderBody();
    });
  });
  body.querySelectorAll('[data-change-picker]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const form = sel.closest('form');
      const input = form && form.querySelector('input[name="changeId"]');
      if (input && sel.value) {
        input.value = sel.value;
      }
    });
  });

  const candLookupForActions = allCandidateLookup;
  const launchConflictAgent = (list, scopeLabel) => {
    const prompt = buildConflictCuratePrompt(list, scopeLabel, candLookupForActions);
    openLaunchAgentModal({
      title: tr('新 Agent 解决知识冲突', 'Resolve Conflicts with New Agent'),
      scopeLabel,
      prompt,
    });
  };
  const copyConflictPrompt = (list, scopeLabel) => {
    const prompt = buildConflictCuratePrompt(list, scopeLabel, candLookupForActions);
    return copySkillPromptWithNotice(prompt, {
      okTitle: tr('已复制 AI 批量整理指令', 'Copied AI curation prompt'),
      okDetail: tr('直接粘贴到任意 Agent 对话框即可按 ew-knowledge-curate 开始归类整理。', 'Paste into any Agent chat to curate via ew-knowledge-curate.'),
      fallbackDetail: tr('请点击「Agent解决」并在弹框中展开指令手动复制。', 'Click "Resolve w/ Agent" and expand the prompt preview to copy manually.'),
    });
  };

  const toggleBatchDismissBox = (key) => {
    state.conflictView.confirmBatchKey = state.conflictView.confirmBatchKey === key ? null : key;
    if (state.conflictView.confirmBatchKey && state.triageLayout && state.triageLayout.collapsed) {
      state.triageLayout.collapsed.conflicts = false;
    }
    renderBody();
  };

  bindSkillActionButtons(body, {
    'triage-composite': () => openTriageCompositeLaunchModal(d, 'default'),
    'triage-candidates': () => openTriageCompositeLaunchModal(d, 'candidates'),
    'triage-changes': () => openTriageCompositeLaunchModal(d, 'changes'),
    'triage-reminders': () => openTriageCompositeLaunchModal(d, 'reminders'),
  });

  bindSkillActionMenus(body, {
    'conflict-launch-all': () => openTriageCompositeLaunchModal(d, 'conflicts'),
    'conflict-copy-all': () => {
      const realN = conflicts.filter((c) => c.relation === 'conflict').length;
      const ovN = conflicts.filter((c) => c.relation === 'overlap').length;
      void copyConflictPrompt(
        conflicts,
        tr(`全部 ${conflicts.length} 条未决冲突（${realN} 冲突 · ${ovN} 重叠）`, `All ${conflicts.length} unresolved (${realN} conflict, ${ovN} overlap)`),
      );
    },
    'conflict-dismiss-overlaps': () => toggleBatchDismissBox('__all__'),
  });
  body.querySelectorAll('[data-launch-group-agent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.launchGroupAgent;
      const list = conflicts.filter((c) => (c.right_id || '__evidence__') === key);
      if (!list.length) return;
      const title = key === '__evidence__' ? tr('证据反馈', 'Evidence Feedback') : getConflictTargetTitle(key);
      launchConflictAgent(
        list,
        tr(`目标「${shortLabel(title, 42)}」下的 ${list.length} 条冲突`, `${list.length} item(s) targeting "${shortLabel(title, 42)}"`),
      );
    });
  });
  body.querySelectorAll('[data-launch-conflict-agent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cid = btn.dataset.launchConflictAgent;
      const hit = conflicts.find((c) => (c.conflict_id || c.id) === cid);
      if (!hit) return;
      launchConflictAgent(
        [hit],
        tr(`单条冲突 ${shortLabel(cid, 24)}（${tRel(hit.relation || 'conflict')}）`, `Conflict ${shortLabel(cid, 24)} (${tRel(hit.relation || 'conflict')})`),
      );
    });
  });
  body.querySelectorAll('[data-copy-conflict-prompt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cid = btn.dataset.copyConflictPrompt;
      const hit = conflicts.find((c) => (c.conflict_id || c.id) === cid);
      if (!hit) return;
      void copyConflictPrompt(
        [hit],
        tr(`单条冲突 ${shortLabel(cid, 24)}`, `Conflict ${shortLabel(cid, 24)}`),
      );
    });
  });
  body.querySelectorAll('[data-open-batch-dismiss]').forEach((btn) => {
    if (btn.dataset && btn.dataset.skillMenuAction) return;
    btn.addEventListener('click', () => {
      toggleBatchDismissBox(btn.dataset.openBatchDismiss);
    });
  });
  body.querySelectorAll('[data-cancel-batch-dismiss]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.conflictView.confirmBatchKey = null;
      renderBody();
    });
  });
  body.querySelectorAll('[data-exec-batch-dismiss]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.execBatchDismiss;
      const targetList = key === '__all__'
        ? conflicts.filter((c) => c.relation === 'overlap')
        : conflicts.filter((c) => c.relation === 'overlap' && (c.right_id || '__evidence__') === key);
      if (!targetList.length || state.conflictView.batchBusy) return;
      const rationaleInput = $('batch-dismiss-rationale');
      const rationale = rationaleInput ? String(rationaleInput.value || '').trim() : '';
      const reqWs = typeof getCurrentWsPath === 'function' ? getCurrentWsPath() : '';
      state.conflictView.batchBusy = true;
      state.conflictView.batchProgress = tr(`处理中 0/${targetList.length}…`, `Working 0/${targetList.length}…`);
      state.notice = null;
      renderBody();
      let okCount = 0;
      let failCount = 0;
      let lastErr = '';
      let wsChanged = false;
      try {
        for (let i = 0; i < targetList.length; i += 1) {
          if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) {
            wsChanged = true;
            break;
          }
          const item = targetList[i];
          const cid = item.conflict_id || item.id;
          if (!cid) continue;
          try {
            await api('POST', '/api/v1/conflicts/resolve', {
              body: {
                conflictId: cid,
                status: 'dismissed',
                ...(rationale ? { rationale } : {}),
              },
            });
            okCount += 1;
          } catch (err) {
            failCount += 1;
            lastErr = err instanceof Error ? err.message : String(err);
          }
          if (typeof getCurrentWsPath === 'function' && getCurrentWsPath() !== reqWs) {
            wsChanged = true;
            break;
          }
          state.conflictView.batchProgress = tr(`处理中 ${i + 1}/${targetList.length}…`, `Working ${i + 1}/${targetList.length}…`);
          const activeBtn = Array.from(body.querySelectorAll('[data-exec-batch-dismiss]')).find(
            (el) => el.dataset && el.dataset.execBatchDismiss === key,
          );
          if (activeBtn) activeBtn.textContent = state.conflictView.batchProgress;
        }
      } finally {
        if (!wsChanged) {
          state.conflictView.batchBusy = false;
          state.conflictView.batchProgress = '';
          state.conflictView.confirmBatchKey = null;
          state.triageOpen.conflictId = null;
        }
      }
      if (wsChanged) return;
      state.notice = failCount === 0
        ? {
            tone: 'ok',
            title: tr(`已批量忽略 ${okCount} 条重叠告警`, `Batch dismissed ${okCount} overlap(s)`),
            detail: rationale || '',
          }
        : {
            tone: 'err',
            title: tr(`批量忽略完成：成功 ${okCount} 条，失败 ${failCount} 条`, `Batch dismiss finished: ${okCount} ok, ${failCount} failed`),
            detail: lastErr,
          };
      await refreshAll();
    });
  });
  body.querySelectorAll('[data-cancel-triage-form]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.triageOpen.publishKey = null;
      state.triageOpen.routeKey = null;
      state.triageOpen.conflictId = null;
      renderBody();
    });
  });
  body.querySelectorAll('[data-publish-form]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = form.dataset.publishForm;
      const fd = new FormData(form);
      const title = String(fd.get('title') || '').trim();
      const entry = String(fd.get('entry') || '').trim();
      const scope = String(fd.get('scope') || 'project') === 'global' ? 'global' : 'project';
      if (!title) return;
      state.runningKey = `cand:${key}`;
      state.notice = null;
      renderBody();
      try {
        const payload = {
          closeoutId: form.dataset.closeoutId,
          candidateId: form.dataset.candidateId,
          title,
          scope,
          ...(entry ? { entry } : {}),
        };
        await api('POST', '/api/v1/candidates/publish', { body: payload });
        state.triageOpen.publishKey = null;
        state.notice = { tone: 'ok', title: tr('候选已发布到 Wiki', 'Candidate published to Wiki'), detail: title };
      } catch (err) {
        state.notice = { tone: 'err', title: tr('候选发布失败', 'Failed to publish candidate'), detail: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        await refreshAll();
      }
    });
  });
  body.querySelectorAll('[data-route-form]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = form.dataset.routeForm;
      const fd = new FormData(form);
      const route = String(fd.get('route') || 'wiki');
      const status = String(fd.get('status') || 'routed');
      const scope = String(fd.get('scope') || 'project') === 'global' ? 'global' : 'project';
      const skillId = String(fd.get('skillId') || '').trim();
      const reason = String(fd.get('reason') || '').trim();
      state.runningKey = `cand:${key}`;
      state.notice = null;
      renderBody();
      try {
        const payload = {
          closeoutId: form.dataset.closeoutId,
          candidateId: form.dataset.candidateId,
          route,
          status,
          scope,
          ...(skillId ? { skillId } : {}),
          ...(reason ? { reason } : {}),
        };
        await api('POST', '/api/v1/candidates/route', { body: payload });
        state.triageOpen.routeKey = null;
        state.notice = { tone: 'ok', title: tr('候选路由已更新', 'Candidate route updated'), detail: `${tRoute(route)} (${tStatus(status)})` };
      } catch (err) {
        state.notice = { tone: 'err', title: tr('候选路由失败', 'Failed to route candidate'), detail: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        await refreshAll();
      }
    });
  });
  body.querySelectorAll('[data-dismiss-candidate-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const closeoutId = btn.dataset.dismissCandidateCloseout || '';
      const candidateId = btn.dataset.dismissCandidateId || '';
      if (!closeoutId || !candidateId) return;
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/candidates/dismiss', { body: { closeoutId, candidateId } });
        state.notice = {
          tone: 'ok',
          title: tr(`已忽略 ${(res && res.dismissed) ?? 1} 条提炼候选`, `Dismissed ${(res && res.dismissed) ?? 1} harvest candidate(s)`),
          detail: tr('可在「收尾候选 → 已忽略」中随时找回', 'Restore anytime from Candidates → Dismissed'),
        };
        await refreshAll();
      } catch (err) {
        btn.disabled = false;
        state.notice = { tone: 'err', title: tr('忽略候选失败', 'Failed to dismiss candidate'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  });
  body.querySelectorAll('[data-restore-candidate-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const closeoutId = btn.dataset.restoreCandidateCloseout || '';
      const candidateId = btn.dataset.restoreCandidateId || '';
      if (!closeoutId || !candidateId) return;
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/candidates/restore', { body: { closeoutId, candidateId } });
        state.notice = {
          tone: 'ok',
          title: tr(`已找回 ${(res && res.restored) ?? 1} 条提炼候选`, `Restored ${(res && res.restored) ?? 1} harvest candidate(s)`),
          detail: candidateId.slice(0, 14),
        };
        await refreshAll();
      } catch (err) {
        btn.disabled = false;
        state.notice = { tone: 'err', title: tr('找回候选失败', 'Failed to restore candidate'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  });
  body.querySelectorAll('[data-conflict-form]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const conflictId = form.dataset.conflictForm;
      const fd = new FormData(form);
      const status = String(fd.get('status') || 'dismissed');
      const rationale = String(fd.get('rationale') || '').trim();
      const changeId = String(fd.get('changeId') || '').trim();
      state.runningKey = `conflict:${conflictId}`;
      state.notice = null;
      renderBody();
      try {
        const payload = {
          conflictId,
          status,
          ...(rationale ? { rationale } : {}),
          ...(changeId ? { changeId } : {}),
        };
        await api('POST', '/api/v1/conflicts/resolve', { body: payload });
        state.triageOpen.conflictId = null;
        state.notice = { tone: 'ok', title: tr('冲突已裁决', 'Conflict resolved'), detail: `${conflictId.slice(0, 12)} → ${tStatus(status)}` };
      } catch (err) {
        state.notice = { tone: 'err', title: tr('冲突裁决失败', 'Failed to resolve conflict'), detail: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        await refreshAll();
      }
    });
  });
  body.querySelectorAll('[data-dismiss-hook-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/hook-jobs/dismiss', { body: { id: btn.dataset.dismissHookId } });
        state.notice = {
          tone: 'ok',
          title: tr(`已忽略 ${(res && res.dismissed) ?? 1} 个 Hook 作业`, `Dismissed ${(res && res.dismissed) ?? 1} hook job(s)`),
          detail: tr('可在「提醒/作业 → 已忽略」中随时找回', 'Restore anytime from Ops & Jobs → Dismissed'),
        };
        await refreshAll();
      } catch (err) {
        btn.disabled = false;
        state.notice = { tone: 'err', title: tr('忽略 Hook 作业失败', 'Failed to dismiss hook job'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  });
  const dismissBtn = $('btn-dismiss-hooks');
  if (dismissBtn) {
    dismissBtn.addEventListener('click', async () => {
      dismissBtn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/hook-jobs/dismiss', { body: {} });
        state.notice = {
          tone: 'ok',
          title: tr(`已一键忽略 ${(res && res.dismissed) ?? pendingHookJobs.length} 个 Hook 作业`, `Dismissed ${(res && res.dismissed) ?? pendingHookJobs.length} hook job(s)`),
          detail: tr('可在「提醒/作业 → 已忽略」中随时找回', 'Restore anytime from Ops & Jobs → Dismissed'),
        };
        await refreshAll();
      } catch (err) {
        dismissBtn.disabled = false;
        state.notice = { tone: 'err', title: tr('一键忽略 Hook 作业失败', 'Failed to dismiss hook jobs'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  }
  body.querySelectorAll('[data-restore-hook-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/hook-jobs/restore', { body: { id: btn.dataset.restoreHookId } });
        state.notice = {
          tone: 'ok',
          title: tr(`已找回并重新入队 ${(res && res.restored) ?? 1} 个 Hook 作业`, `Restored and re-queued ${(res && res.restored) ?? 1} hook job(s)`),
          detail: btn.dataset.restoreHookId,
        };
        await refreshAll();
      } catch (err) {
        btn.disabled = false;
        state.notice = { tone: 'err', title: tr('找回 Hook 作业失败', 'Failed to restore hook job'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  });
  const restoreBtn = $('btn-restore-hooks');
  if (restoreBtn) {
    restoreBtn.addEventListener('click', async () => {
      restoreBtn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/hook-jobs/restore', { body: {} });
        state.notice = {
          tone: 'ok',
          title: tr(`已找回并重新入队 ${(res && res.restored) ?? dismissedHookJobs.length} 个 Hook 作业`, `Restored and re-queued ${(res && res.restored) ?? dismissedHookJobs.length} hook job(s)`),
          detail: '',
        };
        await refreshAll();
      } catch (err) {
        restoreBtn.disabled = false;
        state.notice = { tone: 'err', title: tr('找回 Hook 作业失败', 'Failed to restore hook jobs'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  }
  body.querySelectorAll('[data-retry-hook-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/hook-jobs/retry', { body: { id: btn.dataset.retryHookId } });
        state.notice = { tone: 'ok', title: tr(`已重新入队 ${(res && res.retried) ?? 1} 个 Hook 作业`, `Re-queued ${(res && res.retried) ?? 1} hook job(s)`), detail: btn.dataset.retryHookId };
        await refreshAll();
      } catch (err) {
        btn.disabled = false;
        state.notice = { tone: 'err', title: tr('重试 Hook 作业失败', 'Failed to retry hook job'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  });
  const retryBtn = $('btn-retry-hooks');
  if (retryBtn) {
    retryBtn.addEventListener('click', async () => {
      retryBtn.disabled = true;
      try {
        const res = await api('POST', '/api/v1/hook-jobs/retry', { body: {} });
        state.notice = {
          tone: 'ok',
          title: tr(`已重新入队 ${(res && res.retried) ?? failedHookJobs.length} 个失败的 Hook 作业`, `Re-queued ${(res && res.retried) ?? failedHookJobs.length} failed hook job(s)`),
          detail: '',
        };
        await refreshAll();
      } catch (err) {
        retryBtn.disabled = false;
        state.notice = { tone: 'err', title: tr('重试 Hook 作业失败', 'Failed to retry hook jobs'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  }
}
