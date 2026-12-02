import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { evolveDir, InputError } from './common.js';

export type LinkHost = 'codex' | 'claude' | 'agy' | 'omp';
export type SkillLinkAction = 'apply' | 'status' | 'remove';
export type SkillLinkMode = 'entries' | 'dir';
export type AgentFallbackMode = 'skip' | 'hardlink';
export type SkillLinkType = 'symlink' | 'junction' | 'hardlink';
export type SkillLinkStatus =
  | 'linked'
  | 'kept'
  | 'replaced'
  | 'removed'
  | 'pruned'
  | 'missing'
  | 'conflict'
  | 'skipped'
  | 'detached';

export interface SkillLinkOptions {
  host?: string;
  mode?: SkillLinkMode;
  agentFallback?: AgentFallbackMode;
  ifConfigured?: boolean;
  allWorktrees?: boolean;
  installHook?: boolean;
  quiet?: boolean;
}

export interface SkillLinkEntry {
  host: LinkHost;
  kind: 'skills' | 'agents';
  link_path: string;
  target_path: string;
  status: SkillLinkStatus;
  link_type?: SkillLinkType;
  replaced_leftover?: boolean;
  detail?: string;
}

export type SkillLinkHookAction = 'install' | 'status' | 'remove';

export interface SkillLinkHookItem {
  name: 'post-checkout' | 'post-merge';
  path: string;
  status: 'installed' | 'kept' | 'removed' | 'missing' | 'skipped';
  detail?: string;
}

export interface SkillLinkHookResult {
  schema_version: 'evolve-skill-link-hook/1.0';
  action: SkillLinkHookAction;
  root: string;
  hooks_dir: string;
  custom_hooks_path: string | null;
  hooks: SkillLinkHookItem[];
  warnings: string[];
}

export interface SkillLinkResult {
  schema_version: 'evolve-skill-link/1.0';
  action: SkillLinkAction;
  mode: SkillLinkMode;
  root: string;
  source_skills: string | null;
  source_agents: string | null;
  exclude_path: string;
  excluded: string[];
  entries: SkillLinkEntry[];
  warnings: string[];
  hook?: SkillLinkHookResult;
  worktrees?: SkillLinkResult[];
}

interface RepoLinkPrefs {
  schema_version: 'evolve-link-prefs/1.0';
  hosts: LinkHost[];
  mode: SkillLinkMode;
  agent_fallback: Partial<Record<LinkHost, AgentFallbackMode>>;
  updated_at: string;
}

interface ManagedHardlinkRecord {
  target: string;
  sha256: string;
  host: LinkHost;
  kind: 'agents';
  created_at: string;
}

interface WorktreeLinkState {
  schema_version: 'evolve-local-links/1.0';
  hardlinks: Record<string, ManagedHardlinkRecord>;
}

interface ManifestSnapshot {
  targets?: Record<string, {
    skills?: Record<string, { sha256?: string }>;
    agents?: Record<string, { sha256?: string }>;
  }>;
}

const excludeStartMarker = '# evolve:local-links:start';
const excludeEndMarker = '# evolve:local-links:end';
const prefsFileName = 'evolve-link-prefs.json';
const worktreeStateFileName = 'evolve-local-links.json';
const RM_RETRY_OPTIONS = { maxRetries: 5, retryDelay: 50 } as const;
const hardlinkDrawbackNote = [
  'Windows blocked creating file symlinks for .evolve/agents/*.md (EPERM; requires Developer Mode or admin privileges).',
  'Skipped agents (skills remain linked via junctions).',
  'Enable Windows Developer Mode, or re-run with `--agent-fallback hardlink` to use NTFS hardlinks.',
  'Hardlink drawbacks: atomic updates (`evolve update` / `git pull` / editor save-rename) detach hardlinks into stale copies until re-linked; hardlinks look like regular files and cannot cross drives.',
].join(' ');

export const linkHostTargets: Readonly<Record<LinkHost, { skills: string; agents?: string; agentsNote?: string }>> = {
  agy: { skills: '.agents/skills', agents: '.agents/agents' },
  claude: { skills: '.claude/skills', agents: '.claude/agents' },
  omp: { skills: '.omp/skills', agents: '.omp/agents' },
  codex: {
    skills: '.codex/skills',
    agentsNote: 'Codex agents require .toml files; skipped linking .evolve/agents (.md). Run `evolve skill install --scope user --host codex --yes` for Codex agents.',
  },
};

export const linkHosts = Object.keys(linkHostTargets) as LinkHost[];

export const linkHelp = [
  'Usage:',
  `  evolve skill link [apply|status|remove] [--host <${linkHosts.join('|')}|all>] [--mode entries|dir] [--agent-fallback skip|hardlink] [--all-worktrees] [--if-configured] [--install-hook] [--quiet] [--root <project>]`,
  '  evolve skill link hook [install|status|remove] [--root <project>]',
  '',
  '  apply   Create per-entry local links (default: --mode entries) to .evolve/skills (and .evolve/agents) and update .git/info/exclude',
  '  status  Inspect local host links, detached hardlinks, and .git/info/exclude entries',
  '  remove  Remove managed local host links and clean .git/info/exclude (alias: unlink)',
  '  hook    Manage optional local Git post-checkout/post-merge hooks for automatic multi-worktree link sync',
].join('\n');

const textHashExtensions = new Set([
  '.md', '.txt', '.json', '.yml', '.yaml', '.toml', '.mjs', '.cjs', '.js', '.ts',
  '.py', '.sh', '.cmd', '.bat', '.ps1', '.css', '.html', '.svg', '.xml', '.ini', '.conf',
]);

function normalizeTextBytesForHash(bytes: Buffer, filePath?: string): Buffer {
  if (bytes.includes(0)) return bytes;
  const ext = filePath ? extname(filePath).toLowerCase() : '.md';
  if (filePath && ext && !textHashExtensions.has(ext)) return bytes;
  if (!bytes.includes(0x0d)) return bytes;
  const out = Buffer.allocUnsafe(bytes.length);
  let len = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0d && i + 1 < bytes.length && bytes[i + 1] === 0x0a) continue;
    out[len++] = bytes[i];
  }
  return len === bytes.length ? bytes : out.subarray(0, len);
}

export function contentSha256(content: Buffer | string): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return createHash('sha256').update(normalizeTextBytesForHash(bytes)).digest('hex');
}

export function directorySha256(rootDir: string): string {
  const hash = createHash('sha256');
  const walk = (dir: string, prefix: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        hash.update(`dir:${rel}\n`);
        walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(`file:${rel}\n`);
        hash.update(normalizeTextBytesForHash(readFileSync(full), rel));
      }
    }
  };
  walk(rootDir, '');
  return hash.digest('hex');
}

export function hasNestedSymlink(rootDir: string): boolean {
  const walk = (dir: string): boolean => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return true;
      if (entry.isDirectory() && walk(join(dir, entry.name))) return true;
    }
    return false;
  };
  return walk(rootDir);
}

function runGit(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error
      ? String((error as { stderr?: unknown }).stderr ?? '').trim()
      : '';
    const message = stderr || (error instanceof Error ? error.message : String(error));
    throw new InputError(`Git command failed (${args.join(' ')}): ${message}`);
  }
}

function tryRunGit(cwd: string, args: string[]): string | null {
  try {
    return runGit(cwd, args);
  } catch {
    return null;
  }
}

function toPosix(path: string): string {
  return path.replace(/\\/g, '/');
}

