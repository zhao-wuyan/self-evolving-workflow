import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { InputError } from './common.js';
import { gitText } from './openviking/git.js';
import { installHosts, parseInstallHosts, type InstallHost } from './workflow-install.js';

export type SkillLinkAction = 'apply' | 'status' | 'remove';

export interface SkillLinkOptions {
  host?: string;
}

export interface SkillLinkEntry {
  host: InstallHost;
  kind: 'skills' | 'agents';
  link_path: string;
  target_path: string;
  status: 'linked' | 'kept' | 'removed' | 'missing' | 'conflict' | 'skipped';
  detail?: string;
}

export interface SkillLinkResult {
  schema_version: 'evolve-skill-link/1.0';
  action: SkillLinkAction;
  root: string;
  source_skills: string | null;
  source_agents: string | null;
  exclude_path: string;
  excluded: string[];
  entries: SkillLinkEntry[];
  warnings: string[];
}

const excludeStartMarker = '# evolve:local-links:start';
const excludeEndMarker = '# evolve:local-links:end';

const hostLinkTargets: Readonly<Record<InstallHost, { skills: string; agents?: string; agentsNote?: string }>> = {
  agy: { skills: '.agents/skills', agents: '.agents/agents' },
  claude: { skills: '.claude/skills', agents: '.claude/agents' },
  omp: { skills: '.omp/skills', agents: '.omp/agents' },
  codex: {
    skills: '.codex/skills',
    agentsNote: 'Codex agents require .toml files; skipped linking .evolve/agents (.md). Run `evolve skill install --scope user --host codex --yes` for Codex agents.',
  },
};

export const linkHelp = [
  'Usage: evolve skill link [apply|status|remove] --host <codex|claude|agy|omp|all> [--root <project>]',
  '',
  '  apply   Create local host symlinks/junctions to .evolve/skills (and .evolve/agents) and add them to .git/info/exclude (default)',
  '  status  Inspect local host symlinks and .git/info/exclude entries',
  '  remove  Remove managed local host symlinks and clean .git/info/exclude (alias: unlink)',
].join('\n');

