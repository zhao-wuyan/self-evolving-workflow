import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MemoryStore,
  classifyMemoryDynamic,
  consolidateMemories,
  getKnowledgeLineage,
  lintKnowledge,
  listConflicts,
  maybeAutoConsolidate,
} from 'self-evolving-workflow';
import { KnowledgeStore } from '../dist/kb.js';
import { unifiedSearch } from '../dist/search.js';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('../dist/workflow-cli.js', import.meta.url));
const DAY_MS = 86_400_000;

async function makeTempDir(t, prefix = 'evolve-fuzzy-', onClose) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await onClose?.();
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('dynamic classification infers topics from paths/terms and reuses active clusters', () => {
  const first = classifyMemoryDynamic({
    content: 'In src/memory.ts SQLite WAL checkpoint failed with SQLITE_BUSY during parallel writes',
  });
  assert.ok(first.topic.length > 0);
  assert.ok(first.tags.includes('memory') || first.tags.includes('sqlite'));

  const second = classifyMemoryDynamic(
    { content: 'Retry SQLite WAL busy handler when memory store runs concurrent compaction' },
    [{ name: 'sqlite-wal-locking', keywords: ['sqlite', 'wal', 'memory', 'busy'] }],
  );
  assert.equal(second.topic, 'sqlite-wal-locking');
});

test('extractive consolidation folds non-conflicting cold memories without deleting them and isolates conflicts', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-ext-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  const m1 = await memory.create({
    id: 'mem-win-1',
    content: 'On Windows Node v22 fs.rmSync fails immediately with EBUSY_WIN_01 when worker holds cwd',
    type: 'verified_fix',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync', 'ebusy'],
  });
  const m2 = await memory.create({
    id: 'mem-win-2',
    content: 'Use fs/promises rm with retryDelay on Windows to avoid EBUSY directory lock errors',
    type: 'verified_fix',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync', 'ebusy'],
  });
  const m3 = await memory.create({
    id: 'mem-win-3',
    content: 'Detached Windows worker process locks temp workspace until exit causing rmSync EBUSY',
    type: 'work_fact',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync', 'ebusy'],
  });
  // 一对立场相反的冲突记忆，不应被混入模糊记忆
  const c1 = await memory.create({
    id: 'mem-conflict-1',
    content: 'Always enable auto retry for Windows rmSync lock cleanup in test hooks',
    type: 'work_fact',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync'],
  });
  const c2 = await memory.create({
    id: 'mem-conflict-2',
    content: 'Never enable auto retry for Windows rmSync lock cleanup in test hooks',
    type: 'work_fact',
    topic: 'windows-fs',
    tags: ['windows', 'rmsync'],
  });

  // 模拟 120 天后进入冷衰减区间
  const futureMs = Date.now() + 120 * DAY_MS;
  const report = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 3,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: futureMs,
  });

  assert.equal(report.effective_mode, 'extractive');
  assert.equal(report.summary.fuzzy_created, 1);
  assert.equal(report.summary.members_folded, 3);
  assert.equal(report.summary.skipped_conflicts, 2);
  assert.ok(report.skipped_conflict_ids.includes(c1.id));
  assert.ok(report.skipped_conflict_ids.includes(c2.id));

  const fuzzyId = report.actions[0].fuzzyId;
  const fuzzyRec = memory.get(fuzzyId, { trackUsage: false });
  assert.ok(fuzzyRec);
  assert.equal(fuzzyRec.tier, 'fuzzy');
  assert.equal(fuzzyRec.recordKind, 'fuzzy');
  assert.equal(fuzzyRec.synthesisMode, 'extractive');
  assert.equal(fuzzyRec.fuzzyMemberCount, 3);

  // 原记忆均未删除，而是下沉为 deep
  for (const id of [m1.id, m2.id, m3.id]) {
    const rec = memory.get(id, { trackUsage: false });
    assert.ok(rec, `original memory ${id} should be preserved`);
    assert.equal(rec.status, 'active');
    assert.equal(rec.tier, 'deep');
    assert.deepEqual(rec.parentFuzzyIds, [fuzzyId]);
  }

  // 顶层检索命中模糊记忆，不直接暴露 deep 底层成员
  const topSearch = await memory.search('Windows rmSync EBUSY', { nowMs: futureMs, trackUsage: false });
  assert.ok(topSearch.results.some(hit => hit.id === fuzzyId));
  assert.ok(!topSearch.results.some(hit => hit.tier === 'deep'));

  // 精确字面量搜索也能命中模糊记忆（exactValues 聚合索引）
  const exactSearch = await memory.search('EBUSY_WIN_01', { nowMs: futureMs, trackUsage: false });
  assert.ok(exactSearch.results.some(hit => hit.id === fuzzyId));

  // 在模糊记忆内继续搜索（drill-down）可搜出底层 deep 记忆
  const innerSearch = await memory.search('Detached worker process', {
    withinFuzzyId: fuzzyId,
    nowMs: futureMs,
    trackUsage: false,
  });
  assert.ok(innerSearch.results.some(hit => hit.id === m3.id && hit.tier === 'deep'));

  // 开启 expandFuzzy 可一步返回模糊记忆及其最相关子成员
  const expanded = await memory.search('Detached worker process', {
    expandFuzzy: true,
    nowMs: futureMs,
    trackUsage: false,
  });
  const fuzzyHit = expanded.results.find(hit => hit.id === fuzzyId);
  assert.ok(fuzzyHit?.expandedMembers?.some(member => member.id === m3.id));

  // 读取命中底层记忆 → 自动从 deep 升至 warm（带冷却保护期）
  const readOnce = memory.get(m3.id, { trackUsage: true, nowMs: futureMs });
  assert.equal(readOnce?.tier, 'warm');
  assert.ok(readOnce?.cooldownUntil);
  assert.equal(memory.get(fuzzyId, { trackUsage: false })?.fuzzyMemberCount, 2);

  // 升温后回到顶层检索可见
  const afterPromoteSearch = await memory.search('Detached worker process', { nowMs: futureMs, trackUsage: false });
  assert.ok(afterPromoteSearch.results.some(hit => hit.id === m3.id && hit.tier === 'warm'));

  // 再次读取 warm 记忆 → 升至 hot
  const readTwice = memory.get(m3.id, { trackUsage: true, nowMs: futureMs + 1000 });
  assert.equal(readTwice?.tier, 'hot');

  // 冷却保护期内再次整理，不会把刚升回热层的 m3 立刻重新折叠
  const secondRun = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 2,
    nowMs: futureMs + 2 * DAY_MS,
  });
  assert.equal(secondRun.summary.members_folded, 0);
  assert.equal(memory.get(m3.id, { trackUsage: false })?.tier, 'hot');

  // 血缘检查
  const lineage = getKnowledgeLineage(dir, fuzzyId);
  assert.equal(lineage.consolidates.length, 3);
});

