let activityTickTimer = null;
let activityLockPollTimer = null;

function formatDurationMs(ms) {
  const sec = Math.max(0, Math.floor((ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function taskActionLabel(action) {
  const map = {
    'harvest-pending': ['批量提炼收尾队列', 'Batch Harvest Closeouts'],
    'harvest-session': ['提炼会话知识', 'Harvest Session'],
    'kb-doctor-llm': ['外部模型连通探测', 'LLM Connectivity Probe'],
    'kb-config': ['保存模型配置', 'Save Model Config'],
    'kb-consolidate': ['记忆聚簇整理', 'Consolidate Memories'],
    'kb-topics': ['加载动态主题', 'Load Memory Topics'],
    'kb/consolidate': ['记忆聚簇整理', 'Consolidate Memories'],
    'skill-status': ['检查 Skill 状态', 'Check Skill Status'],
    'skill-link-status': ['检查 Skill 宿主链接', 'Check Skill Links'],
    'skill-link-apply': ['同步修复 Skill 链接', 'Apply Skill Links'],
    'skill-validate': ['校验 Skill 契约', 'Validate Skills'],
    'skill-learnings': ['加载 Skill 沉淀经验', 'Load Skill Learnings'],
    'code/rebuild': ['更新代码图谱', 'Rebuild CodeGraph'],
    'sessions/host/sync': ['同步宿主对话历史', 'Sync Host History'],
    'sessions/host/harvest': ['提炼宿主会话', 'Harvest Host Session'],
    export: ['导出知识包', 'Export Knowledge'],
  };
  const pair = map[action];
  if (pair) return tr(pair[0], pair[1]);
  return String(action || tr('后台任务', 'Background Task'));
}

function externalLockLabel(id) {
  if (id === 'closeout-worker') {
    return tr('后台知识收尾提炼进程', 'Background Closeout Worker');
  }
  if (id === 'memory-hook-worker') {
    return tr('宿主 Hook 记忆提取进程', 'Host Hook Memory Worker');
  }
  return String(id || 'worker');
}

function isLlmTask(action) {
  return action === 'harvest-pending' || action === 'harvest-session' || action === 'kb-doctor-llm' || action === 'kb-consolidate' || action === 'kb/consolidate' || action === 'sessions/host/harvest';
}

function getActiveCloseoutJobs() {
  const triage = state.data && state.data.triage;
  const jobs = (triage && Array.isArray(triage.closeoutJobs)) ? triage.closeoutJobs : [];
  return jobs.filter((j) => j && !isJobDone(j));
}

function getActiveTaskSummary() {
  const tasks = Array.isArray(state.activity.tasks) ? state.activity.tasks : [];
  const rawLocks = Array.isArray(state.activity.externalLocks) ? state.activity.externalLocks : [];
  const runningTasks = tasks.filter((t) => t.status === 'running');
  const runningHarvestTask = runningTasks.find((t) => t.action === 'harvest-pending' || t.action === 'harvest-session');
  const runningPids = new Set(runningTasks.map((t) => t.pid).filter((p) => typeof p === 'number'));

  // Deduplicate locks owned by a currently running panel-triggered task
  const attachedLockByTaskId = new Map();
  const locks = [];
  for (const lk of rawLocks) {
    const ownedByPid = typeof lk.pid === 'number' && runningPids.has(lk.pid);
    const ownedByHarvest = lk.id === 'closeout-worker' && Boolean(runningHarvestTask);
    if (ownedByPid) {
      const owner = runningTasks.find((t) => t.pid === lk.pid);
      if (owner) attachedLockByTaskId.set(owner.id, lk);
      continue;
    }
    if (ownedByHarvest && runningHarvestTask) {
      attachedLockByTaskId.set(runningHarvestTask.id, lk);
      continue;
    }
    locks.push(lk);
  }

  const aliveLocks = locks.filter((l) => l.alive);
  const failedRecent = tasks.filter((t) => t.status === 'error').length;
  let earliestStart = null;
  for (const t of runningTasks) {
    if (earliestStart === null || t.startedAt < earliestStart) earliestStart = t.startedAt;
  }
  for (const l of aliveLocks) {
    if (earliestStart === null || l.startedAt < earliestStart) earliestStart = l.startedAt;
  }
  return {
    tasks,
    locks,
    attachedLockByTaskId,
    runningCount: runningTasks.length + aliveLocks.length,
    runningTasks,
    aliveLocks,
    failedRecent,
    earliestStart,
  };
}

function syncActivityTimers() {
  const { runningCount, aliveLocks } = getActiveTaskSummary();
  if (runningCount > 0) {
    if (!activityTickTimer) {
      activityTickTimer = setInterval(() => {
        renderActivityButton();
        if (state.activity.open) renderActivityDrawer();
      }, 1000);
    }
  } else if (activityTickTimer) {
    clearInterval(activityTickTimer);
    activityTickTimer = null;
  }

  if (state.activity.open && (aliveLocks.length > 0 || runningCount > 0)) {
    if (!activityLockPollTimer) {
      activityLockPollTimer = setInterval(() => {
        if (!state.activity.open) {
          clearInterval(activityLockPollTimer);
          activityLockPollTimer = null;
          return;
        }
        void loadActivityTasks();
      }, 4000);
    }
  } else if (activityLockPollTimer) {
    clearInterval(activityLockPollTimer);
    activityLockPollTimer = null;
  }
}

function renderActivityButton() {
  const btn = $('btn-activity');
  if (!btn) return;
  const { runningCount, earliestStart, failedRecent, tasks } = getActiveTaskSummary();
  btn.classList.toggle('running', runningCount > 0);
  if (runningCount > 0) {
    const elapsed = earliestStart ? formatDurationMs(Date.now() - earliestStart) : '0s';
    btn.innerHTML = `<span class="activity-dot running"></span><span>${tr('运行中', 'Running')} · ${elapsed}</span>`;
    btn.dataset.tip = tr(
      `当前有 ${runningCount} 个后台任务正在运行，点击展开查看执行上下文与实时日志`,
      `${runningCount} background task(s) running — click to view context & live logs`,
    );
  } else {
    const dotCls = failedRecent > 0 ? 'err' : '';
    const countBadge = tasks.length > 0 ? `<span class="activity-count">${tasks.length}</span>` : '';
    btn.innerHTML = `${dotCls ? `<span class="activity-dot ${dotCls}"></span>` : ''}<span>${tr('任务', 'Tasks')}</span>${countBadge}`;
    btn.dataset.tip = tr(
      '查看后台任务执行进度、模型上下文、外部锁状态与输出日志',
      'Inspect background task progress, model context, locks & logs',
    );
  }
}

function renderActivityDrawer() {
  const list = $('activity-list');
  if (!list) return;
  const { tasks, locks, attachedLockByTaskId } = getActiveTaskSummary();
  const modelCtx = state.activity.modelContext || (state.data && state.data.doctor && state.data.doctor.model) || null;
  const closeoutJobs = getActiveCloseoutJobs();
  const now = Date.now();
  const CHEVRON_SVG = '<svg class="row-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 6 8 10 12 6"/></svg>';

  const modelBrief = modelCtx && modelCtx.model
    ? `${modelCtx.model}${modelCtx.reasoningEffort ? ` (${modelCtx.reasoningEffort})` : ''}`
    : '';
  const runningJobs = closeoutJobs.filter((j) => j.state === 'running');
  const activeJobs = runningJobs.length ? runningJobs : closeoutJobs;

  const renderContextRows = (action, attachedLock, task) => {
    const rows = [];
    if (isLlmTask(action) && modelCtx && (modelCtx.model || modelCtx.baseUrl)) {
      const mParts = [
        modelCtx.model || '',
        modelCtx.reasoningEffort ? `effort:${modelCtx.reasoningEffort}` : '',
        modelCtx.timeoutMs ? `timeout:${Math.round(modelCtx.timeoutMs / 1000)}s` : '',
      ].filter(Boolean).join(' · ');
      rows.push(`<div class="task-ctx-row">
        <span class="muted">${tr('模型', 'Model')}</span>
        <span class="mono" style="text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(mParts)}${modelCtx.baseUrl ? ` @ ${escapeHtml(modelCtx.baseUrl)}` : ''}</span>
      </div>`);
    }
    if ((action === 'harvest-pending' || action === 'harvest-session' || action === 'closeout-worker') && activeJobs.length) {
      const matched = task && task.action === 'harvest-session' && task.context
        ? activeJobs.filter((j) => `session=${j.session_id}` === task.context)
        : activeJobs;
      const targetList = matched.length ? matched : activeJobs;
      for (const j of targetList.slice(0, 3)) {
        rows.push(`<div class="task-ctx-row">
          <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(j.session_id || j.receipt_id)} · ${j.evidence_count ?? '?'} ${tr('条证据', 'msgs')} · ${tr('尝试', 'try')} ${j.attempts ?? 1}</span>
          ${j.session_id ? `<button class="btn sm ghost" type="button" data-act-jump-wf="${escapeHtml(j.session_id)}" data-tip="${tr('关闭抽屉并跳到该工作流会话，查看送审的步骤与产物上下文', 'Close drawer and inspect source workflow session context')}">${tr('看源会话', 'Source')}</button>` : ''}
        </div>`);
      }
    }
    if (attachedLock) {
      rows.push(`<div class="task-ctx-row">
        <span class="muted">${tr('进程锁', 'Lock')}</span>
        <span class="mono">PID ${attachedLock.pid ?? '?'} · ${escapeHtml(attachedLock.file)}</span>
      </div>`);
    }
    if (task && task.command) {
      rows.push(`<div class="mono muted" style="font-size:10.5px;word-break:break-all;">$ ${escapeHtml(task.command)}</div>`);
    }
    return rows.join('');
  };

  const locksHtml = locks.length
    ? `<div class="activity-section">
        <div class="cmd-group">${tr('外部后台进程', 'External Workers')}</div>
        ${locks.map((lk) => {
          const cardId = `lock:${lk.id}`;
          const expanded = state.activity.expandedId === cardId;
          const elapsed = formatDurationMs(now - lk.startedAt);
          const sub = [
            `PID ${lk.pid ?? '?'}`,
            lk.id === 'closeout-worker' && modelBrief ? modelBrief : '',
            lk.id === 'closeout-worker' && activeJobs[0] ? `${activeJobs[0].session_id} (${activeJobs[0].evidence_count ?? '?'} ${tr('条', 'msgs')})` : '',
          ].filter(Boolean).join(' · ');
          return `<div class="task-card ${lk.alive ? 'running' : ''} ${expanded ? 'expanded' : ''}">
            <div class="task-head" data-act-toggle="${cardId}">
              <div class="task-head-main">
                <div class="task-head-title">
                  <span class="activity-dot ${lk.alive ? 'running' : 'err'}"></span>
                  <span class="card-title">${escapeHtml(externalLockLabel(lk.id))}</span>
                </div>
                <div class="task-subline">${escapeHtml(sub)}</div>
              </div>
              <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                <span class="pill ${lk.alive ? 'warn' : 'err'}">${lk.alive ? elapsed : tr('锁残留', 'Stale')}</span>
                ${CHEVRON_SVG}
              </div>
            </div>
            ${expanded ? `<div class="task-detail">
              ${renderContextRows(lk.id, lk, null)}
              <div class="muted" style="font-size:11px;">${lk.alive
                ? tr('由外部 Hook 或终端进程持有，完成后队列会自动刷新。', 'Held by an external Hook or CLI process; refreshes when done.')
                : tr('锁文件残留但对应 PID 已退出，下次执行时会自动清理。', 'Stale lock file; Evolve will clean it up on next run.')}</div>
            </div>` : ''}
          </div>`;
        }).join('')}
      </div>`
    : '';

  const tasksHtml = tasks.length
    ? `<div class="activity-section">
        <div class="cmd-group">${tr('任务记录', 'Tasks')} (${tasks.length})</div>
        ${tasks.map((t) => {
          const expanded = state.activity.expandedId === t.id;
          const elapsed = formatDurationMs((t.finishedAt || now) - t.startedAt);
          const attachedLock = attachedLockByTaskId && attachedLockByTaskId.get(t.id);
          const statusCls = t.status === 'ok' ? 'ok' : t.status === 'running' ? 'warn' : t.status === 'error' ? 'err' : '';
          const statusTxt = t.status === 'ok'
            ? tr('完成', 'Done')
            : t.status === 'running'
              ? tr('运行中', 'Running')
              : t.status === 'cancelled'
                ? tr('已取消', 'Cancelled')
                : tr('失败', 'Failed');
          const subParts = [];
          if (t.context) subParts.push(t.context);
          else if ((t.action === 'harvest-pending') && activeJobs[0]) subParts.push(`${activeJobs[0].session_id} (${activeJobs[0].evidence_count ?? '?'}${tr('条', 'm')})`);
          if (isLlmTask(t.action) && modelBrief) subParts.push(modelBrief);
          if (attachedLock && attachedLock.pid) subParts.push(`PID ${attachedLock.pid}`);
          if (!subParts.length && t.command) subParts.push(t.command.replace(/\s+--root\s+\S+/, ''));
          const logText = Array.isArray(t.logs) && t.logs.length ? t.logs.slice(-30).join('\n') : '';
          return `<div class="task-card ${t.status === 'running' ? 'running' : ''} ${expanded ? 'expanded' : ''}">
            <div class="task-head" data-act-toggle="${escapeHtml(t.id)}">
              <div class="task-head-main">
                <div class="task-head-title">
                  ${t.status === 'running' ? '<span class="activity-dot running"></span>' : ''}
                  <span class="card-title">${escapeHtml(taskActionLabel(t.action))}</span>
                </div>
                <div class="task-subline">${escapeHtml(subParts.join(' · '))}</div>
              </div>
              <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
                <span class="muted mono" style="font-size:10.5px;">${elapsed}</span>
                <span class="pill ${statusCls}">${statusTxt}</span>
                ${t.status === 'running' && t.cancellable ? `<button class="btn sm danger" type="button" data-cancel-task="${escapeHtml(t.id)}" data-tip="${tr('中止该正在运行的后台任务', 'Cancel this running task')}">${tr('中止', 'Cancel')}</button>` : ''}
                ${CHEVRON_SVG}
              </div>
            </div>
            ${expanded ? `<div class="task-detail">
              ${renderContextRows(t.action, attachedLock, t)}
              ${t.error ? `<div class="err-box">${escapeHtml(t.error)}</div>` : ''}
              ${logText
                ? `<pre class="code-preview task-log">${escapeHtml(logText)}</pre>`
                : (t.status === 'running' ? `<div class="muted" style="font-size:10.5px;">${tr('CLI 为单次 JSON 输出，等待模型返回完整结果前无中间日志。', 'CLI emits JSON once finished; waiting for model response.')}</div>` : '')}
            </div>` : ''}
          </div>`;
        }).join('')}
      </div>`
    : '';

  if (!locksHtml && !tasksHtml) {
    list.innerHTML = `<div class="empty" style="margin:8px;">${tr('当前暂无后台任务。点「全部提炼」「测试连通」「重建代码图」后会在这里紧凑展示进度与上下文。', 'No background tasks yet. Trigger Harvest, Probe, Sync, or Rebuild to view progress & context here.')}</div>`;
    return;
  }

  list.innerHTML = `${locksHtml}${tasksHtml}`;
  list.querySelectorAll('[data-act-toggle]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      const id = el.dataset.actToggle;
      state.activity.expandedId = state.activity.expandedId === id ? null : id;
      renderActivityDrawer();
    });
  });
  list.querySelectorAll('[data-act-jump-wf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.actJumpWf;
      if (!sid) return;
      closeActivityDrawer();
      void openSessionTarget(sid, 'workflow');
    });
  });
  list.querySelectorAll('[data-cancel-task]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const taskId = btn.dataset.cancelTask;
      if (!taskId) return;
      btn.disabled = true;
      try {
        await window.orca.plugin.request('panel.cancelTask', { taskId });
      } catch {
        btn.disabled = false;
      }
    });
  });
  list.querySelectorAll('.task-log').forEach((pre) => {
    pre.scrollTop = pre.scrollHeight;
  });
}

