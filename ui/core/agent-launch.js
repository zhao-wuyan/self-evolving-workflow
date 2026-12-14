const MODEL_PICKER_CARET_SVG = '<svg class="model-picker-caret" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const MODEL_PICKER_CHECK_SVG = '<svg class="model-opt-check" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 6.3L4.9 8.7L9.5 3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const MODEL_PICKER_SEARCH_SVG = '<svg class="model-search-icon" viewBox="0 0 14 14" fill="none" aria-hidden="true"><circle cx="6.2" cy="6.2" r="4.1" stroke="currentColor" stroke-width="1.3"/><path d="M9.4 9.4L12.1 12.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
const SKILL_MENU_CARET_SVG = '<svg class="conflict-resolve-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
const AI_SPARK_HTML = '<span class="ai-spark" aria-hidden="true">✦</span>';

function workspaceScratchGuardrail() {
  return state.lang === 'en'
    ? 'Never create temporary directories or scratch files (e.g. `.tmp-*`) inside the repository root; write any temporary files, scripts, or draft JSON to the OS temp directory (`$env:TEMP` / `/tmp`) or gitignored `.evolve/tmp/` and clean them up afterward.'
    : '严禁在项目仓库根目录创建 `.tmp-*` 等临时目录或中间文件；如需导出临时文件、脚本或草案 JSON，一律写入系统临时目录（`$env:TEMP` / `/tmp`）或已被忽略的 `.evolve/tmp/`，并在结束后清理。';
}

function renderSkillActionButton(opts) {
  const id = String((opts && opts.id) || 'skill-action');
  const label = String((opts && (opts.label || opts.triggerLabel)) || tr('Agent 处理', 'Run w/ Agent'));
  const variant = opts && opts.variant === 'primary'
    ? 'primary'
    : (opts && opts.variant === 'ghost' ? 'ghost' : (opts && opts.variant === 'secondary' ? '' : 'ai'));
  const disabled = Boolean(opts && opts.disabled);
  const tip = String((opts && opts.tip) || '');
  const badge = opts && opts.badge !== undefined && opts.badge !== null && opts.badge !== '' ? String(opts.badge) : '';
  const badgeTone = opts && opts.badgeTone ? ` ${escapeHtml(opts.badgeTone)}` : '';
  const btnIdAttr = opts && opts.buttonId ? ` id="${escapeHtml(opts.buttonId)}"` : '';
  const variantCls = variant ? ` ${variant}` : '';
  return `<button type="button"${btnIdAttr} class="btn sm${variantCls}" data-skill-launch="${escapeHtml(id)}" ${disabled ? 'disabled' : ''} ${tip ? `data-tip="${escapeHtml(tip)}"` : ''}>
    ${AI_SPARK_HTML}<span>${escapeHtml(label)}</span>
    ${badge ? `<span class="pill${badgeTone}">${escapeHtml(badge)}</span>` : ''}
  </button>`;
}

function bindSkillActionButtons(root, handlers) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  root.querySelectorAll('[data-skill-launch]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = btn.dataset && btn.dataset.skillLaunch;
      const fn = handlers && key ? handlers[key] : null;
      if (typeof fn === 'function') {
        void fn(btn);
      }
    });
  });
}

function renderSkillActionMenu(opts) {
  const id = String((opts && opts.id) || 'skill-menu');
  const triggerLabel = String((opts && opts.triggerLabel) || tr('Agent 处理', 'Agent Actions'));
  const variant = opts && opts.variant === 'primary'
    ? 'primary'
    : (opts && opts.variant === 'ghost' ? 'ghost' : (opts && opts.variant === 'secondary' ? '' : 'ai'));
  const disabled = Boolean(opts && opts.disabled);
  const headerText = String((opts && opts.headerText) || '');
  const items = Array.isArray(opts && opts.items) ? opts.items.filter(Boolean) : [];
  if (!items.length) return '';
  const variantCls = variant ? ` ${variant}` : '';
  return `<div class="conflict-resolve-wrap" data-skill-menu="${escapeHtml(id)}">
    <button type="button" class="btn sm${variantCls} conflict-resolve-trigger" data-skill-menu-trigger="${escapeHtml(id)}" aria-haspopup="menu" aria-expanded="false" ${disabled ? 'disabled' : ''}>
      ${AI_SPARK_HTML}<span>${escapeHtml(triggerLabel)}</span>
      ${SKILL_MENU_CARET_SVG}
    </button>
    <div class="conflict-resolve-menu" data-skill-menu-panel="${escapeHtml(id)}" role="menu">
      ${headerText ? `<div class="conflict-menu-head">${escapeHtml(headerText)}</div>` : ''}
      ${items.map((item) => {
        const badgeTone = item.badgeTone ? ` ${escapeHtml(item.badgeTone)}` : '';
        const btnIdAttr = item.buttonId ? ` id="${escapeHtml(item.buttonId)}"` : '';
        const extraAttr = item.extraAttr ? ` ${item.extraAttr}` : '';
        return `<button type="button"${btnIdAttr} class="conflict-menu-item ${item.primary ? 'primary-item' : ''}" data-skill-menu-action="${escapeHtml(item.key)}" data-skill-menu-owner="${escapeHtml(id)}"${extraAttr} role="menuitem" ${disabled || item.disabled ? 'disabled' : ''}>
          <span class="conflict-menu-item-title">
            <span>${escapeHtml(item.title)}</span>
            ${item.badge ? `<span class="pill${badgeTone}">${escapeHtml(String(item.badge))}</span>` : ''}
          </span>
          ${item.desc ? `<span class="conflict-menu-item-desc">${escapeHtml(item.desc)}</span>` : ''}
        </button>`;
      }).join('')}
    </div>
  </div>`;
}

function closeAllSkillActionMenus(exceptWrap) {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  document.querySelectorAll('[data-skill-menu].open').forEach((wrap) => {
    if (exceptWrap && wrap === exceptWrap) return;
    wrap.classList.remove('open');
    const trig = typeof wrap.querySelector === 'function' ? wrap.querySelector('[data-skill-menu-trigger]') : null;
    if (trig && typeof trig.setAttribute === 'function') trig.setAttribute('aria-expanded', 'false');
  });
}

function bindSkillActionMenus(root, handlers) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const wraps = root.querySelectorAll('[data-skill-menu]');
  wraps.forEach((wrap) => {
    const trigger = typeof wrap.querySelector === 'function' ? wrap.querySelector('[data-skill-menu-trigger]') : null;
    const menu = typeof wrap.querySelector === 'function' ? wrap.querySelector('[data-skill-menu-panel]') : null;
    if (!trigger) return;
    const updatePlacement = () => {
      if (!menu || typeof trigger.getBoundingClientRect !== 'function') return;
      const trigRect = trigger.getBoundingClientRect();
      const scrollHost = typeof wrap.closest === 'function' ? wrap.closest('.body') : null;
      const hostRect = scrollHost && typeof scrollHost.getBoundingClientRect === 'function'
        ? scrollHost.getBoundingClientRect()
        : { top: 0, left: 0, right: window.innerWidth || 800, bottom: window.innerHeight || 600 };
      const menuHeight = menu.offsetHeight || 190;
      const menuWidth = menu.offsetWidth || 236;
      const spaceBelow = hostRect.bottom - trigRect.bottom - 10;
      const spaceAbove = trigRect.top - hostRect.top - 10;
      const openUp = spaceBelow < menuHeight + 6 && spaceAbove > spaceBelow;
      wrap.classList.toggle('open-up', openUp);
      const alignLeft = (trigRect.right - menuWidth) < (hostRect.left + 8)
        && (hostRect.right - trigRect.left) > (trigRect.right - hostRect.left);
      wrap.classList.toggle('align-left', alignLeft);
    };
    const setOpen = (next) => {
      if (next) {
        closeAllSkillActionMenus(wrap);
        updatePlacement();
      }
      wrap.classList.toggle('open', Boolean(next));
      trigger.setAttribute('aria-expanded', next ? 'true' : 'false');
    };
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpen(!wrap.classList.contains('open'));
    });
    if (typeof wrap.querySelectorAll === 'function') {
      wrap.querySelectorAll('[data-skill-menu-action]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setOpen(false);
          const key = btn.dataset && btn.dataset.skillMenuAction;
          const fn = handlers && key ? handlers[key] : null;
          if (typeof fn === 'function') {
            void fn(btn);
          }
        });
      });
    }
  });
}

