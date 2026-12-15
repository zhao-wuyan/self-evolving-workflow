import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, rmdirSync, rmSync, type Dirent,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { InputError, RM_RETRY_OPTIONS, evolveDir, sha256Hex, writeJsonAtomic } from '../common.js';
import { normalizeExistingPathForCompare, normalizePathForCompare as normalizePathKey } from '../install/link-git.js';
import type { OmpCommandContext, OmpExtensionApi } from './contract.js';
import {
  formatSkillLinkHookSummary, formatSkillLinkSummary, hasWindowsAgentEperm, linkHostChoices,
  parseLinkArgs, promptWindowsAgentFallback, selectLinkHost, summarizeLinkedContainers,
} from './link.js';
import { handleOmpMigration } from './migrate.js';
import { handleOmpOpenViking } from './openviking.js';
import { handleOmpUpdate, updateCompletions } from './update.js';
import { gitText } from '../openviking/git.js';
import { readProject, replaceJson } from '../openviking/config.js';
import { inspectInitSkillRoots, type OpenVikingSkillTarget } from '../openviking/lifecycle.js';
import {
  defaultEvolutionPolicyPath, planEvolutionPolicyFileMigration, readEvolutionPolicyMigrationSource, type EvolutionPolicyFileMigrationPlan,
} from '../openviking/policy.js';
import { directorySha256, normalizeTextBytesForHash, readManifest, validateInstallDirectory } from '../install/fs-sync.js';
import { agentFileExtension } from '../install/agents.js';
import { manifestPath, source as bundledSkillsDir } from '../install/targets.js';
import { manageEvolveIgnore } from '../install/ignore.js';
import {
  installSkills, installStatus, projectInstructionPlan, provisionProjectInstructions,
  renameWithRetry, shippedSkillNames, type ProjectInstallHost,
} from '../workflow-install.js';
import {
  hasManagedLinksInHost, linkHostTargets, manageSkillLinks,
  type LinkHost,
} from '../install/links.js';
import { manageSkillLinkHooks } from '../install/link-hooks.js';
import { workflowHead, workflowPath } from '../workflow-skills.js';

const commandName = 'evolve-init';
const usage = `/${commandName} [update [宿主] [--force] | openviking [init|config|skills|sync|finish|abandon|status] | ignore [check|apply] | link [apply|status|remove] [宿主] | migrate [旧目录] | help]`;

const skillRootChoice = { value: 'openviking config', label: 'OpenViking · 选择受管目录', description: '从 Git 已跟踪的 Skill 目录中选择，或恢复自动识别' };
const recoveryChoice = { value: 'openviking sync', label: 'OpenViking · 恢复会话', description: '选择卡在准备阶段的会话并继续同步' };

const topCompletions = [
  { value: 'update', label: 'update [宿主] [--force]', description: '预览并更新当前项目已安装的 Skills、Agents 与受管引导' },
  { value: 'openviking', label: 'OpenViking', description: '初始化或打开项目同步菜单' },
  skillRootChoice,
  recoveryChoice,
  { value: 'ignore', label: 'ignore [check|apply]', description: '检查或补齐仓库根 .gitignore 忽略规则' },
  { value: 'link', label: 'link [apply|status|remove] [宿主]', description: '建立、查看或移除本机宿主软链接与 .git/info/exclude' },
  { value: 'migrate', label: 'migrate [旧目录]', description: '预览并导入 Maestro Flow 旧版知识' },
  { value: 'help', label: 'help', description: '查看用法' },
] as const;

const openvikingCompletions = [
  skillRootChoice,
  recoveryChoice,
  { value: 'openviking init', label: 'init [策略文件]', description: '初始化 OpenViking 项目资产同步' },
  { value: 'openviking skills', label: 'skills [--force]', description: '预览并同步本地 Skills 基线（目录迁移/升级）到远端 OpenViking' },
  { value: 'openviking finish', label: 'finish <Session ID>', description: '确认接手已完成 Session 的待发布任务' },
  { value: 'openviking abandon', label: 'abandon <Session ID>', description: '保留本地成果，确认放弃本次待发布任务' },
  { value: 'openviking status', label: 'status', description: '查看 OpenViking 连接与远端资产状态' },
] as const;

const ignoreCompletions = [
  { value: 'ignore check', label: 'check', description: '只检查缺少的忽略规则，不写入' },
  { value: 'ignore apply', label: 'apply', description: '补齐仓库根 .gitignore（默认）' },
] as const;

const linkCompletions = [
  { value: 'link apply', label: 'apply', description: '按子项合并建立本机宿主软链接并写入 .git/info/exclude（默认）' },
  { value: 'link status', label: 'status', description: '查看本机软链接、断链硬链接与 .git/info/exclude 状态' },
  { value: 'link remove', label: 'remove', description: '移除受管软链接并清理 .git/info/exclude' },
  { value: 'link hook install', label: 'hook install', description: '安装本机 Git post-checkout/post-merge 自动补链 hook' },
  { value: 'link hook status', label: 'hook status', description: '查看本机 Git 自动补链 hook 状态' },
  { value: 'link hook remove', label: 'hook remove', description: '移除本机 Git 自动补链 hook' },
] as const;

