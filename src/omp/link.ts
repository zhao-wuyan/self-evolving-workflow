import { InputError } from '../common.js';
import type { OmpCommandContext } from './contract.js';
import { installHosts } from '../workflow-install.js';
import {
  linkHostTargets,
  type AgentFallbackMode,
  type SkillLinkAction,
  type SkillLinkEntry,
  type SkillLinkMode,
  type SkillLinkResult,
} from '../install/links.js';
import type { SkillLinkHookAction, SkillLinkHookResult } from '../install/link-hooks.js';

const usage = '/evolve-init link [apply|status|remove|hook|help] [agy|omp|claude|codex|all] [--mode entries|dir] [--agent-fallback skip|hardlink] [--all-worktrees] [--install-hook]';

export const linkHostChoices: ReadonlyArray<{ label: string; host: string }> = [
  { label: '链接到 .agents/（推荐：OMP / Antigravity / Codex / Claude 通用）', host: 'agy' },
  { label: '链接到 .omp/（OMP 专属）', host: 'omp' },
  { label: '链接到 .claude/（Claude Code）', host: 'claude' },
  { label: '链接到 .codex/（Codex，仅链接 skills）', host: 'codex' },
  { label: '链接到全部宿主（.agents / .claude / .codex / .omp）', host: 'all' },
];

const statusLabels: Record<SkillLinkEntry['status'], string> = {
  linked: '已建立链接',
  kept: '已存在（保持）',
  replaced: '已替换残留并建立链接',
  removed: '已移除',
  pruned: '已清理失效链接',
  missing: '未建立',
  conflict: '存在冲突（未改动）',
  skipped: '已跳过',
  detached: '硬链接已断链（需刷新）',
};

const hardlinkChoiceSkip = '跳过 agents（推荐：仅链接 skills，可开启 Windows 开发者模式启用文件软链接）';
const hardlinkChoiceUse = '使用 NTFS 硬链接（弊端：update / git pull 原子更新会断链成过期副本需重跑刷新；外观与普通文件无异且不可跨盘符）';

export function hasWindowsAgentEperm(result: SkillLinkResult): boolean {
  return result.entries.some(item =>
    item.kind === 'agents'
    && item.status === 'skipped'
    && /EPERM/i.test(item.detail ?? ''),
  );
}

export async function promptWindowsAgentFallback(ctx: OmpCommandContext): Promise<AgentFallbackMode> {
  if (typeof ctx.ui.select === 'function') {
    const picked = await ctx.ui.select(
      'Windows 未开启开发者模式，无法创建 .evolve/agents/*.md 文件软链接（skills 已正常通过 Junction 链接）。如何处理 agents？',
      [hardlinkChoiceSkip, hardlinkChoiceUse],
    );
    return picked === hardlinkChoiceUse ? 'hardlink' : 'skip';
  }
  const confirmed = await ctx.ui.confirm(
    'Windows 无法创建 agents 文件软链接（EPERM），是否改用 NTFS 硬链接？',
    '注意弊端：evolve update / git pull 原子替换源文件后硬链接会断链成过期副本（需重跑刷新）；外观与普通文件无异且不可跨盘符。选择“否”则跳过 agents（skills 仍正常生效）。',
  );
  return confirmed ? 'hardlink' : 'skip';
}

export function formatSkillLinkHookSummary(result: SkillLinkHookResult): string {
  const labels: Record<SkillLinkHookResult['hooks'][number]['status'], string> = {
    installed: '已安装',
    kept: '已存在（保持）',
    removed: '已移除',
    missing: '未安装',
    skipped: '已跳过',
  };
  const lines = [
    `Hooks 目录：${result.hooks_dir}`,
    ...(result.custom_hooks_path ? [`自定义 core.hooksPath：${result.custom_hooks_path}`] : []),
    '',
    ...result.hooks.map(item => `• ${item.name}：${labels[item.status]}${item.detail ? ` — ${item.detail}` : ''}`),
  ];
  if (result.warnings.length) {
    lines.push('', ...result.warnings.map(warning => `提示：${warning}`));
  }
  return lines.join('\n');
}

function summarizeGroupEntries(items: SkillLinkEntry[]): string {
  const counts = new Map<SkillLinkEntry['status'], number>();
  for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  if (items.length === 1) {
    const only = items[0];
    const detail = only.detail ? ` — ${only.detail}` : '';
    return `${statusLabels[only.status]}${detail}`;
  }
  const ordered: SkillLinkEntry['status'][] = [
    'linked', 'replaced', 'kept', 'removed', 'pruned', 'detached', 'conflict', 'skipped', 'missing',
  ];
  const parts: string[] = [];
  for (const st of ordered) {
    const count = counts.get(st);
    if (count) parts.push(`${statusLabels[st]} ${count} 项`);
  }
  return parts.join('，');
}

export function summarizeLinkedContainers(result: SkillLinkResult): string[] {
  const seen = new Set<string>();
  const containers: string[] = [];
  for (const item of result.entries) {
    if (item.status !== 'linked' && item.status !== 'kept' && item.status !== 'replaced') continue;
    const cfg = linkHostTargets[item.host];
    const container = item.kind === 'skills' ? cfg.skills : (cfg.agents ?? '.codex/agents');
    if (!seen.has(container)) {
      seen.add(container);
      containers.push(container);
    }
  }
  return containers;
}