async function copySkillPromptWithNotice(prompt, opts) {
  const ok = await copyTextWithFallback(prompt);
  state.notice = ok
    ? {
        tone: 'ok',
        title: (opts && opts.okTitle) || tr('已复制专用 Skill 指令', 'Copied skill prompt'),
        detail: (opts && opts.okDetail) || tr('直接粘贴到任意 Agent 对话框即可开始处理。', 'Paste into any Agent chat to run.'),
      }
    : {
        tone: 'err',
        title: tr('剪贴板写入受限', 'Clipboard blocked'),
        detail: (opts && opts.fallbackDetail) || tr('请点击「Agent 处理」并在弹框中展开指令手动复制。', 'Click the Agent action and expand the prompt preview to copy manually.'),
      };
  renderBody();
}

async function copyTextWithFallback(text) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

function getAgentModelsList(agentId) {
  const entry = agentId ? state.agentLaunch.modelsCache[agentId] : null;
  return (entry && Array.isArray(entry.models)) ? entry.models : [];
}

function findAgentModelObj(agentId, modelId) {
  if (!agentId || !modelId) return null;
  return getAgentModelsList(agentId).find((m) => m.id === modelId) || null;
}

function applyAgentLaunchPref(pref) {
  if (!pref || typeof pref !== 'object') return;
  const al = state.agentLaunch;
  if (!al.modelByAgent || typeof al.modelByAgent !== 'object') {
    al.modelByAgent = {};
  }
  if (pref.modelByAgent && typeof pref.modelByAgent === 'object' && !Array.isArray(pref.modelByAgent)) {
    for (const [agentId, item] of Object.entries(pref.modelByAgent)) {
      if (!agentId || !item || typeof item !== 'object') continue;
      al.modelByAgent[agentId] = {
        model: typeof item.model === 'string' ? item.model.trim() : '',
        effort: typeof item.effort === 'string' ? item.effort.trim() : '',
        ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim() } : {}),
        ...(typeof item.launchModel === 'string' && item.launchModel.trim() ? { launchModel: item.launchModel.trim() } : {}),
      };
    }
  }
  if (typeof pref.agent === 'string' && pref.agent.trim()) {
    al.selectedAgent = pref.agent.trim();
  }
  if (pref.surface === 'auto' || pref.surface === 'chat' || pref.surface === 'terminal') {
    al.surface = pref.surface;
  }
  if (typeof pref.focus === 'boolean') {
    al.focus = pref.focus;
  }
  if (al.selectedAgent) {
    const perAgent = al.modelByAgent[al.selectedAgent];
    if (perAgent) {
      al.selectedModel = perAgent.model || '';
      al.selectedEffort = perAgent.model ? (perAgent.effort || '') : '';
    } else if (typeof pref.model === 'string' && pref.model.trim()) {
      al.selectedModel = pref.model.trim();
      al.selectedEffort = typeof pref.effort === 'string' ? pref.effort.trim() : '';
      al.modelByAgent[al.selectedAgent] = {
        model: al.selectedModel,
        effort: al.selectedEffort,
      };
    }
  }
  al.prefLoaded = true;
}

function restoreModelPrefForAgent(agentId) {
  const al = state.agentLaunch;
  const saved = agentId && al.modelByAgent ? al.modelByAgent[agentId] : null;
  if (saved && typeof saved === 'object') {
    al.selectedModel = typeof saved.model === 'string' ? saved.model : '';
    al.selectedEffort = al.selectedModel && typeof saved.effort === 'string' ? saved.effort : '';
  } else {
    al.selectedModel = '';
    al.selectedEffort = '';
  }
}

function saveAgentLaunchPref() {
  try {
    const al = state.agentLaunch;
    if (!al.modelByAgent || typeof al.modelByAgent !== 'object') {
      al.modelByAgent = {};
    }
    if (al.selectedAgent) {
      const selectedObj = findAgentModelObj(al.selectedAgent, al.selectedModel);
      const prev = al.modelByAgent[al.selectedAgent] || {};
      const nextEntry = {
        model: al.selectedModel || '',
        effort: al.selectedModel ? (al.selectedEffort || '') : '',
      };
      if (al.selectedModel) {
        const label = selectedObj
          ? formatOrcaModelOptionLabel(selectedObj)
          : (prev.model === al.selectedModel && prev.label ? prev.label : '');
        const launchModel = selectedObj
          ? (selectedObj.launchModel || selectedObj.id)
          : (prev.model === al.selectedModel && prev.launchModel ? prev.launchModel : '');
        if (label) nextEntry.label = label;
        if (launchModel) nextEntry.launchModel = launchModel;
      }
      al.modelByAgent[al.selectedAgent] = nextEntry;
    }
    const payload = {
      version: 1,
      agent: al.selectedAgent || '',
      model: al.selectedModel || '',
      effort: al.selectedModel ? (al.selectedEffort || '') : '',
      surface: al.surface || 'auto',
      focus: al.focus !== false,
      modelByAgent: { ...al.modelByAgent },
      updatedAt: Date.now(),
    };
    if (window.orca && window.orca.storage && typeof window.orca.storage.set === 'function') {
      void window.orca.storage.set('orcaAgentLaunchPref', payload).catch(() => {});
    }
    if (window.orca && window.orca.plugin && typeof window.orca.plugin.request === 'function') {
      void window.orca.plugin.request('panel.saveAgentLaunchPref', payload, { timeoutMs: 5000 }).catch(() => {});
    }
  } catch {}
}

async function hydrateAgentLaunchPrefFromStores(storagePref) {
  let diskPref = null;
  try {
    if (window.orca && window.orca.plugin && typeof window.orca.plugin.request === 'function') {
      diskPref = await window.orca.plugin.request('panel.getAgentLaunchPref', undefined, { timeoutMs: 5000 });
    }
  } catch {}
  const storageTs = (storagePref && typeof storagePref === 'object' && typeof storagePref.updatedAt === 'number') ? storagePref.updatedAt : 0;
  const diskTs = (diskPref && typeof diskPref === 'object' && typeof diskPref.updatedAt === 'number') ? diskPref.updatedAt : 0;
  let chosen = null;
  if (diskPref && storagePref) {
    chosen = storageTs > diskTs ? storagePref : diskPref;
  } else {
    chosen = diskPref || storagePref || null;
  }
  if (chosen) {
    applyAgentLaunchPref(chosen);
    // Keep both stores synchronized (e.g. after Orca upgrade or plugin reinstall)
    if (!diskPref && storagePref && window.orca && window.orca.plugin && typeof window.orca.plugin.request === 'function') {
      void window.orca.plugin.request('panel.saveAgentLaunchPref', storagePref, { timeoutMs: 5000 }).catch(() => {});
    } else if (!storagePref && diskPref && window.orca && window.orca.storage && typeof window.orca.storage.set === 'function') {
      void window.orca.storage.set('orcaAgentLaunchPref', diskPref).catch(() => {});
    }
  } else {
    state.agentLaunch.prefLoaded = true;
  }
}