export interface SkillDirChoice {
  label: string;
  target: OpenVikingSkillTarget;
  dir: string;
  agentsDir: string;
}

export interface SelectedSkillTarget {
  target: OpenVikingSkillTarget | undefined;
  dir: string;
  agentsDir?: string;
  reused: boolean;
  previousDir?: string;
}

interface SkillDirMigrationEntry {
  name: string;
  source: string;
  destination: string;
  kind: 'skill' | 'custom-skill' | 'asset';
  sourceSha256: string;
}

export interface SkillDirMigrationPlan {
  root: string;
  fromDir: string;
  toDir: string;
  toAgentsDir?: string;
  options: { openViking?: boolean; policyPath?: string };
  moved: SkillDirMigrationEntry[];
  retained: string[];
  removedAgents: Array<{ name: string; path: string; sha256: string }>;
  oldDirTracked: boolean;
  requiresCommit: boolean;
  policy?: EvolutionPolicyFileMigrationPlan;
  snapshot: string;
}

export interface SkillDirMigrationResult {
  fromDir: string;
  toDir: string;
  movedSkills: string[];
  removedAgents: string[];
  oldDirTracked: boolean;
  updatedPolicy?: { path: string; updatedTargets: number };
}

export interface LocalInitPostStepResult {
  ignoreStatus?: string;
  linkStatus?: string;
  instructionsStatus?: string;
}

function moveMigrationEntry(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameWithRetry(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EXDEV') throw error;
    cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
    rmSync(src, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
  }
}

function removeIfEmptyRegularDir(dir: string, protectedKeys: ReadonlySet<string>): void {
  if (protectedKeys.has(normalizePathKey(dir))) return;
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info?.isDirectory() && !readdirSync(dir).length) rmdirSync(dir);
}