test('multi-parent fuzzy ownership preserves shared members when one fuzzy shell archives', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-multi-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  const shared = await memory.create({
    id: 'mem-shared',
    content: 'SQLite FTS5 indexing on Windows requires retry on EBUSY file lock',
    topic: 'sqlite',
    tags: ['sqlite', 'windows'],
  });
  const winA = await memory.create({
    id: 'mem-win-a',
    content: 'Windows file lock prevents immediate temp folder deletion',
    topic: 'windows',
    tags: ['windows'],
  });
  const sqlA = await memory.create({
    id: 'mem-sql-a',
    content: 'SQLite FTS5 unicode61 tokenizer splits CJK bigrams',
    topic: 'sqlite',
    tags: ['sqlite'],
  });
  const sqlB = await memory.create({
    id: 'mem-sql-b',
    content: 'SQLite WAL mode improves concurrent read latency for memory search',
    topic: 'sqlite',
    tags: ['sqlite'],
  });

  const fWin = await memory.create({
    id: 'fuzzy-windows-1',
    content: '[模糊记忆 · windows] Windows file locks',
    recordKind: 'fuzzy',
    tier: 'fuzzy',
    topic: 'windows',
    synthesisMode: 'extractive',
  });
  const fSql = await memory.create({
    id: 'fuzzy-sqlite-1',
    content: '[模糊记忆 · sqlite] SQLite indexing and WAL',
    recordKind: 'fuzzy',
    tier: 'fuzzy',
    topic: 'sqlite',
    synthesisMode: 'extractive',
  });

  // shared 同时归属两个模糊记忆（多归属）
  memory.linkFuzzyMembers(fWin.id, [shared.id, winA.id]);
  memory.linkFuzzyMembers(fSql.id, [shared.id, sqlA.id, sqlB.id]);

  assert.deepEqual(memory.getParentFuzzyIds(shared.id), [fSql.id, fWin.id]);
  assert.equal(memory.get(fWin.id, { trackUsage: false })?.fuzzyMemberCount, 2);
  assert.equal(memory.get(fSql.id, { trackUsage: false })?.fuzzyMemberCount, 3);

  // 从两个模糊记忆内下钻都能搜到 shared
  const hitFromWin = await memory.search('EBUSY', { withinFuzzyId: fWin.id, trackUsage: false });
  const hitFromSql = await memory.search('EBUSY', { withinFuzzyId: fSql.id, trackUsage: false });
  assert.equal(hitFromWin.results[0]?.id, shared.id);
  assert.equal(hitFromSql.results[0]?.id, shared.id);

  // 读取 winA 导致 fWin 仅剩 1 条 folded 成员（< 2），fWin 应自动归档，
  // 但 shared 仍归属活跃的 fSql，因此 shared 必须保持 deep 而不被错误释放！
  const promotedWinA = memory.get(winA.id, { trackUsage: true });
  assert.equal(promotedWinA?.tier, 'warm');
  assert.equal(memory.get(fWin.id, { trackUsage: false })?.status, 'archived');
  assert.equal(memory.get(shared.id, { trackUsage: false })?.tier, 'deep');
  assert.deepEqual(memory.getParentFuzzyIds(shared.id), [fSql.id]);
});