async function loadOrcaAgents(force) {
  const al = state.agentLaunch;
  if (al.agentsLoading) return;
  if (!force && al.agentsLoaded && al.agents.length > 0) return;
  al.agentsLoading = true;
  al.agentsError = null;
  renderLaunchAgentModal();
  try {
    const res = await window.orca.plugin.request('panel.listOrcaAgents', { force: Boolean(force) }, { timeoutMs: 18000 });
    al.agentsLoaded = true;
    al.agentsAvailable = Boolean(res && res.available);
    al.agents = (res && Array.isArray(res.agents)) ? res.agents : [];
    al.agentsError = (res && !res.available) ? (res.reason || tr('未能获取可用 Agent 列表', 'Unable to list available agents')) : null;
    if (al.agents.length > 0) {
      const hasSelected = al.selectedAgent && al.agents.some((a) => a.id === al.selectedAgent);
      if (!hasSelected) {
        const defAgent = al.agents.find((a) => a.default) || al.agents[0];
        al.selectedAgent = defAgent ? defAgent.id : '';
        restoreModelPrefForAgent(al.selectedAgent);
      }
      if (al.selectedAgent) {
        void loadOrcaAgentModels(al.selectedAgent, Boolean(force));
      }
    }
  } catch (err) {
    al.agentsLoaded = true;
    al.agentsAvailable = false;
    al.agents = [];
    al.agentsError = err instanceof Error ? err.message : String(err);
  } finally {
    al.agentsLoading = false;
    renderLaunchAgentModal();
  }
}

async function loadOrcaAgentModels(agentId, force) {
  const al = state.agentLaunch;
  if (!agentId) return;
  const existing = al.modelsCache[agentId];
  if (existing && existing.loading) return;
  if (!force && existing && existing.loaded) return;
  al.modelsCache[agentId] = { loading: true, loaded: false, available: true, models: [], error: null };
  if (al.open && al.selectedAgent === agentId) renderLaunchAgentModal();
  try {
    const res = await window.orca.plugin.request(
      'panel.listOrcaAgentModels',
      { agent: agentId, force: Boolean(force) },
      { timeoutMs: 30000 },
    );
    const loadedModels = (res && Array.isArray(res.models)) ? res.models : [];
    al.modelsCache[agentId] = {
      loading: false,
      loaded: true,
      available: Boolean(res && res.available),
      models: loadedModels,
      error: (res && !res.available) ? (res.reason || null) : null,
    };
    if (al.selectedAgent === agentId && al.selectedModel) {
      const matched = loadedModels.find((m) => m.id === al.selectedModel);
      if (matched) {
        const efforts = Array.isArray(matched.efforts) ? matched.efforts : [];
        if (al.selectedEffort && !efforts.some((ef) => ef.value === al.selectedEffort)) {
          al.selectedEffort = '';
        }
      }
    }
  } catch (err) {
    al.modelsCache[agentId] = {
      loading: false,
      loaded: true,
      available: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (al.open && al.selectedAgent === agentId) renderLaunchAgentModal();
}

function recomputeLaunchScopePrompt() {
  const al = state.agentLaunch;
  if (!Array.isArray(al.scopeOptions) || !al.scopeOptions.length || typeof al.promptBuilder !== 'function') {
    return;
  }
  const selectedIds = al.scopeOptions.filter((opt) => opt && opt.selected && !opt.disabled).map((opt) => opt.id);
  const built = al.promptBuilder(selectedIds, al.scopeOptions);
  if (typeof built === 'string') {
    al.prompt = built;
  } else if (built && typeof built === 'object') {
    al.prompt = typeof built.prompt === 'string' ? built.prompt : '';
    if (typeof built.scopeLabel === 'string') al.scopeLabel = built.scopeLabel;
    if (typeof built.title === 'string' && built.title) al.title = built.title;
  } else {
    al.prompt = '';
  }
  al.promptDirty = false;
}

let agentLaunchCloseTimer = null;

function openLaunchAgentModal(opts) {
  const al = state.agentLaunch;
  if (agentLaunchCloseTimer) {
    clearTimeout(agentLaunchCloseTimer);
    agentLaunchCloseTimer = null;
  }
  al.open = true;
  al.title = (opts && opts.title) || tr('新 Agent 解决', 'Resolve with New Agent');
  al.scopeLabel = (opts && opts.scopeLabel) || '';
  al.scopeOptions = (opts && Array.isArray(opts.scopeOptions))
    ? opts.scopeOptions.filter(Boolean).map((opt) => ({ ...opt, selected: Boolean(opt.selected) }))
    : [];
  al.promptBuilder = (opts && typeof opts.promptBuilder === 'function') ? opts.promptBuilder : null;
  al.promptDirty = false;
  al.prompt = (opts && opts.prompt) || '';
  if (al.scopeOptions.length > 0 && al.promptBuilder) {
    recomputeLaunchScopePrompt();
  }
  al.launchError = null;
  al.launching = false;
  al.copiedFeedback = false;
  al.promptExpanded = false;
  al.modelDropdownOpen = false;
  al.modelFilter = '';
  al.modelActiveIndex = -1;
  if (al.selectedAgent) {
    restoreModelPrefForAgent(al.selectedAgent);
  }
  const backdrop = $('agent-launch-backdrop');
  if (backdrop) {
    if (backdrop.classList && typeof backdrop.classList.remove === 'function') {
      backdrop.classList.remove('open');
    }
    backdrop.hidden = false;
    void backdrop.offsetWidth;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (state.agentLaunch.open && backdrop.classList && typeof backdrop.classList.add === 'function') {
          backdrop.classList.add('open');
        }
      });
    } else if (backdrop.classList && typeof backdrop.classList.add === 'function') {
      backdrop.classList.add('open');
    }
  }
  renderLaunchAgentModal();
  if (!al.prefLoaded) {
    void hydrateAgentLaunchPrefFromStores(null).then(() => {
      if (al.open) renderLaunchAgentModal();
      if (al.selectedAgent) void loadOrcaAgentModels(al.selectedAgent, false);
    });
  }
  if (!al.agentsLoaded || !al.agentsAvailable) {
    void loadOrcaAgents(false);
  } else if (al.selectedAgent) {
    void loadOrcaAgentModels(al.selectedAgent, false);
  }
}

function closeModelDropdown(refocusTrigger) {
  const al = state.agentLaunch;
  if (!al.modelDropdownOpen) return;
  al.modelDropdownOpen = false;
  al.modelFilter = '';
  al.modelActiveIndex = -1;
  renderLaunchAgentModal();
  if (refocusTrigger) {
    const trig = $('agent-launch-model-trigger');
    if (trig && typeof trig.focus === 'function') trig.focus();
  }
}

