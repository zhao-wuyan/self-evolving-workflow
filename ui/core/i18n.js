const TABS = [
  { id: 'triage', zh: '待处理', en: 'Inbox' },
  { id: 'kb', zh: '知识库', en: 'Knowledge' },
  { id: 'telemetry', zh: '健康度', en: 'Health' },
  { id: 'sessions', zh: '会话', en: 'Sessions' },
  { id: 'codegraph', zh: '代码图', en: 'CodeGraph' },
  { id: 'doctor', zh: '配置', en: 'Settings' },
];

function detectHostLang() {
  const raw = (window.orca && typeof window.orca.locale === 'string' && window.orca.locale)
    || (typeof navigator !== 'undefined' && navigator.language)
    || 'zh-CN';
  return /^zh\b/i.test(raw) ? 'zh-CN' : 'en';
}

function resolveUiLang(pref) {
  if (pref === 'zh-CN' || pref === 'zh') return 'zh-CN';
  if (pref === 'en' || pref === 'en-US') return 'en';
  return detectHostLang();
}

const ENUM_MAP = {
  status: {
    up_to_date: ['最新', 'Up to date'],
    outdated: ['待更新', 'Outdated'],
    locally_modified: ['本地修改', 'Modified'],
    not_installed: ['未安装', 'Not installed'],
    retired: ['已移除', 'Retired'],
    synced: ['已同步', 'Synced'],
    untracked: ['未纳管', 'Untracked'],
    active: ['生效中', 'Active'],
    needs_review: ['待复核', 'Needs review'],
    deprecated: ['已退役', 'Deprecated'],
    all: ['全部', 'All'],
    open: ['进行中', 'Open'],
    completed: ['已完成', 'Completed'],
    partial: ['部分完成', 'Partial'],
    done: ['完成', 'Done'],
    done_with_concerns: ['完成(有提醒)', 'Done w/ concerns'],
    sealed: ['已封存', 'Sealed'],
    running: ['运行中', 'Running'],
    pending: ['待执行', 'Pending'],
    blocked: ['已阻塞', 'Blocked'],
    failed: ['失败', 'Failed'],
    cancelled: ['已取消', 'Cancelled'],
    skipped: ['已跳过', 'Skipped'],
    idle: ['空闲', 'Idle'],
    closed: ['已关闭', 'Closed'],
    ready: ['就绪', 'Ready'],
    contested: ['存疑', 'Contested'],
    routed: ['已路由', 'Routed'],
    applied: ['已应用', 'Applied'],
    rolled_back: ['已回滚', 'Rolled back'],
    resolved_superseded: ['已取代', 'Superseded'],
    resolved_merged: ['已合并', 'Merged'],
    dismissed: ['已忽略', 'Dismissed'],
    adopted: ['已采纳', 'Adopted'],
    helpful: ['有帮助', 'Helpful'],
    ineffective: ['无效', 'Ineffective'],
    not_applicable: ['不适用', 'N/A'],
    conflict: ['冲突', 'Conflict'],
    folded: ['已折叠', 'Folded'],
    promoted: ['已升温', 'Promoted'],
    detached: ['已分离', 'Detached'],
  },
  tier: {
    top: ['顶层活跃', 'Top Active'],
    hot: ['热记忆', 'Hot'],
    warm: ['温记忆', 'Warm'],
    fuzzy: ['模糊摘要', 'Fuzzy'],
    deep: ['深层折叠', 'Deep'],
    all: ['全部层级', 'All Tiers'],
  },
  lintCat: {
    consolidation_candidate: ['可聚簇整理', 'Consolidation Candidate'],
    stale_knowledge: ['知识陈旧', 'Stale Knowledge'],
    conflict: ['内容冲突', 'Conflict'],
    potential_conflict: ['潜在冲突', 'Potential Conflict'],
    exact_duplicate: ['完全重复', 'Exact Duplicate'],
    subset_duplicate: ['子集重复', 'Subset Duplicate'],
    needs_review: ['待复核', 'Needs Review'],
    bloated_memory: ['记忆过长', 'Bloated Memory'],
    broken_wikilink: ['失效链接', 'Broken Wikilink'],
    orphan_page: ['孤立页面', 'Orphan Page'],
    stale_code_anchor: ['代码锚点失效', 'Stale Code Anchor'],
    exposure_concentration: ['曝光过度集中', 'Exposure Concentration'],
    negative_feedback: ['负向反馈', 'Negative Feedback'],
  },
  kind: {
    constraint: ['约束', 'Constraint'],
    reference: ['参考', 'Reference'],
    episodic: ['记忆', 'Episodic'],
    fuzzy: ['模糊记忆', 'Fuzzy'],
    atomic: ['原子记忆', 'Atomic'],
    wiki: ['Wiki', 'Wiki'],
    memory: ['记忆', 'Memory'],
    candidate: ['候选', 'Candidate'],
    reminder: ['提醒', 'Reminder'],
    signal: ['信号', 'Signal'],
    evolve_signal: ['演进信号', 'Evolve Signal'],
    closeout_candidate: ['待提炼会话', 'Closeout Candidate'],
    workflow_issue: ['流程问题', 'Workflow Issue'],
    deterministic_check: ['确定性检查', 'Deterministic Check'],
  },
  op: {
    create: ['新建', 'Create'],
    update: ['更新', 'Update'],
    promote: ['晋升', 'Promote'],
    retire: ['退役', 'Retire'],
    applied: ['已应用', 'Applied'],
  },
  rel: {
    promotes_to: ['晋升', 'Promotes'],
    supersedes: ['取代', 'Supersedes'],
    merges: ['合并', 'Merges'],
    splits: ['拆分', 'Splits'],
    consolidates: ['聚簇折叠', 'Consolidates'],
    promotes_tier: ['层级升温', 'Tier Promotion'],
    conflict: ['冲突', 'Conflict'],
    overlap: ['重叠', 'Overlap'],
    independent: ['独立', 'Independent'],
  },
  scope: {
    local: ['全部(本地)', 'Local (All)'],
    project: ['当前项目', 'Project'],
    global: ['全局', 'Global'],
  },
  epiType: {
    work_fact: ['工作事实', 'Work fact'],
    verified_fix: ['已验证修复', 'Verified fix'],
    work_method: ['工作方法', 'Work method'],
    decision: ['决策记录', 'Decision'],
    error: ['错误教训', 'Error'],
    correction: ['纠错记录', 'Correction'],
    preference: ['偏好约定', 'Preference'],
  },
  route: {
    wiki: ['知识库 Wiki', 'Wiki'],
    'skill-design': ['Skill 设计', 'Skill design'],
    'skill-addition': ['Skill 增补', 'Skill addition'],
    'deterministic-check': ['确定性检查', 'Deterministic check'],
    dismissed: ['已忽略', 'Dismissed'],
  },
  verdict: {
    proceed: ['继续 (proceed)', 'Proceed'],
    fix: ['修复 (fix)', 'Fix'],
    escalate: ['升级 (escalate)', 'Escalate'],
  },
  mode: {
    analysis: ['只读分析', 'Analysis'],
    write: ['写入模式', 'Write'],
  },
};