function isRegularDirectory(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function normalizePathForCompare(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameRealTarget(linkAbs: string, sourceAbs: string): boolean {
  try {
    return normalizePathForCompare(realpathSync(linkAbs)) === normalizePathForCompare(realpathSync(sourceAbs));
  } catch {
    try {
      const raw = readlinkSync(linkAbs);
      const resolvedLink = isAbsolute(raw) ? raw : resolve(dirname(linkAbs), raw);
      return normalizePathForCompare(resolvedLink) === normalizePathForCompare(sourceAbs);
    } catch {
      return false;
    }
  }
}

function removeSymlinkOnly(linkAbs: string): void {
  const info = lstatSync(linkAbs, { throwIfNoEntry: false });
  if (!info?.isSymbolicLink()) {
    throw new InputError('Refusing to remove non-symlink path: ' + linkAbs);
  }
  try {
    unlinkSync(linkAbs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR')) {
      rmdirSync(linkAbs);
      return;
    }
    throw error;
  }
}

function createDirectoryLink(sourceAbs: string, destAbs: string): void {
  mkdirSync(dirname(destAbs), { recursive: true });
  if (process.platform === 'win32') {
    symlinkSync(resolve(sourceAbs), destAbs, 'junction');
    return;
  }
  const rel = relative(dirname(destAbs), sourceAbs);
  symlinkSync(rel, destAbs, 'dir');
}

function resolveSources(root: string): { skills: string | null; agents: string | null } {
  if (isRegularDirectory(join(root, '.evolve', 'skills'))) {
    return {
      skills: '.evolve/skills',
      agents: isRegularDirectory(join(root, '.evolve', 'agents')) ? '.evolve/agents' : null,
    };
  }
  if (isRegularDirectory(join(root, 'skills'))) {
    return {
      skills: 'skills',
      agents: isRegularDirectory(join(root, 'agents')) ? 'agents' : null,
    };
  }
  return {
    skills: null,
    agents: isRegularDirectory(join(root, '.evolve', 'agents')) ? '.evolve/agents' : null,
  };
}

function resolveExcludePath(root: string): string {
  const raw = gitText(root, ['rev-parse', '--git-path', 'info/exclude']);
  return isAbsolute(raw) ? raw : resolve(root, raw);
}

function readManagedExcludes(excludePath: string): string[] {
  if (!existsSync(excludePath)) return [];
  const text = readFileSync(excludePath, 'utf8');
  const start = text.indexOf(excludeStartMarker);
  if (start < 0) return [];
  const end = text.indexOf(excludeEndMarker, start + excludeStartMarker.length);
  if (end < 0) return [];
  return text
    .slice(start + excludeStartMarker.length, end)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

function writeManagedExcludes(excludePath: string, patterns: string[]): string[] {
  const sorted = [...new Set(patterns)].sort((a, b) => a.localeCompare(b, 'en'));
  const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const start = current.indexOf(excludeStartMarker);
  const end = start >= 0 ? current.indexOf(excludeEndMarker, start + excludeStartMarker.length) : -1;
  const block = sorted.length ? [excludeStartMarker, ...sorted, excludeEndMarker].join(eol) : '';

  let next: string;
  if (start >= 0 && end >= 0) {
    const before = current.slice(0, start).replace(/(?:\r?\n)+$/, '');
    const after = current.slice(end + excludeEndMarker.length).replace(/^(?:\r?\n)+/, '');
    const parts = [before, block, after].filter(Boolean);
    next = parts.length ? parts.join(eol + eol) + eol : '';
  } else if (block) {
    const trimmed = current.replace(/(?:\r?\n)+$/, '');
    next = trimmed ? `${trimmed}${eol}${eol}${block}${eol}` : `${block}${eol}`;
  } else {
    next = current;
  }

  if (next !== current) {
    mkdirSync(dirname(excludePath), { recursive: true });
    writeFileSync(excludePath, next, 'utf8');
  }
  return sorted;
}

function expectedTargetFor(kind: 'skills' | 'agents', sources: { skills: string | null; agents: string | null }): string {
  return kind === 'skills' ? (sources.skills ?? '.evolve/skills') : (sources.agents ?? '.evolve/agents');
}

function isManagedTarget(linkAbs: string, root: string, kind: 'skills' | 'agents', sources: { skills: string | null; agents: string | null }): boolean {
  const candidates = kind === 'skills'
    ? [sources.skills, '.evolve/skills', 'skills']
    : [sources.agents, '.evolve/agents', 'agents'];
  return [...new Set(candidates.filter((item): item is string => Boolean(item)))].some(candidate =>
    sameRealTarget(linkAbs, join(root, candidate)),
  );
}

export function manageSkillLinks(cwd: string, action: SkillLinkAction = 'apply', options: SkillLinkOptions = {}): SkillLinkResult {
  const root = gitText(cwd, ['rev-parse', '--show-toplevel']);
  const excludePath = resolveExcludePath(root);
  const sources = resolveSources(root);

  if (action !== 'status' && !options.host) {
    throw new InputError(`Specify --host <${installHosts.join('|')}|all> for evolve skill link ${action}`);
  }
  const selectedHosts = options.host ? parseInstallHosts(options.host) : [...installHosts];

  if (action === 'apply' && !sources.skills) {
    throw new InputError('No .evolve/skills or skills directory found. Run `evolve skill install --scope project --host evolve --yes` first.');
  }

  const entries: SkillLinkEntry[] = [];
  const warnings: string[] = [];
  const nextExcludes = new Set(readManagedExcludes(excludePath));

  for (const host of selectedHosts) {
    const config = hostLinkTargets[host];
    const pairs: Array<{ kind: 'skills' | 'agents'; linkRel: string; sourceRel: string | null }> = [
      { kind: 'skills', linkRel: config.skills, sourceRel: sources.skills },
    ];
    if (config.agents) {
      pairs.push({ kind: 'agents', linkRel: config.agents, sourceRel: sources.agents });
    } else if (config.agentsNote && (action === 'apply' || sources.agents)) {
      warnings.push(config.agentsNote);
      entries.push({
        host,
        kind: 'agents',
        link_path: '.codex/agents',
        target_path: expectedTargetFor('agents', sources),
        status: 'skipped',
        detail: config.agentsNote,
      });
    }

    for (const { kind, linkRel, sourceRel } of pairs) {
      const linkAbs = join(root, linkRel);
      const targetRel = expectedTargetFor(kind, sources);
      const excludePattern = `/${linkRel}`;
      const info = lstatSync(linkAbs, { throwIfNoEntry: false });

      if (action === 'status') {
        if (!info) {
          entries.push({ host, kind, link_path: linkRel, target_path: targetRel, status: 'missing' });
        } else if (info.isSymbolicLink() && isManagedTarget(linkAbs, root, kind, sources)) {
          entries.push({ host, kind, link_path: linkRel, target_path: targetRel, status: 'linked' });
        } else {
          entries.push({
            host,
            kind,
            link_path: linkRel,
            target_path: targetRel,
            status: 'conflict',
            detail: info.isSymbolicLink() ? 'Points to a different target' : 'Regular path already exists',
          });
        }
        continue;
      }

      if (action === 'remove') {
        if (!info) {
          nextExcludes.delete(excludePattern);
          entries.push({ host, kind, link_path: linkRel, target_path: targetRel, status: 'missing' });
        } else if (info.isSymbolicLink() && isManagedTarget(linkAbs, root, kind, sources)) {
          removeSymlinkOnly(linkAbs);
          nextExcludes.delete(excludePattern);
          entries.push({ host, kind, link_path: linkRel, target_path: targetRel, status: 'removed' });
        } else {
          entries.push({
            host,
            kind,
            link_path: linkRel,
            target_path: targetRel,
            status: 'conflict',
            detail: info.isSymbolicLink() ? 'Symlink points elsewhere; left untouched' : 'Regular path; left untouched',
          });
        }
        continue;
      }

      // action === 'apply'
      if (!sourceRel) {
        entries.push({
          host,
          kind,
          link_path: linkRel,
          target_path: targetRel,
          status: 'skipped',
          detail: `Source directory ${targetRel} does not exist`,
        });
        continue;
      }

      const sourceAbs = join(root, sourceRel);
      const tracked = gitText(root, ['ls-files', '--', linkRel]);
      if (tracked) {
        throw new InputError(`Refusing to link over Git-tracked path: ${linkRel}`);
      }
      if (info) {
        if (info.isSymbolicLink() && sameRealTarget(linkAbs, sourceAbs)) {
          nextExcludes.add(excludePattern);
          entries.push({ host, kind, link_path: linkRel, target_path: sourceRel, status: 'kept' });
          continue;
        }
        throw new InputError(`Target path already exists and is not a link to ${sourceRel}: ${linkRel}`);
      }

      createDirectoryLink(sourceAbs, linkAbs);
      nextExcludes.add(excludePattern);
      entries.push({ host, kind, link_path: linkRel, target_path: sourceRel, status: 'linked' });
    }
  }

  const excluded = action === 'status'
    ? readManagedExcludes(excludePath)
    : writeManagedExcludes(excludePath, [...nextExcludes]);

  return {
    schema_version: 'evolve-skill-link/1.0',
    action,
    root,
    source_skills: sources.skills,
    source_agents: sources.agents,
    exclude_path: excludePath,
    excluded,
    entries,
    warnings,
  };
}
