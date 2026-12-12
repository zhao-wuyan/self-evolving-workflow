import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli } from './evolve-workflow-support.mjs';
import { RM_RETRY_OPTIONS } from '../dist/common.js';
import { protocol, projectFixture, releaseFromProject, seed, completeSample, childModel, approveWiki } from './openviking-support.mjs';
import { validateProject } from '../dist/openviking/config.js';
import { loadRelease, manifestBytes, publishRelease, readProjectHead, sha256, validateManifest } from '../dist/openviking/assets.js';
import { cacheRelease, selectMemory, exportMemory, fileRecord } from '../dist/openviking/knowledge.js';
import { gitBytes, skillAssets } from '../dist/openviking/git.js';
import { mergeProjectAssets } from '../dist/openviking/merge.js';
import { freezeKnowledge, frozenKnowledgeHash } from '../dist/openviking/frozen.js';
import { MemoryStore, defaultMemoryDbPath } from '../dist/memory.js';
import { openKnowledgeSources } from '../dist/knowledge-sources.js';
import { createSearchServer } from '../dist/http.js';
import { Wiki } from '../dist/wiki.js';
import { appendRemoteReads } from '../dist/openviking/evidence.js';
import { applyWikiChange, proposeWikiChange } from '../dist/wiki-change.js';
import { KnowledgeReads } from '../dist/knowledge-reads.js';
import { search } from '../dist/search.js';

test('project identity, private roots and connection errors remain isolated and redacted', async t => {
  const server = await protocol(t);
  const a = projectFixture(t, server);
  const first = await seed(a);
  const b = projectFixture(t, server);
  const second = await seed(b);
  assert.notEqual(first.head.release_id, second.head.release_id);
  await assert.rejects(loadRelease(a.client, b.project, first.head.release_id), /NOT_FOUND/);
  await assert.rejects(readProjectHead(a.client, { ...a.project, account_id: 'different' }), /IDENTITY_MISMATCH/);
  assert.throws(() => validateProject({ ...a.project, root_uri: b.project.root_uri }), /ROOT_INVALID/);
  const calls = (await server.inspect()).calls;
  assert.ok(calls.every(call => Object.values(call.headers).every(value => value === undefined)));
  const profile = join(a.root, '.evolve', 'openviking.json');
  const config = join(a.root, '.agent-memory', 'ovcli.conf');
  writeFileSync(config, JSON.stringify({ url: server.url, api_key: 'wrong-private-key' }));
  assert.throws(() => a.evolve('openviking', 'status'), error => /UNAUTHENTICATED/.test(String(error.stderr)) && !/private-server-response|wrong-private-key/.test(String(error.stderr)));
  assert.equal(JSON.parse(readFileSync(profile)).project_id, a.project.project_id);
});

test('binary, executable, empty, CRLF/BOM and sidecar-named assets round-trip without committing user index', async t => {
  const server = await protocol(t);
  const a = projectFixture(t, server);
  const samples = new Map([
    ['skills/sample/icon.png', Buffer.from([137, 80, 78, 71, 13, 10, 0, 255, 1, 2])],
    ['skills/sample/empty', Buffer.alloc(0)], ['skills/sample/crlf.txt', Buffer.from('\uFEFFfirst\r\nsecond\r\n')],
    ['skills/sample/.abstract.md', Buffer.from('This is a package file, not a server summary.')],
    ['skills/sample/run.sh', Buffer.from('#!/bin/sh\nprintf ok\n')],
  ]);
  for (const [path, body] of samples) a.write(path, body);
  a.git('add', 'skills'); a.git('update-index', '--chmod=+x', 'skills/sample/run.sh'); a.git('commit', '-qm', '测试: 完整字节样本');
  const first = await seed(a);
  const b = projectFixture(t, server, { id: a.project.project_id });
  b.write('unrelated.txt', 'User staged content'); b.git('add', 'unrelated.txt');
  const before = b.git('rev-parse', 'HEAD');
  assert.throws(() => b.open('bytes', 'sample'), /STAGED_CHANGES/);
  assert.equal(b.status('bytes').openviking.phase, 'preparing');
  assert.equal(b.git('show', ':unrelated.txt'), 'User staged content');
  assert.equal(b.git('rev-parse', 'HEAD'), before);
  b.git('restore', '--staged', 'unrelated.txt');
  const ready = b.evolve('openviking', 'sync', ...b.fence('bytes'));
  assert.equal(ready.openviking.phase, 'ready');
  assert.equal(ready.openviking.release_id, first.head.release_id);
  for (const [path, body] of samples) assert.deepEqual(gitBytes(b.root, ['show', ready.openviking.skill_commit + ':' + path]), body);
  assert.match(b.git('ls-tree', ready.openviking.skill_commit, '--', 'skills/sample/run.sh'), /^100755 /);
  assert.equal(readFileSync(join(b.root, 'unrelated.txt'), 'utf8'), 'User staged content');
  assert.throws(() => b.git('show', ready.openviking.skill_commit + ':unrelated.txt'));
  const assets = skillAssets(b.root, ready.openviking.skill_commit);
  assert.deepEqual(assets.files.filter(file => first.manifest.files.some(expected => expected.path === file.path)), first.manifest.files);
});

