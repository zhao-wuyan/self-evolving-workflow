// Unified custom <select> enhancer reusing the panel's model-picker design language.
// Keeps the native <select> in the DOM (visually hidden) so IDs, FormData, change listeners,
// and Node VM unit tests continue working seamlessly without duplication.

const UI_SELECT_CARET_SVG = '<svg class="ui-select-caret" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const UI_SELECT_CHECK_SVG = '<svg class="ui-select-check" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 6.3L4.9 8.7L9.5 3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let uiSelectPopoverEl = null;
let activeUiSelect = null;
let uiSelectHighlightedIdx = -1;
let uiSelectFlatOpts = [];

function ensureUiSelectPopover() {
  if (uiSelectPopoverEl || typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') {
    return uiSelectPopoverEl;
  }
  const el = document.createElement('div');
  el.id = 'ui-select-popover';
  el.className = 'ui-select-popover';
  el.setAttribute('role', 'listbox');
  el.hidden = true;
  document.body.appendChild(el);
  uiSelectPopoverEl = el;
  return el;
}

function getSelectedOptionLabel(sel) {
  if (!sel || !sel.options || !sel.options.length) return '';
  const idx = sel.selectedIndex >= 0 ? sel.selectedIndex : 0;
  const opt = sel.options[idx];
  return opt ? String(opt.textContent || '').trim() : '';
}

function syncCustomSelect(sel) {
  if (!sel || !sel._uiSelectTrigger) return;
  const trigger = sel._uiSelectTrigger;
  const labelEl = trigger.querySelector('.ui-select-label');
  if (labelEl) {
    labelEl.textContent = getSelectedOptionLabel(sel);
  }
  trigger.disabled = Boolean(sel.disabled);
  const ariaLabel = sel.getAttribute('aria-label');
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
  if (sel.dataset && sel.dataset.tip) {
    trigger.dataset.tip = sel.dataset.tip;
  }
  if (activeUiSelect === sel && sel.disabled) {
    closeUiSelectPopover(false);
  }
}

function positionUiSelectPopover(trigger, popover) {
  if (!trigger || !popover || typeof trigger.getBoundingClientRect !== 'function') return;
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth || 400;
  const vh = window.innerHeight || 600;
  const pad = 8;
  const gap = 4;
  const maxW = Math.max(120, Math.min(340, vw - pad * 2));
  popover.style.minWidth = `${Math.round(Math.min(rect.width, maxW))}px`;
  popover.style.maxWidth = `${Math.round(maxW)}px`;
  popover.style.width = 'auto';
  const popRect = popover.getBoundingClientRect();
  const popW = Math.min(maxW, Math.max(rect.width, Math.ceil(popRect.width)));
  popover.style.width = `${Math.round(popW)}px`;

  let left = rect.left;
  if (left + popW > vw - pad) {
    left = rect.right - popW;
  }
  left = Math.max(pad, Math.min(vw - popW - pad, left));

  const spaceBelow = vh - rect.bottom - pad - gap;
  const spaceAbove = rect.top - pad - gap;
  const listEl = popover.querySelector('.ui-select-list');
  const naturalH = Math.min(260, popRect.height || 180);
  let openAbove = false;
  let maxH = 260;
  if (spaceBelow < Math.min(naturalH, 160) && spaceAbove > spaceBelow) {
    openAbove = true;
    maxH = Math.max(96, Math.min(260, spaceAbove - 8));
  } else {
    maxH = Math.max(96, Math.min(260, spaceBelow - 8));
  }
  if (listEl) {
    listEl.style.maxHeight = `${Math.round(maxH)}px`;
  }
  const finalRect = popover.getBoundingClientRect();
  const top = openAbove
    ? Math.max(pad, rect.top - finalRect.height - gap)
    : Math.min(vh - finalRect.height - pad, rect.bottom + gap);
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

function updateUiSelectHighlight(nextIdx) {
  if (!uiSelectPopoverEl || !uiSelectFlatOpts.length) return;
  const enabledIndices = uiSelectFlatOpts
    .map((o, i) => (o.disabled ? -1 : i))
    .filter((i) => i >= 0);
  if (!enabledIndices.length) {
    uiSelectHighlightedIdx = -1;
    return;
  }
  let targetIdx = nextIdx;
  if (targetIdx < 0) targetIdx = enabledIndices[enabledIndices.length - 1];
  if (targetIdx >= uiSelectFlatOpts.length) targetIdx = enabledIndices[0];
  if (uiSelectFlatOpts[targetIdx] && uiSelectFlatOpts[targetIdx].disabled) {
    targetIdx = enabledIndices[0];
  }
  uiSelectHighlightedIdx = targetIdx;
  const btns = uiSelectPopoverEl.querySelectorAll('.ui-select-opt');
  btns.forEach((btn) => {
    const idx = Number(btn.dataset.uiOptIdx);
    const isHl = idx === uiSelectHighlightedIdx;
    btn.classList.toggle('highlighted', isHl);
    if (isHl && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest' });
    }
  });
}

function closeUiSelectPopover(restoreFocus) {
  const prevSel = activeUiSelect;
  activeUiSelect = null;
  uiSelectHighlightedIdx = -1;
  uiSelectFlatOpts = [];
  if (uiSelectPopoverEl) {
    uiSelectPopoverEl.hidden = true;
    uiSelectPopoverEl.innerHTML = '';
  }
  if (prevSel && prevSel._uiSelectTrigger) {
    prevSel._uiSelectTrigger.classList.remove('open');
    prevSel._uiSelectTrigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && typeof prevSel._uiSelectTrigger.focus === 'function') {
      prevSel._uiSelectTrigger.focus();
    }
  }
}

