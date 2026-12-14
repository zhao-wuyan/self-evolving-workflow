// Unified CLI version & backend capability feature matrix.
// Panel HTTP features strictly gate on `capabilities[]` from `/api/v1/health`;
// CLI-backed features prefer `capabilities[]` / response markers and fall back to SemVer.

function parseSemverTuple(raw) {
  const m = String(raw || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3] || 0),
  };
}

function compareSemverTuple(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function getBackendVersionString() {
  return (state.status && state.status.version)
    || (state.overview && state.overview.version)
    || '';
}

function getBackendCapabilities() {
  return (state.status && Array.isArray(state.status.capabilities)) ? state.status.capabilities : [];
}

function getBackendApiVersion() {
  return (state.status && typeof state.status.apiVersion === 'number') ? state.status.apiVersion : 0;
}

function hasBackendCapability(name) {
  return getBackendCapabilities().includes(name);
}

function isCliVersionAtLeast(minVersion) {
  const current = parseSemverTuple(getBackendVersionString());
  const target = parseSemverTuple(minVersion);
  if (!current || !target) return false;
  return compareSemverTuple(current, target) >= 0;
}

function hasLintTierSummary() {
  const tel = state.data && state.data.telemetry;
  return Boolean(tel && tel.lint && tel.lint.summary && typeof tel.lint.summary.episodic_hot === 'number');
}

function hasOverviewTierCounts() {
  return Boolean(state.overview && state.overview.counts && state.overview.counts.episodicByTier);
}

function hasDoctorBatchCompareField() {
  const doc = state.data && state.data.doctor;
  return Boolean(doc && doc.model && Object.prototype.hasOwnProperty.call(doc.model, 'batchCompare'));
}

const CLI_FEATURE_SPECS = [
  {
    id: 'kbTierFilter',
    label: ['知识库分层 / 主题筛选与簇内下钻', 'KB Tier/Topic Filter & Fuzzy Drill-Down'],
    desc: ['按热/温/模糊/深层与主题筛选知识库，支持模糊记忆簇内下钻和搜索展开成员。', 'Filter KB by memory tier/topic, drill down into fuzzy clusters, and expand fuzzy search hits.'],
    requirement: ['需 Panel 能力 kb-tiers（PR #6 / v0.13+）', 'Requires panel capability kb-tiers (PR #6 / v0.13+)'],
    check: () => hasBackendCapability('kb-tiers'),
  },
  {
    id: 'memoryConsolidate',
    label: ['分层记忆统计与聚簇整理', 'Memory Tiers & Fuzzy Consolidation'],
    desc: ['在健康度页展示 4 层记忆分布并执行 CLI 后台聚簇整理（预演 / 执行）。', 'Show 4-tier memory distribution in Health and run background CLI consolidation (dry-run / execute).'],
    requirement: ['需 CLI v0.11+ 或能力 kb-consolidate', 'Requires CLI v0.11+ or kb-consolidate'],
    check: () => hasBackendCapability('kb-consolidate') || hasOverviewTierCounts() || hasLintTierSummary() || isCliVersionAtLeast('0.11.0'),
  },
  {
    id: 'kbClassificationFields',
    label: ['记忆动态主题与标签编辑', 'Episodic Topic & Tags Editing'],
    desc: ['新建或编辑情景记忆时指定动态主题（topic）与标签（tags）。', 'Set dynamic topic and tags when creating or editing episodic memories.'],
    requirement: ['需 CLI v0.11+ 或能力 kb-tiers', 'Requires CLI v0.11+ or kb-tiers'],
    check: () => hasBackendCapability('kb-tiers') || hasLintTierSummary() || isCliVersionAtLeast('0.11.0'),
  },
  {
    id: 'harvestBatchCompare',
    label: ['收尾批量查重与超时参数', 'Harvest Batch Compare & Timeout'],
    desc: ['支持小批合并 Wiki 查重（--batch-compare）及单步超时控制（--timeout-ms）。', 'Supports small-batch Wiki comparison (--batch-compare) and per-step timeout (--timeout-ms).'],
    requirement: ['需 CLI v0.12+', 'Requires CLI v0.12+'],
    check: () => hasDoctorBatchCompareField() || (getBackendApiVersion() >= 1 && isCliVersionAtLeast('0.12.0')),
  },
  {
    id: 'codeOverview',
    label: ['代码图总览与核心 Hub', 'CodeGraph Overview & Hubs'],
    desc: ['展示索引文件数、符号数与高扇入热点符号总览。', 'Shows indexed file/symbol stats and top caller hub overview.'],
    requirement: ['需 CLI v0.12+（API v1）', 'Requires CLI v0.12+ (API v1)'],
    check: () => hasBackendCapability('codegraph') && (getBackendApiVersion() >= 1 || isCliVersionAtLeast('0.12.0')),
  },
  {
    id: 'hookJobsDismiss',
    label: ['Hook 作业忽略与找回', 'Hook Jobs Dismiss & Restore'],
    desc: ['一键忽略或单条忽略待处理/失败的 Hook 后台作业，并可在「已忽略」分组中随时找回重跑。', 'Dismiss individual or all pending/failed hook jobs and restore them later from the Dismissed tab.'],
    requirement: ['需 Panel 能力 hook-jobs-dismiss（PR #14）', 'Requires panel capability hook-jobs-dismiss (PR #14)'],
    check: () => hasBackendCapability('hook-jobs-dismiss'),
  },
  {
    id: 'candidatesDismiss',
    label: ['提炼候选忽略与找回', 'Harvest Candidates Dismiss & Restore'],
    desc: ['支持单条忽略（可附原因）或通过路由忽略提炼候选，并可在「已忽略」分组中随时找回。', 'Dismiss harvest candidates individually (or with a reason via route) and restore them anytime from the Dismissed tab.'],
    requirement: ['需 Panel 能力 candidates-dismiss（PR #15）', 'Requires panel capability candidates-dismiss (PR #15)'],
    check: () => hasBackendCapability('candidates-dismiss'),
  },
  {
    id: 'panelEvents',
    label: ['实时事件流（SSE）', 'Live Event Stream (SSE)'],
    desc: ['后端状态变化时通过 SSE 实时推送刷新信号。', 'Pushes live refresh signals via SSE when backend state changes.'],
    requirement: ['需 CLI v0.12+（events 能力）', 'Requires CLI v0.12+ (events capability)'],
    check: () => hasBackendCapability('events') || getBackendApiVersion() >= 1,
  },
];

const CLI_FEATURE_MAP = Object.fromEntries(CLI_FEATURE_SPECS.map((spec) => [spec.id, spec]));

function isFeatureSupported(featureId) {
  const spec = CLI_FEATURE_MAP[featureId];
  if (!spec) return false;
  try {
    return Boolean(spec.check());
  } catch {
    return false;
  }
}

function getFeatureSupportList() {
  return CLI_FEATURE_SPECS.map((spec) => ({
    id: spec.id,
    label: tr(spec.label[0], spec.label[1]),
    desc: tr(spec.desc[0], spec.desc[1]),
    requirement: tr(spec.requirement[0], spec.requirement[1]),
    supported: isFeatureSupported(spec.id),
  }));
}

function sanitizeUnsupportedFeatureState() {
  if (!isFeatureSupported('kbTierFilter')) {
    state.kbTier = 'top';
    state.kbTopic = '';
    state.kbTopicDropdownOpen = false;
    state.kbTopicFilter = '';
    state.kbWithinFuzzyId = '';
    state.kbWithinFuzzyLabel = '';
    state.kbExpandFuzzy = false;
    state.kbTopics = null;
    state.kbTopicsScope = '';
  }
}