test('sync preserves committed local Skill changes before and after the first materialization', async t => {
  const server = await protocol(t);
  for (const [prepared, deleted] of [[false, false], [true, false], [true, true]]) {
    const f = projectFixture(t, server);
    const release = await seed(f);
    if (prepared) {
      childModel(f, server);
      f.open('baseline', 'sample'); completeSample(f, 'baseline'); f.sealSession('baseline');
    }
    const body = readFileSync(join(f.root, f.entry), 'utf8') + '\nKeep the unpublished local approval rule.\n';
    if (deleted) f.git('rm', f.entry); else f.write(f.entry, body);
    f.git('add', 'skills'); f.git('commit', '-qm', '测试: 保留未发布的本地修改');
    const head = f.git('rev-parse', 'HEAD');
    assert.throws(() => f.open('local-change', 'sample'), /LOCAL_ASSET_CONFLICT/);
    assert.equal(f.git('rev-parse', 'HEAD'), head);
    if (deleted) assert.equal(existsSync(join(f.root, f.entry)), false);
    else assert.equal(readFileSync(join(f.root, f.entry), 'utf8'), body);
    assert.equal(f.status('local-change').openviking.phase, 'preparing');
    assert.equal((await readProjectHead(f.client, f.project)).head.release_id, release.head.release_id);
  }
});

test('first sync recognizes a released ancestor and removes its retired package files', async t => {
  const server = await protocol(t);
  const a = projectFixture(t, server);
  a.write('skills/sample/retired.txt', 'Previously published asset');
  a.git('add', 'skills'); a.git('commit', '-qm', '测试: 旧版完整包');
  const first = await seed(a);
  const b = projectFixture(t, server, { id: a.project.project_id });
  b.write('skills/sample/retired.txt', 'Previously published asset');
  b.git('add', 'skills'); b.git('commit', '-qm', '测试: 新机器保留旧版包');
  const body = readFileSync(join(a.root, a.entry), 'utf8') + '\nUse the current published approval rule.\n';
  a.write(a.entry, body); a.git('rm', 'skills/sample/retired.txt');
  a.git('add', 'skills'); a.git('commit', '-qm', '测试: 发布新版并移除旧文件');
  const next = releaseFromProject(a, first.head.release_id);
  const published = await publishRelease(a.client, a.project, next.manifest, next.bytes, (await readProjectHead(a.client, a.project)).raw);
  const ready = b.open('new-machine', 'sample');
  assert.equal(ready.openviking.release_id, published.release_id);
  assert.equal(readFileSync(join(b.root, b.entry), 'utf8'), body);
  assert.equal(existsSync(join(b.root, 'skills/sample/retired.txt')), false);
  assert.deepEqual(skillAssets(b.root, ready.openviking.skill_commit).files, next.manifest.files);
});