function parseJsonObjectSafe(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractHumanErrorText(raw, fallback) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return fallback;
  const obj = parseJsonObjectSafe(text);
  if (obj) {
    const msg = typeof obj.error === 'string'
      ? obj.error.trim()
      : typeof obj.message === 'string'
        ? obj.message.trim()
        : '';
    if (msg) return msg;
  }
  return text;
}

function looksLikeRawJsonOrLog(line) {
  const s = String(line || '').trim();
  if (!s) return true;
  if (/^[\[{]/.test(s) || /^[\]}]/.test(s)) return true;
  if (/^"(?:[^"\\]|\\.)*"\s*:/.test(s)) return true;
  if (/^\[(?:serial\b|stderr\b|err\b|cancelled\b|timeout\b|harvest\b)/i.test(s)) return true;
  return false;
}

function countCandidatesFromObject(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  if (Array.isArray(obj.candidates)) return obj.candidates.length;
  if (typeof obj.candidate_count === 'number' && Number.isFinite(obj.candidate_count)) {
    return Math.max(0, Math.floor(obj.candidate_count));
  }
  if (typeof obj.candidateCount === 'number' && Number.isFinite(obj.candidateCount)) {
    return Math.max(0, Math.floor(obj.candidateCount));
  }
  if (obj.harvest && typeof obj.harvest === 'object' && Array.isArray(obj.harvest.candidates)) {
    return obj.harvest.candidates.length;
  }
  return 0;
}

