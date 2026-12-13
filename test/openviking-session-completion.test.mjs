import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createPanelServer } from '../dist/http.js';
import { loadRelease, readProjectHead } from '../dist/openviking/assets.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createEvolveMcpServer } from '../dist/mcp-app-server.js';
import { PanelSessionService } from '../dist/panel/session-service.js';
import { readNativeCloseoutJobs, WorkflowStore } from '../dist/workflow-runtime.js';
import { Wiki } from '../dist/wiki.js';
import { approveWiki, completeSample, projectFixture, protocol, seed } from './openviking-support.mjs';

async function ready(t, id) {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  f.write('evolution.json', JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0', targets: [] }));
  f.git('add', 'evolution.json');
  f.git('commit', '-qm', '测试: 仅同步已批准的项目资产');
  const base = await seed(f);
  f.open(id, 'sample');
  completeSample(f, id);
  const store = new WorkflowStore(f.root);
  f.dispose(() => store.close());
  return { server, f, store, base, revision: store.status(id).revision };
}

test('Studio HTTP completion publishes approved Wiki once and releases the next Session', async t => {
  const id = 'studio-publish';
  const { server, f, store, revision } = await ready(t, id);
  const page = approveWiki(new Wiki(f.root), 'entries/approved', 'Approved during this Session.');
  const panel = createPanelServer(f.root, { host: '127.0.0.1', port: 0, globalRoot: f.env.HOME });
  const { url, token } = await panel.start();
  f.dispose(() => panel.close());
  const complete = () => fetch(`${url}/api/v1/sessions/workflow/complete`, {
    method: 'POST', headers: { 'X-Evolve-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: id, revision }),
  });
  const response = await complete();
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.status, 'completed');
  assert.equal(result.receipt.actor, 'evolve-studio');
  assert.equal(result.orchestration_revision, store.status(id).revision);
  const publication = result.asset_publication.openviking.publication;
  assert.equal(publication.state, 'published');
  const release = await loadRelease(f.client, f.project, publication.release_id);
  assert.equal(release.wiki.find(item => item.entry === page.entry)?.approval.id, page.id);
  const calls = (await server.inspect()).calls.length;
  const replay = await complete();
  assert.equal(replay.status, 200);
  const repeated = await replay.json();
  assert.equal(repeated.completion_id, result.completion_id);
  assert.deepEqual(repeated.receipt, result.receipt);
  assert.equal(repeated.orchestration_revision, result.orchestration_revision);
  assert.equal(repeated.asset_publication.replayed, true);
  assert.deepEqual(repeated.asset_publication.openviking.publication, publication);
  assert.equal((await server.inspect()).calls.length, calls);
  assert.deepEqual(readNativeCloseoutJobs(f.root, id).map(job => job.receipt_id), [result.completion_id]);
  assert.equal(f.open('after-studio', 'sample').openviking.release_id, publication.release_id);
});

test('Studio preserves local completion and returns a usable recovery fence on service failure', async t => {
  const id = 'studio-recovery';
  const { server, f, store, revision } = await ready(t, id);
  const studio = new PanelSessionService({ resolveWorkspace: () => f.root });
  await server.update({ unavailable: true });
  const exitCode = process.exitCode;
  const result = await studio.completeWorkflowSession(id, { revision });
  assert.equal(process.exitCode, exitCode);
  assert.equal(result.status, 'completed');
  assert.equal(result.asset_publication.state, 'failed');
  assert.equal(result.knowledge_backend.active, 'local');
  assert.equal(result.orchestration_revision, store.status(id).revision);
  const jobs = readNativeCloseoutJobs(f.root, id);
  await server.update({ unavailable: false });
  const calls = (await server.inspect()).calls.length;
  const retry = await studio.completeWorkflowSession(id, { revision });
  assert.equal(retry.completion_id, result.completion_id);
  assert.equal(retry.asset_publication.state, 'failed');
  assert.deepEqual(retry.recovery, result.recovery);
  assert.equal((await server.inspect()).calls.length, calls);
  const recovered = f.evolve(...result.recovery.slice(1));
  assert.equal(recovered.openviking.publication.state, 'no_change');
  assert.deepEqual(readNativeCloseoutJobs(f.root, id), jobs);
  assert.equal(f.open('after-recovery', 'sample').openviking.phase, 'ready');
});

test('Studio MCP waits for publication and returns the final revision', async t => {
  const id = 'studio-app';
  const { f, store, revision } = await ready(t, id);
  const app = createEvolveMcpServer({ root: f.root, globalRoot: f.env.HOME });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-studio', version: '1.0.0' });
  f.dispose(async () => { await client.close(); await app.close(); });
  await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
  const response = await client.callTool({ name: 'evolve_app_workflow_complete', arguments: { sessionId: id, revision } });
  assert.equal(response.isError, undefined, response.content[0].text);
  assert.equal(response.structuredContent.asset_publication.openviking.publication.state, 'no_change');
  assert.equal(response.structuredContent.orchestration_revision, store.status(id).revision);
  assert.equal(f.open('after-app', 'sample').openviking.phase, 'ready');
});

test('legacy Studio pending publication can be abandoned locally without losing work or replaying uploads', async t => {
  const id = 'legacy-studio';
  const { server, f, store, base, revision } = await ready(t, id);
  const local = approveWiki(new Wiki(f.root), 'entries/kept', 'Keep this approved change locally.');
  const file = join(f.root, 'wiki', local.entry + '.md');
  const page = readFileSync(file);
  const profile = readFileSync(join(f.root, '.evolve/openviking.json'));
  // Older Studio versions stopped at the local completion transaction.
  const completed = store.completeSession(id, { actor: 'evolve-studio', revision });
  const jobs = readNativeCloseoutJobs(f.root, id);
  const current = completed.orchestration_revision;
  assert.throws(() => f.open('blocked', 'sample'), error => {
    const message = String(error.stderr);
    assert.match(message, /OPENVIKING_ACTIVE_SESSION: legacy-studio .*pending.*evolve-studio/);
    assert.match(message, /openviking finish --session legacy-studio/);
    assert.ok(message.includes(`openviking abandon --session ${id} --actor operator --expected-orchestration-revision ${current} --confirm`));
    return true;
  });
  const before = (await server.inspect()).calls.length;
  const studio = new PanelSessionService({ resolveWorkspace: () => f.root });
  const replay = await studio.completeWorkflowSession(id, { revision });
  assert.equal(replay.completion_id, completed.completion_id);
  assert.equal(replay.asset_publication.state, 'pending');
  const abandon = (...args) => f.evolve('openviking', 'abandon', ...args);
  assert.throws(() => abandon(...f.fence(id)), /OPENVIKING_CONFIRM_REQUIRED/);
  assert.throws(() => abandon(...f.fence(id, revision), '--confirm'), /REVISION_CONFLICT/);
  assert.equal(store.status(id).openviking.publication.state, 'pending');
  const args = [...f.fence(id, current), '--confirm', '--request-id', 'keep-local'];
  const result = abandon(...args);
  assert.equal(result.openviking.publication.state, 'abandoned');
  assert.equal(result.orchestration_revision, current + 1);
  assert.deepEqual(abandon(...args), result);
  assert.equal(f.evolve('openviking', 'finish', ...f.fence(id)).openviking.publication.state, 'abandoned');
  assert.throws(() => store.recordAssetPublication(id, { state: 'running' }, { actor: 'late', revision: current + 1 }), /PUBLICATION_TERMINAL/);
  assert.equal((await server.inspect()).calls.length, before);
  assert.deepEqual(readNativeCloseoutJobs(f.root, id), jobs);
  assert.deepEqual(readFileSync(file), page);
  assert.deepEqual(readFileSync(join(f.root, '.evolve/openviking.json')), profile);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, base.head.release_id);
  assert.equal(f.open('after-abandon', 'sample').openviking.phase, 'ready');
});

