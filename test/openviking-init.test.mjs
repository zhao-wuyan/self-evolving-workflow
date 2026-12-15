import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { protocol, projectFixture, seed, completeSample, approveWiki } from './openviking-support.mjs';
import { readPolicy, validateEvolutionPolicy } from '../dist/openviking/config.js';
import { prepareEvolutionScenarios } from '../dist/openviking/evolution-scenarios.js';
import { loadRelease, readProjectHead } from '../dist/openviking/assets.js';
import { cacheRelease, selectMemory } from '../dist/openviking/knowledge.js';
import { initializeProject } from '../dist/openviking/lifecycle.js';
import { installSkills, installStatus } from '../dist/workflow-install.js';
import { freezeKnowledge } from '../dist/openviking/frozen.js';
import { MemoryStore, defaultMemoryDbPath } from '../dist/memory.js';
import { Wiki } from '../dist/wiki.js';

test('init commits profile, bundled Skills, and local .evolve/agents into .evolve by default without uploading Agents', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false });
  f.write('user-note.txt', 'Unrelated user work');
  const initialized = f.evolve('--root', f.root, 'openviking', 'init', '--policy', 'evolution.json', '--project-id', f.project.project_id);
  assert.equal(initialized.project.project_id, f.project.project_id);
  assert.equal(initialized.project.enabled, true);
  assert.equal(initialized.project.failure_policy, 'local');
  assert.equal(initialized.skills_root, '.evolve/skills');
  assert.equal(initialized.agents_root, '.evolve/agents');
  assert.throws(() => f.git('show', 'HEAD:user-note.txt'));
  assert.equal(readFileSync(join(f.root, 'user-note.txt'), 'utf8'), 'Unrelated user work');
  assert.equal(existsSync(join(f.root, '.evolve/agents/workflow-executor.md')), true);
  assert.equal(existsSync(join(f.root, '.agents/skills')), false);
  assert.equal(existsSync(join(f.root, '.omp/agent/agents')), false);
  assert.equal(existsSync(join(f.root, 'AGENTS.md')), false);
  const manifest = await loadRelease(f.client, f.project, initialized.head.release_id);
  assert.equal(manifest.verification.kind, 'bootstrap');
  assert.deepEqual(manifest.verification.replay_ids, []);
  assert.ok(manifest.files.some(file => file.path === '.evolve/skills/workflow-evolve/scripts/evolve-loop.mjs'));
  assert.equal(manifest.files.some(file => file.path.startsWith('.evolve/agents/')), false);
  assert.match(f.git('ls-tree', '-r', '--name-only', 'HEAD', '--', '.evolve/agents'), /\.evolve\/agents\/workflow-executor\.md/);
  assert.equal(f.evolve('openviking', 'init', '--policy', 'evolution.json').head.release_id, initialized.head.release_id);
  assert.equal(f.evolve('openviking', 'config', '--enabled', 'false').backend, 'local');
});

test('a preparing remote Session can repair its pending Skill through the fenced CLI before binding', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { minimalSkills: true });
  f.write('evolution.json', JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0', targets: [] }));
  f.git('add', 'evolution.json'); f.git('commit', '-qm', '测试: 仅同步资产');
  const base = await seed(f);

  assert.throws(() => f.open('repair-chain', 'missing-skill'), /Workflow package is unavailable/);
  const pending = f.status('repair-chain');
  assert.equal(pending.openviking.phase, 'preparing');
  assert.throws(() => f.evolve('openviking', 'sync', '--refresh', ...f.fence('repair-chain')), /REFRESH_NOT_ALLOWED/);
  assert.throws(() => f.open('blocked-by-unrepaired-chain', 'sample'), error => {
    const message = String(error.stderr);
    assert.match(message, /OPENVIKING_ACTIVE_SESSION: repair-chain .*open, preparing/);
    assert.ok(message.includes(`openviking sync --session repair-chain --actor operator --expected-orchestration-revision ${pending.orchestration_revision}`));
    assert.doesNotMatch(message, /abandon|openviking finish/);
    return true;
  });
  assert.throws(() => f.next('repair-chain'), /OPENVIKING_ASSETS_NOT_READY/);

  const repaired = f.evolve('session', 'step', 'update', ...f.fence('repair-chain', pending.orchestration_revision),
    '--step-id', pending.steps[0].id, '--command', 'sample');
  assert.equal(f.status('repair-chain').steps[0].command, 'sample');
  assert.throws(() => f.next('repair-chain'), /OPENVIKING_ASSETS_NOT_READY/);
  const ready = f.evolve('openviking', 'sync', ...f.fence('repair-chain', repaired.orchestration_revision));
  assert.equal(ready.openviking.phase, 'ready');
  assert.equal(ready.openviking.release_id, base.head.release_id);
  const run = completeSample(f, 'repair-chain');
  assert.equal(run.skill_ref.skill_id, 'sample');
  assert.equal(run.skill_ref.commit, ready.openviking.skill_commit);
  f.sealSession('repair-chain');
  assert.equal(f.open('after-repair', 'sample').openviking.phase, 'ready');
});

