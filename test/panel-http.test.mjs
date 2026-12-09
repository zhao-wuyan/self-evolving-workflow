import { spawn } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RM_RETRY_OPTIONS } from '../dist/common.js';
import {
  createPanelServer,
  PANEL_API_CAPABILITIES,
  PANEL_API_VERSION,
  PANEL_TOKEN_ENV,
} from '../dist/http.js';
import { WorkflowStore } from '../dist/workflow-runtime.js';
import { fixture } from './evolve-workflow-support.mjs';

async function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-panel-http-'));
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
  return {
    status: res.status,
    headers: res.headers,
    body: text ? JSON.parse(text) : undefined,
    raw: text,
  };
}

test('createPanelServer enforces loopback host, token, origin, sec-fetch-site, and secret masking', async t => {
  const root = await tempDir(t);
  const globalRoot = await tempDir(t);
  mkdirSync(join(root, '.evolve'), { recursive: true });
  writeFileSync(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: 'https://example.invalid/v1',
    model: 'test-model',
    apiKey: 'sk-super-secret-value-9999',
  }), 'utf8');

  assert.throws(() => createPanelServer(root, { host: '0.0.0.0', globalRoot }), /loopback/i);

  const handle = createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot });
  const started = await handle.start();
  t.after(() => handle.close());

  // 1. HTML entrypoint injects token meta + strict CSP
  const htmlRes = await fetch(`${started.url}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/);
  assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const html = await htmlRes.text();
  assert.ok(html.includes(`<meta name="evolve-token" content="${started.token}"`), 'Missing injected evolve-token meta');
  assert.ok(html.includes('<div id="root"></div>'), 'Missing SPA mount root');
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|fonts)/i, 'Compiled HTML must not reference external CDNs');

  // 2. Rejects missing or wrong token
  const noTok = await fetch(`${started.url}/api/v1/overview`);
  assert.equal(noTok.status, 401);
  const badTok = await apiJson(started.url, 'wrong-token', '/api/v1/overview');
  assert.equal(badTok.status, 401);

  // 3. Rejects malicious Origin / Sec-Fetch-Site / Host header
  const crossSite = await fetch(`${started.url}/api/v1/overview`, {
    headers: { 'X-Evolve-Token': started.token, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  const evilOrigin = await fetch(`${started.url}/api/v1/overview`, {
    headers: { 'X-Evolve-Token': started.token, Origin: 'https://evil.example' },
  });
  assert.equal(evilOrigin.status, 403);

  // 4. Secret masking on /api/v1/doctor
  const doc = await apiJson(started.url, started.token, '/api/v1/doctor');
  assert.equal(doc.status, 200);
  assert.equal(doc.body.model.modelConfigured, true);
  assert.equal(doc.body.model.apiKeyConfigured, true);
  assert.equal(doc.raw.includes('sk-super-secret-value-9999'), false, 'Doctor must never leak raw API keys');

  // 5. Reject path traversal on export out
  const escaped = await apiJson(started.url, started.token, '/api/v1/export', {
    method: 'POST',
    body: JSON.stringify({ target: 'markdown', out: '../outside-dir', dryRun: false }),
  });
  assert.equal(escaped.status, 400);
  assert.match(escaped.body.error, /escapes/i);
});

test('createPanelServer supports full KB CRUD, governed Wiki diff/CAS apply, workflow sessions, and SSE events', async t => {
  const f = fixture('panel-http-');
  t.after(f.cleanup);
  const root = f.root;
  const globalRoot = await tempDir(t);
  mkdirSync(join(root, 'wiki', 'entries'), { recursive: true });

  const handle = createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot });
  const { url, token } = await handle.start();
  t.after(() => handle.close());

  const health = await apiJson(url, token, '/api/v1/health');
  assert.equal(health.status, 200, health.raw);
  assert.ok(health.body.capabilities.includes('kb-tiers'));
  assert.ok(health.body.capabilities.includes('kb-consolidate'));

  // Connect SSE stream
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const sseRes = await fetch(`${url}/api/v1/events?token=${encodeURIComponent(token)}`, {
    signal: abortController.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  t.after(() => reader.cancel().catch(() => undefined));
  const firstChunk = await reader.read();
  const firstEvent = new TextDecoder().decode(firstChunk.value);
  assert.match(firstEvent, /event: connected/);

  // 1. Add, search, get, update, delete episodic memory
  const added = await apiJson(url, token, '/api/v1/kb/episodic', {
    method: 'POST',
    body: JSON.stringify({
      content: 'Always run npm run build before verifying MCP App bundle.',
      type: 'work_fact',
      scene: 'build',
      sources: ['turn-001'],
    }),
  });
  assert.equal(added.status, 200);
  const epiId = added.body.id;

  const searched = await apiJson(url, token, `/api/v1/kb/search?mode=context&q=${encodeURIComponent('MCP App bundle')}`);
  assert.equal(searched.status, 200);
  assert.ok(searched.body.episodic.some(item => item.rawId === epiId || item.id === epiId));

  const updated = await apiJson(url, token, '/api/v1/kb/episodic/update', {
    method: 'POST',
    body: JSON.stringify({
      id: epiId,
      content: 'Always run npm run build and test dist/app-panel.html before release.',
    }),
  });
  assert.equal(updated.status, 200);

  const detail = await apiJson(url, token, `/api/v1/kb/item?id=${encodeURIComponent(epiId)}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.history.length, 1);

  // 2. Propose Wiki change -> never modifies disk until applied -> CAS sha check -> apply
  const proposed = await apiJson(url, token, '/api/v1/wiki/propose', {
    method: 'POST',
    body: JSON.stringify({
      operation: 'create',
      entry: 'entries/studio-build',
      title: 'Studio Build Constraint',
      mode: 'constraint',
      body: 'Compile Preact UI to single-file dist/app-panel.html with default-src none CSP.',
      evidence: ['turn-001'],
    }),
  });
  assert.equal(proposed.status, 200);
  assert.equal(proposed.body.state, 'pending');
  assert.equal(proposed.body.beforeSha256, null);
  assert.ok(proposed.body.afterSha256);
  assert.equal(existsSync(join(root, 'wiki', 'entries', 'studio-build.md')), false, 'propose must not write entry directly');

  const wrongCas = await apiJson(url, token, '/api/v1/wiki/apply', {
    method: 'POST',
    body: JSON.stringify({
      id: proposed.body.id,
      expectedBaselineSha256: 'deadbeef',
    }),
  });
  assert.equal(wrongCas.status, 400);

  const applied = await apiJson(url, token, '/api/v1/wiki/apply', {
    method: 'POST',
    body: JSON.stringify({
      id: proposed.body.id,
      expectedBaselineSha256: null,
    }),
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.state, 'applied');
  assert.equal(applied.body.replayed, false);
  assert.equal(existsSync(join(root, 'wiki', 'entries', 'studio-build.md')), true);
  assert.match(readFileSync(join(root, 'wiki', 'entries', 'studio-build.md'), 'utf8'), /default-src none/);

  // 3. Telemetry & export dry-run
  const telemetry = await apiJson(url, token, '/api/v1/telemetry?syncLint=true');
  assert.equal(telemetry.status, 200);
  assert.equal(telemetry.body.lint.summary.wiki_active, 1);

  const exp = await apiJson(url, token, '/api/v1/export', {
    method: 'POST',
    body: JSON.stringify({ target: 'json', dryRun: true }),
  });
  assert.equal(exp.status, 200);
  assert.equal(exp.body.dry_run, true);
  assert.equal(exp.body.bundle.schema_version, 'evolve-kb-export/1.0');

  // 4. Workflow session overview + decide
  const store = new WorkflowStore(root);
  let rev = 0;
  try {
    const opened = store.open('wf-ui-1', 'Test studio workflow', 'Complete UI checks', [
      { id: 'gate', kind: 'decision', command: '', args: [], decision_ref: 'dec-1' },
      { id: 's1', command: 'ew-analyze', args: [] },
    ], { actor: 'tester' });
    rev = opened.orchestration_revision;
  } finally {
    store.close();
  }

  const sessions = await apiJson(url, token, '/api/v1/sessions');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.body.workflow.sessions.length, 1);
  assert.equal(sessions.body.workflow.selected.id, 'wf-ui-1');

  const decided = await apiJson(url, token, '/api/v1/sessions/workflow/decide', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'wf-ui-1',
      decisionId: 'dec-1',
      verdict: 'proceed',
      summary: 'Verified via studio API',
      revision: rev,
    }),
  });
  assert.equal(decided.status, 200, decided.raw);

  // 5. Read-only CodeGraph overview endpoint
  const codeOverview = await apiJson(url, token, '/api/v1/code/overview');
  assert.equal(codeOverview.status, 200);
  assert.equal(codeOverview.body.indexed, false);
  assert.deepEqual(codeOverview.body.stats, { files: 0, symbols: 0, edges: 0 });
  assert.deepEqual(codeOverview.body.hubs, []);
  assert.deepEqual(codeOverview.body.fileEdges, []);
});

