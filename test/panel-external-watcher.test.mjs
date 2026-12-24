import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RM_RETRY_OPTIONS } from '../dist/common.js';
import { createPanelServer, PANEL_API_CAPABILITIES } from '../dist/http.js';
import {
  categoriesForPanelMutationPath,
  categoriesForStudioAction,
  classifyCodeGraphWatchFile,
  classifyEvolveWatchFile,
  isIgnoredExternalWatchPath,
  PanelExternalStateWatcher,
} from '../dist/panel/external-watcher.js';
import { WorkflowStore } from '../dist/workflow-runtime.js';

function makeTempDir(t, prefix = 'evolve-ext-watch-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, ...RM_RETRY_OPTIONS }));
  return dir;
}

async function apiJson(url, token, path, options = {}) {
  const res = await fetch(`${url}${path}`, {
    ...options,
    headers: {
      'X-Evolve-Token': token,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, raw: text };
}

async function connectSse(url, token) {
  const controller = new AbortController();
  const res = await fetch(`${url}/api/v1/events?token=${encodeURIComponent(token)}`, {
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = [];
  let buffer = '';

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!block.trim() || block.startsWith(':')) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          const rawData = dataLines.join('\n');
          let data = rawData;
          try {
            data = JSON.parse(rawData);
          } catch {
            // keep raw string
          }
          const parsed = { event: eventName, data };
          events.push(parsed);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const waiter = waiters[i];
            if (waiter.predicate(parsed)) {
              waiters.splice(i, 1);
              clearTimeout(waiter.timer);
              waiter.resolve(parsed);
            }
          }
        }
      }
    } catch {
      // stream aborted or closed
    }
  })();

  const waitFor = (predicate, timeoutMs = 4_000, fromIndex = 0) => {
    for (let i = fromIndex; i < events.length; i += 1) {
      if (predicate(events[i])) return Promise.resolve(events[i]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pos = waiters.findIndex(w => w.timer === timer);
        if (pos !== -1) waiters.splice(pos, 1);
        reject(new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(events.slice(fromIndex))}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  };

  await waitFor(e => e.event === 'connected', 4_000);

  return {
    events,
    waitFor,
    close: async () => {
      controller.abort();
      await reader.cancel().catch(() => undefined);
      await pump.catch(() => undefined);
    },
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('external watcher file classification and anti-loop ignore rules', () => {
  assert.equal(classifyEvolveWatchFile('workflow.db'), '/api/v1/sessions/external');
  assert.equal(classifyEvolveWatchFile('workflow.db-wal'), '/api/v1/sessions/external');
  assert.equal(classifyEvolveWatchFile('history-signals.db-wal'), '/api/v1/sessions/external');
  assert.equal(classifyEvolveWatchFile('memory.db'), '/api/v1/kb/external');
  assert.equal(classifyEvolveWatchFile('memory.db-wal'), '/api/v1/kb/external');
  assert.equal(classifyEvolveWatchFile('closeout.db-wal'), '/api/v1/wiki/external');
  assert.equal(classifyEvolveWatchFile('pending-reminders.json'), '/api/v1/hook-jobs/external');
  assert.equal(classifyCodeGraphWatchFile('codegraph.db'), '/api/v1/code/external');
  assert.equal(classifyCodeGraphWatchFile('codegraph.db-wal'), '/api/v1/code/external');

  // Must ignore -shm, lock files, temp files, telemetry, null filenames
  assert.equal(classifyEvolveWatchFile('workflow.db-shm'), null);
  assert.equal(classifyEvolveWatchFile('memory.db-shm'), null);
  assert.equal(classifyEvolveWatchFile('closeout.db-shm'), null);
  assert.equal(classifyEvolveWatchFile('history-signals.db-shm'), null);
  assert.equal(classifyEvolveWatchFile('.memory-file-locks.db'), null);
  assert.equal(classifyEvolveWatchFile('.memory-file-locks.db-wal'), null);
  assert.equal(classifyEvolveWatchFile('worker.lock'), null);
  assert.equal(classifyEvolveWatchFile('closeout.lock'), null);
  assert.equal(classifyEvolveWatchFile('telemetry.db-wal'), null);
  assert.equal(classifyEvolveWatchFile('.evolve-123-abcd.tmp'), null);
  assert.equal(classifyEvolveWatchFile(null), null);
  assert.equal(classifyCodeGraphWatchFile('codegraph.db-shm'), null);
  assert.equal(classifyCodeGraphWatchFile('codegraph.lock'), null);

  assert.equal(isIgnoredExternalWatchPath('wf-1/outputs/foo.tmp'), true);
  assert.equal(isIgnoredExternalWatchPath('wf-1/tmp/scratch.json'), true);
  assert.equal(isIgnoredExternalWatchPath('.preview/index.html'), true);
  assert.equal(isIgnoredExternalWatchPath('wf-1/run-1/outputs/result.json'), false);

  assert.deepEqual(categoriesForPanelMutationPath('/api/v1/sessions/workflow/decide'), ['/api/v1/sessions/external']);
  assert.deepEqual(categoriesForPanelMutationPath('/api/v1/kb/episodic'), ['/api/v1/kb/external']);
  assert.deepEqual(categoriesForPanelMutationPath('/api/v1/wiki/apply'), ['/api/v1/wiki/external', '/api/v1/kb/external']);
  assert.deepEqual(categoriesForPanelMutationPath('/api/v1/hook-jobs/retry'), ['/api/v1/hook-jobs/external']);
  assert.deepEqual(categoriesForPanelMutationPath('/api/v1/code/rebuild'), ['/api/v1/code/external']);
  assert.ok(categoriesForStudioAction('harvest-pending').includes('/api/v1/wiki/external'));
  assert.deepEqual(categoriesForStudioAction('kb-consolidate'), ['/api/v1/kb/external']);
});

test('PanelExternalStateWatcher falls back cleanly when recursive fs.watch is unsupported', async t => {
  const root = makeTempDir(t, 'evolve-fallback-');
  const runsOut = join(root, '.evolve', 'runs', 'wf-1', 'run-1', 'outputs');
  mkdirSync(runsOut, { recursive: true });

  const emitted = [];
  const fakeWatch = (dir, options, listener) => {
    if (options && typeof options === 'object' && options.recursive) {
      const err = new Error('recursive watch not supported on this platform');
      err.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
      throw err;
    }
    return watch(dir, options, listener);
  };

  const watcher = new PanelExternalStateWatcher(root, {
    debounceMs: 60,
    fallbackPollMs: 100,
    watchImpl: fakeWatch,
    onMutation: event => emitted.push(event),
  });
  t.after(() => watcher.close());

  watcher.start();
  assert.equal(watcher.isActive(), true);
  assert.ok(watcher.getActiveWatchCount() >= 2);
  await sleep(100);

  // Write nested artifact under runs/ after initial async baseline settles
  writeFileSync(join(runsOut, 'task-summary.json'), JSON.stringify({ done: true }), 'utf8');

  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline && emitted.length === 0) {
    await sleep(50);
  }
  assert.ok(emitted.length >= 1, 'Expected fallback polling to detect nested runs/ file change');
  assert.deepEqual(emitted[0], {
    path: '/api/v1/sessions/external',
    workspace: root,
    source: 'fs-watch',
  });
});

test('createPanelServer broadcasts external fs-watch SSE mutations, debounces bursts, and supports lazy directory creation', async t => {
  const root = makeTempDir(t, 'evolve-sse-ext-');
  const canonicalRoot = realpathSync(root);
  const globalRoot = makeTempDir(t, 'evolve-sse-global-');

  const handle = createPanelServer(root, {
    host: '127.0.0.1',
    port: 0,
    globalRoot,
    externalWatcherDebounceMs: 120,
    externalWatcherCooldownMs: 400,
  });
  t.after(() => handle.close());
  const { url, token } = await handle.start();

  // Capability flag exposed
  assert.ok(PANEL_API_CAPABILITIES.includes('external-mutation-events'));
  const health = await apiJson(url, token, '/api/v1/health');
  assert.equal(health.status, 200);
  assert.ok(health.body.capabilities.includes('external-mutation-events'));

  // Connect SSE before .evolve/, wiki/, .codegraph/ even exist
  const sse = await connectSse(url, token);
  t.after(() => sse.close());

  // 1. Lazy creation of .evolve/ + workflow.db-wal + nested runs/ artifact -> debounced to sessions/external
  let cursor = sse.events.length;
  mkdirSync(join(root, '.evolve', 'runs', 'wf-ext-1', 'run-01', 'outputs'), { recursive: true });
  writeFileSync(join(root, '.evolve', 'workflow.db-wal'), 'wal-frame-1', 'utf8');
  writeFileSync(join(root, '.evolve', 'runs', 'wf-ext-1', 'run-01', 'outputs', 'x.json'), '{"step":1}', 'utf8');
  writeFileSync(join(root, '.evolve', 'runs', 'wf-ext-1', 'run-01', 'outputs', 'y.json'), '{"step":2}', 'utf8');

  const sessionEvt = await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/sessions/external' && e.data?.source === 'fs-watch',
    4_000,
    cursor,
  );
  assert.equal(sessionEvt.data.workspace, canonicalRoot);

  // Give debounce window a brief settle, then verify burst was coalesced (at most 1-2 events, not 4+)
  await sleep(250);
  const burstCount = sse.events
    .slice(cursor)
    .filter(e => e.event === 'mutation' && e.data?.path === '/api/v1/sessions/external' && e.data?.source === 'fs-watch')
    .length;
  assert.ok(burstCount >= 1 && burstCount <= 2, `Expected debounced session mutation count, got ${burstCount}`);

  // 2. External writes to memory.db-wal -> /api/v1/kb/external
  cursor = sse.events.length;
  writeFileSync(join(root, '.evolve', 'memory.db-wal'), 'mem-wal-1', 'utf8');
  const kbEvt = await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/kb/external' && e.data?.source === 'fs-watch',
    4_000,
    cursor,
  );
  assert.equal(kbEvt.data.workspace, canonicalRoot);

  // 3. External writes to closeout.db-wal and wiki/ -> /api/v1/wiki/external
  cursor = sse.events.length;
  writeFileSync(join(root, '.evolve', 'closeout.db-wal'), 'closeout-wal-1', 'utf8');
  const wikiEvt = await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/wiki/external' && e.data?.source === 'fs-watch',
    4_000,
    cursor,
  );
  assert.equal(wikiEvt.data.workspace, canonicalRoot);

  // 4. External writes to hook-jobs/ and pending-reminders.json -> /api/v1/hook-jobs/external
  cursor = sse.events.length;
  mkdirSync(join(root, '.evolve', 'hook-jobs'), { recursive: true });
  writeFileSync(join(root, '.evolve', 'hook-jobs', 'job-1.json'), '{"state":"pending"}', 'utf8');
  const hookEvt = await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/hook-jobs/external' && e.data?.source === 'fs-watch',
    4_000,
    cursor,
  );
  assert.equal(hookEvt.data.workspace, canonicalRoot);

  // 5. External writes to .codegraph/codegraph.db-wal -> /api/v1/code/external
  cursor = sse.events.length;
  mkdirSync(join(root, '.codegraph'), { recursive: true });
  writeFileSync(join(root, '.codegraph', 'codegraph.db-wal'), 'cg-wal-1', 'utf8');
  const codeEvt = await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/code/external' && e.data?.source === 'fs-watch',
    4_000,
    cursor,
  );
  assert.equal(codeEvt.data.workspace, canonicalRoot);
});

