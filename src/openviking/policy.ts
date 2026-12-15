import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InputError } from '../common.js';
import { workflowHead, workflowPath } from '../workflow-skills.js';
import { sha256, stableJson } from './assets.js';
import { readPolicy, readProject, replaceJson, validateEvolutionPolicy } from './config.js';
import { applyAssetCommit, assertCleanIndex, createAssetCommit, gitBytes, gitText } from './git.js';
import { fileRecord } from './knowledge.js';
import type { EvolutionTarget } from './types.js';

const profilePath = '.evolve/openviking.json';
export const defaultEvolutionPolicyPath = '.evolve/evolution.json';

export interface EvolutionPolicyMigrationResult {
  updated: boolean;
  path?: string;
  updatedTargets: number;
}

export function rewriteEvolutionPolicySkillRoot(root: string, fromDir: string, toDir: string): EvolutionPolicyMigrationResult {
  const fromPrefix = fromDir.replace(/\/+$/, '') + '/';
  const toPrefix = toDir.replace(/\/+$/, '') + '/';
  if (fromPrefix === toPrefix) return { updated: false, updatedTargets: 0 };
  const project = readProject(root);
  const relPath = project?.evolution_policy ?? defaultEvolutionPolicyPath;
  const absPath = join(root, relPath);
  if (!lstatSync(absPath, { throwIfNoEntry: false })?.isFile()) return { updated: false, updatedTargets: 0 };
  const raw = readFileSync(absPath);
  let parsed: { schema_version?: unknown; targets?: unknown };
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return { updated: false, updatedTargets: 0 };
  }
  if (parsed?.schema_version !== 'evolve-openviking-policy/1.0' || !Array.isArray(parsed.targets) || !parsed.targets.length) {
    return { updated: false, updatedTargets: 0 };
  }
  const rewriteField = (value: unknown) => (typeof value === 'string' && value.startsWith(fromPrefix)
    ? toPrefix + value.slice(fromPrefix.length)
    : value);
  let updatedTargets = 0;
  const targets = parsed.targets.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    const entry = rewriteField(record.entry);
    const runner = rewriteField(record.runner);
    const scenarios = rewriteField(record.scenarios);
    if (entry !== record.entry || runner !== record.runner || scenarios !== record.scenarios) {
      updatedTargets++;
      return { ...record, entry, runner, scenarios };
    }
    return item;
  });
  if (!updatedTargets) return { updated: false, path: relPath, updatedTargets: 0 };
  replaceJson(absPath, raw, { ...parsed, targets });
  return { updated: true, path: relPath, updatedTargets };
}

export function requireCommittedPolicyFiles(root: string, paths: string[]) {
  const uniquePaths = [...new Set(paths)].map(candidate => workflowPath(candidate));
  if (!uniquePaths.length) return;
  for (const path of uniquePaths) {
    if (!lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()) {
      throw new InputError('OPENVIKING_POLICY_FILE_REQUIRED: ' + path);
    }
  }
  const blobs = new Set<string>();
  try {
    const raw = gitBytes(root, ['ls-tree', '-z', 'HEAD', '--', ...uniquePaths]).toString('utf8');
    for (const record of raw.split('\0').filter(Boolean)) {
      const match = /^(?:100644|100755) blob [a-f0-9]+\t(.+)$/.exec(record);
      if (match) blobs.add(match[1]);
    }
  } catch (cause) {
    throw new InputError('OPENVIKING_POLICY_NOT_COMMITTED: ' + uniquePaths[0], { cause });
  }
  for (const path of uniquePaths) {
    if (!blobs.has(path)) throw new InputError('OPENVIKING_POLICY_NOT_COMMITTED: ' + path);
  }
  const statusRaw = gitBytes(root, ['status', '--porcelain', '-z', '--', ...uniquePaths.map(path => `:(literal)${path}`)]).toString('utf8');
  if (statusRaw) {
    const dirtyEntry = statusRaw.split('\0').find(Boolean) ?? '';
    const dirtyPath = dirtyEntry.slice(3) || uniquePaths[0];
    throw new InputError('OPENVIKING_POLICY_NOT_COMMITTED: ' + dirtyPath);
  }
}

export function manageEvolutionPolicy(root: string, target?: EvolutionTarget, apply?: string) {
  const project = readProject(root);
  if (!project) throw new InputError('OPENVIKING_PROJECT_REQUIRED: run openviking init first');
  const path = project.evolution_policy ?? defaultEvolutionPolicyPath;
  if (!target) {
    const targets = project.evolution_policy ? readPolicy(root, path).targets : [];
    return { mode: targets.length ? 'evolution' : 'sync', path: project.evolution_policy, targets };
  }
  const exists = lstatSync(join(root, path), { throwIfNoEntry: false });
  const current = project.evolution_policy || exists ? readPolicy(root, path) : undefined;

  const base = workflowHead(root);
  const entry = workflowPath(target.entry);
  if (project.skills_root && !entry.startsWith(project.skills_root + '/')) throw new InputError('OPENVIKING_POLICY_ENTRY_INVALID: outside ' + project.skills_root);
  const previous = current?.targets.find(item => item.entry === entry);
  const policy = validateEvolutionPolicy(root, {
    schema_version: 'evolve-openviking-policy/1.0',
    targets: [...(current?.targets.filter(item => item.entry !== entry) ?? []), target].sort((a, b) => a.entry.localeCompare(b.entry, 'en')),
  });
  const files = [profilePath, ...policy.targets.flatMap(item => [item.entry, item.runner, item.scenarios])];
  if (current) files.push(path);
  else if (gitText(root, ['status', '--porcelain', '--', `:(literal)${path}`])) {
    throw new InputError('OPENVIKING_POLICY_NOT_COMMITTED: ' + path);
  }
  requireCommittedPolicyFiles(root, files);
  const next = policy.targets.find(item => item.entry === entry)!;
  const preview = { path, base, previous: previous ?? null, target: next, files: project.evolution_policy ? [path] : [path, profilePath] };
  const preview_id = sha256(stableJson({ root, ...preview, policy }));
  if (apply !== undefined && apply !== preview_id) throw new InputError('OPENVIKING_POLICY_PREVIEW_STALE: preview the update again');
  if (project.evolution_policy && previous?.runner === next.runner && previous.scenarios === next.scenarios) {
    return { ...preview, preview_id, status: 'unchanged' };
  }
  if (apply === undefined) return { ...preview, preview_id, status: 'preview' };

  assertCleanIndex(root);
  const bytes = new Map([[path, Buffer.from(JSON.stringify(policy, null, 2) + '\n')]]);
  if (!project.evolution_policy) bytes.set(profilePath, Buffer.from(JSON.stringify({ ...project, evolution_policy: path }, null, 2) + '\n'));
  const commit = createAssetCommit(root, base, [...bytes].map(([file, data]) => fileRecord(file, data)), bytes, [], 'chore: 更新 OpenViking 演进策略');
  applyAssetCommit(root, base, commit);
  return { ...preview, preview_id, status: 'applied', commit };
}