test('createPanelServer supports caller-provided token and exposes versioned health contract', async t => {
  const root = await tempDir(t);
  const globalRoot = await tempDir(t);

  assert.throws(
    () => createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot, token: 'too-short' }),
    /32-256/,
  );
  assert.throws(
    () => createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot, token: `${'a'.repeat(32)} with space` }),
    /32-256/,
  );

  const customToken = 'evolve_external_host_token_0123456789abcdef';
  const handle = createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot, token: customToken });
  const started = await handle.start();
  t.after(() => handle.close());

  assert.equal(started.token, customToken);

  const unauthHealth = await fetch(`${started.url}/api/v1/health`);
  assert.equal(unauthHealth.status, 401);

  const health = await apiJson(started.url, customToken, '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.apiVersion, PANEL_API_VERSION);
  assert.deepEqual(health.body.capabilities, [...PANEL_API_CAPABILITIES]);
});

test('kb ui CLI accepts EVOLVE_PANEL_TOKEN without leaking token to stdout', async t => {
  const root = await tempDir(t);
  const envToken = 'orca_worker_secret_token_0123456789abcdef';
  const child = spawn(
    process.execPath,
    ['dist/workflow-cli.js', 'kb', 'ui', '--root', root, '--port', '0', '--format', 'json'],
    {
      cwd: process.cwd(),
      env: { ...process.env, [PANEL_TOKEN_ENV]: envToken },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  t.after(() => {
    if (!child.killed && child.exitCode === null) {
      child.kill();
    }
  });

  const stdoutText = await new Promise((resolveOut, rejectOut) => {
    let buf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      rejectOut(new Error(`Timed out waiting for kb ui startup JSON. stdout=${buf} stderr=${stderrBuf}`));
    }, 15_000);
    child.stderr.on('data', chunk => {
      stderrBuf += chunk.toString('utf8');
    });
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      try {
        JSON.parse(buf.trim());
        clearTimeout(timer);
        resolveOut(buf);
      } catch {
        // wait for full JSON payload
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      rejectOut(new Error(`kb ui exited early (${code}). stdout=${buf} stderr=${stderrBuf}`));
    });
  });

  assert.equal(stdoutText.includes(envToken), false, 'CLI stdout must never leak EVOLVE_PANEL_TOKEN');
  const summary = JSON.parse(stdoutText.trim());
  assert.equal(summary.schema_version, 'evolve-panel-server/1.0');
  assert.equal(summary.apiVersion, PANEL_API_VERSION);
  assert.equal(summary.status, 'listening');

  const health = await apiJson(summary.url, envToken, '/api/v1/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.apiVersion, PANEL_API_VERSION);
});

