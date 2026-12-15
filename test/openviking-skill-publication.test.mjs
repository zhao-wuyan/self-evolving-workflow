import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { completeSample, protocol, projectFixture, releaseFromProject, seed } from './openviking-support.mjs';
import { loadRelease, publishRelease, readProjectHead } from '../dist/openviking/assets.js';
import { skillAssets } from '../dist/openviking/git.js';
import { selectMemory } from '../dist/openviking/knowledge.js';
import { rewriteEvolutionPolicySkillRoot } from '../dist/openviking/policy.js';
import { Wiki } from '../dist/wiki.js';
import { applyWikiChange, proposeWikiChange } from '../dist/wiki-change.js';
import { MemoryStore, defaultMemoryDbPath } from '../dist/memory.js';

function approve(wiki, entry, body) {
  const change = proposeWikiChange(wiki, {
    operation: 'create', entry, title: entry, mode: 'constraint', scope: ['project'], body,
  }, ['fixture:human-approval']);
  applyWikiChange(wiki, change.id);
  return change;
}

const isWrite = call => call.path === '/api/v1/content/batch-write' || call.path === '/api/v1/fs/mkdir';
const localCalls = async server => (await server.inspect()).calls;
const remoteHead = async f => (await readProjectHead(f.client, f.project)).head.release_id;

