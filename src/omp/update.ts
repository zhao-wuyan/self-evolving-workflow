import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../common.js';
import type { OmpCommandContext } from './contract.js';
import { gitText } from '../openviking/git.js';
import { readProject } from '../openviking/config.js';
import {
  installHosts, installStatus, pluginStatus, updateWorkflow,
  type ProjectInstallHost, type SkillInstallStatus, type WorkflowUpdateTargets,
} from '../workflow-install.js';
import { skillUpdateSignature, pluginUpdateSignature } from '../install/status-and-update.js';
import { hasEvolveAgentFiles } from '../install/agents.js';
import { normalizePathForCompare } from '../install/link-git.js';
import { hasManagedLinksInHost, isManagedLinkContainer, linkHosts, type LinkHost } from '../install/links.js';
import { hasEvolveSkillFiles } from '../install/targets.js';

const bundledSkillsSource = normalizePathForCompare(fileURLToPath(new URL('../../skills', import.meta.url)));

const usage = '/evolve-init update [evolve|agy|omp|claude|codex|all] [--force]';
const allowedHosts = new Set<string>(['evolve', ...installHosts, 'all']);

export const updateCompletions = [
  { value: 'update evolve', label: 'evolve', description: '仅更新隔离目录 .evolve/skills/ 与 .evolve/agents/' },
  { value: 'update agy', label: 'agy', description: '仅更新跨宿主目录 .agents/skills/ 与 .agents/agents/' },
  { value: 'update omp', label: 'omp', description: '仅更新 OMP 专属目录 .omp/skills/ 与 .omp/agents/' },
  { value: 'update --force', label: '--force', description: '强制覆盖当前项目已安装的 Skills 与 Agents' },
] as const;

export interface ParsedUpdateArgs {
  help?: boolean;
  host?: string;
  force: boolean;
}

export function parseUpdateArgs(raw: string): ParsedUpdateArgs {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let host: string | undefined;
  let force = false;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'help' || lower === '--help' || lower === '-h') return { help: true, force: false };
    if (lower === '--force' || lower === '-f') {
      force = true;
      continue;
    }
    if (host) throw new InputError(usage);
    const parts = lower.split(',').filter(Boolean);
    if (!parts.length || parts.some(part => !allowedHosts.has(part)) || (parts.includes('all') && lower !== 'all')) {
      throw new InputError(usage);
    }
    host = lower;
  }
  return { host, force };
}

function displayRel(root: string, path: string): string {
  const rel = relative(root, path).replace(/\\/g, '/');
  return rel ? `${rel.replace(/\/+$/, '')}/` : './';
}

function summarizeStatusBucket(items: SkillInstallStatus[], force: boolean) {
  const upgrade = items
    .filter(item => item.status === 'outdated' || (force && item.on_disk && (item.status === 'up_to_date' || item.status === 'locally_modified')))
    .map(item => item.name);
  const preserved = force ? [] : items.filter(item => item.status === 'locally_modified').map(item => item.name);
  const install = items.filter(item => item.status === 'not_installed').map(item => item.name);
  const prune = items.filter(item => item.status === 'retired').map(item => item.name);
  return { upgrade, preserved, install, prune, hasChanges: upgrade.length > 0 || install.length > 0 || prune.length > 0 };
}