function closeLaunchAgentModal() {
  const al = state.agentLaunch;
  al.open = false;
  al.launching = false;
  al.launchError = null;
  al.modelDropdownOpen = false;
  al.modelFilter = '';
  al.modelActiveIndex = -1;
  const backdrop = $('agent-launch-backdrop');
  if (backdrop) {
    const prefersReduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (backdrop.classList && typeof backdrop.classList.remove === 'function') {
      backdrop.classList.remove('open');
    }
    if (agentLaunchCloseTimer) {
      clearTimeout(agentLaunchCloseTimer);
      agentLaunchCloseTimer = null;
    }
    if (prefersReduced || typeof setTimeout !== 'function') {
      backdrop.hidden = true;
    } else {
      agentLaunchCloseTimer = setTimeout(() => {
        agentLaunchCloseTimer = null;
        if (!state.agentLaunch.open) {
          backdrop.hidden = true;
        }
      }, 170);
    }
  }
  if (state.sseRefreshPending && !isInteractiveFormActive()) {
    state.sseRefreshPending = false;
    void refreshAll();
  }
}

function resolveOrcaModelProvider(model) {
  if (!model || typeof model !== 'object') return '';
  if (typeof model.provider === 'string' && model.provider.trim()) {
    return model.provider.trim();
  }
  const id = String(model.targetModel || model.id || '').trim();
  if (id.startsWith('role:')) return '';
  const slashIdx = id.indexOf('/');
  if (slashIdx > 0 && slashIdx < id.length - 1) {
    return id.slice(0, slashIdx).trim();
  }
  return '';
}

function formatOrcaModelDisplayName(model) {
  const id = String((model && model.id) || '').trim();
  const rawLabel = String((model && model.label) || id).trim() || id;
  const provider = resolveOrcaModelProvider(model);
  if (!provider) return rawLabel;
  const lowerLabel = rawLabel.toLowerCase();
  const lowerProvider = provider.toLowerCase();
  if (lowerLabel.startsWith(`${lowerProvider}/`)) {
    return rawLabel.slice(provider.length + 1).trim() || rawLabel;
  }
  if (lowerLabel.startsWith(`${lowerProvider} /`)) {
    return rawLabel.slice(provider.length + 2).trim() || rawLabel;
  }
  return rawLabel;
}

function formatOrcaModelOptionLabel(model) {
  if (!model || typeof model !== 'object') return '';
  const defaultSuffix = model.isDefault ? tr('（默认）', ' (Default)') : '';
  if (model.role) {
    const provider = resolveOrcaModelProvider(model);
    const name = formatOrcaModelDisplayName(model);
    const target = provider ? `${provider} / ${name}` : name;
    const thinking = model.targetThinking ? ` · ${model.targetThinking}` : '';
    return `${model.role} → ${target}${thinking}`;
  }
  const provider = resolveOrcaModelProvider(model);
  const name = formatOrcaModelDisplayName(model);
  return provider ? `${provider} / ${name}${defaultSuffix}` : `${name}${defaultSuffix}`;
}

function matchesModelSearch(model, tokens) {
  if (!tokens.length) return true;
  const provider = resolveOrcaModelProvider(model);
  const haystack = [
    model.role || '',
    model.role ? `role 角色 ${model.role}` : '',
    provider,
    model.label || '',
    model.id || '',
    model.targetModel || '',
    model.targetThinking || '',
    model.launchModel || '',
  ].join(' ').toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

function buildFilteredModelSections(models, query) {
  const trimmed = String(query || '').trim().toLowerCase();
  const tokens = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];
  const list = Array.isArray(models) ? models : [];
  const filtered = tokens.length ? list.filter((m) => matchesModelSearch(m, tokens)) : list;

  const flatItems = [];
  const sections = [];

  const defaultKeywords = 'default 默认 跟随 follow agent';
  const showDefaultOption = !tokens.length || tokens.every((t) => defaultKeywords.includes(t));
  if (showDefaultOption) {
    flatItems.push({ kind: 'default', id: '' });
  }

  const roleModels = filtered.filter((m) => Boolean(m && m.role));
  if (roleModels.length) {
    const startIndex = flatItems.length;
    for (const m of roleModels) flatItems.push({ kind: 'model', id: m.id, model: m });
    sections.push({
      kind: 'roles',
      title: tr('OMP 角色', 'OMP Roles'),
      items: roleModels,
      startIndex,
    });
  }

  const regularModels = filtered.filter((m) => Boolean(m && !m.role));
  const hasAnyProvider = regularModels.some((m) => Boolean(resolveOrcaModelProvider(m)));
  if (!hasAnyProvider) {
    if (regularModels.length) {
      const startIndex = flatItems.length;
      for (const m of regularModels) flatItems.push({ kind: 'model', id: m.id, model: m });
      sections.push({
        kind: 'flat',
        title: '',
        items: regularModels,
        startIndex,
      });
    }
  } else {
    const ungrouped = [];
    const groupOrder = [];
    const groups = new Map();
    for (const m of regularModels) {
      const provider = resolveOrcaModelProvider(m);
      if (!provider) {
        ungrouped.push(m);
        continue;
      }
      if (!groups.has(provider)) {
        groups.set(provider, []);
        groupOrder.push(provider);
      }
      groups.get(provider).push(m);
    }
    if (ungrouped.length) {
      const startIndex = flatItems.length;
      for (const m of ungrouped) flatItems.push({ kind: 'model', id: m.id, model: m });
      sections.push({ kind: 'flat', title: '', items: ungrouped, startIndex });
    }
    for (const provider of groupOrder) {
      const items = groups.get(provider) || [];
      const startIndex = flatItems.length;
      for (const m of items) flatItems.push({ kind: 'model', id: m.id, model: m });
      sections.push({ kind: 'provider', title: provider, items, startIndex });
    }
  }

  return {
    flatItems,
    sections,
    showDefaultOption,
    matchCount: filtered.length,
    totalCount: list.length,
  };
}

function renderModelPickerListHtml(models, selectedModel, query, activeIndex, modelPlaceholder) {
  const built = buildFilteredModelSections(models, query);
  const parts = [];

  if (built.showDefaultOption) {
    const isSel = !selectedModel;
    const isHl = activeIndex === 0;
    parts.push(`<button type="button" class="model-opt model-opt-default ${isSel ? 'active' : ''} ${isHl ? 'highlighted' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-model-value="" data-model-idx="0">
      <div class="model-opt-main">
        <div class="model-opt-head">
          <span class="model-opt-name">${escapeHtml(modelPlaceholder)}</span>
        </div>
        <div class="model-opt-meta">${tr('不传 --model，使用该 Agent 的默认配置', 'Omit --model and use the agent default')}</div>
      </div>
      ${isSel ? MODEL_PICKER_CHECK_SVG : ''}
    </button>`);
  }

  for (const sec of built.sections) {
    const groupHead = sec.title
      ? `<div class="model-group-head ${sec.kind === 'roles' ? 'roles' : ''}">
          <span class="model-group-title">${escapeHtml(sec.title)}</span>
          <span class="model-group-count">${sec.items.length}</span>
        </div>`
      : '';
    const rows = sec.items.map((m, localIdx) => {
      const flatIdx = sec.startIndex + localIdx;
      const isSel = m.id === selectedModel;
      const isHl = activeIndex === flatIdx;
      const provider = resolveOrcaModelProvider(m);
      const displayName = formatOrcaModelDisplayName(m);
      if (m.role) {
        const targetDisplay = provider ? `${provider} / ${displayName}` : displayName;
        const metaRaw = m.targetModel || m.launchModel || '';
        return `<button type="button" class="model-opt model-opt-role ${isSel ? 'active' : ''} ${isHl ? 'highlighted' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-model-value="${escapeHtml(m.id)}" data-model-idx="${flatIdx}">
          <div class="model-opt-main">
            <div class="model-opt-head">
              <span class="model-chip role">${escapeHtml(m.role)}</span>
              <span class="model-opt-name">${escapeHtml(targetDisplay)}</span>
              ${m.targetThinking ? `<span class="model-chip thinking">${escapeHtml(m.targetThinking)}</span>` : ''}
            </div>
            ${metaRaw ? `<div class="model-opt-meta">${escapeHtml(metaRaw)}</div>` : ''}
          </div>
          ${isSel ? MODEL_PICKER_CHECK_SVG : ''}
        </button>`;
      }
      const showMeta = Boolean(m.id && m.id !== displayName);
      return `<button type="button" class="model-opt ${isSel ? 'active' : ''} ${isHl ? 'highlighted' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-model-value="${escapeHtml(m.id)}" data-model-idx="${flatIdx}">
        <div class="model-opt-main">
          <div class="model-opt-head">
            <span class="model-opt-name">${escapeHtml(displayName)}</span>
            ${m.isDefault ? `<span class="model-chip def">${tr('默认', 'Default')}</span>` : ''}
          </div>
          ${showMeta ? `<div class="model-opt-meta">${escapeHtml(m.id)}</div>` : ''}
        </div>
        ${isSel ? MODEL_PICKER_CHECK_SVG : ''}
      </button>`;
    }).join('');
    parts.push(`<div class="model-group">${groupHead}${rows}</div>`);
  }

  if (!built.flatItems.length) {
    parts.push(`<div class="topic-empty">${tr('未找到匹配的模型、渠道或角色', 'No matching models, channels, or roles')}</div>`);
  }

  return { html: parts.join(''), built };
}