test('corrupt downloads, unsafe manifests and missing files cannot bind ready or advance Git/current', async t => {
  const server = await protocol(t);
  const a = projectFixture(t, server);
  const release = await seed(a);
  const b = projectFixture(t, server, { id: a.project.project_id });
  const file = release.manifest.files.find(file => file.path === a.entry);
  const uri = `${a.project.root_uri}/blobs/${file.sha256}.bin`;
  const before = b.git('rev-parse', 'HEAD');
  await server.update({ corrupt: { [uri]: Buffer.from('corrupt').toString('base64') } });
  assert.throws(() => b.open('corrupt', 'sample'), /HASH_MISMATCH/);
  assert.equal(b.git('rev-parse', 'HEAD'), before);
  assert.equal(b.status('corrupt').openviking.phase, 'preparing');
  const head = await readProjectHead(a.client, a.project);
  const unsafe = structuredClone(release.manifest);
  unsafe.files[0].path = 'skills/../../.git/config';
  assert.throws(() => validateManifest(unsafe, a.project), /path|ASSET_PATH/);
  const collision = structuredClone(release.manifest);
  collision.files.push({ ...collision.files[0], path: 'skills/SAMPLE/SKILL.md' });
  assert.throws(() => validateManifest(collision, a.project), /COLLISION/);
  await server.update({ corrupt: {}, missing: [uri] });
  assert.throws(() => b.evolve('openviking', 'sync', ...b.fence('corrupt')), /NOT_FOUND/);
  assert.equal(b.git('rev-parse', 'HEAD'), before);
  assert.deepEqual((await readProjectHead(a.client, a.project)).raw, head.raw);
  await server.update({ missing: [] });
  assert.equal(b.evolve('openviking', 'sync', ...b.fence('corrupt')).openviking.phase, 'ready');
});

test('single-pointer CAS has one winner and recognizes server commit after a lost response', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const base = await seed(f);
  const old = await readProjectHead(f.client, f.project);
  const ours = releaseFromProject(f, base.head.release_id);
  const theirs = releaseFromProject(f, base.head.release_id);
  const result = await Promise.allSettled([publishRelease(f.client, f.project, ours.manifest, ours.bytes, old.raw), publishRelease(f.client, f.project, theirs.manifest, theirs.bytes, old.raw)]);
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1);
  assert.match(result.find(item => item.status === 'rejected').reason.message, /PUBLICATION_CONFLICT/);
  const current = await readProjectHead(f.client, f.project);
  const next = releaseFromProject(f, current.head.release_id);
  await server.update({ dropPointer: true });
  const published = await publishRelease(f.client, f.project, next.manifest, next.bytes, current.raw);
  assert.equal(published.release_id, sha256(manifestBytes(next.manifest)));
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, published.release_id);
  assert.equal((await publishRelease(f.client, f.project, next.manifest, next.bytes, current.raw)).release_id, published.release_id);
});