function removeManifestTarget(manifestFile: string, oldSkillsAbs: string): void {
  if (!existsSync(manifestFile)) return;
  let parsed: { schema_version?: string; targets?: Record<string, unknown>; [key: string]: unknown };
  try {
    parsed = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch {
    return;
  }
  if (!parsed?.targets || typeof parsed.targets !== 'object') return;
  const oldKey = normalizePathKey(oldSkillsAbs);
  let changed = false;
  for (const key of Object.keys(parsed.targets)) {
    if (normalizePathKey(key) === oldKey) {
      delete parsed.targets[key];
      changed = true;
    }
  }
  if (!changed) return;
  writeJsonAtomic(manifestFile, parsed);
}

function hostForSkillsRel(rel: string): LinkHost | undefined {
  const normalized = rel.replace(/\/+$/, '');
  for (const [host, cfg] of Object.entries(linkHostTargets) as Array<[LinkHost, { skills: string; agents?: string }]>) {
    if (cfg.skills === normalized) return host;
  }
  return undefined;
}

export function planSkillDirectoryMigration(
  root: string,
  fromDir: string,
  toDir: string,
  toAgentsDir?: string,
  options: { openViking?: boolean; policyPath?: string } = {},
): SkillDirMigrationPlan {
  const fromRel = workflowPath(fromDir.replaceAll('\\', '/').replace(/\/+$/, ''));
  const toRel = workflowPath(toDir.replaceAll('\\', '/').replace(/\/+$/, ''));
  const fromSkillsAbs = resolve(root, fromRel);
  const toSkillsAbs = resolve(root, toRel);
  const fromKey = normalizePathKey(fromSkillsAbs);
  const toKey = normalizePathKey(toSkillsAbs);
  if (fromKey === toKey || fromKey.startsWith(toKey + sep) || toKey.startsWith(fromKey + sep)) {
    throw new InputError('Skills 迁移源目录与目标目录必须不同且不能互相嵌套。');
  }
  const project = readProject(root);
  const openViking = Boolean(options.openViking || project);
  const oldDirTracked = Boolean(gitText(root, ['ls-files', '-z', '--', `:(literal)${fromRel}/`]));
  const fromInfo = lstatSync(fromSkillsAbs, { throwIfNoEntry: false });
  if (fromInfo?.isSymbolicLink() || fromInfo && !fromInfo.isDirectory()) throw new InputError(`原目录 ${fromDir} 不是普通目录，无法迁移。`);
  const toInfo = lstatSync(toSkillsAbs, { throwIfNoEntry: false });
  const toHost = hostForSkillsRel(toRel);
  if (toInfo?.isSymbolicLink() || (toHost && hasManagedLinksInHost(root, toHost))) {
    throw new InputError(`目标目录 ${toDir} 当前是软链接，请先运行 /evolve-init link remove 清理后再切换目录。`);
  }
  if (toInfo && !toInfo.isDirectory()) throw new InputError(`目标路径 ${toDir} 不是目录。`);
  validateInstallDirectory(root, fromSkillsAbs, '原 Skills');
  validateInstallDirectory(root, toSkillsAbs, '目标 Skills');
  const toAgentsAbs = toAgentsDir ? resolve(root, toAgentsDir.replace(/[\\/]+$/, '')) : undefined;
  if (toAgentsAbs) {
    validateInstallDirectory(root, toAgentsAbs, '目标 Agents');
    const agentInfo = lstatSync(toAgentsAbs, { throwIfNoEntry: false });
    if (agentInfo?.isSymbolicLink() || agentInfo && !agentInfo.isDirectory()) {
      throw new InputError(`目标 Agents 目录 ${toAgentsDir} 当前不是普通目录。`);
    }
  }
  const status = installStatus(root, { scope: 'project' });
  const matchedTarget = status.targets.find(item => normalizePathKey(item.skills_dir) === fromKey);
  const shipped = new Set(shippedSkillNames());
  const moved: SkillDirMigrationEntry[] = [];
  const retained: string[] = [];
  const children = fromInfo?.isDirectory()
    ? readdirSync(fromSkillsAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const boundPolicyPath = options.policyPath ?? project?.evolution_policy;
  const policySource = readEvolutionPolicyMigrationSource(root, boundPolicyPath ?? defaultEvolutionPolicyPath, boundPolicyPath !== undefined, openViking);
  const referencedChildren = new Set<string>();
  const policyReferences = new Set<string>(policySource?.path ? [policySource.path] : []);
  for (const { entry, runner, scenarios } of policySource?.content.targets ?? []) {
    for (const path of [entry, runner, scenarios]) {
      policyReferences.add(path);
      if (path.startsWith(fromRel + '/')) referencedChildren.add(path.slice(fromRel.length + 1).split('/', 1)[0]);
    }
  }
  const movedFiles = new Map<string, string>();
  const collectFiles = (path: string, info: Dirent, suffix: string) => {
    if (info.isDirectory()) {
      for (const child of readdirSync(path, { withFileTypes: true })) collectFiles(join(path, child.name), child, `${suffix}/${child.name}`);
    } else if (info.isFile()) {
      const from = `${fromRel}/${suffix}`;
      if (policyReferences.has(from)) movedFiles.set(from, `${toRel}/${suffix}`);
    } else {
      throw new InputError(`迁移清单只支持普通文件和目录：${path}`);
    }
  };
  for (const child of children) {
    const name = child.name;
    const source = join(fromSkillsAbs, name);
    const destination = join(toSkillsAbs, name);
    const bundled = shipped.has(name);
    const packageDir = child.isDirectory() && lstatSync(join(source, 'SKILL.md'), { throwIfNoEntry: false })?.isFile();
    if (bundled && !packageDir) throw new InputError(`旧 Skills 包 ${fromRel}/${name} 不是可迁移的普通目录。`);
    if (!bundled && !openViking && !referencedChildren.has(name)) {
      retained.push(name);
      continue;
    }
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      throw new InputError(`目标目录 ${toDir} 已存在 ${name}，为避免覆盖本地文件已中止目录切换。`);
    }
    collectFiles(source, child, name);
    moved.push({ name, source, destination, kind: bundled ? 'skill' : packageDir ? 'custom-skill' : 'asset',
      sourceSha256: child.isDirectory() ? directorySha256(source) : sha256Hex(readFileSync(source)) });
  }

  const removedAgents: SkillDirMigrationPlan['removedAgents'] = [];
  if (matchedTarget) {
    const oldAgentsAbs = matchedTarget.agents_dir;
    const agentsKey = normalizePathKey(oldAgentsAbs);
    const shared = status.targets.some(target => normalizePathKey(target.agents_dir) === agentsKey && normalizePathKey(target.skills_dir) !== fromKey);
    const canClean = !shared && (!toAgentsAbs || agentsKey !== normalizePathKey(toAgentsAbs)) &&
      lstatSync(oldAgentsAbs, { throwIfNoEntry: false })?.isDirectory();
    const record = readManifest(status.manifest_path).targets[resolve(matchedTarget.skills_dir)];
    const ext = agentFileExtension(record?.agents_host ?? matchedTarget.host);
    if (canClean) validateInstallDirectory(root, oldAgentsAbs, '原 Agents');
    for (const agent of matchedTarget.agents) {
      if (!agent.on_disk) continue;
      if (canClean && agent.tracked_in_manifest && agent.status === 'up_to_date') {
        const path = join(oldAgentsAbs, `${agent.name}${ext}`);
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
          const bytes = readFileSync(path);
          if (sha256Hex(normalizeTextBytesForHash(bytes)) === agent.bundle_sha256) {
            removedAgents.push({ name: agent.name, path, sha256: sha256Hex(bytes) });
            continue;
          }
        }
      }
      retained.push(`agent:${agent.name}`);
    }
  }
  const policy = policySource && planEvolutionPolicyFileMigration(root, policySource, movedFiles, openViking);
  const requiresCommit = Boolean(options.openViking && !project && moved.some(entry =>
    entry.kind !== 'skill' || entry.sourceSha256 !== directorySha256(join(bundledSkillsDir, entry.name))));
  const snapshot = JSON.stringify({ project, moved, retained, removedAgents, oldDirTracked, requiresCommit,
    policy: policy ? [policy.path, sha256Hex(policy.previous)] : null });
  return { root, fromDir, toDir, toAgentsDir, options, moved, retained, removedAgents, oldDirTracked, requiresCommit, policy, snapshot };
}

