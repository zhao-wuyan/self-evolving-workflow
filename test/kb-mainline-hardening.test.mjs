import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { KnowledgeStore } from '../dist/kb.js';
import { listConflicts, syncLintConflictsByScope } from '../dist/knowledge-telemetry.js';
import { lintKnowledge } from '../dist/knowledge-lint.js';
import { observationIdForTopic, refreshLivingObservations } from '../dist/living-observations.js';
import { classifyMemoryDynamic, consolidateMemories } from '../dist/memory-consolidate.js';
import { MemoryStore } from '../dist/memory.js';
import { unifiedSearch } from '../dist/search.js';
import { Wiki } from '../dist/wiki.js';

const CLI = resolve('dist/workflow-cli.js');
const BASE_ENV = {
  ...process.env,
  EVOLVE_SKIP_CODEGRAPH_REFRESH: '1',
  EVOLVE_AUTO_CONSOLIDATE: '0',
};

function runCli(root, args) {
  return execFileSync(process.execPath, [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: BASE_ENV,
    windowsHide: true,
  });
}

function runCliJson(root, args) {
  return JSON.parse(runCli(root, args));
}

test('Chinese dynamic topic classification produces concise word slugs and high consolidation rate', async t => {
  const root = mkdtempSync(join(tmpdir(), 'evolve-zh-consolidate-'));
  const memory = new MemoryStore(join(root, '.evolve', 'memory.db'));
  const kb = new KnowledgeStore([{ scope: 'project', root, wiki: new Wiki(root), memory }]);
  t.after(() => {
    memory.close();
    rmSync(root, { recursive: true, force: true });
  });

  const sample = classifyMemoryDynamic({
    content: '数据库连接池启用写前日志模式并设置五秒超时，可以避免并发写入时的锁冲突报错。',
    scene: 'debug',
    type: 'verified_fix',
  });
  assert.ok(sample.topic.length <= 24, `expected concise Chinese topic slug, got: ${sample.topic}`);
  assert.ok(!sample.topic.includes('可以避免'), `stop words/clauses must not leak into topic: ${sample.topic}`);

  const records = [
    ['数据库连接池启用写前日志模式并设置五秒超时，可以避免并发写入时的锁冲突报错。', 'verified_fix', 's1'],
    ['数据库在服务优雅退出时执行日志截断检查点，避免日志文件持续膨胀占用磁盘空间。', 'work_method', 's2'],
    ['数据库长事务读游标未关闭会阻塞日志检查点回收，导致并发写入延迟明显上升。', 'work_fact', 's3'],
    ['数据库连接实例必须在异常捕获收尾块中显式释放，防止文件句柄泄漏引发锁表。', 'work_method', 's4'],
    ['登录刷新令牌轮换机制在检测到重放复用时，必须立即吊销整条令牌家族。', 'work_method', 's5'],
    ['登录访问令牌有效期设为十五分钟，时钟偏移容忍窗口统一配置为三十秒。', 'work_fact', 's6'],
    ['登录令牌刷新接口偶发未授权报错的根因是边缘节点时钟漂移超过三十秒。', 'verified_fix', 's7'],
    ['登录授权码校验流程必须启用哈希挑战方式，禁止回退到明文挑战参数。', 'work_method', 's8'],
    ['容器镜像构建启用依赖缓存挂载后，持续集成构建耗时从六分钟下降到九十秒。', 'verified_fix', 's9'],
    ['容器多阶段构建剥离开发依赖后，最终运行时镜像体积稳定控制在百四十兆以内。', 'work_method', 's10'],
    ['容器构建层级顺序应先复制锁文件再复制源码目录，以最大化依赖安装层缓存命中率。', 'work_method', 's11'],
    ['持续集成构建节点每周清理超过七天的旧容器构建缓存，防止磁盘写满导致任务失败。', 'work_fact', 's12'],
    ['生产网关会话缓存超时时间统一配置为 300 秒。', 'work_fact', 's13'],
    ['生产网关会话缓存超时时间统一配置为 1800 秒。', 'work_fact', 's14'],
  ];
  for (const [content, type, session] of records) {
    await kb.add({ content, type, scene: 'coding', session, sources: [`msg:${session}`] }, { scope: 'project', kind: 'episodic' });
  }

  const topics = kb.listTopics('project');
  assert.ok(topics.length <= 8, `expected Chinese topics to cluster instead of 1-per-record fragmentation, got ${topics.length}`);
  assert.ok(topics.every(item => item.topic.length <= 48), 'all topic slugs must remain bounded');

  const consolidated = await consolidateMemories(memory, {
    mode: 'extractive',
    forceFold: true,
    telemetryRoot: root,
    scope: 'project',
  });
  assert.equal(consolidated.summary.skipped_conflicts, 2, 'conflicting Chinese value pair must be isolated');
  assert.ok(consolidated.summary.fuzzy_created >= 2, `expected >= 2 Chinese fuzzy clusters, got ${consolidated.summary.fuzzy_created}`);
  assert.ok(consolidated.summary.members_folded >= 8, `expected >= 8/12 folded Chinese members, got ${consolidated.summary.members_folded}`);
});