test('read-only GET endpoints and -shm/lock/tmp writes never trigger SSE mutation storms, and self-writes deduplicate', async t => {
  const root = makeTempDir(t, 'evolve-sse-noloop-');
  const globalRoot = makeTempDir(t, 'evolve-sse-noloop-global-');

  // Seed a real WAL-mode workflow.db before starting SSE
  const store = new WorkflowStore(root);
  try {
    store.open('wf-read-1', 'Read only test', 'Verify no loop', [{ id: 's1', command: 'ew-analyze', args: [] }], { actor: 'tester' });
  } finally {
    store.close();
  }

  const handle = createPanelServer(root, {
    host: '127.0.0.1',
    port: 0,
    globalRoot,
    externalWatcherDebounceMs: 100,
    externalWatcherCooldownMs: 500,
  });
  t.after(() => handle.close());
  const { url, token } = await handle.start();

  const sse = await connectSse(url, token);
  t.after(() => sse.close());
  await sleep(150);

  // 1. Read-only GETs + ignored files (-shm, locks, tmp) must produce ZERO mutation events
  const beforeNoop = sse.events.length;
  const sessionsRes = await apiJson(url, token, '/api/v1/sessions');
  assert.equal(sessionsRes.status, 200);
  const workflowRes = await apiJson(url, token, '/api/v1/sessions/workflow?id=wf-read-1');
  assert.equal(workflowRes.status, 200);
  const overviewRes = await apiJson(url, token, '/api/v1/overview');
  assert.equal(overviewRes.status, 200);
  const triageRes = await apiJson(url, token, '/api/v1/triage');
  assert.equal(triageRes.status, 200);
  const kbListRes = await apiJson(url, token, '/api/v1/kb/list');
  assert.equal(kbListRes.status, 200);

  writeFileSync(join(root, '.evolve', 'workflow.db-shm'), 'shm-touch', 'utf8');
  writeFileSync(join(root, '.evolve', 'memory.db-shm'), 'shm-touch', 'utf8');
  writeFileSync(join(root, '.evolve', '.memory-file-locks.db-wal'), 'lock-touch', 'utf8');
  writeFileSync(join(root, '.evolve', 'worker.lock'), '12345', 'utf8');
  writeFileSync(join(root, '.evolve', '.evolve-1-abc.tmp'), 'tmp', 'utf8');

  await sleep(350);
  const unexpected = sse.events.slice(beforeNoop).filter(e => e.event === 'mutation');
  assert.deepEqual(unexpected, [], `Expected zero mutation events from reads/-shm/locks, got: ${JSON.stringify(unexpected)}`);

  // 2. Panel HTTP self-write emits HTTP mutation once and suppresses immediate fs-watch echo
  const beforeSelf = sse.events.length;
  const added = await apiJson(url, token, '/api/v1/kb/episodic', {
    method: 'POST',
    body: JSON.stringify({
      content: 'Self-write deduplication verification memory record.',
      type: 'work_fact',
      scene: 'test',
    }),
  });
  assert.equal(added.status, 200, added.raw);

  await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/kb/episodic',
    2_000,
    beforeSelf,
  );
  await sleep(300);

  const fsEchoes = sse.events
    .slice(beforeSelf)
    .filter(e => e.event === 'mutation' && e.data?.path === '/api/v1/kb/external' && e.data?.source === 'fs-watch');
  assert.deepEqual(fsEchoes, [], `Expected self-write cooldown to suppress fs-watch echo, got: ${JSON.stringify(fsEchoes)}`);

  // 3. Real external SQLite WorkflowStore write triggers /api/v1/sessions/external, and subsequent GET refresh stays silent
  const beforeExternalSql = sse.events.length;
  const externalStore = new WorkflowStore(root);
  try {
    externalStore.open('wf-read-2', 'External CLI session', 'Verify real SQLite WAL write', [{ id: 's1', command: 'ew-analyze', args: [] }], { actor: 'cli' });
  } finally {
    externalStore.close();
  }
  await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/sessions/external' && e.data?.source === 'fs-watch',
    4_000,
    beforeExternalSql,
  );
  await sleep(150);
  const afterRefreshStart = sse.events.length;
  const refreshedSessions = await apiJson(url, token, '/api/v1/sessions');
  assert.equal(refreshedSessions.status, 200);
  assert.equal(refreshedSessions.body.workflow.sessions.length, 2);
  await sleep(300);
  const loopEvents = sse.events.slice(afterRefreshStart).filter(e => e.event === 'mutation');
  assert.deepEqual(loopEvents, [], `Expected zero refresh-loop mutations after GET /api/v1/sessions, got: ${JSON.stringify(loopEvents)}`);
});