function parseTaskResultFromLogs(task) {
  const logs = Array.isArray(task && task.logs) ? task.logs : [];
  if (!logs.length) return null;
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const obj = parseJsonObjectSafe(logs[i]);
    if (!obj) continue;
    if (task.action === 'harvest-pending' || Array.isArray(obj.results) || 'already_running' in obj || 'alreadyRunning' in obj) {
      const results = Array.isArray(obj.results) ? obj.results : [];
      const errors = Array.isArray(obj.errors)
        ? obj.errors.length
        : (typeof obj.errors === 'number' && Number.isFinite(obj.errors) ? Math.max(0, Math.floor(obj.errors)) : 0);
      const candidates = results.reduce((sum, item) => sum + countCandidatesFromObject(item), 0);
      return {
        kind: 'harvest-pending',
        processed: results.length,
        total: results.length + errors,
        candidates,
        errors,
        alreadyRunning: Boolean(obj.already_running ?? obj.alreadyRunning),
      };
    }
    if (task.action === 'harvest-session') {
      return {
        kind: 'harvest-session',
        processed: obj.skipped || obj.already_running || obj.alreadyRunning ? 0 : 1,
        candidates: countCandidatesFromObject(obj),
        alreadyRunning: Boolean(obj.already_running ?? obj.alreadyRunning),
        skipped: Boolean(obj.skipped),
      };
    }
  }
  return null;
}