test('search --mode context suppresses observations already covered by returned fuzzy summaries', async t => {
  const root = mkdtempSync(join(tmpdir(), 'evolve-obs-dedup-'));
  const memory = new MemoryStore(join(root, '.evolve', 'memory.db'));
  const kb = new KnowledgeStore([{ scope: 'project', root, wiki: new Wiki(root), memory }]);
  t.after(() => {
    memory.close();
    rmSync(root, { recursive: true, force: true });
  });

  for (let i = 1; i <= 4; i++) {
    await kb.add({
      content: `SQLite WAL checkpoint pattern #${i} in src/db/sqlite.ts prevents SQLITE_BUSY locking.`,
      type: 'work_method',
      scene: 'debug',
      session: `s-${i}`,
      topic: 'sqlite-wal',
      sources: [`msg:${i}`],
    }, { scope: 'project', kind: 'episodic' });
  }
  await refreshLivingObservations(memory, { mode: 'extractive', minProofCount: 2, telemetryRoot: root, scope: 'project' });
  const beforeCons = await unifiedSearch({ kb }, 'SQLite WAL checkpoint', { from: 'kb', mode: 'context', scope: 'project' });
  assert.ok(beforeCons.mode === 'context' && beforeCons.observations?.some(obs => obs.topic === 'sqlite-wal'));

  await consolidateMemories(memory, { mode: 'extractive', forceFold: true, telemetryRoot: root, scope: 'project' });
  const afterCons = await unifiedSearch({ kb }, 'SQLite WAL checkpoint', { from: 'kb', mode: 'context', scope: 'project' });
  assert.equal(afterCons.mode, 'context');
  assert.ok(afterCons.episodic.some(item => item.recordKind === 'fuzzy' && item.topic === 'sqlite-wal'));
  assert.equal(
    afterCons.observations?.some(obs => obs.topic === 'sqlite-wal') ?? false,
    false,
    'observation must be suppressed when a fuzzy summary for the same topic is already returned',
  );
});

