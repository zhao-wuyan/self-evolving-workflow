import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { protocol, projectFixture, seed, fakeAgy, completeSample, childModel, evolvedRelease, approveWiki, releaseFromProject } from './openviking-support.mjs';
import { downloadAsset, loadRelease, publishRelease, readProjectHead, sha256 } from '../dist/openviking/assets.js';
import { fileRecord, selectMemory } from '../dist/openviking/knowledge.js';
import { MemoryStore, defaultMemoryDbPath } from '../dist/memory.js';
import { Wiki } from '../dist/wiki.js';
import { createAssetCommit } from '../dist/openviking/git.js';
import { mergeProjectAssets } from '../dist/openviking/merge.js';
import { frozenKnowledgeHash } from '../dist/openviking/frozen.js';
import { verifySkillCommit } from '../dist/skill-replay.js';

test('remote Session retries bind one commit; the next Session receives the new validated release', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  f.write('evolution.json', JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0', targets: [] }));
  f.git('add', 'evolution.json'); f.git('commit', '-qm', '测试: 本机仅同步资产不触发演进');
  childModel(f, server);
  const first = await seed(f);
  f.open('pinned', 'sample');
  const attempt = f.next('pinned');
  assert.equal(attempt.skill_ref.commit, f.status('pinned').openviking.skill_commit);
  f.evolve('run', 'skill-read', attempt.run_id, '--session', 'pinned');
  f.evolve('run', 'cancel', attempt.run_id, ...f.fence('pinned'), '--expected-run-revision', '0', '--reason', 'Observed retry');
  const other = projectFixture(t, server, { id: f.project.project_id });
  const next = await evolvedRelease(other, first);
  const retry = f.next('pinned');
  assert.equal(retry.skill_ref.commit, attempt.skill_ref.commit);
  assert.doesNotMatch(f.evolve('run', 'skill-read', retry.run_id, '--session', 'pinned').markdown, /migration_approval/);
  f.finish('pinned', retry, 'Retry finished');
  assert.equal(f.sealSession('pinned').asset_publication.openviking.publication.state, 'no_change');
  const second = f.open('new-session', 'sample');
  assert.equal(second.openviking.release_id, next.head.release_id);
  const run = f.next('new-session');
  assert.match(f.evolve('run', 'skill-read', run.run_id, '--session', 'new-session').markdown, /migration_approval/);
});

test('completed Sessions survive model failure and finish recovers once without a zero-signal release', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const release = await seed(f);
  delete f.env.AGENT_MEMORY_LLM_BASE_URL; delete f.env.AGENT_MEMORY_LLM_MODEL;
  f.open('recovery', 'sample'); completeSample(f, 'recovery');
  assert.throws(() => f.sealSession('recovery'));
  assert.equal(f.status('recovery').status, 'completed');
  assert.equal(f.status('recovery').openviking.publication.state, 'failed');
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, release.head.release_id);
  childModel(f, server);
  const result = f.evolve('openviking', 'finish', ...f.fence('recovery'));
  assert.equal(result.openviking.publication.state, 'no_change');
  const before = (await server.inspect()).calls.filter(call => call.path === '/chat/completions').length;
  assert.equal(f.evolve('openviking', 'finish', ...f.fence('recovery')).openviking.publication.state, 'no_change');
  assert.equal((await server.inspect()).calls.filter(call => call.path === '/chat/completions').length, before);
});

