import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import extension from '../dist/omp-extension.js';
import { runBundledWorkflow } from '../dist/omp/cli-bridge.js';
import { contentSha256 } from '../dist/knowledge-reads.js';
import { openKnowledgeSources } from '../dist/knowledge-sources.js';
import { loadRelease, publishRelease, readProjectHead } from '../dist/openviking/assets.js';
import { WorkflowStore, workflowDbPath } from '../dist/workflow-runtime.js';
import { Wiki } from '../dist/wiki.js';
import { fixture } from './evolve-workflow-support.mjs';
import { approveWiki, completeSample, protocol, projectFixture, seed, releaseFromProject } from './openviking-support.mjs';
import { setImmediate as nextTurn } from 'node:timers/promises';

function withEnv(t, overrides) {
  const assign = values => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const previous = Object.fromEntries(Object.keys(overrides).map(name => [name, process.env[name]]));
  t.after(() => assign(previous));
  assign(overrides);
}

const sessions = new Map();
async function closeHarnesses(root) {
  for (const h of sessions.get(root) ?? []) await h.event('session_shutdown');
  sessions.delete(root);
}

function harness(root, session = randomUUID(), history = []) {
  const tools = {};
  const handlers = {};
  const commands = {};
  const schema = () => ({ optional() { return this; } });
  const state = { root, session, entries: [...history], failAppend: false };
  const ctx = {
    get cwd() { return state.root; },
    agent: { kind: 'main' },
    sessionManager: {
      getSessionId: () => state.session,
      getLeafId: () => state.entries.at(-1)?.id ?? null,
      getBranch: () => [...state.entries],
    },
  };
  extension({
    zod: { string: schema, array: schema, object: schema },
    registerCommand: (name, command) => { commands[name] = command; },
    registerTool: tool => { tools[tool.name] = tool; },
    on: (name, handler) => { handlers[name] = handler; },
    appendEntry: (customType, data) => {
      if (state.failAppend) throw new Error('append failed');
      state.entries.push({ id: randomUUID(), type: 'custom', customType, data });
    },
  });
  const event = async (name, extra = {}) => handlers[name]?.({ type: name, ...extra }, ctx);
  const call = async (name, args, id = randomUUID(), signal) => {
    const result = await tools['evolve_' + name].execute(id, args, signal, undefined, ctx);
    return result.isError ? result : JSON.parse(result.content[0].text);
  };
  const h = { state, ctx, tools, commands, event, call };
  if (!sessions.has(root)) sessions.set(root, []);
  sessions.get(root).push(h);
  return h;
}
function events(root, session) {
  const db = new DatabaseSync(workflowDbPath(root), { readOnly: true });
  try {
    return db.prepare('SELECT body FROM host_knowledge WHERE host_session = ? ORDER BY rowid').all(session)
      .map(row => JSON.parse(row.body));
  } finally { db.close(); }
}
function trigger(root, enabled) {
  const db = new DatabaseSync(workflowDbPath(root));
  try {
    db.exec(enabled ? "CREATE TRIGGER fail_host BEFORE INSERT ON host_knowledge BEGIN SELECT RAISE(ABORT, 'host write failed'); END;"
      : 'DROP TRIGGER fail_host');
  } finally { db.close(); }
}
function addWiki(f, id, mode, body) {
  f.write('wiki-draft.json', JSON.stringify({ operation: 'create', entry: id, title: id, mode, body }));
  f.agent('kb', 'apply', f.agent('kb', 'propose', 'wiki-draft.json', '--evidence', 'fixture:omp-plugin').id);
}
function readBound(f, session, run) {
  f.evolve('run', 'skill-read', run.run_id, '--session', session);
  for (const link of run.skill_ref.required_links.filter(path => path !== 'SKILL.md')) {
    f.evolve('run', 'skill-read', run.run_id, link, '--from', 'SKILL.md', '--session', session);
  }
}

