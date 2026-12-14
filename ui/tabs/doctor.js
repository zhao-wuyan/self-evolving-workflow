function buildProjectSkillEvolvePrompt() {
  if (state.lang === 'en') {
    return [
      'Run /workflow-evolve to review recent project history, reminders, and signals for confirmed Skill or workflow improvements.',
      '',
      'Guardrails:',
      '- Present the assessment and proposed strategy first, and wait for my explicit approval before modifying any Skill files.',
    ].join('\n');
  }
  return [
    '请运行 /workflow-evolve 对当前项目做一轮 Skill 自我演进评估。',
    '',
    '约束：',
    '- 请先基于最新证据输出评估结论与演进方案，等我明确批准后再修改任何 Skill 文件。',
  ].join('\n');
}

function doctorBoolPill(ok, yesText = tr('已就绪', 'Ready'), noText = tr('未启用', 'Off')) {
  return `<span class="pill ${ok ? '' : 'warn'}" style="${ok ? 'color:var(--ok);' : ''}">${ok ? yesText : noText}</span>`;
}

function buildSkillConsolidatePrompt() {
  const entry = (state.skillLearnings && state.skillLearnings.entry) || '';
  if (state.lang === 'en') {
    return [
      `Use the ew-skill-design skill to consolidate inline learnings in \`${entry}\`.`,
      '',
      'Guardrails:',
      '- Inspect live learnings and the target Skill package first, then wait for my confirmation before editing.',
    ].join('\n');
  }
  return [
    `请按 ew-skill-design 技能整合 \`${entry}\` 中的内联学习条目。`,
    '',
    '约束：',
    '- 请先查看目标 Skill 与学习条目现状并给出整合方案，等我确认后再落盘修改。',
  ].join('\n');
}

function buildSkillValFixPrompt() {
  if (state.lang === 'en') {
    return [
      'Use the ew-skill-design skill to inspect and fix Skill validation failures in this workspace.',
      '',
      'Guardrails:',
      '- Run live Skill validation first and wait for my confirmation before modifying any Skill files.',
    ].join('\n');
  }
  return [
    '请按 ew-skill-design 技能排查并修复当前项目的 Skill 校验失败项。',
    '',
    '约束：',
    '- 请先运行实时校验确认失败原因并给出修复方案，等我确认后再修改任何 Skill 文件。',
  ].join('\n');
}

function buildSkillMergeConflictPrompt() {
  const pTarget = getPrimarySkillTarget(state.skillStatus);
  const modNames = (Array.isArray(pTarget && pTarget.skills) ? pTarget.skills : [])
    .filter((sk) => sk && sk.status === 'locally_modified')
    .map((sk) => sk.name);
  const preservedNames = Array.isArray(state.skillUpdateResult && state.skillUpdateResult.preserved)
    ? state.skillUpdateResult.preserved
    : [];
  const conflictNames = Array.from(new Set([...preservedNames, ...modNames]));
  if (state.lang === 'en') {
    return [
      `Use the ew-skill-design skill to resolve Skill update conflicts for: ${conflictNames.join(', ') || 'locally modified skills'}.`,
      '',
      'Guardrails:',
      '- Inspect live diffs between local customizations and upstream versions first, and wait for my confirmation before modifying `.evolve/skills/`.',
    ].join('\n');
  }
  return [
    `请按 ew-skill-design 技能处理项目 Skill 更新冲突：${conflictNames.join('、') || '本地已修改 Skill'}。`,
    '',
    '约束：',
    '- 请先对比本地定制与上游版本差异并给出合并方案，等我确认后再修改 `.evolve/skills/`。',
  ].join('\n');
}