function isRegularDirectory(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function normalizePathForCompare(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realPathSafe(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  }
}

function sameRealTarget(linkAbs: string, sourceAbs: string): boolean {
  try {
    return normalizePathForCompare(realpathSync.native(linkAbs)) === normalizePathForCompare(realpathSync.native(sourceAbs));
  } catch {
    try {
      const raw = readlinkSync(linkAbs);
      const resolvedLink = isAbsolute(raw) ? raw : resolve(dirname(linkAbs), raw);
      return normalizePathForCompare(realPathSafe(resolvedLink)) === normalizePathForCompare(realPathSafe(sourceAbs));
    } catch {
      return false;
    }
  }
}

function resolveLinkTargetAbs(linkAbs: string): string | null {
  try {
    return realpathSync.native(linkAbs);
  } catch {
    try {
      const raw = readlinkSync(linkAbs);
      const resolved = isAbsolute(raw) ? resolve(raw) : resolve(dirname(linkAbs), raw);
      return realPathSafe(resolved);
    } catch {
      return null;
    }
  }
}

function sameInode(a: string, b: string): boolean {
  try {
    const left = lstatSync(a, { bigint: true });
    const right = lstatSync(b, { bigint: true });
    if (left.isSymbolicLink() || right.isSymbolicLink()) return false;
    if (!left.isFile() || !right.isFile()) return false;
    return left.dev === right.dev && left.ino === right.ino && left.nlink > 1n;
  } catch {
    return false;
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

function createDirectoryLink(sourceAbs: string, destAbs: string): SkillLinkType {
  mkdirSync(dirname(destAbs), { recursive: true });
  if (process.platform === 'win32') {
    symlinkSync(resolve(sourceAbs), destAbs, 'junction');
    return 'junction';
  }
  const rel = relative(dirname(destAbs), sourceAbs);
  symlinkSync(rel, destAbs, 'dir');
  return 'symlink';
}

function createFileLink(
  sourceAbs: string,
  destAbs: string,
  fallback: AgentFallbackMode,
): { linkType: SkillLinkType } | { skippedReason: 'eperm' | 'hardlink_error'; detail: string } {
  mkdirSync(dirname(destAbs), { recursive: true });
  const target = process.platform === 'win32'
    ? resolve(sourceAbs)
    : relative(dirname(destAbs), sourceAbs);
  try {
    symlinkSync(target, destAbs, 'file');
    return { linkType: 'symlink' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const isWinPerm = process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
    if (!isWinPerm) throw error;
    if (fallback !== 'hardlink') {
      return { skippedReason: 'eperm', detail: hardlinkDrawbackNote };
    }
    try {
      linkSync(resolve(sourceAbs), destAbs);
      return { linkType: 'hardlink' };
    } catch (hardlinkError) {
      const hCode = (hardlinkError as NodeJS.ErrnoException).code;
      const message = hardlinkError instanceof Error ? hardlinkError.message : String(hardlinkError);
      return {
        skippedReason: 'hardlink_error',
        detail: `Failed to create NTFS hardlink (${hCode ?? 'ERROR'}): ${message}`,
      };
    }
  }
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

function expectedTargetFor(kind: 'skills' | 'agents', sources: { skills: string | null; agents: string | null }): string {
  return kind === 'skills' ? (sources.skills ?? '.evolve/skills') : (sources.agents ?? '.evolve/agents');
}

function candidateSourceDirs(root: string, kind: 'skills' | 'agents', sources: { skills: string | null; agents: string | null }): string[] {
  const rels = kind === 'skills'
    ? [sources.skills, '.evolve/skills', 'skills']
    : [sources.agents, '.evolve/agents', 'agents'];
  return [...new Set(rels.filter((item): item is string => Boolean(item)))].map(rel => join(root, rel));
}

function isManagedContainerTarget(
  linkAbs: string,
  root: string,
  kind: 'skills' | 'agents',
  sources: { skills: string | null; agents: string | null },
): boolean {
  return candidateSourceDirs(root, kind, sources).some(candidate => sameRealTarget(linkAbs, candidate));
}

function isUnderDirectory(targetAbs: string, dirAbs: string): boolean {
  const normTarget = normalizePathForCompare(targetAbs);
  const normDir = normalizePathForCompare(dirAbs);
  const prefix = normDir.endsWith('\\') || normDir.endsWith('/') ? normDir : normDir + (process.platform === 'win32' ? '\\' : '/');
  return normTarget.startsWith(prefix);
}

function isManagedEntrySymlink(
  entryAbs: string,
  root: string,
  kind: 'skills' | 'agents',
  sources: { skills: string | null; agents: string | null },
): boolean {
  const info = lstatSync(entryAbs, { throwIfNoEntry: false });
  if (!info?.isSymbolicLink()) return false;
  const resolved = resolveLinkTargetAbs(entryAbs);
  if (!resolved) return false;
  return candidateSourceDirs(root, kind, sources).some(sourceDir => {
    const realSource = realPathSafe(sourceDir);
    return isUnderDirectory(resolved, sourceDir) || isUnderDirectory(resolved, realSource);
  });
}

function listLinkableSkills(sourceAbs: string): string[] {
  if (!existsSync(sourceAbs)) return [];
  return readdirSync(sourceAbs, { withFileTypes: true })
    .filter(entry =>
      !entry.isSymbolicLink()
      && entry.isDirectory()
      && !entry.name.startsWith('.')
      && existsSync(join(sourceAbs, entry.name, 'SKILL.md')),
    )
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'));
}

function listLinkableAgents(sourceAbs: string): string[] {
  if (!existsSync(sourceAbs)) return [];
  return readdirSync(sourceAbs, { withFileTypes: true })
    .filter(entry =>
      !entry.isSymbolicLink()
      && entry.isFile()
      && !entry.name.startsWith('.')
      && entry.name.endsWith('.md'),
    )
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'));
}

function resolveGitDirFast(root: string): string | null {
  const dotGit = join(root, '.git');
  const info = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!info) return null;
  if (info.isDirectory()) return resolve(dotGit);
  if (info.isFile()) {
    try {
      const text = readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (match) {
        const raw = match[1].trim();
        return isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
      }
    } catch {
      return null;
    }
  }
  return null;
}

function readWorktreeStateFast(root: string): WorktreeLinkState {
  const gitDir = resolveGitDirFast(root);
  if (!gitDir) return { schema_version: 'evolve-local-links/1.0', hardlinks: {} };
  const statePath = join(gitDir, worktreeStateFileName);
  const parsed = readJsonSafe<Partial<WorktreeLinkState>>(statePath);
  if (parsed?.schema_version === 'evolve-local-links/1.0' && parsed.hardlinks && typeof parsed.hardlinks === 'object') {
    return { schema_version: 'evolve-local-links/1.0', hardlinks: { ...parsed.hardlinks } };
  }
  return { schema_version: 'evolve-local-links/1.0', hardlinks: {} };
}

interface ResolvedGitPaths {
  root: string;
  gitDir: string;
  gitCommonDir: string;
  excludePath: string;
}

function resolveGitPaths(cwd: string): ResolvedGitPaths {
  const lines = runGit(cwd, [
    'rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', '--git-path', 'info/exclude',
  ]).split(/\r?\n/);
  if (lines.length < 4) {
    throw new InputError(`Unexpected git rev-parse output in ${cwd}`);
  }
  const root = resolve(lines[0].trim());
  const absFromCwd = (raw: string) => (isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw));
  return {
    root,
    gitDir: absFromCwd(lines[1].trim()),
    gitCommonDir: absFromCwd(lines[2].trim()),
    excludePath: absFromCwd(lines[3].trim()),
  };
}

function tryResolveGitPaths(cwd: string): ResolvedGitPaths | null {
  try {
    return resolveGitPaths(cwd);
  } catch {
    return null;
  }
}

function readJsonSafe<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJsonSafe(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.evolve-link-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true, ...RM_RETRY_OPTIONS });
  }
}