test('GET /api/v1/triage reads closeouts ledger without project or created_at columns', async t => {
  const root = await tempDir(t);
  const globalRoot = await tempDir(t);
  mkdirSync(join(root, '.evolve'), { recursive: true });
  const db = new DatabaseSync(join(root, '.evolve', 'closeout.db'));
  try {
    db.exec(`CREATE TABLE closeouts (
      id TEXT PRIMARY KEY,
      payload_hash TEXT NOT NULL,
      candidates TEXT NOT NULL,
      session_id TEXT,
      receipt_id TEXT
    )`);
    db.prepare('INSERT INTO closeouts (id, payload_hash, candidates, session_id, receipt_id) VALUES (?, ?, ?, ?, ?)')
      .run(
        'cl-test-1',
        'hash-1',
        JSON.stringify([{ id: 'cand-1', title: 'Test candidate', content: 'Verified fix' }]),
        'ew-sess-1',
        'rcpt-1',
      );
  } finally {
    db.close();
  }

  const server = createPanelServer(root, { port: 0, globalRoot });
  t.after(() => server.close());
  const { url, token } = await server.start();

  const triage = await apiJson(url, token, '/api/v1/triage');
  assert.equal(triage.status, 200);
  assert.equal(Array.isArray(triage.body.harvests), true);
  assert.equal(triage.body.harvests.length, 1);
  assert.equal(triage.body.harvests[0].closeoutId, 'cl-test-1');
  assert.equal(triage.body.harvests[0].sessionId, 'ew-sess-1');
  assert.equal(triage.body.harvests[0].receiptId, 'rcpt-1');
  assert.equal(triage.body.harvests[0].candidates[0].id, 'cand-1');
});