test('OMP host scopes isolate real IDs, restore active branches, reject stale exact reads and replay original results', async t => {
  const f = fixture('evolve-omp-host-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.agent('kb', 'add', 'Traceable needle release procedure.', '--kind', 'episodic', '--id', 'needle', '--type', 'work_method', '--session', 'seed');
  const a = harness(f.root, 'same-title-A');
  await a.event('session_start');
  t.after(() => a.event('session_shutdown'));
  await assert.rejects(a.call('memory_get', { id: 'needle' }), /search results/);
  await assert.rejects(a.call('read_skill', {}), /Bind an explicit/);
  const first = await a.call('memory_search', { query: 'needle' }, 'search-a');
  assert.ok(first.results.some(item => item.id === 'needle'));
  const searchBranch = [...a.state.entries];
  const read = await a.call('memory_get', { id: 'needle' });
  assert.equal(read.content, 'Traceable needle release procedure.');
  assert.deepEqual(await a.call('memory_search', { query: 'needle' }, 'search-a'), first);
  await assert.rejects(a.call('memory_search', { query: 'changed' }, 'search-a'), /IDEMPOTENCY_PAYLOAD_MISMATCH/);
  const receipt = events(f.root, a.state.session).at(-1).state.knowledge_reads;
  assert.equal(receipt.reads[0].content_sha256, contentSha256(read.content));
  const b = harness(f.root, 'same-title-B', a.state.entries);
  await b.event('session_start');
  t.after(() => b.event('session_shutdown'));
  await assert.rejects(b.call('memory_get', { id: 'needle' }), /search results/);
  const restored = harness(f.root, a.state.session, searchBranch);
  await restored.event('session_start');
  t.after(() => restored.event('session_shutdown'));
  assert.equal((await restored.call('memory_get', { id: 'needle' })).id, 'needle');
  restored.state.entries = [];
  await restored.event('session_tree');
  await assert.rejects(restored.call('memory_get', { id: 'needle' }), /search results/);
  await restored.call('memory_search', { query: 'needle' });
  await restored.event('session_clear');
  const cleared = harness(f.root, restored.state.session, restored.state.entries);
  await cleared.event('session_start');
  t.after(() => cleared.event('session_shutdown'));
  await assert.rejects(cleared.call('memory_get', { id: 'needle' }), /search results/);
});

test('OMP restores long-branch reads without loading superseded snapshots or crossing reset boundaries', async t => {
  const f = fixture('evolve-omp-long-branch-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.agent('kb', 'add', 'Portable deployment guidance', '--kind', 'episodic', '--id', 'deployment', '--session', 'seed');
  const a = harness(f.root, 'long-branch');
  await a.event('session_start');
  for (let i = 0; i < 32; i++) await a.call('memory_search', { query: 'deployment' });
  const history = a.state.entries.slice();
  const restored = harness(f.root, a.state.session, history);
  await restored.event('session_start');
  const lookup = t.mock.method(WorkflowStore.prototype, 'hostKnowledge');
  const record = await restored.call('memory_get', { id: 'deployment' });
  assert.equal(record.content, 'Portable deployment guidance');
  assert.equal(lookup.mock.callCount(), 1);
  const reset = harness(f.root, a.state.session, [...history, { id: 'reset', type: 'reset_boundary' }]);
  await reset.event('session_start');
  await assert.rejects(reset.call('memory_get', { id: 'deployment' }), /search results/);
  assert.equal(lookup.mock.callCount(), 1);
});

test('OMP concurrent calls preserve both searches; append failure replays committed evidence without duplicate reads', async t => {
  const f = fixture('evolve-omp-concurrency-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.agent('kb', 'add', 'alpha beta exact record', '--kind', 'episodic', '--id', 'record', '--session', 'seed');
  const h = harness(f.root);
  await h.event('session_start');
  t.after(() => h.event('session_shutdown'));
  await Promise.all([h.call('memory_search', { query: 'alpha' }, 'alpha'), h.call('memory_search', { query: 'beta' }, 'beta')]);
  assert.deepEqual(events(f.root, h.state.session).at(-1).state.knowledge_reads.searches.map(item => item.query), ['alpha', 'beta']);
  h.state.failAppend = true;
  await assert.rejects(h.call('memory_get', { id: 'record' }, 'read'), /append failed/);
  const committed = events(f.root, h.state.session).at(-1);
  h.state.failAppend = false;
  assert.equal((await h.call('memory_get', { id: 'record' }, 'read')).content, 'alpha beta exact record');
  assert.equal(events(f.root, h.state.session).filter(event => event.context.toolCallId === 'read').length, 1);
  assert.equal(h.state.entries.at(-1).data.eventId, committed.id);
});

test('OMP host and all three Run evidence paths roll back together; unbind never restores old Run or searches', async t => {
  const f = fixture('evolve-omp-atomic-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  addWiki(f, 'entries/atomic-rule', 'constraint', 'Atomic evidence must not leave half a receipt.');
  addWiki(f, 'entries/atomic-reference', 'reference', 'Atomic reference body.');
  const session = 'atomic';
  const opened = f.open(session, 'ew-analyze,ew-plan');
  const run = f.next(session, opened.orchestration_revision);
  const h = harness(f.root);
  await h.event('session_start');
  t.after(() => h.event('session_shutdown'));
  await assert.rejects(h.call('run_binding', { action: 'bind', session, run: 'missing' }), /Run not found/);
  await h.call('run_binding', { action: 'bind', session, run: run.run_id });
  const snapshot = () => f.status(session).runs.find(item => item.id === run.run_id);
  for (const [tool, args] of [['wiki_context', { query: 'atomic' }], ['read_skill', {}]]) {
    const before = snapshot();
    const count = events(f.root, h.state.session).length;
    trigger(f.root, true);
    await assert.rejects(h.call(tool, args), /host write failed/);
    trigger(f.root, false);
    assert.deepEqual(snapshot(), before);
    assert.equal(events(f.root, h.state.session).length, count);
  }
  const search = await h.call('wiki_context', { query: 'atomic' });
  assert.ok(search.references.some(item => item.id === 'entries/atomic-reference'));
  const page = await h.call('wiki_reference', { id: 'entries/atomic-reference' });
  assert.equal(page.body, f.agent('kb', 'get', 'entries/atomic-reference', '--kind', 'reference', '--resolved').content);
  const selectedPath = join(f.root, 'wiki/entries/atomic-reference.md');
  writeFileSync(selectedPath, readFileSync(selectedPath, 'utf8').replace('Atomic reference body.', 'Changed atomic body.'));
  const beforeChanged = snapshot();
  await assert.rejects(h.call('wiki_reference', { id: 'entries/atomic-reference' }), /Wiki evidence changed/);
  assert.deepEqual(snapshot(), beforeChanged);
  readBound(f, session, run);
  f.saveArtifact(run, 'findings.json', { finding: 'Atomic reference verified.' });
  const complete = f.finish(session, run, 'Pin atomic reference', run.gates.exit.flatMap(gate => ['--gate', gate]));
  await assert.rejects(h.call('read_skill', {}), /running Evolve Run/);
  const plan = f.next(session, complete.orchestration_revision);
  await h.call('run_binding', { action: 'bind', session, run: plan.run_id });
  trigger(f.root, true);
  await assert.rejects(h.call('read_artifact', { id: 'session-priors' }), /host write failed/);
  trigger(f.root, false);
  assert.equal(f.status(session).runs.find(item => item.id === plan.run_id).priors_reuse, undefined);
  assert.match((await h.call('read_artifact', { id: 'session-priors' })).content, /Atomic reference body/);
  await assert.rejects(h.call('read_artifact', { id: 'session-priors', scope: { task: 'review' } }), /outside session-priors/);
  await assert.rejects(h.call('read_artifact', { id: 'not-an-input' }), /outside the Run input binding/);
  await h.call('run_binding', { action: 'unbind' });
  const restored = harness(f.root, h.state.session, h.state.entries);
  await restored.event('session_start');
  t.after(() => restored.event('session_shutdown'));
  await assert.rejects(restored.call('read_skill', {}), /Bind an explicit/);
  await assert.rejects(restored.call('wiki_reference', { id: 'entries/atomic-reference' }), /returned by wiki_context/);
});

test('OMP binding does not backfill unbound reads and refuses mixed Run receipt sources without partial host evidence', async t => {
  const f = fixture('evolve-omp-receipt-source-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const h = harness(f.root);
  await h.event('session_start');
  t.after(() => h.event('session_shutdown'));
  await h.call('memory_search', { query: 'before bind' });
  const session = 'receipt-source';
  const opened = f.open(session, 'ew-analyze');
  const run = f.next(session, opened.orchestration_revision);
  await h.call('run_binding', { action: 'bind', session, run: run.run_id });
  assert.equal(f.status(session).runs[0].knowledge_reads, undefined);
  writeFileSync(join(run.run_dir, 'knowledge-reads.json'), JSON.stringify({ schema_version: 'knowledge-reads/1.0', searches: [], reads: [], constraints_bound: [] }));
  const before = events(f.root, h.state.session).length;
  await assert.rejects(h.call('memory_search', { query: 'after bind' }), /single Run knowledge receipt source/);
  assert.equal(events(f.root, h.state.session).length, before);
  assert.equal(f.status(session).runs[0].knowledge_reads, undefined);
});

test('OMP OpenViking release survives head updates and restart; concurrent remote reads remain with their calls', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  f.dispose(() => closeHarnesses(f.root));
  f.agent('kb', 'add', 'Remote account 00123 exact identifier.', '--kind', 'episodic', '--id', 'account', '--session', 'seed');
  f.evolve('openviking', 'memory', 'share', 'account');
  const r1 = await seed(f);
  const h = harness(f.root);
  await h.event('session_start');
  t.after(() => h.event('session_shutdown'));
  const first = await h.call('memory_search', { query: '00123' });
  const id = first.results.find(item => item.content.includes('00123')).id;
  const next = releaseFromProject(f, r1.head.release_id);
  const r2 = await publishRelease(f.client, f.project, next.manifest, next.bytes, (await readProjectHead(f.client, f.project)).raw);
  assert.notEqual(r2.release_id, r1.head.release_id);
  const resumed = harness(f.root, h.state.session, h.state.entries);
  await resumed.event('session_start');
  t.after(() => resumed.event('session_shutdown'));
  const [excluded, included] = await Promise.all([
    resumed.call('memory_search', { query: '99999' }, 'exclude'),
    resumed.call('memory_search', { query: '00123' }, 'include'),
  ]);
  assert.equal(excluded.results.length, 0);
  assert.ok(included.results.some(item => item.id === id));
  assert.equal((await resumed.call('memory_get', { id })).content, 'Remote account 00123 exact identifier.');
  const journal = events(f.root, h.state.session);
  assert.ok(journal.every(event => event.state.source.releaseId === r1.head.release_id));
  const exclude = journal.find(event => event.context.toolCallId === 'exclude');
  const include = journal.find(event => event.context.toolCallId === 'include');
  assert.equal(exclude.state.remote_reads.length, journal[0].state.remote_reads.length);
  assert.ok(include.state.remote_reads.length > exclude.state.remote_reads.length);
  assert.ok(include.state.remote_reads.every(item => item.release_id === r1.head.release_id));

  f.evolve('openviking', 'config', '--enabled', 'false');
  const options = { releaseId: r1.head.release_id, pinMemory: true, includeMemory: true };
  const offline = await openKnowledgeSources(f.root, options);
  try {
    assert.equal(offline.backend.active, 'cache');
    assert.equal((await offline.memory.get(id)).content, 'Remote account 00123 exact identifier.');
  } finally { offline.memory.close(); }
  rmSync(join(f.root, '.evolve', 'openviking.json'));
  await assert.rejects(openKnowledgeSources(f.root, options), /OPENVIKING_PROJECT_REQUIRED/);
});

test('OMP requires reset when the effective default or explicit OpenViking connection changes', async t => {
  const first = await protocol(t);
  const a = projectFixture(t, first);
  approveWiki(new Wiki(a.root), 'entries/deployment', 'First service deployment rule.');
  await seed(a);
  const second = await protocol(t);
  const b = projectFixture(t, second, { id: a.project.project_id });
  approveWiki(new Wiki(b.root), 'entries/deployment', 'Second service deployment rule.');
  await seed(b);
  withEnv(t, { HOME: a.env.HOME, USERPROFILE: a.env.USERPROFILE });
  delete process.env.EVOLVE_OPENVIKING_CONFIG; // projectFixture restores this override after the test.
  const defaultPath = '.fixture-home/.openviking/ovcli.conf';
  const explicitPath = '.agent-memory/explicit-ovcli.conf';
  const writeConnection = (path, project) => a.write(path, readFileSync(project.env.EVOLVE_OPENVIKING_CONFIG));
  writeConnection(defaultPath, a);
  const h = harness(a.root);
  a.dispose(() => closeHarnesses(a.root));
  await h.event('session_start');
  const query = () => h.call('wiki_context', { query: 'deployment' });
  const expectRule = async service => assert.equal((await query()).constraints[0].body.trim(), `${service} service deployment rule.`);
  await expectRule('First');
  writeConnection(defaultPath, b);
  const count = (await first.inspect()).calls.length;
  await assert.rejects(query, /evolve_run_binding reset/);
  assert.equal((await first.inspect()).calls.length, count);
  await h.call('run_binding', { action: 'reset' });
  await expectRule('Second');

  writeConnection(explicitPath, a);
  process.env.EVOLVE_OPENVIKING_CONFIG = join(a.root, explicitPath);
  await h.call('run_binding', { action: 'reset' });
  await expectRule('First');
  writeConnection(defaultPath, a);
  await expectRule('First');
  writeConnection(explicitPath, b);
  await assert.rejects(query, /evolve_run_binding reset/);
  await h.call('run_binding', { action: 'reset' });
  await expectRule('Second');
});

test('OMP cancelled or switched asynchronous calls cannot persist to or append in the new session', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  f.dispose(() => closeHarnesses(f.root));
  await seed(f);
  const h = harness(f.root, 'A');
  await h.event('session_start');
  t.after(() => h.event('session_shutdown'));
  const pending = h.call('memory_search', { query: 'late' }, 'late-a');
  await nextTurn();
  h.state.session = 'B';
  h.state.entries = [];
  await h.event('session_switch');
  await assert.rejects(pending, /cancelled by a session/);
  assert.deepEqual(events(f.root, 'A'), []);
  assert.deepEqual(events(f.root, 'B'), []);
  assert.deepEqual(h.state.entries, []);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(h.call('memory_search', { query: 'aborted' }, 'aborted', controller.signal), /abort/i);
  assert.deepEqual(events(f.root, 'B'), []);
});

test('OMP workflow control uses the bundled CLI, rejects root escape and reports preserved Skill versions', async t => {
  const f = fixture('evolve omp cli with spaces ');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const h = harness(f.root);
  await h.event('session_start');
  t.after(() => h.event('session_shutdown'));
  const status = await h.call('workflow', { argv: ['skill', 'status', '--scope', 'project'] });
  assert.equal(status.exit_code, 0);
  assert.equal(JSON.parse(status.stdout).schema_version, 'evolve-install-status/1.0');
  const installed = await runBundledWorkflow(f.root, ['skill', 'install', '--scope', 'project', '--skill', 'ew-orchestrate', '--yes']);
  const kept = JSON.parse(installed.stdout).kept_sources[0];
  assert.equal(kept.name, 'ew-orchestrate');
  assert.equal(kept.path, join(f.root, '.agents/skills/ew-orchestrate/SKILL.md'));
  assert.equal(kept.differs, false);
  const customized = '---\nversion: [unfinished\n---\n用户修改的 Skill，保留原样。\n';
  writeFileSync(kept.path, customized);
  const repeated = await runBundledWorkflow(f.root, ['skill', 'install', '--scope', 'project', '--skill', 'ew-orchestrate', '--yes']);
  assert.equal(repeated.exit_code, 0);
  assert.equal(readFileSync(kept.path, 'utf8'), customized);
  assert.equal(JSON.parse(repeated.stdout).kept_sources[0].differs, true);
  const native = await h.call('workflow', { argv: ['skill', 'install', '--scope', 'project', '--host', 'omp', '--skill', 'ew-knowledge', '--yes'] });
  assert.equal(native.exit_code, 0);
  assert.equal(JSON.parse(native.stdout).skills_dir, join(f.root, '.omp/skills'));
  const nativeStatus = JSON.parse((await h.call('workflow', { argv: ['skill', 'status', '--scope', 'project'] })).stdout);
  assert.equal(nativeStatus.targets.find(target => target.host === 'omp').skills_dir, join(f.root, '.omp/skills'));
  assert.equal(nativeStatus.targets.find(target => target.host === 'omp').skills.find(skill => skill.name === 'ew-knowledge').status, 'up_to_date');
  await assert.rejects(runBundledWorkflow(f.root, ['skill', 'status', '--root', '..']), /root is fixed/);
  await assert.rejects(runBundledWorkflow(f.root, ['skill', 'status', '--root-b64', Buffer.from('..').toString('base64')]), /root is fixed/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'lint', '--db', '../other.db']), /root is fixed/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'lint', '--wiki-root', '../wiki']), /root is fixed/);
  await assert.rejects(runBundledWorkflow(f.root, ['code', 'search', 'x', '--component', 'widgets']), /root is fixed/);
  await assert.rejects(runBundledWorkflow(f.root, ['code', 'search', 'x', '--component=widgets']), /root is fixed/);
  await assert.rejects(runBundledWorkflow(f.root, ['code', 'search', 'x', '--component-context', 'local-debug']), /root is fixed/);
  await assert.rejects(runBundledWorkflow(f.root, ['code', 'roots']), /OMP supports Code Graph/);
  await assert.rejects(runBundledWorkflow(f.root, ['skill', 'status', '--scope', 'user']), /restricted to the current project root/);
  await assert.rejects(runBundledWorkflow(f.root, ['skill', 'install', '--global']), /restricted to the current project root/);
  await assert.rejects(runBundledWorkflow(f.root, ['skill', 'inspect', '--path', '../other']), /restricted to the current project root/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'get', 'anything']), /knowledge closeout supports/);
  await assert.rejects(runBundledWorkflow(f.root, ['experience', 'publish', 'x']), /only read personal experience/);
  await assert.rejects(runBundledWorkflow(f.root, ['experience', 'review', 'x']), /only read personal experience/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'apply', 'x']), /publication requires explicit approval/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'candidates', 'publish', 'x']), /publication requires explicit approval/);
  const worker = join(f.root, 'memory-worker.mjs');
  writeFileSync(worker, `import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const request=JSON.parse(readFileSync(0,'utf8').slice('/evolve-worker '.length));
assert.equal(request.mode,'memory'); assert.equal(request.model,'@memory');
console.log(JSON.stringify({type:'evolve_worker_result',request_id:request.request_id,output:JSON.stringify([{type:'work_method',content:'Review the plugin closeout before publication.',source_message_ids:['m1']}])}));`);
  const receipt = join(f.root, 'completion.json');
  writeFileSync(receipt, JSON.stringify({schema_version:'skill-completion/1.0',id:'plugin-memory',execution_id:'plugin-memory',
    status:'succeeded',recorded_at:'2026-11-23T00:00:00Z',messages:[{id:'m1',role:'user',timestamp:'2026-11-23T00:00:00Z',
      content:'Review the plugin closeout before publication.'}]}));
  const saved = Object.fromEntries(['OMP_EXECUTABLE','EVOLVE_MODEL_PROVIDER','AGENT_MEMORY_LLM_BASE_URL','AGENT_MEMORY_LLM_MODEL','HOME','USERPROFILE']
    .map(key => [key, process.env[key]]));
  try {
    process.env.OMP_EXECUTABLE = worker;
    process.env.HOME = f.root;
    process.env.USERPROFILE = f.root;
    delete process.env.EVOLVE_MODEL_PROVIDER;
    delete process.env.AGENT_MEMORY_LLM_BASE_URL;
    delete process.env.AGENT_MEMORY_LLM_MODEL;
    const generated = await h.call('workflow', {argv:['kb','harvest','receipt',receipt,'--project','fixture']});
    assert.equal(generated.exit_code, 0);
    const candidates = JSON.parse(generated.stdout);
    assert.equal(candidates.candidates[0].content, 'Review the plugin closeout before publication.');
    assert.equal(existsSync(join(f.root, 'wiki', 'entries')), false);
    const shown = await h.call('workflow', {argv:['kb','candidates','show','plugin-memory','--project','fixture']});
    assert.equal(JSON.parse(shown.stdout).candidates[0].id, candidates.candidates[0].id);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  const failure = await h.call('workflow', { argv: ['session', 'status', '--session', 'missing'] });
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /Session not found/);
});

