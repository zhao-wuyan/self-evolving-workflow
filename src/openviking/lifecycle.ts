import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { InputError, RM_RETRY_OPTIONS, removeTempPath } from '../common.js';
import { createModelClient } from '../model-client.js';
import { reviewSession, type ReviewedRun, type SkillSignal } from '../retrospective.js';
import { readSkillReplayReceipt, verifySkillCommit } from '../skill-replay.js';
import { installSkills, installStatus, shippedSkillNames, type InstallHost, type ProjectInstallHost } from '../workflow-install.js';
import { WorkflowStore, workflowId, type Mutation } from '../workflow-runtime.js';
import { changed } from '../runtime/session-queries.js';
import { bindWorkflowSkill, findProjectSkillAsset, isProjectSkillPath, projectSkillPackageKey, projectSkillRootOf, projectSkillRoots, workflowHead, workflowPath, type ProjectSkillRoot } from '../workflow-skills.js';
import { Wiki, readWikiPages } from '../wiki.js';
import { readPolicy, readProject, privateProjectUri, projectFile, replaceJson, skillPathspecs } from './config.js';
import { ensureDirectory, isMissing, OpenVikingClient, OpenVikingError } from './client.js';
import { assetPath, downloadAsset, loadRelease, manifestBytes, publishRelease, readProjectHead, releaseIsAncestor, sha256, stableJson, type ProgressReporter } from './assets.js';
import { acknowledgeKnowledge, cacheRelease, exportMemory, exportWiki, fileRecord, sourceWikiHashes, type WikiPublicationChanges, type MemorySelection } from './knowledge.js';
import { applyAssetCommit, applyMaterializedAssetCommit, assertCleanIndex, assertManagedClean, createAssetCommit, gitBytes, gitText, skillAssets } from './git.js';
import { freezeKnowledge, frozenKnowledgeHash } from './frozen.js';
import { freezePolicyScenarios, frozenScenarioTarget, prepareEvolutionScenarios, type FrozenScenarios } from './evolution-scenarios.js';
import { mergeProjectAssets } from './merge.js';
import { defaultEvolutionPolicyPath, requireCommittedPolicyFiles } from './policy.js';
import type { AssetFile, EvolutionTarget, OpenVikingProject, ProjectManifest } from './types.js';

const bundle = fileURLToPath(new URL('../../', import.meta.url));
const cliVersion: string = JSON.parse(readFileSync(join(bundle, 'package.json'), 'utf8')).version;

function saveJob(path: string, value: unknown) { replaceJson(path, existsSync(path) ? readFileSync(path) : undefined, value); }
async function locked<T>(folder: string, action: () => Promise<T>): Promise<T> {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'lock.json');
  if (existsSync(path)) {
    const previous = JSON.parse(readFileSync(path, 'utf8')) as { pid: number };
    let active = true;
    try { process.kill(previous.pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      active = false;
    }
    if (active) throw new InputError('OPENVIKING_JOB_BUSY');
    rmSync(path, RM_RETRY_OPTIONS);
  }
  const owner = randomUUID();
  writeFileSync(path, JSON.stringify({ pid: process.pid, owner }), { flag: 'wx' });
  try { return await action(); }
  finally {
    if (JSON.parse(readFileSync(path, 'utf8')).owner !== owner) throw new InputError('OPENVIKING_JOB_LOCK_CHANGED');
    rmSync(path, RM_RETRY_OPTIONS);
  }
}

export type OpenVikingSkillTarget = ProjectInstallHost | 'generic';

const standardRootToHost: Readonly<Partial<Record<ProjectSkillRoot, OpenVikingSkillTarget>>> = {
  skills: 'generic',
  '.evolve/skills': 'evolve',
  '.agents/skills': 'agy',
  '.omp/skills': 'omp',
  '.codex/skills': 'codex',
  '.claude/skills': 'claude',
};

const targetToSkillRoot: Readonly<Record<OpenVikingSkillTarget, ProjectSkillRoot>> = {
  evolve: '.evolve/skills',
  generic: 'skills',
  agy: '.agents/skills',
  omp: '.omp/skills',
  codex: '.codex/skills',
  claude: '.claude/skills',
};

function recoverableInstalledSkills(root: string, selected?: ProjectSkillRoot) {
  const candidates = installStatus(root).targets.flatMap(target => target.skills.flatMap(skill => {
    if (skill.status !== 'up_to_date') return [];
    const abs = join(target.skills_dir, skill.name);
    if (lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) return [];
    const path = relative(root, abs).split('\\').join('/');
    return isProjectSkillPath(path + '/') && (!selected || path.startsWith(selected + '/')) ? [path] : [];
  }));
  if (!candidates.length) return [];
  const tracked = gitText(root, ['ls-files', '-z', '--', ...candidates.map(path => path + '/')]).split('\0').filter(Boolean);
  return candidates.filter(path => !tracked.some(file => file.startsWith(path + '/'))).sort();
}

function recoverableInstalledAgents(root: string) {
  const candidates = installStatus(root, { scope: 'project', host: 'evolve' }).targets.flatMap(target => target.agents.flatMap(agent => {
    if (agent.status !== 'up_to_date') return [];
    const path = relative(root, join(target.agents_dir, `${agent.name}.md`)).split('\\').join('/');
    return path.startsWith('.evolve/agents/') ? [path] : [];
  }));
  if (!candidates.length) return [];
  const tracked = new Set(gitText(root, ['ls-files', '-z', '--', '.evolve/agents/']).split('\0').filter(Boolean));
  return candidates.filter(path => !tracked.has(path)).sort();
}

function workflowSkillRootsIn(root: string, commit: string, recovered: readonly string[]): ProjectSkillRoot[] {
  const shipped = new Set(shippedSkillNames());
  const found = new Set<ProjectSkillRoot>();
  const collect = (path: string) => {
    const skillRoot = projectSkillRootOf(path);
    if (!skillRoot) return;
    const pkg = path.slice(skillRoot.length + 1).split('/')[0];
    if (pkg && shipped.has(pkg)) found.add(skillRoot);
  };
  const roots = projectSkillRoots.map(skillRoot => skillRoot + '/');
  for (const path of gitBytes(root, ['ls-tree', '-r', '--name-only', '-z', commit, '--', ...roots]).toString('utf8').split('\0').filter(Boolean)) {
    collect(path);
  }
  for (const path of recovered) collect(path + '/');
  return projectSkillRoots.filter(skillRoot => found.has(skillRoot));
}