function readRepoPrefs(gitCommonDir: string): RepoLinkPrefs | null {
  const prefsPath = join(gitCommonDir, prefsFileName);
  const parsed = readJsonSafe<Partial<RepoLinkPrefs>>(prefsPath);
  if (!parsed || parsed.schema_version !== 'evolve-link-prefs/1.0' || !Array.isArray(parsed.hosts)) return null;
  const hosts = parsed.hosts.filter((item): item is LinkHost => linkHosts.includes(item as LinkHost));
  const mode: SkillLinkMode = parsed.mode === 'dir' ? 'dir' : 'entries';
  const fallback: Partial<Record<LinkHost, AgentFallbackMode>> = {};
  if (parsed.agent_fallback && typeof parsed.agent_fallback === 'object') {
    for (const host of linkHosts) {
      const value = parsed.agent_fallback[host];
      if (value === 'skip' || value === 'hardlink') fallback[host] = value;
    }
  }
  return {
    schema_version: 'evolve-link-prefs/1.0',
    hosts: [...new Set(hosts)],
    mode,
    agent_fallback: fallback,
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
  };
}

function writeRepoPrefs(gitCommonDir: string, prefs: RepoLinkPrefs): void {
  const prefsPath = join(gitCommonDir, prefsFileName);
  if (!prefs.hosts.length) {
    rmSync(prefsPath, { force: true, ...RM_RETRY_OPTIONS });
    return;
  }
  writeJsonSafe(prefsPath, prefs);
}

function readWorktreeState(gitDir: string): WorktreeLinkState {
  const statePath = join(gitDir, worktreeStateFileName);
  const parsed = readJsonSafe<Partial<WorktreeLinkState>>(statePath);
  if (parsed?.schema_version === 'evolve-local-links/1.0' && parsed.hardlinks && typeof parsed.hardlinks === 'object') {
    return { schema_version: 'evolve-local-links/1.0', hardlinks: { ...parsed.hardlinks } };
  }
  return { schema_version: 'evolve-local-links/1.0', hardlinks: {} };
}

function writeWorktreeState(gitDir: string, state: WorktreeLinkState): void {
  const statePath = join(gitDir, worktreeStateFileName);
  if (!Object.keys(state.hardlinks).length) {
    rmSync(statePath, { force: true, ...RM_RETRY_OPTIONS });
    return;
  }
  writeJsonSafe(statePath, state);
}

function readManifestHashes(root: string): ManifestSnapshot | null {
  return readJsonSafe<ManifestSnapshot>(join(evolveDir(root), 'install-manifest.json'));
}

function recordedManifestHash(
  manifest: ManifestSnapshot | null,
  containerAbs: string,
  kind: 'skills' | 'agents',
  entryName: string,
): string | undefined {
  if (!manifest?.targets) return undefined;
  const targetKey = normalizePathForCompare(containerAbs);
  for (const [recordedKey, record] of Object.entries(manifest.targets)) {
    if (kind === 'skills') {
      if (normalizePathForCompare(recordedKey) === targetKey) {
        return record?.skills?.[entryName]?.sha256;
      }
    } else {
      const expectedAgents = normalizePathForCompare(join(dirname(recordedKey), 'agents'));
      if (expectedAgents === targetKey) {
        const agentId = entryName.replace(/\.md$/i, '');
        return record?.agents?.[agentId]?.sha256;
      }
    }
  }
  return undefined;
}

function listTrackedFilesUnder(root: string, relDir: string): Set<string> {
  const raw = tryRunGit(root, ['ls-files', '--', relDir]);
  if (!raw) return new Set();
  return new Set(raw.split(/\r?\n/).map(line => toPosix(line.trim())).filter(Boolean));
}

function isPathTracked(trackedFiles: ReadonlySet<string>, relPath: string): boolean {
  const norm = toPosix(relPath);
  if (trackedFiles.has(norm)) return true;
  const prefix = `${norm}/`;
  for (const item of trackedFiles) {
    if (item.startsWith(prefix)) return true;
  }
  return false;
}

function listActiveWorktreeRoots(root: string): string[] {
  const raw = tryRunGit(root, ['worktree', 'list', '--porcelain']);
  if (!raw) return [resolve(root)];
  const roots: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      const wt = resolve(line.slice('worktree '.length).trim());
      if (existsSync(wt)) roots.push(wt);
    }
  }
  return roots.length ? roots : [resolve(root)];
}

function otherWorktreeUsesPattern(otherWorktrees: readonly string[], excludePattern: string): boolean {
  if (!otherWorktrees.length) return false;
  const relPath = excludePattern.replace(/^\/+/, '');
  for (const wtRoot of otherWorktrees) {
    const candidateAbs = join(wtRoot, relPath);
    const info = lstatSync(candidateAbs, { throwIfNoEntry: false });
    if (!info) continue;
    const sources = resolveSources(wtRoot);
    const kind: 'skills' | 'agents' = relPath.includes('/agents') ? 'agents' : 'skills';
    if (info.isSymbolicLink()) {
      if (isManagedContainerTarget(candidateAbs, wtRoot, kind, sources) || isManagedEntrySymlink(candidateAbs, wtRoot, kind, sources)) {
        return true;
      }
    } else if (kind === 'agents' && info.isFile()) {
      const wtState = readWorktreeStateFast(wtRoot);
      if (wtState.hardlinks[relPath]) return true;
      const fileName = relPath.split('/').pop()!;
      for (const srcDir of candidateSourceDirs(wtRoot, 'agents', sources)) {
        if (sameInode(candidateAbs, join(srcDir, fileName))) return true;
      }
    }
  }
  return false;
}

function otherWorktreeHasHostLinks(otherWorktrees: readonly string[], host: LinkHost): boolean {
  for (const wtRoot of otherWorktrees) {
    if (hasManagedLinksInHost(wtRoot, host)) return true;
  }
  return false;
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
  const sorted = [...new Set(patterns.map(p => p.replace(/\/+$/, '')))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'en'));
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

export function parseLinkHosts(value: string): LinkHost[] {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'all') return [...linkHosts];
  const selected = normalized.split(',').map(item => item.trim()).filter(Boolean);
  if (!selected.length || selected.some(host => !linkHosts.includes(host as LinkHost))) {
    throw new InputError(`Choose ${linkHosts.join(', ')} or all`);
  }
  return linkHosts.filter(host => selected.includes(host));
}

function safeUnlinkHardlink(destAbs: string, sourceAbs: string | null): void {
  if (sourceAbs && normalizePathForCompare(destAbs) === normalizePathForCompare(sourceAbs)) {
    throw new InputError(`Refusing to remove source file: ${destAbs}`);
  }
  const info = lstatSync(destAbs, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    throw new InputError(`Refusing to unlink non-regular file: ${destAbs}`);
  }
  unlinkSync(destAbs);
}