function renderDoctorSkillsSection() {
  const skStatus = state.skillStatus;
  const skLinks = state.skillLinks;
  const skVal = state.skillValidate;
  const skLearn = state.skillLearnings;
  const primaryTarget = getPrimarySkillTarget(skStatus);
    const skillList = (primaryTarget && Array.isArray(primaryTarget.skills)) ? primaryTarget.skills : [];
    const linkEntries = skLinks && Array.isArray(skLinks.links)
      ? skLinks.links
      : (skLinks && Array.isArray(skLinks.entries) ? skLinks.entries : []);
    const linkWarnings = (skLinks && Array.isArray(skLinks.warnings)) ? skLinks.warnings : [];
    const byHost = new Map();
    for (const item of linkEntries) {
      const h = item.host || 'unknown';
      if (!byHost.has(h)) byHost.set(h, { ok: 0, missing: 0, broken: 0, conflict: 0, total: 0 });
      const bucket = byHost.get(h);
      bucket.total += 1;
      const stKey = String(item.status || '').toLowerCase();
      if (stKey === 'ok' || stKey === 'linked' || stKey === 'up_to_date') bucket.ok += 1;
      else if (stKey === 'missing') bucket.missing += 1;
      else if (stKey === 'conflict') bucket.conflict += 1;
      else bucket.broken += 1;
    }
    const busyVal = state.runningKey === 'skill-validate';
    const busyLinkApply = state.runningKey === 'skill-link-apply';
    const busyUpdate = state.runningKey === 'skill-update';
    const locallyModifiedSkills = skillList.filter((sk) => sk.status === 'locally_modified');
    const outdatedSkills = skillList.filter((sk) => sk.status === 'outdated' || sk.status === 'not_installed');
    const failedVals = Array.isArray(skVal && skVal.failedResults)
      ? skVal.failedResults
      : ((skVal && Array.isArray(skVal.results)) ? skVal.results.filter((r) => !r.ok) : []);
    const dirtyCmds = Array.isArray(skVal && skVal.dirtyCommands)
      ? skVal.dirtyCommands
      : ((skVal && Array.isArray(skVal.results)) ? skVal.results.filter((r) => r.result && r.result.working_tree_dirty).map((r) => r.command) : []);
    const skillEvolveBtnHtml = renderSkillActionButton({
      id: 'doctor-skill-evolve',
      label: tr('Skill 演进', 'Evolve'),
      tip: tr('拉起 Agent 按 /workflow-evolve 收集运行历史与信号并评估 Skill 改进方案', 'Launch Agent to run /workflow-evolve across recent run history and signals'),
    });
    const skillValFixBtnHtml = failedVals.length ? renderSkillActionButton({
      id: 'doctor-skill-val-fix',
      label: tr('修复校验', 'Fix'),
      badge: failedVals.length,
      badgeTone: 'err',
      tip: tr('拉起 Agent 按 ew-skill-design 修复失败的 Skill 契约与链接', 'Launch Agent to repair failed skill contracts via ew-skill-design'),
    }) : '';
    const skillMergeConflictBtnHtml = renderSkillActionButton({
      id: 'doctor-skill-merge-conflict',
      label: tr('Agent 合并冲突', 'Merge w/ Agent'),
      tip: tr('拉起 Agent 按 ew-skill-design 对比本地改动与内置新版，安全合并冲突后重新校验', 'Launch Agent via ew-skill-design to compare local edits with bundled skills and merge safely'),
    });
    const updateBtnLabel = busyUpdate
      ? tr('更新中…', 'Updating…')
      : (outdatedSkills.length > 0
        ? tr(`更新 Skill (${outdatedSkills.length})`, `Update (${outdatedSkills.length})`)
        : tr('更新 Skill', 'Update Skills'));
    const updateBtnTip = locallyModifiedSkills.length > 0
      ? tr(
          `运行 evolve skill update 同步更新内置 Skill 包并刷新宿主链接（当前检测到 ${locallyModifiedSkills.length} 个本地修改项，点击后将先弹出冲突确认，不会静默覆盖）`,
          `Run evolve skill update to upgrade bundled Skills and refresh links (${locallyModifiedSkills.length} locally modified skill(s) detected; will prompt before overwriting)`,
        )
      : tr(
          '运行 evolve skill update 同步更新项目内已安装的内置 Skill 包并自动刷新宿主链接（若存在本地修改冲突会自动跳过并提示）',
          'Run evolve skill update to upgrade bundled project Skills and refresh host links (preserves locally modified skills and reports conflicts)',
        );
    const updRes = state.skillUpdateResult;
    const updPreserved = Array.isArray(updRes && updRes.preserved) ? updRes.preserved : [];
    const updWarnings = Array.isArray(updRes && updRes.warnings) ? updRes.warnings : [];
    const preflightConflictHtml = (state.skillUpdateConfirm && locallyModifiedSkills.length > 0)
      ? `<div class="skill-conflict-box" id="skill-update-confirm-box">
          <div class="skill-conflict-title">${tr(`检测到 ${locallyModifiedSkills.length} 个 Skill 存在本地修改，更新可能冲突`, `${locallyModifiedSkills.length} locally modified skill(s) may conflict with update`)}</div>
          <div class="chip-bar">${locallyModifiedSkills.map((sk) => `<span class="pill warn mono">${escapeHtml(sk.name)}</span>`).join('')}</div>
          <div class="muted">${tr('「安全更新」会保留本地修改并仅更新无冲突 Skill；若需融合本地改动与上游新版建议交给 Agent 合并；「强制覆盖」将丢弃本地修改。', 'Safe Update skips locally modified skills and upgrades the rest; use Agent Merge to combine local edits with upstream; Force Overwrite discards local edits.')}</div>
          <div class="field-row" style="justify-content:flex-end;flex-wrap:wrap;">
            <button class="btn sm ghost" type="button" id="btn-skill-update-cancel" ${busyUpdate ? 'disabled' : ''}>${tr('取消', 'Cancel')}</button>
            ${skillMergeConflictBtnHtml}
            <button class="btn sm danger" type="button" id="btn-skill-update-force" ${busyUpdate ? 'disabled' : ''} data-tip="${tr('追加 --force 强制用 CLI 内置版本覆盖所有本地修改', 'Pass --force to overwrite all locally modified skills with bundled versions')}">${tr('强制覆盖全部', 'Force Overwrite')}</button>
            <button class="btn sm primary" type="button" id="btn-skill-update-safe" ${busyUpdate ? 'disabled' : ''}>${tr('安全更新（跳过冲突）', 'Safe Update')}</button>
          </div>
        </div>`
      : '';
    const postUpdateConflictHtml = (updRes && (updPreserved.length > 0 || updWarnings.length > 0))
      ? `<div class="skill-conflict-box" id="skill-update-conflict-box">
          <div class="skill-conflict-title">${tr(
            `更新已保护 ${updPreserved.length} 个冲突/本地修改 Skill（升级 ${(updRes.upgraded || []).length} · 新增 ${(updRes.installed || []).length}）`,
            `Preserved ${updPreserved.length} conflicted/modified skill(s) (upgraded ${(updRes.upgraded || []).length} · installed ${(updRes.installed || []).length})`,
          )}</div>
          ${updPreserved.length ? `<div class="chip-bar">${updPreserved.map((name) => `<span class="pill warn mono">${escapeHtml(name)}</span>`).join('')}</div>` : ''}
          ${updWarnings.length ? `<div class="muted" style="font-size:11px;">${updWarnings.slice(0, 6).map((w) => `• ${escapeHtml(w)}`).join('<br/>')}</div>` : ''}
          <div class="field-row" style="justify-content:flex-end;flex-wrap:wrap;">
            <button class="btn sm ghost" type="button" id="btn-skill-update-result-close">${tr('关闭', 'Dismiss')}</button>
            ${skillMergeConflictBtnHtml}
            ${updPreserved.length ? `<button class="btn sm danger" type="button" id="btn-skill-update-force-retry" ${busyUpdate ? 'disabled' : ''} data-tip="${tr('用 --force 强制覆盖被保留的本地修改项，丢弃本地差异', 'Re-run with --force to overwrite preserved local edits')}">${tr('强制覆盖保留项', 'Force Overwrite')}</button>` : ''}
          </div>
        </div>`
      : '';

    const skillMods = {
      skillAssets: {
        id: 'skillAssets',
        titleHtml: `${tr('已安装 Skill 资产', 'Installed Skills')} ${helpIcon(tr('读取 evolve skill status（带文件指纹缓存），展示已安装的 Skill 包版本与校验摘要；点击「更新 Skill」可同步升级内置包，点击「经验」可查看学习沉淀压力。', 'Reads evolve skill status (fingerprint-cached) to compare installed skills against the bundled CLI version.'))}`,
        badgeHtml: `${state.skillCachedFlags.status ? `<span class="pill pill-meta">${tr('已缓存', 'Cached')}</span>` : ''}${skStatus && skStatus.bundle_version ? `<span class="pill pill-meta">v${escapeHtml(skStatus.bundle_version)}</span>` : ''}`,
        controlsHtml: `${skillEvolveBtnHtml}<button class="btn sm" type="button" id="btn-skill-update" ${busyUpdate || state.skillLoading ? 'disabled' : ''} data-tip="${escapeHtml(updateBtnTip)}">${escapeHtml(updateBtnLabel)}</button><button class="btn sm" type="button" id="btn-skill-refresh" ${state.skillLoading || busyUpdate ? 'disabled' : ''} data-tip="${tr('忽略本地指纹缓存，重新扫描 Skill 安装、链接与校验状态', 'Bypass local cache and rescan Skill install, link, and validation status')}">${state.skillLoading ? tr('刷新中…', 'Refreshing…') : tr('强制刷新', 'Force Refresh')}</button>`,
        bodyHtml: `
          ${primaryTarget && primaryTarget.summary ? `<div class="chip-bar">
            <span class="pill ok">${tr('最新', 'Up to date')} ${primaryTarget.summary.up_to_date ?? 0}</span>
            ${(primaryTarget.summary.outdated ?? 0) > 0 ? `<span class="pill warn">${tr('待更新', 'Outdated')} ${primaryTarget.summary.outdated}</span>` : ''}
            ${(primaryTarget.summary.locally_modified ?? 0) > 0 ? `<span class="pill warn">${tr('本地修改', 'Modified')} ${primaryTarget.summary.locally_modified}</span>` : ''}
            ${(primaryTarget.summary.retired ?? 0) > 0 ? `<span class="pill">${tr('已移除', 'Retired')} ${primaryTarget.summary.retired}</span>` : ''}
            ${(primaryTarget.summary.not_installed ?? 0) > 0 ? `<span class="pill">${tr('未安装', 'Not installed')} ${primaryTarget.summary.not_installed}</span>` : ''}
            ${primaryTarget.instructions_status ? `<span class="pill">AGENTS.md: ${escapeHtml(tStatus(primaryTarget.instructions_status))}</span>` : ''}
          </div>` : ''}
          ${preflightConflictHtml}
          ${postUpdateConflictHtml}
          ${skillList.length ? skillList.map((sk) => {
            const entryPath = `.evolve/skills/${sk.name}/SKILL.md`;
            const isLearnOpen = Boolean(skLearn && skLearn.entry === entryPath);
            const busyLearn = state.runningKey === `skill-learn:${entryPath}`;
            const stLabel = tStatus(sk.status || 'unknown');
            const instVer = sk.installed_version || '';
            const bndlVer = sk.bundle_version || '';
            const verText = (sk.status === 'outdated' && instVer && bndlVer && instVer !== bndlVer)
              ? `v${instVer} → v${bndlVer}`
              : `v${instVer || bndlVer || '-'}`;
            return `<div class="row-item skill-row">
              <div class="row-main">
                <div class="skill-row-id" data-tip="${escapeHtml(`${sk.name} · ${verText} · ${stLabel}`)}">
                  <span class="skill-row-name mono">${escapeHtml(sk.name)}</span>
                  <span class="skill-row-ver${sk.status === 'outdated' ? ' is-upgrade' : ''}">${escapeHtml(verText)}</span>
                </div>
                <div class="row-aside">
                  <span class="pill ${sk.status === 'up_to_date' ? 'ok skill-status-ok' : sk.status === 'outdated' || sk.status === 'locally_modified' ? 'warn' : ''}">${escapeHtml(stLabel)}</span>
                  <button class="btn sm ghost" type="button" data-open-file="${escapeHtml(entryPath)}">${tr('打开', 'Open')}</button>
                  <button class="btn sm ghost" type="button" data-skill-learnings="${escapeHtml(entryPath)}" ${busyLearn ? 'disabled' : ''}>${busyLearn ? tr('读取中…', 'Loading…') : (isLearnOpen ? tr('收起', 'Hide') : tr('经验', 'Learnings'))}</button>
                </div>
              </div>
              ${isLearnOpen ? `<div class="inline-form">
                ${skLearn.error ? `<div class="err-box">${escapeHtml(skLearn.error)}</div>` : skLearn.data ? `
                  <div class="chip-bar">
                    <span class="pill">${tr('总条目', 'Total')} ${skLearn.data.total ?? 0}</span>
                    <span class="pill">${tr('内联', 'Inline')} ${skLearn.data.inline ?? 0}</span>
                    <span class="pill">${tr('观测运行', 'Observed runs')} ${skLearn.data.observed_runs ?? 0}</span>
                    <span class="pill ${skLearn.data.consolidate_recommended ? 'warn' : 'ok'}">${skLearn.data.consolidate_recommended ? tr('建议整合', 'Consolidate') : tr('健康', 'Healthy')}</span>
                    ${skLearn.data.consolidate_recommended ? renderSkillActionButton({
                      id: 'doctor-skill-consolidate',
                      label: tr('整合经验', 'Consolidate'),
                      tip: tr(`按 ew-skill-design 整合 ${sk.name} 中膨胀的内联学习条目并重新校验`, `Consolidate bloated inline learnings in ${sk.name} via ew-skill-design`),
                    }) : ''}
                  </div>
                  ${Array.isArray(skLearn.data.reasons) && skLearn.data.reasons.length ? `<div class="muted">${escapeHtml(skLearn.data.reasons.join('；'))}</div>` : ''}
                  ${Array.isArray(skLearn.data.learnings) && skLearn.data.learnings.length ? skLearn.data.learnings.slice(0, 8).map((lr) => `<div class="mono muted">• ${escapeHtml(lr.id || lr.title || JSON.stringify(lr).slice(0, 120))}</div>`).join('') : `<div class="muted">${tr('当前无内联学习条目', 'No inline learnings yet')}</div>`}
                ` : `<div class="muted">${tr('无数据', 'No data')}</div>`}
              </div>` : ''}
            </div>`;
          }).join('') : `<div class="muted">${tr('当前工作区未检测到 `.evolve/skills` 安装记录', 'No installed skills detected in `.evolve/skills`')}</div>`}`,
      },
      skillLinks: {
        id: 'skillLinks',
        titleHtml: `${tr('多宿主 Skill 链接健康', 'Host Skill Links')} ${helpIcon(tr('检查 .evolve/skills 到各 AI 宿主目录（codex / claude / agy / omp）的符号链接/Junction 状态。', 'Checks symlinks/junctions from .evolve/skills to each AI host directory.'))}`,
        badgeHtml: state.skillCachedFlags.links ? `<span class="pill pill-meta">${tr('已缓存', 'Cached')}</span>` : '',
        controlsHtml: `<button class="btn sm" type="button" id="btn-skill-link-apply" ${busyLinkApply ? 'disabled' : ''} data-tip="${tr('将 .evolve/skills 重新链接到各 AI 宿主目录，修复缺失或损坏链接', 'Re-link .evolve/skills into AI host directories to repair missing or broken links')}">${busyLinkApply ? tr('应用中…', 'Applying…') : tr('应用/修复链接', 'Apply Links')}</button>`,
        bodyHtml: `
          ${byHost.size ? Array.from(byHost.entries()).map(([hostName, stat]) => {
            const statLineFull = `${tr('正常', 'OK')}:${stat.ok} · ${tr('缺失', 'Missing')}:${stat.missing} · ${tr('损坏', 'Broken')}:${stat.broken} · ${tr('冲突', 'Conflict')}:${stat.conflict}`;
            const issueParts = [];
            if (stat.missing > 0) issueParts.push(`${tr('缺失', 'Miss')}:${stat.missing}`);
            if (stat.broken > 0) issueParts.push(`${tr('损坏', 'Brk')}:${stat.broken}`);
            if (stat.conflict > 0) issueParts.push(`${tr('冲突', 'Conf')}:${stat.conflict}`);
            const statLineShort = issueParts.length > 0 ? issueParts.join(' · ') : tr('全部正常', 'All OK');
            return `<div class="row-item host-link-row">
            <div class="row-main">
              <div class="host-link-id" data-tip="${escapeHtml(`${hostName} · ${statLineFull}`)}">
                <span class="host-link-name mono">${escapeHtml(hostName)}</span>
                <span class="host-link-stats host-link-stats-full mono">${escapeHtml(statLineFull)}</span>
                <span class="host-link-stats host-link-stats-short mono">${escapeHtml(statLineShort)}</span>
              </div>
              <div class="row-aside">
                <span class="pill ${stat.broken > 0 || stat.conflict > 0 ? 'err' : stat.missing > 0 ? 'warn' : 'ok'}">${stat.ok}/${stat.total}</span>
              </div>
            </div>
          </div>`;
          }).join('') : `<div class="muted">${tr('暂无宿主链接状态记录', 'No host link records found')}</div>`}
          ${linkWarnings.length ? `<div class="muted" style="font-size:11px;">${linkWarnings.map((w) => `• ${escapeHtml(w)}`).join('<br/>')}</div>` : ''}`,
      },
      skillValidate: {
        id: 'skillValidate',
        titleHtml: `${tr('Skill 契约校验', 'Skill Validation')} ${helpIcon(tr('运行 evolve skill validate --all --working-tree（worker 侧自动瘦身与指纹缓存），检查所有已提交 Skill 包的 frontmatter、必读链接与工作区脏状态。', 'Runs evolve skill validate --all --working-tree (slimmed & fingerprint-cached in worker).'))}`,
        badgeHtml: state.skillCachedFlags.validate ? `<span class="pill pill-meta">${tr('已缓存', 'Cached')}</span>` : '',
        controlsHtml: `${skillValFixBtnHtml}<button class="btn sm" type="button" id="btn-skill-validate" ${busyVal ? 'disabled' : ''} data-tip="${tr('执行 evolve skill validate 检查所有 Skill 契约与工作区漂移', 'Run evolve skill validate to verify Skill contracts and working-tree drift')}">${busyVal ? tr('校验中…', 'Validating…') : (skVal ? tr('重新校验', 'Re-validate') : tr('运行全量校验', 'Validate All'))}</button>`,
        bodyHtml: `${skVal ? `
          <div class="chip-bar">
            <span class="pill ${skVal.failed > 0 ? 'err' : 'ok'}">${tr('通过', 'Passed')} ${skVal.passed ?? 0} / ${skVal.total ?? 0}</span>
            ${skVal.failed > 0 ? `<span class="pill err">${tr('失败', 'Failed')} ${skVal.failed}</span>` : ''}
            ${dirtyCmds.length ? `<span class="pill warn">${tr('工作区未提交修改', 'Dirty working tree')} ${dirtyCmds.length}</span>` : ''}
          </div>
          ${failedVals.length ? failedVals.map((r) => `<div class="err-box">${escapeHtml(r.command)}: ${escapeHtml(r.error || 'validation failed')}</div>`).join('') : `<div class="muted">${tr('所有 Skill 契约校验通过', 'All skill contracts passed validation')}</div>`}
          ${dirtyCmds.length ? `<div class="muted mono" style="font-size:11px;">${tr('未提交变更 Skill', 'Modified skills')}: ${escapeHtml(dirtyCmds.join(', '))}</div>` : ''}
        ` : `<div class="muted">${tr('点击「运行全量校验」检查当前项目所有 Skill 契约与漂移状态', 'Click Validate All to check project skill contracts and drift')}</div>`}`,
      },
    };
    const skillBannerHtml = `${state.skillError ? `<div class="err-box">${escapeHtml(state.skillError)}</div>` : ''}${state.skillLoading && !skStatus ? `<div class="empty">${tr('正在读取项目 Skill 状态与宿主链接…', 'Loading project skills and host links…')}</div>` : ''}`;
    return { bannerHtml: skillBannerHtml, modDefs: skillMods };
}