function renderModelTriggerContent(selectedModelObj, selectedModelId, savedPerAgent, placeholder) {
  if (!selectedModelId) {
    return `<span class="model-trigger-placeholder">${escapeHtml(placeholder)}</span>`;
  }
  if (selectedModelObj) {
    const provider = resolveOrcaModelProvider(selectedModelObj);
    const displayName = formatOrcaModelDisplayName(selectedModelObj);
    if (selectedModelObj.role) {
      const targetText = provider ? `${provider} / ${displayName}` : displayName;
      return `<span class="model-chip role">${escapeHtml(selectedModelObj.role)}</span><span class="model-trigger-main">${escapeHtml(targetText)}</span>${selectedModelObj.targetThinking ? `<span class="model-chip thinking">${escapeHtml(selectedModelObj.targetThinking)}</span>` : ''}`;
    }
    if (provider) {
      return `<span class="model-chip provider">${escapeHtml(provider)}</span><span class="model-trigger-main">${escapeHtml(displayName)}</span>`;
    }
    return `<span class="model-trigger-main">${escapeHtml(displayName)}</span>`;
  }
  if (selectedModelId.startsWith('role:')) {
    const roleName = selectedModelId.slice(5);
    const savedLabel = savedPerAgent && savedPerAgent.model === selectedModelId && savedPerAgent.label
      ? savedPerAgent.label.replace(new RegExp(`^${roleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*→\\s*`), '')
      : '';
    return `<span class="model-chip role">${escapeHtml(roleName)}</span><span class="model-trigger-main">${escapeHtml(savedLabel || selectedModelId)}</span>`;
  }
  const slashIdx = selectedModelId.indexOf('/');
  if (slashIdx > 0 && slashIdx < selectedModelId.length - 1) {
    const prov = selectedModelId.slice(0, slashIdx);
    const rest = selectedModelId.slice(slashIdx + 1);
    return `<span class="model-chip provider">${escapeHtml(prov)}</span><span class="model-trigger-main">${escapeHtml(rest)}</span>`;
  }
  const fallbackLabel = savedPerAgent && savedPerAgent.model === selectedModelId && savedPerAgent.label
    ? savedPerAgent.label
    : selectedModelId;
  return `<span class="model-trigger-main">${escapeHtml(fallbackLabel)}</span>`;
}

function positionModelPopover() {
  const trigger = $('agent-launch-model-trigger');
  const popover = $('agent-launch-model-popover');
  if (!trigger || !popover || typeof trigger.getBoundingClientRect !== 'function') return;
  const rect = trigger.getBoundingClientRect();
  const modal = trigger.closest ? trigger.closest('.agent-launch-modal') : null;
  const modalRect = modal && typeof modal.getBoundingClientRect === 'function' ? modal.getBoundingClientRect() : null;
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 800;
  const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 600;
  const targetWidth = Math.min(Math.max(modalRect ? modalRect.width - 24 : rect.width, 320), Math.max(220, vw - 24));
  let left = modalRect ? modalRect.left + 12 : rect.left;
  if (left + targetWidth > vw - 12) left = Math.max(12, vw - 12 - targetWidth);
  if (left < 12) left = 12;

  const spaceBelow = vh - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  const openUpward = spaceBelow < 210 && spaceAbove > spaceBelow;
  const availHeight = Math.max(160, Math.min(340, openUpward ? spaceAbove - 6 : spaceBelow - 6));

  popover.style.width = `${Math.round(targetWidth)}px`;
  popover.style.left = `${Math.round(left)}px`;
  if (openUpward) {
    popover.style.top = 'auto';
    popover.style.bottom = `${Math.round(vh - rect.top + 4)}px`;
  } else {
    popover.style.bottom = 'auto';
    popover.style.top = `${Math.round(rect.bottom + 4)}px`;
  }
  const listEl = $('agent-launch-model-list');
  if (listEl) {
    listEl.style.maxHeight = `${Math.max(116, Math.round(availHeight - 44))}px`;
  }
}

function selectAgentLaunchModel(modelId) {
  const al = state.agentLaunch;
  al.selectedModel = modelId || '';
  const modelObj = findAgentModelObj(al.selectedAgent, al.selectedModel);
  const efforts = (modelObj && Array.isArray(modelObj.efforts)) ? modelObj.efforts : [];
  if (!al.selectedModel || !efforts.some((ef) => ef.value === al.selectedEffort)) {
    al.selectedEffort = '';
  }
  al.modelDropdownOpen = false;
  al.modelFilter = '';
  al.modelActiveIndex = -1;
  saveAgentLaunchPref();
  renderLaunchAgentModal();
  const trig = $('agent-launch-model-trigger');
  if (trig && typeof trig.focus === 'function') trig.focus();
}

