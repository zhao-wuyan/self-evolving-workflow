import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  CodeGraph,
  MemoryStore,
  Wiki,
  initWiki,
  proposeObservationToWiki,
  readWikiPurpose,
  refreshLivingObservations,
} from '../dist/index.js';
import { DatabaseSync } from '../dist/common.js';
import { KnowledgeStore } from '../dist/kb.js';
import { recordQueryAndHits } from '../dist/knowledge-telemetry.js';
import { groundMemories } from '../dist/memory-evidence.js';
import { defaultMemoryDbPath } from '../dist/memory.js';
import { unifiedSearch } from '../dist/search.js';
import { getExtractMemoriesAgentPrompt } from '../dist/upstream/l1-extraction.js';

const CLI = resolve('dist/workflow-cli.js');

function runCliRaw(args, cwd) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

function runCliJson(args, cwd) {
  return JSON.parse(runCliRaw(args, cwd));
}

/**
 * 构建一个贴近真实生产环境的复杂多模块 TypeScript 仓库 + Wiki + 多会话双语记忆库 + 遥测热点。
 */
async function buildComplexWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'evolve-complex-kb-'));

  // 1. 真实多模块 TypeScript 源码（供真实 CodeGraph 建索引与符号桥接测试）
  const sourceFiles = {
    'src/billing/retry-engine.ts': `
export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  perAttemptTimeoutMs: number;
}

export class BillingRetryEngine {
  /** Execute settlement call with jittered exponential backoff and idempotency protection. */
  async executeWithBackoff(orderId: string, policy: RetryPolicy): Promise<string> {
    return orderId + ':' + String(policy.maxAttempts);
  }

  async handleGatewayTimeout(orderId: string): Promise<void> {
    if (!orderId) throw new Error('missing order');
  }
}
`,
    'src/storage/wal-manager.ts': `
export class WalCheckpointManager {
  /** Trigger passive WAL checkpoint without blocking active readers. */
  runPassiveCheckpoint(dbPath: string, busyTimeoutMs: number): boolean {
    return dbPath.length > 0 && busyTimeoutMs >= 5000;
  }

  recoverLockedDb(dbPath: string): string {
    return 'recovered:' + dbPath;
  }
}
`,
    'src/auth/token-rotator.ts': `
export class OAuthTokenRotator {
  /** Rotate short-lived access tokens with sliding refresh window. */
  refreshAccessToken(sessionId: string, ttlSeconds: number): string {
    return sessionId + ':' + String(ttlSeconds);
  }

  revokeStaleSession(sessionId: string): boolean {
    return sessionId.length > 0;
  }
}
`,
    'src/queue/dlq-consumer.ts': `
export class DeadLetterConsumer {
  /** Classify poison-pill payloads before replaying a dead-letter batch. */
  classifyPoisonPill(messageId: string, retryCount: number): 'drop' | 'replay' {
    return retryCount > 5 ? 'drop' : 'replay';
  }

  replayFailedBatch(batchIds: string[]): number {
    return batchIds.length;
  }
}
`,
    'src/cache/redis-cluster.ts': `
export class RedisClusterGuard {
  /** Refresh slot topology when encountering MOVED or ASK redirections. */
  handleMovedRedirect(slot: number, targetNode: string): string {
    return String(slot) + '@' + targetNode;
  }

  failoverSlot(slot: number): boolean {
    return slot >= 0;
  }
}
`,
  };

  for (const [rel, code] of Object.entries(sourceFiles)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, code.trimStart(), 'utf8');
  }

  // 构建真实 CodeGraph 索引
  const codeGraph = new CodeGraph(root);
  await codeGraph.build();

  // 2. 初始化 Wiki + 定制 Project Mission + 多作用域 Constraints + 互链 References
  initWiki(root);
  writeFileSync(
    join(root, 'wiki', 'purpose.md'),
    '# Wiki Purpose\n\nFocus strictly on distributed settlement reliability, SQLite WAL concurrency invariants, OAuth token lifecycle, Redis cluster failover, and DLQ poison-pill recovery. Ignore frontend styling and one-off meeting logistics.\n',
    'utf8',
  );

  const wiki = new Wiki(root);
  const memory = new MemoryStore(defaultMemoryDbPath(root));
  const kb = new KnowledgeStore([{ scope: 'project', root, wiki, memory }]);

  const constraints = [
    {
      id: 'entries/billing-idempotency',
      title: 'Billing Settlement Idempotency Mandate',
      scope: ['project', 'path:src/billing/**'],
      categories: ['arch', 'coding'],
      content: 'Every retryable billing settlement request MUST attach a deterministic Idempotency-Key header scoped to (merchant_id, order_id, attempt_epoch) and cap per-attempt timeout at 8000ms. Never extend single-attempt timeouts above 15s because thread pool starvation cascades across acquirer workers. Verify with replay harness before deployment.',
    },
    {
      id: 'entries/wal-busy-timeout',
      title: 'SQLite WAL Busy Timeout Invariant',
      scope: ['project', 'path:src/storage/**'],
      categories: ['coding', 'debug'],
      content: 'All SQLite connections under WAL mode MUST configure PRAGMA busy_timeout = 5000 and avoid long-running write transactions during checkpoint cycles. On network filesystems (NFS/SMB), fallback to DELETE journal mode immediately to avoid silent WAL index corruption across hosts.',
    },
    {
      id: 'entries/oauth-short-ttl',
      title: 'OAuth Access Token Max Lifetime',
      scope: ['project', 'path:src/auth/**'],
      categories: ['arch', 'review'],
      content: 'Access tokens issued by OAuthTokenRotator MUST NOT exceed 900 seconds (15 minutes). Refresh tokens require single-use rotation with reuse detection that revokes the entire session family immediately upon replay.',
    },
    {
      id: 'entries/dlq-replay-guard',
      title: 'Dead Letter Queue Replay Guardrail',
      scope: ['project', 'path:src/queue/**'],
      categories: ['debug', 'coding'],
      content: 'Before replaying any DeadLetterConsumer batch in production, run poison-pill schema validation and throttle replay rate below 50 messages/second to prevent downstream billing lock amplification.',
    },
    {
      id: 'entries/redis-slot-refresh',
      title: 'Redis Cluster MOVED Redirect Policy',
      scope: ['project', 'path:src/cache/**'],
      categories: ['arch'],
      content: 'RedisClusterGuard must cap inline MOVED/ASK redirects at 3 hops and debounce topology refresh to once per 500ms per cluster shard so failover storms do not stampede cluster nodes.',
    },
    {
      id: 'entries/release-rollback-checklist',
      title: 'Settlement Release Rollback Gate',
      scope: ['project'],
      categories: ['review'],
      content: 'Any change touching billing retry, WAL checkpointing, or OAuth token rotation requires a documented rollback trigger with p99 latency threshold and error-budget ceiling before promotion to canary.',
    },
  ];

  for (const c of constraints) {
    await kb.add({
      kind: 'constraint',
      id: c.id,
      title: c.title,
      scope: c.scope,
      categories: c.categories,
      content: c.content,
      sources: [`adr:${c.id}`],
    }, { apply: true, evidence: [`adr:${c.id}`] });
  }

  const references = [
    {
      id: 'entries/ref-billing-runbook',
      title: 'Billing Timeout & Retry Runbook',
      scope: ['project', 'path:src/billing/**'],
      categories: ['debug'],
      content: 'When upstream acquirers stall with gateway timeouts, inspect [[entries/ref-dlq-playbook]] and verify Idempotency-Key deduplication metrics in src/billing/retry-engine.ts.',
    },
    {
      id: 'entries/ref-dlq-playbook',
      title: 'DLQ Poison Pill Triage Playbook',
      scope: ['project', 'path:src/queue/**'],
      categories: ['debug'],
      content: 'Poison pills with malformed currency decimals must be quarantined rather than replayed. Cross-check [[entries/ref-billing-runbook]] when settlement retries feed the DLQ.',
    },
    {
      id: 'entries/ref-wal-diagnostics',
      title: 'SQLite WAL Checkpoint Diagnostics',
      scope: ['project', 'path:src/storage/**'],
      categories: ['debug'],
      content: 'Monitor wal_autocheckpoint page counts and busy_timeout retries in src/storage/wal-manager.ts; prolonged reader snapshots prevent WAL truncation.',
    },
    {
      id: 'entries/ref-redis-failover',
      title: 'Redis Cluster Failover Notes',
      scope: ['project', 'path:src/cache/**'],
      categories: ['arch'],
      content: 'During primary shard promotion, transient MOVED/CLUSTERDOWN responses peak for 2-4 seconds; client topology cache must debounce refreshes.',
    },
  ];

  for (const r of references) {
    await kb.add({
      kind: 'reference',
      id: r.id,
      title: r.title,
      scope: r.scope,
      categories: r.categories,
      content: r.content,
      sources: [`doc:${r.id}`],
    }, { apply: true, evidence: [`doc:${r.id}`] });
  }
  wiki.build();

  // 3. 灌入复杂多会话双语记忆（涵盖因果链、跨会话实体链、双时间替代链、冲突热主题、无冲突高置信热主题、冷数据与噪音）
  const ids = {};

  // --- 场景 A：Billing 多跳因果链 + 跨会话实体链 ---
  ids.billingErr = (await kb.add({
    kind: 'episodic',
    type: 'error',
    topic: 'billing-retry-timeout',
    tags: ['billing', 'gateway', 'outage'],
    session: 'sess-billing-outage-1',
    occurredAt: '2026-01-12T08:15:00.000Z',
    content: 'Production settlement stalled with HTTP_504_ACQUIRER_STALL during peak morning batch.',
  })).id;

  ids.billingRetry = (await kb.add({
    kind: 'episodic',
    type: 'retry',
    topic: 'billing-retry-timeout',
    tags: ['billing', 'timeout'],
    session: 'sess-billing-outage-1',
    occurredAt: '2026-01-12T08:30:00.000Z',
    content: 'Bumping upstream HTTP timeout to 90s exhausted worker threads and worsened queue lag.',
  })).id;

  ids.billingFix = (await kb.add({
    kind: 'episodic',
    type: 'verified_fix',
    topic: 'billing-retry-timeout',
    tags: ['billing', 'idempotency', 'backoff'],
    session: 'sess-billing-outage-1',
    occurredAt: '2026-01-12T09:10:00.000Z',
    content: 'In src/billing/retry-engine.ts, enforce 8s per-attempt cutoff with jittered exponential backoff and deterministic Idempotency-Key header.',
  })).id;

  // 跨会话，仅通过实体 src/billing/retry-engine.ts 关联到 billingFix（形成 2 跳路径：billingErr --causal--> billingFix --entity--> billingMethod）
  ids.billingCrossSessionMethod = (await kb.add({
    kind: 'episodic',
    type: 'work_method',
    topic: 'billing-retry-timeout',
    tags: ['billing', 'canary'],
    session: 'sess-billing-canary-2',
    occurredAt: '2026-02-18T14:20:00.000Z',
    content: 'Before shipping changes to src/billing/retry-engine.ts, replay synthetic duplicate webhook payloads in staging to confirm zero double charges.',
  })).id;

  // --- 场景 B：OAuth Token 三代双时间替代链 + 历史 transcript 补采 ---
  ids.authV1 = (await kb.add({
    kind: 'episodic',
    type: 'work_fact',
    topic: 'oauth-token-policy',
    session: 'sess-auth-2025-08',
    occurredAt: '2025-08-10T10:00:00.000Z',
    content: 'OAuth access token TTL is configured to 24h in src/auth/token-rotator.ts.',
  })).id;

  ids.authV2 = (await kb.add({
    kind: 'episodic',
    type: 'work_fact',
    topic: 'oauth-token-policy',
    session: 'sess-auth-2025-12',
    occurredAt: '2025-12-05T11:00:00.000Z',
    supersedes: [ids.authV1],
    content: 'OAuth access token TTL shortened from 24h to 2h in src/auth/token-rotator.ts after audit.',
  })).id;

  ids.authV3 = (await kb.add({
    kind: 'episodic',
    type: 'verified_fix',
    topic: 'oauth-token-policy',
    session: 'sess-auth-2026-04',
    occurredAt: '2026-04-02T15:00:00.000Z',
    supersedes: [ids.authV2],
    content: 'OAuth access token TTL tightened to 15m with single-use sliding refresh rotation in src/auth/token-rotator.ts.',
  })).id;

  // 历史 transcript 补采验证 groundMemories 保留真实历史发生时间
  const historicalMessages = [
    { id: 'hist-1', role: 'user', timestamp: '2025-09-18T06:00:00.000Z', content: '2025-09 压测期间发现 DNS_PROBE_TIMEOUT_77 导致账单同步中断' },
    { id: 'hist-2', role: 'assistant', timestamp: '2025-09-18T06:12:00.000Z', content: '已通过启用本地 DNS 缓存池解决 DNS_PROBE_TIMEOUT_77' },
  ];
  const groundedHistorical = groundMemories([
    {
      content: '2025-09 压测遭遇 DNS_PROBE_TIMEOUT_77 账单同步中断，通过本地 DNS 缓存池修复。',
      type: 'verified_fix',
      topic: 'dns-stability',
      session: 'sess-hist-2025-09',
      sourceMessageIds: ['hist-1', 'hist-2'],
    },
  ], historicalMessages);
  ids.historicalBackfill = (await memory.putMany(groundedHistorical))[0].id;

  // --- 场景 C1：高频热点 + 存在立场冲突的中英混排主题（sqlite-wal-locking）---
  const walMemories = [
    {
      type: 'work_fact',
      session: 'sess-wal-1',
      occurredAt: '2026-01-20T09:00:00.000Z',
      content: 'In src/storage/wal-manager.ts, SQLite WAL mode must stay enabled for concurrent read workloads.',
    },
    {
      type: 'correction',
      session: 'sess-wal-2',
      occurredAt: '2026-02-22T11:30:00.000Z',
      content: 'In src/storage/wal-manager.ts, SQLite WAL mode must not stay enabled for concurrent read workloads on NFS mounts.',
    },
    {
      type: 'correction',
      session: 'sess-wal-2b',
      occurredAt: '2026-02-25T16:00:00.000Z',
      content: 'In src/storage/wal-manager.ts, SQLite WAL mode must not stay enabled for concurrent read workloads.',
    },
    {
      type: 'error',
      session: 'sess-wal-3',
      occurredAt: '2026-03-04T07:45:00.000Z',
      content: '高并发写入触发 SQLITE_BUSY_SNAPSHOT 错误，src/storage/wal-manager.ts 的 checkpoint 被长事务阻塞。',
    },
    {
      type: 'verified_fix',
      session: 'sess-wal-3',
      occurredAt: '2026-03-04T08:20:00.000Z',
      content: '在 src/storage/wal-manager.ts 中配置 busy_timeout=5000 并将 checkpoint 切为 PASSIVE 模式，彻底消除 SQLITE_BUSY_SNAPSHOT。',
    },
    {
      type: 'work_method',
      session: 'sess-wal-4',
      occurredAt: '2026-03-19T13:10:00.000Z',
      content: '排查 WAL 膨胀时先检查未关闭的只读事务快照，再调用 WalCheckpointManager::runPassiveCheckpoint。',
    },
  ];
  ids.wal = [];
  for (const m of walMemories) {
    ids.wal.push((await kb.add({ kind: 'episodic', topic: 'sqlite-wal-locking', tags: ['sqlite', 'wal'], ...m })).id);
  }

  // --- 场景 C2：跨多会话、无冲突的高置信热主题（redis-cluster-failover）---
  const redisMemories = [
    {
      type: 'error',
      session: 'sess-redis-1',
      occurredAt: '2026-02-05T10:00:00.000Z',
      content: 'Redis shard promotion emitted CLUSTERDOWN_SLOT_4096 storm across cache clients.',
    },
    {
      type: 'verified_fix',
      session: 'sess-redis-1',
      occurredAt: '2026-02-05T10:40:00.000Z',
      content: 'Debounce topology refresh to 500ms in src/cache/redis-cluster.ts to absorb MOVED bursts cleanly.',
    },
    {
      type: 'work_method',
      session: 'sess-redis-2',
      occurredAt: '2026-03-11T09:15:00.000Z',
      content: 'Limit inline MOVED redirects to 3 hops inside RedisClusterGuard::handleMovedRedirect before surfacing circuit breaker.',
    },
    {
      type: 'work_fact',
      session: 'sess-redis-3',
      occurredAt: '2026-04-14T18:00:00.000Z',
      content: 'Primary shard failover in staging converges slot routing within 3.2s under 500ms refresh debounce.',
    },
  ];
  ids.redis = [];
  for (const m of redisMemories) {
    ids.redis.push((await kb.add({ kind: 'episodic', topic: 'redis-cluster-failover', tags: ['redis', 'cluster'], ...m })).id);
  }

  // --- 场景 C3：DLQ 中等热主题（3 条）---
  const dlqMemories = [
    {
      type: 'error',
      session: 'sess-dlq-1',
      occurredAt: '2026-03-01T10:00:00.000Z',
      content: 'Malformed decimal payload in DeadLetterConsumer caused infinite requeue loop.',
    },
    {
      type: 'verified_fix',
      session: 'sess-dlq-1',
      occurredAt: '2026-03-01T10:35:00.000Z',
      content: 'In src/queue/dlq-consumer.ts, quarantine payloads with retryCount > 5 via classifyPoisonPill.',
    },
    {
      type: 'work_method',
      session: 'sess-dlq-2',
      occurredAt: '2026-03-25T11:00:00.000Z',
      content: 'Throttle DeadLetterConsumer::replayFailedBatch to <= 50 msg/s to protect billing database locks.',
    },
  ];
  ids.dlq = [];
  for (const m of dlqMemories) {
    ids.dlq.push((await kb.add({ kind: 'episodic', topic: 'dlq-poison-pill', tags: ['dlq', 'queue'], ...m })).id);
  }

  // --- 场景 D：大量单条噪音干扰记忆（不应被误聚成 Living Observation）---
  const noiseItems = [
    { topic: 'ci-cache-misc', content: 'GitHub Actions node_modules cache key bumped to v4 after pnpm upgrade.' },
    { topic: 'metrics-label-cleanup', content: 'Removed deprecated region_v1 prometheus label from healthcheck exporter.' },
    { topic: 'docker-base-image', content: 'Base container image pinned to node:22.22-alpine3.21 digest.' },
    { topic: 'eslint-rule-note', content: 'Enabled no-floating-promises in eslint flat config for scripts directory.' },
    { topic: 'swagger-export', content: 'OpenAPI spec export moved to scripts/gen-openapi.mjs.' },
    { topic: 'k8s-probe-tune', content: 'Liveness probe initialDelaySeconds adjusted from 10s to 15s.' },
  ];
  for (let i = 0; i < noiseItems.length; i++) {
    await kb.add({
      kind: 'episodic',
      type: 'work_fact',
      topic: noiseItems[i].topic,
      session: `sess-noise-${i}`,
      occurredAt: `2026-01-0${i + 1}T08:00:00.000Z`,
      content: noiseItems[i].content,
    });
  }

  // 4. 注入遥测查询热点与零命中记录（模拟真实使用热点分布）
  for (let i = 0; i < 6; i++) {
    recordQueryAndHits(root, {
      command: 'search_context',
      scope: 'project',
      query: 'SQLITE_BUSY WAL checkpoint 锁表',
      returnedItems: [],
    });
  }
  for (let i = 0; i < 3; i++) {
    recordQueryAndHits(root, {
      command: 'search_context',
      scope: 'project',
      query: 'redis cluster failover MOVED',
      returnedItems: [],
    });
  }
  recordQueryAndHits(root, {
    command: 'search_context',
    scope: 'project',
    query: 'dlq poison pill replay',
    returnedItems: [],
  });

  return { root, wiki, memory, kb, codeGraph, ids };
}