test('CodeGraph.getOverview excludes contains/imports edges and internal callers from hubs, and counts non-file symbols per file', async t => {
  const { CodeGraph } = await import('../dist/code.js');
  const root = await tempDir(t);
  mkdirSync(join(root, '.codegraph'), { recursive: true });
  const db = new DatabaseSync(join(root, '.codegraph', 'codegraph.db'));
  try {
    db.exec(`
      CREATE TABLE files (path TEXT PRIMARY KEY, language TEXT, node_count INTEGER);
      CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT, qualified_name TEXT, kind TEXT, file_path TEXT, start_line INTEGER, end_line INTEGER);
      CREATE TABLE edges (id TEXT PRIMARY KEY, source TEXT, target TEXT, kind TEXT);
    `);
    db.prepare('INSERT INTO files VALUES (?, ?, ?)').run('src/app.astro', 'astro', 2);
    db.prepare('INSERT INTO files VALUES (?, ?, ?)').run('src/main.ts', 'typescript', 2);
    db.prepare('INSERT INTO files VALUES (?, ?, ?)').run('.evolve/internal.ts', 'typescript', 2);

    db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?)').run('file:app', 'app.astro', 'src/app.astro', 'file', 'src/app.astro', 1, 10);
    db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?)').run('comp:app', 'App', 'App', 'component', 'src/app.astro', 1, 10);
    db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?)').run('file:main', 'main.ts', 'src/main.ts', 'file', 'src/main.ts', 1, 20);
    db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?)').run('fn:run', 'run', 'run', 'function', 'src/main.ts', 1, 20);
    db.prepare('INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?)').run('fn:internal', 'internal', 'internal', 'function', '.evolve/internal.ts', 1, 5);

    // contains, imports, and internal-source calls must NOT count toward callers/hubs
    db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?)').run('e1', 'file:app', 'comp:app', 'contains');
    db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?)').run('e2', 'fn:run', 'comp:app', 'imports');
    db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?)').run('e3', 'fn:internal', 'fn:run', 'calls');
    // genuine non-internal call edge MUST count
    db.prepare('INSERT INTO edges VALUES (?, ?, ?, ?)').run('e4', 'comp:app', 'fn:run', 'calls');
  } finally {
    db.close();
  }

  const overview = new CodeGraph(root).getOverview();
  assert.equal(overview.indexed, true);
  assert.equal(overview.stats.symbols, 2);
  assert.deepEqual(
    overview.files.map(f => ({ path: f.path, symbols: f.symbols })),
    [
      { path: 'src/app.astro', symbols: 1 },
      { path: 'src/main.ts', symbols: 1 },
    ],
  );
  assert.deepEqual(
    overview.hubs.map(h => ({ id: h.id, callers: h.callers })),
    [{ id: 'fn:run', callers: 1 }],
  );
});