test('external watcher follows workspace switch and releases handles on SSE disconnect and close', async t => {
  const ws1 = mkdtempSync(join(tmpdir(), 'evolve-ws1-'));
  const ws2 = makeTempDir(t, 'evolve-ws2-');
  const globalRoot = makeTempDir(t, 'evolve-ws-global-');
  const canonicalWs2 = realpathSync(ws2);

  mkdirSync(join(ws1, '.evolve'), { recursive: true });
  mkdirSync(join(ws2, '.evolve'), { recursive: true });

  t.after(() => {
    if (existsSync(ws1)) rmSync(ws1, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
  });

  const handle = createPanelServer(ws1, {
    host: '127.0.0.1',
    port: 0,
    globalRoot,
    workspaces: [ws1, ws2],
    externalWatcherDebounceMs: 100,
    externalWatcherCooldownMs: 300,
  });
  t.after(() => handle.close());
  const { url, token } = await handle.start();

  const sse = await connectSse(url, token);

  // Switch active workspace from ws1 to ws2
  const switched = await apiJson(url, token, '/api/v1/workspaces/select', {
    method: 'POST',
    body: JSON.stringify({ root: ws2 }),
  });
  assert.equal(switched.status, 200, switched.raw);

  // ws1 handles must already be released (safe to remove even on Windows!)
  rmSync(ws1, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
  assert.equal(existsSync(ws1), false);

  // External write in ws2 emits SSE mutation for ws2
  const cursor = sse.events.length;
  writeFileSync(join(ws2, '.evolve', 'workflow.db-wal'), 'ws2-update', 'utf8');
  const evt = await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/sessions/external' && e.data?.source === 'fs-watch',
    4_000,
    cursor,
  );
  assert.equal(evt.data.workspace, canonicalWs2);

  // Disconnect last SSE client -> releases all watchers cleanly
  await sse.close();
  await sleep(100);
  await handle.close();

  // Temp directory ws2 must also be cleanly removable without EBUSY/EPERM
  rmSync(ws2, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
  assert.equal(existsSync(ws2), false);
});

test('incremental runs fallback scan covers nested files beyond per-tick budget', async t => {
  const root = makeTempDir(t, 'evolve-fallback-budget-');
  const runsRoot = join(root, '.evolve', 'runs');
  for (let i = 0; i < 12; i += 1) {
    const outDir = join(runsRoot, `wf-${String(i).padStart(2, '0')}`, 'run-01', 'outputs');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'report.md'), `initial-${i}`, 'utf8');
  }

  const emitted = [];
  const fakeWatch = (dir, options, listener) => {
    if (options && typeof options === 'object' && options.recursive) {
      const err = new Error('recursive watch not supported on this platform');
      err.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
      throw err;
    }
    return watch(dir, options, listener);
  };

  const watcher = new PanelExternalStateWatcher(root, {
    debounceMs: 40,
    fallbackPollMs: 30,
    fallbackScanBudget: 8,
    watchImpl: fakeWatch,
    onMutation: event => emitted.push(event),
  });
  t.after(() => watcher.close());

  watcher.start();
  await sleep(300);
  assert.equal(emitted.length, 0, 'Baseline seeding should not emit spurious mutations');

  // Modify a deep file in the final session directory beyond an 8-entry per-tick budget
  const deepTarget = join(runsRoot, 'wf-11', 'run-01', 'outputs', 'report.md');
  writeFileSync(deepTarget, 'updated-deep-content-11', 'utf8');

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && emitted.length === 0) {
    await sleep(50);
  }
  assert.ok(emitted.length >= 1, 'Expected incremental fallback scan to reach wf-11 nested report.md');
  assert.equal(emitted[0].path, '/api/v1/sessions/external');
});