test('技能根目录迁移（skills/ -> .evolve/skills/）经 preview/publish 同步后本机与各状态协作者均可无缝建立会话', async t => {
  const server = await protocol(t);
  const a = projectFixture(t, server, { minimalSkills: true });
  const wiki = new Wiki(a.root);
  approve(wiki, 'entries/base-rule', 'Baseline deployment rule.');
  const store = new MemoryStore(defaultMemoryDbPath(a.root));
  await store.put({ id: 'base-note', content: 'Remote deployment note 00123' });
  store.close();
  selectMemory(a.root, 'base-note', 'share');

  const base = await seed(a);
  // 写入基线 materialized.json 并允许跟踪 .evolve/skills/。
  a.write('.gitignore', '.evolve/*\n!.evolve/skills/\n!.evolve/agents/\n!.evolve/openviking.json\n!.evolve/evolution.json\nbin/\n');
  a.git('add', '.gitignore');
  a.git('commit', '-qm', '测试: 更新 .gitignore 允许跟踪 .evolve/skills');
  a.write('.agent-memory/openviking/materialized.json', JSON.stringify({
    release_id: base.head.release_id,
    files: base.manifest.files.filter(f => f.path.startsWith('skills/')),
  }));
  const baseManifest = await loadRelease(a.client, a.project, base.head.release_id);
  const baseSkillPaths = baseManifest.files.filter(f => f.path.startsWith('skills/')).map(f => f.path);
  assert.ok(baseSkillPaths.length > 0);

  // 准备四个同项目协作者：
  // B1 保持旧 skills/（有 materialized.json）；
  // B2 模拟已 git pull 迁完后的状态但 materialized.json 仍旧；
  // B3 无 materialized.json 且仍在旧 skills/；
  // B4 无 materialized.json 且已本地迁到 .evolve/skills/（用于验证无 materialized.json 时的跨根拦截）。
  const baseMaterialized = JSON.stringify({
    release_id: base.head.release_id,
    files: baseManifest.files.filter(f => f.path.startsWith('skills/')),
  });
  const b1 = projectFixture(t, server, { id: a.project.project_id, minimalSkills: true });
  b1.write('.agent-memory/openviking/materialized.json', baseMaterialized);
  const b2 = projectFixture(t, server, { id: a.project.project_id, minimalSkills: true });
  b2.write('.agent-memory/openviking/materialized.json', baseMaterialized);
  const b3 = projectFixture(t, server, { id: a.project.project_id, minimalSkills: true });
  const b4 = projectFixture(t, server, { id: a.project.project_id, minimalSkills: true });

  // 验证无 materialized.json 时，本地先搬到 .evolve/skills/ 会被跨根冲突拦截，不得复活旧 skills/。
  b4.write('.gitignore', '.evolve/*\n!.evolve/skills/\n!.evolve/agents/\n!.evolve/openviking.json\n!.evolve/evolution.json\nbin/\n');
  mkdirSync(join(b4.root, '.evolve'), { recursive: true });
  b4.git('mv', 'skills', '.evolve/skills');
  b4.git('add', '.gitignore');
  b4.git('commit', '-qm', 'chore: 无 materialized.json 时迁移技能资产');
  assert.throws(
    () => b4.open('conflict-no-materialized', 'sample'),
    /OPENVIKING_LOCAL_ASSET_CONFLICT:.*remote Skills root "skills\/" differs from local "\.evolve\/skills\/".*evolve openviking skills preview/,
  );
  assert.equal(existsSync(join(b4.root, 'skills')), false, '冲突拒绝后不得复活旧 skills/ 目录');

  // 本机（有旧 materialized.json）把 skills/ 搬到 .evolve/skills/ 并提交。
  a.write('.agent-memory/openviking/materialized.json', JSON.stringify({
    release_id: base.head.release_id,
    files: baseManifest.files.filter(f => f.path.startsWith('skills/')),
  }));
  a.write('.gitignore', '.evolve/*\n!.evolve/skills/\n!.evolve/agents/\n!.evolve/openviking.json\n!.evolve/evolution.json\nbin/\n');
  mkdirSync(join(a.root, '.evolve'), { recursive: true });
  a.git('mv', 'skills', '.evolve/skills');
  a.git('add', '.gitignore');
  a.git('commit', '-qm', 'chore: 迁移技能资产到 .evolve/skills');

  // 未发布远端前，session create 应命中冲突且留下 preparing 会话（稍后验证 publish 自动解绑恢复）。
  assert.throws(
    () => a.open('stuck-before-publish', 'sample'),
    /OPENVIKING_LOCAL_ASSET_CONFLICT: skills\/.*remote Skills root "skills\/" differs from local "\.evolve\/skills\/".*evolve openviking skills preview/,
  );
  assert.equal(a.status('stuck-before-publish').openviking.phase, 'preparing');

  // evolution.json 里的 target.entry 仍指向旧路径 skills/sample/SKILL.md，preview 必须拦截。
  assert.throws(() => a.evolve('openviking', 'skills', 'preview'), /OPENVIKING_POLICY_FILE_REQUIRED: skills\/sample\/SKILL\.md/);

  // 改写 evolution.json 前缀并提交。
  const policyRewrite = rewriteEvolutionPolicySkillRoot(a.root, 'skills/', '.evolve/skills/');
  assert.equal(policyRewrite.updated, true);
  assert.equal(policyRewrite.updatedTargets, 1);
  const updatedPolicy = JSON.parse(readFileSync(join(a.root, a.project.evolution_policy), 'utf8'));
  assert.equal(updatedPolicy.targets[0].entry, '.evolve/skills/sample/SKILL.md');
  a.git('add', a.project.evolution_policy);
  a.git('commit', '-qm', 'chore: 更新演进策略技能路径');

  const callsBeforePreview = (await localCalls(server)).length;
  const preview = a.evolve('openviking', 'skills', 'preview');
  assert.equal(preview.state, 'preview');
  assert.equal(preview.base_release, base.head.release_id);
  assert.equal(preview.remote_checked, true);
  assert.equal(preview.remote_drift, false);
  assert.deepEqual(preview.diff.root_migration, { from: 'skills', to: '.evolve/skills' });
  assert.equal(preview.diff.moved.length, baseSkillPaths.length);
  assert.deepEqual(preview.diff.added, []);
  assert.deepEqual(preview.diff.modified, []);
  assert.deepEqual(preview.diff.removed, []);
  assert.match(preview.approval, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.next_action.argv, [
    'evolve', 'openviking', 'skills', 'publish', '--root', a.root, '--approval', preview.approval,
  ]);
  const previewCalls = (await localCalls(server)).slice(callsBeforePreview);
  assert.equal(previewCalls.filter(isWrite).length, 0, 'preview 不得产生任何远端写入');

  // 发布迁移后的技能基线：blob 全复用（无需重传 blobs），保留远端 Wiki/Memory，更新 materialized.json。
  const callsBeforePublish = (await localCalls(server)).length;
  const published = a.evolve('openviking', 'skills', 'publish', '--approval', preview.approval);
  assert.equal(published.state, 'published');
  assert.equal(published.replayed, false);
  assert.equal(published.current_head.release_id, published.release_id);
  assert.equal(await remoteHead(a), published.release_id);

  const publishWriteCalls = (await localCalls(server)).slice(callsBeforePublish).filter(c => c.path === '/api/v1/content/batch-write');
  const uploadedBlobUris = publishWriteCalls.flatMap(c => (c.body?.operations ?? []).map(op => op.uri).filter(uri => uri.includes('/blobs/')));
  assert.deepEqual(uploadedBlobUris, [], '纯目录迁移不应重复上传已有 blob');

  const release = await loadRelease(a.client, a.project, published.release_id);
  assert.equal(release.parent, base.head.release_id);
  assert.equal(release.verification.kind, 'bootstrap');
  assert.equal(release.verification.session_id, null);
  assert.equal(release.verification.approval, preview.approval);
  assert.deepEqual(release.verification.replay_ids, []);
  assert.equal(release.verification.validation_id, null);
  assert.deepEqual(release.wiki, baseManifest.wiki, '必须原样保留远端 Wiki');
  assert.deepEqual(release.memory, baseManifest.memory, '必须原样保留远端共享记忆');
  assert.ok(release.files.some(f => f.path === '.evolve/skills/sample/SKILL.md'));
  assert.equal(release.files.some(f => f.path.startsWith('skills/')), false);

  const materialized = JSON.parse(readFileSync(join(a.root, '.agent-memory/openviking/materialized.json'), 'utf8'));
  assert.equal(materialized.release_id, published.release_id);
  assert.ok(materialized.files.every(f => f.path.startsWith('.evolve/skills/')));

  // 再次 preview 为 no_change；重放 publish 返回 replayed: true。
  const noChange = a.evolve('openviking', 'skills', 'preview');
  assert.equal(noChange.state, 'no_change');
  const replayed = a.evolve('openviking', 'skills', 'publish', '--approval', preview.approval);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.release_id, published.release_id);

  // 1) 发布已自动重绑此前卡在 preparing 的会话，直接 openviking sync 即可就绪且不产生多余提交。
  assert.deepEqual(
    published.rebound_preparing_sessions?.map(item => item.session_id),
    ['stuck-before-publish'],
  );
  const headBeforeSession = a.git('rev-parse', 'HEAD');
  const recovered = a.evolve('openviking', 'sync', ...a.fence('stuck-before-publish'));
  assert.equal(recovered.openviking.phase, 'ready');
  assert.equal(recovered.openviking.release_id, published.release_id);
  assert.equal(a.git('rev-parse', 'HEAD'), headBeforeSession);

  // 2) 协作者 B1（仍在旧 skills/，未 pull）新建 Session 自动切到 .evolve/skills/ 并删除旧 skills/。
  const b1Session = b1.open('b1-after-migrate', 'sample');
  assert.equal(b1Session.openviking.phase, 'ready');
  assert.equal(existsSync(join(b1.root, 'skills/sample/SKILL.md')), false);
  assert.equal(existsSync(join(b1.root, '.evolve/skills/sample/SKILL.md')), true);
  assert.deepEqual(
    skillAssets(b1.root, b1Session.openviking.skill_commit).files,
    release.files.filter(f => f.path.startsWith('.evolve/skills/')),
  );

  // 3) 协作者 B2（已手工同步到 .evolve/skills/，但 materialized.json 仍是旧 release）新建 Session 无冲突就绪。
  b2.write('.gitignore', '.evolve/*\n!.evolve/skills/\n!.evolve/agents/\n!.evolve/openviking.json\n!.evolve/evolution.json\nbin/\n');
  mkdirSync(join(b2.root, '.evolve'), { recursive: true });
  b2.git('mv', 'skills', '.evolve/skills');
  b2.git('add', '.gitignore');
  b2.git('commit', '-qm', 'chore: 协作者同步目录迁移');
  const b2Head = b2.git('rev-parse', 'HEAD');
  const b2Session = b2.open('b2-after-migrate', 'sample');
  assert.equal(b2Session.openviking.phase, 'ready');
  assert.equal(b2.git('rev-parse', 'HEAD'), b2Head);
  const b2Mat = JSON.parse(readFileSync(join(b2.root, '.agent-memory/openviking/materialized.json'), 'utf8'));
  assert.equal(b2Mat.release_id, published.release_id);

  // 4) 协作者 B3（无 materialized.json 且仍在旧 skills/）可通过祖先链识别旧基线并自动迁移到 .evolve/skills/。
  const b3Session = b3.open('b3-after-migrate', 'sample');
  assert.equal(b3Session.openviking.phase, 'ready');
  assert.equal(existsSync(join(b3.root, 'skills/sample/SKILL.md')), false);
  assert.equal(existsSync(join(b3.root, '.evolve/skills/sample/SKILL.md')), true);
});