function replaceLeftoverWithLink(
  destAbs: string,
  createFn: () => { ok: true; linkType: SkillLinkType } | { ok: false; detail: string; skippedReason: 'eperm' | 'hardlink_error' },
): { ok: true; linkType: SkillLinkType } | { ok: false; detail: string; skippedReason: 'eperm' | 'hardlink_error' } {
  const backup = join(dirname(destAbs), `.evolve-leftover-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.bak`);
  renameSync(destAbs, backup);
  try {
    const created = createFn();
    if (!created.ok) {
      renameSync(backup, destAbs);
      return created;
    }
    rmSync(backup, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
    return created;
  } catch (error) {
    if (!existsSync(destAbs) && existsSync(backup)) {
      renameSync(backup, destAbs);
    }
    throw error;
  }
}

function maybeRemoveEmptyUntrackedDir(root: string, relDir: string): void {
  const abs = join(root, relDir);
  if (!isRegularDirectory(abs)) return;
  if (readdirSync(abs).length > 0) return;
  if (listTrackedFilesUnder(root, relDir).size > 0) return;
  try {
    rmdirSync(abs);
  } catch {
    // ignore race
  }
}

function deleteExcludeIfUnused(
  getOtherWorktrees: () => readonly string[],
  nextExcludes: Set<string>,
  pattern: string,
): void {
  if (!nextExcludes.has(pattern)) return;
  if (!otherWorktreeUsesPattern(getOtherWorktrees(), pattern)) {
    nextExcludes.delete(pattern);
  }
}

function manageSkillLinksSingleWorktree(
  gitPaths: ResolvedGitPaths,
  action: SkillLinkAction,
  options: SkillLinkOptions,
  preloadedWorktrees?: readonly string[],
): SkillLinkResult {
  const { root, gitDir, gitCommonDir, excludePath } = gitPaths;
  const sources = resolveSources(root);
  const existingPrefs = readRepoPrefs(gitCommonDir);
  const worktreeState = readWorktreeState(gitDir);
  let stateDirty = false;
  let excludesDirty = false;

  let cachedOtherWorktrees: readonly string[] | undefined;
  const getOtherWorktrees = (): readonly string[] => {
    if (cachedOtherWorktrees !== undefined) return cachedOtherWorktrees;
    const selfNorm = normalizePathForCompare(root);
    const all = preloadedWorktrees ?? listActiveWorktreeRoots(root);
    cachedOtherWorktrees = all.filter(wt => normalizePathForCompare(wt) !== selfNorm);
    return cachedOtherWorktrees;
  };

  const mode: SkillLinkMode = options.mode ?? existingPrefs?.mode ?? 'entries';
  const warnings: string[] = [];
  const entries: SkillLinkEntry[] = [];

  let selectedHosts: LinkHost[];
  if (options.host) {
    selectedHosts = parseLinkHosts(options.host);
  } else if (action === 'status') {
    selectedHosts = [...linkHosts];
  } else if (existingPrefs?.hosts.length) {
    selectedHosts = [...existingPrefs.hosts];
  } else if (options.ifConfigured) {
    return {
      schema_version: 'evolve-skill-link/1.0',
      action,
      mode,
      root,
      source_skills: sources.skills,
      source_agents: sources.agents,
      exclude_path: excludePath,
      excluded: readManagedExcludes(excludePath),
      entries: [],
      warnings: [],
    };
  } else {
    throw new InputError(`Specify --host <${linkHosts.join('|')}|all> for evolve skill link ${action}`);
  }

  if (action === 'apply' && !sources.skills) {
    if (options.ifConfigured) {
      return {
        schema_version: 'evolve-skill-link/1.0',
        action,
        mode,
        root,
        source_skills: null,
        source_agents: sources.agents,
        exclude_path: excludePath,
        excluded: readManagedExcludes(excludePath),
        entries: [],
        warnings: ['No .evolve/skills or skills directory found in this worktree; skipped link sync.'],
      };
    }
    throw new InputError('No .evolve/skills or skills directory found. Run `evolve skill install --scope project --host evolve --yes` first.');
  }

  const nextExcludes = new Set(readManagedExcludes(excludePath));
  const manifest = action === 'apply' ? readManifestHashes(root) : null;
  const effectiveFallbacks = new Map<LinkHost, AgentFallbackMode>();
  for (const host of selectedHosts) {
    effectiveFallbacks.set(host, options.agentFallback ?? existingPrefs?.agent_fallback[host] ?? 'skip');
  }

  const appliedHosts = new Set<LinkHost>();
  const removedHosts = new Set<LinkHost>();

  try {
    for (const host of selectedHosts) {
      const config = linkHostTargets[host];
      const hostFallback = effectiveFallbacks.get(host) ?? 'skip';
      const pairs: Array<{ kind: 'skills' | 'agents'; containerRel: string; sourceRel: string | null }> = [
        { kind: 'skills', containerRel: config.skills, sourceRel: sources.skills },
      ];
      if (config.agents) {
        pairs.push({ kind: 'agents', containerRel: config.agents, sourceRel: sources.agents });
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

      for (const { kind, containerRel, sourceRel } of pairs) {
        const containerAbs = join(root, containerRel);
        const targetDirRel = expectedTargetFor(kind, sources);
        const containerExclude = `/${containerRel}`;
        const containerInfo = lstatSync(containerAbs, { throwIfNoEntry: false });

        // --- Legacy / Explicit dir mode handling ---
        if (mode === 'dir' && action === 'apply') {
          if (!sourceRel) {
            entries.push({
              host,
              kind,
              link_path: containerRel,
              target_path: targetDirRel,
              status: 'skipped',
              detail: `Source directory ${targetDirRel} does not exist`,
            });
            continue;
          }
          const sourceAbs = join(root, sourceRel);
          if (listTrackedFilesUnder(root, containerRel).size > 0) {
            throw new InputError(`Refusing to link over Git-tracked path: ${containerRel}`);
          }
          if (containerInfo) {
            if (containerInfo.isSymbolicLink() && sameRealTarget(containerAbs, sourceAbs)) {
              nextExcludes.add(containerExclude);
              excludesDirty = true;
              appliedHosts.add(host);
              entries.push({
                host,
                kind,
                link_path: containerRel,
                target_path: sourceRel,
                status: 'kept',
                link_type: process.platform === 'win32' ? 'junction' : 'symlink',
              });
              continue;
            }
            throw new InputError(`Target path already exists and is not a link to ${sourceRel}: ${containerRel}`);
          }
          const linkType = createDirectoryLink(sourceAbs, containerAbs);
          nextExcludes.add(containerExclude);
          excludesDirty = true;
          appliedHosts.add(host);
          entries.push({
            host,
            kind,
            link_path: containerRel,
            target_path: sourceRel,
            status: 'linked',
            link_type: linkType,
          });
          continue;
        }

        // --- Handle existing container-level symlink (legacy dir link) ---
        if (containerInfo?.isSymbolicLink()) {
          const managedContainer = isManagedContainerTarget(containerAbs, root, kind, sources);
          if (action === 'status') {
            if (managedContainer) {
              entries.push({
                host,
                kind,
                link_path: containerRel,
                target_path: targetDirRel,
                status: 'linked',
                link_type: process.platform === 'win32' ? 'junction' : 'symlink',
                detail: 'Legacy directory link; run `evolve skill link` to migrate to entries mode',
              });
            } else {
              entries.push({
                host,
                kind,
                link_path: containerRel,
                target_path: targetDirRel,
                status: 'conflict',
                detail: 'Symlink points to a different target',
              });
            }
            continue;
          }
          if (action === 'remove') {
            if (managedContainer) {
              removeSymlinkOnly(containerAbs);
              deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, containerExclude);
              excludesDirty = true;
              removedHosts.add(host);
              entries.push({
                host,
                kind,
                link_path: containerRel,
                target_path: targetDirRel,
                status: 'removed',
                link_type: process.platform === 'win32' ? 'junction' : 'symlink',
              });
            } else {
              entries.push({
                host,
                kind,
                link_path: containerRel,
                target_path: targetDirRel,
                status: 'conflict',
                detail: 'Symlink points elsewhere; left untouched',
              });
            }
            continue;
          }
          // action === 'apply' in entries mode
          if (!managedContainer) {
            entries.push({
              host,
              kind,
              link_path: containerRel,
              target_path: targetDirRel,
              status: 'conflict',
              detail: 'Target directory is a symlink pointing elsewhere; left untouched',
            });
            warnings.push(`Skipped ${containerRel}: symlink points elsewhere.`);
            continue;
          }
          // Lossless migration: remove managed directory link before creating real container dir
          removeSymlinkOnly(containerAbs);
          deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, containerExclude);
          excludesDirty = true;
        } else if (containerInfo && !containerInfo.isDirectory()) {
          entries.push({
            host,
            kind,
            link_path: containerRel,
            target_path: targetDirRel,
            status: 'conflict',
            detail: 'Regular non-directory file exists at target directory path',
          });
          if (action === 'apply') {
            warnings.push(`Skipped ${containerRel}: regular non-directory path exists.`);
          }
          continue;
        }

        // --- Per-entry operations ---
        const sourceAbs = sourceRel ? join(root, sourceRel) : null;
        const sourceNames = sourceAbs
          ? (kind === 'skills' ? listLinkableSkills(sourceAbs) : listLinkableAgents(sourceAbs))
          : [];
        const sourceNameSet = new Set(sourceNames);

        if (action === 'status') {
          if (!containerInfo) {
            if (!sourceNames.length) {
              entries.push({ host, kind, link_path: containerRel, target_path: targetDirRel, status: 'missing' });
            } else {
              for (const name of sourceNames) {
                entries.push({
                  host,
                  kind,
                  link_path: `${containerRel}/${name}`,
                  target_path: `${targetDirRel}/${name}`,
                  status: 'missing',
                });
              }
            }
            continue;
          }

          for (const name of sourceNames) {
            const entryRel = `${containerRel}/${name}`;
            const entryAbs = join(containerAbs, name);
            const itemSourceRel = `${targetDirRel}/${name}`;
            const itemSourceAbs = sourceAbs ? join(sourceAbs, name) : join(root, itemSourceRel);
            const itemInfo = lstatSync(entryAbs, { throwIfNoEntry: false });
            if (!itemInfo) {
              entries.push({ host, kind, link_path: entryRel, target_path: itemSourceRel, status: 'missing' });
            } else if (itemInfo.isSymbolicLink() && sameRealTarget(entryAbs, itemSourceAbs)) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'linked',
                link_type: kind === 'skills' && process.platform === 'win32' ? 'junction' : 'symlink',
              });
            } else if (kind === 'agents' && sameInode(entryAbs, itemSourceAbs)) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'linked',
                link_type: 'hardlink',
              });
            } else if (kind === 'agents' && worktreeState.hardlinks[entryRel] && itemInfo.isFile()) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'detached',
                link_type: 'hardlink',
                detail: 'Hardlink detached from source (e.g. after update or git pull); run `evolve skill link` to refresh',
              });
            } else {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'conflict',
                detail: itemInfo.isSymbolicLink() ? 'Points to a different target' : 'Regular path already exists',
              });
            }
          }

          // Also report stale/dangling managed entries inside container
          for (const diskEntry of readdirSync(containerAbs, { withFileTypes: true })) {
            if (sourceNameSet.has(diskEntry.name)) continue;
            const entryRel = `${containerRel}/${diskEntry.name}`;
            const entryAbs = join(containerAbs, diskEntry.name);
            if (isManagedEntrySymlink(entryAbs, root, kind, sources)) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: `${targetDirRel}/${diskEntry.name}`,
                status: 'detached',
                link_type: kind === 'skills' && process.platform === 'win32' ? 'junction' : 'symlink',
                detail: 'Dangling managed link (source removed); run `evolve skill link` to prune',
              });
            } else if (kind === 'agents' && worktreeState.hardlinks[entryRel]) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: worktreeState.hardlinks[entryRel].target,
                status: 'detached',
                link_type: 'hardlink',
                detail: 'Orphaned managed hardlink (source removed); run `evolve skill link` to prune',
              });
            }
          }
          continue;
        }

        if (action === 'remove') {
          if (!containerInfo) {
            deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, containerExclude);
            for (const pattern of [...nextExcludes]) {
              if (pattern.startsWith(`${containerExclude}/`)) {
                deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, pattern);
              }
            }
            for (const key of Object.keys(worktreeState.hardlinks)) {
              if (key.startsWith(`${containerRel}/`)) {
                delete worktreeState.hardlinks[key];
                stateDirty = true;
              }
            }
            excludesDirty = true;
            removedHosts.add(host);
            entries.push({ host, kind, link_path: containerRel, target_path: targetDirRel, status: 'missing' });
            continue;
          }

          let removedCount = 0;
          const diskEntries = readdirSync(containerAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
          for (const diskEntry of diskEntries) {
            const entryRel = `${containerRel}/${diskEntry.name}`;
            const entryAbs = join(containerAbs, diskEntry.name);
            const entryExclude = `/${entryRel}`;
            const itemSourceRel = `${targetDirRel}/${diskEntry.name}`;
            const itemSourceAbs = sourceAbs ? join(sourceAbs, diskEntry.name) : null;

            if (diskEntry.isSymbolicLink() && isManagedEntrySymlink(entryAbs, root, kind, sources)) {
              removeSymlinkOnly(entryAbs);
              deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, entryExclude);
              excludesDirty = true;
              removedCount += 1;
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'removed',
                link_type: kind === 'skills' && process.platform === 'win32' ? 'junction' : 'symlink',
              });
              continue;
            }

            if (kind === 'agents' && !diskEntry.isSymbolicLink() && diskEntry.isFile()) {
              const matchingActiveSource = candidateSourceDirs(root, 'agents', sources)
                .map(dir => join(dir, diskEntry.name))
                .find(src => sameInode(entryAbs, src));
              const recorded = worktreeState.hardlinks[entryRel];
              if (matchingActiveSource) {
                safeUnlinkHardlink(entryAbs, matchingActiveSource);
                delete worktreeState.hardlinks[entryRel];
                stateDirty = true;
                deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, entryExclude);
                excludesDirty = true;
                removedCount += 1;
                entries.push({
                  host,
                  kind,
                  link_path: entryRel,
                  target_path: itemSourceRel,
                  status: 'removed',
                  link_type: 'hardlink',
                });
                continue;
              }
              if (recorded) {
                const diskHash = contentSha256(readFileSync(entryAbs));
                if (diskHash === recorded.sha256) {
                  safeUnlinkHardlink(entryAbs, itemSourceAbs);
                  delete worktreeState.hardlinks[entryRel];
                  stateDirty = true;
                  deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, entryExclude);
                  excludesDirty = true;
                  removedCount += 1;
                  entries.push({
                    host,
                    kind,
                    link_path: entryRel,
                    target_path: recorded.target,
                    status: 'removed',
                    link_type: 'hardlink',
                  });
                } else {
                  entries.push({
                    host,
                    kind,
                    link_path: entryRel,
                    target_path: recorded.target,
                    status: 'conflict',
                    link_type: 'hardlink',
                    detail: 'Detached hardlink was modified locally; left untouched',
                  });
                }
              }
            }
          }

          deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, containerExclude);
          for (const pattern of [...nextExcludes]) {
            if (pattern.startsWith(`${containerExclude}/`)) {
              const rel = pattern.slice(1);
              if (!lstatSync(join(root, rel), { throwIfNoEntry: false })) {
                deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, pattern);
                excludesDirty = true;
              }
            }
          }
          for (const key of Object.keys(worktreeState.hardlinks)) {
            if (key.startsWith(`${containerRel}/`) && !existsSync(join(root, key))) {
              delete worktreeState.hardlinks[key];
              stateDirty = true;
            }
          }
          maybeRemoveEmptyUntrackedDir(root, containerRel);
          removedHosts.add(host);
          if (removedCount === 0 && !entries.some(e => e.host === host && e.kind === kind)) {
            entries.push({ host, kind, link_path: containerRel, target_path: targetDirRel, status: 'missing' });
          }
          continue;
        }

        // --- action === 'apply' in entries mode ---
        if (!sourceRel || !sourceAbs) {
          entries.push({
            host,
            kind,
            link_path: containerRel,
            target_path: targetDirRel,
            status: 'skipped',
            detail: `Source directory ${targetDirRel} does not exist`,
          });
          continue;
        }

        const trackedFiles = listTrackedFilesUnder(root, containerRel);
        let hostAgentsEpermWarned = false;
        let anyLinkActive = false;

        // Prune dangling managed links inside existing container
        if (existsSync(containerAbs) && isRegularDirectory(containerAbs)) {
          for (const diskEntry of readdirSync(containerAbs, { withFileTypes: true })) {
            if (sourceNameSet.has(diskEntry.name)) continue;
            const entryRel = `${containerRel}/${diskEntry.name}`;
            const entryAbs = join(containerAbs, diskEntry.name);
            const entryExclude = `/${entryRel}`;
            if (diskEntry.isSymbolicLink() && isManagedEntrySymlink(entryAbs, root, kind, sources)) {
              removeSymlinkOnly(entryAbs);
              deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, entryExclude);
              excludesDirty = true;
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: `${sourceRel}/${diskEntry.name}`,
                status: 'pruned',
                link_type: kind === 'skills' && process.platform === 'win32' ? 'junction' : 'symlink',
                detail: 'Removed dangling managed link',
              });
            } else if (kind === 'agents' && worktreeState.hardlinks[entryRel] && !diskEntry.isSymbolicLink() && diskEntry.isFile()) {
              const recorded = worktreeState.hardlinks[entryRel];
              const diskHash = contentSha256(readFileSync(entryAbs));
              if (diskHash === recorded.sha256) {
                safeUnlinkHardlink(entryAbs, null);
                delete worktreeState.hardlinks[entryRel];
                stateDirty = true;
                deleteExcludeIfUnused(getOtherWorktrees, nextExcludes, entryExclude);
                excludesDirty = true;
                entries.push({
                  host,
                  kind,
                  link_path: entryRel,
                  target_path: recorded.target,
                  status: 'pruned',
                  link_type: 'hardlink',
                  detail: 'Removed orphaned managed hardlink',
                });
              }
            }
          }
        }

        for (const name of sourceNames) {
          const entryRel = `${containerRel}/${name}`;
          const entryAbs = join(containerAbs, name);
          const itemSourceRel = `${sourceRel}/${name}`;
          const itemSourceAbs = join(sourceAbs, name);
          const entryExclude = `/${entryRel}`;

          if (isPathTracked(trackedFiles, entryRel)) {
            entries.push({
              host,
              kind,
              link_path: entryRel,
              target_path: itemSourceRel,
              status: 'conflict',
              detail: `Refusing to link over Git-tracked path: ${entryRel}`,
            });
            warnings.push(`Refusing to link over Git-tracked path: ${entryRel}`);
            continue;
          }

          const itemInfo = lstatSync(entryAbs, { throwIfNoEntry: false });
          if (itemInfo) {
            if (itemInfo.isSymbolicLink() && sameRealTarget(entryAbs, itemSourceAbs)) {
              nextExcludes.add(entryExclude);
              excludesDirty = true;
              anyLinkActive = true;
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'kept',
                link_type: kind === 'skills' && process.platform === 'win32' ? 'junction' : 'symlink',
              });
              continue;
            }
            if (kind === 'agents' && sameInode(entryAbs, itemSourceAbs)) {
              const srcHash = contentSha256(readFileSync(itemSourceAbs));
              worktreeState.hardlinks[entryRel] = {
                target: itemSourceRel,
                sha256: srcHash,
                host,
                kind: 'agents',
                created_at: worktreeState.hardlinks[entryRel]?.created_at ?? new Date().toISOString(),
              };
              stateDirty = true;
              nextExcludes.add(entryExclude);
              excludesDirty = true;
              anyLinkActive = true;
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'kept',
                link_type: 'hardlink',
              });
              continue;
            }

            // Check if this is a safe untracked leftover (identical hash, manifest hash, or unmodified detached hardlink)
            if (itemInfo.isSymbolicLink()) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'conflict',
                detail: 'Existing symlink points elsewhere; left untouched',
              });
              warnings.push(`Conflict at ${entryRel}: existing symlink points elsewhere.`);
              continue;
            }

            const samePhysicalPath = (() => {
              try {
                return normalizePathForCompare(realpathSync(entryAbs)) === normalizePathForCompare(realpathSync(itemSourceAbs));
              } catch {
                return false;
              }
            })();
            if (samePhysicalPath) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'conflict',
                detail: 'Target resolves to the source path itself',
              });
              continue;
            }

            if (kind === 'skills') {
              if (!itemInfo.isDirectory() || hasNestedSymlink(entryAbs)) {
                entries.push({
                  host,
                  kind,
                  link_path: entryRel,
                  target_path: itemSourceRel,
                  status: 'conflict',
                  detail: itemInfo.isDirectory()
                    ? 'Existing directory contains symlinks; left untouched'
                    : 'Existing non-directory path; left untouched',
                });
                warnings.push(`Conflict at ${entryRel}: existing path left untouched.`);
                continue;
              }
              const diskHash = directorySha256(entryAbs);
              const sourceHash = directorySha256(itemSourceAbs);
              const manifestHash = recordedManifestHash(manifest, containerAbs, 'skills', name);
              if (diskHash !== sourceHash && (!manifestHash || diskHash !== manifestHash)) {
                entries.push({
                  host,
                  kind,
                  link_path: entryRel,
                  target_path: itemSourceRel,
                  status: 'conflict',
                  detail: 'Existing unmanaged directory with different content; left untouched',
                });
                warnings.push(`Conflict at ${entryRel}: existing unmanaged skill with different content.`);
                continue;
              }
              const replaced = replaceLeftoverWithLink(entryAbs, () => ({
                ok: true,
                linkType: createDirectoryLink(itemSourceAbs, entryAbs),
              }));
              if (replaced.ok) {
                nextExcludes.add(entryExclude);
                excludesDirty = true;
                anyLinkActive = true;
                entries.push({
                  host,
                  kind,
                  link_path: entryRel,
                  target_path: itemSourceRel,
                  status: 'replaced',
                  link_type: replaced.linkType,
                  replaced_leftover: true,
                  detail: diskHash === sourceHash
                    ? 'Replaced identical untracked leftover with link'
                    : 'Replaced unmodified manifest-tracked leftover with link',
                });
              }
              continue;
            }

            // kind === 'agents' leftover or detached hardlink
            if (!itemInfo.isFile()) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'conflict',
                detail: 'Existing non-file path; left untouched',
              });
              warnings.push(`Conflict at ${entryRel}: existing non-file path.`);
              continue;
            }
            const diskHash = contentSha256(readFileSync(entryAbs));
            const sourceHash = contentSha256(readFileSync(itemSourceAbs));
            const manifestHash = recordedManifestHash(manifest, containerAbs, 'agents', name);
            const detachedRecord = worktreeState.hardlinks[entryRel];
            const matchesDetached = Boolean(detachedRecord && diskHash === detachedRecord.sha256);
            const matchesSource = diskHash === sourceHash;
            const matchesManifest = Boolean(manifestHash && diskHash === manifestHash);
            if (!matchesDetached && !matchesSource && !matchesManifest) {
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'conflict',
                detail: detachedRecord
                  ? 'Detached hardlink was modified locally; left untouched'
                  : 'Existing unmanaged agent file with different content; left untouched',
              });
              warnings.push(`Conflict at ${entryRel}: existing modified agent file left untouched.`);
              continue;
            }

            const replaced = replaceLeftoverWithLink(entryAbs, () => {
              const res = createFileLink(itemSourceAbs, entryAbs, hostFallback);
              if ('linkType' in res) return { ok: true, linkType: res.linkType };
              return { ok: false, detail: res.detail, skippedReason: res.skippedReason };
            });
            if (replaced.ok) {
              if (replaced.linkType === 'hardlink') {
                worktreeState.hardlinks[entryRel] = {
                  target: itemSourceRel,
                  sha256: sourceHash,
                  host,
                  kind: 'agents',
                  created_at: new Date().toISOString(),
                };
                stateDirty = true;
              } else if (worktreeState.hardlinks[entryRel]) {
                delete worktreeState.hardlinks[entryRel];
                stateDirty = true;
              }
              nextExcludes.add(entryExclude);
              excludesDirty = true;
              anyLinkActive = true;
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'replaced',
                link_type: replaced.linkType,
                replaced_leftover: true,
                detail: matchesDetached
                  ? 'Rebuilt detached hardlink'
                  : 'Replaced unmodified untracked leftover with link',
              });
            } else {
              if (replaced.skippedReason === 'eperm' && !hostAgentsEpermWarned) {
                hostAgentsEpermWarned = true;
                warnings.push(replaced.detail);
              } else if (replaced.skippedReason === 'hardlink_error') {
                warnings.push(replaced.detail);
              }
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'skipped',
                detail: replaced.detail,
              });
            }
            continue;
          }

          // Fresh link creation
          if (kind === 'skills') {
            const linkType = createDirectoryLink(itemSourceAbs, entryAbs);
            nextExcludes.add(entryExclude);
            excludesDirty = true;
            anyLinkActive = true;
            entries.push({
              host,
              kind,
              link_path: entryRel,
              target_path: itemSourceRel,
              status: 'linked',
              link_type: linkType,
            });
          } else {
            const created = createFileLink(itemSourceAbs, entryAbs, hostFallback);
            if ('linkType' in created) {
              if (created.linkType === 'hardlink') {
                worktreeState.hardlinks[entryRel] = {
                  target: itemSourceRel,
                  sha256: contentSha256(readFileSync(itemSourceAbs)),
                  host,
                  kind: 'agents',
                  created_at: new Date().toISOString(),
                };
                stateDirty = true;
              }
              nextExcludes.add(entryExclude);
              excludesDirty = true;
              anyLinkActive = true;
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'linked',
                link_type: created.linkType,
              });
            } else {
              if (created.skippedReason === 'eperm') {
                if (!hostAgentsEpermWarned) {
                  hostAgentsEpermWarned = true;
                  warnings.push(created.detail);
                }
                entries.push({
                  host,
                  kind,
                  link_path: containerRel,
                  target_path: sourceRel,
                  status: 'skipped',
                  detail: created.detail,
                });
                break;
              }
              warnings.push(created.detail);
              entries.push({
                host,
                kind,
                link_path: entryRel,
                target_path: itemSourceRel,
                status: 'skipped',
                detail: created.detail,
              });
            }
          }
        }

        if (anyLinkActive) appliedHosts.add(host);
      }
    }
  } finally {
    if (action !== 'status' && excludesDirty) {
      writeManagedExcludes(excludePath, [...nextExcludes]);
    }
    if (action !== 'status' && stateDirty) {
      writeWorktreeState(gitDir, worktreeState);
    }
  }

  // Persist shared repo preferences
  if (action === 'apply' && appliedHosts.size > 0) {
    const mergedHosts = [...new Set([...(existingPrefs?.hosts ?? []), ...appliedHosts])];
    const mergedFallbacks: Partial<Record<LinkHost, AgentFallbackMode>> = { ...(existingPrefs?.agent_fallback ?? {}) };
    for (const host of appliedHosts) {
      mergedFallbacks[host] = effectiveFallbacks.get(host) ?? mergedFallbacks[host] ?? 'skip';
    }
    writeRepoPrefs(gitCommonDir, {
      schema_version: 'evolve-link-prefs/1.0',
      hosts: mergedHosts,
      mode,
      agent_fallback: mergedFallbacks,
      updated_at: new Date().toISOString(),
    });
  } else if (action === 'remove' && removedHosts.size > 0 && existingPrefs) {
    const remainingHosts = existingPrefs.hosts.filter(host => {
      if (!removedHosts.has(host)) return true;
      return otherWorktreeHasHostLinks(getOtherWorktrees(), host);
    });
    const nextFallbacks = { ...existingPrefs.agent_fallback };
    for (const host of removedHosts) {
      if (!remainingHosts.includes(host)) delete nextFallbacks[host];
    }
    writeRepoPrefs(gitCommonDir, {
      schema_version: 'evolve-link-prefs/1.0',
      hosts: remainingHosts,
      mode: existingPrefs.mode,
      agent_fallback: nextFallbacks,
      updated_at: new Date().toISOString(),
    });
  }

  const excluded = readManagedExcludes(excludePath);
  const result: SkillLinkResult = {
    schema_version: 'evolve-skill-link/1.0',
    action,
    mode,
    root,
    source_skills: sources.skills,
    source_agents: sources.agents,
    exclude_path: excludePath,
    excluded,
    entries,
    warnings,
  };

  if (action === 'apply' && options.installHook) {
    result.hook = manageSkillLinkHooksWithPaths(gitPaths, 'install');
    if (result.hook.warnings.length) {
      result.warnings.push(...result.hook.warnings);
    }
  }

  return result;
}