test('external write during self-write cooldown is deferred instead of dropped', async t => {
  const root = makeTempDir(t, 'evolve-cooldown-defer-');
  const globalRoot = makeTempDir(t, 'evolve-cooldown-global-');

  const handle = createPanelServer(root, {
    host: '127.0.0.1',
    port: 0,
    globalRoot,
    externalWatcherDebounceMs: 80,
    externalWatcherCooldownMs: 350,
  });
  t.after(() => handle.close());
  const { url, token } = await handle.start();

  const sse = await connectSse(url, token);
  t.after(() => sse.close());

  const before = sse.events.length;
  const added = await apiJson(url, token, '/api/v1/kb/episodic', {
    method: 'POST',
    body: JSON.stringify({
      content: 'Panel write that initiates cooldown window.',
      type: 'work_fact',
      scene: 'test',
    }),
  });
  assert.equal(added.status, 200, added.raw);

  await sse.waitFor(e => e.event === 'mutation' && e.data?.path === '/api/v1/kb/episodic', 2_000, before);

  // Simulate a genuinely NEW external write inside the 350ms cooldown window
  await sleep(60);
  writeFileSync(join(root, '.evolve', 'memory.db-wal'), 'external-wal-frame-during-cooldown', 'utf8');

  // Must still be delivered once cooldown elapses rather than silently lost
  const deferredEvt = await sse.waitFor(
    e => e.event === 'mutation' && e.data?.path === '/api/v1/kb/external' && e.data?.source === 'fs-watch',
    3_000,
    before,
  );
  assert.equal(deferredEvt.data.source, 'fs-watch');
});