test('CLI and HTTP read the same full Memory bytes and all repository-scoped constraints', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const wiki = new Wiki(f.root);
  for (let index = 0; index < 12; index++) approveWiki(wiki, `entries/constraint-${index}`, `Deployment rule ${index}`, { repositories: [f.project.project_id] });
  approveWiki(wiki, 'entries/other-repository', 'Not applicable here', { repositories: [randomUUID()] });
  const retired = approveWiki(wiki, 'entries/retired', 'Retired deployment rule');
  applyWikiChange(wiki, proposeWikiChange(wiki, { operation: 'retire', entry: retired.entry }, ['fixture:retire-approval']).id);
  approveWiki(wiki, 'entries/reference', 'Deployment reference text', { mode: 'reference' });
  f.git('add', 'wiki'); f.git('commit', '-qm', '测试: 已审批知识');
  const content = 'Deployment build 00123 uses Token-AbC_007.\n' + 'Exact source body. '.repeat(5000) + '\nEnd of original record.';
  const memory = new MemoryStore(defaultMemoryDbPath(f.root));
  const record = await memory.put({ id: 'original-memory', content, sourceMessageIds: ['source:actual-message-00123'], type: 'verified_fix', session: 'history-1' }); memory.close();
  selectMemory(f.root, record.id, 'share');
  const release = await seed(f);
  const reads = join(f.root, '.agent-memory', 'query-reads.json');
  const envelope = f.evolve('search', 'Deployment', '--mode', 'context', '--include-memory', '--limit', '1', '--reads', reads);
  assert.equal(envelope.constraints.length, 12);
  assert.ok(envelope.constraints.every(item => !/Retired|Not applicable/.test(item.content)));
  const found = f.evolve('kb', 'search', '00123', '--kind', 'episodic', '--reads', reads, '--verbose');
  assert.equal(found.results.length, 1);
  const id = found.results[0].id;
  assert.match(id, /^ov:[a-f0-9]{64}:/);
  assert.equal(found.results[0].version, record.version);
  const loaded = f.evolve('kb', 'get', id, '--kind', 'episodic', '--reads', reads, '--from-search', found.knowledge_reads.searches.at(-1).search_id);
  assert.equal(loaded.content, content); assert.deepEqual(loaded.sourceMessageIds, record.sourceMessageIds);
  assert.equal(loaded.openviking_reads[0].content_sha256, sha256(content));
  assert.equal(loaded.openviking_reads[0].via, 'cache');
  const picked = f.evolve('kb', 'get', '--pick', '1', '--kind', 'episodic', '--reads', reads);
  assert.equal(picked.content, content);
  assert.ok(picked.openviking_reads.some(item => item.record_id === id && item.content_sha256 === sha256(content)));
  const batch = f.evolve('kb', 'get', `${found.search_id}:1`, id, '--kind', 'episodic', '--reads', reads);
  assert.deepEqual(batch.results.map(item => item.content), [content, content]);
  const priorRemoteReads = JSON.parse(readFileSync(reads + '.openviking.json')).reads.length;
  const compact = f.run(process.execPath, [cli,
    'kb', 'get', id, '--kind', 'episodic', '--reads', reads, '--format', 'compact']);
  assert.ok(compact.includes('End of original record.'));
  const compactRemoteReads = JSON.parse(readFileSync(reads + '.openviking.json')).reads;
  assert.equal(compactRemoteReads.length, priorRemoteReads + 1);
  assert.equal(compactRemoteReads.at(-1).record_id, id);
  const sources = await openKnowledgeSources(f.root, { includeMemory: true });
  const http = createSearchServer(sources);
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => { http.close(); sources.memory?.close?.(); });
  const httpResult = await (await fetch(`http://127.0.0.1:${http.address().port}/search?q=00123&scope=memory`)).json();
  assert.equal(httpResult.memory.results[0].content, content);
  const httpContext = await (await fetch(`http://127.0.0.1:${http.address().port}/context?q=Deployment&limit=1`)).json();
  assert.equal(httpContext.constraints.length, 12);
  const cliReads = join(f.root, '.agent-memory', 'run-reads.json');
  const cliFound = f.evolve('kb', 'search', 'Deployment', '--kind', 'episodic', '--reads', cliReads, '--verbose');
  const cliLoaded = f.evolve('kb', 'get', id, '--kind', 'episodic', '--reads', cliReads,
    '--from-search', cliFound.knowledge_reads.searches.at(-1).search_id);
  assert.equal(cliLoaded.content, content);
  assert.ok(cliLoaded.openviking_reads.some(item => item.record_id === id && item.content_sha256 === sha256(content)));
  const cliContext = f.evolve('search', 'Deployment', '--mode', 'context', '--limit', '1');
  assert.equal(cliContext.constraints.length, 12);
  assert.ok((await server.inspect()).calls.filter(call => call.path === '/api/v1/search/find').every(call => call.input.target_uri === `${f.project.root_uri}/releases/${release.head.release_id}/memory`));
});