export function skillDirectoryMigrationPreviewLines(plan: SkillDirMigrationPlan): string[] {
  const lines = [
    `将迁移随包 Skills：${plan.moved.filter(item => item.kind === 'skill').map(item => item.name).join('、') || '无'}`,
    ...(plan.moved.some(item => item.kind === 'custom-skill') ? [`将迁移自定义 Skills：${plan.moved.filter(item => item.kind === 'custom-skill').map(item => item.name).join('、')}`] : []),
    ...(plan.moved.some(item => item.kind === 'asset') ? [`将迁移 Skills 目录中的配套文件：${plan.moved.filter(item => item.kind === 'asset').map(item => item.name).join('、')}`] : []),
    ...(plan.retained.length ? [`保留原件：${plan.retained.join('、')}`] : []),
    ...(plan.removedAgents.length ? [`将清理确认与随包内容完全相同的旧 Agents：${plan.removedAgents.map(item => item.name).join('、')}`] : []),
    ...(plan.oldDirTracked ? ['旧目录包含已提交到 Git 的文件。'] : []),
    ...(plan.requiresCommit ? ['包含自定义或已修改 Skills：首次接入 OpenViking 前须先完成本地目录切换并提交 Git 变更。'] : []),
    ...(plan.policy?.updatedTargets ? [`将改写 ${plan.policy.path} 中 ${plan.policy.updatedTargets} 个确实随包迁移的演进目标。`] : []),
  ];
  return lines;
}

export function migrateSkillDirectory(plan: SkillDirMigrationPlan): () => SkillDirMigrationResult {
  const current = planSkillDirectoryMigration(plan.root, plan.fromDir, plan.toDir, plan.toAgentsDir, plan.options);
  if (current.snapshot !== plan.snapshot) throw new InputError('Skills 迁移计划在确认后已变化，请重新预览并确认。');
  const { root, fromDir, toDir, moved, removedAgents, oldDirTracked, policy } = current;
  const fromSkillsAbs = resolve(root, fromDir);
  for (const entry of moved) moveMigrationEntry(entry.source, entry.destination);
  if (policy?.updatedTargets) replaceJson(join(root, policy.path), policy.previous, policy.content);
  const protectedKeys = new Set([normalizePathKey(root), normalizePathKey(evolveDir(root))]);
  removeIfEmptyRegularDir(fromSkillsAbs, protectedKeys);
  removeIfEmptyRegularDir(dirname(fromSkillsAbs), protectedKeys);

  // 丢弃原安装记录和可重建的 Agent 前，先确保新目录已成功初始化。
  return () => {
    const cleanedAgents: string[] = [];
    if (removedAgents.length) {
      const agentsDir = dirname(removedAgents[0].path);
      validateInstallDirectory(root, agentsDir, '原 Agents');
      for (const agent of removedAgents) {
        if (lstatSync(agent.path, { throwIfNoEntry: false })?.isFile() && sha256Hex(readFileSync(agent.path)) === agent.sha256) {
          rmSync(agent.path, { force: true, ...RM_RETRY_OPTIONS });
          cleanedAgents.push(agent.name);
        }
      }
      removeIfEmptyRegularDir(agentsDir, protectedKeys);
    }
    removeManifestTarget(manifestPath(root, 'project'), fromSkillsAbs);
    return {
      fromDir, toDir, movedSkills: moved.filter(item => item.kind !== 'asset').map(item => item.name),
      removedAgents: cleanedAgents, oldDirTracked,
      ...(policy?.updatedTargets ? { updatedPolicy: { path: policy.path, updatedTargets: policy.updatedTargets } } : {}),
    };
  };
}

export const skillDirChoices: ReadonlyArray<SkillDirChoice> = [
  {
    label: '.evolve/skills/（推荐：独立隐藏目录，不干扰未安装 Evolve 的同事，可按需本地软链接）',
    target: 'evolve',
    dir: '.evolve/skills/',
    agentsDir: '.evolve/agents/',
  },
  {
    label: '.agents/skills/（OMP / Antigravity / Codex / Claude 跨宿主通用）',
    target: 'agy',
    dir: '.agents/skills/',
    agentsDir: '.agents/agents/',
  },
  {
    label: '.omp/skills/（仅 OMP 项目专属）',
    target: 'omp',
    dir: '.omp/skills/',
    agentsDir: '.omp/agents/',
  },
  {
    label: 'skills/（通用项目根目录）',
    target: 'generic',
    dir: 'skills/',
    agentsDir: 'agents/',
  },
];

