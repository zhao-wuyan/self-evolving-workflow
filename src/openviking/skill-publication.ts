import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, RM_RETRY_OPTIONS } from '../common.js';
import { WorkflowStore, workflowDbPath } from '../workflow-runtime.js';
import {
  isProjectSkillPath, projectSkillRootOf, workflowHead, workflowRecord,
  type ProjectSkillRoot,
} from '../workflow-skills.js';
import {
  assetPath, digest, downloadAsset, loadRelease, manifestBytes, publishRelease,
  readProjectHead, releaseIsAncestor, sha256, stableJson, type ProgressReporter,
} from './assets.js';
import { OpenVikingClient } from './client.js';
import { connectionConfig, readPolicy, readProject, replaceJson, validateProject } from './config.js';
import { assertManagedClean, skillAssets } from './git.js';
import { requireCommittedPolicyFiles } from './policy.js';
import type { AssetFile, OpenVikingProject, ProjectHead, ProjectManifest } from './types.js';

const bundle = fileURLToPath(new URL('../../', import.meta.url));
const cliVersion: string = JSON.parse(readFileSync(join(bundle, 'package.json'), 'utf8')).version;

export interface SkillAssetMove {
  from: string;
  to: string;
  mode: AssetFile['mode'];
  size: number;
  sha256: string;
}

export interface SkillDiffSummary {
  remote_roots: ProjectSkillRoot[];
  local_roots: ProjectSkillRoot[];
  root_migration?: { from: ProjectSkillRoot; to: ProjectSkillRoot };
  moved: SkillAssetMove[];
  added: string[];
  modified: string[];
  removed: string[];
  unchanged: number;
}

interface SkillPreview {
  schema_version: 'openviking-skills-preview/1.0';
  destination: { url: string; project: OpenVikingProject };
  base_release: string;
  expected_head: string;
  source_commit: string;
  created_at: string;
  files: AssetFile[];
  allow_remote_drift: boolean;
}

interface MaterializedState {
  release_id: string;
  files: AssetFile[];
}

export interface SkillPublicationPreviewResult {
  state: 'no_change' | 'preview';
  approval?: string;
  base_release: string;
  source_commit: string;
  destination?: { url: string; project: OpenVikingProject };
  remote_checked: true;
  remote_drift?: boolean;
  diff: SkillDiffSummary;
  requires_confirmation?: true;
  guidance?: string;
  next_action?: { argv: string[] };
}

export interface SkillPublicationResult {
  state: 'published';
  release_id: string;
  current_head: ProjectHead;
  replayed: boolean;
  files: number;
  rebound_preparing_sessions?: Array<{ session_id: string; orchestration_revision: number }>;
}

function sameAsset(a: AssetFile | undefined, b: AssetFile | undefined): boolean {
  return a?.mode === b?.mode && a?.size === b?.size && a?.sha256 === b?.sha256;
}

function collectSkillRoots(files: readonly AssetFile[]): ProjectSkillRoot[] {
  const roots = new Set<ProjectSkillRoot>();
  for (const file of files) {
    const root = projectSkillRootOf(file.path);
    if (root) roots.add(root);
  }
  return [...roots].sort();
}

function relativeSkillPath(path: string): string {
  const root = projectSkillRootOf(path);
  return root ? path.slice(root.length + 1) : path;
}