test('Memory sharing freezes approval, unshare keeps a tombstone and index failure cannot publish', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const local = new MemoryStore(defaultMemoryDbPath(f.root));
  f.dispose(() => local.close());
  await local.put({ id: 'm', content: 'Deployment code 00123' }); selectMemory(f.root, 'm', 'share');
  const first = await seed(f);
  await local.put({ id: 'm', content: 'Deployment changed 00456' });
  assert.throws(() => exportMemory(f.root, first.manifest), /APPROVAL_CHANGED/);
  selectMemory(f.root, 'm', 'share');
  const next = releaseFromProject(f, first.head.release_id);
  await server.update({ queueError: true });
  await assert.rejects(publishRelease(f.client, f.project, next.manifest, next.bytes, (await readProjectHead(f.client, f.project)).raw), /BATCH_INCOMPLETE/);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, first.head.release_id);
  await server.update({ queueError: false });
  const published = await publishRelease(f.client, f.project, next.manifest, next.bytes, (await readProjectHead(f.client, f.project)).raw);
  const oldId = `ov:${first.head.release_id}:${Buffer.from('m').toString('base64url')}`;
  assert.equal(f.evolve('kb', 'get', oldId, '--kind', 'episodic').content, 'Deployment code 00123');
  selectMemory(f.root, 'm', 'unshare');
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, '.agent-memory/openviking/share.json'))).changes.m, { operation: 'unshare' });
  assert.equal(exportMemory(f.root, next.manifest).memory.length, 0);
  assert.notEqual(published.release_id, first.head.release_id);
});

test('three-way merge combines nonoverlapping text and rejects binary or deletion conflicts before publication', async t => {
  const server = await protocol(t); const f = projectFixture(t, server); const base = releaseFromProject(f);
  const path = 'skills/sample/notes.txt'; const body = Buffer.from('one\ntwo\nthree\nfour\nfive\nsix\n');
  base.bytes.set(path, body); base.manifest.files.push(fileRecord(path, body));
  const ours = structuredClone(base.manifest); const theirs = structuredClone(base.manifest);
  const ourBytes = new Map(base.bytes), theirBytes = new Map(base.bytes);
  ourBytes.set(path, Buffer.from('ONE\ntwo\nthree\nfour\nfive\nsix\n')); theirBytes.set(path, Buffer.from('one\ntwo\nthree\nfour\nfive\nSIX\n'));
  ours.files = ours.files.map(file => file.path === path ? fileRecord(path, ourBytes.get(path)) : file);
  theirs.files = theirs.files.map(file => file.path === path ? fileRecord(path, theirBytes.get(path)) : file);
  const merged = mergeProjectAssets(base.manifest, ours, theirs, base.bytes, ourBytes, theirBytes, join(f.root, '.agent-memory/merge-ok'));
  assert.equal(merged.bytes.get(path).toString(), 'ONE\ntwo\nthree\nfour\nfive\nSIX\n');
  ourBytes.set(path, Buffer.from([0, 1])); theirBytes.set(path, Buffer.from([0, 2]));
  ours.files = ours.files.map(file => file.path === path ? fileRecord(path, ourBytes.get(path)) : file);
  theirs.files = theirs.files.map(file => file.path === path ? fileRecord(path, theirBytes.get(path)) : file);
  assert.throws(() => mergeProjectAssets(base.manifest, ours, theirs, base.bytes, ourBytes, theirBytes, join(f.root, '.agent-memory/merge-binary')), /MERGE_CONFLICT/);
  ours.files = ours.files.filter(file => file.path !== path);
  assert.throws(() => mergeProjectAssets(base.manifest, ours, theirs, base.bytes, ourBytes, theirBytes, join(f.root, '.agent-memory/merge-delete')), /MERGE_CONFLICT/);
  assert.ok(existsSync(join(f.root, '.agent-memory/merge-delete/conflicts.json')));
});