test('complex KB E2E: multi-hop causal/entity graph, real CodeGraph bridge, bi-temporal precision, unified budget, observations & legacy backfill', async () => {
  const ctx = await buildComplexWorkspace();
  const { root, wiki, memory, kb, codeGraph, ids } = ctx;

  try {
    // ------------------------------------------------------------------
    // 1. 验证多跳因果 + 跨会话实体图召回（零词法重叠查询）
    // ------------------------------------------------------------------
    const hopRecall = await memory.search('HTTP_504_ACQUIRER_STALL', {
      applyDecay: false,
      graphHops: 2,
      limit: 10,
    });
    const fixHit = hopRecall.results.find(item => item.id === ids.billingFix);
    assert.ok(fixHit, '1-hop causal edge should recall billingFix from error code with zero lexical overlap');
    assert.equal(fixHit.hop, 1);
    assert.match(fixHit.via ?? '', /causal/);

    const crossSessionHit = hopRecall.results.find(item => item.id === ids.billingCrossSessionMethod);
    assert.ok(crossSessionHit, '2-hop causal->entity path should recall cross-session work_method anchored on src/billing/retry-engine.ts');
    assert.equal(crossSessionHit.hop, 2);

    // ------------------------------------------------------------------
    // 2. 验证真实 CodeGraph -> Memory 实体桥接
    //    查询函数名 executeWithBackoff（记忆正文中完全没有出现该函数名，仅提到 src/billing/retry-engine.ts）
    // ------------------------------------------------------------------
    const codeBridgeCtx = await unifiedSearch({ kb, code: codeGraph }, 'executeWithBackoff', {
      mode: 'context',
      scope: 'project',
      applyDecay: false,
      trackUsage: false,
    });
    assert.equal(codeBridgeCtx.mode, 'context');
    assert.ok(
      codeBridgeCtx.code.some(hit => hit.path.replaceAll('\\', '/').endsWith('src/billing/retry-engine.ts')),
      'real CodeGraph should locate executeWithBackoff in src/billing/retry-engine.ts',
    );
    assert.ok(
      codeBridgeCtx.episodic.some(hit => hit.id === ids.billingFix || hit.id === ids.billingCrossSessionMethod),
      'CodeGraph file hit should bridge directly into memory_entities and recall retry-engine.ts memories',
    );

    // ------------------------------------------------------------------
    // 3. 验证双时间：历史补采保留真实发生时间、替代封口 validUntil、时间窗口与日期线索召回
    // ------------------------------------------------------------------
    const histRec = memory.get(ids.historicalBackfill, { trackUsage: false });
    assert.equal(histRec?.occurredAt, '2025-09-18T06:00:00.000Z');
    // 编辑标签后原 occurredAt 必须保持不变
    const updatedHist = await kb.update(ids.historicalBackfill, { tags: ['dns', 'stress-test'] });
    assert.equal(updatedHist.occurredAt, '2025-09-18T06:00:00.000Z');

    // 验证 OAuth 三代替代链：v1 & v2 均有 validUntil 且默认搜索只返回 v3 (15m)
    const v1 = memory.get(ids.authV1, { trackUsage: false });
    const v2 = memory.get(ids.authV2, { trackUsage: false });
    assert.equal(v1?.status, 'superseded');
    assert.equal(v1?.validUntil, '2025-12-05T11:00:00.000Z');
    assert.equal(v2?.status, 'superseded');
    assert.equal(v2?.validUntil, '2026-04-02T15:00:00.000Z');

    const activeAuthSearch = await memory.search('OAuth access token TTL', { applyDecay: false });
    assert.ok(activeAuthSearch.results.some(item => item.id === ids.authV3));
    assert.equal(activeAuthSearch.results.some(item => item.id === ids.authV1 || item.id === ids.authV2), false);

    // 显式日期线索 2025-09 激活 Temporal 臂
    const septSearch = await memory.search('2025-09 账单同步', { applyDecay: false });
    assert.equal(septSearch.results[0]?.id, ids.historicalBackfill);

    // 时间窗口过滤（只取 2026-04 的记忆）
    const aprilOnly = await memory.search('token failover', {
      occurredAfter: '2026-04-01T00:00:00.000Z',
      occurredBefore: '2026-04-30T23:59:59.000Z',
      applyDecay: false,
    });
    assert.ok(aprilOnly.results.length >= 1);
    for (const item of aprilOnly.results) {
      assert.ok((item.occurredAt ?? '') >= '2026-04-01T00:00:00.000Z');
      assert.ok((item.occurredAt ?? '') <= '2026-04-30T23:59:59.000Z');
    }

    // ------------------------------------------------------------------
    // 4. 验证 wiki/purpose.md Mission 注入 + World/Experience 抽取策略
    // ------------------------------------------------------------------
    const mission = readWikiPurpose(root);
    assert.ok(mission && mission.includes('distributed settlement reliability'));
    const extractPrompt = getExtractMemoriesAgentPrompt('code', { mission });
    assert.match(extractPrompt.system, /Separate World Facts from Agent Experiences/);
    assert.match(extractPrompt.system, /distributed settlement reliability/);

    // ------------------------------------------------------------------
    // 5. 验证遥测热点驱动 Living Observations：排序、冲突标记、噪音过滤、Context 展示、受控提案
    // ------------------------------------------------------------------
    const obsReport = await refreshLivingObservations(memory, {
      mode: 'extractive',
      telemetryRoot: root,
      scope: 'project',
      minProofCount: 2,
    });
    // 应只为 4 个热主题（sqlite-wal-locking, redis-cluster-failover, billing-retry-timeout, dlq-poison-pill）生成观察，6 个单条噪音主题全部被过滤
    assert.equal(obsReport.summary.observations_upserted, 4);
    assert.equal(obsReport.summary.contested_observations, 1);
    assert.ok(obsReport.summary.telemetry_boosted_topics >= 3);

    // 遥测热点最高的 sqlite-wal-locking 排第一，且正确标记 contested + Conflict/Evolution
    const topObs = obsReport.observations[0];
    assert.equal(topObs.id, 'obs:sqlite-wal-locking');
    assert.equal(topObs.proofCount, 6);
    assert.equal(topObs.hasConflicts, true);
    assert.equal(topObs.confidence, 'contested');
    assert.match(topObs.summary, /Conflict\/Evolution/);
    assert.ok(topObs.hotQueryScore > 0);

    // redis-cluster-failover 无冲突且跨 3 个 session (proofCount=4) -> high confidence
    const redisObs = obsReport.observations.find(o => o.id === 'obs:redis-cluster-failover');
    assert.ok(redisObs);
    assert.equal(redisObs.proofCount, 4);
    assert.equal(redisObs.hasConflicts, false);
    assert.equal(redisObs.confidence, 'high');

    // 验证单条噪音主题没有生成 Observation
    assert.equal(obsReport.observations.some(o => o.topic === 'ci-cache-misc'), false);

    // 受控提案：生成 proposal 但不直接写 wiki/entries/
    const proposal = proposeObservationToWiki(wiki, redisObs, { categories: ['arch'] });
    assert.ok(proposal.id);
    assert.equal(existsSync(join(root, 'wiki', 'entries', 'obs-redis-cluster-failover.md')), false);

    // ------------------------------------------------------------------
    // 6. 验证统一上下文预算裁剪（紧张预算 vs 中等预算 + 公平桶分配）
    // ------------------------------------------------------------------
    const tightBudgetCtx = await unifiedSearch({ kb, code: codeGraph }, 'SQLite WAL checkpoint busy_timeout', {
      mode: 'context',
      scope: 'project',
      budgetChars: 950,
      applyDecay: false,
      trackUsage: false,
    });
    assert.equal(tightBudgetCtx.mode, 'context');
    assert.ok(tightBudgetCtx.context_budget);
    assert.equal(tightBudgetCtx.context_budget.budget_chars, 950);
    assert.equal(tightBudgetCtx.context_budget.truncated, true);
    assert.ok(tightBudgetCtx.constraints.length < 6, '6 long constraints must be trimmed within constraint share');
    assert.ok(
      tightBudgetCtx.references.length >= 1 || tightBudgetCtx.episodic.length >= 1,
      'remaining budget after constraints must still feed references/episodic instead of starving them',
    );
    assert.ok(
      tightBudgetCtx.observations?.some(o => o.id === 'obs:sqlite-wal-locking'),
      'context mode should surface matching living observation obs:sqlite-wal-locking',
    );

    // ------------------------------------------------------------------
    // 7. 验证存量老库 backfillGraph() 幂等补建能力
    // ------------------------------------------------------------------
    memory.close();
    const rawDb = new DatabaseSync(defaultMemoryDbPath(root));
    try {
      // 模拟老版本写入的两条没有 memory_entities / memory_links 的同会话因果记忆
      const oldTs1 = '2025-10-01T10:00:00.000Z';
      const oldTs2 = '2025-10-01T10:20:00.000Z';
      rawDb.prepare(`
        INSERT INTO memory_records (
          namespace, id, content, type, scene, session, priority, status, tier, record_kind,
          topic, tags_json, source_ids, created_at, updated_at, occurred_at, version
        ) VALUES
          ('default', 'legacy-err-1', 'Legacy job crashed with ERR_LEGACY_PIPE_42 during export', 'error', 'export', 'sess-legacy-1', 80, 'active', 'hot', 'atomic', 'legacy-export', '[]', '[]', ?, ?, ?, 1),
          ('default', 'legacy-fix-1', 'Streamed chunks via pipeline() in src/export/stream.ts to prevent backpressure', 'verified_fix', 'export', 'sess-legacy-1', 90, 'active', 'hot', 'atomic', 'legacy-export', '[]', '[]', ?, ?, ?, 1)
      `).run(oldTs1, oldTs1, oldTs1, oldTs2, oldTs2, oldTs2);
      // 顺便补 FTS 让种子能命中 legacy-err-1
      const errKey = rawDb.prepare("SELECT key FROM memory_records WHERE id = 'legacy-err-1'").get().key;
      rawDb.prepare('INSERT INTO memory_fts(rowid, tokens) VALUES (?, ?)').run(errKey, 'legacy job crashed err_legacy_pipe_42 export');
    } finally {
      rawDb.close();
    }

    // 通过 CLI `kb consolidate` 自动触发 backfillGraph()
    runCliJson(['kb', 'consolidate', '--mode', 'extractive', '--root', root, '--scope', 'project'], root);

    const reopened = new MemoryStore(defaultMemoryDbPath(root), { readOnly: true });
    try {
      const legacySearch = await reopened.search('ERR_LEGACY_PIPE_42', { applyDecay: false });
      const legacyFixHit = legacySearch.results.find(item => item.id === 'legacy-fix-1');
      assert.ok(legacyFixHit, 'backfillGraph during kb consolidate should link legacy error -> verified_fix causally');
      assert.equal(legacyFixHit.hop, 1);
    } finally {
      reopened.close();
    }

    // ------------------------------------------------------------------
    // 8. 端到端 CLI 验证（JSON & Compact 输出、--budget-tokens、--occurred-after、kb observations）
    // ------------------------------------------------------------------
    const cliCompact = runCliRaw([
      'search', 'SQLite WAL checkpoint',
      '--mode', 'context',
      '--scope', 'project',
      '--budget-tokens', '350',
      '--format', 'compact',
      '--root', root,
    ], root);
    assert.match(cliCompact, /\[observations\]/);
    assert.match(cliCompact, /\[CONTESTED\] obs:sqlite-wal-locking/);
    assert.match(cliCompact, /budget: \d+\/1225 chars/);

    const cliObsList = runCliJson(['kb', 'observations', 'list', '--root', root, '--scope', 'project'], root);
    assert.equal(cliObsList.total, 4);

    const cliObsPropose = runCliJson([
      'kb', 'observations', 'propose', 'obs:dlq-poison-pill',
      '--category', 'debug',
      '--root', root, '--scope', 'project',
    ], root);
    assert.ok(cliObsPropose.id);
    assert.equal(cliObsPropose.entry, 'entries/obs-dlq-poison-pill');
    assert.equal(existsSync(join(root, 'wiki', 'entries', 'obs-dlq-poison-pill.md')), false);

    const cliTimeWindow = runCliJson([
      'kb', 'list',
      '--kind', 'episodic',
      '--occurred-after', '2026-04-01T00:00:00.000Z',
      '--occurred-before', '2026-04-30T23:59:59.000Z',
      '--root', root, '--scope', 'project',
    ], root);
    assert.ok(cliTimeWindow.results.length >= 2);
    assert.ok(cliTimeWindow.results.every(r => r.occurredAt >= '2026-04-01T00:00:00.000Z'));
  } finally {
    memory.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