function buildDoctorEnvMods(d, ctx) {
  const { st, storage, model, hooks, backlog, exporters } = ctx;
  const statusObj = st && typeof st === 'object' ? st : {};
  const wsPath = statusObj.workspace && statusObj.workspace.path ? statusObj.workspace.path : '';
  const caps = Array.isArray(statusObj.capabilities) ? statusObj.capabilities : [];
  const boolPill = doctorBoolPill;
  const busyModelSave = state.runningKey === 'kb-config';
  const busyProbe = state.runningKey === 'kb-doctor-llm';
  const probe = state.llmProbeResult;
  const featureList = getFeatureSupportList();
  const supportedFeatureCount = featureList.filter((f) => f.supported).length;
  const supportsBatchCompare = isFeatureSupported('harvestBatchCompare');

  const envMods = {};
    envMods.connection = {
      id: 'connection',
      titleHtml: tr('连接与界面设置', 'Connection & Preferences'),
      badgeHtml: '',
      controlsHtml: `<select id="ui-lang-select" class="select sm" style="width:112px;" aria-label="${tr('界面语言', 'Display language')}">
        <option value="auto" ${state.langPref === 'auto' ? 'selected' : ''}>${tr('跟随宿主', 'Follow Host')}</option>
        <option value="zh-CN" ${state.langPref === 'zh-CN' ? 'selected' : ''}>简体中文</option>
        <option value="en" ${state.langPref === 'en' ? 'selected' : ''}>English</option>
      </select>`,
      bodyHtml: `<div class="kv-list">
        <div class="kv-line">
          <span class="kv-key">${tr('运行模式', 'Runtime Mode')}</span>
          <span class="kv-val mono">${escapeHtml(window.evolveStudioHost && window.evolveStudioHost.mode === 'http' ? 'HTTP · LOOPBACK' : 'MCP APP · SEP-1865')}</span>
        </div>
        <div class="kv-line">
          <span class="kv-key">${tr('Evolve 版本', 'Evolve Version')}</span>
          <span class="kv-val mono">${escapeHtml(statusObj.version || '-')} (API v${statusObj.apiVersion ?? '?'})</span>
        </div>
        <div class="kv-line">
          <span class="kv-key">${tr('工作区路径', 'Workspace Path')}</span>
          <span class="kv-val mono" ${wsPath ? `data-tip="${escapeHtml(wsPath)}"` : ''}>${escapeHtml(wsPath || '-')}</span>
        </div>
        <div class="kv-line">
          <span class="kv-key">${tr('能力集', 'Capabilities')}</span>
          <span class="kv-val mono" ${caps.length ? `data-tip="${escapeHtml(caps.join(', '))}"` : ''}>${escapeHtml(caps.join(', ') || '-')}</span>
        </div>
        <div class="kv-line">
          <span class="kv-key">${tr('MD 预览', 'MD Preview')}</span>
          <span class="kv-val">
            <select id="ui-reader-mode-select" class="select sm" style="max-width:220px;" aria-label="${tr('MD 预览方式', 'MD preview mode')}" data-tip="${tr('切换知识库与会话报告的默认阅读方式。', 'Choose default Markdown preview surface.')}">
              <option value="modal" ${(state.readerMode || 'modal') === 'modal' ? 'selected' : ''}>${tr('内置阅读弹框（支持 Mermaid 与翻译）', 'Inline Reader Modal')}</option>
              <option value="editor" ${state.readerMode === 'editor' ? 'selected' : ''}>${tr('宿主宽屏标签页（不支持时自动回退）', 'Host Wide Tab (auto-fallback)')}</option>
            </select>
          </span>
        </div>
      </div>`,
    };
    envMods.features = {
      id: 'features',
      extraAttrs: 'id="doctor-feature-support-card"',
      titleHtml: `${tr('CLI 功能支持度', 'CLI Feature Support')} ${helpIcon(tr('插件会基于当前 Evolve CLI 的 capabilities 与版本号自动启用或隐藏高级特性，避免旧版后端静默失效。', 'Features are automatically enabled or hidden based on the connected Evolve CLI capabilities and version.'))}`,
      badgeHtml: `<span class="pill ${supportedFeatureCount === featureList.length ? 'ok' : 'warn'}">${supportedFeatureCount}/${featureList.length} ${tr('已启用', 'enabled')}</span>`,
      controlsHtml: '',
      bodyHtml: `${featureList.map((feat) => `<div class="row-item" data-tip="${escapeHtml(feat.desc)}">
        <div class="row-main">
          <div class="row-body">
            <span class="row-title">${escapeHtml(feat.label)}</span>
            ${!feat.supported ? `<div class="muted" style="font-size:11px;">${escapeHtml(feat.requirement)}</div>` : ''}
          </div>
          <div class="row-aside">
            <span class="pill ${feat.supported ? 'ok' : ''}">${feat.supported ? tr('已启用', 'Enabled') : tr('需升级 CLI', 'Upgrade CLI')}</span>
          </div>
        </div>
      </div>`).join('')}
      ${supportedFeatureCount < featureList.length ? `<div class="muted" style="font-size:11px;margin-top:4px;">${tr('升级本地 self-evolving-workflow CLI 后重载插件即可自动解锁以上未启用能力。', 'Upgrade your local self-evolving-workflow CLI and reload to unlock the remaining features automatically.')}</div>` : ''}`,
    };
    if (storage) {
      const storageItems = [
        {
          label: '.evolve',
          ready: Boolean(storage.hasEvolveDir),
          tip: tr(
            '作用：项目级 Evolve 运行目录，存放配置、本地数据库、Skill 与运行产物。\n判定：检测项目根目录是否存在 .evolve/ 目录。\n开启：运行 evolve init 或 evolve kb init（首次写入记忆时也会自动创建）。',
            'Role: Project-level Evolve runtime directory for config, local DBs, Skills, and run artifacts.\nCheck: Exists when .evolve/ is present at workspace root.\nEnable: Run `evolve init` or `evolve kb init` (also auto-created on first memory write).',
          ),
        },
        {
          label: 'Wiki',
          ready: Boolean(storage.hasWiki),
          tip: tr(
            '作用：受治理的正式知识库（Markdown 约束与参考文档），可提交进 Git 共享。\n判定：检测项目 wiki/ 目录及 Wiki 条目/索引是否已初始化。\n开启：运行 evolve kb init，或在「知识库」页点「+ 提议 Wiki」创建首条条目。',
            'Role: Governed formal knowledge base (Markdown constraints & references tracked in Git).\nCheck: Exists when project wiki/ entries or index are initialized.\nEnable: Run `evolve kb init` or click "+ Wiki" in the Knowledge tab.',
          ),
        },
        {
          label: tr('记忆库', 'Memory DB'),
          ready: Boolean(storage.hasMemoryDb),
          tip: tr(
            '作用：SQLite 情景记忆库，保存决策、根因修复及热/温/模糊/深层记忆。\n判定：检测 .evolve/memory.db（兼容旧路径 .agent-memory/memory.db）是否存在。\n开启：在「知识库」页点「+ 新建记忆」、运行 evolve kb add，或通过宿主 Hook 自动抽取生成。',
            'Role: SQLite episodic memory database for confirmed fixes, decisions, and tiered memories.\nCheck: Exists when .evolve/memory.db (or legacy .agent-memory/memory.db) exists.\nEnable: Click "+ Memory" in Knowledge tab, run `evolve kb add`, or enable host hooks.',
          ),
        },
        {
          label: tr('统计库', 'Telemetry DB'),
          ready: Boolean(storage.hasTelemetryDb),
          tip: tr(
            '作用：知识检索与使用遥测库，驱动「健康度」页的查询热点、零命中率与使用反馈统计。\n判定：检测 .evolve/telemetry.db 文件是否存在。\n开启：无需单独配置——执行一次 evolve search / evolve kb search / evolve kb feedback 或访问健康度分析后会自动创建。',
            'Role: Retrieval & usage telemetry store powering Health hotspots, zero-hit rate, and feedback metrics.\nCheck: Exists when .evolve/telemetry.db is present.\nEnable: Auto-created on first `evolve search`, `evolve kb search`, `evolve kb feedback`, or analytics query.',
          ),
        },
        {
          label: tr('代码图', 'CodeGraph'),
          ready: Boolean(storage.hasCodeGraph),
          tip: tr(
            '作用：本地 AST 符号与调用关系索引，支撑「代码图」页检索符号、调用链与影响面。\n判定：检测项目 .codegraph/codegraph.db 索引文件是否存在。\n开启：在「代码图」页点击同步/重建，或在终端运行 evolve code build（后续用 evolve code sync 增量更新）。',
            'Role: Local AST symbol & call-graph index powering the CodeGraph tab and impact analysis.\nCheck: Exists when .codegraph/codegraph.db is present.\nEnable: Build from the CodeGraph tab or run `evolve code build` (`evolve code sync` afterwards).',
          ),
        },
        {
          label: tr('工作流库', 'Workflow DB'),
          ready: Boolean(storage.hasWorkflowDb),
          tip: tr(
            '作用：Evolve 编排会话（Session / Run / 决策 / 产物）状态数据库，驱动「会话 → Evolve 会话」。\n判定：检测 .evolve/workflow.db 文件是否存在。\n开启：使用 /ew-orchestrate 或运行 evolve session create 创建首个工作流会话时自动创建。',
            'Role: State database for Evolve Sessions, Runs, decisions, and artifacts shown in the Sessions tab.\nCheck: Exists when .evolve/workflow.db is present.\nEnable: Auto-created when starting your first workflow via `/ew-orchestrate` or `evolve session create`.',
          ),
        },
      ];
      const storageModeTip = storage.mode === '.evolve'
        ? tr('当前存储模式：标准 .evolve/ 目录结构', 'Current storage mode: standard .evolve/ layout')
        : storage.mode === '.agent-memory'
          ? tr('当前存储模式：兼容旧版 .agent-memory/ 目录（可通过 evolve kb storage 迁移）', 'Current storage mode: legacy .agent-memory/ layout (migrate via `evolve kb storage`)')
          : tr('当前工作区尚未初始化 .evolve/ 目录，运行 evolve init 或 evolve kb init 即可初始化', 'Workspace not initialized yet; run `evolve init` or `evolve kb init`');
      envMods.storage = {
        id: 'storage',
        titleHtml: `${tr('存储状态', 'Storage')} ${helpIcon(tr('展示当前工作区 6 项本地持久化存储的就绪状态。悬停任意子项可查看其作用、文件检测依据与开启方式。', 'Shows readiness of the 6 local workspace stores. Hover any item for its role, file check, and how to enable it.'))}`,
        badgeHtml: `<span class="pill" data-tip="${escapeHtml(storageModeTip)}">${escapeHtml(storage.mode || 'evolve')}</span>`,
        controlsHtml: '',
        bodyHtml: `<div class="metrics">
          ${storageItems.map((it) => `<div class="row-item" tabindex="0" style="cursor:help;" data-tip="${escapeHtml(it.tip)}"><div class="card-head"><span>${escapeHtml(it.label)}</span>${boolPill(it.ready)}</div></div>`).join('')}
        </div>`,
      };
    }
    if (model) {
      envMods.model = {
        id: 'model',
        titleHtml: `${tr('外部模型配置', 'Extraction Model')} ${helpIcon(tr('用于记忆自动抽取与会话收尾提炼的 OpenAI 兼容接口；API Key 仅写入不回显，也可通过 AGENT_MEMORY_LLM_* 环境变量覆盖。', 'OpenAI-compatible endpoint used for memory extraction and session harvest. API Key is write-only and never echoed.'))}`,
        badgeHtml: boolPill(model.modelConfigured && model.apiKeyConfigured, tr('已配置', 'Configured'), tr('未配置', 'Unset')),
        controlsHtml: `<button class="btn sm" type="button" id="btn-llm-probe" ${busyProbe ? 'disabled' : ''} data-tip="${tr('向当前配置的外部模型接口发送一次轻量探测请求，验证可用性', 'Send a lightweight probe request to verify the configured LLM endpoint')}">${busyProbe ? tr('探测中…', 'Testing…') : tr('测试连通', 'Test')}</button><button class="btn sm" type="button" id="btn-model-form-toggle" data-tip="${tr('配置记忆抽取与会话收尾提炼使用的外部模型接口与参数', 'Configure the external LLM endpoint and parameters for extraction and harvest')}">${state.modelFormOpen ? tr('收起', 'Close') : tr('配置模型', 'Configure')}</button>`,
        bodyHtml: `<div class="kv-grid">
          <div class="kv-cell">
            <span class="muted" style="font-size:10.5px;">${tr('当前模型', 'Model')}</span>
            <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(model.model || tr('未设置', 'Not set'))}</span>
          </div>
          <div class="kv-cell">
            <span class="muted" style="font-size:10.5px;">API Key</span>
            <div><span class="pill ${model.apiKeyConfigured ? 'ok' : 'warn'}">${model.apiKeyConfigured ? tr('已配置（不回显）', 'Configured') : tr('未配置', 'Missing')}</span></div>
          </div>
          ${model.baseUrl ? `<div class="kv-cell full">
            <span class="muted" style="font-size:10.5px;">${tr('接口地址 Base URL', 'Base URL')}</span>
            <span class="mono" style="word-break:break-all;">${escapeHtml(model.baseUrl)}</span>
          </div>` : ''}
        </div>
        ${(model.reasoningEffort || model.temperature !== undefined || model.maxTokens !== undefined || model.timeoutMs !== undefined || (supportsBatchCompare && model.batchCompare !== undefined)) ? `<div class="chip-bar">
          ${model.reasoningEffort ? `<span class="pill">${tr('推理强度', 'effort')}: ${escapeHtml(model.reasoningEffort)}</span>` : ''}
          ${model.temperature !== undefined ? `<span class="pill">temp: ${model.temperature}</span>` : ''}
          ${model.maxTokens !== undefined ? `<span class="pill">max: ${model.maxTokens}</span>` : ''}
          ${model.timeoutMs !== undefined ? `<span class="pill">timeout: ${model.timeoutMs}ms</span>` : ''}
          ${supportsBatchCompare && model.batchCompare !== undefined ? `<span class="pill">${tr('批量查重', 'batch-compare')}: ${model.batchCompare ? tr('开', 'on') : tr('关', 'off')}</span>` : ''}
        </div>` : ''}
        ${probe ? `<div class="${probe.ok ? 'ctx-summary' : 'err-box'}">${probe.ok ? tr('✓ LLM 连通性测试通过（模型正常响应）', '✓ LLM probe succeeded') : `${tr('✕ LLM 连通性测试失败', '✕ LLM probe failed')}: ${escapeHtml(probe.error || tr('未知错误', 'Unknown error'))}`}</div>` : ''}
        ${state.modelFormOpen ? `<form id="doctor-model-form" class="inline-form">
          <div class="form-grid-2">
            <div class="form-field">
              <label class="field-label">${tr('配置作用域', 'Scope')}</label>
              <select class="select" name="scope">
                <option value="project">${tr('当前项目', 'Project')} (.evolve)</option>
                <option value="global">${tr('全局', 'Global')} (~/.evolve)</option>
              </select>
            </div>
            <div class="form-field">
              <label class="field-label">${tr('模型名称', 'Model')}</label>
              <input class="input mono" name="model" placeholder="${tr('如 gpt-4o-mini / deepseek-chat', 'e.g. gpt-4o-mini')}" value="${escapeHtml(model.model || '')}" />
            </div>
          </div>
          <div class="form-field">
            <label class="field-label">${tr('接口地址 Base URL（OpenAI 兼容）', 'Base URL (OpenAI-compatible)')}</label>
            <input class="input mono" name="baseUrl" placeholder="https://api.openai.com/v1" value="${escapeHtml(model.baseUrl || '')}" />
          </div>
          <div class="form-field">
            <label class="field-label">${tr('API Key（只写不回显；留空保持现有配置或环境变量）', 'API Key (write-only; leave blank to keep existing)')}</label>
            <input class="input mono" name="apiKey" type="password" autocomplete="off" placeholder="${tr('sk-...（留空不修改）', 'sk-... (leave blank to keep)')}" />
          </div>
          <details class="form-details" ${(model.reasoningEffort || model.temperature !== undefined || model.topP !== undefined || model.maxTokens !== undefined || model.timeoutMs !== undefined || model.batchCompare !== undefined) ? 'open' : ''}>
            <summary>${tr('高级参数（可选：推理强度、温度、超时、Token 上限、批量查重）', 'Advanced parameters (optional)')}</summary>
            <div class="form-details-body">
              <div class="form-grid-2">
                <div class="form-field">
                  <label class="field-label">${tr('推理强度', 'Reasoning Effort')}</label>
                  <select class="select" name="reasoningEffort">
                    <option value="">${tr('默认不覆盖', 'Default')}</option>
                    ${['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].map((ef) => `<option value="${ef}" ${model.reasoningEffort === ef ? 'selected' : ''}>${ef}</option>`).join('')}
                  </select>
                </div>
                <div class="form-field">
                  <label class="field-label">${tr('超时时间 (ms)', 'Timeout (ms)')}</label>
                  <input class="input mono" name="timeoutMs" type="number" step="1000" min="1000" max="3600000" placeholder="240000" value="${model.timeoutMs !== undefined ? escapeHtml(String(model.timeoutMs)) : ''}" />
                </div>
              </div>
              <div class="form-grid-3">
                <div class="form-field">
                  <label class="field-label">Temp (0-2)</label>
                  <input class="input mono" name="temperature" type="number" step="0.1" min="0" max="2" placeholder="${tr('可选', 'Opt.')}" value="${model.temperature !== undefined ? escapeHtml(String(model.temperature)) : ''}" />
                </div>
                <div class="form-field">
                  <label class="field-label">Top P (0-1)</label>
                  <input class="input mono" name="topP" type="number" step="0.05" min="0" max="1" placeholder="${tr('可选', 'Opt.')}" value="${model.topP !== undefined ? escapeHtml(String(model.topP)) : ''}" />
                </div>
                <div class="form-field">
                  <label class="field-label">Max Tokens</label>
                  <input class="input mono" name="maxTokens" type="number" min="1" max="1000000" placeholder="${tr('可选', 'Opt.')}" value="${model.maxTokens !== undefined ? escapeHtml(String(model.maxTokens)) : ''}" />
                </div>
              </div>
              ${supportsBatchCompare ? `<div class="form-field">
                <label class="field-label">${tr('收尾 Wiki 查重合并（小批 6 条 + 失败回退逐条）', 'Closeout Wiki Batch Compare (6/batch + single fallback)')}</label>
                <select class="select" name="batchCompare">
                  <option value="" ${model.batchCompare === undefined ? 'selected' : ''}>${tr('默认（关闭，逐条查重）', 'Default (off, single-item)')}</option>
                  <option value="true" ${model.batchCompare === true ? 'selected' : ''}>${tr('开启（小批合并查重）', 'Enabled (small-batch compare)')}</option>
                  <option value="false" ${model.batchCompare === false ? 'selected' : ''}>${tr('关闭（逐条查重）', 'Disabled (single-item compare)')}</option>
                </select>
              </div>` : ''}
            </div>
          </details>
          <div class="form-actions">
            <button class="btn sm danger" type="button" id="btn-model-clear" ${busyModelSave ? 'disabled' : ''} data-tip="${tr('清除当前作用域下的模型名称覆盖，回退默认或环境变量配置', 'Clear model override in this scope to fall back to default or env vars')}">${tr('清除模型配置', 'Clear Model')}</button>
            <div class="field-row">
              <button class="btn sm ghost" type="button" id="btn-model-cancel">${tr('取消', 'Cancel')}</button>
              <button class="btn sm primary" type="submit" ${busyModelSave ? 'disabled' : ''}>${busyModelSave ? tr('保存中…', 'Saving…') : tr('保存配置', 'Save')}</button>
            </div>
          </div>
        </form>` : ''}`,
      };
    }
    if (hooks.length) {
      envMods.hooks = {
        id: 'hooks',
        titleHtml: `${tr('宿主 Hooks 配置', 'Host Hooks')} ${helpIcon(tr('启停单个宿主时自动保留同作用域下已启用的其他宿主，不会误覆盖。', 'Toggling a single host preserves other enabled hosts in the same scope.'))}`,
        badgeHtml: `<span class="pill">${hooks.length} ${tr('个宿主', 'hosts')}</span>`,
        controlsHtml: '',
        bodyHtml: hooks.map((hk) => {
          const scopes = Array.isArray(hk.scopes) ? hk.scopes : [];
          const proj = scopes.find((sc) => sc.scope === 'project');
          const usr = scopes.find((sc) => sc.scope === 'user');
          const projEnabled = Boolean(proj && ((proj.stop && proj.stop.count > 0) || (proj.session_start && proj.session_start.count > 0)));
          const usrEnabled = Boolean(usr && ((usr.stop && usr.stop.count > 0) || (usr.session_start && usr.session_start.count > 0)));
          return `<div class="row-item hooks-row">
            <div class="row-main">
              <div class="row-body">
                <strong class="row-title mono">${escapeHtml(hk.host)}</strong>
                <div class="muted mono">${tr('项目', 'Project')}: ${proj ? `stop:${proj.stop ? proj.stop.count : 0} start:${proj.session_start ? proj.session_start.count : 0}` : 'n/a'} · ${tr('用户', 'User')}: ${usr ? `stop:${usr.stop ? usr.stop.count : 0} start:${usr.session_start ? usr.session_start.count : 0}` : 'n/a'}${hk.duplicate_hooks ? ` · ${tr('存在重复', 'Duplicate')}` : ''}</div>
              </div>
              <div class="row-aside">
                ${boolPill(hk.configuration_current, tr('最新', 'Active'), hk.duplicate_hooks ? tr('重复', 'Duplicate') : tr('未启用', 'Off'))}
                <button class="btn sm ${projEnabled ? 'danger' : ''}" type="button" data-hook-host="${escapeHtml(hk.host)}" data-hook-scope="project" data-hook-enabled="${projEnabled ? '1' : '0'}" data-tip="${tr('为当前项目作用域安装或移除该宿主的 Evolve 生命周期 Hook', 'Install or remove Evolve lifecycle hooks for this host at project scope')}">${projEnabled ? tr('停用项目', 'Disable Proj') : tr('启用项目', 'Enable Proj')}</button>
                <button class="btn sm ${usrEnabled ? 'danger' : ''}" type="button" data-hook-host="${escapeHtml(hk.host)}" data-hook-scope="user" data-hook-enabled="${usrEnabled ? '1' : '0'}" data-tip="${tr('为用户全局作用域安装或移除该宿主的 Evolve 生命周期 Hook', 'Install or remove Evolve lifecycle hooks for this host at user scope')}">${usrEnabled ? tr('停用用户', 'Disable User') : tr('启用用户', 'Enable User')}</button>
              </div>
            </div>
          </div>`;
        }).join(''),
      };
    }
    if (backlog) {
      envMods.backlog = {
        id: 'backlog',
        titleHtml: tr('待办积压', 'Backlog'),
        badgeHtml: '',
        controlsHtml: '',
        bodyHtml: `<div class="metrics">
          <div class="metric"><div class="metric-label">${tr('未提炼会话', 'Unharvested')}</div><div class="metric-val">${backlog.unharvestedSessions ?? 0}</div></div>
          <div class="metric"><div class="metric-label">${tr('待处理收尾', 'Pending Closeouts')}</div><div class="metric-val">${backlog.pendingCloseouts ?? 0}</div></div>
          <div class="metric"><div class="metric-label">${tr('开放提醒', 'Open Reminders')}</div><div class="metric-val">${backlog.openReminders ?? 0}</div></div>
          <div class="metric"><div class="metric-label">${tr('Hook 队列 / 失败', 'Hook Queue / Failed')}</div><div class="metric-val">${backlog.pendingHookJobs ?? 0} / ${backlog.failedHookJobs ?? 0}${backlog.dismissedHookJobs ? ` (${tr(`已忽略 ${backlog.dismissedHookJobs}`, `${backlog.dismissedHookJobs} dismissed`)})` : ''}</div></div>
        </div>`,
      };
    }
    if (exporters.length) {
      envMods.exporters = {
        id: 'exporters',
        titleHtml: tr('可用导出适配器', 'Exporters'),
        badgeHtml: `<span class="pill">${exporters.length}</span>`,
        controlsHtml: `<button class="btn sm ghost" type="button" id="btn-doctor-jump-export" data-tip="${tr('跳转到「健康度 → 知识导出」选择适配器并执行导出', 'Jump to Health → Knowledge Export to run an export')}">${tr('去导出', 'Export')}</button>`,
        bodyHtml: `<div class="chip-bar">${exporters.map((ex) => `<span class="pill">${escapeHtml(ex.name)}</span>`).join('')}</div>`,
      };
    }
    if (d) {
      envMods.rawJson = {
        id: 'rawJson',
        titleHtml: tr('原始诊断 JSON', 'Raw Doctor JSON'),
        badgeHtml: '<span class="pill">JSON</span>',
        controlsHtml: '',
        bodyHtml: `<pre class="code-preview">${escapeHtml(JSON.stringify(d, null, 2))}</pre>`,
      };
    }
    return envMods;
}

function renderDoctorTab(body, d, counts) {
  const st = state.status;
  const storage = (d && d.storage) || null;
  const model = (d && d.model) || null;
  const hooks = (d && Array.isArray(d.hooks)) ? d.hooks : [];
  const backlog = (d && d.backlog) || null;
  const exporters = (d && Array.isArray(d.exporters)) ? d.exporters : [];
  const docSec = state.doctorSection || 'env';

  const sectionPayload = docSec === 'skills'
    ? renderDoctorSkillsSection()
    : { bannerHtml: '', modDefs: buildDoctorEnvMods(d, { st, storage, model, hooks, backlog, exporters }) };
  const { visibleIds: visibleDoctorIds, html: doctorSectionsHtml } = renderReorderableModules(
    sectionPayload.modDefs,
    state.doctorLayout,
    {
      modAttr: 'doc-sec',
      toggleAttr: 'doc-toggle-sec',
      moveAttr: 'doc-move',
      dirAttr: 'doc-dir',
    },
  );
  const allDoctorCollapsed = visibleDoctorIds.length > 0
    && visibleDoctorIds.every((id) => Boolean(state.doctorLayout.collapsed && state.doctorLayout.collapsed[id]));

  body.innerHTML = `
    ${renderNoticeBanner()}
    <div class="toolbar-row">
      <div class="chip-bar" role="group" aria-label="${tr('配置视图切换', 'Settings sections')}">
        <button type="button" class="chip ${docSec === 'env' ? 'active' : ''}" data-doctor-section="env">${tr('环境与模型', 'Environment & Model')}</button>
        <button type="button" class="chip ${docSec === 'skills' ? 'active' : ''}" data-doctor-section="skills">${tr('Skill 治理', 'Skill Governance')}</button>
      </div>
      ${visibleDoctorIds.length >= 2 ? `<button class="btn sm ghost" type="button" id="btn-doctor-toggle-all" data-tip="${allDoctorCollapsed ? tr('展开当前显示的所有卡片模块', 'Expand all visible cards') : tr('收起当前显示的所有卡片模块，方便浏览下方内容', 'Collapse all visible cards')}">${allDoctorCollapsed ? tr('全部展开', 'Expand All') : tr('全部收起', 'Collapse All')}</button>` : ''}
    </div>
    ${sectionPayload.bannerHtml}
    ${doctorSectionsHtml}`;

  bindDoctorTabEvents(body, { visibleDoctorIds, hooks });
}

function bindDoctorTabEvents(body, ctx) {
  const { visibleDoctorIds, hooks } = ctx;
  bindNoticeClose();
  bindReorderableModules(body, visibleDoctorIds, state.doctorLayout, {
    modAttr: 'doc-sec',
    toggleAttr: 'doc-toggle-sec',
    moveAttr: 'doc-move',
    dirAttr: 'doc-dir',
    storageKey: 'doctorLayout',
    toggleAllBtnId: 'btn-doctor-toggle-all',
  });
  const langSel = $('ui-lang-select');
  if (langSel) {
    langSel.addEventListener('change', () => {
      void setUiLanguage(langSel.value);
    });
  }
  const readerModeSel = $('ui-reader-mode-select');
  if (readerModeSel) {
    readerModeSel.addEventListener('change', () => {
      void setReaderMode(readerModeSel.value);
    });
  }
  body.querySelectorAll('[data-doctor-section]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextSec = btn.dataset.doctorSection === 'skills' ? 'skills' : 'env';
      state.doctorSection = nextSec;
      renderBody();
      if (nextSec === 'skills') {
        void loadSkillGovernance(false);
      }
    });
  });
  body.querySelectorAll('[data-open-file]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      void openFileInOrca(btn.dataset.openFile);
    });
  });
  const jumpExportBtn = $('btn-doctor-jump-export');
  if (jumpExportBtn) {
    jumpExportBtn.addEventListener('click', async () => {
      if (state.telemetryLayout && state.telemetryLayout.collapsed && state.telemetryLayout.collapsed.export) {
        delete state.telemetryLayout.collapsed.export;
      }
      state.tab = 'telemetry';
      renderTabs();
      if (!state.tabDirty.telemetry && state.data.telemetry) {
        renderBody();
      } else if (typeof loadActiveTab === 'function') {
        await loadActiveTab({ force: Boolean(state.tabDirty.telemetry && state.data.telemetry) });
      }
      const exportCard = $('body') && $('body').querySelector('.cg-mod[data-tel-sec="export"]');
      if (exportCard && typeof exportCard.scrollIntoView === 'function') {
        exportCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }
  const toggleModelBtn = $('btn-model-form-toggle');
  if (toggleModelBtn) {
    toggleModelBtn.addEventListener('click', () => {
      state.modelFormOpen = !state.modelFormOpen;
      if (state.modelFormOpen && state.doctorLayout && state.doctorLayout.collapsed && state.doctorLayout.collapsed.model) {
        delete state.doctorLayout.collapsed.model;
      }
      renderBody();
    });
  }
  const cancelModelBtn = $('btn-model-cancel');
  if (cancelModelBtn) {
    cancelModelBtn.addEventListener('click', () => {
      state.modelFormOpen = false;
      renderBody();
    });
  }
  const probeBtn = $('btn-llm-probe');
  if (probeBtn) {
    probeBtn.addEventListener('click', async () => {
      state.runningKey = 'kb-doctor-llm';
      state.llmProbeResult = null;
      if (state.doctorLayout && state.doctorLayout.collapsed && state.doctorLayout.collapsed.model) {
        delete state.doctorLayout.collapsed.model;
      }
      renderBody();
      try {
        const { data } = await runCliJsonAction({ action: 'kb-doctor-llm' }, 60000);
        const probeRes = data && data.model && data.model.probe;
        state.llmProbeResult = probeRes
          ? { ok: Boolean(probeRes.ok), error: probeRes.error || '' }
          : { ok: false, error: tr('未返回探针结果（请确认模型已配置）', 'No probe result returned (check model config)') };
      } catch (err) {
        state.llmProbeResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        renderBody();
      }
    });
  }
  const modelForm = $('doctor-model-form');
  if (modelForm) {
    modelForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(modelForm);
      const scope = String(fd.get('scope') || 'project') === 'global' ? 'global' : 'project';
      const baseUrl = String(fd.get('baseUrl') || '').trim();
      const modelName = String(fd.get('model') || '').trim();
      const apiKey = String(fd.get('apiKey') || '').trim();
      const reasoningEffort = String(fd.get('reasoningEffort') || '').trim();
      const tempStr = String(fd.get('temperature') || '').trim();
      const maxTokStr = String(fd.get('maxTokens') || '').trim();
      const topPStr = String(fd.get('topP') || '').trim();
      const timeoutStr = String(fd.get('timeoutMs') || '').trim();
      const batchCompareStr = String(fd.get('batchCompare') || '').trim();
      const payload = {
        action: 'kb-config',
        scope,
        ...(baseUrl ? { baseUrl } : {}),
        ...(modelName ? { model: modelName } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(tempStr !== '' && Number.isFinite(Number(tempStr)) ? { temperature: Number(tempStr) } : {}),
        ...(maxTokStr !== '' && Number.isInteger(Number(maxTokStr)) ? { maxTokens: Number(maxTokStr) } : {}),
        ...(topPStr !== '' && Number.isFinite(Number(topPStr)) ? { topP: Number(topPStr) } : {}),
        ...(timeoutStr !== '' && Number.isInteger(Number(timeoutStr)) ? { timeoutMs: Number(timeoutStr) } : {}),
        ...(batchCompareStr === 'true' ? { batchCompare: true } : batchCompareStr === 'false' ? { batchCompare: false } : {}),
      };
      state.runningKey = 'kb-config';
      state.notice = null;
      renderBody();
      try {
        await runCliJsonAction(payload, 30000);
        state.modelFormOpen = false;
        state.llmProbeResult = null;
        state.runningKey = null;
        state.notice = { tone: 'ok', title: tr(`模型配置已保存 (${tScope(scope)})`, `Model config saved (${tScope(scope)})`), detail: modelName || baseUrl || tr('配置已更新', 'Config updated') };
        await refreshAll();
      } catch (err) {
        state.runningKey = null;
        state.notice = { tone: 'err', title: tr('保存模型配置失败', 'Failed to save model config'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      } finally {
        state.runningKey = null;
      }
    });
  }
  const clearModelBtn = $('btn-model-clear');
  if (clearModelBtn && modelForm) {
    clearModelBtn.addEventListener('click', async () => {
      const fd = new FormData(modelForm);
      const scope = String(fd.get('scope') || 'project') === 'global' ? 'global' : 'project';
      state.runningKey = 'kb-config';
      state.notice = null;
      renderBody();
      try {
        await runCliJsonAction({ action: 'kb-config', scope, clearModel: true }, 30000);
        state.modelFormOpen = false;
        state.llmProbeResult = null;
        state.runningKey = null;
        state.notice = { tone: 'ok', title: tr(`已清除 ${tScope(scope)} 模型配置`, `Cleared ${tScope(scope)} model config`), detail: '' };
        await refreshAll();
      } catch (err) {
        state.runningKey = null;
        state.notice = { tone: 'err', title: tr('清除模型配置失败', 'Failed to clear model config'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      } finally {
        state.runningKey = null;
      }
    });
  }
  const skRefreshBtn = $('btn-skill-refresh');
  if (skRefreshBtn) {
    skRefreshBtn.addEventListener('click', () => void loadSkillGovernance(true));
  }
  const runSkillUpdate = async (force) => {
    state.skillUpdateConfirm = false;
    state.runningKey = 'skill-update';
    state.notice = null;
    if (state.doctorLayout && state.doctorLayout.collapsed && state.doctorLayout.collapsed.skillAssets) {
      delete state.doctorLayout.collapsed.skillAssets;
    }
    renderBody();
    try {
      const { data } = await runCliJsonAction({ action: 'skill-update', scope: 'project', ...(force ? { force: true } : {}) }, 60000);
      const skData = (data && data.skills && typeof data.skills === 'object') ? data.skills : {};
      const upgraded = Array.isArray(skData.upgraded) ? skData.upgraded : [];
      const installed = Array.isArray(skData.installed) ? skData.installed : [];
      const kept = Array.isArray(skData.kept) ? skData.kept : [];
      const preserved = Array.isArray(skData.preserved) ? skData.preserved : [];
      const pruned = Array.isArray(skData.pruned) ? skData.pruned : [];
      const warnings = Array.isArray(data && data.warnings) ? data.warnings : [];
      if (preserved.length > 0 || warnings.length > 0) {
        state.skillUpdateResult = { upgraded, installed, kept, preserved, pruned, warnings, force: Boolean(force) };
        state.notice = {
          tone: 'warn',
          title: tr(
            `Skill 更新存在 ${preserved.length} 项本地冲突已保护跳过（升级 ${upgraded.length} · 新增 ${installed.length}）`,
            `Skill update preserved ${preserved.length} locally modified item(s) (upgraded ${upgraded.length}, installed ${installed.length})`,
          ),
          detail: warnings[0] || tr('请查看下方冲突提示，选择交给 Agent 合并或强制覆盖。', 'Inspect the conflict notice below to merge with Agent or force overwrite.'),
        };
      } else {
        state.skillUpdateResult = null;
        state.notice = {
          tone: 'ok',
          title: tr(
            `Skill 更新完成：升级 ${upgraded.length} · 新增 ${installed.length} · 保持最新 ${kept.length}${pruned.length ? ` · 清理 ${pruned.length}` : ''}`,
            `Skill update complete: ${upgraded.length} upgraded, ${installed.length} installed, ${kept.length} up to date${pruned.length ? `, ${pruned.length} pruned` : ''}`,
          ),
          detail: force ? tr('已按强制模式覆盖本地差异并刷新宿主链接。', 'Forced overwrite applied and host links refreshed.') : '',
        };
      }
      state.runningKey = null;
      await loadSkillGovernance(true);
    } catch (err) {
      state.runningKey = null;
      state.notice = { tone: 'err', title: tr('更新 Skill 失败', 'Skill update failed'), detail: err instanceof Error ? err.message : String(err) };
      renderBody();
    } finally {
      state.runningKey = null;
    }
  };
  const skUpdateBtn = $('btn-skill-update');
  if (skUpdateBtn) {
    skUpdateBtn.addEventListener('click', () => {
      const pTarget = getPrimarySkillTarget(state.skillStatus);
      const pSkills = Array.isArray(pTarget && pTarget.skills) ? pTarget.skills : [];
      const hasLocalMod = pSkills.some((sk) => sk && sk.status === 'locally_modified');
      if (hasLocalMod) {
        state.skillUpdateConfirm = true;
        if (state.doctorLayout && state.doctorLayout.collapsed && state.doctorLayout.collapsed.skillAssets) {
          delete state.doctorLayout.collapsed.skillAssets;
        }
        renderBody();
        return;
      }
      void runSkillUpdate(false);
    });
  }
  const skUpdateCancelBtn = $('btn-skill-update-cancel');
  if (skUpdateCancelBtn) {
    skUpdateCancelBtn.addEventListener('click', () => {
      state.skillUpdateConfirm = false;
      renderBody();
    });
  }
  const skUpdateSafeBtn = $('btn-skill-update-safe');
  if (skUpdateSafeBtn) {
    skUpdateSafeBtn.addEventListener('click', () => void runSkillUpdate(false));
  }
  const skUpdateForceBtn = $('btn-skill-update-force');
  if (skUpdateForceBtn) {
    skUpdateForceBtn.addEventListener('click', () => void runSkillUpdate(true));
  }
  const skUpdateForceRetryBtn = $('btn-skill-update-force-retry');
  if (skUpdateForceRetryBtn) {
    skUpdateForceRetryBtn.addEventListener('click', () => void runSkillUpdate(true));
  }
  const skUpdateResultCloseBtn = $('btn-skill-update-result-close');
  if (skUpdateResultCloseBtn) {
    skUpdateResultCloseBtn.addEventListener('click', () => {
      state.skillUpdateResult = null;
      renderBody();
    });
  }
  const skLinkApplyBtn = $('btn-skill-link-apply');
  if (skLinkApplyBtn) {
    skLinkApplyBtn.addEventListener('click', async () => {
      state.runningKey = 'skill-link-apply';
      state.notice = null;
      renderBody();
      try {
        await runCliJsonAction({ action: 'skill-link-apply' }, 45000);
        state.runningKey = null;
        state.notice = { tone: 'ok', title: tr('多宿主 Skill 链接已同步修复', 'Host skill links synced'), detail: '' };
        await loadSkillGovernance(true);
      } catch (err) {
        state.runningKey = null;
        state.notice = { tone: 'err', title: tr('应用 Skill 链接失败', 'Failed to apply skill links'), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      } finally {
        state.runningKey = null;
      }
    });
  }
  const skValBtn = $('btn-skill-validate');
  if (skValBtn) {
    skValBtn.addEventListener('click', async () => {
      const forceVal = Boolean(state.skillValidate);
      state.runningKey = 'skill-validate';
      state.notice = null;
      renderBody();
      try {
        const { raw, data } = await runCliJsonAction({ action: 'skill-validate', ...(forceVal ? { force: true } : {}) }, 60000);
        state.skillValidate = data;
        state.skillCachedFlags.validate = Boolean(raw && raw.cached);
        state.notice = {
          tone: data && data.failed > 0 ? 'err' : 'ok',
          title: tr(
            `Skill 契约校验完成：${(data && data.passed) ?? 0}/${(data && data.total) ?? 0} 通过${raw && raw.cached ? '（命中缓存）' : ''}`,
            `Skill validation complete: ${(data && data.passed) ?? 0}/${(data && data.total) ?? 0} passed${raw && raw.cached ? ' (cached)' : ''}`
          ),
          detail: '',
        };
      } catch (err) {
        state.notice = { tone: 'err', title: tr('Skill 契约校验失败', 'Skill validation failed'), detail: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        renderBody();
      }
    });
  }
  bindSkillActionButtons(body, {
    'doctor-skill-evolve': () => {
      openLaunchAgentModal({
        title: tr('Agent 执行 /workflow-evolve', 'Run /workflow-evolve w/ Agent'),
        scopeLabel: tr('项目 Skill 自我演进（/workflow-evolve）', 'Project Skill evolution (/workflow-evolve)'),
        prompt: buildProjectSkillEvolvePrompt(),
      });
    },
    'doctor-skill-consolidate': () => {
      const entry = (state.skillLearnings && state.skillLearnings.entry) || 'SKILL.md';
      openLaunchAgentModal({
        title: tr('Agent 整合 Skill 经验', 'Consolidate Skill Learnings w/ Agent'),
        scopeLabel: `${entry}（ew-skill-design）`,
        prompt: buildSkillConsolidatePrompt(),
      });
    },
    'doctor-skill-val-fix': () => {
      openLaunchAgentModal({
        title: tr('Agent 修复 Skill 契约校验', 'Fix Skill Validation w/ Agent'),
        scopeLabel: tr('Skill 契约校验失败项（ew-skill-design）', 'Failed skill validation checks (ew-skill-design)'),
        prompt: buildSkillValFixPrompt(),
      });
    },
    'doctor-skill-merge-conflict': () => {
      openLaunchAgentModal({
        title: tr('Agent 合并 Skill 更新冲突', 'Merge Skill Update Conflicts w/ Agent'),
        scopeLabel: tr('Skill 本地修改冲突合并（ew-skill-design）', 'Skill local-modification merge (ew-skill-design)'),
        prompt: buildSkillMergeConflictPrompt(),
      });
    },
  });

  body.querySelectorAll('[data-skill-learnings]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const entry = btn.dataset.skillLearnings;
      if (!entry) return;
      if (state.skillLearnings && state.skillLearnings.entry === entry) {
        state.skillLearnings = null;
        renderBody();
        return;
      }
      if (state.skillLearningsCache[entry]) {
        state.skillLearnings = state.skillLearningsCache[entry];
        renderBody();
        return;
      }
      state.runningKey = `skill-learn:${entry}`;
      renderBody();
      try {
        const { data } = await runCliJsonAction({ action: 'skill-learnings', entry }, 30000);
        const cached = { entry, data, error: null };
        state.skillLearningsCache[entry] = cached;
        state.skillLearnings = cached;
      } catch (err) {
        state.skillLearnings = { entry, data: null, error: err instanceof Error ? err.message : String(err) };
      } finally {
        state.runningKey = null;
        renderBody();
      }
    });
  });
  body.querySelectorAll('[data-hook-host]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const hostName = btn.dataset.hookHost;
      const scope = btn.dataset.hookScope === 'user' ? 'user' : 'project';
      const currentlyEnabled = btn.dataset.hookEnabled === '1';
      btn.disabled = true;
      try {
        const enabledInScope = hooks
          .filter((h) => {
            const sc = Array.isArray(h.scopes) ? h.scopes.find((s) => s.scope === scope) : null;
            return Boolean(sc && ((sc.stop && sc.stop.count > 0) || (sc.session_start && sc.session_start.count > 0)));
          })
          .map((h) => h.host);
        const nextList = currentlyEnabled
          ? enabledInScope.filter((h) => h !== hostName)
          : [...new Set([...enabledInScope, hostName])];
        const hostPayload = nextList.length ? nextList.join(',') : 'off';
        await api('POST', '/api/v1/hooks/configure', { body: { host: hostPayload, scope } });
        state.notice = { tone: 'ok', title: tr(`已更新 ${tScope(scope)} Hook 配置`, `Updated ${tScope(scope)} Hook config`), detail: nextList.length ? nextList.join(', ') : tr('off（已全部停用）', 'off (all disabled)') };
        await refreshAll();
      } catch (err) {
        state.notice = { tone: 'err', title: tr(`配置 ${hostName} Hook 失败`, `Failed to configure ${hostName} hook`), detail: err instanceof Error ? err.message : String(err) };
        renderBody();
      }
    });
  });
}