export function formatSkillLinkSummary(result: SkillLinkResult): string {
  const groups = new Map<string, { linkDir: string; targetDir: string; items: SkillLinkEntry[] }>();
  for (const item of result.entries) {
    const cfg = linkHostTargets[item.host];
    const linkDir = item.kind === 'skills' ? cfg.skills : (cfg.agents ?? '.codex/agents');
    const targetDir = item.kind === 'skills' ? (result.source_skills ?? '.evolve/skills') : (result.source_agents ?? '.evolve/agents');
    const key = `${item.host}:${item.kind}`;
    const group = groups.get(key) ?? { linkDir, targetDir, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }

  const lines = [
    `模式：${result.mode === 'dir' ? '整目录链接（dir）' : '子项合并链接（entries）'}`,
    `源目录：Skills=${result.source_skills ?? '未检测到'}，Agents=${result.source_agents ?? '未检测到'}`,
    `排除文件：${result.exclude_path}`,
    '',
  ];

  for (const group of groups.values()) {
    lines.push(`• ${group.linkDir} -> ${group.targetDir}：${summarizeGroupEntries(group.items)}`);
    if (group.items.length > 1) {
      const notable = group.items.filter(item =>
        item.status === 'conflict' || item.status === 'detached' || (item.status === 'skipped' && item.link_path !== group.linkDir),
      );
      for (const item of notable) {
        const detail = item.detail ? ` — ${item.detail}` : '';
        lines.push(`  - ${item.link_path}：${statusLabels[item.status]}${detail}`);
      }
    }
  }

  if (result.excluded.length) {
    const preview = result.excluded.length > 6
      ? `${result.excluded.slice(0, 6).join('、')} 等共 ${result.excluded.length} 条`
      : result.excluded.join('、');
    lines.push('', `已写入 exclude：${preview}`);
  }
  if (result.hook) {
    lines.push('', formatSkillLinkHookSummary(result.hook));
  }
  if (result.worktrees?.length) {
    lines.push('', `已同步其他 worktree：${result.worktrees.length} 个`);
  }
  if (result.warnings.length) {
    lines.push('', ...[...new Set(result.warnings)].map(warning => `提示：${warning}`));
  }
  return lines.join('\n');
}

export async function selectLinkHost(action: SkillLinkAction, ctx: OmpCommandContext): Promise<string | undefined> {
  if (typeof ctx.ui.select === 'function') {
    const title = action === 'remove' ? '选择要移除本地软链接的宿主' : '选择要建立本地软链接的宿主';
    const picked = await ctx.ui.select(title, linkHostChoices.map(item => item.label));
    if (!picked) return undefined;
    return linkHostChoices.find(item => item.label === picked)?.host;
  }
  return 'agy';
}

export type ParsedLinkArgs =
  | { action: 'help' }
  | { action: 'hook'; hookAction: SkillLinkHookAction }
  | {
    action: SkillLinkAction;
    host?: string;
    mode?: SkillLinkMode;
    agentFallback?: AgentFallbackMode;
    allWorktrees?: boolean;
    installHook?: boolean;
  };

export function parseLinkArgs(raw: string): ParsedLinkArgs {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { action: 'apply' };
  const first = tokens[0].toLowerCase();
  if (first === 'help' || first === '--help' || first === '-h') return { action: 'help' };

  if (first === 'hook') {
    if (tokens.length > 2) throw new InputError(usage);
    const sub = (tokens[1] ?? 'install').toLowerCase();
    if (sub !== 'install' && sub !== 'status' && sub !== 'remove') throw new InputError(usage);
    return { action: 'hook', hookAction: sub };
  }

  let mode: SkillLinkMode | undefined;
  let agentFallback: AgentFallbackMode | undefined;
  let allWorktrees = false;
  let installHook = false;
  const positional: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--all-worktrees') {
      allWorktrees = true;
    } else if (token === '--install-hook') {
      installHook = true;
    } else if (token === '--mode') {
      const value = tokens[++i]?.toLowerCase();
      if (value !== 'entries' && value !== 'dir') throw new InputError(usage);
      mode = value;
    } else if (token === '--agent-fallback') {
      const value = tokens[++i]?.toLowerCase();
      if (value !== 'skip' && value !== 'hardlink') throw new InputError(usage);
      agentFallback = value;
    } else if (token.startsWith('-')) {
      throw new InputError(usage);
    } else {
      positional.push(token);
    }
  }

  if (!positional.length) {
    return { action: 'apply', mode, agentFallback, allWorktrees, installHook };
  }

  const head = positional[0].toLowerCase();
  const hostSet = new Set<string>([...installHosts, 'all']);
  if (hostSet.has(head) || head.split(',').every(item => hostSet.has(item))) {
    if (positional.length > 1) throw new InputError(usage);
    return { action: 'apply', host: head, mode, agentFallback, allWorktrees, installHook };
  }
  const action: SkillLinkAction = head === 'unlink'
    ? 'remove'
    : head === 'apply' || head === 'status' || head === 'remove'
      ? head
      : (() => { throw new InputError(usage); })();
  if (positional.length > 2) throw new InputError(usage);
  return { action, host: positional[1], mode, agentFallback, allWorktrees, installHook };
}