test('init reuses a single existing managed Skill root, rejects multiple roots, and optionally updates AGENTS.md', async t => {
  const server = await protocol(t);
  // 1. 已提交单宿主插件目录时直接复用，不额外装第二套 Skills。
  const pluginFixture = projectFixture(t, server, { profile: false });
  pluginFixture.evolve('skill', 'install', '--plugin', '--scope', 'project', '--host', 'agy', '--yes');
  pluginFixture.git('add', '.agents'); pluginFixture.git('commit', '-qm', '测试: 提交单宿主 AGY 插件');
  const pluginInit = pluginFixture.evolve('--root', pluginFixture.root, 'openviking', 'init', '--project-id', pluginFixture.project.project_id, '--instructions');
  assert.equal(pluginInit.skills_root, '.agents/plugins/self-evolving-workflow/skills');
  assert.equal(existsSync(join(pluginFixture.root, '.agents/skills')), false);
  assert.equal(pluginInit.instructions.status, 'updated');
  assert.match(readFileSync(join(pluginFixture.root, 'AGENTS.md'), 'utf8'), /\.agents\/plugins\/self-evolving-workflow\/skills\//);
  const pluginManifest = await loadRelease(pluginFixture.client, pluginFixture.project, pluginInit.head.release_id);
  assert.ok(pluginManifest.files.some(file => file.path === '.agents/plugins/self-evolving-workflow/skills/ew-orchestrate/SKILL.md'));

  // 2. 同时存在多套随包工作流目录（如 --plugin --host all）时拒绝初始化，避免重复上传。
  const multiFixture = projectFixture(t, server, { profile: false });
  multiFixture.evolve('skill', 'install', '--plugin', '--scope', 'project', '--host', 'all', '--yes');
  multiFixture.git('add', '.agents', '.codex', '.claude', 'AGENTS.md', 'CLAUDE.md');
  multiFixture.git('commit', '-qm', '测试: 提交多宿主插件');
  await assert.rejects(initializeProject(multiFixture.root, undefined, multiFixture.project.project_id), /MULTIPLE_SKILL_ROOTS/);
  const selected = '.agents/plugins/self-evolving-workflow/skills';
  const scoped = multiFixture.evolve('openviking', 'init', '--project-id', multiFixture.project.project_id, '--skills-root', selected);
  const scopedRelease = await loadRelease(multiFixture.client, multiFixture.project, scoped.head.release_id);
  assert.ok(scopedRelease.files.some(file => file.path === selected + '/ew-orchestrate/SKILL.md'));
  assert.ok(scopedRelease.files.every(file => file.path.startsWith(selected + '/')));

  // 3. 已有 .omp/skills 时默认自动复用，传不同 --host 时报错拦截。
  const reuseFixture = projectFixture(t, server, { profile: false });
  installSkills(reuseFixture.root, ['ew-knowledge'], 'omp');
  reuseFixture.git('add', '.omp/skills'); reuseFixture.git('commit', '-qm', '测试: 提交已有 .omp/skills');
  await assert.rejects(initializeProject(reuseFixture.root, undefined, reuseFixture.project.project_id, undefined, 'agy'), /MULTIPLE_SKILL_ROOTS/);
  const reused = await initializeProject(reuseFixture.root, undefined, reuseFixture.project.project_id);
  assert.equal(reused.skills_root, '.omp/skills');
  assert.equal(existsSync(join(reuseFixture.root, '.agents/skills')), false);
  assert.equal(existsSync(join(reuseFixture.root, '.omp/skills/ew-orchestrate/SKILL.md')), true);
});

test('init recovers installer-owned untracked Skills while preserving local edits and the index', async t => {
  const server = await protocol(t);
  for (const [installHost, initTarget] of [['evolve', 'evolve'], ['agy', 'agy'], ['omp', 'omp'], [undefined, 'generic']]) {
    const f = projectFixture(t, server, { profile: false });
    const installed = installSkills(f.root, ['ew-knowledge'], installHost, initTarget === 'generic' ? { useProjectRoot: true } : {});
    // 覆盖包已落盘、安装清单尚未写入就中断的情况。
    if (installHost === 'omp') rmSync(installed.manifest_path);
    const path = installHost === 'evolve' ? '.evolve/skills/ew-knowledge/SKILL.md'
      : installHost === 'omp' ? '.omp/skills/ew-knowledge/SKILL.md'
        : installHost === 'agy' ? '.agents/skills/ew-knowledge/SKILL.md' : 'skills/ew-knowledge/SKILL.md';
    const agentsHost = installHost === 'evolve' ? undefined : installHost;
    const body = readFileSync(join(f.root, path), 'utf8');
    const before = f.git('rev-parse', 'HEAD');
    f.write(path, body + '\nUser modification.\n');
    await assert.rejects(initializeProject(f.root, undefined, f.project.project_id, agentsHost, initTarget), /MANAGED_DIRTY/);
    assert.equal(readFileSync(join(f.root, path), 'utf8'), body + '\nUser modification.\n');
    assert.equal(f.git('rev-parse', 'HEAD'), before);
    f.write(path, body);
    f.write('skills/unknown/SKILL.md', 'User-owned untracked Skill.\n');
    await assert.rejects(initializeProject(f.root, undefined, f.project.project_id, agentsHost, initTarget), /MANAGED_DIRTY/);
    assert.equal(readFileSync(join(f.root, 'skills/unknown/SKILL.md'), 'utf8'), 'User-owned untracked Skill.\n');
    rmSync(join(f.root, 'skills/unknown'), { recursive: true });
    f.write('user-note.txt', 'Unrelated staged work'); f.git('add', 'user-note.txt');
    await assert.rejects(initializeProject(f.root, undefined, f.project.project_id, agentsHost, initTarget), /STAGED_CHANGES/);
    assert.equal(f.git('show', ':user-note.txt'), 'Unrelated staged work');
    f.git('restore', '--staged', 'user-note.txt');
    const initialized = await initializeProject(f.root, undefined, f.project.project_id, agentsHost, initTarget);
    assert.equal(f.git('show', 'HEAD:' + path), body.trimEnd());
    assert.equal(readFileSync(join(f.root, path), 'utf8'), body);
    assert.equal(f.git('status', '--porcelain', '--', installed.skills_dir), '');
    assert.equal(readFileSync(join(f.root, 'user-note.txt'), 'utf8'), 'Unrelated staged work');
    const manifest = await loadRelease(f.client, f.project, initialized.head.release_id);
    assert.ok(manifest.files.some(file => file.path === path));
    assert.equal((await initializeProject(f.root, undefined, f.project.project_id, agentsHost, initTarget)).head.release_id, initialized.head.release_id);
  }
});

test('init installs host Agents without moving Skills or publishing Agent definitions', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false, minimalSkills: true });
  if (existsSync(join(f.root, 'agents'))) { f.git('rm', '-r', 'agents'); f.git('commit', '-qm', '测试: 不预置通用 Agent'); }
  f.write('.claude/agents/workflow-reviewer.md', 'User customized Agent definition.\n');
  const initialized = await initializeProject(f.root, undefined, f.project.project_id, 'claude', 'generic');
  assert.equal(existsSync(join(f.root, 'agents')), false);
  assert.equal(existsSync(join(f.root, '.claude/agents/workflow-executor.md')), true);
  assert.equal(existsSync(join(f.root, '.claude/skills')), false);
  assert.equal(readFileSync(join(f.root, '.claude/agents/workflow-reviewer.md'), 'utf8'), 'User customized Agent definition.\n');
  assert.equal(f.git('ls-tree', '-r', '--name-only', 'HEAD', '--', '.claude/agents'), '');
  const manifest = await loadRelease(f.client, f.project, initialized.head.release_id);
  assert.ok(manifest.files.every(file => file.path.startsWith('skills/')));
  // 后续普通升级安装保留已选择的 Agent 宿主，不重新创建根目录副本。
  installSkills(f.root, ['ew-knowledge'], undefined, { upgrade: true });
  assert.equal(existsSync(join(f.root, 'agents')), false);
  const status = installStatus(f.root).targets.find(target => target.skills_dir === join(f.root, 'skills'));
  assert.equal(status.agents_dir, join(f.root, '.claude/agents'));
  assert.equal(status.agents.find(agent => agent.name === 'workflow-executor').status, 'up_to_date');
});