export function classifySkillChanges(remoteFiles: readonly AssetFile[], localFiles: readonly AssetFile[]): SkillDiffSummary {
  const remoteRoots = collectSkillRoots(remoteFiles);
  const localRoots = collectSkillRoots(localFiles);
  const remoteByPath = new Map(remoteFiles.map(file => [file.path, file]));
  const localByPath = new Map(localFiles.map(file => [file.path, file]));
  const modified: string[] = [];
  const remoteOnly: AssetFile[] = [];
  const localOnly: AssetFile[] = [];
  let unchanged = 0;

  for (const file of localFiles) {
    const remote = remoteByPath.get(file.path);
    if (!remote) localOnly.push(file);
    else if (sameAsset(file, remote)) unchanged++;
    else modified.push(file.path);
  }
  for (const file of remoteFiles) {
    if (!localByPath.has(file.path)) remoteOnly.push(file);
  }

  // 按根目录内相对路径 + 逐字节哈希配对纯目录迁移，其余归入新增或删除。
  const remoteByRel = new Map<string, AssetFile[]>();
  for (const file of remoteOnly) {
    const rel = relativeSkillPath(file.path);
    const list = remoteByRel.get(rel);
    if (list) list.push(file);
    else remoteByRel.set(rel, [file]);
  }
  const moved: SkillAssetMove[] = [];
  const matchedRemote = new Set<string>();
  const added: string[] = [];
  for (const file of localOnly) {
    const candidates = remoteByRel.get(relativeSkillPath(file.path));
    const match = candidates?.find(item => !matchedRemote.has(item.path) && sameAsset(item, file));
    if (match) {
      matchedRemote.add(match.path);
      moved.push({ from: match.path, to: file.path, mode: file.mode, size: file.size, sha256: file.sha256 });
    } else {
      added.push(file.path);
    }
  }
  const removed = remoteOnly.filter(file => !matchedRemote.has(file.path)).map(file => file.path).sort();
  added.sort();
  modified.sort();
  moved.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));

  const rootMigration = remoteRoots.length === 1 && localRoots.length === 1 && remoteRoots[0] !== localRoots[0]
    ? { from: remoteRoots[0], to: localRoots[0] }
    : undefined;
  return {
    remote_roots: remoteRoots,
    local_roots: localRoots,
    ...(rootMigration ? { root_migration: rootMigration } : {}),
    moved,
    added,
    modified,
    removed,
    unchanged,
  };
}

function projectForPublication(root: string): OpenVikingProject {
  const project = readProject(root);
  if (!project) throw new InputError('OPENVIKING_PROJECT_REQUIRED: run openviking init first');
  if (project.enabled === false) throw new InputError('OPENVIKING_DISABLED');
  return project;
}

function readMaterialized(root: string): MaterializedState | undefined {
  const path = join(root, '.agent-memory', 'openviking', 'materialized.json');
  if (!existsSync(path)) return undefined;
  const parsed = workflowRecord(JSON.parse(readFileSync(path, 'utf8')), 'materialized state');
  if (typeof parsed.release_id !== 'string' || !Array.isArray(parsed.files)) return undefined;
  return { release_id: parsed.release_id, files: parsed.files as AssetFile[] };
}

function saveMaterialized(root: string, releaseId: string, files: AssetFile[]): void {
  const path = join(root, '.agent-memory', 'openviking', 'materialized.json');
  replaceJson(path, existsSync(path) ? readFileSync(path) : undefined, { release_id: releaseId, files });
}

function rebindStuckPreparingSessions(root: string, projectId: string, baseRelease: string, nextRelease: string) {
  if (!existsSync(workflowDbPath(root))) return [];
  const store = new WorkflowStore(root);
  try {
    return store.rebindPreparingAssets(projectId, baseRelease, nextRelease, id => {
      const folder = join(root, '.agent-memory', 'openviking', 'jobs', id);
      if (existsSync(join(folder, 'lock.json'))) return false;
      const path = join(folder, 'prepare.json');
      if (existsSync(path)) {
        const job = JSON.parse(readFileSync(path, 'utf8')) as { skill_commit?: string; release_id: string };
        if (job.skill_commit || job.release_id !== baseRelease) return false;
        rmSync(path, { force: true, ...RM_RETRY_OPTIONS });
      }
      return true;
    });
  } finally {
    store.close();
  }
}

function verifyPolicyBaseline(root: string, project: OpenVikingProject): void {
  if (!project.evolution_policy) return;
  const policy = readPolicy(root, project.evolution_policy);
  const targets = policy.targets.filter(target => !project.skills_root || target.entry.startsWith(project.skills_root + '/'));
  const files = [project.evolution_policy, ...targets.flatMap(target => [target.entry, target.runner, target.scenarios])];
  requireCommittedPolicyFiles(root, files);
}