test('automatic Session review drives business replay through the installed CLI boundary without local dependencies', async t => {
  const server = await protocol(t);
  await server.update({ model: 'generated' });
  const f = projectFixture(t, server, { driver: true }); childModel(f, server); fakeAgy(f);
  f.write('tools/scenarios.json', JSON.stringify([
    { id: 'approved', input: { build: '00123', migrationApproved: true }, baseline: true },
    { id: 'prior-fixed-case', input: { build: '00234', migrationApproved: true }, baseline: false },
  ]));
  f.git('add', 'tools/scenarios.json'); f.git('commit', '-qm', '测试: 旧复现用例已通过');
  const base = await seed(f);
  assert.equal(existsSync(join(f.root, 'dist')), false); assert.equal(existsSync(join(f.root, 'node_modules')), false);
  f.open('evolution', 'sample'); completeSample(f, 'evolution', 'Deployment failed: the migration approval check was omitted');
  const result = f.sealSession('evolution');
  assert.equal(result.asset_publication.openviking.publication.state, 'published');
  const release = await loadRelease(f.client, f.project, result.asset_publication.published_release);
  assert.equal(release.verification.kind, 'evolved'); assert.equal(release.verification.replay_ids.length, 1);
  assert.match(release.verification.validation_id, /^[a-f0-9]{64}$/);
  assert.notEqual(result.asset_publication.published_release, base.head.release_id);
  assert.match(f.git('show', 'HEAD:' + f.entry), /migration_approval/);
  const snapshot = join(f.root, '.agent-memory/openviking/jobs/evolution/knowledge');
  assert.equal(frozenKnowledgeHash(snapshot), readFileSync(join(snapshot, 'sha256'), 'utf8'));
  const job = readFileSync(join(f.root, '.agent-memory/openviking/jobs/evolution/finish.json'), 'utf8');
  const input = JSON.parse(job).scenario_inputs[f.entry];
  assert.ok(input.sources.some(source => source.startsWith('evolve:evolution#')));
  const scenarios = join(f.root, '.agent-memory/openviking/jobs/evolution', sha256(f.entry) + '-evolution', 'scenarios.json');
  const validated = JSON.parse(f.git('show', 'HEAD:tools/scenarios.json'));
  assert.equal(validated.length, 2);
  assert.equal(sha256(readFileSync(scenarios)), input.sha256);
  const proofPath = join(f.git('rev-parse', '--absolute-git-dir'), 'evolve-validations', release.verification.validation_id + '.json');
  const proof = JSON.parse(readFileSync(proofPath, 'utf8'));
  assert.equal(proof.targets[0].scenarios_sha256, input.sha256);
  assert.ok(proof.targets[0].observations.some(item => item.id.startsWith('repro-')));
  assert.equal((await server.inspect()).calls.filter(call => call.input?.messages?.[0]?.content.startsWith('Suggest data-only replay inputs')).length, 1);
});

test('Agy rejection, foreign evidence and post-apply runner failures never advance the remote pointer', async t => {
  for (const flag of ['FIXTURE_REJECT_DISCUSSION', 'FIXTURE_REJECT_CONFIRM', 'FIXTURE_BAD_SOURCE', 'FIXTURE_FAIL_AFTER_APPLY']) {
    await t.test(flag, async t => {
      const server = await protocol(t); await server.update({ model: 'signal' });
      const f = projectFixture(t, server, { driver: true }); childModel(f, server); fakeAgy(f); f.env[flag] = '1';
      const base = await seed(f); f.open('rejected', 'sample'); completeSample(f, 'rejected', 'Deployment failed at the missing migration gate');
      assert.throws(() => f.sealSession('rejected'));
      assert.equal(f.status('rejected').status, 'completed'); assert.equal(f.status('rejected').openviking.publication.state, 'failed');
      assert.equal((await readProjectHead(f.client, f.project)).head.release_id, base.head.release_id);
    });
  }
});