test('configuration can unplug OpenViking; outages fall back visibly without bypassing pinned IDs or integrity errors', async t => {
  const server = await protocol(t); const f = projectFixture(t, server); const release = await seed(f);
  const local = new MemoryStore(defaultMemoryDbPath(f.root)); await local.put({ id: 'local-only', content: 'Local deployment guidance' }); local.close();
  f.evolve('openviking', 'config', '--enabled', 'false');
  await server.update({ unavailable: true });
  assert.equal(f.evolve('openviking', 'status').backend, 'local');
  assert.equal(f.evolve('kb', 'search', 'deployment', '--kind', 'episodic').results[0].id, 'local-only');
  const disabled = f.open('disabled', 'sample'); assert.equal(disabled.openviking, undefined);
  f.evolve('openviking', 'config', '--enabled', 'true', '--failure-policy', 'local');
  const fallback = f.evolve('search', 'deployment', '--mode', 'context', '--include-memory');
  assert.equal(fallback.knowledge_backend.active, 'local'); assert.match(fallback.knowledge_backend.fallback_reason, /503|UNKNOWN/);
  assert.equal(f.open('offline', 'sample').knowledge_backend.active, 'local');
  const id = `ov:${release.head.release_id}:${Buffer.from('local-only').toString('base64url')}`;
  assert.throws(() => f.evolve('kb', 'get', id, '--kind', 'episodic'));
  f.evolve('openviking', 'config', '--failure-policy', 'fail');
  assert.throws(() => f.evolve('search', 'deployment', '--mode', 'context', '--include-memory'), /503/);
});

test('a pinned OpenViking binding fails closed when its project descriptor disappears', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  await seed(f);
  f.open('pinned-binding', 'sample');
  const trace = join(f.root, '.agent-memory', 'binding-reads.json');
  f.evolve('kb', 'search', 'deployment', '--kind', 'episodic', '--reads', trace);
  const projectFile = join(f.root, '.evolve', 'openviking.json');
  rmSync(projectFile);
  await assert.rejects(openKnowledgeSources(f.root, { session: 'pinned-binding', includeMemory: true }), /OPENVIKING_PROJECT_REQUIRED/);
  await assert.rejects(openKnowledgeSources(f.root, { traceFile: trace, includeMemory: true }), /OPENVIKING_PROJECT_REQUIRED/);
  assert.equal((await openKnowledgeSources(f.root, { includeMemory: false })).backend.active, 'local');
});

test('partial remote search fallback reports only final local results and keeps prior read evidence', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const store = new MemoryStore(defaultMemoryDbPath(f.root));
  await store.put({ id: 'remote-first', content: 'Deployment record 00123 00555' });
  await store.put({ id: 'remote-second', content: 'Deployment record 00456 00555' });
  await store.put({ id: 'local-only', content: 'Deployment local guidance 00555' });
  store.close();
  selectMemory(f.root, 'remote-first', 'share');
  selectMemory(f.root, 'remote-second', 'share');
  const release = await seed(f);
  const session = 'partial-reads';
  f.open(session, 'sample');
  const run = f.next(session);
  f.evolve('run', 'skill-read', run.run_id, '--session', session);
  const sources = await openKnowledgeSources(f.root, { session, includeMemory: true });
  f.dispose(() => sources.memory.close());
  const firstId = `ov:${release.head.release_id}:${Buffer.from('remote-first').toString('base64url')}`;
  const reads = new KnowledgeReads();
  const lookup = query => search(sources, query, { scope: 'memory', knowledgeReads: reads });
  // 只有第一条命中已缓存。断线后精确搜索先命中缓存，再因第二条下载失败回退。
  assert.equal((await lookup('00123')).memory.results[0].id, firstId);
  await server.update({ unavailable: true });
  const [fallback, concurrent] = await Promise.all([lookup('00555'), sources.memory.get(firstId, { knowledgeReads: reads })]);
  assert.equal(concurrent.id, firstId);
  assert.equal(sources.backend.active, 'local');
  const ids = fallback.memory.results.map(item => item.id);
  assert.ok(ids.includes('local-only'));
  assert.ok(ids.every(id => !id.startsWith('ov:')));
  const receipt = reads.toJSON();
  assert.deepEqual(receipt.searches.at(-1).returned_ids, ids);
  const evidence = sources.memory.drainRemoteReads();
  assert.deepEqual(evidence.map(item => [item.record_id, item.via]), [[firstId, 'network'], [firstId, 'cache']]);
  const trace = join(run.run_dir, 'knowledge-reads.json');
  appendRemoteReads(trace + '.openviking.json', f.project.project_id, release.head.release_id, evidence);
  writeFileSync(trace, JSON.stringify(receipt));
  f.finish(session, run, 'Partial search fell back to local Memory');
  assert.equal(f.status(session).runs.at(-1).status, 'sealed');
});

