import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  MemoryStore,
  Wiki,
  initWiki,
  proposeObservationToWiki,
  readWikiPurpose,
  refreshLivingObservations,
} from '../dist/index.js';
import { defaultMemoryDbPath } from '../dist/memory.js';
import { KnowledgeStore } from '../dist/kb.js';
import { unifiedSearch } from '../dist/search.js';
import { groundMemories } from '../dist/memory-evidence.js';
import { recordQueryAndHits } from '../dist/knowledge-telemetry.js';
import { getExtractMemoriesAgentPrompt } from '../dist/upstream/l1-extraction.js';

const CLI = resolve('dist/workflow-cli.js');

function runCli(args, cwd) {
  const stdout = execFileSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return JSON.parse(stdout);
}

test('context collapses identical text within a scope before limiting, retaining audit records and other scopes', async t => {
  const project = new MemoryStore(':memory:');
  const global = new MemoryStore(':memory:');
  t.after(() => { project.close(); global.close(); });
  const kb = new KnowledgeStore([{ scope: 'project', memory: project }, { scope: 'global', memory: global }]);
  const content = 'RouteProbe shared note';
  await project.put({ content, type: 'work_method', priority: 90 });
  await project.put({ content, type: 'work_fact', priority: 80 });
  await project.put({ content: 'RouteProbe distinct note', priority: 10 });
  await global.put({ content, priority: 70 });
  const result = await unifiedSearch({ kb }, 'RouteProbe', {
    mode: 'context', from: 'kb', limit: 3, applyDecay: false, explore: false,
  });
  assert.equal(result.episodic.length, 3);
  assert.deepEqual(result.episodic.filter(r => r.content === content).map(r => r.scope).sort(), ['global', 'project']);
  assert.equal(project.list().results.length, 3);
});

test('context deduplicates episodic content before bounded exploration so duplicates never steal the exploration slot', async t => {
  const project = new MemoryStore(':memory:');
  t.after(() => project.close());
  const kb = new KnowledgeStore([{ scope: 'project', memory: project }]);
  const shared = 'ExploreDedupProbe alpha';
  await project.put({ id: 'a1-shared', content: shared, type: 'work_method' });
  await project.put({ id: 'a2-item', content: 'ExploreDedupProbe bravo' });
  await project.put({ id: 'a3-item', content: 'ExploreDedupProbe charlie' });
  await project.put({ id: 'a4-item', content: 'ExploreDedupProbe delta' });
  await project.put({ id: 'a5-dup', content: shared, type: 'work_fact' });
  await project.put({ id: 'a6-fresh', content: 'ExploreDedupProbe echo' });
  for (let i = 0; i < 5; i++) project.recordHits(['a1-shared', 'a2-item', 'a3-item', 'a4-item']);
  project.recordHits(['a5-dup']);
  for (let i = 0; i < 2; i++) project.recordHits(['a6-fresh']);
  const result = await unifiedSearch({ kb }, 'ExploreDedupProbe', {
    mode: 'context', from: 'kb', limit: 4, applyDecay: false, explore: true, trackUsage: false,
  });
  assert.deepEqual(result.episodic.map(r => r.id), ['a1-shared', 'a2-item', 'a3-item', 'a6-fresh']);
});