export function inspectInitSkillRoots(root: string, commit = workflowHead(root)): ProjectSkillRoot[] {
  return workflowSkillRootsIn(root, commit, recoverableInstalledSkills(root));
}

function resolveInitSkillPlan(
  existingRoots: readonly ProjectSkillRoot[],
  requested?: OpenVikingSkillTarget,
): { mode: 'install'; host: ProjectInstallHost | undefined; skillsRoot: ProjectSkillRoot } | { mode: 'reuse'; skillsRoot: ProjectSkillRoot } {
  if (existingRoots.length > 1) {
    throw new InputError('OPENVIKING_MULTIPLE_SKILL_ROOTS: ' + existingRoots.join(', '));
  }
  if (existingRoots.length === 1) {
    const existingRoot = existingRoots[0];
    if (requested !== undefined) {
      const wantedRoot = targetToSkillRoot[requested];
      if (wantedRoot !== existingRoot) {
        throw new InputError(`OPENVIKING_MULTIPLE_SKILL_ROOTS: ${existingRoot}, ${wantedRoot}`);
      }
    }
    const host = standardRootToHost[existingRoot];
    if (!host) return { mode: 'reuse', skillsRoot: existingRoot };
    return { mode: 'install', host: host === 'generic' ? undefined : host, skillsRoot: existingRoot };
  }
  const target: OpenVikingSkillTarget = requested ?? 'evolve';
  return { mode: 'install', host: target === 'generic' ? undefined : target, skillsRoot: targetToSkillRoot[target] };
}

function assertReleaseScope(project: OpenVikingProject, manifest: ProjectManifest) {
  const selected = project.skills_root;
  if (selected && manifest.files.some(file => isProjectSkillPath(file.path) && !file.path.startsWith(selected + '/'))) {
    throw new InputError('OPENVIKING_SKILLS_ROOT_MISMATCH: ' + selected + ' (review the migration with evolve openviking skills preview)');
  }
}