test('OMP experience batches only selected candidates and requires one interactive confirmation', async t => {
  const f = fixture('omp-experience-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const server = await protocol(t);
  f.write('ovcli.conf', JSON.stringify({ url: server.url, api_key: 'fixture-key' }));
  const flags = { EVOLVE_OPENVIKING_CONFIG: join(f.root, 'ovcli.conf'), EVOLVE_EXPERIENCE_CONFIG: join(f.root, 'personal.json') };
  const previous = Object.fromEntries(Object.keys(flags).map(key => [key, process.env[key]]));
  Object.assign(process.env, flags);
  Object.assign(f.env, flags);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });

  const h = harness(f.root);
  const { handler, getArgumentCompletions: complete } = h.commands['evolve-experience'];
  assert.equal(complete('ena')[0].value, 'enable');
  assert.match(complete('sea')[0].label, /<领域> <技术栈版本> <关键词>/);
  assert.equal(complete('review candidate --relat')[0].value, 'review candidate --relation ');
  assert.equal(complete('review candidate --relation dup')[0].value, 'review candidate --relation duplicate ');
  assert.equal(complete('publish first second --rel'), null);
  let approve = false;
  let confirmationCount = 0;
  let output;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { assert.equal(level, 'info', message); output = message; },
    async editor() { assert.fail('Command text must not use an editor'); },
    async confirm() { confirmationCount++; return approve; },
  } });
  await handler('enable', ctx);
  assert.match(output, /当前仓库的个人经验采集已开启.*已更新用户级设置/);
  assert.equal(existsSync(join(f.root, '.evolve/openviking.json')), false);
  await handler('enable', ctx);
  assert.match(output, /本次未更改设置/);
  assert.equal(f.evolve('experience', 'status').collecting, true);

  f.open('tested', 'ew-test');
  const run = f.next('tested');
  readBound(f, 'tested', run);
  f.saveArtifact(run, 'test-results.json', {
    summary: { passed: 2, failed: 0 }, tests: [{ test_id: 'T1', status: 'passed' }, { test_id: 'T2', status: 'passed' }],
    experiences: [
      { domain: 'python', stack: 'python@3.12', title: 'Bound a queue', applicability: 'Bursty requests',
        lesson: 'Limit the concurrent work queue.', evidence: 'T1', verification: 'Burst test stayed within capacity.' },
      { domain: 'go', stack: 'go@1.24', title: 'Set a timeout', applicability: 'Slow requests',
        lesson: 'Bound the time spent waiting for I/O.', evidence: 'T2', verification: 'The timeout stopped slow requests.' },
    ],
  });
  writeFileSync(join(run.run_dir, 'report.md'), '---\nverdict: ready\nsummary: Burst test passed\nconstraints: []\ndecisions: []\nconcerns: []\nnext: []\n---\n\nBurst test passed.\n');
  f.finish('tested', run, 'Burst test passed', run.gates.exit.flatMap(gate => ['--gate', gate]));
  f.sealSession('tested');
  const pending = await h.call('experience_pending', {});
  const candidates = pending.candidates.map(({ id }) => ({ id }));
  assert.equal(candidates.length, 2);
  const publish = `publish ${candidates.map(item => item.id).join(' ')}`;

  await handler('pending', ctx);
  assert.match(output, /待发布个人经验/);
  await handler('review ' + candidates[0].id, ctx);
  assert.match(output, /发布预览（尚未发布）/);
  await handler(publish, ctx);
  assert.equal(confirmationCount, 1);
  assert.deepEqual((await server.inspect()).files, {});
  ctx.hasUI = false;
  await assert.rejects(h.call('experience_publish', { candidates }), /需要能够展示预览并确认/);
  ctx.hasUI = true;
  assert.equal((await h.call('experience_publish', { candidates })).status, 'cancelled');
  assert.equal(confirmationCount, 2);
  assert.deepEqual([...output.matchAll(/候选 ID：([a-f0-9]+)/g)].map(match => match[1]), candidates.map(row => row.id));
  assert.deepEqual((await server.inspect()).files, {});

  approve = true;
  const result = await h.call('experience_publish', { candidates });
  assert.equal(confirmationCount, 3);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.published.map(row => row.candidate_id), candidates.map(row => row.id));
  const files = (await server.inspect()).files;
  assert.ok(result.published.every(({ receipt }) => files[receipt.uri]));
  await handler('search python python@3.12 concurrent work queue --limit 1', ctx);
  assert.match(output, /经验：Limit the concurrent work queue\./);
  await handler('disable', ctx);
  assert.equal(f.evolve('experience', 'status').collecting, false);
  assert.deepEqual((await server.inspect()).files, files);
});

test('OMP OpenViking candidates select tracked roots without moving Skills, publishing or saving stale choices', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  const { handler, getArgumentCompletions: complete } = h.commands['evolve-init'];
  const config = complete('').find(item => item.label.includes('选择受管目录'));
  assert.equal(complete('openviking c')[0].value, config.value);
  const file = join(f.root, '.evolve/openviking.json');
  const profile = () => JSON.parse(readFileSync(file, 'utf8'));
  f.write('.evolve/skills/sample/SKILL.md', 'managed');
  f.write('.agents/skills/gitnexus-demo/SKILL.md', 'third party');
  f.git('add', '-f', '.agents/skills', '.evolve/skills');
  f.git('commit', '-qm', '测试: 共存的 Skill 目录');
  const head = f.git('rev-parse', 'HEAD');
  let choice;
  let output;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message) { output = message; },
    async select(title, options) {
      if (title === 'OpenViking') return options.find(item => item.includes('选择受管目录'));
      assert.match(title, /受管目录/);
      assert.ok(options.some(value => value.startsWith('.agents/skills')));
      assert.ok(!options.some(value => value.startsWith('.claude/skills')));
      return choice?.(options);
    },
  } });
  await handler(config.value, ctx);
  assert.equal(profile().skills_root, undefined);
  choice = options => options.find(value => value.startsWith('.evolve/skills'));
  await handler('openviking', ctx);
  assert.equal(profile().skills_root, '.evolve/skills');
  await h.commands['evolve-status'].handler('', ctx);
  assert.match(output, /受管目录：\.evolve\/skills/);
  choice = options => { h.state.session = randomUUID(); return options.at(-1); };
  await handler(config.value, ctx);
  assert.match(output, /已变更/);
  assert.equal(profile().skills_root, '.evolve/skills');
  choice = options => options.find(value => value.startsWith('自动识别'));
  await handler(config.value, ctx);
  assert.equal(profile().skills_root, undefined);
  assert.equal(f.git('rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(f.root, '.agents/skills/gitnexus-demo/SKILL.md'), 'utf8'), 'third party');
  assert.equal((await server.inspect()).calls.length, 0);
});

test('OMP OpenViking recovery menu refreshes the selected preparing Session only after confirmation', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const base = await seed(f);
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  const { handler, getArgumentCompletions: complete } = h.commands['evolve-init'];
  const sync = complete('').find(item => item.label.includes('恢复会话')).value;
  f.write(f.entry, readFileSync(join(f.root, f.entry), 'utf8') + '\nLocal change.\n');
  f.git('add', f.entry); f.git('commit', '-qm', '测试: 待发布技能');
  const id = 'recover-from-menu';
  assert.throws(() => f.open(id, 'sample'), /LOCAL_ASSET_CONFLICT/);
  const next = releaseFromProject(f, base.head.release_id);
  const { raw } = await readProjectHead(f.client, f.project);
  const head = await publishRelease(f.client, f.project, next.manifest, next.bytes, raw);
  let approve = false;
  let output;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message) { output = message; },
    async select(title, options) { assert.match(title, /会话/); return options.find(item => item.includes(id)); },
    async confirm(title) { assert.ok(title.includes(id)); return approve; },
  } });
  await handler(sync, ctx);
  assert.equal(f.status(id).openviking.release_id, base.head.release_id);
  approve = true;
  await handler(sync, ctx);
  assert.match(output, /已就绪/);
  assert.equal(f.status(id).openviking.release_id, head.release_id);
  await handler(sync, ctx);
  assert.match(output, /没有等待恢复的会话/);
});
test('OMP OpenViking initialization failures explain recovery without altering user changes', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false, minimalSkills: true });
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  let output;
  Object.assign(h.ctx, { hasUI: true, ui: {
    confirm: async () => true,
    notify(message, level) { assert.equal(level, 'error'); output = message; },
  } });
  const { handler: initHandler } = h.commands['evolve-init'];
  const handler = (arg, c) => initHandler(arg ? `openviking ${arg}` : 'openviking', c);
  const before = f.git('rev-parse', 'HEAD');
  f.write('user-note.txt', 'User staged content'); f.git('add', 'user-note.txt');
  await handler('init', h.ctx);
  assert.match(output, /已暂存/);
  assert.match(output, /git diff --cached --name-status/);
  assert.match(output, /取消暂存.*保留文件内容/);
  assert.match(output, /诊断信息：OPENVIKING_STAGED_CHANGES/);
  assert.equal(f.git('show', ':user-note.txt'), 'User staged content');
  console.log(output);
  f.git('restore', '--staged', 'user-note.txt');
  f.write('.omp/skills/user-owned/SKILL.md', 'User-owned Skill');
  await handler('init', h.ctx);
  assert.match(output, /避免覆盖/);
  assert.match(output, /git status --short/);
  assert.match(output, /诊断信息：OPENVIKING_MANAGED_DIRTY/);
  assert.equal(readFileSync(join(f.root, '.omp/skills/user-owned/SKILL.md'), 'utf8'), 'User-owned Skill');
  rmSync(join(f.root, '.omp/skills/user-owned'), { recursive: true });
  await server.update({ unavailable: true });
  await handler('init', h.ctx);
  assert.match(output, /服务/);
  assert.match(output, /检查/);
  assert.match(output, /诊断信息：.*HTTP 503/);
  assert.equal(f.git('rev-parse', 'HEAD'), before);
  assert.equal(existsSync(join(f.root, '.evolve/openviking.json')), false);
  process.env.EVOLVE_OPENVIKING_CONFIG = join(f.root, 'missing-connection.json');
  await handler('init', h.ctx);
  assert.match(output, /连接配置/);
  assert.match(output, /ovcli.conf/);
  assert.match(output, /诊断信息：OPENVIKING_CONFIG_INVALID/);
});