test('OMP explicit init exports .omp/skills assets with native .omp/agents without root mirrors or publishing Agents', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false });
  const initialized = await initializeProject(f.root, undefined, f.project.project_id, undefined, 'omp');
  assert.ok(existsSync(join(f.root, '.omp', 'skills', 'ew-orchestrate', 'SKILL.md')));
  assert.ok(existsSync(join(f.root, '.omp', 'skills', 'workflow-evolve', 'scripts', 'evolve-loop.mjs')));
  assert.ok(existsSync(join(f.root, '.omp', 'agents', 'workflow-executor.md')));
  assert.equal(existsSync(join(f.root, '.omp', 'agent', 'agents')), false);
  assert.equal(existsSync(join(f.root, 'skills', 'ew-orchestrate', 'SKILL.md')), false);
  assert.ok(existsSync(join(f.root, 'skills', 'sample', 'SKILL.md')));
  const manifest = await loadRelease(f.client, f.project, initialized.head.release_id);
  assert.ok(manifest.files.some(file => file.path === '.omp/skills/ew-orchestrate/SKILL.md'));
  assert.ok(manifest.files.some(file => file.path === 'skills/sample/SKILL.md'));
  assert.ok(manifest.files.every(file => !file.path.startsWith('.omp/agents/') && !file.path.startsWith('.omp/agent/')));
  assert.equal(f.git('ls-tree', '-r', '--name-only', 'HEAD', '--', '.omp/agents'), '');

  const b = projectFixture(t, server, { id: f.project.project_id });
  const opened = b.open('omp-native-sync', 'ew-orchestrate');
  assert.equal(opened.openviking.phase, 'ready');
  assert.equal(opened.openviking.release_id, initialized.head.release_id);
  assert.ok(existsSync(join(b.root, '.omp', 'skills', 'ew-orchestrate', 'SKILL.md')));
  assert.ok(existsSync(join(b.root, 'skills', 'sample', 'SKILL.md')));
  assert.match(b.git('show', opened.openviking.skill_commit + ':.omp/skills/ew-orchestrate/SKILL.md'), /name: ew-orchestrate/);
  const run = b.next('omp-native-sync');
  assert.equal(run.skill_ref.package_path, '.omp/skills/ew-orchestrate');
  assert.match(b.evolve('run', 'skill-read', run.run_id, '--session', 'omp-native-sync').markdown, /name: ew-orchestrate/);

  const local = readFileSync(join(f.root, '.omp/skills/ew-orchestrate/SKILL.md'), 'utf8') + '\nLocal native OMP modification.\n';
  f.write('.omp/skills/ew-orchestrate/SKILL.md', local);
  f.git('add', '.omp/skills'); f.git('commit', '-qm', '测试: 本地 OMP Skill 修改');
  assert.throws(() => f.open('omp-native-conflict', 'sample'), /LOCAL_ASSET_CONFLICT/);
});