test('manual Skill resolution keeps remote Wiki, unshares and independent Skill files', async t => {
  const server = await protocol(t);
  const remote = projectFixture(t, server, { driver: true });
  const memory = new MemoryStore(defaultMemoryDbPath(remote.root));
  try { await memory.put({ id: 'withdrawn', content: 'No longer shared' }); }
  finally { memory.close(); }
  selectMemory(remote.root, 'withdrawn', 'share');
  const base = await seed(remote);
  const f = projectFixture(t, server, { driver: true, id: remote.project.project_id });
  childModel(f, server); fakeAgy(f);
  f.open('resolve', 'sample');
  completeSample(f, 'resolve', 'Deployment failed at the missing migration gate');
  const localPage = approveWiki(new Wiki(f.root), 'entries/local', 'Local rule');
  const remotePage = approveWiki(new Wiki(remote.root), 'entries/remote', 'Remote rule');
  selectMemory(remote.root, 'withdrawn', 'unshare');
  const note = 'skills/sample/remote.txt';
  remote.write(note, 'Independent remote change');
  remote.git('add', note); remote.git('commit', '-qm', '测试: 并发添加附件');
  const theirs = await evolvedRelease(remote, base, 'Verify migration_approval and the remote build before release.');
  await server.update({ model: 'signal' });
  assert.throws(() => f.sealSession('resolve'));
  assert.match(f.status('resolve').openviking.publication.error, /MERGE_CONFLICT: .*skills\/sample\/SKILL.md/);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, theirs.head.release_id);
  f.write(f.entry, f.git('show', 'HEAD:' + f.entry) + '\nManual resolution.\n');
  f.git('add', f.entry); f.git('commit', '-qm', '测试: 手动解决 Skill 冲突');
  const result = f.evolve('openviking', 'finish', ...f.fence('resolve'), '--candidate-commit', f.git('rev-parse', 'HEAD'));
  const merged = await loadRelease(f.client, f.project, result.published_release);
  assert.equal(merged.parent, theirs.head.release_id);
  assert.equal(merged.source_commit, f.git('rev-parse', 'HEAD'));
  assert.match(f.git('show', 'HEAD:' + f.entry), /Manual resolution/);
  assert.equal(f.git('show', 'HEAD:' + note), 'Independent remote change');
  assert.deepEqual(merged.memory, []);
  assert.ok(!merged.files.some(file => file.path.startsWith('memory/')));
  for (const page of [localPage, remotePage]) {
    const published = merged.wiki.find(item => item.entry === page.entry);
    assert.equal(published.approval.id, page.id);
    const body = await downloadAsset(f.client, f.project, merged.files.find(item => item.path === published.path));
    assert.equal(body.toString(), page.after);
  }
});

test('a Skill candidate cannot resolve a conflicting Wiki approval', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server); childModel(f, server);
  const base = await seed(f);
  f.open('wiki-conflict', 'sample'); completeSample(f, 'wiki-conflict');
  approveWiki(new Wiki(f.root), 'entries/same', 'Local decision');
  const remote = projectFixture(t, server, { id: f.project.project_id });
  approveWiki(new Wiki(remote.root), 'entries/same', 'Remote decision');
  const theirs = releaseFromProject(remote, base.head.release_id);
  const head = await publishRelease(f.client, f.project, theirs.manifest, theirs.bytes, (await readProjectHead(f.client, f.project)).raw);
  assert.throws(() => f.sealSession('wiki-conflict'));
  assert.throws(() => f.evolve('openviking', 'finish', ...f.fence('wiki-conflict'), '--candidate-commit', f.git('rev-parse', 'HEAD')),
    /OPENVIKING_MERGE_CONFLICT: .*entries\/same/);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, head.release_id);
});

test('Wiki-only closeout revalidates concurrent Skills through a second CAS attempt', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server); childModel(f, server);
  const base = await seed(f);
  f.open('wiki-merge', 'sample'); completeSample(f, 'wiki-merge');
  const page = approveWiki(new Wiki(f.root), 'entries/approved', 'Local rule');
  const remote = projectFixture(t, server, { id: f.project.project_id });
  await evolvedRelease(remote, base);
  const before = await readProjectHead(remote.client, remote.project);
  const remotePage = approveWiki(new Wiki(remote.root), 'entries/next', 'Concurrent remote rule');
  const note = 'skills/sample/concurrent.txt';
  remote.write(note, 'Published during the first CAS attempt');
  remote.git('add', note); remote.git('commit', '-qm', '测试: 发布并发 Skill 附件');
  const next = releaseFromProject(remote, before.head.release_id);
  const latest = await publishRelease(remote.client, remote.project, next.manifest, next.bytes, before.raw);
  const after = await readProjectHead(remote.client, remote.project);
  const pointer = remote.project.root_uri + '/current.json';
  await server.update({ files: { [pointer]: before.raw.toString('base64') }, concurrentPointer: { uri: pointer, body: after.raw.toString('base64') } });

  const result = f.sealSession('wiki-merge').asset_publication;
  const merged = await loadRelease(f.client, f.project, result.published_release);
  assert.equal(merged.parent, latest.release_id);
  assert.deepEqual(merged.wiki.map(item => item.approval.id).sort(), [page.id, remotePage.id].sort());
  assert.equal(f.git('show', 'HEAD:' + note), 'Published during the first CAS attempt');
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, result.published_release);
  assert.deepEqual(merged.verification.replay_ids, []);
  const proof = JSON.parse(readFileSync(join(f.git('rev-parse', '--absolute-git-dir'), 'evolve-validations', merged.verification.validation_id + '.json')));
  assert.equal(proof.commit, merged.source_commit);
  assert.equal(proof.targets[0].entry, f.entry);
  assert.equal(proof.targets[0].scenarios_sha256, sha256(readFileSync(join(f.root, 'tools/scenarios.json'))));
  assert.deepEqual(proof.targets[0].observations.map(item => item.passed), [true, true]);
  assert.ok(!(await server.inspect()).calls.some(call => call.input?.messages?.[0]?.content.startsWith('Suggest data-only replay inputs')));
});