test('legacy .agent-memory storage and mixed workspaces emit only for active non-shadowed databases', async t => {
  const root = makeTempDir(t, 'evolve-legacy-watch-');
  const legacyDir = join(root, '.agent-memory');
  const evolveDirPath = join(root, '.evolve');
  mkdirSync(legacyDir, { recursive: true });
  mkdirSync(evolveDirPath, { recursive: true });

  // Mixed workspace: memory.db migrated to .evolve, workflow.db still in .agent-memory
  writeFileSync(join(evolveDirPath, 'memory.db'), 'migrated-memory-db', 'utf8');
  writeFileSync(join(legacyDir, 'workflow.db'), 'legacy-workflow-db', 'utf8');
  writeFileSync(join(legacyDir, 'memory.db'), 'stale-legacy-memory-db', 'utf8');

  const emitted = [];
  const watcher = new PanelExternalStateWatcher(root, {
    debounceMs: 60,
    onMutation: event => emitted.push(event),
  });
  t.after(() => watcher.close());
  watcher.start();
  await sleep(100);

  // Stale legacy memory.db (shadowed by .evolve/memory.db) should be ignored
  writeFileSync(join(legacyDir, 'memory.db-wal'), 'stale-wal-write', 'utf8');
  await sleep(200);
  assert.equal(emitted.filter(e => e.path === '/api/v1/kb/external').length, 0);

  // Active legacy workflow.db must trigger /api/v1/sessions/external
  writeFileSync(join(legacyDir, 'workflow.db-wal'), 'active-legacy-wal-write', 'utf8');
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline && !emitted.some(e => e.path === '/api/v1/sessions/external')) {
    await sleep(50);
  }
  assert.ok(emitted.some(e => e.path === '/api/v1/sessions/external'), 'Expected legacy workflow.db-wal to emit mutation');
});