test('kb lint is read-only by default and only persists conflicts with --sync-conflicts', () => {
  const root = mkdtempSync(join(tmpdir(), 'evolve-lint-ro-'));
  try {
    runCliJson(root, ['kb', 'add', 'Use busy_timeout=5000 for SQLite.', '--kind', 'episodic', '--type', 'work_fact', '--session', 's1', '--evidence', 'm1', '--scope', 'project']);
    runCliJson(root, ['kb', 'add', 'Use busy_timeout=5000 for SQLite.', '--kind', 'episodic', '--type', 'work_fact', '--session', 's2', '--evidence', 'm2', '--scope', 'project']);

    const before = runCliJson(root, ['kb', 'conflicts', '--scope', 'project']);
    const lintRo = runCliJson(root, ['kb', 'lint', '--scope', 'project']);
    assert.ok(lintRo.summary.findings_total >= 1);
    const afterRo = runCliJson(root, ['kb', 'conflicts', '--scope', 'project']);
    assert.equal(afterRo.total, before.total, 'read-only kb lint must not mutate conflicts ledger');

    runCliJson(root, ['kb', 'lint', '--sync-conflicts', '--scope', 'project']);
    const afterSync = runCliJson(root, ['kb', 'conflicts', '--scope', 'project']);
    assert.ok(afterSync.total > before.total, 'kb lint --sync-conflicts should persist detected conflicts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('kb propose detects Wiki conflicts, kb get enriches --history/--sources/--lineage, and kb sources falls back to evidence refs', () => {
  const root = mkdtempSync(join(tmpdir(), 'evolve-mainline-gov-'));
  try {
    runCliJson(root, ['kb', 'add', 'Gateway cache TTL is 300 seconds across all regions.', '--kind', 'reference', '--id', 'entries/gw-ttl', '--title', 'Gateway TTL', '--evidence', 'commit:base', '--apply', '--scope', 'project']);
    const changeFile = join(root, 'proposal.json');
    writeFileSync(changeFile, JSON.stringify({
      operation: 'create',
      entry: 'entries/gw-ttl-alt',
      title: 'Gateway TTL Alt',
      mode: 'reference',
      scope: ['project'],
      body: 'Gateway cache TTL is 1800 seconds across all regions.',
    }));
    const proposed = runCliJson(root, ['kb', 'propose', changeFile, '--evidence', 'commit:alt', '--scope', 'project']);
    assert.ok(Array.isArray(proposed.conflicts) && proposed.conflicts.length >= 1, 'kb propose should report heuristic conflicts');

    const m1 = runCliJson(root, ['kb', 'add', 'Cache TTL v1 is 60s.', '--kind', 'episodic', '--type', 'work_fact', '--session', 's1', '--evidence', 'msg:turn-1', '--scope', 'project']);
    runCliJson(root, ['kb', 'update', m1.id, 'Cache TTL v2 is 120s.', '--evidence', 'msg:turn-1', '--evidence', 'msg:turn-2', '--scope', 'project']);
    runCliJson(root, ['kb', 'add', 'Cache TTL v3 is 300s.', '--kind', 'episodic', '--type', 'verified_fix', '--session', 's2', '--supersedes', m1.id, '--evidence', 'msg:turn-3', '--scope', 'project']);

    const got = runCliJson(root, ['kb', 'get', m1.id, '--history', '--sources', '--lineage', '--scope', 'project']);
    assert.ok(Array.isArray(got.history) && got.history.length >= 1, 'kb get --history should attach archived versions');
    assert.ok(Array.isArray(got.source_messages) && got.source_messages.length >= 1, 'kb get --sources should attach evidence refs');
    assert.ok(Array.isArray(got.lineage?.superseded_by) && got.lineage.superseded_by.length >= 1, 'kb get --lineage should attach lineage');

    const sources = runCliJson(root, ['kb', 'sources', m1.id, '--scope', 'project']);
    assert.ok(Array.isArray(sources) && sources.length >= 1 && sources[0].kind === 'evidence_ref');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('kb --help and search --help are concise, tiered, and reject removed dead --include-memory flag', () => {
  const root = mkdtempSync(join(tmpdir(), 'evolve-help-tier-'));
  try {
    const kbHelpText = runCli(root, ['kb', '--help']);
    const kbHelpAll = runCli(root, ['kb', '--help', '--all']);
    const searchHelpText = runCli(root, ['search', '--help']);

    assert.ok(kbHelpText.split('\n').length <= 50, `kb --help should be concise, got ${kbHelpText.split('\n').length} lines`);
    assert.ok(searchHelpText.split('\n').length <= 35, `search --help should be concise, got ${searchHelpText.split('\n').length} lines`);
    assert.notEqual(kbHelpText, searchHelpText);
    assert.ok(!kbHelpText.includes('hook-worker'), 'internal plumbing hook-worker must stay hidden from default help');
    assert.ok(kbHelpAll.includes('Extended / Maintenance Commands:'));

    assert.throws(
      () => runCli(root, ['kb', 'list', '--include-memory', '--scope', 'project']),
      /Unknown option '--include-memory'/,
    );
    assert.throws(
      () => runCli(root, ['kb', 'list', '--no-global', '--scope', 'global']),
      /--no-global cannot be combined/,
    );
    assert.throws(
      () => runCli(root, ['kb', 'consolidate', '--mode', 'llm', '--no-llm', '--scope', 'project']),
      /Cannot combine consolidate --mode llm with --no-llm/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('multi-agent review hardening: scoped lint sync, supersedes exclusion, kb update conflict guard, pure-CJK observation IDs, compact provenance, and 1-keyword topic guard', async t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'evolve-ma-proj-'));
  const globalRoot = mkdtempSync(join(tmpdir(), 'evolve-ma-glob-'));
  const projMem = new MemoryStore(join(projectRoot, '.evolve', 'memory.db'));
  const globMem = new MemoryStore(join(globalRoot, '.evolve', 'memory.db'));
  t.after(() => {
    projMem.close();
    globMem.close();
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(globalRoot, { recursive: true, force: true });
  });

  // 1) syncLintConflictsByScope must not leak project findings into global telemetry or vice versa
  await projMem.create({ content: 'Project pool timeout is 5000ms.', type: 'work_fact', session: 'p1' });
  await projMem.create({ content: 'Project pool timeout is 5000ms.', type: 'work_fact', session: 'p2' });
  await globMem.create({ content: 'Global retry budget is 300ms.', type: 'work_fact', session: 'g1' });
  await globMem.create({ content: 'Global retry budget is 300ms.', type: 'work_fact', session: 'g2' });
  const kb = new KnowledgeStore([
    { scope: 'project', root: projectRoot, wiki: new Wiki(projectRoot), memory: projMem },
    { scope: 'global', root: globalRoot, wiki: new Wiki(globalRoot), memory: globMem },
  ]);
  const lintReport = lintKnowledge({ root: projectRoot, scope: 'local', layers: kb.getLayers() });
  syncLintConflictsByScope(projectRoot, globalRoot, 'local', lintReport);
  const projConflicts = listConflicts(projectRoot, { status: 'all' });
  const globConflicts = listConflicts(globalRoot, { status: 'all' });
  assert.ok(projConflicts.length >= 1 && projConflicts.every(c => c.scope === 'project'), 'project telemetry must only receive project conflicts');
  assert.ok(globConflicts.length >= 1 && globConflicts.every(c => c.scope === 'global'), 'global telemetry must only receive global conflicts');

  // 2) Pure Chinese observation IDs must be distinct (never collide onto obs:-)
  const idA = observationIdForTopic('数据库连接');
  const idB = observationIdForTopic('容器构建');
  assert.notEqual(idA, idB);
  assert.notEqual(idA, 'obs:-');
  assert.equal(observationIdForTopic('sqlite-wal'), 'obs:sqlite-wal');

  // 3) 1-keyword topic must not hijack unrelated long sentences
  const classified = classifyMemoryDynamic(
    { content: 'Webpack build cache invalidation on CI runners takes extra memory.' },
    [{ name: 'cache', keywords: ['cache'] }],
  );
  assert.notEqual(classified.topic, 'cache');

  // 4) CLI: kb add --apply --supersedes must NOT reopen conflict; kb update on Wiki detects conflict; compact get renders history/sources/lineage
  const cliRoot = mkdtempSync(join(tmpdir(), 'evolve-ma-cli-'));
  try {
    runCliJson(cliRoot, ['kb', 'add', 'Gateway cache TTL is 300 seconds across regions.', '--kind', 'reference', '--id', 'entries/ttl-v1', '--title', 'TTL v1', '--evidence', 'commit:1', '--apply', '--scope', 'project']);
    runCliJson(cliRoot, ['kb', 'add', 'Gateway cache TTL is 1800 seconds across regions.', '--kind', 'reference', '--id', 'entries/ttl-v2', '--title', 'TTL v2', '--supersedes', 'entries/ttl-v1', '--evidence', 'commit:2', '--apply', '--scope', 'project']);
    const afterSupersede = runCliJson(cliRoot, ['kb', 'conflicts', '--scope', 'project']);
    assert.equal(afterSupersede.total, 0, 'superseding an entry must not reopen an open conflict against it');

    runCliJson(cliRoot, ['kb', 'add', 'Unrelated deployment checklist note.', '--kind', 'reference', '--id', 'entries/other', '--title', 'Other', '--evidence', 'commit:3', '--apply', '--scope', 'project']);
    const updatedConflict = runCliJson(cliRoot, ['kb', 'update', 'entries/other', 'Gateway cache TTL is 900 seconds across regions.', '--evidence', 'commit:4', '--scope', 'project']);
    assert.ok(Array.isArray(updatedConflict.conflicts) && updatedConflict.conflicts.length >= 1, 'kb update on Wiki must detect heuristic conflicts');

    const m1 = runCliJson(cliRoot, ['kb', 'add', 'Compact test v1.', '--kind', 'episodic', '--type', 'work_fact', '--session', 's1', '--evidence', 'msg:1', '--scope', 'project']);
    runCliJson(cliRoot, ['kb', 'update', m1.id, 'Compact test v2.', '--evidence', 'msg:2', '--scope', 'project']);
    runCliJson(cliRoot, ['kb', 'add', 'Compact test v3.', '--kind', 'episodic', '--type', 'verified_fix', '--session', 's2', '--supersedes', m1.id, '--evidence', 'msg:3', '--scope', 'project']);
    const compactOut = runCli(cliRoot, ['kb', 'get', m1.id, '--history', '--sources', '--lineage', '--format', 'compact', '--scope', 'project']);
    assert.match(compactOut, /history:/);
    assert.match(compactOut, /source_messages:/);
    assert.match(compactOut, /lineage:/);
    assert.match(compactOut, /superseded_by:/);
  } finally {
    rmSync(cliRoot, { recursive: true, force: true });
  }
});
