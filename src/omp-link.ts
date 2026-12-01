import { InputError } from './common.js';
import type { OmpCommandContext } from './omp-contract.js';
import { installHosts } from './workflow-install.js';
import { type SkillLinkAction, type SkillLinkResult } from './workflow-link.js';

const usage = '/evolve-init link [apply|status|remove|help] [agy|omp|claude|codex|all]';

export const linkHostChoices: ReadonlyArray<{ label: string; host: string }> = [
  { label: '链接到 .agents/（推荐：OMP / Antigravity / Codex / Claude 通用）', host: 'agy' },
  { label: '链接到 .omp/（OMP 专属）', host: 'omp' },
  { label: '链接到 .claude/（Claude Code）', host: 'claude' },
  { label: '链接到 .codex/（Codex，仅链接 skills）', host: 'codex' },
  { label: '链接到全部宿主（.agents / .claude / .codex / .omp）', host: 'all' },
];

export function formatSkillLinkSummary(result: SkillLinkResult): string {
  const statusLabels: Record<SkillLinkResult['entries'][number]['status'], string> = {
    linked: '已建立链接',
    kept: '已存在（保持）',
    removed: '已移除',
    missing: '未建立',
    conflict: '存在冲突（未改动）',
    skipped: '已跳过',
  };
  const lines = [
    `源目录：Skills=${result.source_skills ?? '未检测到'}，Agents=${result.source_agents ?? '未检测到'}`,
    `排除文件：${result.exclude_path}`,
    '',
    ...result.entries.map(item => {
      const detail = item.detail ? ` — ${item.detail}` : '';
      return `• ${item.link_path} -> ${item.target_path}：${statusLabels[item.status]}${detail}`;
    }),
  ];
  if (result.excluded.length) {
    lines.push('', `已写入 exclude：${result.excluded.join('、')}`);
  }
  if (result.warnings.length) {
    lines.push('', ...result.warnings.map(warning => `提示：${warning}`));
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

export function parseLinkArgs(raw: string): { action: SkillLinkAction | 'help'; host?: string } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { action: 'apply' };
  const first = tokens[0].toLowerCase();
  if (first === 'help' || first === '--help' || first === '-h') return { action: 'help' };
  const hostSet = new Set<string>([...installHosts, 'all']);
  if (hostSet.has(first) || first.split(',').every(item => hostSet.has(item))) {
    if (tokens.length > 1) throw new InputError(usage);
    return { action: 'apply', host: first };
  }
  const action: SkillLinkAction = first === 'unlink'
    ? 'remove'
    : first === 'apply' || first === 'status' || first === 'remove'
      ? first
      : (() => { throw new InputError(usage); })();
  if (tokens.length > 2) throw new InputError(usage);
  return { action, host: tokens[1] };
}