export function manageSkillLinks(
  cwd: string,
  action: SkillLinkAction = 'apply',
  options: SkillLinkOptions = {},
): SkillLinkResult {
  const gitPaths = resolveGitPaths(cwd);
  const preloadedWorktrees = options.allWorktrees ? listActiveWorktreeRoots(gitPaths.root) : undefined;
  const primary = manageSkillLinksSingleWorktree(gitPaths, action, options, preloadedWorktrees);

  if (options.allWorktrees && preloadedWorktrees) {
    const selfNorm = normalizePathForCompare(gitPaths.root);
    const others = preloadedWorktrees.filter(wt => normalizePathForCompare(wt) !== selfNorm);
    const results: SkillLinkResult[] = [];
    for (const wtRoot of others) {
      const wtPaths = resolveGitPaths(wtRoot);
      const wtResult = manageSkillLinksSingleWorktree(wtPaths, action, {
        ...options,
        allWorktrees: false,
        installHook: false,
        ifConfigured: action === 'apply' ? true : options.ifConfigured,
      }, preloadedWorktrees);
      results.push(wtResult);
    }
    primary.worktrees = results;
  }

  return primary;
}

const hookBodies: Record<'post-checkout' | 'post-merge', string[]> = {
  'post-checkout': [
    excludeStartMarker,
    'if [ "${3:-0}" = "1" ] && command -v evolve >/dev/null 2>&1; then',
    '  _evolve_common="$(git rev-parse --git-common-dir 2>/dev/null || true)"',
    '  if [ -n "$_evolve_common" ] && [ -f "$_evolve_common/evolve-link-prefs.json" ] && { [ -d ".evolve/skills" ] || [ -d "skills" ]; }; then',
    '    if [ "${1:-}" = "0000000000000000000000000000000000000000" ] || [ -n "$(git diff --name-only "${1:-}" "${2:-}" -- .evolve/skills .evolve/agents skills agents 2>/dev/null)" ]; then',
    '      evolve skill link --if-configured --quiet >/dev/null 2>&1 || true',
    '    fi',
    '  fi',
    'fi',
    excludeEndMarker,
  ],
  'post-merge': [
    excludeStartMarker,
    'if command -v evolve >/dev/null 2>&1; then',
    '  _evolve_common="$(git rev-parse --git-common-dir 2>/dev/null || true)"',
    '  if [ -n "$_evolve_common" ] && [ -f "$_evolve_common/evolve-link-prefs.json" ] && { [ -d ".evolve/skills" ] || [ -d "skills" ]; }; then',
    '    if [ -n "$(git diff --name-only ORIG_HEAD HEAD -- .evolve/skills .evolve/agents skills agents 2>/dev/null)" ]; then',
    '      evolve skill link --if-configured --quiet >/dev/null 2>&1 || true',
    '    fi',
    '  fi',
    'fi',
    excludeEndMarker,
  ],
};