export async function initializeProject(root: string, policyPath?: string, projectId?: string, agentsHost?: InstallHost,
  skillsHost?: OpenVikingSkillTarget, selectedRoot?: ProjectSkillRoot, onProgress?: ProgressReporter) {
  const client = new OpenVikingClient();
  const existing = readProject(root);
  if (existing) {
    if (selectedRoot && selectedRoot !== existing.skills_root) {
      throw new InputError('OPENVIKING_SKILLS_ROOT_MISMATCH: use evolve openviking config --skills-root ' + selectedRoot);
    }
    if (policyPath !== undefined && workflowPath(policyPath) !== existing.evolution_policy) {
      throw new InputError('OPENVIKING_POLICY_BINDING_MISMATCH: use openviking policy to manage targets');
    }
    if (existing.evolution_policy) readPolicy(root, existing.evolution_policy);
    const folder = join(root, '.agent-memory', 'openviking', 'jobs', 'init-' + existing.project_id);
    if (existsSync(join(folder, 'manifest.json')) && !existsSync(join(folder, 'published.json'))) {
      return locked(folder, async () => {
        const manifest: ProjectManifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'));
        assertReleaseScope(existing, manifest);
        const bytes = new Map(manifest.files.map(file => [file.path, readFileSync(join(folder, 'assets', file.path))]));
        onProgress?.({ phase: 'prepare', label: '恢复未完成的远端发布' });
        await ensureDirectory(client, existing.root_uri);
        const head = await publishRelease(client, existing, manifest, bytes, null, onProgress);
        const consumed = JSON.parse(readFileSync(join(folder, 'knowledge.json'), 'utf8'));
        acknowledgeKnowledge(root, consumed.wiki, consumed.memory);
        saveJob(join(folder, 'published.json'), head);
        saveJob(join(root, '.agent-memory', 'openviking', 'materialized.json'), { release_id: sha256(manifestBytes(manifest)), files: manifest.files.filter(file => isProjectSkillPath(file.path)) });
        return { project: existing, head, existing: true, recovered: true, local_only_wiki: consumed.local_only_wiki as string[] | undefined };
      });
    }
    const { head } = await readProjectHead(client, existing);
    return { project: existing, head, existing: true };
  }
  const base = workflowHead(root);
  // 上次安装留下的原版未跟踪包可纳入基线；已修改、已跟踪和未知文件仍受脏检查保护。
  const recovered = recoverableInstalledSkills(root, selectedRoot);
  const recoveredAgents = recoverableInstalledAgents(root);
  assertManagedClean(root, [
    ...skillPathspecs(selectedRoot),
    '.evolve/agents/',
    ...recovered.map(path => ':(exclude,literal)' + path + '/'),
    ...recoveredAgents.map(path => ':(exclude,literal)' + path),
  ]);
  const existingRoots = selectedRoot ? [selectedRoot] : workflowSkillRootsIn(root, base, recovered);
  const skillPlan = resolveInitSkillPlan(existingRoots, skillsHost);
  if (selectedRoot && skillPlan.mode === 'reuse' && !recovered.length && !gitText(root, ['ls-tree', base, '--', selectedRoot])) {
    throw new InputError('OPENVIKING_SKILLS_EMPTY: install the selected plugin before initialization');
  }
  const createPolicy = policyPath === undefined &&
    !lstatSync(join(root, defaultEvolutionPolicyPath), { throwIfNoEntry: false }) &&
    !gitText(root, ['ls-files', '--', defaultEvolutionPolicyPath]);
  policyPath = workflowPath(policyPath ?? defaultEvolutionPolicyPath);
  if (!createPolicy) {
    const policy = readPolicy(root, policyPath);
    requireCommittedPolicyFiles(root, [policyPath, ...policy.targets.flatMap(target => [target.runner, target.scenarios])]);
  }
  const repositories = [...new Set(readWikiPages(root, true).flatMap(page => page.entry?.repositories ?? []))];
  if (!projectId && repositories.length > 1) throw new InputError('OPENVIKING_PROJECT_ID_REQUIRED');
  onProgress?.({ phase: 'prepare', label: '检查 OpenViking 服务连接' });
  const health = await client.health();
  const id = projectId ?? repositories[0] ?? randomUUID();
  const project: OpenVikingProject = { schema_version: 'evolve-openviking-project/1.0', project_id: id,
    account_id: health.account_id, user_id: health.user_id, root_uri: privateProjectUri(health.user_id, id),
    evolution_policy: policyPath, ...(selectedRoot && { skills_root: selectedRoot }), enabled: true, failure_policy: 'local' };
  const folder = join(root, '.agent-memory', 'openviking', 'jobs', 'init-' + id);
  return locked(folder, async () => {
    const wiki = exportWiki(root);
    const memory = exportMemory(root);
    if (JSON.stringify(recoverableInstalledSkills(root, selectedRoot)) !== JSON.stringify(recovered)) throw new InputError('OPENVIKING_LOCAL_CHANGED');
    if (JSON.stringify(recoverableInstalledAgents(root)) !== JSON.stringify(recoveredAgents)) throw new InputError('OPENVIKING_LOCAL_CHANGED');
    onProgress?.({ phase: 'prepare', label: '准备项目 Skills 与 Agent 定义' });
    const installed = skillPlan.mode === 'install'
      ? installSkills(root, [], skillPlan.host, {
          agentsHost,
          useProjectRoot: skillPlan.skillsRoot === 'skills',
        })
      : { installed: [] as string[], skills_dir: join(root, skillPlan.skillsRoot), agents_dir: undefined as string | undefined, agents: { installed: [] as string[] } };
    const skillsRoot = relative(root, installed.skills_dir).split('\\').join('/');
    const agentsDirRel = 'agents_dir' in installed && installed.agents_dir
      ? relative(root, installed.agents_dir).split('\\').join('/')
      : undefined;
    const commitEvolveAgents = skillsRoot === '.evolve/skills' && agentsDirRel === '.evolve/agents';
    const added: AssetFile[] = [];
    const bodies = new Map<string, Buffer>();
    const walk = (path: string) => {
      for (const item of readdirSync(join(root, path), { withFileTypes: true })) {
        const name = path + '/' + item.name;
        if (item.isDirectory()) walk(name);
        else if (item.isFile()) {
          const body = readFileSync(join(root, name));
          added.push(fileRecord(name, body, lstatSync(join(root, name)).mode & 0o111 ? '100755' : '100644')); bodies.set(name, body);
        } else throw new InputError('OPENVIKING_UNSUPPORTED_GIT_MODE');
      }
    };
    for (const path of [...recovered, ...installed.installed.map(name => skillsRoot + '/' + name)]) walk(path);
    if (commitEvolveAgents) {
      const agentFiles = [...new Set([
        ...recoveredAgents,
        ...installed.agents.installed.map(name => `.evolve/agents/${name}.md`),
      ])].sort();
      const trackedAgents = agentFiles.length
        ? new Set(gitText(root, ['ls-files', '-z', '--', '.evolve/agents/']).split('\0').filter(Boolean))
        : new Set<string>();
      for (const file of agentFiles) {
        if (bodies.has(file) || trackedAgents.has(file)) continue;
        const abs = join(root, file);
        const info = lstatSync(abs, { throwIfNoEntry: false });
        if (!info?.isFile()) throw new InputError('OPENVIKING_UNSUPPORTED_GIT_MODE');
        const body = readFileSync(abs);
        added.push(fileRecord(file, body, info.mode & 0o111 ? '100755' : '100644'));
        bodies.set(file, body);
      }
    }
    const descriptor = Buffer.from(JSON.stringify(project, null, 2) + '\n');
    added.push(fileRecord('.evolve/openviking.json', descriptor)); bodies.set('.evolve/openviking.json', descriptor);
    if (createPolicy) {
      const emptyPolicy = Buffer.from(JSON.stringify({ schema_version: 'evolve-openviking-policy/1.0', targets: [] }, null, 2) + '\n');
      added.push(fileRecord(defaultEvolutionPolicyPath, emptyPolicy)); bodies.set(defaultEvolutionPolicyPath, emptyPolicy);
    }
    onProgress?.({ phase: 'git', label: `建立本地 Git 资产基线（${added.length} 个文件）` });
    const commit = createAssetCommit(root, base, added, bodies, [], 'chore: 建立 OpenViking 项目资产基线');
    // 校验磁盘上的新安装包逐字节未变，仅补充写出尚未落盘的配置文件并直接同步 HEAD/索引。
    for (const file of added.filter(file => isProjectSkillPath(file.path) || file.path.startsWith('.evolve/agents/'))) {
      if (!readFileSync(join(root, file.path)).equals(bodies.get(file.path)!)) throw new InputError('OPENVIKING_LOCAL_CHANGED');
    }
    const generatedPaths = ['.evolve/openviking.json', ...(createPolicy ? [defaultEvolutionPolicyPath] : [])];
    const writtenGenerated: string[] = [];
    try {
      for (const relPath of generatedPaths) {
        const abs = join(root, relPath);
        if (lstatSync(abs, { throwIfNoEntry: false })) throw new InputError('OPENVIKING_LOCAL_CHANGED: ' + relPath);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, bodies.get(relPath)!, { flag: 'wx' });
        writtenGenerated.push(abs);
      }
      applyMaterializedAssetCommit(root, base, commit, 'chore: 建立 OpenViking 项目资产基线');
    } catch (error) {
      for (const abs of writtenGenerated) removeTempPath(abs, { ignoreErrors: true });
      throw error;
    }
    const baseSkills = skillAssets(root, base);
    const skillMap = new Map(baseSkills.files.map(file => [file.path, file]));
    const skillBytes = new Map(baseSkills.bytes);
    for (const file of added) {
      if (!isProjectSkillPath(file.path)) continue;
      assetPath(file.path);
      skillMap.set(file.path, file);
      skillBytes.set(file.path, bodies.get(file.path)!);
    }
    const skills = {
      files: [...skillMap.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
      bytes: skillBytes,
    };
    for (const [path, body] of [...wiki.bodies, ...memory.bodies]) skills.bytes.set(path, body);
    const manifest: ProjectManifest = {
      schema_version: 'evolve-project-release/1.0', project_id: id, account_id: project.account_id, user_id: project.user_id,
      parent: null, created_at: new Date().toISOString(), source_commit: commit, cli_version: cliVersion,
      upstream: { cli_version: cliVersion, skills_sha256: sha256(stableJson(skills.files)) },
      files: [...skills.files, ...[...wiki.bodies, ...memory.bodies].map(([path, body]) => fileRecord(path, body))], wiki: wiki.wiki, memory: memory.memory,
      verification: { kind: 'bootstrap', session_id: null, replay_ids: [], validation_id: null },
    };
    for (const [path, body] of skills.bytes) {
      const file = join(folder, 'assets', path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body);
    }
    saveJob(join(folder, 'knowledge.json'), { wiki: wiki.consumed, memory: memory.consumed, local_only_wiki: wiki.localOnly });
    saveJob(join(folder, 'manifest.json'), manifest);
    await ensureDirectory(client, project.root_uri);
    const head = await publishRelease(client, project, manifest, skills.bytes, null, onProgress);
    acknowledgeKnowledge(root, wiki.consumed, memory.consumed);
    saveJob(join(folder, 'published.json'), head);
    saveJob(join(root, '.agent-memory', 'openviking', 'materialized.json'), { release_id: head.release_id, files: skills.files });
    return {
      project,
      head,
      existing: false,
      skill_commit: commit,
      skills_root: skillsRoot,
      ...(commitEvolveAgents ? { agents_root: '.evolve/agents' } : {}),
      local_only_wiki: wiki.localOnly,
    };
  });
}