function validateLocalSkillBaseline(root: string, commit: string, remoteSkillCount: number) {
  const local = skillAssets(root, commit);
  const roots = collectSkillRoots(local.files);
  if (roots.length > 1) {
    throw new InputError('OPENVIKING_MULTIPLE_SKILL_ROOTS: ' + roots.join(', ') + ' (select one with evolve openviking config --skills-root <path>)');
  }
  if (!local.files.length && remoteSkillCount > 0) {
    throw new InputError('OPENVIKING_SKILLS_EMPTY: refusing to publish empty Skill baseline');
  }
  return local;
}

function readPreview(path: string): SkillPreview {
  const value = workflowRecord(JSON.parse(readFileSync(path, 'utf8')), 'Skill publication preview');
  const destination = workflowRecord(value.destination, 'Skill publication destination');
  if (value.schema_version !== 'openviking-skills-preview/1.0' || typeof destination.url !== 'string' ||
      typeof value.expected_head !== 'string' || typeof value.created_at !== 'string' ||
      !Number.isFinite(Date.parse(value.created_at)) || typeof value.source_commit !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.source_commit) ||
      typeof value.allow_remote_drift !== 'boolean' || !Array.isArray(value.files) || !value.files.length) {
    throw new InputError('OPENVIKING_PREVIEW_STALE');
  }
  const files: AssetFile[] = value.files.map(raw => {
    const file = workflowRecord(raw, 'Skill asset');
    if (typeof file.path !== 'string' || !isProjectSkillPath(file.path) ||
        !['100644', '100755'].includes(String(file.mode)) ||
        !Number.isSafeInteger(file.size) || Number(file.size) < 0) {
      throw new InputError('OPENVIKING_PREVIEW_STALE');
    }
    assetPath(file.path);
    digest(file.sha256);
    return { path: file.path, mode: file.mode as AssetFile['mode'], size: Number(file.size), sha256: file.sha256 as string };
  });
  return {
    schema_version: value.schema_version,
    destination: { url: destination.url, project: validateProject(destination.project) },
    base_release: digest(value.base_release),
    expected_head: value.expected_head,
    source_commit: value.source_commit,
    created_at: value.created_at,
    files,
    allow_remote_drift: value.allow_remote_drift,
  };
}

function candidateManifest(base: ProjectManifest, plan: SkillPreview, approval: string): ProjectManifest {
  const nonSkillFiles = base.files.filter(file => !isProjectSkillPath(file.path));
  const files = [...plan.files, ...nonSkillFiles].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    ...base,
    parent: plan.base_release,
    created_at: plan.created_at,
    source_commit: plan.source_commit,
    cli_version: cliVersion,
    upstream: { cli_version: cliVersion, skills_sha256: sha256(stableJson(plan.files)) },
    files,
    wiki: base.wiki,
    memory: base.memory,
    verification: { kind: 'bootstrap', session_id: null, replay_ids: [], validation_id: null, approval },
  };
}

export async function previewSkillPublication(
  root: string,
  options?: { force?: boolean },
): Promise<SkillPublicationPreviewResult> {
  const project = projectForPublication(root);
  assertManagedClean(root);
  const sourceCommit = workflowHead(root);
  verifyPolicyBaseline(root, project);
  const destination = { url: connectionConfig().url, project };
  const client = new OpenVikingClient();
  const { head, raw } = await readProjectHead(client, project);
  const base = await loadRelease(client, project, head.release_id);
  const remoteSkills = base.files.filter(file => isProjectSkillPath(file.path));
  const local = validateLocalSkillBaseline(root, sourceCommit, remoteSkills.length);
  const diff = classifySkillChanges(remoteSkills, local.files);

  if (stableJson(local.files) === stableJson(remoteSkills)) {
    return { state: 'no_change', base_release: head.release_id, source_commit: sourceCommit, remote_checked: true, diff };
  }

  const materialized = readMaterialized(root);
  const remoteDrift = Boolean(materialized && stableJson(remoteSkills) !== stableJson(materialized.files));
  if (remoteDrift && !options?.force) {
    throw new InputError(
      `OPENVIKING_REMOTE_SKILLS_DRIFT: remote Skills changed since last materialized release ${materialized!.release_id.slice(0, 12)} -> ${head.release_id.slice(0, 12)}; review remote changes or pass --force`,
    );
  }

  const plan: SkillPreview = {
    schema_version: 'openviking-skills-preview/1.0',
    destination,
    base_release: head.release_id,
    expected_head: raw.toString('base64'),
    source_commit: sourceCommit,
    created_at: new Date().toISOString(),
    files: local.files,
    allow_remote_drift: Boolean(options?.force),
  };
  const approval = sha256(stableJson(plan));
  const previewPath = join(root, '.agent-memory', 'openviking', 'skill-publications', approval + '.json');
  replaceJson(previewPath, existsSync(previewPath) ? readFileSync(previewPath) : undefined, plan);
  return {
    state: 'preview',
    approval,
    base_release: plan.base_release,
    source_commit: plan.source_commit,
    destination,
    remote_checked: true,
    remote_drift: remoteDrift,
    diff,
    requires_confirmation: true,
    guidance: 'Present this exact Skill baseline diff and destination. Publish only when the user has authorized updating the remote Skill baseline; remote Wiki and shared Memory are preserved.',
    next_action: { argv: ['evolve', 'openviking', 'skills', 'publish', '--root', root, '--approval', approval] },
  };
}