test('OMP OpenViking initialization changes Git and publishes only after confirmation', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false });
  const previousExperienceConfig = process.env.EVOLVE_EXPERIENCE_CONFIG;
  process.env.EVOLVE_EXPERIENCE_CONFIG = join(f.root, '.agent-memory', 'experience-test.json');
  t.after(() => {
    if (previousExperienceConfig === undefined) delete process.env.EVOLVE_EXPERIENCE_CONFIG;
    else process.env.EVOLVE_EXPERIENCE_CONFIG = previousExperienceConfig;
  });
  if (existsSync(join(f.root, 'agents'))) { f.git('rm', '-r', 'agents'); f.git('commit', '-qm', '测试: 不预置根目录 Agent'); }
  f.write('.workflow/knowhow/migration.md', '---\ntitle: Legacy deployment notes\n---\n\nKeep this deployment note local.\n');
  f.evolve('kb', 'import', '--project', 'legacy-project', '--apply');
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  const { handler: initHandler } = h.commands['evolve-init'];
  const handler = (arg, c) => initHandler(arg ? `openviking ${arg}` : 'openviking', c);
  const before = f.git('rev-parse', 'HEAD');
  let approve = false;
  let approveInstructions = false;
  let approveExperience = false;
  let selectedDir;
  let selectCalls = 0;
  let output;
  const statusUpdates = [];
  const widgetUpdates = [];
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { assert.equal(level, 'info', message); output = message; },
    setStatus(key, text) { statusUpdates.push([key, text]); },
    setWidget(key, lines) { widgetUpdates.push([key, lines]); },
    setWorkingMessage() {},
    async select(title, options) {
      selectCalls++;
      if (title.includes('检测到已有 Skills 目录')) {
        assert.match(title, /\.agents\/skills\//);
        assert.equal(options.length, 4);
        assert.match(options[0], /^复用已有目录 \.agents\/skills\//);
        assert.match(options[1], /^切换到 \.evolve\/skills\//);
        assert.match(options[2], /^切换到 \.omp\/skills\//);
        assert.match(options[3], /^切换到 skills\//);
        return options[0];
      }
      assert.match(title, /Skills 安装目录/);
      assert.equal(options.length, 4);
      assert.match(options[0], /^\.evolve\/skills\//);
      assert.match(options[1], /^\.agents\/skills\//);
      assert.match(options[2], /^\.omp\/skills\//);
      return selectedDir === undefined ? undefined : options[selectedDir];
    },
    async confirm(title, message) {
      if (title.includes('.gitignore')) return false;
      if (title.includes('引导规则')) return approveInstructions;
      if (title.includes('个人经验')) return approveExperience;
      assert.match(message, /\.evolve\/evolution\.json.*只同步资产/);
      return approve;
    },
  } });
  await handler('help', ctx);
  assert.match(output, /\.evolve\/evolution\.json/);
  await handler('status', ctx);
  assert.match(output, /OpenViking 状态/);
  assert.match(output, /未初始化/);
  // 在目录选择阶段取消，不应修改仓库或上传。
  await handler('', ctx);
  assert.equal(selectCalls, 1);
  assert.match(output, /已取消/);
  assert.equal(f.git('rev-parse', 'HEAD'), before);
  // 选默认 .agents/skills/ 后在确认弹窗取消，同样不修改仓库。
  selectedDir = 0;
  await handler('', ctx);
  assert.equal(selectCalls, 2);
  assert.match(output, /已取消/);
  assert.equal(f.git('rev-parse', 'HEAD'), before);
  assert.equal(existsSync(join(f.root, '.evolve/openviking.json')), false);
  assert.equal(existsSync(join(f.root, '.evolve/evolution.json')), false);
  assert.deepEqual((await server.inspect()).files, {});
  assert.equal(existsSync(join(f.root, '.agents/agents')), false);
  assert.equal(existsSync(join(f.root, '.agents/skills')), false);
  assert.equal(existsSync(join(f.root, '.omp/agents')), false);
  assert.equal(existsSync(join(f.root, '.omp/skills')), false);

  // 模拟上次初始化安装后留下的 .agents/skills 原版包，本次应弹出“复用 / 切换”选择器，选首项复用。
  f.evolve('skill', 'install', 'ew-knowledge', '--host', 'agy', '--yes');
  approve = true;
  approveInstructions = true;
  approveExperience = true;
  const selectBeforeReuse = selectCalls;
  await handler('', ctx);
  assert.equal(selectCalls, selectBeforeReuse + 1);
  assert.match(output, /项目初始化完成/);
  assert.match(output, /Skills 目录：\.agents\/skills\//);
  assert.match(output, /引导规则：已补齐 AGENTS\.md/);
  assert.match(output, /个人经验：已开启/);
  assert.match(output, /1 条 Wiki 未匹配审批记录，已保留在本地，未上传/);
  assert.ok(statusUpdates.some(([, text]) => typeof text === 'string' && text.includes('校验远端资产')));
  assert.equal(statusUpdates.at(-1)[1], undefined);
  assert.ok(widgetUpdates.some(([, lines]) => Array.isArray(lines) && lines.some(line => line.includes('%'))));
  assert.equal(widgetUpdates.at(-1)[1], undefined);
  const initOutput = output;
  await handler('status', ctx);
  assert.match(output, /已连通/);
  assert.match(output, /当前仓库已开启采集/);
  assert.notEqual(f.git('rev-parse', 'HEAD'), before);
  const project = JSON.parse(f.git('show', 'HEAD:.evolve/openviking.json'));
  assert.equal(project.evolution_policy, '.evolve/evolution.json');
  assert.deepEqual(JSON.parse(f.git('show', 'HEAD:.evolve/evolution.json')).targets, []);
  assert.equal(existsSync(join(f.root, 'evolution.json')), true);
  assert.equal(existsSync(join(f.root, 'agents')), false);
  assert.equal(existsSync(join(f.root, '.agents/agents/workflow-executor.md')), true);
  assert.equal(existsSync(join(f.root, '.agents/skills/ew-orchestrate/SKILL.md')), true);
  assert.equal(existsSync(join(f.root, '.omp/agent/agents')), false);
  assert.match(readFileSync(join(f.root, 'AGENTS.md'), 'utf8'), /\.agents\/skills\//);
  const manifest = JSON.parse(readFileSync(join(f.root, '.evolve/install-manifest.json'), 'utf8'));
  assert.equal(manifest.targets[join(f.root, '.agents/skills')].skills_dir, join(f.root, '.agents/skills'));
  const binding = f.evolve('skill', 'validate', 'ew-companion');
  assert.equal(binding.package_path, '.agents/skills/ew-orchestrate/steps/ew-companion');
  assert.equal(f.git('ls-tree', '-r', '--name-only', 'HEAD', '--', '.agents/agents'), '');
  const { head } = await readProjectHead(f.client, project);
  assert.ok(initOutput.includes(head.release_id));
  const release = await loadRelease(f.client, project, head.release_id);
  assert.ok(release.files.some(file => file.path === '.agents/skills/ew-orchestrate/SKILL.md'));
  assert.equal(release.files.some(file => file.path.startsWith('.agents/agents/')), false);

  await h.event('session_start');
  const args = ['openviking', 'policy', '--entry', f.entry, '--runner', 'tools/replay.mjs', '--scenarios', 'tools/scenarios.json'];
  const gitBefore = f.git('rev-parse', 'HEAD');
  const preview = JSON.parse((await h.call('workflow', { argv: args })).stdout);
  assert.equal(preview.status, 'preview');
  assert.equal(f.git('rev-parse', 'HEAD'), gitBefore);
  const argv = [...args, '--apply', preview.preview_id];
  ctx.agent.kind = 'sub';
  ctx.ui.confirm = async () => assert.fail('subagent must not prompt');
  assert.equal((await h.call('workflow', { argv: args })).status, 'deferred');
  assert.equal((await h.call('workflow', { argv })).status, 'deferred');
  await handler('init', ctx);
  ctx.agent.kind = 'main';
  ctx.ui.confirm = async (title, message) => {
    assert.match(title, /提交 OpenViking 演进策略/);
    assert.match(message, /仅创建本地 Git 提交/);
    return approve;
  };
  approve = false;
  assert.equal((await h.call('workflow', { argv })).status, 'cancelled');
  assert.equal(f.git('rev-parse', 'HEAD'), gitBefore);
  approve = true;
  const policy = JSON.parse((await h.call('workflow', { argv })).stdout);
  assert.equal(policy.status, 'applied');
  assert.equal(f.git('rev-parse', 'HEAD'), policy.commit);
  assert.equal((await readProjectHead(f.client, project)).head.release_id, head.release_id);
});

test('OMP main session confirms and resumes deferred OpenViking publication without repeating completion', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  withEnv(t, { HOME: f.env.HOME, USERPROFILE: f.env.USERPROFILE, EVOLVE_MODEL_PROVIDER: 'http',
    AGENT_MEMORY_LLM_BASE_URL: undefined, AGENT_MEMORY_LLM_MODEL: undefined });
  f.write('evolution.json', JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0', targets: [] }));
  f.git('add', 'evolution.json'); f.git('commit', '-qm', '测试: 只同步知识资产');
  const base = await seed(f);
  const id = 'child-closeout';
  const command = `openviking finish ${id}`;
  f.open(id, 'sample');
  completeSample(f, id);
  const page = approveWiki(new Wiki(f.root), 'entries/deferred', 'Approved deferred publication.');
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  let output;
  let response = 'cancel';
  let prompts = 0;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { output = { message, level }; },
    async confirm(title, body) {
      prompts++;
      assert.match(title, /确认接手 OpenViking 发布/);
      assert.ok(body.includes(id) && body.includes(base.head.release_id) && body.includes(server.url));
      if (response === 'switch') h.state.session = 'another-host-session';
      return response !== 'cancel';
    },
  } });
  await h.event('session_start');
  ctx.agent.kind = 'sub';
  const count = (await server.inspect()).calls.length;
  const reply = await h.call('workflow', { argv: ['session', 'complete', ...f.fence(id)] });
  assert.equal(reply.exit_code, 0, reply.stderr);
  assert.deepEqual(JSON.parse(reply.stdout).asset_publication, { state: 'deferred', reason: 'main_session_required',
    next_action: `/evolve-init ${command}` });
  assert.equal(f.status(id).openviking.publication.state, 'pending');
  await h.commands['evolve-init'].handler(command, ctx);
  assert.equal(prompts, 0);
  assert.equal((await server.inspect()).calls.length, count);

  ctx.agent.kind = 'main';
  await assert.rejects(h.call('workflow', { argv: ['openviking', 'finish', ...f.fence(id)] }), /may only manage OpenViking policy/);
  assert.throws(() => f.open('blocked-while-pending', 'sample'), /OPENVIKING_ACTIVE_SESSION/);
  await h.commands['evolve-status'].handler('', ctx);
  assert.ok(output.message.includes(`/evolve-init ${command}`));
  const beforeConfirm = (await server.inspect()).calls.length;
  await h.commands['evolve-init'].handler(command, ctx);
  assert.match(output.message, /取消/);
  response = 'switch';
  const original = h.state.session;
  await h.commands['evolve-init'].handler(command, ctx);
  assert.equal(output.level, 'error');
  assert.match(output.message, /已变更/);
  h.state.session = original;
  assert.equal((await server.inspect()).calls.length, beforeConfirm);
  assert.equal(f.status(id).openviking.publication.state, 'pending');

  response = 'approve';
  await h.commands['evolve-init'].handler(command, ctx);
  assert.equal(output.level, 'info', output.message);
  const publication = f.status(id).openviking.publication;
  assert.equal(publication.state, 'published');
  const release = await loadRelease(f.client, f.project, publication.release_id);
  assert.equal(release.wiki.find(entry => entry.entry === page.entry)?.approval.id, page.id);
  const beforeRepeat = (await server.inspect()).calls.length;
  await h.commands['evolve-init'].handler(command, ctx);
  assert.match(output.message, /已发布/);
  assert.equal(prompts, 3);
  assert.equal((await server.inspect()).calls.length, beforeRepeat);
  assert.equal(f.open('after-handoff', 'sample').openviking.release_id, publication.release_id);
});

test('OMP abandon requires a current main-session confirmation and works offline without changing future sync', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const base = await seed(f);
  const id = 'studio-pending';
  const command = `openviking abandon ${id}`;
  f.open(id, 'sample');
  completeSample(f, id);
  const store = new WorkflowStore(f.root);
  f.dispose(() => store.close());
  const completed = store.completeSession(id, { actor: 'evolve-studio', revision: store.status(id).revision });
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  let output;
  let response = 'cancel';
  let prompts = 0;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { output = { message, level }; },
    async confirm(title, body) {
      prompts++;
      assert.match(title, /永久放弃/);
      assert.ok(body.includes(id) && body.includes(base.head.release_id) && body.includes(`revision=${completed.orchestration_revision}`));
      assert.match(body, /保留本地成果.*不上传/);
      if (response === 'switch') await h.event('session_switch');
      if (response === 'branch') h.state.entries.push({ id: randomUUID() });
      return response !== 'cancel';
    },
  } });
  await h.event('session_start');
  const init = h.commands['evolve-init'];
  await h.commands['evolve-status'].handler('', ctx);
  assert.ok(output.message.includes(`/evolve-init ${command}`));
  ctx.agent.kind = 'sub';
  await init.handler(command, ctx);
  assert.equal(prompts, 0);
  ctx.agent.kind = 'main';
  await assert.rejects(h.call('workflow', { argv: ['openviking', 'abandon', ...f.fence(id), '--confirm'] }), /may only manage OpenViking policy/);
  f.evolve('openviking', 'config', '--enabled', 'false');
  withEnv(t, { EVOLVE_OPENVIKING_CONFIG: join(f.root, 'absent.conf') });
  const count = (await server.inspect()).calls.length;
  for (response of ['cancel', 'switch', 'branch']) {
    await init.handler(command, ctx);
    assert.match(output.message, response === 'cancel' ? /已取消/ : /已变更/);
    assert.equal(store.status(id).openviking.publication.state, 'pending');
  }
  response = 'approve';
  await init.handler(command, ctx);
  assert.equal(output.level, 'info', output.message);
  assert.equal(store.status(id).openviking.publication.state, 'abandoned');
  assert.equal(f.evolve('openviking', 'config').project.enabled, false);
  await init.handler(`openviking finish ${id}`, ctx);
  assert.match(output.message, /已放弃/);
  assert.equal(prompts, 4);
  assert.equal((await server.inspect()).calls.length, count);
  f.evolve('openviking', 'config', '--enabled', 'true');
  assert.equal(f.open('after-local', 'sample').openviking.release_id, base.head.release_id);
});