test('LLM consolidation synthesizes summaries, flags hidden conflicts, and falls back in auto mode', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-llm-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  await memory.create({ id: 'llm-1', content: 'Billing API timeout happens at 30s gateway idle limit', topic: 'billing-api', tags: ['billing', 'timeout'] });
  await memory.create({ id: 'llm-2', content: 'Billing API keepalive pool should refresh before 25s', topic: 'billing-api', tags: ['billing', 'timeout'] });
  await memory.create({ id: 'llm-3', content: 'Billing API retries must be idempotent with request-id header', topic: 'billing-api', tags: ['billing', 'timeout'] });
  await memory.create({ id: 'llm-4', content: 'Billing API retry should omit idempotency key for batch calls', topic: 'billing-api', tags: ['billing', 'timeout'] });

  const futureMs = Date.now() + 90 * DAY_MS;

  // 1) auto 模式遇到 LLM 故障时优雅降级为 extractive
  const failingLlm = {
    async chat() { throw new Error('simulated local model offline'); },
  };
  const fallbackReport = await consolidateMemories(memory, {
    mode: 'auto',
    minClusterSize: 3,
    llm: failingLlm,
    nowMs: futureMs,
  });
  assert.equal(fallbackReport.effective_mode, 'extractive');
  assert.equal(fallbackReport.summary.fuzzy_created, 1);
  assert.match(fallbackReport.actions[0].fallbackReason ?? '', /offline/);
  const createdFuzzyId = fallbackReport.actions[0].fuzzyId;

  // 2) 当 LLM 恢复时，auto 模式将已有 extractive 模糊记忆升级为 llm，并记录 LLM 检出的隐性冲突
  const workingLlm = {
    async chat() {
      return JSON.stringify({
        topic: 'billing-api-resilience',
        tags: ['billing', 'timeout', 'idempotency'],
        summary: 'Billing API 在 30s 网关空闲超时前需于 25s 刷新连接池，且重试必须携带幂等 request-id。',
        conflict_ids: ['llm-3', 'llm-4'],
      });
    },
  };
  const upgradedReport = await consolidateMemories(memory, {
    mode: 'auto',
    minClusterSize: 2,
    llm: workingLlm,
    telemetryRoot: dir,
    scope: 'project',
    nowMs: futureMs + 1000,
  });
  assert.equal(upgradedReport.summary.fuzzy_upgraded_llm, 1);
  assert.equal(upgradedReport.llm_conflicts_detected.length, 1);
  const upgradedRec = memory.get(createdFuzzyId, { trackUsage: false });
  assert.equal(upgradedRec?.synthesisMode, 'llm');
  assert.equal(upgradedRec?.topic, 'billing-api-resilience');
  assert.match(upgradedRec?.content ?? '', /25s/);
  const recordedConflicts = listConflicts(dir, { status: 'open' });
  assert.ok(recordedConflicts.some(c => c.detected_by === 'kb_consolidate'));
});

test('maybeAutoConsolidate triggers automatically at threshold and respects throttling', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-auto-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  for (let i = 1; i <= 4; i++) {
    await memory.create({
      id: `auto-${i}`,
      content: `Cache invalidation pattern ${i} for redis session store keys`,
      topic: 'redis-cache',
      tags: ['redis', 'cache'],
    });
  }

  const futureMs = Date.now() + 100 * DAY_MS;
  // 低于阈值不触发
  const skipped = await maybeAutoConsolidate(memory, {
    autoThreshold: 10,
    minClusterSize: 3,
    minIntervalMs: 0,
    nowMs: futureMs,
    throttleKey: `test-auto-skip-${dir}`,
  });
  assert.equal(skipped.triggered, false);
  assert.equal(skipped.reason, 'below_threshold');

  // 达到阈值自动触发非 LLM 整理
  const ran = await maybeAutoConsolidate(memory, {
    autoThreshold: 4,
    minClusterSize: 3,
    minIntervalMs: 60_000,
    telemetryRoot: dir,
    nowMs: futureMs,
    throttleKey: `test-auto-run-${dir}`,
  });
  assert.equal(ran.triggered, true);
  assert.equal(ran.report?.summary.fuzzy_created, 1);
  assert.equal(ran.report?.summary.members_folded, 4);

  // 节流窗口内不会重复触发
  const throttled = await maybeAutoConsolidate(memory, {
    autoThreshold: 1,
    minClusterSize: 2,
    minIntervalMs: 60_000,
    nowMs: futureMs + 5_000,
    throttleKey: `test-auto-run-${dir}`,
  });
  assert.equal(throttled.triggered, false);
  assert.equal(throttled.reason, 'throttled');
});