export async function chooseSkillTarget(
  root: string,
  base: string | undefined,
  ctx: OmpCommandContext,
  trackedRoots: readonly string[] = [],
): Promise<SelectedSkillTarget | undefined> {
  const existingRoots = base ? inspectInitSkillRoots(root, base) : [];
  if (existingRoots.length > 1) {
    throw new InputError('OPENVIKING_MULTIPLE_SKILL_ROOTS: ' + existingRoots.join(', '));
  }
  if (existingRoots.length === 1) {
    const dir = `${existingRoots[0]}/`;
    const matched = skillDirChoices.find(item => item.dir === dir);
    if (typeof ctx.ui.select === 'function') {
      const reuseHint = matched ? '保持现有位置，仅补齐缺失的随包 Skills' : '保持现有位置，不移动旧目录';
      const reuseLabel = `复用已有目录 ${dir}（${reuseHint}）`;
      const switchOptions = skillDirChoices
        .filter(item => item.dir !== dir)
        .map(item => ({ label: `切换到 ${item.label}`, choice: item }));
      const picked = await ctx.ui.select(
        `检测到已有 Skills 目录 ${dir}，选择复用或切换安装目录`,
        [reuseLabel, ...trackedRoots.filter(path => path !== existingRoots[0]).map(path => `仅管理 ${path}/（不迁移）`),
          ...switchOptions.map(item => item.label)],
      );
      if (!picked) return undefined;
      if (picked === reuseLabel) {
        return { target: matched?.target, dir, agentsDir: matched?.agentsDir, reused: true };
      }
      const scoped = trackedRoots.find(path => picked === `仅管理 ${path}/（不迁移）`);
      if (scoped) return { target: undefined, dir: scoped + '/', reused: true };
      const switched = switchOptions.find(item => item.label === picked);
      if (!switched) throw new InputError('未知的 Skills 安装目录选项');
      return {
        target: switched.choice.target,
        dir: switched.choice.dir,
        agentsDir: switched.choice.agentsDir,
        reused: false,
        previousDir: dir,
      };
    }
    return { target: matched?.target, dir, agentsDir: matched?.agentsDir, reused: true };
  }
  if (typeof ctx.ui.select === 'function') {
    const picked = await ctx.ui.select(
      '选择项目工作流 Skills 安装目录',
      skillDirChoices.map(item => item.label),
    );
    if (!picked) return undefined;
    const choice = skillDirChoices.find(item => item.label === picked);
    if (!choice) throw new InputError('未知的 Skills 安装目录选项');
    return { target: choice.target, dir: choice.dir, agentsDir: choice.agentsDir, reused: false };
  }
  const fallback = skillDirChoices[0];
  return { target: fallback.target, dir: fallback.dir, agentsDir: fallback.agentsDir, reused: false };
}

export async function maybeApplyProjectIgnore(root: string, ctx: OmpCommandContext): Promise<string> {
  try {
    const checked = manageEvolveIgnore(root, 'check');
    if (checked.status === 'up_to_date') return '规则已齐全（未修改）';
    const confirmed = await ctx.ui.confirm(
      '顺手补齐仓库根 .gitignore 的 Evolve 忽略规则？',
      [
        `目标文件：${checked.gitignore_path}`,
        `将补充：${checked.missing.join('、')}`,
        '仅忽略本地运行产物（数据库、索引、运行日志），保留 .evolve/skills/、.evolve/agents/ 与 OpenViking 配置。',
      ].join('\n'),
    );
    if (!confirmed) return '暂未修改（后续可运行 /evolve-init ignore）';
    manageEvolveIgnore(root, 'apply');
    return '已补齐 .gitignore（本地未提交）';
  } catch (error) {
    return `未修改（${error instanceof Error ? error.message : String(error)}）`;
  }
}