test('OMP stale abandon confirmation cannot interrupt a newly claimed publication', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  await seed(f);
  const id = 'claimed-by-cli';
  f.open(id, 'sample');
  completeSample(f, id);
  const store = new WorkflowStore(f.root);
  f.dispose(() => store.close());
  const completed = store.completeSession(id, { actor: 'evolve-studio', revision: store.status(id).revision });
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  let output;
  let prompts = 0;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { output = { message, level }; },
    async confirm() {
      prompts++;
      store.recordAssetPublication(id, { state: 'running' }, { actor: 'publisher', revision: completed.orchestration_revision });
      return true;
    },
  } });
  await h.event('session_start');
  const abandon = () => h.commands['evolve-init'].handler(`openviking abandon ${id}`, ctx);
  await abandon();
  assert.equal(output.level, 'error');
  assert.match(output.message, /已变更.*evolve-status/);
  await abandon();
  assert.equal(prompts, 1);
  assert.equal(store.status(id).openviking.publication.state, 'running');
  await h.commands['evolve-status'].handler('', ctx);
  assert.match(output.message, /发布中/);
  assert.doesNotMatch(output.message, /abandon/);
});

test('OMP ignore migrates old directory rules without exposing runtime data', async t => {
  const f = fixture('evolve-omp-ignore-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.write('.gitignore', '/.evolve/\n/bin/\n');
  const h = harness(f.root);
  let prompt;
  h.ctx.hasUI = true;
  h.ctx.ui = { notify(text, level) { assert.equal(level, 'info', text); prompt = text; } };
  const { handler: initHandler } = h.commands['evolve-init'];
  await initHandler('ignore check', h.ctx);
  assert.match(prompt, /未写入/);
  assert.equal(readFileSync(join(f.root, '.gitignore'), 'utf8'), '/.evolve/\n/bin/\n');
  await initHandler('ignore apply', h.ctx);
  const runtime = ['.evolve/workflow.db', '.evolve/runs/session/report.md', '.evolve/ovcli.conf', '.agent-memory/index', '.codegraph/index'];
  assert.deepEqual(f.git('check-ignore', '--no-index', '--', ...runtime, '.evolve/openviking.json', '.evolve/evolution.json').split('\n'), runtime);
  await initHandler('ignore apply', h.ctx);
  assert.match(prompt, /规则已齐全/);
});

test('OMP workflow supports code graph queries, episodic memory writes and lint while blocking wiki writes', async t => {
  const f = fixture('evolve-omp-code-kb-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.write('src/sample.ts', 'export function computeChecksum(input: string) { return input.length; }\n');
  const h = harness(f.root);
  await h.event('session_start');

  const built = await h.call('workflow', { argv: ['code', 'build'] });
  assert.equal(built.exit_code, 0);
  const found = await h.call('workflow', { argv: ['code', 'search', 'computeChecksum'] });
  assert.equal(found.exit_code, 0);
  const symbols = JSON.parse(found.stdout);
  assert.ok(Array.isArray(symbols) && symbols.some(item => item.node?.name === 'computeChecksum'));

  const added = await h.call('workflow', {
    argv: ['kb', 'add', 'Use OMP built-in tools for episodic memory.', '--kind', 'episodic', '--type', 'work_fact', '--session', 'omp-test', '--evidence', 'fixture:omp-kb'],
  });
  assert.equal(added.exit_code, 0);
  const addedId = JSON.parse(added.stdout).id;
  assert.ok(addedId);

  const updated = await h.call('workflow', {
    argv: ['kb', 'update', addedId, 'Use OMP built-in tools for episodic memory (verified).', '--kind=episodic'],
  });
  assert.equal(updated.exit_code, 0);

  const searched = await h.call('memory_search', { query: 'episodic memory' });
  assert.ok(searched.results.some(item => item.id === addedId));

  const linted = await h.call('workflow', { argv: ['kb', 'lint'] });
  assert.equal(linted.exit_code, 0);

  await assert.rejects(runBundledWorkflow(f.root, ['code', 'unknown']), /Code Graph/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'add', 'no kind']), /requires --kind episodic/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'add', 'wiki write', '--kind', 'wiki']), /requires --kind episodic/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'add', 'mixed', '--kind', 'episodic', '--kind', 'wiki']), /requires --kind episodic/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'update', addedId, 'no kind']), /requires --kind episodic/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'propose', 'draft.json', '--apply']), /interactive approval/);
});

test('OMP Wiki review stages project changes and applies only the exact preview confirmed by the main session', async t => {
  const f = fixture('evolve-omp-wiki-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const h = harness(f.root);
  await h.event('session_start');
  const kb = (...args) => h.call('workflow', { argv: ['kb', ...args] });
  const entry = 'entries/omp-review';
  const target = join(f.root, 'wiki', entry + '.md');
  f.write('draft.json', JSON.stringify({ operation: 'create', entry, mode: 'reference', title: 'Review', body: 'Reviewed text' }));
  const propose = ['propose', 'draft.json', '--evidence', 'fixture:omp-review'];
  await assert.rejects(kb(...propose, '--scope', 'global'), /current project/);
  await assert.rejects(kb('changes', '--global'), /current project/);
  await assert.rejects(kb('changes', '--scope=global'), /current project/);
  await assert.rejects(kb(...propose, '--wiki-root', '..'), /root is fixed/);
  const staged = await kb(...propose);
  assert.equal(staged.exit_code, 0, staged.stderr);
  const { id } = JSON.parse(staged.stdout);
  assert.deepEqual(JSON.parse((await kb('changes')).stdout).map(row => row.id), [id]);
  const [preview] = JSON.parse((await kb('changes', id)).stdout);
  assert.equal(preview.state, 'pending');
  assert.equal(preview.before, null);
  assert.match(preview.after, /Reviewed text/);
  await assert.rejects(kb('apply', id), /interactive approval/);
  h.ctx.hasUI = true;
  h.ctx.agent.kind = 'sub';
  assert.equal((await kb('apply', id)).status, 'deferred');
  h.ctx.agent.kind = 'main';
  await assert.rejects(kb('apply', id.slice(0, 12)), /exact Wiki change ID/);
  await assert.rejects(kb('apply', '0'.repeat(64)), /not found/);
  await assert.rejects(kb('apply', id, '--yes'), /exactly one/);
  await assert.rejects(kb('apply', id, id), /exactly one/);
  let approve = false;
  h.ctx.ui = {
    notify(text) { assert.ok(text.includes(preview.after)); },
    async confirm(_title, message) {
      assert.ok(message.includes(id));
      assert.ok(message.includes(`create ${entry}`));
      return approve;
    },
  };
  assert.equal((await kb('apply', id)).status, 'cancelled');
  assert.equal(existsSync(target), false);
  approve = true;
  const applied = await kb('apply', id);
  assert.equal(applied.exit_code, 0, applied.stderr);
  assert.equal(readFileSync(target, 'utf8'), preview.after);
  assert.equal(JSON.parse(applied.stdout).id, id);
  assert.deepEqual(await kb('apply', id), { status: 'applied', id });
});

test('OMP Wiki 表单先显示正文并转义原文，只有明确选择当前提案才写入', async t => {
  const f = fixture('evolve-omp-wiki-form-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const h = harness(f.root);
  await h.event('session_start');
  const entry = 'entries/omp-form';
  const target = join(f.root, 'wiki', `${entry}.md`);
  const body = '**先检查** `report_no`。\n</pre><input name="approve" checked><svg></svg>';
  f.write('draft.json', JSON.stringify({ operation: 'create', entry, mode: 'reference', title: 'A & B', body }));
  const change = f.agent('kb', 'propose', 'draft.json', '--evidence', 'fixture:omp-form');
  const apply = () => h.call('workflow', { argv: ['kb', 'apply', change.id] });
  h.ctx.hasUI = true;
  let answer;
  h.ctx.ui = {
    async formDialog(html) {
      assert.match(html, /新建 · A &amp; B/);
      assert.match(html, /<strong>先检查<\/strong> <code>report_no<\/code>/);
      assert.ok(html.indexOf('先检查') < html.indexOf('fixture:omp-form'));
      assert.match(html, /&lt;input name="approve" checked&gt;/);
      assert.doesNotMatch(html, /<svg>|<input[^>]*checked/);
      assert.match(html, /<select name="approve"><option value="cancel" selected>/);
      assert.ok(html.includes(`<option value="${change.id}">确认写入项目 Wiki</option>`));
      return answer;
    },
  };
  for (answer of [undefined, { data: {} }, { data: { approve: 'cancel' } }, { data: { approve: 'other' } }, { data: { approve: change.id }, timedOut: true }]) {
    assert.equal((await apply()).status, 'cancelled');
    assert.equal(existsSync(target), false);
  }
  answer = { data: { approve: change.id } };
  assert.equal((await apply()).exit_code, 0);
  assert.equal(readFileSync(target, 'utf8'), change.after);
});

test('OMP Wiki approval expires on session switch and rejects a changed baseline', async t => {
  const f = fixture('evolve-omp-wiki-update-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const h = harness(f.root);
  await h.event('session_start');
  const entry = 'entries/omp-update';
  addWiki(f, entry, 'reference', 'Original text');
  const target = join(f.root, 'wiki', entry + '.md');
  const original = readFileSync(target, 'utf8');
  f.write('update.json', JSON.stringify({ operation: 'update', entry, body: 'Proposed text' }));
  const { id } = f.agent('kb', 'propose', 'update.json', '--evidence', 'fixture:omp-update');
  const apply = () => h.call('workflow', { argv: ['kb', 'apply', id] });
  h.ctx.hasUI = true;
  h.ctx.ui = {
    notify(text) { assert.ok(text.includes(original)); },
    async confirm() { h.state.session = randomUUID(); await h.event('session_switch'); return true; },
  };
  await assert.rejects(apply(), /session or branch transition/);
  assert.equal(readFileSync(target, 'utf8'), original);
  h.ctx.ui.formDialog = async html => {
    assert.match(html, /更新后[\s\S]*Proposed text[\s\S]*更新前[\s\S]*Original text/);
    assert.ok(html.includes(original.replace(/\r?\n/g, '<br>')));
    f.write('other.json', JSON.stringify({ operation: 'update', entry, body: 'Concurrent edit' }));
    f.agent('kb', 'apply', f.agent('kb', 'propose', 'other.json', '--evidence', 'fixture:concurrent').id);
    return { data: { approve: id } };
  };
  const stale = await apply();
  assert.equal(stale.isError, true);
  assert.match(stale.details.stderr, /changed since review/);
  assert.match(readFileSync(target, 'utf8'), /Concurrent edit/);
});

test('OMP before_agent_start injects routing guidance once and skips revive', async t => {
  const f = fixture('evolve-omp-guidance-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const h = harness(f.root);
  await h.event('session_start');

  const revived = await h.event('before_agent_start', { reason: 'revive', systemPrompt: 'Base prompt' });
  assert.equal(revived, undefined);

  const first = await h.event('before_agent_start', { reason: 'prompt', systemPrompt: 'Base prompt' });
  assert.equal(typeof first?.systemPrompt, 'string');
  assert.match(first.systemPrompt, /^Base prompt\n\nOMP Evolve plugin routing:/);
  assert.match(first.systemPrompt, /evolve_workflow/);
  assert.match(first.systemPrompt, /evolve_wiki_context/);
  assert.equal(await h.event('before_agent_start', { reason: 'prompt', systemPrompt: first.systemPrompt }), undefined);

  const blocks = [{ type: 'text', text: 'Static prefix' }];
  const withBlocks = await h.event('before_agent_start', { reason: 'prompt', systemPrompt: blocks });
  assert.ok(Array.isArray(withBlocks?.systemPrompt));
  assert.equal(withBlocks.systemPrompt.length, 2);
  assert.deepEqual(withBlocks.systemPrompt[0], { type: 'text', text: 'Static prefix' });
  assert.equal(withBlocks.systemPrompt[1].type, 'text');
  assert.match(withBlocks.systemPrompt[1].text, /OMP Evolve plugin routing:/);
  assert.equal(await h.event('before_agent_start', { reason: 'prompt', systemPrompt: withBlocks.systemPrompt }), undefined);
});

test('OMP workflow supports v0.6.0 history signals, skill sync, and kb reminders while rejecting unknown actions', async t => {
  const f = fixture('evolve-omp-v060-bridge-');
  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  t.after(async () => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await closeHarnesses(f.root);
    f.cleanup();
  });
  const isoHome = join(f.root, '.tmp-home');
  process.env.HOME = isoHome;
  process.env.USERPROFILE = isoHome;
  process.env.CODEX_HOME = join(isoHome, 'codex');
  process.env.CLAUDE_CONFIG_DIR = join(isoHome, 'claude');
  f.write('skills/demo-sync/SKILL.md', '---\nname: demo-sync\ndescription: "Demo sync skill"\nversion: 0.1.0\n---\n\n# Demo Sync\n');
  const h = harness(f.root);
  await h.event('session_start');

  const collected = await h.call('workflow', { argv: ['history', 'collect', '--host', 'codex'] });
  assert.equal(collected.exit_code, 0);
  const listed = await h.call('workflow', { argv: ['history', 'list', '--host', 'codex'] });
  assert.equal(listed.exit_code, 0);
  const searched = await h.call('workflow', { argv: ['history', 'search', 'demo', '--host', 'codex'] });
  assert.equal(searched.exit_code, 0);

  const synced = await h.call('workflow', { argv: ['skill', 'sync', '--scope', 'project', '--host', 'omp', '--skill', 'demo-sync'] });
  assert.equal(synced.exit_code, 0);
  assert.equal(existsSync(join(f.root, '.omp/skills/demo-sync/SKILL.md')), true);

  const reminders = await h.call('workflow', { argv: ['kb', 'reminders'] });
  assert.equal(reminders.exit_code, 0);
  const acked = await h.call('workflow', { argv: ['kb', 'reminders', 'ack'] });
  assert.equal(acked.exit_code, 0);

  await assert.rejects(runBundledWorkflow(f.root, ['history', 'purge']), /history collect\/list\/search\/show/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'reminders', 'delete']), /knowledge closeout supports/);
});

test('OMP workflow supports v0.7.0 version, closeouts, doctor, storage preview, feedback, and harvest pending while blocking storage apply', async t => {
  const f = fixture('evolve-omp-v070-bridge-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const h = harness(f.root);
  await h.event('session_start');

  const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const ver = await h.call('workflow', { argv: ['--version'] });
  assert.equal(ver.exit_code, 0);
  assert.equal(ver.stdout.trim(), pkgVersion);
  const shortVer = await h.call('workflow', { argv: ['-V'] });
  assert.equal(shortVer.exit_code, 0);
  assert.equal(shortVer.stdout.trim(), pkgVersion);

  const closeouts = await h.call('workflow', { argv: ['kb', 'closeouts'] });
  assert.equal(closeouts.exit_code, 0);
  assert.ok(Array.isArray(JSON.parse(closeouts.stdout).jobs));

  const doctor = await h.call('workflow', { argv: ['kb', 'doctor'] });
  assert.equal(doctor.exit_code, 0);
  assert.ok(Array.isArray(JSON.parse(doctor.stdout).hosts));

  const storage = await h.call('workflow', { argv: ['kb', 'storage'] });
  assert.equal(storage.exit_code, 0);
  assert.equal(JSON.parse(storage.stdout).applied, false);

  const pending = await h.call('workflow', { argv: ['kb', 'harvest', 'pending'] });
  assert.equal(pending.exit_code, 0);

  const added = await h.call('workflow', { argv: ['kb', 'add', 'Use v0.7.0 feedback receipts.', '--kind', 'episodic', '--id', 'omp-fb-1'] });
  assert.equal(added.exit_code, 0);
  const readsPath = join(f.root, '.evolve', 'omp-fb-reads.json');
  f.evolve('kb', 'get', 'omp-fb-1', '--reads', readsPath);
  const feedback = await h.call('workflow', { argv: ['kb', 'feedback', 'omp-fb-1', '--reads', readsPath, '--outcome', 'helpful', '--evidence', 'test:omp'] });
  assert.equal(feedback.exit_code, 0);
  assert.equal(JSON.parse(feedback.stdout).outcome, 'helpful');

  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'storage', '--apply']), /read-only preview only/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'storage', '--apply=true']), /read-only preview only/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'apply', 'change-1']), /knowledge closeout supports/);
});