test('CLI supports kb consolidate, kb topics, --within drilldown, --members, promotion on kb get, and lint tiers', async t => {
  const dir = await makeTempDir(t, 'evolve-fuzzy-cli-');
  const runCli = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args, '--root', dir, '--scope', 'project'], {
      env: { ...process.env, EVOLVE_AUTO_CONSOLIDATE: '0' },
    });
    return stdout;
  };

  await runCli(['kb', 'add', '--kind', 'episodic', '--topic', 'deploy-k8s', '--tag', 'k8s', '--tag', 'probe', 'Kubernetes readinessProbe timeout must be under 5s for rolling deploys']);
  await runCli(['kb', 'add', '--kind', 'episodic', '--topic', 'deploy-k8s', '--tag', 'k8s', '--tag', 'probe', 'Kubernetes livenessProbe initialDelaySeconds needs 20s for cold JVM boot']);
  await runCli(['kb', 'add', '--kind', 'episodic', '--topic', 'deploy-k8s', '--tag', 'k8s', '--tag', 'probe', 'Kubernetes preStop sleep 10s prevents 502 errors during pod termination']);

  const consOut = JSON.parse(await runCli(['kb', 'consolidate', '--mode', 'extractive', '--force-fold', '--min-cluster', '3']));
  assert.equal(consOut.summary.fuzzy_created, 1);
  assert.equal(consOut.summary.members_folded, 3);
  const fuzzyId = consOut.actions[0].fuzzyId;

  // kb topics
  const topicsOut = JSON.parse(await runCli(['kb', 'topics']));
  assert.equal(topicsOut.total, 1);
  assert.equal(topicsOut.topics[0].topic, 'deploy-k8s');
  assert.equal(topicsOut.topics[0].fuzzy, 1);
  assert.equal(topicsOut.topics[0].deep, 3);

  // 顶层搜索命中模糊记忆，compact 模式包含徽章和下钻提示
  const compactSearch = await runCli(['kb', 'search', 'Kubernetes probe', '--format', 'compact']);
  assert.match(compactSearch, /\[FUZZY · 3 members\]/);
  assert.match(compactSearch, /drilldown: evolve kb search "<query>" --within/);

  // kb get --members 列出成员
  const fuzzyDetail = JSON.parse(await runCli(['kb', 'get', fuzzyId, '--members']));
  assert.equal(fuzzyDetail.fuzzyMembers.length, 3);

  // --within 在模糊记忆内继续搜索
  const drillJson = JSON.parse(await runCli(['kb', 'search', 'preStop 502', '--within', fuzzyId]));
  assert.equal(drillJson.results.length, 1);
  const memberShortId = drillJson.results[0].id;
  assert.equal(drillJson.results[0].tier, 'deep');

  // kb get 读取底层成员后自动提升至 warm
  const promoted = JSON.parse(await runCli(['kb', 'get', memberShortId]));
  assert.equal(promoted.tier, 'warm');

  // unified search --within 也支持下钻
  const unifiedStore = new KnowledgeStore([{ scope: 'project', root: dir, memory: new MemoryStore(join(dir, '.evolve', 'memory.db'), { readOnly: true }) }]);
  try {
    const uniRes = await unifiedSearch({ kb: unifiedStore }, 'readinessProbe', { scope: 'project', withinFuzzyId: fuzzyId });
    assert.equal(uniRes.mode, 'merged');
    assert.equal(uniRes.results.length, 1);
    assert.match(uniRes.results[0].content, /readinessProbe/);

    // lint 报告包含各层统计
    const lint = lintKnowledge({ root: dir, scope: 'project', layers: unifiedStore.getLayers() });
    assert.equal(lint.summary.episodic_fuzzy, 1);
    assert.equal(lint.summary.episodic_deep, 2);
    assert.equal(lint.summary.episodic_warm, 1);
  } finally {
    for (const l of unifiedStore.getLayers()) l.memory?.close();
  }
});

test('consolidateMemories does not resurrect a fuzzy record deleted during LLM absorption', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-race-del-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  for (let i = 1; i <= 3; i++) {
    await memory.create({
      id: `del-seed-${i}`,
      content: `SQLite WAL checkpoint tuning rule ${i} for panel concurrency`,
      topic: 'sqlite-wal',
      tags: ['sqlite', 'wal'],
    });
  }
  const seedReport = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 3,
    forceFold: true,
  });
  assert.equal(seedReport.summary.fuzzy_created, 1);
  const fuzzyId = seedReport.actions[0].fuzzyId;

  // 新增一条待吸收成员，随后在 LLM 等待期间模拟并发删除该模糊记忆
  await memory.create({
    id: 'del-extra-4',
    content: 'SQLite WAL autocheckpoint interval rule 4 for panel concurrency',
    topic: 'sqlite-wal',
    tags: ['sqlite', 'wal'],
  });

  let deletedDuringLlm = false;
  const racingLlm = {
    async chat() {
      if (!deletedDuringLlm) {
        deletedDuringLlm = true;
        assert.equal(memory.delete(fuzzyId), true);
      }
      return JSON.stringify({
        topic: 'sqlite-wal',
        tags: ['sqlite', 'wal'],
        summary: 'Consolidated SQLite WAL concurrency rules.',
        conflict_ids: [],
      });
    },
  };

  const report = await consolidateMemories(memory, {
    mode: 'llm',
    minClusterSize: 3,
    forceFold: true,
    llm: racingLlm,
  });

  assert.equal(deletedDuringLlm, true);
  assert.equal(report.summary.fuzzy_updated, 0);
  assert.equal(memory.get(fuzzyId, { trackUsage: false }), undefined, 'Deleted fuzzy record must not be recreated');
  const extra = memory.get('del-extra-4', { trackUsage: false });
  assert.ok(extra);
  assert.notEqual(extra.tier, 'deep', 'New member must not be folded into a deleted fuzzy record');
});