test('OMP native policy validates and replays .omp/skills targets without a real model', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false });
  mkdirSync(join(f.root, '.omp', 'skills'), { recursive: true });
  cpSync(join(f.root, 'skills', 'sample'), join(f.root, '.omp', 'skills', 'sample'), { recursive: true });
  f.write('.omp/tools/scenarios.json', readFileSync(join(f.root, 'tools', 'scenarios.json'), 'utf8'));
  f.write('.omp/tools/replay.mjs', `import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const request = JSON.parse(readFileSync(0, 'utf8'));
const body = readFileSync(request.entry, 'utf8');
const script = '.omp/skills/sample/scripts/release.mjs';
const {release} = await import(pathToFileURL(join(process.cwd(), script)).href);
const result = release(request.input, body.includes('migration_approval'));
const passed = request.input.migrationApproved ? result.decision === 'released' && result.artifact.build === request.input.build
  : result.decision === 'blocked' && result.artifact === null;
console.log(JSON.stringify({passed, loaded: [request.entry, script].map(path => ({path, sha256:createHash('sha256').update(readFileSync(path)).digest('hex')}))}));\n`);
  f.write('native-evolution.json', JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0',
    targets: [{ entry: '.omp/skills/sample/SKILL.md', runner: '.omp/tools/replay.mjs', scenarios: '.omp/tools/scenarios.json' }] }));
  f.git('add', '.omp', 'native-evolution.json'); f.git('commit', '-qm', '测试: 原生 OMP 回放策略');
  const policy = readPolicy(f.root, 'native-evolution.json');
  assert.equal(policy.targets[0].entry, '.omp/skills/sample/SKILL.md');
  assert.throws(() => validateEvolutionPolicy(f.root, { schema_version: 'evolve-openviking-policy/1.0',
    targets: [{ entry: '.omp/agent/agents/workflow-executor.md', runner: '.omp/tools/replay.mjs', scenarios: '.omp/tools/scenarios.json' }] }), /POLICY_ENTRY_INVALID/);

  const release = await seed(f);
  const cache = await cacheRelease(f.root, f.client, f.project, release.head.release_id, release.manifest);
  const snapshot = await freezeKnowledge(join(f.root, '.agent-memory', 'native-policy-frozen'), cache, f.client, f.project, release.manifest);
  const folder = join(f.root, '.agent-memory', 'native-policy-replay');
  const frozen = await prepareEvolutionScenarios(f.root, f.git('rev-parse', 'HEAD'), policy.targets[0], folder, snapshot.path,
    [{ summary: 'Native OMP target needs migration approval', sources: ['fixture:native-omp'] }]);
  assert.ok('sha256' in frozen);
  const cases = JSON.parse(readFileSync(join(folder, 'scenarios.json'), 'utf8'));
  assert.equal(cases.length, 2);
  assert.ok(cases.some(item => item.baseline === false));
});