test('OMP OpenViking initialization lets user pick .omp/skills via selector and skip AGENTS.md update', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false });
  const previousExperienceConfig = process.env.EVOLVE_EXPERIENCE_CONFIG;
  process.env.EVOLVE_EXPERIENCE_CONFIG = join(f.root, '.agent-memory', 'experience-omp-pick.json');
  t.after(() => {
    if (previousExperienceConfig === undefined) delete process.env.EVOLVE_EXPERIENCE_CONFIG;
    else process.env.EVOLVE_EXPERIENCE_CONFIG = previousExperienceConfig;
  });
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  const { handler: initHandler } = h.commands['evolve-init'];
  const handler = (arg, c) => initHandler(arg ? `openviking ${arg}` : 'openviking', c);
  let output;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { assert.equal(level, 'info', message); output = message; },
    async select(_title, options) { return options.find(item => item.includes('.omp/skills/')); },
    async confirm(title) {
      if (title.includes('引导规则') || title.includes('个人经验')) return false;
      return true;
    },
  } });
  await handler('', ctx);
  assert.match(output, /项目初始化完成/);
  assert.match(output, /Skills 目录：\.omp\/skills\//);
  assert.match(output, /引导规则：暂未写入/);
  assert.equal(existsSync(join(f.root, '.omp/skills/ew-orchestrate/SKILL.md')), true);
  assert.equal(existsSync(join(f.root, '.omp/agents/workflow-executor.md')), true);
  assert.equal(existsSync(join(f.root, '.omp/agent/agents')), false);
  assert.equal(existsSync(join(f.root, '.agents/skills')), false);
  assert.equal(existsSync(join(f.root, 'AGENTS.md')), false);
});

test('OMP OpenViking initialization defaults to .evolve/skills + .evolve/agents, offers local host linking, and /evolve-init link manages exclude', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false });
  const previousExperienceConfig = process.env.EVOLVE_EXPERIENCE_CONFIG;
  process.env.EVOLVE_EXPERIENCE_CONFIG = join(f.root, '.agent-memory', 'experience-evolve-link.json');
  t.after(() => {
    if (previousExperienceConfig === undefined) delete process.env.EVOLVE_EXPERIENCE_CONFIG;
    else process.env.EVOLVE_EXPERIENCE_CONFIG = previousExperienceConfig;
  });
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));
  assert.deepEqual(Object.keys(h.commands).sort(), ['evolve-experience', 'evolve-init', 'evolve-status']);
  const { handler: initHandler } = h.commands['evolve-init'];
  const selectTitles = [];
  let output;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { assert.equal(level, 'info', message); output = message; },
    async select(title, options) {
      selectTitles.push(title);
      if (title.includes('安装目录')) return options[0];
      if (title.includes('软链接')) return options.find(item => item.includes('.agents/'));
      return options[0];
    },
    async confirm(title) {
      if (title.includes('个人经验')) return false;
      return true;
    },
  } });

  await initHandler('openviking', ctx);
  assert.ok(selectTitles.length >= 2);
  assert.match(selectTitles[0], /Skills 安装目录/);
  assert.match(selectTitles[1], /软链接/);
  assert.match(output, /项目初始化完成/);
  assert.match(output, /Skills 目录：\.evolve\/skills\//);
  assert.match(output, /Agents 目录：\.evolve\/agents\//);
  assert.match(output, /忽略规则：已补齐 \.gitignore/);
  assert.match(output, /本地软链接：已链接 \.agents\/skills/);
  assert.match(output, /引导规则：已补齐 AGENTS\.md/);

  // .evolve/skills 与 .evolve/agents 均写入本地 Git 基线，且 .evolve/agents 不上传 OpenViking 远端。
  assert.equal(existsSync(join(f.root, '.evolve/skills/ew-orchestrate/SKILL.md')), true);
  assert.equal(existsSync(join(f.root, '.evolve/agents/workflow-executor.md')), true);
  assert.match(f.git('ls-tree', '-r', '--name-only', 'HEAD', '--', '.evolve/agents'), /\.evolve\/agents\/workflow-executor\.md/);
  const project = JSON.parse(f.git('show', 'HEAD:.evolve/openviking.json'));
  const { head } = await readProjectHead(f.client, project);
  const release = await loadRelease(f.client, project, head.release_id);
  assert.ok(release.files.some(file => file.path === '.evolve/skills/ew-orchestrate/SKILL.md'));
  assert.equal(release.files.some(file => file.path.startsWith('.evolve/agents/')), false);

  // 本地软链接可用、受 .git/info/exclude 忽略且工作区对软链接目录干净。
  assert.equal(existsSync(join(f.root, '.agents/skills/ew-orchestrate/SKILL.md')), true);
  if (selectTitles.length === 2) {
    // 非 Windows EPERM 环境（Linux/macOS 或 Windows 已开 Developer Mode）agents 也已直接链接。
    assert.equal(existsSync(join(f.root, '.agents/agents/workflow-executor.md')), true);
  } else {
    // Windows 无开发者模式触发了硬链接/跳过选择弹窗，默认选中第一项“跳过 agents”。
    assert.match(selectTitles[2], /开发者模式|agents/i);
  }
  assert.equal(f.git('status', '--porcelain', '--', '.agents'), '');
  assert.match(readFileSync(join(f.root, 'AGENTS.md'), 'utf8'), /Activation guard/i);
  assert.match(readFileSync(join(f.root, 'AGENTS.md'), 'utf8'), /\.evolve\/skills\//);

  // /evolve-init link status 与 remove 闭环；若 Windows 触发 EPERM，测试交互选择“使用 NTFS 硬链接”。
  if (selectTitles.length > 2) {
    const hardlinkCtx = Object.assign({}, ctx, {
      ui: {
        ...ctx.ui,
        async select(title, options) {
          if (title.includes('开发者模式') || title.includes('agents')) {
            return options.find(item => item.includes('硬链接')) ?? options[1];
          }
          return options[0];
        },
      },
    });
    await initHandler('link apply agy', hardlinkCtx);
    assert.equal(existsSync(join(f.root, '.agents/agents/workflow-executor.md')), true);
    assert.equal(f.git('status', '--porcelain', '--', '.agents'), '');
  }
  await initHandler('link status', ctx);
  assert.match(output, /\.agents\/skills -> \.evolve\/skills：已建立链接/);
  await initHandler('link remove agy', ctx);
  assert.match(output, /\.agents\/skills -> \.evolve\/skills：已移除/);
  assert.equal(existsSync(join(f.root, '.agents/skills')), false);
  assert.equal(existsSync(join(f.root, '.evolve/skills/ew-orchestrate/SKILL.md')), true);
});

test('OMP /evolve-init initializes a project purely locally without OpenViking config', async t => {
  const f = fixture('evolve-omp-local-init-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.git('rm', '-rfq', '.agents');
  rmSync(join(f.root, '.evolve', 'install-manifest.json'), { force: true });
  f.git('commit', '-qm', '清空默认 .agents 目录');
  const previousOvConfig = process.env.EVOLVE_OPENVIKING_CONFIG;
  process.env.EVOLVE_OPENVIKING_CONFIG = join(f.root, 'nonexistent-ovcli.conf');
  t.after(() => {
    if (previousOvConfig === undefined) delete process.env.EVOLVE_OPENVIKING_CONFIG;
    else process.env.EVOLVE_OPENVIKING_CONFIG = previousOvConfig;
  });

  const h = harness(f.root);
  const { handler: initHandler, getArgumentCompletions: complete } = h.commands['evolve-init'];
  assert.ok(complete('').some(item => item.value === 'openviking'));
  assert.ok(complete('').some(item => item.value === 'ignore'));
  assert.ok(complete('').some(item => item.value === 'link'));
  assert.ok(complete('').some(item => item.value === 'migrate'));
  assert.ok(complete('link ').some(item => item.value === 'link status'));

  let output;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { assert.equal(level, 'info', message); output = message; },
    async select(title, options) {
      if (title.includes('安装目录')) return options[0];
      if (title.includes('软链接')) return options.find(item => item.includes('.agents/'));
      return options[0];
    },
    async confirm() { return true; },
  } });

  await initHandler('', ctx);
  assert.match(output, /本地项目初始化完成/);
  assert.match(output, /Skills 目录：\.evolve\/skills\//);
  assert.match(output, /忽略规则：已补齐 \.gitignore/);
  assert.match(output, /本地软链接：已链接 \.agents\/skills/);
  assert.match(output, /引导规则：已补齐 AGENTS\.md/);
  assert.equal(existsSync(join(f.root, '.evolve/openviking.json')), false);
  assert.equal(existsSync(join(f.root, '.evolve/skills/ew-orchestrate/SKILL.md')), true);
  assert.equal(existsSync(join(f.root, '.evolve/agents/workflow-executor.md')), true);
  assert.equal(existsSync(join(f.root, '.agents/skills/ew-orchestrate/SKILL.md')), true);
  assert.equal(f.git('status', '--porcelain', '--', '.agents'), '');
});