test('consolidateMemories excludes concurrently modified members during LLM synthesis without folding stale content', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-race-upd-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  for (let i = 1; i <= 4; i++) {
    await memory.create({
      id: `upd-race-${i}`,
      content: `HTTP proxy retry policy note ${i} for upstream worker timeout`,
      topic: 'http-proxy',
      tags: ['http', 'proxy', 'retry'],
    });
  }

  let llmCalls = 0;
  const racingLlm = {
    async chat() {
      llmCalls++;
      if (llmCalls === 1) {
        // 首次 LLM 等待期间，并发修改 upd-race-4 的内容
        await memory.update('upd-race-4', {
          content: 'UPDATED LIVE: HTTP proxy must never auto-retry non-idempotent POST requests',
        });
      }
      return JSON.stringify({
        topic: 'http-proxy',
        tags: ['http', 'proxy', 'retry'],
        summary: `Proxy retry policy synthesis pass ${llmCalls}.`,
        conflict_ids: [],
      });
    },
  };

  const report = await consolidateMemories(memory, {
    mode: 'llm',
    minClusterSize: 3,
    forceFold: true,
    llm: racingLlm,
  });

  assert.equal(llmCalls, 2, 'Should re-synthesize once excluding the concurrently updated member');
  assert.equal(report.summary.fuzzy_created, 1);
  assert.equal(report.summary.members_folded, 3);
  const createdAction = report.actions.find(a => a.action === 'create');
  assert.ok(createdAction);
  assert.equal(createdAction.memberIds.includes('upd-race-4'), false);
  const createdFuzzy = memory.get(createdAction.fuzzyId, { trackUsage: false });
  assert.ok(createdFuzzy);
  assert.match(createdFuzzy.content, /Proxy retry policy synthesis pass 2\./);

  const updatedMember = memory.get('upd-race-4', { trackUsage: false });
  assert.ok(updatedMember);
  assert.notEqual(updatedMember.tier, 'deep', 'Concurrently modified member must not be folded under stale summary');
  assert.match(updatedMember.content, /UPDATED LIVE/);
  assert.equal(memory.get('upd-race-1', { trackUsage: false })?.tier, 'deep');
  assert.equal(memory.get('upd-race-2', { trackUsage: false })?.tier, 'deep');
  assert.equal(memory.get('upd-race-3', { trackUsage: false })?.tier, 'deep');
});

test('consolidateMemories refreshes folded membership on concurrent absorption and keeps all folded members in summary', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-race-absorb-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  for (let i = 1; i <= 3; i++) {
    await memory.create({
      id: `abs-seed-${i}`,
      content: `Worker queue backoff policy ${i} for retry scheduler latency`,
      topic: 'queue-backoff',
      tags: ['queue', 'backoff', 'retry'],
    });
  }
  const seed = await consolidateMemories(memory, { mode: 'extractive', minClusterSize: 3, forceFold: true });
  const fuzzyId = seed.actions[0].fuzzyId;

  await memory.create({
    id: 'abs-new-a',
    content: 'Worker queue backoff policy A for retry scheduler latency',
    topic: 'queue-backoff',
    tags: ['queue', 'backoff', 'retry'],
  });

  let calls = 0;
  const prompts = [];
  const racingLlm = {
    async chat({ prompt }) {
      calls++;
      prompts.push(prompt);
      if (calls === 1) {
        // 模拟另一并发 run 在本轮综合期间向同一 fuzzy 记录折入了新成员 abs-concurrent-d
        await memory.create({
          id: 'abs-concurrent-d',
          content: 'CONCURRENT MEMBER D: Worker queue backoff cap at 60s',
          topic: 'queue-backoff',
          tags: ['queue', 'backoff', 'retry'],
        });
        memory.linkFuzzyMembers(fuzzyId, ['abs-concurrent-d'], { foldMembers: true });
      }
      return JSON.stringify({
        topic: 'queue-backoff',
        tags: ['queue', 'backoff', 'retry'],
        summary: calls === 1 ? 'Stale summary missing D.' : 'Refreshed summary including D and A.',
        conflict_ids: [],
      });
    },
  };

  const report = await consolidateMemories(memory, {
    mode: 'llm',
    minClusterSize: 3,
    forceFold: true,
    llm: racingLlm,
  });

  assert.equal(calls, 2, 'Should reject stale membership and re-synthesize with refreshed folded members');
  assert.match(prompts[1], /abs-concurrent-d/, 'Retry synthesis prompt must include concurrently folded member D');
  assert.equal(report.summary.fuzzy_updated, 1);
  const absorbAction = report.actions.find(a => a.action === 'absorb');
  assert.ok(absorbAction);
  assert.ok(absorbAction.memberIds.includes('abs-concurrent-d'));
  assert.ok(absorbAction.memberIds.includes('abs-new-a'));
  const saved = memory.getExact(fuzzyId);
  assert.match(saved?.content ?? '', /Refreshed summary including D and A\./);
});