test('failed concurrent replay leaves the pointer unchanged and retry rejects altered frozen cases', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server); childModel(f, server);
  const base = await seed(f);
  f.open('bad-merge', 'sample'); completeSample(f, 'bad-merge');
  approveWiki(new Wiki(f.root), 'entries/approved', 'Local rule');
  const remote = releaseFromProject(f, base.head.release_id);
  const path = 'skills/sample/remote.txt';
  const body = Buffer.from('Changed package still fails the migration case');
  remote.bytes.set(path, body); remote.manifest.files.push(fileRecord(path, body));
  const head = await publishRelease(f.client, f.project, remote.manifest, remote.bytes, (await readProjectHead(f.client, f.project)).raw);
  const local = f.git('rev-parse', 'HEAD');
  assert.throws(() => f.sealSession('bad-merge'));
  const cases = `.agent-memory/openviking/jobs/bad-merge/${sha256(f.entry)}-evolution/scenarios.json`;
  assert.equal(sha256(readFileSync(join(f.root, cases))), sha256(readFileSync(join(f.root, 'tools/scenarios.json'))));
  f.write(cases, '[]');
  assert.throws(() => f.evolve('openviking', 'finish', ...f.fence('bad-merge')), /OPENVIKING_REPLAY_INPUT_CHANGED/);
  assert.equal(f.git('rev-parse', 'HEAD'), local);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, head.release_id);
});

test('merged Skill trees are replayed on the frozen knowledge before their release can become current', async t => {
  const server = await protocol(t); const f = projectFixture(t, server); const base = await seed(f);
  const ours = await evolvedRelease(f, base);
  const theirs = structuredClone(ours.manifest); const theirBytes = new Map(ours.bytes);
  const path = 'skills/sample/concurrent.txt'; const body = Buffer.from('Independent machine release note.\n');
  theirs.files.push(fileRecord(path, body)); theirBytes.set(path, body);
  const merged = mergeProjectAssets(base.manifest, ours.manifest, theirs, base.bytes, ours.bytes, theirBytes, join(f.root, '.agent-memory/merge-validated'));
  const commit = createAssetCommit(f.root, ours.replay.candidate, merged.manifest.files, merged.bytes, [], '测试: 合并并发资产');
  const snapshot = join(f.root, '.agent-memory/fixed-input');
  const proof = verifySkillCommit(f.root, commit, [{ entry: f.entry, runner: 'tools/replay.mjs', scenarios: 'tools/scenarios.json' }], snapshot);
  assert.ok(proof.targets[0].observations.every(item => item.passed));
  assert.equal(proof.knowledge_sha256, frozenKnowledgeHash(snapshot));
  merged.manifest.source_commit = commit; merged.manifest.parent = ours.head.release_id;
  merged.manifest.verification.validation_id = proof.id;
  const result = await publishRelease(f.client, f.project, merged.manifest, merged.bytes, (await readProjectHead(f.client, f.project)).raw);
  assert.equal((await loadRelease(f.client, f.project, result.release_id)).verification.validation_id, proof.id);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, result.release_id);
});