function renderLaunchAgentModal() {
  const container = $('agent-launch-body');
  const titleEl = $('agent-launch-title');
  if (!container) return;
  const al = state.agentLaunch;
  if (titleEl) titleEl.textContent = al.title || tr('新 Agent 解决', 'Resolve with New Agent');

  const modelEntry = al.selectedAgent ? al.modelsCache[al.selectedAgent] : null;
  const models = (modelEntry && Array.isArray(modelEntry.models)) ? modelEntry.models : [];
  const selectedModelObj = al.selectedModel ? models.find((m) => m.id === al.selectedModel) : null;
  const savedPerAgent = al.selectedAgent && al.modelByAgent ? al.modelByAgent[al.selectedAgent] : null;
  const efforts = (selectedModelObj && Array.isArray(selectedModelObj.efforts)) ? selectedModelObj.efforts : [];
  const hasRemoteBlock = Boolean(state.status && state.status.workspace && state.status.workspace.remoteReason);
  const scopeOptions = Array.isArray(al.scopeOptions) ? al.scopeOptions : [];
  const hasScopePicker = scopeOptions.length > 0 && typeof al.promptBuilder === 'function';
  const enabledScopeOpts = hasScopePicker ? scopeOptions.filter((opt) => opt && !opt.disabled) : [];
  const selectedScopeOpts = enabledScopeOpts.filter((opt) => opt.selected);
  const allScopesSelected = enabledScopeOpts.length > 0 && selectedScopeOpts.length === enabledScopeOpts.length;
  const activeSkills = [];
  if (hasScopePicker) {
    const seenSkills = new Set();
    for (const opt of selectedScopeOpts) {
      const list = Array.isArray(opt.skills) ? opt.skills : (opt.skill ? [opt.skill] : []);
      for (const sk of list) {
        if (sk && !seenSkills.has(sk)) {
          seenSkills.add(sk);
          activeSkills.push(sk);
        }
      }
    }
  }
  const canLaunch = !al.launching && !al.agentsLoading && !hasRemoteBlock && al.agentsAvailable && Boolean(al.selectedAgent) && (!hasScopePicker || selectedScopeOpts.length > 0) && Boolean(String(al.prompt || '').trim());

  const modelPlaceholder = !al.selectedAgent
    ? tr('请先选择 Agent', 'Select an agent first')
    : (modelEntry && modelEntry.loading)
      ? tr('正在加载可选模型…', 'Loading models…')
      : tr('跟随 Agent 默认模型', 'Follow agent default');

  const effortPlaceholder = !al.selectedModel
    ? tr('先选模型后可选', 'Select a model first')
    : (selectedModelObj && selectedModelObj.role && selectedModelObj.targetThinking)
      ? tr(`角色预设：${selectedModelObj.targetThinking}`, `Role preset: ${selectedModelObj.targetThinking}`)
      : efforts.length > 0
        ? tr('跟随模型默认', 'Follow model default')
        : tr('该模型无独立思考强度', 'No effort options');

  const hasRoles = models.some((m) => Boolean(m && m.role));
  const searchPlaceholder = hasRoles
    ? tr('搜索模型、渠道或 OMP 角色…', 'Search models, channels, or OMP roles…')
    : tr('搜索模型或渠道…', 'Search models or channels…');

  const pickerRendered = al.modelDropdownOpen
    ? renderModelPickerListHtml(models, al.selectedModel, al.modelFilter, al.modelActiveIndex, modelPlaceholder)
    : null;
  const countText = pickerRendered
    ? (al.modelFilter.trim()
      ? `${pickerRendered.built.matchCount}/${pickerRendered.built.totalCount}`
      : `${pickerRendered.built.totalCount}`)
    : '';
  const triggerTooltip = selectedModelObj
    ? formatOrcaModelOptionLabel(selectedModelObj)
    : (al.selectedModel || modelPlaceholder);

  const scopeBoxHtml = hasScopePicker
    ? `<div class="agent-scope-box" id="agent-launch-scope-box">
      <div class="agent-scope-head">
        <span class="muted">${tr('处理范围（可多选组合，一次由单个 Agent 完成）', 'Scope (combine multiple tasks in one Agent run)')}</span>
        <div class="agent-scope-head-actions">
          <span class="muted mono" style="font-size:10.5px;">${selectedScopeOpts.length}/${enabledScopeOpts.length}</span>
          ${enabledScopeOpts.length > 1 && !allScopesSelected ? `<button type="button" class="agent-scope-link" id="agent-launch-scope-all">${tr('全选', 'Select all')}</button>` : ''}
        </div>
      </div>
      <div class="agent-scope-chips" role="group" aria-label="${tr('选择要合并处理的任务范围', 'Select tasks to include')}">
        ${scopeOptions.map((opt) => {
          const isSel = Boolean(opt.selected && !opt.disabled);
          const toneCls = opt.badgeTone ? ` ${escapeHtml(opt.badgeTone)}` : '';
          const tipParts = [opt.desc || '', opt.skill ? `Skill: ${opt.skill}` : ''].filter(Boolean).join(' · ');
          return `<button type="button" class="scope-chip ${isSel ? 'active' : ''}" data-launch-scope-id="${escapeHtml(opt.id)}" aria-pressed="${isSel ? 'true' : 'false'}" ${opt.disabled ? 'disabled' : ''} ${tipParts ? `data-tip="${escapeHtml(tipParts)}"` : ''}>
            <span class="scope-chip-check" aria-hidden="true">${isSel ? '✓' : ''}</span>
            <span>${escapeHtml(opt.label)}</span>
            ${opt.count !== undefined && opt.count !== null ? `<span class="pill${toneCls}">${escapeHtml(String(opt.count))}</span>` : ''}
          </button>`;
        }).join('')}
      </div>
      ${selectedScopeOpts.length === 0
        ? `<div class="agent-scope-empty">${tr('请至少勾选 1 项任务范围后再启动 Agent。', 'Select at least one task scope before launching.')}</div>`
        : `${activeSkills.length ? `<div class="agent-scope-skills"><span>${tr('涉及技能', 'Skills')}:</span>${activeSkills.map((sk) => `<span class="pill mono">${escapeHtml(sk)}</span>`).join('')}</div>` : ''}`}
      ${al.promptDirty ? `<div class="muted" style="font-size:10.5px;">${tr('已手动修改下方指令；切换上方范围勾选会重新生成。', 'Prompt manually edited; toggling scope chips will regenerate it.')}</div>` : ''}
    </div>`
    : (al.scopeLabel ? `<div class="agent-scope-box">
      <span class="muted">${tr('处理范围', 'Scope')}</span>
      <div style="font-weight:500;">${escapeHtml(al.scopeLabel)}</div>
    </div>` : '');

  container.innerHTML = `
    ${scopeBoxHtml}
    ${hasRemoteBlock ? `<div class="agent-err-box"><div class="agent-err-msg">${escapeHtml(state.status.workspace.remoteReason)}</div><div class="agent-err-hint">${tr('可使用下方「复制指令」在目标终端粘贴执行。', 'Use "Copy Prompt" below as a fallback.')}</div></div>` : ''}
    ${al.agentsError ? `<div class="agent-err-box"><div class="agent-err-msg">${escapeHtml(al.agentsError)}</div><div class="agent-err-hint">${tr('仍可点击下方「复制指令」粘贴到当前对话中执行。', 'You can still click "Copy Prompt" below and paste it into any agent chat.')}</div></div>` : ''}
    ${al.launchError ? `<div class="agent-err-box"><div class="agent-err-msg">${escapeHtml(al.launchError)}</div></div>` : ''}

    <div class="form-field">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <label class="field-label" for="agent-launch-select">${tr('选择目标 Agent / 宿主对话', 'Target Agent / Host Chat')}</label>
        <button type="button" class="btn sm ghost" id="agent-launch-refresh" ${al.agentsLoading ? 'disabled' : ''} style="height:20px;padding:0 6px;font-size:10.5px;">${al.agentsLoading ? tr('检测中…', 'Detecting…') : tr('刷新列表', 'Refresh')}</button>
      </div>
      <select id="agent-launch-select" class="select agent-select" ${al.agentsLoading || !al.agents.length ? 'disabled' : ''}>
        ${al.agentsLoading && !al.agents.length
          ? `<option value="">${tr('正在检测可用宿主与本机 CLI Agent…', 'Detecting available host & local CLI agents…')}</option>`
          : al.agents.length
            ? al.agents.map((a) => `<option value="${escapeHtml(a.id)}" ${a.id === al.selectedAgent ? 'selected' : ''}>${escapeHtml(a.name)}${a.default ? tr('（默认）', ' (Default)') : ''} · ${escapeHtml(a.id)}</option>`).join('')
            : `<option value="">${tr('未检测到可用 Agent', 'No installed agents found')}</option>`}
      </select>
    </div>

    <div class="agent-launch-grid">
      <div class="form-field">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:4px;">
          <label class="field-label" for="agent-launch-model-trigger">${tr('模型 / 角色（可选）', 'Model / Role (optional)')}</label>
          ${models.length ? `<span class="muted mono" style="font-size:10px;">${models.length}</span>` : ''}
        </div>
        <div id="agent-launch-model-picker" class="model-picker ${al.selectedModel ? 'has-value' : ''} ${al.modelDropdownOpen ? 'open' : ''}">
          <div class="model-trigger-row">
            <button type="button" id="agent-launch-model-trigger" class="model-trigger ${al.modelDropdownOpen ? 'open' : ''} ${al.selectedModel ? 'has-value' : ''}" role="combobox" aria-haspopup="listbox" aria-expanded="${al.modelDropdownOpen ? 'true' : 'false'}" aria-controls="agent-launch-model-list" ${triggerTooltip ? `data-tip="${escapeHtml(triggerTooltip)}"` : ''} ${!al.selectedAgent ? 'disabled' : ''}>
              <span class="model-trigger-content">${renderModelTriggerContent(selectedModelObj, al.selectedModel, savedPerAgent, modelPlaceholder)}</span>
              ${MODEL_PICKER_CARET_SVG}
            </button>
            ${al.selectedModel ? `<button type="button" id="agent-launch-model-clear" class="model-clear-btn" aria-label="${tr('重置为默认模型', 'Reset to default model')}" data-tip="${tr('重置为默认模型', 'Reset to default model')}">×</button>` : ''}
          </div>
          ${al.modelDropdownOpen ? `<div id="agent-launch-model-popover" class="model-popover" role="dialog" aria-label="${tr('选择模型或角色', 'Select model or role')}">
            <div class="model-popover-head">
              <div class="model-search-wrap">
                ${MODEL_PICKER_SEARCH_SVG}
                <input id="agent-launch-model-search" class="model-search-input" type="search" placeholder="${escapeHtml(searchPlaceholder)}" value="${escapeHtml(al.modelFilter)}" autocomplete="off" spellcheck="false" />
                <span id="agent-launch-model-count" class="model-search-count">${escapeHtml(countText)}</span>
              </div>
            </div>
            <div id="agent-launch-model-list" class="model-popover-list" role="listbox">
              ${pickerRendered ? pickerRendered.html : ''}
            </div>
          </div>` : ''}
        </div>
      </div>
      <div class="form-field">
        <label class="field-label" for="agent-launch-effort">${tr('思考强度（可选）', 'Effort (optional)')}</label>
        <select id="agent-launch-effort" class="select agent-select" ${!al.selectedModel || !efforts.length ? 'disabled' : ''}>
          <option value="">${escapeHtml(effortPlaceholder)}</option>
          ${efforts.map((ef) => `<option value="${escapeHtml(ef.value)}" ${ef.value === al.selectedEffort ? 'selected' : ''}>${escapeHtml(ef.label || ef.value)}</option>`).join('')}
        </select>
      </div>
    </div>

    <div class="form-field">
      <span class="field-label">${tr('打开方式', 'Launch Surface')}</span>
      <div class="chip-bar" role="group" aria-label="${tr('打开方式', 'Launch surface')}">
        ${[
          { id: 'auto', label: tr('跟随宿主默认', 'Follow host default') },
          { id: 'chat', label: tr('Chat 聊天', 'Chat') },
          { id: 'terminal', label: tr('终端 CLI', 'Terminal CLI') },
        ].map((s) => `<button type="button" class="chip ${al.surface === s.id ? 'active' : ''}" data-launch-surface="${s.id}">${escapeHtml(s.label)}</button>`).join('')}
      </div>
    </div>

    <label class="agent-check-row">
      <input type="checkbox" id="agent-launch-focus" ${al.focus !== false ? 'checked' : ''} />
      <span>${tr('启动后自动切换到新 Agent 标签页', 'Focus the new Agent tab after launch')}</span>
    </label>

    <details class="conflict-evidence" id="agent-launch-prompt-details" ${al.promptExpanded ? 'open' : ''}>
      <summary>${tr('预览 / 编辑发送给 Agent 的指令', 'Preview / Edit Prompt')} (${String(al.prompt || '').length} ${tr('字', 'chars')})</summary>
      <div style="padding-top:6px;">
        <textarea id="agent-launch-prompt" class="textarea" rows="6" style="font-size:11.5px;">${escapeHtml(al.prompt || '')}</textarea>
      </div>
    </details>

    <div class="field-row" style="justify-content:space-between;padding-top:4px;border-top:1px solid var(--border);">
      <button type="button" class="btn sm" id="agent-launch-copy">${al.copiedFeedback ? tr('已复制', 'Copied') : tr('复制指令', 'Copy Prompt')}</button>
      <div class="field-row">
        <button type="button" class="btn sm ghost" id="agent-launch-cancel" ${al.launching ? 'disabled' : ''}>${tr('取消', 'Cancel')}</button>
        <button type="button" class="btn sm primary" id="agent-launch-submit" ${canLaunch ? '' : 'disabled'}>${al.launching ? tr('正在拉起 Agent…', 'Launching…') : tr('启动解决', 'Launch Agent')}</button>
      </div>
    </div>
  `;

  const refreshBtn = $('agent-launch-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      void loadOrcaAgents(true);
    });
  }
  if (hasScopePicker) {
    container.querySelectorAll('[data-launch-scope-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetId = btn.dataset && btn.dataset.launchScopeId;
        const hit = al.scopeOptions.find((opt) => opt.id === targetId);
        if (!hit || hit.disabled) return;
        hit.selected = !hit.selected;
        recomputeLaunchScopePrompt();
        renderLaunchAgentModal();
      });
    });
    const selectAllScopeBtn = $('agent-launch-scope-all');
    if (selectAllScopeBtn) {
      selectAllScopeBtn.addEventListener('click', () => {
        al.scopeOptions.forEach((opt) => {
          if (opt && !opt.disabled) opt.selected = true;
        });
        recomputeLaunchScopePrompt();
        renderLaunchAgentModal();
      });
    }
  }
  const agentSel = $('agent-launch-select');
  if (agentSel) {
    agentSel.addEventListener('change', () => {
      al.selectedAgent = agentSel.value;
      restoreModelPrefForAgent(al.selectedAgent);
      al.modelDropdownOpen = false;
      al.modelFilter = '';
      al.modelActiveIndex = -1;
      al.launchError = null;
      saveAgentLaunchPref();
      renderLaunchAgentModal();
      if (al.selectedAgent) {
        void loadOrcaAgentModels(al.selectedAgent, false);
      }
    });
  }

  const modelTrigger = $('agent-launch-model-trigger');
  if (modelTrigger) {
    modelTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      al.modelDropdownOpen = !al.modelDropdownOpen;
      if (!al.modelDropdownOpen) {
        al.modelFilter = '';
        al.modelActiveIndex = -1;
      } else {
        al.modelActiveIndex = -1;
      }
      renderLaunchAgentModal();
    });
    modelTrigger.addEventListener('keydown', (e) => {
      if ((e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') && !al.modelDropdownOpen) {
        e.preventDefault();
        al.modelDropdownOpen = true;
        al.modelActiveIndex = -1;
        renderLaunchAgentModal();
      }
    });
  }

  const modelClear = $('agent-launch-model-clear');
  if (modelClear) {
    modelClear.addEventListener('click', (e) => {
      e.stopPropagation();
      selectAgentLaunchModel('');
    });
  }

  if (al.modelDropdownOpen) {
    positionModelPopover();
    const searchInput = $('agent-launch-model-search');
    const listEl = $('agent-launch-model-list');
    const countEl = $('agent-launch-model-count');
    let currentFlat = pickerRendered ? pickerRendered.built.flatItems : [];

    const updateHighlight = (nextIdx) => {
      if (!listEl || !currentFlat.length) return;
      al.modelActiveIndex = ((nextIdx % currentFlat.length) + currentFlat.length) % currentFlat.length;
      listEl.querySelectorAll('.model-opt.highlighted').forEach((el) => el.classList.remove('highlighted'));
      const target = listEl.querySelector(`[data-model-idx="${al.modelActiveIndex}"]`);
      if (target) {
        target.classList.add('highlighted');
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'nearest' });
        }
      }
    };

    if (searchInput) {
      if (typeof searchInput.focus === 'function') {
        requestAnimationFrame(() => searchInput.focus());
      }
      searchInput.addEventListener('input', (e) => {
        al.modelFilter = e.target.value || '';
        al.modelActiveIndex = -1;
        const nextRendered = renderModelPickerListHtml(models, al.selectedModel, al.modelFilter, al.modelActiveIndex, modelPlaceholder);
        currentFlat = nextRendered.built.flatItems;
        if (listEl) listEl.innerHTML = nextRendered.html;
        if (countEl) {
          countEl.textContent = al.modelFilter.trim()
            ? `${nextRendered.built.matchCount}/${nextRendered.built.totalCount}`
            : `${nextRendered.built.totalCount}`;
        }
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeModelDropdown(true);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          updateHighlight(al.modelActiveIndex < 0 ? 0 : al.modelActiveIndex + 1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          updateHighlight(al.modelActiveIndex <= 0 ? currentFlat.length - 1 : al.modelActiveIndex - 1);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const chosenIdx = al.modelActiveIndex >= 0 && al.modelActiveIndex < currentFlat.length
            ? al.modelActiveIndex
            : (currentFlat.length > 0 ? 0 : -1);
          if (chosenIdx >= 0) {
            selectAgentLaunchModel(currentFlat[chosenIdx].id);
          }
        }
      });
    }

    if (listEl) {
      listEl.addEventListener('click', (e) => {
        const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-model-value]') : null;
        if (!btn) return;
        e.stopPropagation();
        selectAgentLaunchModel(btn.dataset.modelValue || '');
      });
    }
  }

  const effortSel = $('agent-launch-effort');
  if (effortSel) {
    effortSel.addEventListener('change', () => {
      al.selectedEffort = effortSel.value;
      saveAgentLaunchPref();
    });
  }
  container.querySelectorAll('[data-launch-surface]').forEach((btn) => {
    btn.addEventListener('click', () => {
      al.surface = btn.dataset.launchSurface || 'auto';
      saveAgentLaunchPref();
      renderLaunchAgentModal();
    });
  });
  const focusChk = $('agent-launch-focus');
  if (focusChk) {
    focusChk.addEventListener('change', () => {
      al.focus = Boolean(focusChk.checked);
      saveAgentLaunchPref();
    });
  }
  const promptDetails = $('agent-launch-prompt-details');
  if (promptDetails) {
    promptDetails.addEventListener('toggle', () => {
      al.promptExpanded = Boolean(promptDetails.open);
    });
  }
  const promptInput = $('agent-launch-prompt');
  if (promptInput) {
    promptInput.addEventListener('input', () => {
      al.prompt = promptInput.value;
      al.promptDirty = true;
      const submitBtn = $('agent-launch-submit');
      if (submitBtn) {
        const hasValidScope = !hasScopePicker || al.scopeOptions.some((opt) => opt && opt.selected && !opt.disabled);
        submitBtn.disabled = !(!al.launching && !al.agentsLoading && !hasRemoteBlock && al.agentsAvailable && Boolean(al.selectedAgent) && hasValidScope && Boolean(al.prompt.trim()));
      }
    });
  }
  const copyBtn = $('agent-launch-copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const ok = await copyTextWithFallback(al.prompt);
      al.copiedFeedback = ok;
      if (!ok) {
        al.promptExpanded = true;
        al.launchError = tr('自动复制受限，请展开下方指令框手动 Ctrl+C 复制。', 'Clipboard blocked; expand the prompt box below to copy manually.');
      }
      renderLaunchAgentModal();
      if (ok) {
        setTimeout(() => {
          if (state.agentLaunch.copiedFeedback) {
            state.agentLaunch.copiedFeedback = false;
            if (state.agentLaunch.open) renderLaunchAgentModal();
          }
        }, 1800);
      }
    });
  }
  const cancelBtn = $('agent-launch-cancel');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => closeLaunchAgentModal());
  }
  const submitBtn = $('agent-launch-submit');
  if (submitBtn) {
    submitBtn.addEventListener('click', async () => {
      if (!al.selectedAgent || !String(al.prompt || '').trim()) return;
      al.modelDropdownOpen = false;
      al.launching = true;
      al.launchError = null;
      renderLaunchAgentModal();
      try {
        const curModelObj = findAgentModelObj(al.selectedAgent, al.selectedModel);
        const savedMeta = al.modelByAgent && al.modelByAgent[al.selectedAgent];
        const launchModel = curModelObj
          ? (curModelObj.launchModel || curModelObj.id)
          : (savedMeta && savedMeta.model === al.selectedModel && savedMeta.launchModel
            ? savedMeta.launchModel
            : al.selectedModel);
        const payload = {
          agent: al.selectedAgent,
          prompt: String(al.prompt).trim(),
          surface: al.surface || 'auto',
          focus: al.focus !== false,
          ...(launchModel ? { model: launchModel } : {}),
          ...(launchModel && al.selectedEffort ? { effort: al.selectedEffort } : {}),
        };
        const res = await window.orca.plugin.request('panel.launchOrcaAgent', payload, { timeoutMs: 35000 });
        if (!res || !res.launched) {
          al.launching = false;
          al.launchError = (res && res.error) || tr('启动新 Agent 失败', 'Failed to launch new Agent');
          renderLaunchAgentModal();
          return;
        }
        saveAgentLaunchPref();
        const agentObj = al.agents.find((a) => a.id === al.selectedAgent);
        const agentName = (agentObj && agentObj.name) || al.selectedAgent;
        const detailParts = [
          res.surface ? `${tr('模式', 'surface')}: ${res.surface}` : '',
          res.sessionId ? `session: ${res.sessionId.slice(0, 12)}` : '',
          res.detail || '',
        ].filter(Boolean);
        closeLaunchAgentModal();
        state.notice = {
          tone: 'ok',
          title: tr(`已拉起新 Agent「${agentName}」处理当前任务`, `Launched new Agent "${agentName}"`),
          detail: detailParts.join(' · ') || tr('可在宿主对话或「会话 → 后台代理」中查看执行进度。', 'Inspect execution progress in host chat or Sessions -> Managed Agents.'),
        };
        renderBody();
      } catch (err) {
        al.launching = false;
        al.launchError = err instanceof Error ? err.message : String(err);
        renderLaunchAgentModal();
      }
    });
  }
}