test('bi-temporal fields: groundMemories derives occurredAt, updates preserve it, supersession sets validUntil, and temporal search filters/boosts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-bitemporal-'));
  try {
    const messages = [
      { id: 'm1', role: 'user', timestamp: '2025-11-10T09:00:00.000Z', content: 'Deploy failed with ECONNRESET on payment gateway' },
      { id: 'm2', role: 'assistant', timestamp: '2025-11-10T09:05:00.000Z', content: 'Switched keep-alive timeout to 65000ms.' },
    ];
    const grounded = groundMemories([
      { content: 'Payment gateway ECONNRESET fixed by keep-alive timeout 65000ms', type: 'verified_fix', session: 's-nov', sourceMessageIds: ['m1', 'm2'] },
    ], messages);
    assert.equal(grounded[0].occurredAt, '2025-11-10T09:00:00.000Z');

    const memory = new MemoryStore(join(dir, 'memory.db'));
    const kb = new KnowledgeStore([{ scope: 'project', root: dir, memory }]);
    const oldRec = await kb.add({
      kind: 'episodic',
      content: 'Legacy webhook worker uses polling every 30s',
      type: 'work_fact',
      session: 's-old',
      occurredAt: '2025-06-15T10:00:00.000Z',
    });
    assert.equal(oldRec.occurredAt, '2025-06-15T10:00:00.000Z');

    // Updating metadata without occurredAt preserves original occurredAt
    const patched = await kb.update(oldRec.id, { topic: 'webhook-worker' });
    assert.equal(patched.occurredAt, '2025-06-15T10:00:00.000Z');

    // Superseding sets validUntil on old record
    const newRec = await kb.add({
      kind: 'episodic',
      content: 'Webhook worker switched to event-driven queue',
      type: 'work_fact',
      session: 's-new',
      occurredAt: '2026-03-20T12:00:00.000Z',
      supersedes: [oldRec.id],
    });
    const superseded = memory.get(oldRec.id, { trackUsage: false });
    assert.equal(superseded?.status, 'superseded');
    assert.equal(superseded?.supersededBy, newRec.id);
    assert.equal(superseded?.validUntil, '2026-03-20T12:00:00.000Z');

    // Temporal date range filter
    const filtered = await memory.search('webhook', {
      occurredAfter: '2026-01-01T00:00:00.000Z',
      applyDecay: false,
    });
    assert.equal(filtered.results.length, 1);
    assert.equal(filtered.results[0].id, newRec.id);

    // Explicit date cue in query activates temporal arm and finds the March 2026 event
    const cueHit = await memory.search('2026-03 release change', { applyDecay: false });
    assert.ok(cueHit.results.some(item => item.id === newRec.id));
    memory.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extraction policy: readWikiPurpose ignores default boilerplate and injects custom project mission + World/Experience rules', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-mission-'));
  try {
    initWiki(dir);
    assert.equal(readWikiPurpose(dir), undefined);

    writeFileSync(join(dir, 'wiki', 'purpose.md'), '# Wiki Purpose\n\nTrack SQLite storage invariants and payment retry fixes only.\n', 'utf8');
    const mission = readWikiPurpose(dir);
    assert.equal(mission, 'Track SQLite storage invariants and payment retry fixes only.');

    const prompt = getExtractMemoriesAgentPrompt('code', { mission });
    assert.match(prompt.system, /Separate World Facts from Agent Experiences/);
    assert.match(prompt.system, /Project Mission \(from wiki\/purpose\.md\)/);
    assert.match(prompt.system, /SQLite storage invariants/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('memory graph recall: causal links surface verified_fix from error query with zero lexical overlap, and CodeGraph entities bridge to memories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-graph-'));
  try {
    const memory = new MemoryStore(join(dir, 'memory.db'));
    const errRec = await memory.put({
      content: 'Windows teardown crashes with EBUSY_LOCK_99 during worker exit',
      type: 'error',
      session: 'sess-win-1',
      occurredAt: '2026-04-01T10:00:00.000Z',
    });
    const fixRec = await memory.put({
      content: 'Switch synchronous directory cleanup to asynchronous fs/promises rm with retry loop in src/billing/retry.ts',
      type: 'verified_fix',
      session: 'sess-win-1',
      occurredAt: '2026-04-01T10:05:00.000Z',
    });

    // Graph neighbors should contain a causal edge between errRec and fixRec
    const neighbors = memory.getGraphNeighbors(errRec.id);
    assert.ok(neighbors.some(n => n.id === fixRec.id && n.linkType === 'causal'));

    // Searching only for the error token (zero lexical overlap with fixRec) should recall fixRec via causal hop!
    const recalled = await memory.search('EBUSY_LOCK_99 teardown', { applyDecay: false });
    const hitFix = recalled.results.find(item => item.id === fixRec.id);
    assert.ok(hitFix, 'expected causal verified_fix to be recalled via graph traversal');
    assert.equal(hitFix.hop, 1);
    assert.match(hitFix.via ?? '', /causal/);

    // CodeGraph -> Memory entity bridge in unifiedSearch: query matches mock CodeGraph symbol/file, bridging to fixRec
    const kb = new KnowledgeStore([{ scope: 'project', root: dir, memory }]);
    const mockCode = {
      search: async () => [{
        node: {
          id: 'function:retry1234',
          kind: 'function',
          name: 'cleanupWorkerDir',
          qualifiedName: 'BillingRetry::cleanupWorkerDir',
          filePath: 'src/billing/retry.ts',
          startLine: 10,
          endLine: 30,
          signature: 'function cleanupWorkerDir(): Promise<void>',
        },
        score: 10,
        highlights: ['cleanupWorkerDir'],
      }],
    };
    const ctx = await unifiedSearch({ kb, code: mockCode }, 'cleanupWorkerDir', {
      mode: 'context',
      scope: 'project',
      applyDecay: false,
      trackUsage: false,
    });
    assert.equal(ctx.mode, 'context');
    assert.ok(
      ctx.episodic.some(item => item.id === fixRec.id),
      'expected CodeGraph file path hit to bridge directly to memory anchored on src/billing/retry.ts',
    );
    memory.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unified context budget trimming caps total output across sections and reports omitted counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-budget-'));
  try {
    initWiki(dir);
    const wiki = new Wiki(dir);
    const memory = new MemoryStore(join(dir, 'memory.db'));
    const kb = new KnowledgeStore([{ scope: 'project', root: dir, wiki, memory }]);

    for (let i = 1; i <= 4; i++) {
      await kb.add({
        kind: 'constraint',
        id: `entries/rule-${i}`,
        title: `Rule ${i}`,
        content: `Constraint rule ${i} for cache invalidation: ` + 'x'.repeat(220),
        scope: ['project'],
        sources: [`evidence:r${i}`],
      }, { apply: true, evidence: [`evidence:r${i}`] });
      await kb.add({
        kind: 'episodic',
        content: `Cache invalidation episodic observation ${i}: ` + 'y'.repeat(180),
        type: 'work_fact',
        session: `s-${i}`,
      });
    }

    const res = await unifiedSearch({ kb }, 'cache invalidation', {
      mode: 'context',
      scope: 'project',
      budgetChars: 700,
      applyDecay: false,
      trackUsage: false,
    });
    assert.equal(res.mode, 'context');
    assert.ok(res.context_budget, 'expected context_budget metadata');
    assert.equal(res.context_budget.budget_chars, 700);
    assert.equal(res.context_budget.truncated, true);
    assert.ok(res.constraints.length < 4, 'constraints should be trimmed within share of budget');
    assert.ok(res.episodic.length < 4, 'episodic hits should be trimmed within remaining budget');
    assert.ok(
      res.context_budget.omitted_counts.constraints > 0 || res.context_budget.omitted_counts.episodic > 0,
      'omitted_counts should reflect trimmed items',
    );
    memory.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('telemetry-driven living observations aggregate hot topics, detect conflicts, surface in context, and stage governed wiki proposals via CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-observations-'));
  let memory;
  try {
    initWiki(dir);
    const wiki = new Wiki(dir);
    memory = new MemoryStore(defaultMemoryDbPath(dir));

    await memory.put({
      content: 'In src/sqlite/wal.ts, SQLite WAL mode must stay enabled for concurrent readers.',
      type: 'work_fact',
      topic: 'sqlite-wal',
      session: 's1',
      occurredAt: '2026-02-01T10:00:00.000Z',
    });
    await memory.put({
      content: 'In src/sqlite/wal.ts, SQLite WAL mode must not stay enabled for concurrent readers.',
      type: 'correction',
      topic: 'sqlite-wal',
      session: 's2',
      occurredAt: '2026-03-01T10:00:00.000Z',
    });
    await memory.put({
      content: 'In src/sqlite/wal.ts, set busy_timeout=5000 when using WAL checkpoints.',
      type: 'verified_fix',
      topic: 'sqlite-wal',
      session: 's3',
      occurredAt: '2026-03-10T10:00:00.000Z',
    });

    // Seed telemetry query hotspot for sqlite-wal
    recordQueryAndHits(dir, {
      command: 'search_context',
      scope: 'project',
      query: 'sqlite wal busy_timeout',
      returnedItems: [],
    });

    const report = await refreshLivingObservations(memory, {
      mode: 'extractive',
      telemetryRoot: dir,
      scope: 'project',
      minProofCount: 2,
    });
    assert.equal(report.summary.observations_upserted, 1);
    assert.equal(report.summary.telemetry_boosted_topics, 1);
    assert.equal(report.summary.contested_observations, 1);
    const obs = report.observations[0];
    assert.equal(obs.id, 'obs:sqlite-wal');
    assert.equal(obs.proofCount, 3);
    assert.equal(obs.hasConflicts, true);
    assert.equal(obs.confidence, 'contested');
    assert.match(obs.summary, /Conflict\/Evolution/);

    // Context search surfaces the living observation
    const kb = new KnowledgeStore([{ scope: 'project', root: dir, wiki, memory }]);
    const ctx = await unifiedSearch({ kb }, 'sqlite wal', {
      mode: 'context',
      scope: 'project',
      applyDecay: false,
      trackUsage: false,
    });
    assert.equal(ctx.mode, 'context');
    assert.ok(ctx.observations?.some(item => item.id === 'obs:sqlite-wal' && item.proof_count === 3));

    // Governed proposal does NOT write directly to wiki/entries/
    const proposal = proposeObservationToWiki(wiki, obs);
    assert.ok(proposal.id);
    assert.equal(existsSync(join(dir, 'wiki', 'entries', 'obs-sqlite-wal.md')), false);

    memory.close();
    memory = undefined;

    // CLI round-trip: kb observations list / get / propose
    const listed = runCli(['kb', 'observations', 'list', '--root', dir, '--scope', 'project'], dir);
    assert.equal(listed.total, 1);
    assert.equal(listed.observations[0].id, 'obs:sqlite-wal');

    const fetched = runCli(['kb', 'observations', 'get', 'obs:sqlite-wal', '--root', dir, '--scope', 'project'], dir);
    assert.equal(fetched.proofCount, 3);
  } finally {
    memory?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('active search respects expiry before pagination and graph expansion while preserving history', async t => {
  const memory = new MemoryStore(':memory:');
  t.after(() => memory.close());
  const validUntil = '2026-02-01T00:00:00.000Z';
  const nowMs = Date.parse(validUntil);
  const expired = await memory.put({ id: 'a-expired', content: 'ExpiryProbe stale', validUntil, priority: 90 });
  const current = await memory.put({ id: 'b-current', content: 'ExpiryProbe current', priority: 10 });
  const options = { nowMs, limit: 1, applyDecay: false };
  const search = async extra => (await memory.search('ExpiryProbe', { ...options, ...extra })).results.map(r => r.id);
  assert.deepEqual(await search({ nowMs: nowMs - 1 }), [expired.id]);
  assert.deepEqual(await search({}), [current.id]);
  assert.deepEqual(await search({ status: 'all', limit: 10 }), [expired.id, current.id]);
  assert.deepEqual(memory.searchByEntities(['ExpiryProbe'], { nowMs }).map(r => r.id), [current.id]);
  assert.equal(memory.get(expired.id).validUntil, validUntil);
  assert.equal(memory.list().results.length, 2);
});