function sameAsset(a: AssetFile | undefined, b: AssetFile | undefined) {
  return a?.mode === b?.mode && a?.size === b?.size && a?.sha256 === b?.sha256;
}

function packageNameOf(path: string): string | undefined {
  const skillRoot = projectSkillRootOf(path);
  return skillRoot ? path.slice(skillRoot.length + 1).split('/')[0] || undefined : undefined;
}

function localAssetConflict(path: string | undefined, managed: readonly AssetFile[], local: ReadonlyMap<string, AssetFile>) {
  const remoteRoots = [...new Set(managed.map(file => projectSkillRootOf(file.path)).filter(Boolean))].sort();
  const localRoots = [...new Set([...local.values()].map(file => projectSkillRootOf(file.path)).filter(Boolean))].sort();
  const prefix = path ? `OPENVIKING_LOCAL_ASSET_CONFLICT: ${path}` : 'OPENVIKING_LOCAL_ASSET_CONFLICT';
  if (remoteRoots.length === 1 && localRoots.length === 1 && remoteRoots[0] !== localRoots[0]) {
    return new InputError(
      `${prefix} (remote Skills root "${remoteRoots[0]}/" differs from local "${localRoots[0]}/"; run "evolve openviking skills preview" to publish the migrated Skill baseline)`,
    );
  }
  return new InputError(
    `${prefix} (run "evolve openviking skills preview" if this local Skill baseline change is intentional)`,
  );
}

async function checkLocalAssetBaseline(root: string, base: string, manifest: ProjectManifest, previous: AssetFile[] | undefined,
  client: OpenVikingClient, project: OpenVikingProject) {
  const local = new Map(skillAssets(root, base).files.map(file => [file.path, file]));
  const managed = manifest.files.filter(file => isProjectSkillPath(file.path));
  const inScope = (file: AssetFile) => !project.skills_root || file.path.startsWith(project.skills_root + '/');
  let baseline = previous?.filter(inScope);
  if (baseline === undefined) {
    let ancestor = manifest;
    const seen = new Set<string>();
    const managedByPath = new Map(managed.map(file => [file.path, file]));
    const managedPackages = new Set(managed.flatMap(file => packageNameOf(file.path) ?? []));
    while (true) {
      const files = ancestor.files.filter(file => isProjectSkillPath(file.path) && inScope(file));
      const byPath = new Map(files.map(file => [file.path, file]));
      const packages = new Set([...managed, ...files].flatMap(file => projectSkillPackageKey(file.path) ?? []));
      if ([...local.values()].every(file => {
        const key = projectSkillPackageKey(file.path);
        const pkg = packageNameOf(file.path);
        if (!key) return true;
        if (!packages.has(key) && (!pkg || !managedPackages.has(pkg))) return true;
        return sameAsset(file, byPath.get(file.path));
      })) {
        baseline = files; break;
      }
      if (!ancestor.parent) {
        const conflictPath = [...local.values()].find(file => {
          const pkg = packageNameOf(file.path);
          return Boolean(pkg && managedPackages.has(pkg) && !sameAsset(file, managedByPath.get(file.path)));
        })?.path;
        throw localAssetConflict(conflictPath, managed, local);
      }
      if (seen.has(ancestor.parent)) throw new InputError('OPENVIKING_RELEASE_CYCLE');
      seen.add(ancestor.parent);
      ancestor = await loadRelease(client, project, ancestor.parent);
    }
  }
  const old = new Map(baseline.map(file => [file.path, file]));
  const wanted = new Map(managed.map(file => [file.path, file]));
  const removed = baseline.filter(file => !wanted.has(file.path)).map(file => file.path);
  for (const path of new Set([...wanted.keys(), ...removed])) {
    const current = local.get(path);
    if (previous === undefined && !current || sameAsset(current, old.get(path)) || sameAsset(current, wanted.get(path))) continue;
    throw localAssetConflict(path, managed, local);
  }
  return removed;
}