export async function publishSkillPublication(
  root: string,
  approval: string,
  onProgress?: ProgressReporter,
): Promise<SkillPublicationResult> {
  const project = projectForPublication(root);
  const previewPath = join(root, '.agent-memory', 'openviking', 'skill-publications', digest(approval) + '.json');
  if (!existsSync(previewPath)) throw new InputError('OPENVIKING_PREVIEW_REQUIRED: preview Skill publication first');
  const plan = readPreview(previewPath);
  if (sha256(stableJson(plan)) !== approval ||
      stableJson(plan.destination) !== stableJson({ url: connectionConfig().url, project })) {
    throw new InputError('OPENVIKING_PREVIEW_STALE: preview the exact destination again');
  }

  assertManagedClean(root);
  if (workflowHead(root) !== plan.source_commit) {
    throw new InputError('OPENVIKING_LOCAL_CHANGED: Git HEAD changed since preview; preview the Skill baseline again');
  }
  verifyPolicyBaseline(root, project);
  const local = validateLocalSkillBaseline(root, plan.source_commit, plan.files.length);
  if (stableJson(local.files) !== stableJson(plan.files)) {
    throw new InputError('OPENVIKING_LOCAL_CHANGED: preview the Skill baseline again');
  }

  const client = new OpenVikingClient();
  const base = await loadRelease(client, project, plan.base_release);
  const manifest = candidateManifest(base, plan, approval);
  const release = sha256(manifestBytes(manifest));
  const latest = await readProjectHead(client, project);
  if (await releaseIsAncestor(client, project, release, latest.head.release_id)) {
    await loadRelease(client, project, release);
    if (latest.head.release_id === release) saveMaterialized(root, release, local.files);
    const rebound = rebindStuckPreparingSessions(root, project.project_id, plan.base_release, release);
    return {
      state: 'published',
      release_id: release,
      current_head: latest.head,
      replayed: true,
      files: local.files.length,
      ...(rebound.length ? { rebound_preparing_sessions: rebound } : {}),
    };
  }
  if (latest.raw.toString('base64') !== plan.expected_head) {
    throw new InputError('OPENVIKING_PUBLICATION_CONFLICT: remote head changed; preview again');
  }

  const bodies = new Map<string, Buffer>(local.bytes);
  for (const file of manifest.files) {
    if (!bodies.has(file.path)) bodies.set(file.path, await downloadAsset(client, project, file));
  }
  assertManagedClean(root);
  if (workflowHead(root) !== plan.source_commit) {
    throw new InputError('OPENVIKING_LOCAL_CHANGED: Git HEAD changed during publish; preview again');
  }
  const head = await publishRelease(client, project, manifest, bodies, latest.raw, onProgress);
  await loadRelease(client, project, release);
  saveMaterialized(root, head.release_id, local.files);
  const rebound = rebindStuckPreparingSessions(root, project.project_id, plan.base_release, head.release_id);
  return {
    state: 'published',
    release_id: release,
    current_head: head,
    replayed: false,
    files: local.files.length,
    ...(rebound.length ? { rebound_preparing_sessions: rebound } : {}),
  };
}