test('选择受管目录后只迁移该根，跨过知识发布刷新 preparing 会话并绑定同名 Skill', async t => {
  const server = await protocol(t);
  const a = projectFixture(t, server);
  const base = await seed(a);
  const b = projectFixture(t, server, { id: a.project.project_id });
  const original = readFileSync(join(a.root, a.entry), 'utf8');
  const selected = '.evolve/skills';
  const config = path => a.evolve('openviking', 'config', '--skills-root', path);
  const preview = () => a.evolve('openviking', 'skills', 'preview');
  const publish = plan => a.evolve('openviking', 'skills', 'publish', '--approval', plan.approval);
  const sync = (...args) => a.evolve('openviking', 'sync', ...a.fence('recover'), ...args);
  a.write(a.entry, original + 'Updated locally.\n');
  a.git('add', a.entry); a.git('commit', '-qm', '测试: 本地升级');
  assert.throws(() => a.open('recover', 'sample'), /LOCAL_ASSET_CONFLICT/);
  const pending = a.status('recover');
  assert.throws(() => sync('--refresh'), /LOCAL_ASSET_CONFLICT/);
  assert.equal(a.status('recover').openviking.release_id, base.head.release_id);
  a.write('.gitignore', '.evolve/*\n!.evolve/skills/\n!.evolve/openviking.json\n');
  a.write(selected + '/sample/SKILL.md', original);
  a.write('evolution.json', JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0', targets: [] }));
  a.git('add', '.gitignore', selected, 'evolution.json'); a.git('commit', '-qm', '测试: 两棵技能树');
  assert.throws(preview, /MULTIPLE_SKILL_ROOTS/);
  assert.throws(() => config('../skills'), /INVALID_SKILLS_ROOT/);
  assert.equal(config(selected).project.skills_root, selected);
  assert.throws(() => sync('--refresh'), /SKILLS_ROOT_MISMATCH/);
  const stale = preview();
  assert.deepEqual(stale.diff.root_migration, { from: 'skills', to: selected });
  assert.equal(config('auto').project.skills_root, undefined);
  assert.throws(() => publish(stale), /PREVIEW_STALE/);
  assert.throws(preview, /MULTIPLE_SKILL_ROOTS/);
  config(selected);
  const uncommitted = original + 'Keep my edits.\n';
  a.write(a.entry, uncommitted);
  // 同项目另一台机器推进远端，原会话不再直接绑定下一次 Skill 发布的父版本。
  const intermediate = releaseFromProject(b, base.head.release_id);
  const { raw } = await readProjectHead(b.client, b.project);
  await publishRelease(b.client, b.project, intermediate.manifest, intermediate.bytes, raw);
  const published = publish(preview());
  const release = await loadRelease(a.client, a.project, published.release_id);
  assert.deepEqual(release.files.map(file => file.path), [selected + '/sample/SKILL.md']);
  assert.equal(a.status('recover').openviking.release_id, base.head.release_id);
  assert.throws(() => sync(), /SKILLS_ROOT_MISMATCH/);
  assert.throws(() => a.evolve('openviking', 'sync', '--refresh', ...a.fence('recover', pending.orchestration_revision + 1)), /REVISION_CONFLICT/);
  a.write(selected + '/dirty.txt', 'local only');
  assert.throws(() => sync('--refresh'), /MANAGED_DIRTY/);
  rmSync(join(a.root, selected, 'dirty.txt'));
  const ready = sync('--refresh');
  assert.equal(ready.openviking.phase, 'ready');
  assert.equal(ready.openviking.release_id, published.release_id);
  assert.equal(ready.openviking.skill_commit, a.git('rev-parse', 'HEAD'));
  assert.throws(() => sync('--refresh'), /REFRESH_NOT_ALLOWED/);
  assert.equal(completeSample(a, 'recover').skill_ref.package_path, selected + '/sample');
  a.sealSession('recover');
  assert.equal(a.status('recover').openviking.publication.state, 'no_change');
  assert.equal(readFileSync(join(a.root, a.entry), 'utf8'), uncommitted);
});

test('技能基线发布校验脏工作区、双技能根、空基线、远端技能漂移与并发冲突', async t => {
  const server = await protocol(t);
  const a = projectFixture(t, server, { minimalSkills: true });
  const base = await seed(a);
  // 写入基线 materialized.json 并允许跟踪 .evolve/skills/。
  a.write('.gitignore', '.evolve/*\n!.evolve/skills/\n!.evolve/agents/\n!.evolve/openviking.json\n!.evolve/evolution.json\nbin/\n');
  a.git('add', '.gitignore');
  a.git('commit', '-qm', '测试: 更新 .gitignore 允许跟踪 .evolve/skills');
  a.write('.agent-memory/openviking/materialized.json', JSON.stringify({
    release_id: base.head.release_id,
    files: base.manifest.files.filter(f => f.path.startsWith('skills/')),
  }));

  // 脏工作区拒绝 preview。
  a.write('skills/sample/dirty.txt', 'uncommitted\n');
  assert.throws(() => a.evolve('openviking', 'skills', 'preview'), /OPENVIKING_MANAGED_DIRTY/);
  rmSync(join(a.root, 'skills/sample/dirty.txt'));

  // 同时存在两个受管技能根拒绝 preview。
  a.write('.evolve/skills/sample/SKILL.md', readFileSync(join(a.root, 'skills/sample/SKILL.md'), 'utf8'));
  a.git('add', '.evolve/skills');
  a.git('commit', '-qm', '测试: 双根目录');
  assert.throws(() => a.evolve('openviking', 'skills', 'preview'), /OPENVIKING_MULTIPLE_SKILL_ROOTS/);

  // 删除旧根后恢复为单一根目录并修改内容（模拟随包升级），先改策略再提交。
  a.git('rm', '-rq', 'skills');
  a.write('.evolve/skills/sample/extra.txt', 'bundled update\n');
  rewriteEvolutionPolicySkillRoot(a.root, 'skills/', '.evolve/skills/');
  a.git('add', '.evolve/skills', a.project.evolution_policy);
  a.git('commit', '-qm', '测试: 仅保留单根并升级');

  const preview = a.evolve('openviking', 'skills', 'preview');
  assert.equal(preview.state, 'preview');
  assert.ok(preview.diff.added.includes('.evolve/skills/sample/extra.txt'));

  // preview 后本地 HEAD 推进，publish 应拒绝。
  a.write('README-local.txt', 'advance head\n');
  a.git('add', 'README-local.txt');
  a.git('commit', '-qm', '测试: 推进 HEAD');
  assert.throws(() => a.evolve('openviking', 'skills', 'publish', '--approval', preview.approval), /OPENVIKING_LOCAL_CHANGED/);

  // 模拟远端发生仅 Wiki 变更（技能未变）：不应触发 OPENVIKING_REMOTE_SKILLS_DRIFT，发布时须保留新 Wiki。
  const b = projectFixture(t, server, { id: a.project.project_id, minimalSkills: true });
  const addedWiki = b.evolve('kb', 'add', 'Remote concurrent wiki rule', '--kind', 'reference', '--evidence', 'fixture:ok', '--apply');
  const wikiPrev = b.evolve('openviking', 'knowledge', 'preview', addedWiki.entry);
  const wikiPub = b.evolve('openviking', 'knowledge', 'publish', '--approval', wikiPrev.approval);

  const previewAfterWiki = a.evolve('openviking', 'skills', 'preview');
  assert.equal(previewAfterWiki.state, 'preview');
  assert.equal(previewAfterWiki.base_release, wikiPub.release_id);
  assert.equal(previewAfterWiki.remote_drift, false);

  // 在发布前让另一个协作者修改远端技能，验证 CAS 冲突与漂移保护（需 --force）。
  const headBeforeDrift = await readProjectHead(b.client, b.project);
  b.write('skills/sample/teammate.txt', 'teammate evolved skill\n');
  b.git('add', 'skills/sample/teammate.txt');
  b.git('commit', '-qm', '测试: 队友更新技能');
  const nextRemote = releaseFromProject(b, headBeforeDrift.head.release_id);
  await publishRelease(b.client, b.project, nextRemote.manifest, nextRemote.bytes, headBeforeDrift.raw);

  // 旧 preview 命中远端并发冲突。
  assert.throws(
    () => a.evolve('openviking', 'skills', 'publish', '--approval', previewAfterWiki.approval),
    /OPENVIKING_PUBLICATION_CONFLICT/,
  );

  // 远端技能相对 materialized.json 已漂移：默认 preview 拦截，--force 允许预览并发布。
  assert.throws(() => a.evolve('openviking', 'skills', 'preview'), /OPENVIKING_REMOTE_SKILLS_DRIFT/);
  const forcedPreview = a.evolve('openviking', 'skills', 'preview', '--force');
  assert.equal(forcedPreview.state, 'preview');
  assert.equal(forcedPreview.remote_drift, true);
  const forcedPublished = a.evolve('openviking', 'skills', 'publish', '--approval', forcedPreview.approval);
  assert.equal(forcedPublished.state, 'published');
  const finalRelease = await loadRelease(a.client, a.project, forcedPublished.release_id);
  assert.ok(finalRelease.wiki.some(item => item.entry === addedWiki.entry), '须保留此前远端发布的 Wiki');
  assert.equal(finalRelease.files.some(f => f.path === '.evolve/skills/sample/extra.txt'), true);
  assert.equal(base.head.release_id !== forcedPublished.release_id, true);

  // 清空所有技能文件并提交时，preview 应拒绝发布空基线。
  a.git('rm', '-rq', '.evolve/skills');
  a.write(a.project.evolution_policy, JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0', targets: [] }, null, 2) + '\n');
  a.git('add', a.project.evolution_policy);
  a.git('commit', '-qm', '测试: 清空技能目录');
  assert.throws(() => a.evolve('openviking', 'skills', 'preview'), /OPENVIKING_SKILLS_EMPTY/);
});