test('frozen Memory rejects writes before calling a model and retains identical logical bytes', async t => {
  const server = await protocol(t); const f = projectFixture(t, server); const release = await seed(f);
  const cache = await cacheRelease(f.root, f.client, f.project, release.head.release_id, release.manifest);
  const snapshot = await freezeKnowledge(join(f.root, '.agent-memory/frozen'), cache, f.client, f.project, release.manifest);
  const reader = new MemoryStore(join(snapshot.path, 'memory.db'), { readOnly: true });
  await assert.rejects(reader.put({ id: 'forbidden', content: 'must not persist' }), /read-only/);
  let called = false;
  await assert.rejects(reader.extract([{ id: 'm', role: 'user', timestamp: 1, content: 'message' }], { session: 's', llm: { chat: async () => { called = true; return '[]'; } } }), /read-only/);
  assert.equal(called, false); reader.close();
  assert.equal(frozenKnowledgeHash(snapshot.path), snapshot.hash);
  f.env.EVOLVE_KNOWLEDGE_SNAPSHOT = snapshot.path; f.env.AGENT_MEMORY_DB = join(snapshot.path, 'memory.db');
  assert.throws(() => f.evolve('kb', 'add', 'must not persist', '--kind', 'episodic'), /read-only/);
  assert.equal(frozenKnowledgeHash(snapshot.path), snapshot.hash);
});

test('unplugging a pinned Session uses verified cache and local Memory without any new HTTP request', async t => {
  const server = await protocol(t); const f = projectFixture(t, server);
  approveWiki(new Wiki(f.root), 'entries/pinned-rule', 'Pinned deployment rule', { repositories: [f.project.project_id] });
  const store = new MemoryStore(defaultMemoryDbPath(f.root));
  await store.put({ id: 'remote', content: 'Remote deployment record 00123' });
  await store.put({ id: 'local', content: 'Local deployment fallback guidance' }); store.close();
  selectMemory(f.root, 'remote', 'share'); const release = await seed(f);
  f.open('unplugged', 'sample');
  const id = `ov:${release.head.release_id}:${Buffer.from('remote').toString('base64url')}`;
  assert.equal(f.evolve('kb', 'get', id, '--kind', 'episodic', '--workflow-session', 'unplugged').content, 'Remote deployment record 00123');
  f.evolve('openviking', 'config', '--enabled', 'false'); await server.update({ unavailable: true });
  const before = (await server.inspect()).calls.length;
  assert.equal(f.evolve('kb', 'get', id, '--kind', 'episodic', '--workflow-session', 'unplugged').content, 'Remote deployment record 00123');
  assert.equal(f.evolve('search', 'deployment', '--mode', 'context', '--session', 'unplugged').constraints[0].content.trim(), 'Pinned deployment rule');
  const fallback = f.evolve('kb', 'search', 'deployment', '--kind', 'episodic', '--workflow-session', 'unplugged');
  assert.equal(fallback.knowledge_backend.active, 'local'); assert.match(fallback.knowledge_backend.fallback_reason, /DISABLED/);
  assert.ok(fallback.results.some(item => item.id === 'local'));
  assert.equal((await server.inspect()).calls.length, before);
});