function selectUiOptionAt(idx) {
  const sel = activeUiSelect;
  const opt = uiSelectFlatOpts[idx];
  if (!sel || !opt || opt.disabled) return;
  const changed = sel.value !== opt.value || sel.selectedIndex !== opt.nativeIndex;
  sel.selectedIndex = opt.nativeIndex;
  sel.value = opt.value;
  syncCustomSelect(sel);
  closeUiSelectPopover(true);
  if (changed && typeof sel.dispatchEvent === 'function') {
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    sel.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function openUiSelectPopover(sel) {
  if (!sel || sel.disabled || !sel._uiSelectTrigger) return;
  const popover = ensureUiSelectPopover();
  if (!popover) return;
  if (activeUiSelect === sel && !popover.hidden) {
    closeUiSelectPopover(true);
    return;
  }
  if (activeUiSelect && activeUiSelect !== sel) {
    closeUiSelectPopover(false);
  }
  if (typeof hideTooltip === 'function') hideTooltip();
  if (typeof closeAllSkillActionMenus === 'function') closeAllSkillActionMenus(null);
  if (state && state.agentLaunch && state.agentLaunch.modelDropdownOpen && typeof closeModelDropdown === 'function') {
    closeModelDropdown(false);
  }
  if (state && state.kbTopicDropdownOpen) {
    state.kbTopicDropdownOpen = false;
    const tp = $('kb-topic-picker');
    if (tp) {
      const trig = tp.querySelector('.topic-trigger');
      const pop = tp.querySelector('.topic-popover');
      if (trig) {
        trig.classList.remove('open');
        trig.setAttribute('aria-expanded', 'false');
      }
      if (pop) pop.remove();
    }
  }

  activeUiSelect = sel;
  uiSelectFlatOpts = [];
  const selectedNativeIdx = sel.selectedIndex >= 0 ? sel.selectedIndex : 0;
  let nativeIdx = 0;
  const chunks = [];

  const renderOptionBtn = (optEl) => {
    const flatIdx = uiSelectFlatOpts.length;
    const isSel = nativeIdx === selectedNativeIdx;
    const text = String(optEl.textContent || '').trim();
    const entry = {
      value: optEl.value,
      label: text,
      disabled: Boolean(optEl.disabled),
      nativeIndex: nativeIdx,
    };
    uiSelectFlatOpts.push(entry);
    nativeIdx += 1;
    return `<button type="button" class="ui-select-opt ${isSel ? 'active' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-ui-opt-idx="${flatIdx}" ${entry.disabled ? 'disabled' : ''}>
      <span class="ui-select-opt-label">${escapeHtml(text)}</span>
      ${isSel ? UI_SELECT_CHECK_SVG : ''}
    </button>`;
  };

  for (const child of Array.from(sel.children || [])) {
    if (child.tagName === 'OPTGROUP') {
      const groupLabel = child.getAttribute('label') || '';
      const groupOpts = Array.from(child.children || [])
        .filter((c) => c.tagName === 'OPTION')
        .map(renderOptionBtn)
        .join('');
      if (groupOpts) {
        chunks.push(`<div class="ui-select-group">${groupLabel ? `<div class="ui-select-group-head">${escapeHtml(groupLabel)}</div>` : ''}${groupOpts}</div>`);
      }
    } else if (child.tagName === 'OPTION') {
      chunks.push(renderOptionBtn(child));
    }
  }

  popover.innerHTML = `<div class="ui-select-list">${chunks.join('')}</div>`;
  popover.hidden = false;
  sel._uiSelectTrigger.classList.add('open');
  sel._uiSelectTrigger.setAttribute('aria-expanded', 'true');
  positionUiSelectPopover(sel._uiSelectTrigger, popover);

  const selectedFlatIdx = uiSelectFlatOpts.findIndex((o) => o.nativeIndex === selectedNativeIdx && !o.disabled);
  updateUiSelectHighlight(selectedFlatIdx >= 0 ? selectedFlatIdx : 0);

  popover.querySelectorAll('.ui-select-opt').forEach((btn) => {
    btn.addEventListener('pointerenter', () => {
      const idx = Number(btn.dataset.uiOptIdx);
      if (Number.isFinite(idx) && uiSelectFlatOpts[idx] && !uiSelectFlatOpts[idx].disabled) {
        uiSelectHighlightedIdx = idx;
        popover.querySelectorAll('.ui-select-opt.highlighted').forEach((el) => el.classList.remove('highlighted'));
        btn.classList.add('highlighted');
      }
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const idx = Number(btn.dataset.uiOptIdx);
      if (Number.isFinite(idx)) selectUiOptionAt(idx);
    });
  });
}

function enhanceOneCustomSelect(sel) {
  if (!sel || sel.tagName !== 'SELECT' || !sel.classList || !sel.classList.contains('select')) return;
  if (sel.dataset && sel.dataset.uiSelectEnhanced === '1') {
    syncCustomSelect(sel);
    return;
  }
  if (!sel.parentNode || typeof document.createElement !== 'function') return;

  const wrapper = document.createElement('div');
  wrapper.className = 'ui-select';
  if (sel.classList.contains('sm')) wrapper.classList.add('sm');
  if (sel.classList.contains('agent-select')) wrapper.classList.add('agent-select');

  const layoutProps = ['width', 'minWidth', 'maxWidth', 'flex', 'flexGrow', 'flexShrink', 'flexBasis'];
  for (const prop of layoutProps) {
    if (sel.style && sel.style[prop]) {
      wrapper.style[prop] = sel.style[prop];
      sel.style[prop] = '';
    }
  }

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ui-select-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = `<span class="ui-select-label"></span>${UI_SELECT_CARET_SVG}`;

  sel.parentNode.insertBefore(wrapper, sel);
  wrapper.appendChild(sel);
  wrapper.appendChild(trigger);

  sel.classList.add('ui-select-native');
  sel.tabIndex = -1;
  sel.setAttribute('aria-hidden', 'true');
  sel.dataset.uiSelectEnhanced = '1';
  sel._uiSelectTrigger = trigger;
  sel._uiSelectWrapper = wrapper;

  syncCustomSelect(sel);

  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openUiSelectPopover(sel);
  });
  trigger.addEventListener('keydown', (e) => {
    if (sel.disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      if (activeUiSelect !== sel) {
        e.preventDefault();
        e.stopPropagation();
        openUiSelectPopover(sel);
      }
    }
  });
  sel.addEventListener('focus', () => {
    if (trigger && !trigger.disabled && typeof trigger.focus === 'function') {
      trigger.focus();
    }
  });
  sel.addEventListener('change', () => syncCustomSelect(sel));
}