interface PrepareJob {
  base: string; release_id: string; initial_wiki: Record<string, string>; skill_commit?: string;
  refresh_from?: string;
}
export async function prepareSession(root: string, store: WorkflowStore, id: string, change: Mutation, refresh = false) {
  workflowId(id, 'Session ID');
  const project = readProject(root);
  if (!project) throw new InputError('OPENVIKING_PROJECT_REQUIRED');
  const session = store.status(id);
  const assets = session.openviking;
  if (!assets || assets.project_id !== project.project_id) throw new InputError('OPENVIKING_BINDING_MISMATCH');
  if (refresh) {
    if (project.enabled === false) throw new InputError('OPENVIKING_DISABLED');
    if (change.revision === undefined || session.status !== 'open' || assets.phase !== 'preparing' || assets.skill_commit || session.runs.length) {
      throw new InputError('OPENVIKING_REFRESH_NOT_ALLOWED: only unbound preparing Sessions can refresh');
    }
  }
  if (assets.phase === 'ready') return store.bindAssets(id, {
    release_id: assets.release_id, manifest_sha256: assets.manifest_sha256, skill_commit: assets.skill_commit!,
    ...(assets.skills_root && { skills_root: assets.skills_root }),
  }, change);
  const folder = join(root, '.agent-memory', 'openviking', 'jobs', id);
  return locked(folder, async () => {
    changed(id, change.revision, store.status(id).revision);
    const path = join(folder, 'prepare.json');
    const existed = existsSync(path);
    const job: PrepareJob = existed ? JSON.parse(readFileSync(path, 'utf8'))
      : { base: workflowHead(root), release_id: assets.release_id, initial_wiki: sourceWikiHashes(root) };
    if ((job.refresh_from ?? job.release_id) !== assets.release_id) throw new InputError('OPENVIKING_BINDING_MISMATCH');
    const client = new OpenVikingClient();
    if (refresh) {
      if (job.skill_commit) throw new InputError('OPENVIKING_REFRESH_NOT_ALLOWED: resume the prepared commit with sync');
      const { head } = await readProjectHead(client, project);
      job.base = workflowHead(root);
      job.release_id = head.release_id;
      job.refresh_from = assets.release_id;
    } else {
      if (!existed) saveJob(path, job);
      await client.identity(project);
    }
    // 刷新只在最终绑定时切换会话版本。中断后按已验证的候选继续，不能改绑到另一条发布链。
    if (job.refresh_from && !await releaseIsAncestor(client, project, job.refresh_from, job.release_id)) {
      throw new InputError('OPENVIKING_RELEASE_DIVERGED');
    }
    const manifest = await loadRelease(client, project, job.release_id);
    assertReleaseScope(project, manifest);
    const cache = await cacheRelease(root, client, project, job.release_id, manifest);
    const managed = manifest.files.filter(file => isProjectSkillPath(file.path));
    const materializedPath = join(root, '.agent-memory', 'openviking', 'materialized.json');
    const previous: AssetFile[] | undefined = existsSync(materializedPath) ? JSON.parse(readFileSync(materializedPath, 'utf8')).files : undefined;
    const bytes = new Map(managed.map(file => [file.path, readFileSync(join(cache, 'assets', file.path))]));
    let verifiedClean = false;
    if (!job.skill_commit) {
      assertManagedClean(root);
      verifiedClean = true;
      if ((existed || refresh) && workflowHead(root) !== job.base) throw new InputError('OPENVIKING_LOCAL_ADVANCED');
      const removed = await checkLocalAssetBaseline(root, job.base, manifest, previous, client, project);
      job.skill_commit = createAssetCommit(root, job.base, managed, bytes, removed, 'chore: 同步 OpenViking 项目资产 ' + job.release_id.slice(0, 12));
      saveJob(path, job);
    }
    for (const step of session.steps) if (step.command) bindWorkflowSkill(root, step.command, job.skill_commit, project.skills_root);
    changed(id, change.revision, store.status(id).revision);
    applyAssetCommit(root, job.base, job.skill_commit, { verifiedClean });
    const bound = store.bindAssets(id, {
      release_id: job.release_id, manifest_sha256: job.release_id, skill_commit: job.skill_commit,
      ...(project.skills_root && { skills_root: project.skills_root }),
    }, change, job.refresh_from);
    saveJob(materializedPath, { release_id: job.release_id, files: managed });
    return bound;
  });
}

interface FinishJob {
  policy_sha256?: string;
  resolution?: { release: string; commit: string };
  created_at: string; base_release: string; base_commit: string; local_head: string;
  review?: { session: string; evidence: number; runs: ReviewedRun[]; signals: SkillSignal[] };
  scenario_inputs?: Record<string, FrozenScenarios>;
  candidate_commit?: string; apply_base?: string; replay_ids: string[]; validation_id?: string;
  manifest?: ProjectManifest; expected_head?: string;
  wiki_consumed?: WikiPublicationChanges;
  memory_consumed?: Record<string, MemorySelection>;
  published_release?: string;
}