test('consolidateMemories rejects commit on fuzzy classification edits or same-ID replacement, and discards uncommitted conflicts', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-race-guards-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  for (let i = 1; i <= 3; i++) {
    await memory.create({
      id: `cls-seed-${i}`,
      content: `TLS cert rotation procedure ${i} for edge ingress proxy`,
      topic: 'tls-rotation',
      tags: ['tls', 'cert'],
    });
  }
  const seed = await consolidateMemories(memory, { mode: 'extractive', minClusterSize: 3, forceFold: true });
  const fuzzyId = seed.actions[0].fuzzyId;

  await memory.create({
    id: 'cls-new-4',
    content: 'TLS cert rotation procedure 4 for edge ingress proxy',
    topic: 'tls-rotation',
    tags: ['tls', 'cert'],
  });

  // 1) LLM 等待期间编辑 fuzzy 分类并模拟 LLM 报出冲突：提交应被拒绝，分类编辑保留，且被丢弃综合的冲突不入 telemetry/report
  const clsRaceLlm = {
    async chat() {
      memory.updateClassification(fuzzyId, { topic: 'tls-custom-topic', tags: ['tls', 'manual'] });
      return JSON.stringify({
        topic: 'tls-rotation',
        tags: ['tls', 'cert'],
        summary: 'Should not overwrite manual classification.',
        conflict_ids: ['cls-seed-1', 'cls-seed-2'],
      });
    },
  };
  const clsReport = await consolidateMemories(memory, {
    mode: 'llm',
    minClusterSize: 2,
    forceFold: true,
    llm: clsRaceLlm,
    telemetryRoot: dir,
    scope: 'project',
  });
  assert.equal(clsReport.summary.fuzzy_updated, 0);
  assert.equal(clsReport.llm_conflicts_detected.length, 0, 'Discarded synthesis conflicts must not leak to report');
  assert.equal(listConflicts(dir, { status: 'open' }).length, 0, 'Discarded synthesis conflicts must not leak to telemetry');
  const afterCls = memory.getExact(fuzzyId);
  assert.equal(afterCls?.topic, 'tls-custom-topic');
  assert.deepEqual(afterCls?.tags, ['tls', 'manual']);

  // 2) 同 ID 删除并重建（version 重置为 1）：creation_token 变化必须拦截旧提交，绝不覆盖替换记录
  const replaceRaceLlm = {
    async chat() {
      assert.equal(memory.delete(fuzzyId), true);
      await memory.create({
        id: fuzzyId,
        content: 'Brand-new replacement fuzzy record with same ID',
        type: 'fuzzy_summary',
        tier: 'fuzzy',
        recordKind: 'fuzzy',
        topic: 'tls-custom-topic',
        tags: ['tls', 'manual'],
      });
      return JSON.stringify({
        topic: 'tls-custom-topic',
        tags: ['tls', 'manual'],
        summary: 'Stale summary from before delete+reinsert.',
        conflict_ids: [],
      });
    },
  };
  const replaceReport = await consolidateMemories(memory, {
    mode: 'llm',
    minClusterSize: 3,
    forceFold: true,
    llm: replaceRaceLlm,
  });
  assert.equal(replaceReport.summary.fuzzy_updated, 0);
  const replacement = memory.getExact(fuzzyId);
  assert.equal(replacement?.version, 1);
  assert.equal(replacement?.content, 'Brand-new replacement fuzzy record with same ID');
});

test('consolidateMemories honors read-promotion cooldown before multi-parent reuse and avoids prefix-match misreads', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-cooldown-exact-', () => memory?.close());
  memory = new MemoryStore(join(dir, 'memory.db'));

  // 1) 建立两个独立既有模糊记忆：pg-vacuum 与 redis-snap
  const pgSeeds = [
    'Postgres vacuum autovacuum freeze threshold prevents transaction wraparound outages on primary tables',
    'Postgres vacuum autovacuum cost limit should stay balanced with WAL write throughput on busy replicas',
    'Postgres vacuum autovacuum analyze scale factor helps planner statistics track append heavy partitions',
  ];
  const rdSeeds = [
    'Redis snapshot bgsave fork copyonwrite spikes memory usage when write rates peak during backups',
    'Redis snapshot bgsave disk flush latency increases when transparent huge pages remain enabled on Linux',
    'Redis snapshot bgsave schedule should stagger across cluster shards to avoid simultaneous IO stalls',
  ];
  for (let i = 0; i < pgSeeds.length; i++) {
    await memory.create({
      id: `pg-seed-${i + 1}`,
      content: pgSeeds[i],
      topic: 'pg-vacuum',
      tags: ['postgres', 'vacuum', 'freeze'],
    });
  }
  for (let i = 0; i < rdSeeds.length; i++) {
    await memory.create({
      id: `rd-seed-${i + 1}`,
      content: rdSeeds[i],
      topic: 'redis-snap',
      tags: ['redis', 'snapshot', 'bgsave'],
    });
  }
  const seed = await consolidateMemories(memory, { mode: 'extractive', minClusterSize: 3, forceFold: true });
  assert.equal(seed.summary.fuzzy_created, 2);

  // 2) 添加跨 pg-vacuum 与 redis-snap 的共享成员 shared-cd，规划阶段将被分配到两个父模糊记忆
  await memory.create({
    id: 'shared-cd',
    content: 'Postgres vacuum autovacuum freeze wraparound overlaps with Redis snapshot bgsave fork copyonwrite spikes',
    topic: 'pg-vacuum',
    tags: ['postgres', 'vacuum', 'freeze', 'redis', 'snapshot', 'bgsave'],
  });

  const futureMs = Date.now() + 90 * DAY_MS;
  let promotedMidRun = false;
  let absorbCallsWithShared = 0;
  const origCommit = memory.commitFuzzyConsolidation.bind(memory);
  memory.commitFuzzyConsolidation = async (input) => {
    const res = await origCommit(input);
    // 在第一个父模糊记忆提交将 shared-cd 折入 deep 后、第二个父模糊记忆读取刷新前，触发带追踪读取 promote + 冷却期
    if (res.committed && !promotedMidRun && memory.getExact('shared-cd')?.tier === 'deep') {
      const promoted = memory.get('shared-cd', { trackUsage: true, nowMs: futureMs });
      assert.equal(promoted?.tier, 'warm');
      assert.ok(promoted?.cooldownUntil);
      promotedMidRun = true;
    }
    return res;
  };

  const llm = {
    async chat({ prompt }) {
      if (/shared-cd/.test(prompt)) absorbCallsWithShared++;
      const topic = /Redis snapshot/i.test(prompt) ? 'redis-snap' : 'pg-vacuum';
      return JSON.stringify({
        topic,
        tags: [topic],
        summary: `Consolidated ${topic} summary.`,
        conflict_ids: [],
      });
    },
  };

  await consolidateMemories(memory, {
    mode: 'llm',
    minClusterSize: 3,
    maxFuzzyParents: 2,
    upgradeExtractiveWithLlm: false,
    llm,
    nowMs: futureMs,
  });

  assert.equal(promotedMidRun, true, 'Expected shared-cd to be folded by first parent and promoted before second parent');
  assert.equal(absorbCallsWithShared, 1, 'Second parent must skip member with active read-promotion cooldown');
  const shared = memory.getExact('shared-cd');
  assert.ok(shared);
  assert.equal(shared.tier, 'warm', 'Promoted member with active cooldown must stay warm and not be re-folded');

  // 精确 ID 读取不会误命中同前缀记录
  await memory.create({ id: 'deadbeef0001', content: 'Longer hex ID record' });
  assert.equal(memory.getExact('deadbeef'), undefined);
  assert.equal(memory.getExact('deadbeef0001')?.id, 'deadbeef0001');
});

