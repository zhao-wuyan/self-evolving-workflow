import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, rmdirSync, rmSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { InputError, RM_RETRY_OPTIONS, evolveDir, writeJsonAtomic } from '../common.js';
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
import { readProject } from '../openviking/config.js';
import { inspectInitSkillRoots, type OpenVikingSkillTarget } from '../openviking/lifecycle.js';
import { rewriteEvolutionPolicySkillRoot } from '../openviking/policy.js';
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
import { workflowHead } from '../workflow-skills.js';

const commandName = 'evolve-init';
const usage = `/${commandName} [update [宿主] [--force] | openviking [status] | ignore [check|apply] | link [apply|status|remove] [宿主] | migrate [旧目录] | help]`;

const topCompletions = [
  { value: 'update', label: 'update [宿主] [--force]', description: '预览并更新当前项目已安装的 Skills、Agents 与受管引导' },
  { value: 'openviking', label: 'openviking [status]', description: '初始化或查看 OpenViking 项目资产同步' },
  { value: 'ignore', label: 'ignore [check|apply]', description: '检查或补齐仓库根 .gitignore 忽略规则' },
  { value: 'link', label: 'link [apply|status|remove] [宿主]', description: '建立、查看或移除本机宿主软链接与 .git/info/exclude' },
  { value: 'migrate', label: 'migrate [旧目录]', description: '预览并导入 Maestro Flow 旧版知识' },
  { value: 'help', label: 'help', description: '查看用法' },
] as const;