function enhanceCustomSelects(root) {
  if (!root || typeof document === 'undefined' || typeof document.createElement !== 'function') return;
  if (root.tagName === 'SELECT') {
    enhanceOneCustomSelect(root);
    return;
  }
  if (typeof root.querySelectorAll !== 'function') return;
  root.querySelectorAll('select.select').forEach((sel) => enhanceOneCustomSelect(sel));
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', (e) => {
    if (!activeUiSelect || !uiSelectPopoverEl || uiSelectPopoverEl.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeUiSelectPopover(true);
      return;
    }
    if (e.key === 'Tab') {
      closeUiSelectPopover(false);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      let next = uiSelectHighlightedIdx + 1;
      while (next < uiSelectFlatOpts.length && uiSelectFlatOpts[next].disabled) next += 1;
      if (next >= uiSelectFlatOpts.length) next = 0;
      updateUiSelectHighlight(next);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      let prev = uiSelectHighlightedIdx - 1;
      while (prev >= 0 && uiSelectFlatOpts[prev].disabled) prev -= 1;
      if (prev < 0) prev = uiSelectFlatOpts.length - 1;
      updateUiSelectHighlight(prev);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      updateUiSelectHighlight(0);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      updateUiSelectHighlight(uiSelectFlatOpts.length - 1);
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (uiSelectHighlightedIdx >= 0) {
        selectUiOptionAt(uiSelectHighlightedIdx);
      }
    }
  }, true);

  document.addEventListener('pointerdown', (e) => {
    if (!activeUiSelect || !uiSelectPopoverEl || uiSelectPopoverEl.hidden) return;
    const t = e.target;
    if (uiSelectPopoverEl.contains(t)) return;
    if (activeUiSelect._uiSelectWrapper && activeUiSelect._uiSelectWrapper.contains(t)) return;
    closeUiSelectPopover(false);
  }, true);

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => {
      if (activeUiSelect && uiSelectPopoverEl && !uiSelectPopoverEl.hidden && activeUiSelect._uiSelectTrigger) {
        positionUiSelectPopover(activeUiSelect._uiSelectTrigger, uiSelectPopoverEl);
      }
    });
    window.addEventListener('scroll', (e) => {
      if (!activeUiSelect || !uiSelectPopoverEl || uiSelectPopoverEl.hidden) return;
      if (e.target && uiSelectPopoverEl.contains(e.target)) return;
      closeUiSelectPopover(false);
    }, true);
  }

  if (typeof MutationObserver === 'function' && document.body) {
    const uiSelectObserver = new MutationObserver((mutations) => {
      if (activeUiSelect && !activeUiSelect.isConnected) {
        closeUiSelectPopover(false);
      }
      for (const m of mutations) {
        if (m.type === 'attributes' && m.target && m.target.tagName === 'SELECT') {
          syncCustomSelect(m.target);
        } else if (m.type === 'childList') {
          for (const node of Array.from(m.addedNodes || [])) {
            if (node && node.nodeType === 1) {
              enhanceCustomSelects(node);
            }
          }
        }
      }
    });
    uiSelectObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled'],
    });
    enhanceCustomSelects(document.body);
  }
}