test('panel HTTP API supports v0.11 memory tiers, topics, fuzzy drill-down, and consolidate', async t => {
  const root = await tempDir(t);
  const globalRoot = await tempDir(t);
  const handle = createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot });
  const { url, token } = await handle.start();
  t.after(() => handle.close());

  const health = await apiJson(url, token, '/api/v1/health');
  assert.equal(health.status, 200, health.raw);
  assert.ok(health.body.capabilities.includes('kb-tiers'));
  assert.ok(health.body.capabilities.includes('kb-consolidate'));

  const memories = [
    'SQLite WAL mode avoids SQLITE_BUSY errors during parallel panel reads in src/memory.ts.',
    'SQLite busy_timeout should stay at 5000ms for concurrent memory writes in src/memory.ts.',
    'SQLite readonly connections should skip journal mode mutations in src/memory.ts.',
  ];
  for (const content of memories) {
    const added = await apiJson(url, token, '/api/v1/kb/episodic', {
      method: 'POST',
      body: JSON.stringify({
        content,
        type: 'verified_fix',
        scene: 'debug',
        scope: 'project',
        topic: 'sqlite-concurrency',
        tags: ['sqlite', 'wal'],
      }),
    });
    assert.equal(added.status, 200, added.raw);
  }

  // Invalid tier/mode rejected with 400
  const badTier = await apiJson(url, token, '/api/v1/kb/list?tier=invalid');
  assert.equal(badTier.status, 400);
  const badMode = await apiJson(url, token, '/api/v1/kb/consolidate', {
    method: 'POST',
    body: JSON.stringify({ mode: 'bogus' }),
  });
  assert.equal(badMode.status, 400);

  // Dry-run consolidate previews without folding
  const dryRun = await apiJson(url, token, '/api/v1/kb/consolidate', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      mode: 'extractive',
      dryRun: true,
      forceFold: true,
      minClusterSize: 3,
    }),
  });
  assert.equal(dryRun.status, 200, dryRun.raw);
  assert.equal(dryRun.body.dry_run, true);
  assert.ok(dryRun.body.summary.members_folded >= 3);

  // Actual consolidate creates fuzzy summary and folds members to deep
  const consolidated = await apiJson(url, token, '/api/v1/kb/consolidate', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      mode: 'extractive',
      dryRun: false,
      forceFold: true,
      minClusterSize: 3,
    }),
  });
  assert.equal(consolidated.status, 200, consolidated.raw);
  assert.equal(consolidated.body.dry_run, false);
  assert.ok(consolidated.body.summary.fuzzy_created >= 1);

  // Overview exposes episodicByTier
  const overview = await apiJson(url, token, '/api/v1/overview?scope=project');
  assert.equal(overview.status, 200, overview.raw);
  assert.ok(overview.body.counts.episodicByTier);
  assert.ok(overview.body.counts.episodicByTier.fuzzy >= 1);
  assert.ok(overview.body.counts.episodicByTier.deep >= 3);

  // Topics endpoint reports topic breakdown
  const topics = await apiJson(url, token, '/api/v1/kb/topics?scope=project');
  assert.equal(topics.status, 200, topics.raw);
  assert.ok(topics.body.total >= 1);
  assert.ok(topics.body.topics.some(item => item.topic === 'sqlite-concurrency' && item.fuzzy >= 1 && item.deep >= 3));

  // List by tier=fuzzy returns fuzzy record with v0.11 fields preserved
  const fuzzyList = await apiJson(url, token, '/api/v1/kb/list?scope=project&kind=episodic&tier=fuzzy');
  assert.equal(fuzzyList.status, 200, fuzzyList.raw);
  assert.equal(fuzzyList.body.results.length, 1);
  const fuzzy = fuzzyList.body.results[0];
  assert.equal(fuzzy.tier, 'fuzzy');
  assert.equal(fuzzy.recordKind, 'fuzzy');
  assert.equal(fuzzy.topic, 'sqlite-concurrency');
  assert.ok(Array.isArray(fuzzy.tags));
  assert.equal(fuzzy.fuzzyMemberCount, 3);

  // List by tier=deep exposes folded members
  const deepList = await apiJson(url, token, '/api/v1/kb/list?scope=project&kind=episodic&tier=deep');
  assert.equal(deepList.status, 200, deepList.raw);
  assert.equal(deepList.body.results.length, 3);
  assert.ok(deepList.body.results.every(item => item.tier === 'deep' && Array.isArray(item.parentFuzzyIds)));

  // List withinFuzzyId returns cluster members
  const withinList = await apiJson(url, token, `/api/v1/kb/list?scope=project&kind=episodic&withinFuzzyId=${encodeURIComponent(fuzzy.rawId)}`);
  assert.equal(withinList.status, 200, withinList.raw);
  assert.equal(withinList.body.results.length, 3);

  // Detail includes fuzzyMembers and consolidates lineage
  const detail = await apiJson(url, token, `/api/v1/kb/item?id=${encodeURIComponent(fuzzy.rawId)}&scope=project&includeMembers=true`);
  assert.equal(detail.status, 200, detail.raw);
  assert.equal(detail.body.record.recordKind, 'fuzzy');
  assert.equal(detail.body.record.fuzzyMembers.length, 3);
  assert.ok(detail.body.record.fuzzyMembers.every(m => m.state === 'folded' && m.member && m.member.tier === 'deep'));
  assert.ok(Array.isArray(detail.body.lineage.consolidates));
  assert.ok(detail.body.lineage.consolidates.length >= 3);

  // Search within fuzzy cluster & expandFuzzy
  const withinSearch = await apiJson(url, token, `/api/v1/kb/search?q=5000ms&scope=project&from=kb&withinFuzzyId=${encodeURIComponent(fuzzy.rawId)}`);
  assert.equal(withinSearch.status, 200, withinSearch.raw);
  assert.ok(withinSearch.body.results.some(item => String(item.content || '').includes('5000ms')));

  const expandedSearch = await apiJson(url, token, '/api/v1/kb/search?q=SQLite&scope=project&from=kb&expandFuzzy=true');
  assert.equal(expandedSearch.status, 200, expandedSearch.raw);
  const hitFuzzy = expandedSearch.body.results.find(item => item.recordKind === 'fuzzy');
  assert.ok(hitFuzzy);
  assert.ok(Array.isArray(hitFuzzy.expandedMembers) && hitFuzzy.expandedMembers.length >= 1);
});