function upsertHookBlock(hookPath: string, blockLines: string[]): 'installed' | 'kept' {
  const current = existsSync(hookPath) ? readFileSync(hookPath, 'utf8') : '';
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const block = blockLines.join(eol);
  const start = current.indexOf(excludeStartMarker);
  const end = start >= 0 ? current.indexOf(excludeEndMarker, start + excludeStartMarker.length) : -1;

  let next: string;
  if (start >= 0 && end >= 0) {
    const before = current.slice(0, start).replace(/(?:\r?\n)+$/, '');
    const after = current.slice(end + excludeEndMarker.length).replace(/^(?:\r?\n)+/, '');
    const parts = [before, block, after].filter(Boolean);
    next = parts.join(eol + eol) + eol;
  } else if (current.trim()) {
    next = current.replace(/(?:\r?\n)+$/, '') + eol + eol + block + eol;
  } else {
    next = `#!/bin/sh${eol}${eol}${block}${eol}`;
  }

  if (next === current) return 'kept';
  mkdirSync(dirname(hookPath), { recursive: true });
  writeFileSync(hookPath, next, 'utf8');
  try {
    chmodSync(hookPath, 0o755);
  } catch {
    // Windows ignores POSIX mode bits
  }
  return 'installed';
}

function removeHookBlock(hookPath: string): 'removed' | 'missing' {
  if (!existsSync(hookPath)) return 'missing';
  const current = readFileSync(hookPath, 'utf8');
  const start = current.indexOf(excludeStartMarker);
  if (start < 0) return 'missing';
  const end = current.indexOf(excludeEndMarker, start + excludeStartMarker.length);
  if (end < 0) return 'missing';
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const before = current.slice(0, start).replace(/(?:\r?\n)+$/, '');
  const after = current.slice(end + excludeEndMarker.length).replace(/^(?:\r?\n)+/, '');
  const remaining = [before, after].filter(Boolean).join(eol + eol);
  if (!remaining.trim() || remaining.trim() === '#!/bin/sh') {
    rmSync(hookPath, { force: true, ...RM_RETRY_OPTIONS });
  } else {
    writeFileSync(hookPath, remaining + eol, 'utf8');
  }
  return 'removed';
}

