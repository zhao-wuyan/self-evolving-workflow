import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { InputError, writeTextAtomic } from '../common.js';
import { hasEvolveAgentFiles } from './agents.js';
import { validateInstallDirectory } from './fs-sync.js';
import { isRegularDirectory } from './link-git.js';
import { hasManagedLinksInHost, isManagedLinkContainer } from './links.js';
import {
  bundle,
  hasEvolveSkillFiles,
  installHosts,
  instructionEndMarker,
  instructionStartMarker,
  projectEvolveTarget,
  projectRootTarget,
  scopeAndHost,
  type InstallHost,
  type InstallScope,
  type InstallTarget,
  type ProjectInstallHost,
} from './targets.js';

/** 仅当目标宿主不存在任何非链接的真实 Evolve Skill 或 Agent 文件且存在受管链接时，才判定为纯链接目标。 */
export function isManagedTargetLinkedOnly(target: InstallTarget, root: string): boolean {
  const hasContainer = isManagedLinkContainer(target.skillsDir, root, 'skills')
    || isManagedLinkContainer(target.agentsDir, root, 'agents');
  const resolvedHost = target.host
    ?? (resolve(target.skillsDir) === resolve(root, '.agents', 'skills') ? 'agy' : undefined);
  const hasHostLinks = Boolean(resolvedHost && resolvedHost !== 'evolve' && hasManagedLinksInHost(root, resolvedHost));
  if (!hasContainer && !hasHostLinks) return false;
  return !hasEvolveSkillFiles(target.skillsDir, root)
    && !hasEvolveAgentFiles(target.agentsDir, target.host, root);
}

function renderRulesLines(skillsLabels: string[]): string[] {
  const locations = [...new Set(skillsLabels)].sort().map(label => '`' + label + '`').join(' or ');
  const template = readFileSync(join(bundle, 'rules', 'AGENTS.md'), 'utf8').trim();
  const rendered = template.includes('{{SKILLS_LOCATIONS}}')
    ? template.replaceAll('{{SKILLS_LOCATIONS}}', locations)
    : template.replace(/\bin `skills\/` for project orchestration\b/, `in ${locations} for project orchestration`);
  return rendered.split(/\r?\n/);
}

export function buildManagedInstructions(skillsLabels: string[], newline: string): string {
  return [instructionStartMarker, ...renderRulesLines(skillsLabels), instructionEndMarker].join(newline);
}

export function buildPluginRulesMarkdown(): string {
  return renderRulesLines(['skills/']).join('\n') + '\n';
}

function replaceManagedInstructions(current: string, guideBlock: string): string | undefined {
  const startIdx = current.indexOf(instructionStartMarker);
  if (startIdx >= 0) {
    const endIdx = current.indexOf(instructionEndMarker, startIdx + instructionStartMarker.length);
    if (endIdx >= 0) {
      return current.slice(0, startIdx) + guideBlock + current.slice(endIdx + instructionEndMarker.length);
    }
  }
  const legacyInstallMatch = /^# (?:Evolve Workflow|Self-Evolving Workflow)[ \t]*\r?\n\r?\nUse Evolve for Session and Run control\. Run `(?:agent-memory|evolve) context[^\r\n]*\r?\n[^\r\n]*\r?\nRead the relevant package in [^\r\n]*\r?\nUse `evolve skill workflows`[^\r\n]*\r?\nUse `evolve kb import`[^\r\n]*/m.exec(current);
  if (legacyInstallMatch) {
    return current.slice(0, legacyInstallMatch.index) + guideBlock + current.slice(legacyInstallMatch.index + legacyInstallMatch[0].length);
  }
  const legacyGlobalMatch = /^# Evolve Workflow[ \t]*\r?\n[\s\S]*?\S(?=(?:\r?\n)+# |\s*(?![\s\S]))/m.exec(current);
  if (legacyGlobalMatch &&
      legacyGlobalMatch[0].includes('## Project knowledge gate') &&
      legacyGlobalMatch[0].includes('never write `.workflow/specs/` or `.workflow/knowhow/` files directly')) {
    return current.slice(0, legacyGlobalMatch.index) + guideBlock + current.slice(legacyGlobalMatch.index + legacyGlobalMatch[0].length);
  }
  return undefined;
}