const openvikingCompletions = [
  { value: 'openviking init', label: 'init [策略文件]', description: '初始化 OpenViking 项目资产同步（默认）' },
  { value: 'openviking skills', label: 'skills [--force]', description: '预览并同步本地 Skills 基线（目录迁移/升级）到远端 OpenViking' },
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

export interface SkillDirMigrationResult {
  fromDir: string;
  toDir: string;
  movedSkills: string[];
  removedRetiredSkills: string[];
  removedAgents: string[];
  removedEmptyDirs: string[];
  oldDirTracked: boolean;
  updatedPolicy?: { path: string; updatedTargets: number };
}

export interface LocalInitPostStepResult {
  ignoreStatus?: string;
  linkStatus?: string;
  instructionsStatus?: string;
}

function moveDirectory(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameWithRetry(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EXDEV') throw error;
    cpSync(src, dest, { recursive: true, force: false, errorOnExist: true });
    rmSync(src, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
  }
}

function removeIfEmptyRegularDir(dir: string, protectedKeys: ReadonlySet<string>): boolean {
  if (protectedKeys.has(normalizePathKey(dir))) return false;
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  if (readdirSync(dir).length > 0) return false;
  rmdirSync(dir);
  return true;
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

export function hasTrackedEvolveSkills(root: string, skillsDir: string): boolean {
  const rel = skillsDir.replace(/\/+$/, '');
  const shipped = new Set(shippedSkillNames());
  try {
    const out = gitText(root, ['ls-files', '--', `${rel}/`]);
    if (!out) return false;
    return out.split(/\r?\n/).some(file => {
      if (!file.startsWith(`${rel}/`)) return false;
      const pkg = file.slice(rel.length + 1).split('/')[0];
      return Boolean(pkg && shipped.has(pkg));
    });
  } catch {
    return false;
  }
}

function hostForSkillsRel(rel: string): LinkHost | undefined {
  const normalized = rel.replace(/\/+$/, '');
  for (const [host, cfg] of Object.entries(linkHostTargets) as Array<[LinkHost, { skills: string; agents?: string }]>) {
    if (cfg.skills === normalized) return host;
  }
  return undefined;
}

export function migrateSkillDirectory(
  root: string,
  fromDir: string,
  toDir: string,
  toAgentsDir?: string,
): SkillDirMigrationResult {
  const fromRel = fromDir.replace(/\/+$/, '');
  const toRel = toDir.replace(/\/+$/, '');
  const fromSkillsAbs = resolve(root, fromRel);
  const toSkillsAbs = resolve(root, toRel);
  const oldDirTracked = hasTrackedEvolveSkills(root, fromDir);

  if (normalizePathKey(fromSkillsAbs) === normalizePathKey(toSkillsAbs)) {
    return {
      fromDir, toDir, movedSkills: [], removedRetiredSkills: [],
      removedAgents: [], removedEmptyDirs: [], oldDirTracked,
    };
  }

  const fromInfo = lstatSync(fromSkillsAbs, { throwIfNoEntry: false });
  if (fromInfo?.isSymbolicLink()) {
    throw new InputError(`原目录 ${fromDir} 是软链接，无法直接迁移。`);
  }
  const toInfo = lstatSync(toSkillsAbs, { throwIfNoEntry: false });
  const toHost = hostForSkillsRel(toRel);
  if (toInfo?.isSymbolicLink() || (toHost && hasManagedLinksInHost(root, toHost))) {
    throw new InputError(`目标目录 ${toDir} 当前是软链接，请先运行 /evolve-init link remove 清理后再切换目录。`);
  }
  const toAgentsAbs = toAgentsDir ? resolve(root, toAgentsDir.replace(/\/+$/, '')) : undefined;
  if (toAgentsAbs && lstatSync(toAgentsAbs, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new InputError(`目标 Agents 目录 ${toAgentsDir} 当前是软链接，请先运行 /evolve-init link remove 清理后再切换目录。`);
  }

  const status = installStatus(root, { scope: 'project' });
  const matchedTarget = status.targets.find(item => normalizePathKey(item.skills_dir) === normalizePathKey(fromSkillsAbs));

  const skillsToMove: string[] = [];
  const retiredToRemove: string[] = [];
  if (matchedTarget) {
    for (const skill of matchedTarget.skills) {
      if (!skill.on_disk) continue;
      if (skill.status === 'retired') retiredToRemove.push(skill.name);
      else skillsToMove.push(skill.name);
    }
  } else if (fromInfo?.isDirectory()) {
    for (const name of shippedSkillNames()) {
      if (existsSync(join(fromSkillsAbs, name, 'SKILL.md'))) skillsToMove.push(name);
    }
  }

  for (const name of skillsToMove) {
    const dest = join(toSkillsAbs, name);
    if (lstatSync(dest, { throwIfNoEntry: false })) {
      throw new InputError(`目标目录 ${toDir} 已存在 ${name}，为避免覆盖本地文件已中止目录切换。`);
    }
  }

  const movedSkills: string[] = [];
  for (const name of skillsToMove) {
    const src = join(fromSkillsAbs, name);
    const dest = join(toSkillsAbs, name);
    moveDirectory(src, dest);
    movedSkills.push(name);
  }

  const removedRetiredSkills: string[] = [];
  for (const name of retiredToRemove) {
    const src = join(fromSkillsAbs, name);
    if (lstatSync(src, { throwIfNoEntry: false })) {
      rmSync(src, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
      removedRetiredSkills.push(name);
    }
  }

  const removedAgents: string[] = [];
  const oldAgentsAbs = matchedTarget ? resolve(matchedTarget.agents_dir) : undefined;
  const shouldCleanOldAgents = Boolean(
    matchedTarget
    && oldAgentsAbs
    && (!toAgentsAbs || normalizePathKey(oldAgentsAbs) !== normalizePathKey(toAgentsAbs))
    && !lstatSync(oldAgentsAbs, { throwIfNoEntry: false })?.isSymbolicLink(),
  );
  if (matchedTarget && oldAgentsAbs && shouldCleanOldAgents) {
    const ext = matchedTarget.host === 'codex' ? '.toml' : '.md';
    for (const agent of matchedTarget.agents) {
      if (!agent.on_disk) continue;
      const file = join(oldAgentsAbs, `${agent.name}${ext}`);
      const fileInfo = lstatSync(file, { throwIfNoEntry: false });
      if (fileInfo && !fileInfo.isSymbolicLink() && fileInfo.isFile()) {
        rmSync(file, { force: true, ...RM_RETRY_OPTIONS });
        removedAgents.push(agent.name);
      }
    }
  }

  const protectedKeys = new Set([normalizePathKey(root), normalizePathKey(evolveDir(root))]);
  const removedEmptyDirs: string[] = [];
  if (removeIfEmptyRegularDir(fromSkillsAbs, protectedKeys)) removedEmptyDirs.push(fromRel);
  if (oldAgentsAbs && shouldCleanOldAgents && removeIfEmptyRegularDir(oldAgentsAbs, protectedKeys)) {
    removedEmptyDirs.push(oldAgentsAbs);
  }
  const oldParent = dirname(fromSkillsAbs);
  if (removeIfEmptyRegularDir(oldParent, protectedKeys)) removedEmptyDirs.push(oldParent);

  removeManifestTarget(status.manifest_path, fromSkillsAbs);
  const policyMigration = rewriteEvolutionPolicySkillRoot(root, fromDir, toDir);

  return {
    fromDir,
    toDir,
    movedSkills,
    removedRetiredSkills,
    removedAgents,
    removedEmptyDirs,
    oldDirTracked,
    ...(policyMigration.updated && policyMigration.path
      ? { updatedPolicy: { path: policyMigration.path, updatedTargets: policyMigration.updatedTargets } }
      : {}),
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
        [reuseLabel, ...switchOptions.map(item => item.label)],
      );
      if (!picked) return undefined;
      if (picked === reuseLabel) {
        return { target: matched?.target, dir, agentsDir: matched?.agentsDir, reused: true };
      }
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

export function registerOmpInit(api: OmpExtensionApi) {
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
            '  /evolve-init openviking [init|skills|status] 初始化、同步 Skills 基线或查看 OpenViking 状态',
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
          await handleOmpOpenViking(input.slice('openviking'.length), ctx);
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
        const switching = Boolean(choice.previousDir);
        const trackedBeforeSwitch = choice.previousDir ? hasTrackedEvolveSkills(root, choice.previousDir) : false;
        const openVikingConfigured = Boolean(readProject(root));
        const effect = switching
          ? [
            `将把 ${choice.previousDir} 中已有的随包 Skills 迁移到 ${choice.dir}（保留本地修改并补齐缺失的随包 Skills），清理旧目录中的随包 Skills 与 Agents（保留自定义文件），仅写入工作区，不自动提交 Git。`,
            ...(trackedBeforeSwitch ? ['旧目录包含已提交到 Git 的文件，切换后请检查 git status 并提交变更。'] : []),
            ...(openVikingConfigured ? ['当前仓库已接入 OpenViking：若演进策略引用了旧目录将一并改写，提交 Git 变更后请运行 /evolve-init openviking skills 同步远端技能基线。'] : []),
          ].join('\n')
          : isPluginReuse
            ? `检测到已有插件目录 ${choice.dir}，将保留现有 Skill 文件，仅继续执行本地 .gitignore、软链接与引导检查。`
            : choice.reused
              ? `将在已有目录 ${choice.dir} 中补齐缺失的随包 Skills（不覆盖本地修改），仅写入工作区，不自动提交 Git。`
              : `将安装项目 Skills 到 ${choice.dir}（Agents 到 ${choice.agentsDir ?? '.evolve/agents/'}），仅写入工作区，不自动提交 Git。`;

        const confirmLines = [
          `项目：${root}`,
          ...(choice.previousDir
            ? [`原 Skills 目录：${choice.previousDir}`, `新 Skills 目录：${choice.dir}（切换目录）`]
            : [`Skills 目录：${choice.dir}${choice.reused ? '（复用已有目录）' : ''}`]),
          '',
          effect,
        ];
        if (!await ctx.ui.confirm('确认纯本地初始化 Evolve 项目工作流？', confirmLines.join('\n'))) {
          ctx.ui.notify('已取消，未初始化项目。', 'info');
          return;
        }

        const migrated = choice.previousDir
          ? migrateSkillDirectory(root, choice.previousDir, choice.dir, choice.agentsDir)
          : undefined;

        const installed = isPluginReuse
          ? undefined
          : installSkills(root, [], installHostForTarget(choice.target), {
              useProjectRoot: choice.target === 'generic',
            });

        const post = await runLocalInitPostSteps(root, skillsRoot, ctx);
        const installLine = !installed
          ? '已复用现有插件目录'
          : `新增 ${installed.installed.length} 个、保留 ${installed.kept.length} 个`;
        const switchLine = migrated
          ? `已从 ${migrated.fromDir} 迁移到 ${migrated.toDir}（迁移 ${migrated.movedSkills.length} 个随包 Skills${migrated.removedAgents.length ? `，清理 ${migrated.removedAgents.length} 个旧随包 Agents` : ''}${migrated.updatedPolicy ? `，改写 ${migrated.updatedPolicy.path} 中 ${migrated.updatedPolicy.updatedTargets} 个演进目标` : ''}）`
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