test('GET /api/v1/overview restricts episodicByTier to requested project or global scope', async t => {
  const root = await tempDir(t);
  const globalRoot = await tempDir(t);
  const { MemoryStore, defaultMemoryDbPath } = await import('../dist/memory.js');

  const projMem = new MemoryStore(defaultMemoryDbPath(root));
  const globMem = new MemoryStore(defaultMemoryDbPath(globalRoot));
  try {
    await projMem.create({
      id: 'proj-hot-1',
      content: 'Project hot episodic record for scope isolation test',
      tier: 'hot',
    });
    const gRec = await globMem.create({
      id: 'glob-warm-1',
      content: 'Global warm episodic record for scope isolation test',
    });
    globMem.setTier(gRec.id, 'warm');
  } finally {
    projMem.close();
    globMem.close();
  }

  const server = createPanelServer(root, { port: 0, globalRoot });
  t.after(() => server.close());
  const { url, token } = await server.start();

  const projOverview = await apiJson(url, token, '/api/v1/overview?scope=project');
  assert.equal(projOverview.status, 200, projOverview.raw);
  assert.deepEqual(projOverview.body.counts.episodicByTier, { hot: 1, warm: 0, fuzzy: 0, deep: 0 });

  const globOverview = await apiJson(url, token, '/api/v1/overview?scope=global');
  assert.equal(globOverview.status, 200, globOverview.raw);
  assert.deepEqual(globOverview.body.counts.episodicByTier, { hot: 0, warm: 1, fuzzy: 0, deep: 0 });

  const localOverview = await apiJson(url, token, '/api/v1/overview?scope=local');
  assert.equal(localOverview.status, 200, localOverview.raw);
  assert.deepEqual(localOverview.body.counts.episodicByTier, { hot: 1, warm: 1, fuzzy: 0, deep: 0 });
});