test('directory disappearance invalidates categories and directory replacement reattaches watchers', async t => {
  const root = makeTempDir(t, 'evolve-dir-replace-');
  const evolveDirPath = join(root, '.evolve');
  const backupDirPath = join(root, '.evolve-backup');
  mkdirSync(evolveDirPath, { recursive: true });
  writeFileSync(join(evolveDirPath, 'workflow.db'), 'orig-db', 'utf8');

  const emitted = [];
  const watcher = new PanelExternalStateWatcher(root, {
    debounceMs: 60,
    onMutation: event => emitted.push(event),
  });
  t.after(() => watcher.close());
  watcher.start();
  await sleep(100);

  // 1. Rename .evolve away -> must emit invalidation
  renameSync(evolveDirPath, backupDirPath);
  const disappearDeadline = Date.now() + 2_500;
  while (Date.now() < disappearDeadline && !emitted.some(e => e.path === '/api/v1/sessions/external')) {
    await sleep(50);
  }
  assert.ok(emitted.some(e => e.path === '/api/v1/sessions/external'), 'Expected invalidation when .evolve disappears');

  // 2. Recreate .evolve at the same path and write inside the replacement -> must reattach & detect
  mkdirSync(evolveDirPath, { recursive: true });
  await sleep(200);
  const countBeforeNewWrite = emitted.length;
  writeFileSync(join(evolveDirPath, 'memory.db-wal'), 'new-evolve-mem-wal', 'utf8');
  const reattachDeadline = Date.now() + 2_500;
  while (Date.now() < reattachDeadline && !emitted.slice(countBeforeNewWrite).some(e => e.path === '/api/v1/kb/external')) {
    await sleep(50);
  }
  assert.ok(
    emitted.slice(countBeforeNewWrite).some(e => e.path === '/api/v1/kb/external'),
    'Expected reattached watcher on replaced .evolve to detect memory.db-wal write',
  );
});