export function provisionInstructions(path: string, skillsLabels: string[], installBase?: string): void {
  if (installBase) validateInstallDirectory(installBase, dirname(path), 'Instructions');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new InputError('Use a regular instruction file: ' + path);
  const current = info ? readFileSync(path, 'utf8') : '';
  const newline = current.includes('\r\n') ? '\r\n' : '\n';
  const guideBlock = buildManagedInstructions(skillsLabels, newline);
  const replaced = current ? replaceManagedInstructions(current, guideBlock) : undefined;
  if (replaced !== undefined) {
    if (replaced === current) return;
    writeTextAtomic(path, replaced);
    return;
  }
  // 保留无托管标记的自有说明文件（例如仓库根目录 AGENTS.md）。
  if (/^# (?:Evolve Workflow|Self-Evolving Workflow)\s*$/m.test(current)) return;
  writeTextAtomic(path, current ? current + newline + newline + guideBlock + newline : guideBlock + newline);
}

export function activeInstructionLabels(
  root: string,
  scope: InstallScope,
  instructionsPath: string,
  explicitLabels: string[],
): string[] {
  const resolved = resolve(instructionsPath);
  const labels = [...explicitLabels];
  if (scope === 'project') {
    const targets = [
      projectEvolveTarget(root),
      projectRootTarget(root),
      ...installHosts.map(host => scopeAndHost(root, scope, host)),
    ];
    for (const target of targets) {
      if (
        resolve(target.instructions) === resolved
        && !isManagedTargetLinkedOnly(target, root)
        && hasEvolveSkillFiles(target.skillsDir, root)
      ) {
        labels.push(target.skillsLabel);
      }
    }
    for (const candidate of installHosts) {
      if (candidate === 'codex' && resolved === resolve(join(root, 'AGENTS.md')) && existsSync(join(root, '.codex', 'plugins', 'self-evolving-workflow', 'skills'))) {
        labels.push('.codex/plugins/self-evolving-workflow/skills/');
      }
      if (candidate === 'claude' && resolved === resolve(join(root, 'CLAUDE.md')) && existsSync(join(root, '.claude', 'plugins', 'self-evolving-workflow', 'skills'))) {
        labels.push('.claude/plugins/self-evolving-workflow/skills/');
      }
    }
    return [...new Set(labels)];
  }
  for (const candidate of installHosts) {
    const target = scopeAndHost(root, 'user', candidate);
    if (resolved === resolve(target.instructions) && hasEvolveSkillFiles(target.skillsDir)) {
      labels.push('skills/');
    }
  }
  return [...new Set(labels)];
}

export function managedInstructionStatus(path: string, skillsLabels: string[]) {
  if (!existsSync(path)) return 'missing' as const;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile()) return 'invalid' as const;
  const current = readFileSync(path, 'utf8');
  const newline = current.includes('\r\n') ? '\r\n' : '\n';
  const expected = buildManagedInstructions(skillsLabels, newline);
  const replaced = replaceManagedInstructions(current, expected);
  if (replaced !== undefined) return replaced === current ? ('up_to_date' as const) : ('outdated' as const);
  if (/^# (?:Evolve Workflow|Self-Evolving Workflow)\s*$/m.test(current)) return 'custom' as const;
  return 'unmanaged' as const;
}

function resolveProjectInstructionTarget(root: string, skillsRootOrHost?: ProjectInstallHost | 'generic' | string): { path: string; label: string } {
  if (!skillsRootOrHost || skillsRootOrHost === 'generic' || skillsRootOrHost === 'skills') {
    return { path: join(root, 'AGENTS.md'), label: 'skills/' };
  }
  if (skillsRootOrHost === 'evolve' || skillsRootOrHost.replace(/\/+$/, '') === '.evolve/skills') {
    return { path: join(root, 'AGENTS.md'), label: '.evolve/skills/' };
  }
  if (installHosts.includes(skillsRootOrHost as InstallHost)) {
    const target = scopeAndHost(root, 'project', skillsRootOrHost as InstallHost);
    return { path: target.instructions, label: target.skillsLabel };
  }
  const normalized = skillsRootOrHost.replace(/\/+$/, '');
  const instructions = normalized.startsWith('.claude/') ? join(root, 'CLAUDE.md') : join(root, 'AGENTS.md');
  return { path: instructions, label: `${normalized}/` };
}

export function projectInstructionPlan(root: string, skillsRootOrHost?: ProjectInstallHost | 'generic' | string) {
  const { path, label } = resolveProjectInstructionTarget(root, skillsRootOrHost);
  const labels = activeInstructionLabels(root, 'project', path, [label]);
  const status = managedInstructionStatus(path, labels);
  const info = lstatSync(path, { throwIfNoEntry: false });
  const current = info?.isFile() ? readFileSync(path, 'utf8') : '';
  const hasUnmarkedEvolveHeading = status === 'custom' && /^# (?:Evolve Workflow|Self-Evolving Workflow)\s*$/m.test(current);
  const needsProvision = !info ? true : info.isFile() && (status === 'outdated' || (status === 'custom' && !hasUnmarkedEvolveHeading));
  return { path, labels, status, needs_provision: needsProvision };
}

export function provisionProjectInstructions(root: string, skillsRootOrHost?: ProjectInstallHost | 'generic' | string) {
  const plan = projectInstructionPlan(root, skillsRootOrHost);
  if (!plan.needs_provision) return { path: plan.path, status: 'kept' as const };
  provisionInstructions(plan.path, plan.labels);
  return { path: plan.path, status: 'updated' as const };
}