test('commitFuzzyConsolidation isolates creation_token check, re-activates archived fuzzy IDs, checks member topic, and reports skipped dryRun conflicts', async t => {
  let memory;
  const dir = await makeTempDir(t, 'evolve-fuzzy-minor-guards-', () => memory?.close());
  const dbPath = join(dir, 'memory.db');
  memory = new MemoryStore(dbPath);
  const { DatabaseSync } = await import('../dist/common.js');

  // 1) 构造初始模糊簇
  const seeds = [
    'gRPC keepalive ping interval prevents idle NAT timeout drops across ingress load balancers',
    'gRPC keepalive permit without calls must be aligned between client channel and server policy',
    'gRPC keepalive max connection age jitter avoids synchronized reconnect storms during deploys',
  ];
  for (let i = 0; i < seeds.length; i++) {
    await memory.create({
      id: `grpc-seed-${i + 1}`,
      content: seeds[i],
      topic: 'grpc-keepalive',
      tags: ['grpc', 'keepalive'],
    });
  }
  const initial = await consolidateMemories(memory, { mode: 'extractive', minClusterSize: 3, forceFold: true });
  assert.equal(initial.summary.fuzzy_created, 1);
  const fuzzyId = initial.actions[0].fuzzyId;

  // 2) 独立验证 creation_token：保持 created_at / version / content / topic / tags / foldedMemberIds 全相同，仅改变 creation_token
  const oldSnapshot = memory.getFuzzyCommitSnapshot(fuzzyId);
  assert.ok(oldSnapshot);
  assert.ok(oldSnapshot.expectedFuzzy.creationToken);
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb.prepare(`UPDATE memory_records SET creation_token = ? WHERE id = ?`)
      .run('replaced-creation-token-only', fuzzyId);
  } finally {
    rawDb.close();
  }
  const newSnapshot = memory.getFuzzyCommitSnapshot(fuzzyId);
  assert.ok(newSnapshot);
  assert.equal(newSnapshot.expectedFuzzy.version, oldSnapshot.expectedFuzzy.version);
  assert.equal(newSnapshot.expectedFuzzy.createdAt, oldSnapshot.expectedFuzzy.createdAt);
  assert.equal(newSnapshot.expectedFuzzy.content, oldSnapshot.expectedFuzzy.content);
  assert.equal(newSnapshot.expectedFuzzy.topic, oldSnapshot.expectedFuzzy.topic);
  assert.deepEqual(newSnapshot.expectedFuzzy.tags, oldSnapshot.expectedFuzzy.tags);
  assert.deepEqual(newSnapshot.expectedFuzzy.foldedMemberIds, oldSnapshot.expectedFuzzy.foldedMemberIds);
  assert.notEqual(newSnapshot.expectedFuzzy.creationToken, oldSnapshot.expectedFuzzy.creationToken);

  const rejectedByToken = await memory.commitFuzzyConsolidation({
    fuzzyInput: {
      id: fuzzyId,
      content: 'Attempted commit using stale creation token',
      type: 'fuzzy_summary',
      tier: 'fuzzy',
      recordKind: 'fuzzy',
      topic: oldSnapshot.expectedFuzzy.topic,
      tags: [...oldSnapshot.expectedFuzzy.tags],
    },
    expectedFuzzy: oldSnapshot.expectedFuzzy,
    expectedMembers: [],
  });
  assert.equal(rejectedByToken.committed, false);
  assert.equal(rejectedByToken.reason, 'fuzzy_missing_or_changed');

  const acceptedWithNewToken = await memory.commitFuzzyConsolidation({
    fuzzyInput: {
      id: fuzzyId,
      content: 'Committed with matching creation token',
      type: 'fuzzy_summary',
      tier: 'fuzzy',
      recordKind: 'fuzzy',
      topic: newSnapshot.expectedFuzzy.topic,
      tags: [...newSnapshot.expectedFuzzy.tags],
    },
    expectedFuzzy: newSnapshot.expectedFuzzy,
    expectedMembers: [],
  });
  assert.equal(acceptedWithNewToken.committed, true);

  // 3) expectNewFuzzy 对带首尾空格的活跃同 ID 记录仍拒绝，但允许重新激活已归档的同 ID 模糊壳
  const paddedActiveReject = await memory.commitFuzzyConsolidation({
    fuzzyInput: {
      id: `  ${fuzzyId}  `,
      content: 'Duplicate active fuzzy with whitespace padding',
      type: 'fuzzy_summary',
      tier: 'fuzzy',
      recordKind: 'fuzzy',
      topic: 'grpc-keepalive',
      tags: ['grpc', 'keepalive'],
    },
    expectNewFuzzy: true,
    expectedMembers: [],
  });
  assert.equal(paddedActiveReject.committed, false);
  assert.equal(paddedActiveReject.reason, 'fuzzy_missing_or_changed');

  // 通过 promote 触发模糊壳自动归档，再重新强制成簇，应成功重用同 ID 并换发新 creation_token
  memory.get('grpc-seed-1', { trackUsage: true });
  memory.get('grpc-seed-2', { trackUsage: true });
  assert.equal(memory.getExact(fuzzyId)?.status, 'archived');
  const archivedToken = newSnapshot.expectedFuzzy.creationToken;

  const reconsolidated = await consolidateMemories(memory, {
    mode: 'extractive',
    minClusterSize: 3,
    forceFold: true,
    nowMs: Date.now() + 30 * DAY_MS,
  });
  assert.equal(reconsolidated.summary.fuzzy_created, 1);
  assert.equal(reconsolidated.actions[0].fuzzyId, fuzzyId);
  const reactivated = memory.getFuzzyCommitSnapshot(fuzzyId);
  assert.ok(reactivated);
  assert.equal(reactivated.record.status, 'active');
  assert.equal(reactivated.foldedMemberIds.length, 3);
  assert.notEqual(reactivated.expectedFuzzy.creationToken, archivedToken, 'Reactivated archived fuzzy must get a fresh creation_token');

  // 4) dryRun 检出冲突导致低于 minClusterSize 被跳过时，仍应在 llm_conflicts_detected 报告冲突
  const conflictSeeds = [
    'Kafka consumer rebalance cooperative sticky assignor avoids full partition stop-the-world pauses',
    'Kafka consumer rebalance max poll interval should exceed worst-case batch processing latency',
    'Kafka consumer rebalance session timeout must stay above heartbeat interval by at least 3x',
  ];
  for (let i = 0; i < conflictSeeds.length; i++) {
    await memory.create({
      id: `kafka-dry-${i + 1}`,
      content: conflictSeeds[i],
      topic: 'kafka-rebalance',
      tags: ['kafka', 'rebalance'],
    });
  }
  const dryConflictReport = await consolidateMemories(memory, {
    mode: 'llm',
    dryRun: true,
    minClusterSize: 3,
    forceFold: true,
    upgradeExtractiveWithLlm: false,
    llm: {
      async chat() {
        return JSON.stringify({
          topic: 'kafka-rebalance',
          tags: ['kafka', 'rebalance'],
          summary: 'Skipped due to conflict.',
          conflict_ids: ['kafka-dry-1', 'kafka-dry-2'],
        });
      },
    },
  });
  assert.equal(dryConflictReport.summary.fuzzy_created, 0);
  assert.equal(dryConflictReport.llm_conflicts_detected.length, 1);
  assert.deepEqual(dryConflictReport.llm_conflicts_detected[0].member_ids, ['kafka-dry-1', 'kafka-dry-2']);

  // 5) 成员在 LLM 等待期间通过 updateClassification 修改 topic（不递增 version）时，守卫返回 members_changed 并重试排除
  await memory.create({
    id: 'kafka-dry-4',
    content: 'Kafka consumer rebalance static group membership prevents needless churn during rolling restarts',
    topic: 'kafka-rebalance',
    tags: ['kafka', 'rebalance'],
  });
  let topicRaceCalls = 0;
  const topicRaceReport = await consolidateMemories(memory, {
    mode: 'llm',
    minClusterSize: 3,
    forceFold: true,
    upgradeExtractiveWithLlm: false,
    llm: {
      async chat() {
        topicRaceCalls++;
        if (topicRaceCalls === 1) {
          memory.updateClassification('kafka-dry-4', { topic: 'kafka-ops-manual' });
        }
        return JSON.stringify({
          topic: 'kafka-rebalance',
          tags: ['kafka', 'rebalance'],
          summary: `Kafka rebalance pass ${topicRaceCalls}.`,
          conflict_ids: [],
        });
      },
    },
  });
  assert.equal(topicRaceCalls, 2, 'Member topic edit during LLM call must trigger members_changed retry');
  assert.equal(topicRaceReport.summary.fuzzy_created, 1);
  assert.notEqual(memory.getExact('kafka-dry-4')?.tier, 'deep');
  assert.equal(memory.getExact('kafka-dry-4')?.topic, 'kafka-ops-manual');
});