function detectDirtyPaths(root: string, dirs: string[]): string[] {
  const relDirs = dirs
    .map(dir => relative(root, dir).replace(/\\/g, '/'))
    .filter(rel => rel && !rel.startsWith('..') && existsSync(resolve(root, rel)));
  if (!relDirs.length) return [];
  try {
    const out = gitText(root, ['status', '--porcelain', '--', ...relDirs]);
    if (!out) return [];
    return out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function isSymlink(path: string): boolean {
  return Boolean(lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink());
}

function isLinkedHostTarget(
  root: string,
  target: { host?: ProjectInstallHost | null; skills_dir: string; agents_dir: string },
): boolean {
  const hasSymlink = isSymlink(target.skills_dir) || isSymlink(target.agents_dir);
  const hasContainer = isManagedLinkContainer(target.skills_dir, root, 'skills')
    || isManagedLinkContainer(target.agents_dir, root, 'agents');
  const hasHostLinks = Boolean(target.host && target.host !== 'evolve' && hasManagedLinksInHost(root, target.host as LinkHost));
  if (!hasSymlink && !hasContainer && !hasHostLinks) return false;
  return !hasEvolveSkillFiles(target.skills_dir, root)
    && !hasEvolveAgentFiles(target.agents_dir, target.host ?? undefined, root);
}

export async function handleOmpUpdate(rest: string, ctx: OmpCommandContext): Promise<void> {
  const parsed = parseUpdateArgs(rest);
  if (parsed.help) {
    ctx.ui.notify([
      `用法：${usage}`,
      '仅检查并更新当前项目已安装的 Skills、Agents、受管引导与项目插件（不触及用户级全局目录）。',
      '更新前会先预览变更并请求确认；--force 强制重新覆盖内容一致的包。',
    ].join('\n'), 'info');
    return;
  }

  const root = realpathSync(ctx.cwd);
  const host = parsed.host === 'all' ? undefined : parsed.host;
  const status = installStatus(root, { scope: 'project', host });
  const symlinkedTargets = status.targets.filter(target => isLinkedHostTarget(root, target));
  const installedSkillTargets = status.targets.filter(target =>
    normalizePathForCompare(target.skills_dir) !== bundledSkillsSource
    && !isLinkedHostTarget(root, target)
    && (target.skills.some(item => item.on_disk) || target.agents.some(item => item.on_disk)),
  );
  const plugins = pluginStatus(root, { scope: 'project' });
  const hostFilter = host ? new Set(host.split(',')) : undefined;
  const installedPluginTargets = plugins.targets.filter(target =>
    target.on_disk && (!hostFilter || hostFilter.has(target.host)),
  );

  if (!installedSkillTargets.length && !installedPluginTargets.length) {
    if (symlinkedTargets.length) {
      const dirs = symlinkedTargets.map(item => displayRel(root, item.skills_dir)).join('、');
      ctx.ui.notify(`${dirs} 是本地软链接目录，无需单独更新；请直接运行 /evolve-init update 更新真实源目录。`, 'info');
      return;
    }
    const hint = parsed.host
      ? `当前项目未检测到宿主 "${parsed.host}" 的已安装目录；如需首次安装请运行 /evolve-init。`
      : '当前项目尚未安装 Evolve Skills；请先运行 /evolve-init（或 /evolve-init openviking）进行初始化。';
    ctx.ui.notify(hint, 'info');
    return;
  }

  const previewLines: string[] = [
    `项目：${root}`,
    `随包版本：v${status.bundle_version}${parsed.force ? '（强制覆盖模式）' : ''}`,
    '',
  ];
  const touchedDirs: string[] = [];
  const targets: WorkflowUpdateTargets = { skills: [], plugins: [] };

  for (const target of installedSkillTargets) {
    const skills = summarizeStatusBucket(target.skills, parsed.force);
    const agents = summarizeStatusBucket(target.agents, parsed.force);
    const instructionsOutdated = target.instructions_status === 'outdated';
    if (!skills.hasChanges && !agents.hasChanges && !instructionsOutdated) continue;

    targets.skills.push({ dir: target.skills_dir, signature: skillUpdateSignature(target) });
    touchedDirs.push(target.skills_dir, target.agents_dir);
    previewLines.push(`• ${displayRel(root, target.skills_dir)}${target.host ? `（宿主：${target.host}）` : ''}`);
    if (skills.upgrade.length) previewLines.push(`  - 替换 Skills（${skills.upgrade.length}）：${skills.upgrade.join('、')}`);
    if (skills.preserved.length) previewLines.push(`  - 保护本地自进化 Skills（${skills.preserved.length}，需 --force 覆盖）：${skills.preserved.join('、')}`);
    if (skills.install.length) previewLines.push(`  - 补装 Skills（${skills.install.length}）：${skills.install.join('、')}`);
    if (skills.prune.length) previewLines.push(`  - 清理退役旧包（${skills.prune.length}）：${skills.prune.join('、')}`);
    if (agents.hasChanges) {
      const parts: string[] = [];
      if (agents.upgrade.length) parts.push(`更新 ${agents.upgrade.length}`);
      if (agents.install.length) parts.push(`补装 ${agents.install.length}`);
      if (agents.prune.length) parts.push(`清理 ${agents.prune.length}`);
      previewLines.push(`  - Agents（${displayRel(root, target.agents_dir)}）：${parts.join('、')}`);
    }
    if (instructionsOutdated) {
      previewLines.push(`  - 刷新受管引导区块：${relative(root, target.instructions).replace(/\\/g, '/')}`);
    }
  }

  for (const plugin of installedPluginTargets) {
    if (plugin.status !== 'outdated' && !parsed.force) continue;
    targets.plugins.push({ host: plugin.host, pluginDir: plugin.plugin_dir, signature: pluginUpdateSignature(plugin) });
    touchedDirs.push(plugin.plugin_dir);
    previewLines.push(`• 插件 ${plugin.host}（${displayRel(root, plugin.plugin_dir)}）：${plugin.status === 'outdated' ? '需要更新' : '强制刷新'}`);
  }

  if (!targets.skills.length && !targets.plugins.length) {
    const dirs = [
      ...installedSkillTargets.map(item => displayRel(root, item.skills_dir)),
      ...installedPluginTargets.map(item => `${item.host} 插件`),
    ];
    ctx.ui.notify(`当前项目已是随包最新版本（v${status.bundle_version}），无需更新：${dirs.join('、')}。`, 'info');
    return;
  }

  const dirty = detectDirtyPaths(root, touchedDirs);
  previewLines.push('');
  if (dirty.length) {
    previewLines.push(`⚠ 检测到待更新目录存在 ${dirty.length} 项未提交改动；更新会整目录替换内容不同的 Skill 且不自动合并，请确认已保存或提交。`);
  } else {
    previewLines.push('说明：更新会整目录替换内容不同的 Skill 且不自动合并；仅写入本地工作区，不自动提交 Git。');
  }

  const session = ctx.sessionManager.getSessionId();
  const leaf = ctx.sessionManager.getLeafId();
  const confirmed = await ctx.ui.confirm('确认更新当前项目的 Evolve Skills 与 Agents？', previewLines.join('\n'));
  if (!confirmed) {
    ctx.ui.notify('已取消，未修改项目 Skills。', 'info');
    return;
  }

  if (ctx.sessionManager.getSessionId() !== session || ctx.sessionManager.getLeafId() !== leaf || realpathSync(ctx.cwd) !== root) {
    throw new InputError('会话或项目已变更，请重新预览并确认更新。');
  }
  const result = updateWorkflow(root, { scope: 'project', host, targets, force: parsed.force });

  const summary: string[] = [
    `项目 Skills 更新完成（随包版本 v${result.bundle_version}）`,
    '',
  ];
  for (const target of result.skills.targets) {
    const parts: string[] = [];
    if (target.upgraded.length) parts.push(`更新 ${target.upgraded.length}`);
    if (target.installed.length) parts.push(`补装 ${target.installed.length}`);
    if (target.pruned.length) parts.push(`清理 ${target.pruned.length}`);
    if (target.kept.length) parts.push(`保留 ${target.kept.length}`);
    summary.push(`• ${displayRel(root, target.skills_dir)}：Skills ${parts.join('、') || '无变更'}`);
    const agentParts: string[] = [];
    if (target.agents.upgraded.length) agentParts.push(`更新 ${target.agents.upgraded.length}`);
    if (target.agents.installed.length) agentParts.push(`补装 ${target.agents.installed.length}`);
    if (target.agents.pruned.length) agentParts.push(`清理 ${target.agents.pruned.length}`);
    if (agentParts.length) {
      summary.push(`  Agents（${displayRel(root, target.agents_dir)}）：${agentParts.join('、')}`);
    }
  }
  for (const plugin of result.plugins.targets) {
    summary.push(`• 插件 ${plugin.host}（${displayRel(root, plugin.plugin_dir)}）：${plugin.action_status}`);
  }
  const openVikingConfigured = Boolean(readProject(root));
  summary.push(
    '',
    openVikingConfigured
      ? '下一步：运行 git diff 检查变更并提交到 Git；提交后请运行 /evolve-init openviking skills 将更新后的 Skills 基线同步到远端 OpenViking。'
      : '下一步：运行 git diff 检查变更后再提交到 Git。',
  );
  if (symlinkedTargets.length || linkHosts.some(linkHost => hasManagedLinksInHost(root, linkHost))) {
    summary.push('本次不改动其他宿主或工作区的链接；如需刷新本机受管链接，请运行 /evolve-init link apply。');
  }
  ctx.ui.notify(summary.join('\n'), 'info');
}