test('POST /api/v1/hook-jobs/retry re-queues failed hook jobs and starts the background worker to drain them', async t => {
  const { createServer } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const { readMemoryHookJobs, memoryHookJobsPath } = await import('../dist/memory-hook-jobs.js');

  const root = await tempDir(t);
  const globalRoot = await tempDir(t);

  // Mock OpenAI-compatible endpoint returning an empty JSON array so extraction finishes cleanly
  const mockLlm = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '[]' } }],
      }));
    });
  });
  await new Promise(resolve => mockLlm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => mockLlm.close(() => resolve())));
  const llmPort = mockLlm.address().port;

  mkdirSync(join(root, '.evolve'), { recursive: true });
  writeFileSync(join(root, '.evolve', 'config.json'), JSON.stringify({
    baseUrl: `http://127.0.0.1:${llmPort}/v1`,
    model: 'test-model',
    apiKey: 'test-key',
  }), 'utf8');

  const transcriptPath = join(root, 'session.jsonl');
  writeFileSync(transcriptPath, JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-12-09T00:00:00.000Z',
    payload: { type: 'user_message', message: 'Remember to start the hook worker after retry.' },
  }) + '\n', 'utf8');

  const jobId = createHash('sha256').update(JSON.stringify([root, 'codex', 'panel-retry-session'])).digest('hex');
  const jobsDir = memoryHookJobsPath(root);
  mkdirSync(jobsDir, { recursive: true });
  writeFileSync(join(jobsDir, `${jobId}.json`), JSON.stringify({
    schema_version: 'memory-hook-job/1.0',
    id: jobId,
    root,
    host: 'codex',
    session: 'panel-retry-session',
    transcript_path: transcriptPath,
    event: { session_id: 'panel-retry-session', transcript_path: transcriptPath },
    fingerprint: '0'.repeat(64),
    generation: 1,
    state: 'failed',
    attempts: 1,
    created_at: '2026-12-09T00:00:00.000Z',
    updated_at: '2026-12-09T00:00:00.000Z',
    last_error: 'Simulated previous failure',
  }), 'utf8');

  const server = createPanelServer(root, { host: '127.0.0.1', port: 0, globalRoot });
  t.after(() => server.close());
  const { url, token } = await server.start();

  const retryRes = await apiJson(url, token, '/api/v1/hook-jobs/retry', {
    method: 'POST',
    body: JSON.stringify({ id: jobId }),
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.body.retried, 1);

  // Worker spawned by retryHookJobs must drain the job out of pending -> done
  const deadline = Date.now() + 15_000;
  let settled;
  while (Date.now() < deadline) {
    const job = readMemoryHookJobs(root).find(j => j.id === jobId);
    if (job && (job.state === 'done' || (job.state === 'failed' && job.attempts > 1))) {
      settled = job;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(settled, 'Hook job stayed pending instead of being drained by background worker');
  assert.equal(settled.state, 'done', settled.last_error);
  assert.equal(settled.attempts, 2);
  assert.equal(settled.last_error, undefined);

  // Retrying when no failed jobs exist returns 0 cleanly
  const noopRes = await apiJson(url, token, '/api/v1/hook-jobs/retry', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  assert.equal(noopRes.status, 200);
  assert.equal(noopRes.body.retried, 0);
});