export async function maybeLinkLocalHosts(
  root: string,
  skillsRoot: string | undefined,
  ctx: OmpCommandContext,
): Promise<string | undefined> {
  if (skillsRoot !== '.evolve/skills' && skillsRoot !== 'skills') return undefined;
  let host: string | undefined;
  if (typeof ctx.ui.select === 'function') {
    const skipLabel = '暂不建立软链接（后续可运行 /evolve-init link）';
    const picked = await ctx.ui.select(
      `顺手为 ${skillsRoot}/ 建立本机宿主软链接并写入 .git/info/exclude？`,
      [skipLabel, ...linkHostChoices.map(item => item.label)],
    );
    if (!picked || picked === skipLabel) return '暂未建立（后续可运行 /evolve-init link）';
    host = linkHostChoices.find(item => item.label === picked)?.host;
  } else {
    const confirmed = await ctx.ui.confirm(
      `顺手为 ${skillsRoot}/ 建立本机宿主软链接（.agents/）并写入 .git/info/exclude？`,
      [
        '仅在本机创建软链接并写入 .git/info/exclude，不会提交到 Git，不影响同事。',
        '后续也可随时运行 /evolve-init link 或 evolve skill link 管理。',
      ].join('\n'),
    );
    if (!confirmed) return '暂未建立（后续可运行 /evolve-init link）';
    host = 'agy';
  }
  if (!host) return '暂未建立（后续可运行 /evolve-init link）';
  try {
    let linked = manageSkillLinks(root, 'apply', { host });
    if (hasWindowsAgentEperm(linked)) {
      const fallback = await promptWindowsAgentFallback(ctx);
      if (fallback === 'hardlink') {
        linked = manageSkillLinks(root, 'apply', { host, agentFallback: 'hardlink' });
      }
    }
    const created = summarizeLinkedContainers(linked);
    const trackedPrefix = 'Refusing to link over Git-tracked path:';
    const trackedPaths: string[] = [];
    const otherWarnings: string[] = [];
    for (const warning of [...new Set(linked.warnings)]) {
      if (warning.startsWith(trackedPrefix)) {
        trackedPaths.push(warning.slice(trackedPrefix.length).trim());
      } else {
        otherWarnings.push(warning);
      }
    }
    const notes: string[] = [...otherWarnings];
    if (trackedPaths.length) {
      const sample = trackedPaths.length > 2
        ? `${trackedPaths.slice(0, 2).join('、')} 等 ${trackedPaths.length} 项`
        : trackedPaths.join('、');
      notes.push(`${sample} 仍在 Git 索引中，请先提交旧目录移除变更后再运行 /evolve-init link`);
    }
    const note = notes.length ? `；${notes.join('；')}` : '';
    return created.length
      ? `已链接 ${created.join('、')}（已写入 .git/info/exclude${note}）`
      : `未新增链接${note}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('Refusing to link over Git-tracked path:')) {
      const trackedPath = message.slice('Refusing to link over Git-tracked path:'.length).trim();
      return `未建立（${trackedPath} 仍在 Git 索引中；请先提交旧目录移除变更后，再运行 /evolve-init link 建立软链接）`;
    }
    return `未建立（${message}）`;
  }
}

export async function maybeProvisionInstructions(
  root: string,
  skillsRoot: string | undefined,
  ctx: OmpCommandContext,
): Promise<string> {
  const plan = projectInstructionPlan(root, skillsRoot ?? 'evolve');
  if (!plan.needs_provision) return '已有引导规则（未修改）';
  const fileName = plan.path.endsWith('CLAUDE.md') ? 'CLAUDE.md' : 'AGENTS.md';
  const confirmed = await ctx.ui.confirm(
    `顺手补齐项目根 ${fileName} 的 Evolve 引导规则？`,
    [
      `目标文件：${plan.path}`,
      '仅写入/更新 <!-- evolve:instructions:start/end --> 受管区块，保留文件原有自定义内容。',
      '规则已内置无 CLI 守卫：未安装 Evolve CLI 或插件的同事会自动跳过，不会报错。',
      '仅写入本地工作区；确认后可随仓库提交。',
    ].join('\n'),
  );
  if (!confirmed) return `暂未写入（后续可运行 evolve skill install 补齐 ${fileName}）`;
  const result = provisionProjectInstructions(root, skillsRoot ?? 'evolve');
  return result.status === 'updated' ? `已补齐 ${fileName} 受管区块（本地未提交）` : '已有引导规则（未修改）';
}

export async function runLocalInitPostSteps(
  root: string,
  skillsRoot: string | undefined,
  ctx: OmpCommandContext,
): Promise<LocalInitPostStepResult> {
  const ignoreStatus = await maybeApplyProjectIgnore(root, ctx);
  const linkStatus = await maybeLinkLocalHosts(root, skillsRoot, ctx);
  const instructionsStatus = await maybeProvisionInstructions(root, skillsRoot, ctx);
  return { ignoreStatus, linkStatus, instructionsStatus };
}

function tryWorkflowHead(root: string): string | undefined {
  try {
    return workflowHead(root);
  } catch {
    return undefined;
  }
}

function installHostForTarget(target: OpenVikingSkillTarget | undefined): ProjectInstallHost | undefined {
  if (!target || target === 'generic') return undefined;
  return target;
}

function handleIgnoreSubcommand(rest: string, ctx: OmpCommandContext): void {
  const action = rest.trim() || 'apply';
  if (action === 'help' || action === '--help' || action === '-h') {
    ctx.ui.notify('/evolve-init ignore [check|apply]\ncheck 只检查不写入；apply 补齐仓库根 .gitignore（默认）。', 'info');
    return;
  }
  if (action !== 'check' && action !== 'apply') {
    throw new InputError('/evolve-init ignore [check|apply]');
  }
  const result = manageEvolveIgnore(ctx.cwd, action);
  const outcome = result.status === 'up_to_date'
    ? '规则已齐全，未修改。'
    : `${result.status === 'missing' ? '缺少规则（未写入）' : '已补齐规则'}：\n${result.missing.join('\n')}`;
  const warning = result.tracked.length
    ? `\n以下目录中有已被 Git 跟踪的文件，忽略规则不会取消跟踪：${result.tracked.join('、')}`
    : '';
  ctx.ui.notify(`${result.gitignore_path}\n${outcome}${warning}`, 'info');
}

async function handleLinkSubcommand(rest: string, ctx: OmpCommandContext): Promise<void> {
  const parsed = parseLinkArgs(rest);
  if (parsed.action === 'help') {
    ctx.ui.notify(
      '/evolve-init link [apply|status|remove|hook] [agy|omp|claude|codex|all] [--mode entries|dir] [--agent-fallback skip|hardlink] [--all-worktrees] [--install-hook]\n'
      + '将 .evolve/skills（与 .evolve/agents）按子项合并软链接到本机宿主目录并自动写入 .git/info/exclude。',
      'info',
    );
    return;
  }
  if (parsed.action === 'hook') {
    const hookRes = manageSkillLinkHooks(ctx.cwd, parsed.hookAction);
    ctx.ui.notify(formatSkillLinkHookSummary(hookRes), 'info');
    return;
  }
  const host = parsed.host ?? (parsed.action === 'status' || parsed.allWorktrees ? undefined : await selectLinkHost(parsed.action, ctx));
  if (parsed.action !== 'status' && !parsed.allWorktrees && !host) {
    ctx.ui.notify('已取消，未修改本地软链接。', 'info');
    return;
  }
  let result = manageSkillLinks(ctx.cwd, parsed.action, {
    host,
    mode: parsed.mode,
    agentFallback: parsed.agentFallback,
    allWorktrees: parsed.allWorktrees,
    installHook: parsed.installHook,
  });
  if (parsed.action === 'apply' && !parsed.agentFallback && hasWindowsAgentEperm(result)) {
    const fallback = await promptWindowsAgentFallback(ctx);
    if (fallback === 'hardlink') {
      result = manageSkillLinks(ctx.cwd, 'apply', {
        host,
        mode: parsed.mode,
        agentFallback: 'hardlink',
        allWorktrees: parsed.allWorktrees,
        installHook: parsed.installHook,
      });
    }
  }
  ctx.ui.notify(formatSkillLinkSummary(result), 'info');
}

function completionsFor(prefix: string) {
  const trimmed = prefix.trimStart();
  if (trimmed.startsWith('update ')) {
    return updateCompletions.filter(item => item.value.startsWith(trimmed));
  }
  if (trimmed.startsWith('openviking ')) {
    return openvikingCompletions.filter(item => item.value.startsWith(trimmed));
  }
  if (trimmed.startsWith('ignore ')) {
    return ignoreCompletions.filter(item => item.value.startsWith(trimmed));
  }
  if (trimmed.startsWith('link ')) {
    return linkCompletions.filter(item => item.value.startsWith(trimmed));
  }
  if (/\s/.test(trimmed)) return null;
  return topCompletions.filter(item => item.value.startsWith(trimmed));
}

export function registerOmpInit(api: OmpExtensionApi, generation: () => number) {
  api.registerCommand(commandName, {
    description: '项目初始化、更新与接入总入口（本地初始化、update、openviking、ignore、link、migrate）',
    getArgumentCompletions: completionsFor,
    handler: async (args, ctx) => {
      if (ctx.agent && ctx.agent.kind !== 'main') return;
      if (!ctx.hasUI) throw new InputError('请在交互式 OMP 中运行 /evolve-init，或使用 evolve CLI');
      try {
        const input = args.trim();
        if (input === 'help' || input === '--help' || input === '-h') {
          ctx.ui.notify([
            `用法：${usage}`,
            '',
            '  /evolve-init                                 纯本地一键初始化（安装、.gitignore、软链接、AGENTS.md）',
            '  /evolve-init update [宿主] [--force]          预览并更新当前项目已安装的 Skills 与 Agents',
            '  /evolve-init openviking                      初始化或打开同步菜单，选择受管目录、恢复会话、同步基线或查看状态',
            '  /evolve-init ignore [check|apply]            检查或补齐仓库根 .gitignore',
            '  /evolve-init link [apply|status|remove] [宿主] 管理本机宿主软链接与 .git/info/exclude',
            '  /evolve-init migrate [--knowhow-only] [目录]  预览并导入 Maestro Flow 旧知识',
          ].join('\n'), 'info');
          return;
        }
        if (input === 'update' || input.startsWith('update ')) {
          await handleOmpUpdate(input.slice('update'.length), ctx);
          return;
        }
        if (input === 'openviking' || input.startsWith('openviking ')) {
          await handleOmpOpenViking(input.slice('openviking'.length), ctx, generation);
          return;
        }
        if (input === 'ignore' || input.startsWith('ignore ')) {
          handleIgnoreSubcommand(input.slice('ignore'.length), ctx);
          return;
        }
        if (input === 'link' || input.startsWith('link ')) {
          await handleLinkSubcommand(input.slice('link'.length), ctx);
          return;
        }
        if (input === 'migrate' || input.startsWith('migrate ')) {
          await handleOmpMigration(input.slice('migrate'.length), ctx);
          return;
        }
        if (input) throw new InputError(usage);

        const root = realpathSync(ctx.cwd);
        if (normalizeExistingPathForCompare(gitText(root, ['rev-parse', '--show-toplevel'])) !== normalizeExistingPathForCompare(root)) {
          throw new InputError('请从项目 Git 根目录运行此命令');
        }

        const base = tryWorkflowHead(root);
        const choice = await chooseSkillTarget(root, base, ctx);
        if (!choice) {
          ctx.ui.notify('已取消，未初始化项目。', 'info');
          return;
        }

        const skillsRoot = choice.dir.replace(/\/$/, '');
        const isPluginReuse = choice.reused && !choice.target && skillsRoot !== 'skills';
        const openVikingConfigured = Boolean(readProject(root));
        const migrationPlan = choice.previousDir
          ? planSkillDirectoryMigration(root, choice.previousDir, choice.dir, choice.agentsDir, { openViking: openVikingConfigured })
          : undefined;
        const effect = migrationPlan
          ? [
            '按清单迁移并补齐缺失的随包 Skills 和 Agents。保留本地定制，只写入工作区，不提交 Git。',
            ...(openVikingConfigured ? ['当前仓库已接入 OpenViking：提交 Git 变更后请运行 /evolve-init openviking skills 同步远端技能基线。'] : []),
          ].join('\n')
          : isPluginReuse
            ? `检测到已有插件目录 ${choice.dir}，将保留现有 Skill 文件，仅继续执行本地 .gitignore、软链接与引导检查。`
            : choice.reused
              ? `将在已有目录 ${choice.dir} 中补齐缺失的随包 Skills（不覆盖本地修改），仅写入工作区，不自动提交 Git。`
              : `将安装项目 Skills 到 ${choice.dir}（Agents 到 ${choice.agentsDir ?? '.evolve/agents/'}），仅写入工作区，不自动提交 Git。`;

        const session = ctx.sessionManager.getSessionId();
        const leaf = ctx.sessionManager.getLeafId();
        const confirmLines = [
          `项目：${root}`,
          ...(choice.previousDir
            ? [`原 Skills 目录：${choice.previousDir}`, `新 Skills 目录：${choice.dir}（切换目录）`]
            : [`Skills 目录：${choice.dir}${choice.reused ? '（复用已有目录）' : ''}`]),
          '',
          effect,
          ...(migrationPlan ? skillDirectoryMigrationPreviewLines(migrationPlan) : []),
        ];
        if (!await ctx.ui.confirm('确认纯本地初始化 Evolve 项目工作流？', confirmLines.join('\n'))) {
          ctx.ui.notify('已取消，未初始化项目。', 'info');
          return;
        }

        if (ctx.sessionManager.getSessionId() !== session || ctx.sessionManager.getLeafId() !== leaf || realpathSync(ctx.cwd) !== root) {
          throw new InputError('会话或项目已变更，请重新预览并确认初始化。');
        }
        const finishMigration = migrationPlan && migrateSkillDirectory(migrationPlan);

        const installed = isPluginReuse
          ? undefined
          : installSkills(root, [], installHostForTarget(choice.target), {
              useProjectRoot: choice.target === 'generic',
            });

        const migrated = finishMigration?.();
        const post = await runLocalInitPostSteps(root, skillsRoot, ctx);
        const installLine = !installed
          ? '已复用现有插件目录'
          : `新增 ${installed.installed.length} 个、保留 ${installed.kept.length} 个`;
        const switchLine = migrated
          ? `已从 ${migrated.fromDir} 迁移到 ${migrated.toDir}（迁移 ${migrated.movedSkills.length} 个 Skills${migrated.removedAgents.length ? `，清理 ${migrated.removedAgents.length} 个确认未修改的随包 Agents` : ''}${migrated.updatedPolicy ? `，改写 ${migrated.updatedPolicy.path} 中 ${migrated.updatedPolicy.updatedTargets} 个演进目标` : ''}）`
          : undefined;
        const nextStepLine = openVikingConfigured && migrated
          ? '下一步：检查 git status 并提交旧目录移除、新目录及策略变更；提交后请运行 /evolve-init openviking skills 同步远端技能基线（如需本机软链接可运行 /evolve-init link）。'
          : migrated?.oldDirTracked
            ? '下一步：检查 git status 并提交旧目录移除与新目录变更；提交后如需本机软链接可运行 /evolve-init link，后续如需 OpenViking 同步可运行 /evolve-init openviking。'
            : openVikingConfigured
              ? '下一步：检查变更并提交到 Git；如已修改受管 Skills，请运行 /evolve-init openviking skills 同步远端基线。'
              : '下一步：检查变更后提交到 Git；后续如需接入 OpenViking 同步，可直接运行 /evolve-init openviking。';

        const lines = [
          '本地项目初始化完成',
          '',
          ...(switchLine ? [`• 目录切换：${switchLine}`] : []),
          `• Skills 目录：${choice.dir}（${installLine}）`,
          ...(choice.agentsDir ? [`• Agents 目录：${choice.agentsDir}`] : []),
          ...(post.ignoreStatus ? [`• 忽略规则：${post.ignoreStatus}`] : []),
          ...(post.linkStatus ? [`• 本地软链接：${post.linkStatus}`] : []),
          ...(post.instructionsStatus ? [`• 引导规则：${post.instructionsStatus}`] : []),
          '',
          nextStepLine,
        ];
        ctx.ui.notify(lines.join('\n'), 'info');
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  });
}