test('frozen readers retain composite IDs and original versions after a newer remote knowledge release', async t => {
  const server = await protocol(t); const f = projectFixture(t, server);
  const local = new MemoryStore(defaultMemoryDbPath(f.root)); f.dispose(() => local.close());
  await local.put({ id: 'versioned', content: 'Original deployment version 00123' });
  const record = await local.put({ id: 'versioned', content: 'Approved deployment version 00123', sourceMessageIds: ['source:reviewed-message-00123'] });
  selectMemory(f.root, 'versioned', 'share'); const first = await seed(f);
  const cache = await cacheRelease(f.root, f.client, f.project, first.head.release_id, first.manifest);
  const snapshot = await freezeKnowledge(join(f.root, '.agent-memory/metadata-frozen'), cache, f.client, f.project, first.manifest);
  await local.put({ id: 'versioned', content: 'Later deployment version 00456' }); selectMemory(f.root, 'versioned', 'share');
  const second = releaseFromProject(f, first.head.release_id);
  await publishRelease(f.client, f.project, second.manifest, second.bytes, (await readProjectHead(f.client, f.project)).raw);
  f.env.EVOLVE_KNOWLEDGE_SNAPSHOT = snapshot.path; f.env.AGENT_MEMORY_DB = join(snapshot.path, 'memory.db');
  const id = `ov:${first.head.release_id}:${Buffer.from('versioned').toString('base64url')}`;
  const loaded = f.evolve('kb', 'get', id, '--kind', 'episodic');
  assert.equal(loaded.content, record.content);
  assert.equal(loaded.version, record.version);
  assert.deepEqual(loaded.sources, record.sourceMessageIds);
  assert.equal(f.evolve('kb', 'search', '00123', '--kind', 'episodic').results[0].id, id);
  assert.equal(frozenKnowledgeHash(snapshot.path), snapshot.hash);
});

test('cacheRelease retries transient Windows lock errors and preserves the original error if cleanup fails', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server);
  const release = await seed(f);

  // 1) Transient EBUSY/EPERM on rename retries and succeeds; finally passes RM_RETRY_OPTIONS.
  const slept = [];
  const rmCalls = [];
  let renameAttempts = 0;
  const cached = await cacheRelease(
    f.root,
    f.client,
    f.project,
    release.head.release_id,
    release.manifest,
    'all',
    {
      renameOptions: {
        platform: 'win32',
        delaysMs: [5, 10, 20],
        sleep: ms => slept.push(ms),
        rename(from, to) {
          renameAttempts += 1;
          if (renameAttempts === 1) throw Object.assign(new Error('transient EBUSY'), { code: 'EBUSY' });
          if (renameAttempts === 2) throw Object.assign(new Error('transient EPERM'), { code: 'EPERM' });
          renameSync(from, to);
        },
      },
      rm(path, options) {
        rmCalls.push({ path, options });
        rmSync(path, options);
      },
    },
  );
  assert.equal(renameAttempts, 3);
  assert.deepEqual(slept, [5, 10]);
  assert.equal(existsSync(join(cached, 'manifest.json')), true);
  assert.equal(rmCalls.length, 1);
  assert.deepEqual(rmCalls[0].options, { recursive: true, force: true, ...RM_RETRY_OPTIONS });

  // 2) Exhausted rename error is preserved even when finally cleanup also throws EBUSY.
  const f2 = projectFixture(t, server);
  const release2 = await seed(f2);
  let cleanupPath;
  const cleanupCalls = [];
  await assert.rejects(
    cacheRelease(
      f2.root,
      f2.client,
      f2.project,
      release2.head.release_id,
      release2.manifest,
      'all',
      {
        renameOptions: {
          platform: 'win32',
          delaysMs: [5],
          sleep: () => {},
          rename() {
            throw Object.assign(new Error('original rename EBUSY'), { code: 'EBUSY' });
          },
        },
        rm(path, options) {
          cleanupPath = path;
          cleanupCalls.push(options);
          throw Object.assign(new Error('cleanup EBUSY should not mask original'), { code: 'EBUSY' });
        },
      },
    ),
    /original rename EBUSY/,
  );
  assert.equal(cleanupCalls.length, 1);
  assert.deepEqual(cleanupCalls[0], { recursive: true, force: true, ...RM_RETRY_OPTIONS });
  if (cleanupPath) rmSync(cleanupPath, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
});