test('init keeps migrated Wiki local until an explicit approval is published', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false, minimalSkills: true });
  f.write('.workflow/knowhow/migration.md', '---\ntitle: Legacy deployment checklist\n---\n\nCheck the legacy deployment window.\n');
  const { entries: [migrated] } = f.evolve('kb', 'import', '--project', 'legacy-project', '--apply');
  const entry = `entries/${migrated.id}`;
  const localFile = join(f.root, 'wiki', `${entry}.md`);
  const original = readFileSync(localFile);
  approveWiki(new Wiki(f.root), 'entries/approved', 'Publish only after review.');

  const initial = f.evolve('openviking', 'init', '--project-id', f.project.project_id);
  const bootstrap = await loadRelease(f.client, f.project, initial.head.release_id);
  assert.deepEqual(initial.local_only_wiki, [entry]);
  assert.deepEqual(bootstrap.wiki.map(item => item.entry), ['entries/approved']);
  assert.equal(bootstrap.files.some(file => file.path === `wiki/${entry}.md`), false);
  assert.deepEqual(readFileSync(localFile), original);
  assert.deepEqual(f.evolve('kb', 'changes', '--entry', entry), []);

  f.open('publish-migrated', 'sample'); completeSample(f, 'publish-migrated');
  const proposal = f.evolve('kb', 'update', entry, '--evidence', 'fixture:reviewed-legacy-checklist');
  f.evolve('kb', 'apply', proposal.id);
  const result = f.sealSession('publish-migrated');
  const release = await loadRelease(f.client, f.project, result.asset_publication.published_release);
  assert.equal(release.wiki.find(item => item.entry === entry).approval.id, proposal.id);
});