test('null filename watch callbacks fall back to SQLite fingerprint checks without false positives', async t => {
  const root = makeTempDir(t, 'evolve-null-fn-');
  const evolveDirPath = join(root, '.evolve');
  const codegraphDirPath = join(root, '.codegraph');
  mkdirSync(evolveDirPath, { recursive: true });
  mkdirSync(codegraphDirPath, { recursive: true });
  writeFileSync(join(evolveDirPath, 'workflow.db'), 'wf-v1', 'utf8');
  writeFileSync(join(codegraphDirPath, 'codegraph.db'), 'cg-v1', 'utf8');

  const callbacks = new Map();
  const mockWatch = (dir, _options, listener) => {
    const emitter = new EventEmitter();
    emitter.close = () => { callbacks.delete(dir); };
    callbacks.set(dir, listener);
    return emitter;
  };

  const emitted = [];
  const watcher = new PanelExternalStateWatcher(root, {
    debounceMs: 40,
    watchImpl: mockWatch,
    onMutation: event => emitted.push(event),
  });
  t.after(() => watcher.close());
  watcher.start();

  const evolveListener = callbacks.get(evolveDirPath);
  const cgListener = callbacks.get(codegraphDirPath);
  assert.ok(evolveListener && cgListener);

  // Null filename with NO underlying change must NOT emit
  evolveListener('change', null);
  cgListener('change', null);
  await sleep(120);
  assert.equal(emitted.length, 0);

  // Null filename AFTER real writes must detect both DB changes via fingerprints
  writeFileSync(join(evolveDirPath, 'workflow.db-wal'), 'wf-wal-change', 'utf8');
  writeFileSync(join(codegraphDirPath, 'codegraph.db-wal'), 'cg-wal-change', 'utf8');
  evolveListener('change', null);
  cgListener('change', null);
  await sleep(120);

  const paths = new Set(emitted.map(e => e.path));
  assert.ok(paths.has('/api/v1/sessions/external'));
  assert.ok(paths.has('/api/v1/code/external'));
});

test('fallback runs scanner skips completed historical sessions from workflow.db while watching active ones', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = makeTempDir(t, 'evolve-skip-completed-');
  const store = new WorkflowStore(root);
  try {
    store.open('wf-done', 'Completed session', 'Done', [{ id: 's1', command: 'ew-analyze', args: [] }], { actor: 'tester' });
    store.open('wf-active', 'Active session', 'Open', [{ id: 's1', command: 'ew-analyze', args: [] }], { actor: 'tester' });
  } finally {
    store.close();
  }

  // Mark wf-done as completed in workflow.db
  const db = new DatabaseSync(join(root, '.evolve', 'workflow.db'));
  try {
    const row = db.prepare('SELECT body FROM sessions WHERE id = ?').get('wf-done');
    const parsed = JSON.parse(String(row.body));
    parsed.status = 'completed';
    parsed.completed_at = new Date().toISOString();
    db.prepare('UPDATE sessions SET body = ? WHERE id = ?').run(JSON.stringify(parsed), 'wf-done');
  } finally {
    db.close();
  }

  const doneOut = join(root, '.evolve', 'runs', 'wf-done', 'run-01', 'outputs');
  const activeOut = join(root, '.evolve', 'runs', 'wf-active', 'run-01', 'outputs');
  mkdirSync(doneOut, { recursive: true });
  mkdirSync(activeOut, { recursive: true });
  writeFileSync(join(doneOut, 'report.md'), 'old-done', 'utf8');
  writeFileSync(join(activeOut, 'report.md'), 'old-active', 'utf8');

  const emitted = [];
  const fakeWatch = (dir, options, listener) => {
    if (options && typeof options === 'object' && options.recursive) {
      const err = new Error('recursive watch not supported');
      err.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
      throw err;
    }
    return watch(dir, options, listener);
  };

  const watcher = new PanelExternalStateWatcher(root, {
    debounceMs: 40,
    fallbackPollMs: 40,
    fallbackScanBudget: 50,
    watchImpl: fakeWatch,
    onMutation: event => emitted.push(event),
  });
  t.after(() => watcher.close());
  watcher.start();
  await sleep(160);
  assert.equal(emitted.length, 0);

  // Changes inside a completed historical session dir are skipped by the fallback scanner
  writeFileSync(join(doneOut, 'report.md'), 'touched-done', 'utf8');
  await sleep(180);
  assert.equal(emitted.length, 0, 'Completed session directory should be skipped by fallback scanner');

  // Changes inside the active open session dir are still detected promptly
  writeFileSync(join(activeOut, 'report.md'), 'updated-active', 'utf8');
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline && emitted.length === 0) {
    await sleep(40);
  }
  assert.ok(emitted.some(e => e.path === '/api/v1/sessions/external'), 'Expected active session run file edit to emit');
});