export async function finishSession(root: string, store: WorkflowStore, id: string, change: Mutation, candidateCommit?: string) {
  const session = store.status(id);
  const assets = session.openviking;
  if (!assets || assets.phase !== 'ready' || !assets.skill_commit || session.status !== 'completed') throw new InputError('OPENVIKING_SESSION_NOT_COMPLETED');
  const project = readProject(root);
  if (!project || project.project_id !== assets.project_id) throw new InputError('OPENVIKING_BINDING_MISMATCH');
  if (['no_change', 'published', 'abandoned'].includes(assets.publication?.state ?? '')) return { session_id: id, orchestration_revision: session.revision, openviking: assets, replayed: true };
  const folder = join(root, '.agent-memory', 'openviking', 'jobs', workflowId(id, 'Session ID'));
  return locked(folder, async () => {
    // 旧的 running 回执只能说明曾经获得执行权，不能用于失败后的再次上传。
    changed(id, change.revision, store.status(id).revision);
    const started = store.recordAssetPublication(id, { state: 'running' }, change);
    const fence = { ...change, revision: started.orchestration_revision, requestId: undefined };
    try {
      if (project.enabled === false) return store.recordAssetPublication(id, { state: 'failed', error: 'OPENVIKING_DISABLED' }, fence);
      if (assets.skills_root && assets.skills_root !== project.skills_root) throw new InputError('OPENVIKING_SKILLS_ROOT_MISMATCH: restore the Session Skill root ' + assets.skills_root);
      const path = join(folder, 'finish.json');
      const job: FinishJob = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {
        created_at: new Date().toISOString(), base_release: assets.release_id, base_commit: assets.skill_commit!, local_head: workflowHead(root), replay_ids: [],
      };
      saveJob(path, job);
      assertManagedClean(root);
      const client = new OpenVikingClient();
      await client.identity(project);
      if (job.manifest && job.expected_head) {
        const release = sha256(manifestBytes(job.manifest));
        const latest = await readProjectHead(client, project);
        if (await releaseIsAncestor(client, project, release, latest.head.release_id)) {
          await loadRelease(client, project, release);
          acknowledgeKnowledge(root, job.wiki_consumed ?? {}, job.memory_consumed ?? {});
          return { ...store.recordAssetPublication(id, { state: 'published', release_id: release }, fence), current_head: latest.head, published_release: release };
        }
      }
      const base = await loadRelease(client, project, job.base_release);
      assertReleaseScope(project, base);
      if (job.manifest) assertReleaseScope(project, job.manifest);
      const cache = await cacheRelease(root, client, project, job.base_release, base);
      const prepare: PrepareJob = JSON.parse(readFileSync(join(folder, 'prepare.json'), 'utf8'));
      const baseBytes = new Map<string, Buffer>();
      for (const file of base.files) baseBytes.set(file.path, file.path.startsWith('memory/')
        ? await downloadAsset(client, project, file) : readFileSync(join(cache, 'assets', file.path)));
      const policyPath = project.evolution_policy;
      const policy = policyPath && readPolicy(root, policyPath);
      const evolutionTargets = policy ? policy.targets.filter(target => !project.skills_root || target.entry.startsWith(project.skills_root + '/')) : [];
      const targetSignals = new Map<string, SkillSignal[]>();
      const policyInputs = new Map<string, string>();
      if (policyPath) {
        const inputs = [policyPath, ...evolutionTargets.flatMap(target => [target.runner, target.scenarios])];
        requireCommittedPolicyFiles(root, inputs);
        for (const input of new Set(inputs)) policyInputs.set(input, sha256(readFileSync(join(root, input))));
        const policyHash = sha256(stableJson(inputs.map(path => [path, policyInputs.get(path)])));
        if (job.policy_sha256 && job.policy_sha256 !== policyHash) throw new InputError('OPENVIKING_POLICY_CHANGED');
        job.policy_sha256 = policyHash; saveJob(path, job);
      } else if (job.policy_sha256) throw new InputError('OPENVIKING_POLICY_CHANGED');
      if (evolutionTargets.length) {
        if (!job.review) {
          job.review = await reviewSession(root, id, { model: () => createModelClient(root) }); saveJob(path, job);
        }
        const signals = job.review.signals.filter(signal => ['correction', 'error', 'retry', 'verified_fix', 'workflow_issue'].includes(signal.kind));
        for (const signal of signals) {
          const runs = job.review.runs.filter(run => signal.runIds.includes(run.id) && run.skillRef && run.skillReads?.files.some(file => file.path === run.skillRef!.entry));
          const sources = new Set(runs.flatMap(run => [run.source, run.skillReads?.source, run.knowledgeReads?.source, run.retryOf ? run.source + ':retry' : undefined]).filter(Boolean));
          if (!runs.length || signal.sources.some(source => !sources.has(source))) throw new InputError('OPENVIKING_SIGNAL_SOURCE_INVALID');
          for (const run of runs) {
            const entry = `${run.skillRef!.package_path}/${run.skillRef!.entry}`;
            if (project.skills_root && !entry.startsWith(project.skills_root + '/')) continue;
            if (!evolutionTargets.some(target => target.entry === entry)) throw new InputError('OPENVIKING_EVOLUTION_TARGET_MISSING: ' + entry);
            targetSignals.set(entry, [...targetSignals.get(entry) ?? [], signal]);
          }
        }
      }
      const knowledgePath = join(folder, 'knowledge-input.json');
      if (!existsSync(knowledgePath)) {
        const exportedWiki = exportWiki(root, base, prepare.initial_wiki);
        const exportedMemory = exportMemory(root, base);
        saveJob(knowledgePath, { wiki: exportedWiki.wiki, memory: exportedMemory.memory,
          wiki_consumed: exportedWiki.consumed, memory_consumed: exportedMemory.consumed,
          bodies: [...exportedWiki.bodies, ...exportedMemory.bodies].map(([path, body]) => [path, body.toString('base64')]) });
      }
      const input: { wiki: ProjectManifest['wiki']; memory: ProjectManifest['memory']; wiki_consumed: WikiPublicationChanges;
        memory_consumed: Record<string, MemorySelection>; bodies: Array<[string, string]> } = JSON.parse(readFileSync(knowledgePath, 'utf8'));
      const wiki = { wiki: input.wiki, consumed: input.wiki_consumed,
        bodies: new Map(input.bodies.filter(([path]) => path.startsWith('wiki/')).map(([path, body]) => [path, Buffer.from(body, 'base64')])) };
      const memory = { memory: input.memory, consumed: input.memory_consumed,
        bodies: new Map(input.bodies.filter(([path]) => path.startsWith('memory/')).map(([path, body]) => [path, Buffer.from(body, 'base64')])) };
      job.wiki_consumed ??= wiki.consumed; job.memory_consumed ??= memory.consumed;
      const knowledgeChanged = [...wiki.bodies, ...memory.bodies].some(([path, body]) => sha256(body) !== base.files.find(file => file.path === path)?.sha256) ||
        stableJson(wiki.wiki) !== stableJson(base.wiki) || stableJson(memory.memory) !== stableJson(base.memory);
      if (!targetSignals.size && !knowledgeChanged && !job.manifest) {
        acknowledgeKnowledge(root, wiki.consumed, memory.consumed);
        return store.recordAssetPublication(id, { state: 'no_change' }, fence);
      }
      const snapshot = evolutionTargets.length ? await freezeKnowledge(join(folder, 'knowledge'), cache, client, project, base) : undefined;
      if (!job.candidate_commit) {
        const allowedHeads = new Set([job.local_head]);
        for (const target of evolutionTargets.filter(target => targetSignals.has(target.entry))) {
          const stateFile = join(folder, sha256(target.entry) + '-evolution', 'state.json');
          if (existsSync(stateFile)) {
            const state = JSON.parse(readFileSync(stateFile, 'utf8'));
            for (const round of state.rounds ?? []) if (round.replay) allowedHeads.add(readSkillReplayReceipt(root, round.replay).candidate);
          }
        }
        if (!allowedHeads.has(workflowHead(root))) throw new InputError('OPENVIKING_LOCAL_ADVANCED');
        const pinned = skillAssets(root, job.base_commit);
        const current = skillAssets(root, job.local_head);
        if (stableJson(pinned.files) !== stableJson(current.files)) throw new InputError('OPENVIKING_UNVERIFIED_SKILL_CHANGES');
        for (const target of evolutionTargets.filter(target => targetSignals.has(target.entry))) {
          if (!snapshot || !job.review) throw new InputError('OPENVIKING_REPLAY_REQUIRED');
          const review = { ...job.review, signals: targetSignals.get(target.entry) };
          const reviewPath = join(folder, sha256(target.entry) + '-review.json');
          saveJob(reviewPath, review);
          const outputDir = join(folder, sha256(target.entry) + '-evolution');
          job.scenario_inputs ??= {};
          const frozen = job.scenario_inputs[target.entry] ??= await prepareEvolutionScenarios(
            root, job.local_head, target, outputDir, snapshot.path, review.signals!);
          saveJob(path, job);
          if ('skipped' in frozen) continue;
          const runTarget = frozenScenarioTarget(root, target, outputDir, frozen);
          const statePath = join(outputDir, 'state.json');
          let state;
          if (existsSync(statePath)) state = JSON.parse(readFileSync(statePath, 'utf8'));
          else {
            const driverPath = findProjectSkillAsset(base.files, 'workflow-evolve', 'scripts/evolve-loop.mjs');
            if (!driverPath) throw new InputError('OPENVIKING_DRIVER_MISSING');
            const driver = join(cache, 'assets', driverPath);
            const cli = join(bundle, 'dist', 'workflow-cli.js');
            const output = execFileSync(process.execPath, [driver, '--skill', target.entry, '--scenarios', runTarget.scenarios, '--runner', target.runner,
              '--memory-cli', cli, '--iterations', '1', '--auto', '--review', reviewPath, '--output-dir', outputDir,
              '--bank', join(outputDir, 'scenario-bank.json')], {
              cwd: root, encoding: 'utf8', windowsHide: true, timeout: 1_800_000, maxBuffer: 16 * 1024 * 1024,
              env: { ...process.env, EVOLVE_CLI: cli, AGENT_MEMORY_CLI: cli,
                EVOLVE_KNOWLEDGE_SNAPSHOT: snapshot.path, AGENT_MEMORY_DB: join(snapshot.path, 'memory.db') }, stdio: ['pipe', 'pipe', 'pipe'],
            });
            state = JSON.parse(output);
          }
          if (state.status !== 'completed' || state.rounds.some((round: { status: string }) => !['applied', 'converged', 'no_signals'].includes(round.status))) {
            throw new InputError('OPENVIKING_EVOLUTION_REJECTED');
          }
          for (const round of state.rounds) if (round.replay) {
            const receipt = readSkillReplayReceipt(root, round.replay);
            if (!receipt.sources.every(source => review.signals!.some(signal => signal.sources.includes(source)))) throw new InputError('OPENVIKING_SIGNAL_SOURCE_INVALID');
            if (!job.replay_ids.includes(receipt.id)) job.replay_ids.push(receipt.id);
          }
          if (frozenKnowledgeHash(snapshot.path) !== snapshot.hash) throw new InputError('OPENVIKING_FROZEN_KNOWLEDGE_CHANGED');
          saveJob(path, job);
        }
        job.candidate_commit = workflowHead(root); saveJob(path, job);
      }
      if (candidateCommit) {
        if (assets.publication?.state !== 'conflict' || !existsSync(join(folder, 'theirs.json'))) throw new InputError('OPENVIKING_RESOLUTION_NOT_EXPECTED');
        const commit = gitText(root, ['rev-parse', '--verify', '--end-of-options', candidateCommit + '^{commit}']);
        const changed = gitText(root, ['diff', '--no-renames', '--name-only', '-z', job.candidate_commit, commit, '--']).split('\0').filter(Boolean);
        if (changed.some(path => !isProjectSkillPath(path) || project.skills_root && !path.startsWith(project.skills_root + '/'))) {
          throw new InputError('OPENVIKING_CANDIDATE_UNMANAGED_CHANGES');
        }
        const theirs: ProjectManifest = JSON.parse(readFileSync(join(folder, 'theirs.json'), 'utf8'));
        // 保留原始 ours 和共同基线。只有完成三方合并后才能推进 parent。
        job.resolution = { release: sha256(manifestBytes(theirs)), commit };
        saveJob(path, job);
      }
      const candidate = skillAssets(root, job.candidate_commit);
      const baseSkills = base.files.filter(file => isProjectSkillPath(file.path));
      const changedSkillPaths = [...new Set([...baseSkills, ...candidate.files].map(file => file.path))].filter(path =>
        stableJson(baseSkills.find(file => file.path === path)) !== stableJson(candidate.files.find(file => file.path === path)));
      const affected = evolutionTargets.filter(target => changedSkillPaths.some(path => path.startsWith(dirname(target.entry).replaceAll('\\', '/') + '/')));
      if (changedSkillPaths.some(path => !affected.some(target => path.startsWith(dirname(target.entry).replaceAll('\\', '/') + '/')))) {
        throw new InputError('OPENVIKING_EVOLUTION_TARGET_MISSING');
      }
      // 仅发布知识的任务也可能已经合入并验证了远端 Skill，无本地演进回执。
      const verifiedMerge = job.manifest?.verification.kind === 'knowledge' && job.manifest.verification.validation_id &&
        job.manifest.source_commit === job.candidate_commit && job.manifest.parent !== job.base_release;
      if (affected.length && !job.replay_ids.length && !verifiedMerge) throw new InputError('OPENVIKING_REPLAY_REQUIRED');
      if (!changedSkillPaths.length && !knowledgeChanged && !job.manifest) {
        acknowledgeKnowledge(root, wiki.consumed, memory.consumed);
        return store.recordAssetPublication(id, { state: 'no_change' }, fence);
      }
      let bytes = new Map(baseBytes);
      for (const path of [...bytes.keys()]) if (isProjectSkillPath(path) || !wiki.wiki.some(item => item.path === path) && !memory.memory.some(item => item.path === path)) bytes.delete(path);
      for (const [path, body] of [...candidate.bytes, ...wiki.bodies, ...memory.bodies]) bytes.set(path, body);
      if (job.manifest) bytes = new Map(job.manifest.files.map(file => [file.path, readFileSync(join(folder, 'candidate-assets', file.path))]));
      let manifest: ProjectManifest = job.manifest ?? { ...base, created_at: job.created_at, source_commit: job.candidate_commit, parent: job.base_release,
        cli_version: cliVersion, files: [...candidate.files, ...[...bytes].filter(([path]) => !isProjectSkillPath(path)).map(([path, body]) => fileRecord(path, body))],
        wiki: wiki.wiki, memory: memory.memory,
        verification: { kind: affected.length ? 'evolved' : 'knowledge', session_id: id, replay_ids: job.replay_ids, validation_id: null } };
      for (let competition = 0; competition < 2; competition++) {
        const latest = await readProjectHead(client, project);
        const resolution = job.resolution?.release === latest.head.release_id ? job.resolution : undefined;
        const localHead = workflowHead(root);
        if (localHead !== job.local_head && localHead !== job.candidate_commit && localHead !== job.apply_base &&
            localHead !== resolution?.commit && !job.replay_ids.some(id => readSkillReplayReceipt(root, id).candidate === localHead)) {
          throw new InputError('OPENVIKING_LOCAL_ADVANCED');
        }
        if (latest.head.release_id !== manifest.parent) {
          const theirs = await loadRelease(client, project, latest.head.release_id);
          assertReleaseScope(project, theirs);
          const theirBytes = new Map<string, Buffer>();
          for (const file of theirs.files) theirBytes.set(file.path, await downloadAsset(client, project, file));
          // CAS 再次竞争时，前一次已合入的远端版本才是共同基线。
          const mergeBase = manifest.parent && manifest.parent !== job.base_release
            ? await loadRelease(client, project, manifest.parent) : base;
          const mergeBytes = mergeBase === base ? baseBytes : new Map<string, Buffer>();
          if (mergeBase !== base) {
            for (const file of mergeBase.files) {
              if (isProjectSkillPath(file.path)) mergeBytes.set(file.path, await downloadAsset(client, project, file));
            }
          }
          saveJob(join(folder, 'base.json'), mergeBase); saveJob(join(folder, 'ours.json'), manifest); saveJob(join(folder, 'theirs.json'), theirs);
          for (const [path, body] of bytes) {
            const file = join(folder, 'conflict-assets', path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body);
          }
          const merged = mergeProjectAssets(mergeBase, manifest, theirs, mergeBytes, bytes, theirBytes, join(folder, 'merge-' + competition),
            resolution && skillAssets(root, resolution.commit));
          manifest = { ...merged.manifest, parent: latest.head.release_id }; bytes = merged.bytes;
          const files = manifest.files.filter(file => isProjectSkillPath(file.path));
          const current = skillAssets(root, localHead);
          const removed = current.files.filter(file => !files.some(item => item.path === file.path)).map(file => file.path);
          manifest.source_commit = createAssetCommit(root, localHead, files, bytes, removed, 'chore: 合并 OpenViking 并发项目资产');
        }
        const changed = [...new Set([...base.files, ...manifest.files].filter(file => isProjectSkillPath(file.path)).map(file => file.path))]
          .filter(path => stableJson(manifest.files.find(file => file.path === path)) !== stableJson(base.files.find(file => file.path === path))).map(path => ({ path }));
        const targets = evolutionTargets.filter(target => affected.includes(target) ||
          changed.some(file => file.path.startsWith(dirname(target.entry).replaceAll('\\', '/') + '/')));
        if (changed.some(file => !targets.some(target => file.path.startsWith(dirname(target.entry).replaceAll('\\', '/') + '/')))) throw new InputError('OPENVIKING_EVOLUTION_TARGET_MISSING');
        if (snapshot) {
          const frozenTargets = targets.map(target => {
            const outputDir = join(folder, sha256(target.entry) + '-evolution');
            let input = job.scenario_inputs?.[target.entry];
            if (input ? 'skipped' in input : !targetSignals.has(target.entry)) {
              input = freezePolicyScenarios(root, job.local_head, target, outputDir, policyInputs.get(target.scenarios)!, input?.sources);
              (job.scenario_inputs ??= {})[target.entry] = input;
              saveJob(path, job);
            }
            return frozenScenarioTarget(root, target, outputDir, input);
          });
          const validation = verifySkillCommit(root, manifest.source_commit, frozenTargets, snapshot.path);
          for (const [index, proof] of validation.targets.entries()) {
            const frozen = job.scenario_inputs![proof.entry];
            if (proof.runner_sha256 !== policyInputs.get(targets[index].runner) || !('sha256' in frozen) || proof.scenarios_sha256 !== frozen.sha256) {
              throw new InputError('OPENVIKING_REPLAY_INPUT_CHANGED: ' + proof.entry);
            }
          }
          job.validation_id = validation.id; manifest.verification.validation_id = validation.id;
        }
        job.candidate_commit = manifest.source_commit;
        job.apply_base = localHead;
        job.manifest = manifest; job.expected_head = latest.raw.toString('base64');
        writeFileSync(join(folder, 'manifest.bin'), manifestBytes(manifest));
        for (const [name, body] of bytes) {
          const target = join(folder, 'candidate-assets', name); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, body);
        }
        saveJob(path, job);
        assertManagedClean(root);
        applyAssetCommit(root, localHead, job.candidate_commit!, { verifiedClean: true });
        try {
          const head = await publishRelease(client, project, manifest, bytes, latest.raw);
          job.published_release = sha256(manifestBytes(manifest)); saveJob(path, job);
          acknowledgeKnowledge(root, job.wiki_consumed ?? {}, job.memory_consumed ?? {});
          return { ...store.recordAssetPublication(id, { state: 'published', release_id: job.published_release }, fence), current_head: head, published_release: job.published_release };
        } catch (error) {
          if (!(error instanceof OpenVikingError) || error.code !== 'OPENVIKING_PUBLICATION_CONFLICT' || competition === 1) throw error;
        }
      }
      throw new InputError('OPENVIKING_PUBLICATION_CONFLICT');
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('OPENVIKING_') ? error.message : 'OPENVIKING_FINISH_FAILED';
      store.recordAssetPublication(id, { state: /CONFLICT/.test(message) ? 'conflict' : 'failed', error: message }, fence);
      if (error instanceof OpenVikingError) throw error;
      throw new InputError(message, { cause: error });
    }
  });
}