test('OMP /evolve-init update previews project changes, warns on dirty trees, confirms before updating, and never touches user scope', async t => {
  const f = fixture('evolve-omp-init-update-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.git('rm', '-rfq', '.agents');
  rmSync(join(f.root, '.evolve', 'install-manifest.json'), { force: true });
  f.git('commit', '-qm', '清空默认 .agents 目录');

  const h = harness(f.root);
  const { handler: initHandler, getArgumentCompletions: complete } = h.commands['evolve-init'];
  assert.ok(complete('').some(item => item.value === 'update'));
  assert.ok(complete('update ').some(item => item.value === 'update evolve'));
  assert.ok(complete('update ').some(item => item.value === 'update --force'));

  let output = '';
  let confirmCalls = [];
  let confirmAnswer = false;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { assert.equal(level, 'info', message); output = message; },
    async select(title, options) {
      if (title.includes('安装目录')) return options[0];
      if (title.includes('软链接')) return options.find(item => item.includes('.agents/'));
      return options[0];
    },
    async confirm(title, body) {
      confirmCalls.push({ title, body });
      return confirmAnswer;
    },
  } });

  // 1. 未安装项目时仅提示先初始化，不弹确认也不静默安装。
  await initHandler('update', ctx);
  assert.equal(confirmCalls.length, 0);
  assert.match(output, /尚未安装 Evolve Skills/);
  assert.equal(existsSync(join(f.root, '.evolve/skills')), false);

  // 2. 初始化到 .evolve/skills 并软链接到 .agents/skills。
  confirmAnswer = true;
  await initHandler('', ctx);
  f.git('add', '.gitignore', '.evolve/skills', '.evolve/agents', 'AGENTS.md');
  f.git('commit', '-qm', '提交本地初始化');
  confirmCalls = [];

  // 3. 已是最新时直接提示无需更新，不弹确认框。
  await initHandler('update', ctx);
  assert.equal(confirmCalls.length, 0);
  assert.match(output, /已是随包最新版本/);

  // 4. 模拟迁移前 .evolve/install-manifest.json 残留 .agents/skills 旧记录，修改 Skill 且添加退役包后：
  // 预览只包含 .evolve/skills/、跳过软链接 .agents/skills/，并提示未提交改动；取消则不修改文件。
  const manifestPath = join(f.root, '.evolve/install-manifest.json');
  const manifestData = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const linkedSkillsDir = join(f.root, '.agents', 'skills');
  manifestData.targets[linkedSkillsDir] = {
    ...manifestData.targets[join(f.root, '.evolve', 'skills')],
    host: 'agy',
    skills_dir: linkedSkillsDir,
    agents_dir: join(f.root, '.agents', 'agents'),
  };
  writeFileSync(manifestPath, JSON.stringify(manifestData, null, 2) + '\n', 'utf8');

  const skillFile = join(f.root, '.evolve/skills/ew-knowledge/SKILL.md');
  const originalSkill = readFileSync(skillFile, 'utf8');
  writeFileSync(skillFile, originalSkill + '\n<!-- local edit -->\n', 'utf8');
  f.write('.evolve/skills/team-swarm/SKILL.md', '---\nname: team-swarm\n---\n');

  // 显式指定软链接宿主 agy 时直接提示跳过软链接。
  await initHandler('update agy', ctx);
  assert.equal(confirmCalls.length, 0);
  assert.match(output, /本地软链接目录/);

  confirmAnswer = false;
  await initHandler('update', ctx);
  assert.equal(confirmCalls.length, 1);
  assert.match(confirmCalls[0].body, /\.evolve\/skills\//);
  assert.doesNotMatch(confirmCalls[0].body, /\.agents\/skills\//);
  assert.match(confirmCalls[0].body, /ew-knowledge/);
  assert.match(confirmCalls[0].body, /team-swarm/);
  assert.match(confirmCalls[0].body, /未提交改动/);
  assert.match(output, /已取消/);
  assert.match(readFileSync(skillFile, 'utf8'), /local edit/);
  assert.equal(existsSync(join(f.root, '.evolve/skills/team-swarm')), true);

  // 5. 确认后仅更新 .evolve/skills（跳过 .agents/skills 软链接）并清理退役包。
  confirmAnswer = true;
  await initHandler('update', ctx);
  assert.equal(confirmCalls.length, 2);
  assert.match(output, /项目 Skills 更新完成/);
  assert.match(output, /\.evolve\/skills\//);
  assert.equal(readFileSync(skillFile, 'utf8'), originalSkill);
  assert.equal(existsSync(join(f.root, '.evolve/skills/team-swarm')), false);
  assert.equal(existsSync(join(f.root, '.agents/skills/ew-knowledge/SKILL.md')), true);
  assert.equal(f.git('status', '--porcelain', '--', '.agents'), '');
});

test('OMP update agy,omp and all modify only previewed installed hosts and reject changed targets', async t => {
  const f = fixture('evolve-omp-update-scope-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  const file = join(f.root, '.agents/skills/ew-orchestrate/SKILL.md');
  const original = readFileSync(file, 'utf8');
  const h = harness(f.root);
  let output;
  let editDuringConfirmation = false;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { output = { message, level }; },
    async confirm(_title, body) {
      assert.match(body, /\.agents\/skills\//);
      assert.doesNotMatch(body, /\.omp\/|\.codex\/|\.claude\/|\.evolve\/skills\//);
      if (editDuringConfirmation) writeFileSync(file, original + '\n<!-- edited during preview -->\n');
      return true;
    },
  } });
  for (const hosts of ['agy,omp', 'all']) {
    writeFileSync(file, original + '\n<!-- stale installation -->\n');
    await h.commands['evolve-init'].handler(`update ${hosts}`, ctx);
    assert.equal(output.level, 'info', output.message);
    assert.equal(readFileSync(file, 'utf8'), original);
    for (const dir of ['.omp/skills', '.omp/agents', '.codex/skills', '.claude/skills', '.evolve/skills']) {
      assert.equal(existsSync(join(f.root, dir)), false, dir);
    }
  }
  writeFileSync(file, original + '\n<!-- stale installation -->\n');
  editDuringConfirmation = true;
  await h.commands['evolve-init'].handler('update agy,omp', ctx);
  assert.equal(output.level, 'error', output.message);
  assert.match(readFileSync(file, 'utf8'), /edited during preview/);
  assert.equal(existsSync(join(f.root, '.omp/skills')), false);
});

test('OMP /evolve-init offers reuse or directory switch when an existing skills root is present', async t => {
  const f = fixture('evolve-omp-init-switch-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });
  f.git('rm', '-rfq', '.agents');
  rmSync(join(f.root, '.evolve', 'install-manifest.json'), { force: true });
  f.git('commit', '-qm', '清空默认 .agents 目录');

  // 准备已提交到 Git 的旧目录 .agents/skills，包含修改过的随包 Skill、退役包与用户自定义文件。
  f.evolve('skill', 'install', 'ew-knowledge', '--host', 'agy', '--yes');
  const oldSkillFile = join(f.root, '.agents/skills/ew-knowledge/SKILL.md');
  writeFileSync(oldSkillFile, readFileSync(oldSkillFile, 'utf8') + '\n<!-- custom project edit -->\n', 'utf8');
  f.write('.agents/skills/team-swarm/SKILL.md', '---\nname: team-swarm\n---\n');
  f.write('.agents/skills/my-custom-skill/SKILL.md', '---\nname: my-custom-skill\n---\n');
  f.write('.agents/agents/my-custom-agent.md', '# My Custom Agent\n');
  f.git('add', '.agents/skills', '.agents/agents');
  f.git('commit', '-qm', '提交旧版 .agents/skills');
  const headBefore = f.git('rev-parse', 'HEAD');
  const editedAgent = '.agents/agents/workflow-executor.md';
  const editedAgentBody = readFileSync(join(f.root, editedAgent), 'utf8') + '\n# Uncommitted Agent customization\n';
  f.write(editedAgent, editedAgentBody);
  const unownedAgent = '.agents/agents/workflow-analyzer.md';
  const oldManifestPath = join(f.root, '.evolve/install-manifest.json');
  const oldManifest = JSON.parse(readFileSync(oldManifestPath, 'utf8'));
  delete oldManifest.targets[join(f.root, '.agents/skills')].agents['workflow-analyzer'];
  writeFileSync(oldManifestPath, JSON.stringify(oldManifest));
  const unownedAgentBody = readFileSync(join(f.root, unownedAgent), 'utf8');

  const h = harness(f.root);
  const { handler: initHandler } = h.commands['evolve-init'];
  let output = '';
  let lastLevel = 'info';
  let desiredPick = 'reuse';
  let confirmBodies = [];
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { output = message; lastLevel = level; },
    async select(title, options) {
      if (title.includes('检测到已有 Skills 目录')) {
        if (desiredPick === 'reuse') return options.find(item => item.startsWith('复用已有目录'));
        return options.find(item => item.includes(desiredPick));
      }
      if (title.includes('软链接')) return options.find(item => item.includes('.agents/'));
      return options[0];
    },
    async confirm(_title, body) {
      confirmBodies.push(body);
      return true;
    },
  } });

  // 1. 选择“复用已有目录”时保持在 .agents/skills/。
  await initHandler('', ctx);
  assert.equal(lastLevel, 'info');
  assert.match(output, /Skills 目录：\.agents\/skills\//);
  assert.equal(existsSync(join(f.root, '.evolve/skills')), false);
  assert.equal(existsSync(join(f.root, '.agents/skills/ew-orchestrate/SKILL.md')), true);
  // “复用”会补录随包 Agent，重新移除所有权记录后再测试目录切换。
  const reusedManifest = JSON.parse(readFileSync(oldManifestPath, 'utf8'));
  delete reusedManifest.targets[join(f.root, '.agents/skills')].agents['workflow-analyzer'];
  writeFileSync(oldManifestPath, JSON.stringify(reusedManifest));

  // 2. 重新运行并选择“切换到 .evolve/skills/”：保留本地定制、清理旧随包文件、保留自定义文件，且不自动提交 Git。
  confirmBodies = [];
  desiredPick = '切换到 .evolve/skills/';
  await initHandler('', ctx);
  assert.equal(lastLevel, 'info');
  assert.match(confirmBodies[0], /原 Skills 目录：\.agents\/skills\//);
  assert.match(confirmBodies[0], /新 Skills 目录：\.evolve\/skills\/（切换目录）/);
  assert.match(confirmBodies[0], /已提交到 Git/);
  assert.match(output, /目录切换：已从 \.agents\/skills\/ 迁移到 \.evolve\/skills\//);
  assert.match(output, /Skills 目录：\.evolve\/skills\//);
  assert.match(output, /仍在 Git 索引中/);
  assert.equal(f.git('rev-parse', 'HEAD'), headBefore);
  assert.match(readFileSync(join(f.root, '.evolve/skills/ew-knowledge/SKILL.md'), 'utf8'), /custom project edit/);
  assert.equal(existsSync(join(f.root, '.evolve/skills/ew-orchestrate/SKILL.md')), true);
  assert.equal(existsSync(join(f.root, '.evolve/agents/workflow-executor.md')), true);
  assert.equal(existsSync(join(f.root, '.agents/skills/ew-knowledge')), false);
  assert.equal(existsSync(join(f.root, '.agents/skills/team-swarm/SKILL.md')), true);
  assert.equal(readFileSync(join(f.root, editedAgent), 'utf8'), editedAgentBody);
  assert.equal(readFileSync(join(f.root, unownedAgent), 'utf8'), unownedAgentBody);
  assert.equal(existsSync(join(f.root, '.agents/agents/workflow-reviewer.md')), false);
  assert.equal(existsSync(join(f.root, '.agents/skills/my-custom-skill/SKILL.md')), true);
  assert.equal(existsSync(join(f.root, '.agents/agents/my-custom-agent.md')), true);

  const manifest = JSON.parse(readFileSync(join(f.root, '.evolve/install-manifest.json'), 'utf8'));
  const targetKeys = Object.keys(manifest.targets).map(key => key.replace(/\\/g, '/'));
  assert.ok(targetKeys.some(key => key.endsWith('/.evolve/skills')));
  assert.equal(targetKeys.some(key => key.endsWith('/.agents/skills')), false);

  // 3. 提交切换后的目录、移除自定义 .agents 并建立软链接后，尝试切回软链接目标 .agents/skills/ 应被安全拦截。
  f.git('rm', '-rfq', '.agents');
  f.git('add', '.gitignore', '.evolve/skills', '.evolve/agents', 'AGENTS.md');
  f.git('commit', '-qm', '提交切换到 .evolve/skills');
  await initHandler('link apply agy', ctx);
  assert.equal(lastLevel, 'info');
  desiredPick = '切换到 .agents/skills/';
  await initHandler('', ctx);
  assert.equal(lastLevel, 'error');
  assert.match(output, /当前是软链接/);
  assert.equal(existsSync(join(f.root, '.evolve/skills/ew-knowledge/SKILL.md')), true);
});

test('OMP /evolve-init openviking supports switching from untracked skills root and blocks tracked switch before commit', async t => {
  const server = await protocol(t);
  const previousExperienceConfig = process.env.EVOLVE_EXPERIENCE_CONFIG;
  t.after(() => {
    if (previousExperienceConfig === undefined) delete process.env.EVOLVE_EXPERIENCE_CONFIG;
    else process.env.EVOLVE_EXPERIENCE_CONFIG = previousExperienceConfig;
  });

  // 1. 未提交的随包 Skills 可直接切换；远端初始化失败时保留旧 Agent，恢复后可重试。
  const f1 = projectFixture(t, server, { profile: false });
  process.env.EVOLVE_EXPERIENCE_CONFIG = join(f1.root, '.agent-memory', 'experience-switch-untracked.json');
  const h1 = harness(f1.root);
  f1.dispose(() => closeHarnesses(f1.root));
  f1.evolve('skill', 'install', 'ew-knowledge', '--host', 'agy', '--yes');
  let output1 = '';
  let level1;
  const ctx1 = Object.assign(h1.ctx, { hasUI: true, ui: {
    notify(message, level) { level1 = level; output1 = message; },
    async select(title, options) {
      if (title.includes('检测到已有 Skills 目录')) return options.find(item => item.includes('切换到 .evolve/skills/')) ?? options[0];
      if (title.includes('软链接')) return options[0];
      return options[0];
    },
    async confirm(title) {
      if (title.includes('个人经验')) return false;
      return true;
    },
  } });
  const originalAgent = join(f1.root, '.agents/agents/workflow-executor.md');
  const originalAgentBody = readFileSync(originalAgent, 'utf8');
  const headBefore1 = f1.git('rev-parse', 'HEAD');
  await server.update({ unavailable: true });
  await h1.commands['evolve-init'].handler('openviking', ctx1);
  assert.equal(level1, 'error', output1);
  assert.match(output1, /HTTP 503/);
  assert.equal(f1.git('rev-parse', 'HEAD'), headBefore1);
  assert.equal(readFileSync(originalAgent, 'utf8'), originalAgentBody);
  assert.equal(existsSync(join(f1.root, '.evolve/openviking.json')), false);
  await server.update({ unavailable: false });
  await h1.commands['evolve-init'].handler('openviking', ctx1);
  assert.equal(level1, 'info', output1);
  assert.match(output1, /项目初始化完成/);
  assert.match(output1, /Skills 目录：\.evolve\/skills\//);
  assert.equal(existsSync(join(f1.root, '.agents/skills')), false);
  assert.equal(existsSync(join(f1.root, '.evolve/skills/ew-orchestrate/SKILL.md')), true);
  assert.equal(existsSync(join(f1.root, '.evolve/agents/workflow-executor.md')), true);

  // 2. 已提交到 Git 的 .agents/skills 在 /evolve-init openviking 中选择切换时，应安全提示先跑 /evolve-init 并提交。
  const f2 = projectFixture(t, server, { profile: false });
  process.env.EVOLVE_EXPERIENCE_CONFIG = join(f2.root, '.agent-memory', 'experience-switch-tracked.json');
  const h2 = harness(f2.root);
  f2.dispose(() => closeHarnesses(f2.root));
  f2.evolve('skill', 'install', 'ew-knowledge', '--host', 'agy', '--yes');
  f2.git('add', '.agents/skills');
  f2.git('commit', '-qm', '提交 .agents/skills');
  const headBefore2 = f2.git('rev-parse', 'HEAD');
  let output2 = '';
  let confirmCalls2 = 0;
  const ctx2 = Object.assign(h2.ctx, { hasUI: true, ui: {
    notify(message, level) { assert.equal(level, 'info', message); output2 = message; },
    async select(_title, options) { return options.find(item => item.includes('切换到 .evolve/skills/')); },
    async confirm() { confirmCalls2++; return true; },
  } });
  await h2.commands['evolve-init'].handler('openviking', ctx2);
  assert.equal(confirmCalls2, 0);
  assert.match(output2, /请先运行 \/evolve-init 完成目录切换并提交 Git 变更/);
  assert.equal(f2.git('rev-parse', 'HEAD'), headBefore2);
  assert.equal(existsSync(join(f2.root, '.evolve/skills')), false);
});

test('OMP /evolve-init directory switch rewrites evolution.json and /evolve-init openviking skills syncs migrated baseline', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { minimalSkills: true });
  const policyPath = f.project.evolution_policy;
  const originalPolicy = JSON.parse(readFileSync(join(f.root, policyPath), 'utf8'));
  const scenarios = readFileSync(join(f.root, originalPolicy.targets[0].scenarios), 'utf8');
  f.write('skills/scenarios.json', scenarios);
  originalPolicy.targets[0].scenarios = 'skills/scenarios.json';
  f.write(policyPath, JSON.stringify(originalPolicy));
  f.git('add', policyPath, 'skills/scenarios.json');
  f.git('commit', '-qm', '测试: 在技能根中配置场景文件');
  const base = await seed(f);
  f.write('.agent-memory/openviking/materialized.json', JSON.stringify({
    release_id: base.head.release_id,
    files: base.manifest.files.filter(file => file.path.startsWith('skills/')),
  }));
  const h = harness(f.root);
  f.dispose(() => closeHarnesses(f.root));

  let output = '';
  let lastLevel = 'info';
  let confirmBodies = [];
  let confirmAnswer = true;
  let changePolicyDuringConfirmation = true;
  const ctx = Object.assign(h.ctx, { hasUI: true, ui: {
    notify(message, level) { output = message; lastLevel = level; },
    async select(title, options) {
      if (title.includes('检测到已有 Skills 目录')) return options.find(item => item.includes('切换到 .evolve/skills/'));
      if (title.includes('软链接')) return options[0];
      return options[0];
    },
    async confirm(_title, body) {
      confirmBodies.push(body);
      if (changePolicyDuringConfirmation) f.write(policyPath, JSON.stringify(originalPolicy, null, 2));
      return confirmAnswer;
    },
  } });

  await h.commands['evolve-init'].handler('', ctx);
  assert.equal(lastLevel, 'error', output);
  assert.match(output, /迁移计划在确认后已变化/);
  assert.equal(readFileSync(join(f.root, 'skills/scenarios.json'), 'utf8'), scenarios);
  assert.equal(existsSync(join(f.root, '.evolve/skills')), false);
  changePolicyDuringConfirmation = false;
  confirmBodies = [];

  // 1. /evolve-init 从 skills/ 切到 .evolve/skills/：自动改写实际搬迁的引用。
  await h.commands['evolve-init'].handler('', ctx);
  assert.equal(lastLevel, 'info', output);
  assert.match(confirmBodies[0], /\/evolve-init openviking skills/);
  assert.match(output, /改写 evolution\.json 中 1 个演进目标/);
  assert.match(output, /\/evolve-init openviking skills/);
  const policyAfterSwitch = JSON.parse(readFileSync(join(f.root, f.project.evolution_policy), 'utf8'));
  assert.equal(policyAfterSwitch.targets[0].entry, '.evolve/skills/sample/SKILL.md');

  assert.equal(existsSync(join(f.root, 'skills/sample/SKILL.md')), false);
  assert.equal(existsSync(join(f.root, '.evolve/skills/sample/SKILL.md')), true);
  assert.equal(policyAfterSwitch.targets[0].runner, 'tools/replay.mjs');
  assert.equal(policyAfterSwitch.targets[0].scenarios, '.evolve/skills/scenarios.json');
  assert.equal(readFileSync(join(f.root, '.evolve/skills/scenarios.json'), 'utf8'), scenarios);
  assert.equal(existsSync(join(f.root, 'skills/scenarios.json')), false);
  // 只需提交插件实际完成的迁移，不手动搬任何包。
  f.git('add', '-A');
  f.git('commit', '-qm', 'chore: 完成 skills/ 到 .evolve/skills/ 目录迁移');

  // 2. /evolve-init openviking skills 取消确认时不发布任何远端变更。
  confirmBodies = [];
  confirmAnswer = false;
  await h.commands['evolve-init'].handler('openviking skills', ctx);
  assert.equal(lastLevel, 'info', output);
  assert.match(confirmBodies[0], /目录迁移：skills\/ → \.evolve\/skills\//);
  assert.match(output, /已取消/);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, base.head.release_id);

  // 3. 确认发布后，远端 HEAD 推进、materialized.json 更新，随后再跑提示已是最新且新建会话直接就绪。
  confirmBodies = [];
  confirmAnswer = true;
  await h.commands['evolve-init'].handler('openviking skills', ctx);
  assert.equal(lastLevel, 'info', output);
  assert.match(output, /远端 Skills 基线同步完成/);
  assert.match(output, /目录迁移：skills\/ → \.evolve\/skills\//);
  const newHead = (await readProjectHead(f.client, f.project)).head.release_id;
  assert.notEqual(newHead, base.head.release_id);

  confirmBodies = [];
  await h.commands['evolve-init'].handler('openviking skills', ctx);
  assert.equal(confirmBodies.length, 0);
  assert.match(output, /远端 OpenViking Skills 基线已是最新/);

  const session = f.open('after-omp-skills-sync', 'sample');
  assert.equal(session.openviking.phase, 'ready');
  assert.equal(session.openviking.release_id, newHead);
});

test('OMP workflow allows v0.10.0 read-only telemetry diagnostics and blocks mutation or server launch commands', async t => {
  const f = fixture('evolve-omp-v010-bridge-');
  t.after(async () => { await closeHarnesses(f.root); f.cleanup(); });

  const analytics = await runBundledWorkflow(f.root, ['kb', 'analytics', '--since', '7d']);
  assert.equal(analytics.exit_code, 0, analytics.stderr);
  assert.ok(JSON.parse(analytics.stdout));

  const conflicts = await runBundledWorkflow(f.root, ['kb', 'conflicts', '--status', 'unresolved']);
  assert.equal(conflicts.exit_code, 0, conflicts.stderr);
  assert.equal(JSON.parse(conflicts.stdout).status, 'unresolved');

  const lineage = await runBundledWorkflow(f.root, ['kb', 'lineage', 'entries/nonexistent']);
  assert.equal(lineage.exit_code, 0, lineage.stderr);
  assert.equal(JSON.parse(lineage.stdout).id, 'entries/nonexistent');

  const topics = await runBundledWorkflow(f.root, ['kb', 'topics']);
  assert.equal(topics.exit_code, 0, topics.stderr);
  assert.ok(Array.isArray(JSON.parse(topics.stdout).topics));

  const consolidate = await runBundledWorkflow(f.root, ['kb', 'consolidate', '--mode', 'extractive', '--dry-run']);
  assert.equal(consolidate.exit_code, 0, consolidate.stderr);
  assert.equal(JSON.parse(consolidate.stdout).dry_run, true);

  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'conflicts', 'resolve', 'c-1']), /read-only inspection only/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'export', '--target', 'json']), /knowledge closeout supports/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'ui']), /cannot be launched/);
  await assert.rejects(runBundledWorkflow(f.root, ['kb', 'mcp']), /cannot be launched/);
  await assert.rejects(runBundledWorkflow(f.root, ['session', 'ui']), /cannot be launched/);
});