function formatWatchedTaskNotice(t, label) {
  if (t.status === 'cancelled') {
    return {
      tone: 'err',
      title: tr(`${label} 已中止`, `${label} cancelled`),
      detail: extractHumanErrorText(t.error, ''),
    };
  }
  if (t.status !== 'ok') {
    const fallback = tr(`退出码 ${t.exitCode ?? '?'}`, `Exit code ${t.exitCode ?? '?'}`);
    return {
      tone: 'err',
      title: tr(`${label} 失败`, `${label} failed`),
      detail: extractHumanErrorText(t.error, fallback).slice(0, 500),
    };
  }

  const res = (t.result && typeof t.result === 'object') ? t.result : parseTaskResultFromLogs(t);
  if (res && res.kind === 'harvest-pending') {
    if (res.alreadyRunning) {
      return {
        tone: 'ok',
        title: tr(`${label} 已在运行中`, `${label} already running`),
        detail: tr(
          '检测到已有后台提炼任务正在执行，本次已跳过重复运行。',
          'Another harvest worker is already running; skipped duplicate run.',
        ),
      };
    }
    const processed = Number(res.processed) || 0;
    const candidates = Number(res.candidates) || 0;
    const errors = Number(res.errors) || 0;
    if (processed === 0 && errors === 0) {
      return {
        tone: 'ok',
        title: tr(`${label} 完成`, `${label} succeeded`),
        detail: tr('当前没有待提炼的收尾任务。', 'No pending closeout jobs to harvest.'),
      };
    }
    if (errors > 0) {
      return {
        tone: processed > 0 ? 'ok' : 'err',
        title: tr(`${label} 完成（含 ${errors} 项异常）`, `${label} finished with ${errors} error(s)`),
        detail: tr(
          `已处理 ${processed} 个任务，生成 ${candidates} 条知识候选；${errors} 项失败，可在「任务」抽屉查看日志。`,
          `Processed ${processed} job(s), extracted ${candidates} candidate(s), ${errors} failed. Open Tasks drawer for logs.`,
        ),
      };
    }
    return {
      tone: 'ok',
      title: tr(`${label} 完成`, `${label} succeeded`),
      detail: candidates > 0
        ? tr(
            `已提炼 ${processed} 个收尾任务，生成 ${candidates} 条知识候选，队列已刷新。`,
            `Harvested ${processed} closeout job(s), extracted ${candidates} candidate(s). Queue refreshed.`,
          )
        : tr(
            `已提炼 ${processed} 个收尾任务，未产生新的知识候选，队列已刷新。`,
            `Harvested ${processed} closeout job(s); no new knowledge candidates extracted.`,
          ),
    };
  }

  if (res && res.kind === 'harvest-session') {
    if (res.alreadyRunning) {
      return {
        tone: 'ok',
        title: tr(`${label} 已在运行中`, `${label} already running`),
        detail: tr(
          '检测到已有后台提炼任务正在执行，本次已跳过重复运行。',
          'Another harvest worker is already running; skipped duplicate run.',
        ),
      };
    }
    if (res.skipped) {
      return {
        tone: 'ok',
        title: tr(`${label} 完成`, `${label} succeeded`),
        detail: tr('该会话无需重复提炼，队列已刷新。', 'Session did not require re-harvesting; queue refreshed.'),
      };
    }
    const candidates = Number(res.candidates) || 0;
    return {
      tone: 'ok',
      title: tr(`${label} 完成`, `${label} succeeded`),
      detail: candidates > 0
        ? tr(
            `已生成 ${candidates} 条知识候选，可在「待处理」中查看审核。`,
            `Extracted ${candidates} knowledge candidate(s). Review them in Inbox.`,
          )
        : tr('已完成提炼，未产生新的知识候选。', 'Harvest completed with no new knowledge candidates.'),
    };
  }

  if (res && res.kind === 'kb-consolidate') {
    const created = Number(res.fuzzyCreated) || 0;
    const updated = Number(res.fuzzyUpdated) || 0;
    const folded = Number(res.foldedMembers) || 0;
    const demoted = Number(res.demotedToWarm) || 0;
    const skipped = Number(res.skippedConflicts) || 0;
    const modeTxt = res.mode ? ` (${res.mode})` : '';
    if (res.dryRun) {
      return {
        tone: 'ok',
        title: tr(`${label} 预演完成${modeTxt}`, `${label} dry-run complete${modeTxt}`),
        detail: tr(
          `预计新建 ${created} / 更新 ${updated} 条模糊记忆，折叠 ${folded} 条冷记忆，降温 ${demoted} 条至温层${skipped ? `，隔离 ${skipped} 条冲突记忆` : ''}（未写入变更）。`,
          `Preview: +${created} / ~${updated} fuzzy summaries, ${folded} folded to deep, ${demoted} demoted to warm${skipped ? `, ${skipped} conflicts isolated` : ''} (no changes written).`,
        ),
      };
    }
    return {
      tone: 'ok',
      title: tr(`${label} 完成${modeTxt}`, `${label} complete${modeTxt}`),
      detail: created || updated || folded || demoted
        ? tr(
            `新建 ${created} / 更新 ${updated} 条模糊记忆，折叠 ${folded} 条冷记忆至深层，降温 ${demoted} 条至温层${skipped ? `，隔离 ${skipped} 条冲突记忆` : ''}。`,
            `Created ${created} / updated ${updated} fuzzy summaries, folded ${folded} to deep, demoted ${demoted} to warm${skipped ? `, ${skipped} conflicts isolated` : ''}.`,
          )
        : tr(
            `当前没有达到聚簇折叠阈值的冷记忆${skipped ? `（已隔离 ${skipped} 条冲突记忆）` : ''}。`,
            `No cold memories reached the consolidation threshold${skipped ? ` (${skipped} conflicts isolated)` : ''}.`,
          ),
    };
  }

  const readableLogs = (Array.isArray(t.logs) ? t.logs : []).filter((line) => !looksLikeRawJsonOrLog(line));
  const detail = readableLogs.length
    ? readableLogs.slice(-2).join('\n').slice(0, 200)
    : (t.action === 'harvest-pending' || t.action === 'harvest-session')
      ? tr('已完成提炼并刷新队列。', 'Harvest completed and queue refreshed.')
      : tr('任务已完成，可在「任务」抽屉查看详细日志。', 'Task completed. Open the Tasks drawer for detailed logs.');
  return {
    tone: 'ok',
    title: tr(`${label} 完成`, `${label} succeeded`),
    detail,
  };
}

function applyActivitySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  const prevRunningHarvest = (state.activity.tasks || []).some(
    (t) => t.status === 'running' && (t.action === 'harvest-pending' || t.action === 'harvest-session'),
  );
  if (Array.isArray(snap.tasks)) state.activity.tasks = snap.tasks;
  if (Array.isArray(snap.externalLocks)) state.activity.externalLocks = snap.externalLocks;
  if ('modelContext' in snap) state.activity.modelContext = snap.modelContext || null;

  const watched = state.activity.watched || {};
  let finishedWatched = false;
  for (const t of state.activity.tasks || []) {
    const label = watched[t.id];
    if (!label || t.status === 'running') continue;
    delete watched[t.id];
    finishedWatched = true;
    state.notice = formatWatchedTaskNotice(t, label);
  }

  const nowRunningHarvest = (state.activity.tasks || []).some(
    (t) => t.status === 'running' && (t.action === 'harvest-pending' || t.action === 'harvest-session'),
  );
  renderActivityButton();
  if (state.activity.open) renderActivityDrawer();
  syncActivityTimers();
  if (finishedWatched) {
    void refreshAll(true);
  } else if (prevRunningHarvest !== nowRunningHarvest && state.tab === 'triage' && !isInteractiveFormActive()) {
    renderBody();
  }
}

async function loadActivityTasks() {
  try {
    const snap = await window.orca.plugin.request('panel.tasks', {});
    applyActivitySnapshot(snap);
  } catch {
    // ignore if worker is temporarily disconnected
  }
}

function openActivityDrawer() {
  state.activity.open = true;
  const backdrop = $('activity-backdrop');
  if (backdrop) backdrop.hidden = false;
  renderActivityDrawer();
  void loadActivityTasks();
  syncActivityTimers();
}

function closeActivityDrawer() {
  state.activity.open = false;
  const backdrop = $('activity-backdrop');
  if (backdrop) backdrop.hidden = true;
  syncActivityTimers();
}