test('empty default policy syncs approved knowledge without a model or Skill replay', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false, minimalSkills: true });
  f.git('rm', 'evolution.json'); f.git('commit', '-qm', '测试: 不预置演进策略');
  const initial = f.evolve('openviking', 'init', '--project-id', f.project.project_id);
  assert.equal(existsSync(join(f.root, 'evolution.json')), false);
  assert.equal(initial.project.evolution_policy, '.evolve/evolution.json');
  assert.deepEqual(JSON.parse(f.git('show', 'HEAD:.evolve/evolution.json')), {
    schema_version: 'evolve-openviking-policy/1.0', targets: [],
  });
  assert.deepEqual(f.evolve('openviking', 'policy'), { mode: 'sync', path: '.evolve/evolution.json', targets: [] });
  f.open('sync-only', 'sample'); completeSample(f, 'sync-only');
  const local = new MemoryStore(defaultMemoryDbPath(f.root));
  await local.put({ id: 'sync-note', content: 'Share the deployment checklist.' }); local.close();
  selectMemory(f.root, 'sync-note', 'share');
  const result = f.sealSession('sync-only');
  const release = await loadRelease(f.client, f.project, result.asset_publication.published_release);
  const original = await loadRelease(f.client, f.project, initial.head.release_id);
  assert.equal(release.verification.kind, 'knowledge');
  assert.deepEqual(release.verification.replay_ids, []);
  assert.deepEqual(release.files.filter(file => file.path.startsWith('skills/')), original.files);
  assert.equal(release.memory[0].origin_id, 'sync-note');

  f.open('reject-skill', 'sample'); completeSample(f, 'reject-skill');
  f.write('skills/sample/unverified.txt', 'Never published');
  f.git('add', '--', 'skills/sample/unverified.txt'); f.git('commit', '-qm', '测试: 未验证 Skill 变更');
  const extra = new MemoryStore(defaultMemoryDbPath(f.root));
  await extra.put({ id: 'next-note', content: 'An approved follow-up.' }); extra.close();
  selectMemory(f.root, 'next-note', 'share');
  assert.throws(() => f.sealSession('reject-skill'));
  assert.equal(f.status('reject-skill').openviking.publication.error, 'OPENVIKING_UNVERIFIED_SKILL_CHANGES');
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, result.asset_publication.published_release);
});

test('Agent policy preview binds the committed replay inputs and cannot apply after HEAD changes', async t => {
  const server = await protocol(t);
  const f = projectFixture(t, server, { profile: false, minimalSkills: true });
  f.git('rm', 'evolution.json'); f.git('commit', '-qm', '测试: 由 Agent 管理策略');
  const initial = f.evolve('openviking', 'init', '--project-id', f.project.project_id);
  const args = ['openviking', 'policy', '--entry', f.entry, '--runner', 'tools/replay.mjs', '--scenarios', 'tools/scenarios.json'];
  const before = f.git('rev-parse', 'HEAD');
  const preview = f.evolve(...args);
  assert.equal(preview.status, 'preview');
  assert.equal(f.git('rev-parse', 'HEAD'), before);
  assert.equal(existsSync(join(f.root, 'evolution.json')), false);
  f.git('commit', '--allow-empty', '-qm', '测试: 预览后更新 HEAD');
  assert.throws(() => f.evolve(...args, '--apply', preview.preview_id), error => /OPENVIKING_POLICY_PREVIEW_STALE/.test(error.stderr));
  const apply = f.evolve(...args, '--apply', f.evolve(...args).preview_id);
  assert.equal(apply.status, 'applied');
  assert.equal(f.git('diff-tree', '--no-commit-id', '--name-only', '-r', apply.commit), '.evolve/evolution.json');
  assert.equal(f.evolve(...args).status, 'unchanged');
  assert.equal(f.evolve('openviking', 'policy').targets[0].entry, f.entry);
  assert.equal((await readProjectHead(f.client, f.project)).head.release_id, initial.head.release_id);
});