function manageSkillLinkHooksWithPaths(
  gitPaths: ResolvedGitPaths,
  action: SkillLinkHookAction = 'install',
): SkillLinkHookResult {
  const { root, gitCommonDir: commonDir } = gitPaths;
  const hooksDir = join(commonDir, 'hooks');
  const customHooksPath = tryRunGit(root, ['config', '--get', 'core.hooksPath']) || null;
  const hookNames: ReadonlyArray<'post-checkout' | 'post-merge'> = ['post-checkout', 'post-merge'];
  const warnings: string[] = [];

  if (customHooksPath) {
    const note = `Repository sets core.hooksPath=${customHooksPath}; left custom hooks untouched. Add \`evolve skill link --if-configured --quiet || true\` to your post-checkout / post-merge hooks if desired.`;
    warnings.push(note);
    return {
      schema_version: 'evolve-skill-link-hook/1.0',
      action,
      root,
      hooks_dir: hooksDir,
      custom_hooks_path: customHooksPath,
      hooks: hookNames.map(name => ({
        name,
        path: join(hooksDir, name),
        status: 'skipped',
        detail: note,
      })),
      warnings,
    };
  }

  const hooks: SkillLinkHookItem[] = hookNames.map(name => {
    const hookPath = join(hooksDir, name);
    if (action === 'status') {
      const installed = existsSync(hookPath) && readFileSync(hookPath, 'utf8').includes(excludeStartMarker);
      return { name, path: hookPath, status: installed ? 'installed' : 'missing' };
    }
    if (action === 'remove') {
      return { name, path: hookPath, status: removeHookBlock(hookPath) };
    }
    return { name, path: hookPath, status: upsertHookBlock(hookPath, hookBodies[name]) };
  });

  return {
    schema_version: 'evolve-skill-link-hook/1.0',
    action,
    root,
    hooks_dir: hooksDir,
    custom_hooks_path: null,
    hooks,
    warnings,
  };
}