function tr(zh, en) {
  return state.lang === 'en' ? en : zh;
}

function tEnum(group, raw) {
  if (!raw) return '';
  const key = String(raw);
  const table = ENUM_MAP[group];
  const pair = table && (table[key] || table[key.toLowerCase()]);
  if (!pair) return key;
  return state.lang === 'en' ? pair[1] : pair[0];
}

const tStatus = (v) => tEnum('status', v);
const tKind = (v) => tEnum('kind', v);
const tOp = (v) => tEnum('op', v);
const tRel = (v) => tEnum('rel', v);
const tScope = (v) => tEnum('scope', v);
const tEpiType = (v) => tEnum('epiType', v);
const tRoute = (v) => tEnum('route', v);
const tVerdict = (v) => tEnum('verdict', v);
const tMode = (v) => tEnum('mode', v);
const tTier = (v) => tEnum('tier', v);
const tLintCat = (v) => tEnum('lintCat', v);

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function formatLocalDateTime(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatDisplayTime(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? '' : formatLocalDateTime(raw);
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return '';
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? '' : formatLocalDateTime(d);
  }
  const text = String(raw).trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const plainMatch = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?$/.exec(text);
  if (plainMatch) return `${plainMatch[1]} ${plainMatch[2]}`;
  if (/^\d{10,13}$/.test(text)) {
    const n = Number(text);
    const ms = text.length <= 10 ? n * 1000 : n;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? text : formatLocalDateTime(d);
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) return text;
  return formatLocalDateTime(new Date(parsed));
}

function formatDisplayTimeRange(startRaw, endRaw) {
  const start = formatDisplayTime(startRaw);
  const end = formatDisplayTime(endRaw);
  if (!start && !end) return '';
  if (start && !end) return start;
  if (!start && end) return `→ ${end}`;
  if (start.length >= 19 && end.length >= 19 && start[10] === ' ' && end[10] === ' ' && start.slice(0, 10) === end.slice(0, 10)) {
    return `${start} → ${end.slice(11)}`;
  }
  return `${start} → ${end}`;
}