test('abandon cannot interrupt running publication, including after a stale confirmation', async t => {
  const id = 'claimed';
  const { f, store, revision } = await ready(t, id);
  assert.throws(() => store.assertAssetSessionAvailable('other'), error => {
    assert.match(error.message, /OPENVIKING_ACTIVE_SESSION: claimed .*open, ready/);
    assert.match(error.message, /session get --session claimed/);
    assert.doesNotMatch(error.message, /abandon|openviking finish/);
    return true;
  });
  const pending = store.completeSession(id, { actor: 'evolve-studio', revision });
  const approved = f.fence(id, pending.orchestration_revision);
  const running = store.recordAssetPublication(id, { state: 'running' }, { actor: 'publisher', revision: pending.orchestration_revision });
  assert.throws(() => f.evolve('openviking', 'abandon', ...approved, '--confirm'), /REVISION_CONFLICT/);
  assert.throws(() => f.evolve('openviking', 'abandon', ...f.fence(id), '--confirm'), /OPENVIKING_PUBLICATION_NOT_PENDING/);
  assert.throws(() => store.assertAssetSessionAvailable('blocked'), error => {
    assert.match(error.message, /running.*evolve-studio/);
    assert.doesNotMatch(error.message, /abandon/);
    return true;
  });
  assert.equal(store.status(id).revision, running.orchestration_revision);
  // An interrupted job must be recoverable even when its saved state cannot be read.
  f.write(`.agent-memory/openviking/jobs/${id}/finish.json`, '{');
  const interrupted = f.fence(id);
  assert.throws(() => f.evolve('openviking', 'finish', ...interrupted), /OPENVIKING_FINISH_FAILED/);
  assert.equal(store.status(id).openviking.publication.state, 'failed');
  assert.throws(() => f.evolve('openviking', 'finish', ...interrupted), /REVISION_CONFLICT/);
  assert.equal(f.open('after-failure', 'sample').openviking.phase, 'ready');
});