export function manageSkillLinkHooks(
  cwd: string,
  action: SkillLinkHookAction = 'install',
): SkillLinkHookResult {
  return manageSkillLinkHooksWithPaths(resolveGitPaths(cwd), action);
}

// --- Helpers exported for workflow-install.ts & orchestrator/worktree.ts ---

export function isManagedLinkContainer(dirAbs: string, root: string, kind: 'skills' | 'agents'): boolean {
  const info = lstatSync(dirAbs, { throwIfNoEntry: false });
  if (!info?.isSymbolicLink()) return false;
  return isManagedContainerTarget(dirAbs, root, kind, resolveSources(root));
}

export function isManagedLinkEntry(entryAbs: string, root: string, kind: 'skills' | 'agents'): boolean {
  const info = lstatSync(entryAbs, { throwIfNoEntry: false });
  if (!info) return false;
  const sources = resolveSources(root);
  if (info.isSymbolicLink()) {
    return isManagedEntrySymlink(entryAbs, root, kind, sources);
  }
  if (kind === 'agents' && info.isFile()) {
    const fileName = entryAbs.split(/[\\/]/).pop() ?? '';
    for (const srcDir of candidateSourceDirs(root, 'agents', sources)) {
      if (sameInode(entryAbs, join(srcDir, fileName))) return true;
    }
    const wtState = readWorktreeStateFast(root);
    const rel = toPosix(relative(root, entryAbs));
    if (wtState.hardlinks[rel]) return true;
  }
  return false;
}

export function hasManagedLinksInHost(root: string, host: LinkHost): boolean {
  const config = linkHostTargets[host];
  const skillsAbs = join(root, config.skills);
  if (isManagedLinkContainer(skillsAbs, root, 'skills')) return true;
  if (isRegularDirectory(skillsAbs)) {
    for (const entry of readdirSync(skillsAbs, { withFileTypes: true })) {
      if (isManagedLinkEntry(join(skillsAbs, entry.name), root, 'skills')) return true;
    }
  }
  if (config.agents) {
    const agentsAbs = join(root, config.agents);
    if (isManagedLinkContainer(agentsAbs, root, 'agents')) return true;
    if (isRegularDirectory(agentsAbs)) {
      for (const entry of readdirSync(agentsAbs, { withFileTypes: true })) {
        if (isManagedLinkEntry(join(agentsAbs, entry.name), root, 'agents')) return true;
      }
    }
  }
  return false;
}

export function syncConfiguredSkillLinks(cwd: string): SkillLinkResult | null {
  try {
    const gitPaths = tryResolveGitPaths(cwd);
    if (!gitPaths) return null;
    const prefs = readRepoPrefs(gitPaths.gitCommonDir);
    if (!prefs?.hosts.length) return null;
    return manageSkillLinksSingleWorktree(gitPaths, 'apply', { ifConfigured: true, quiet: true });
  } catch {
    return null;
  }
}

export function refreshManagedSkillLinksAfterUpdate(root: string): SkillLinkResult | null {
  try {
    const gitPaths = tryResolveGitPaths(root);
    if (!gitPaths) return null;
    const sources = resolveSources(gitPaths.root);
    if (!sources.skills) return null;
    const prefs = readRepoPrefs(gitPaths.gitCommonDir);
    const activeHosts = linkHosts.filter(host => hasManagedLinksInHost(gitPaths.root, host));
    if (!activeHosts.length) return null;
    const hasLegacyOnly = !prefs && activeHosts.every(host => isManagedLinkContainer(join(gitPaths.root, linkHostTargets[host].skills), gitPaths.root, 'skills'));
    if (hasLegacyOnly) return null;
    return manageSkillLinksSingleWorktree(gitPaths, 'apply', {
      host: activeHosts.join(','),
      mode: prefs?.mode ?? 'entries',
      quiet: true,
    });
  } catch {
    return null;
  }
}
