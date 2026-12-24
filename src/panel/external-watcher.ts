import { closeSync, existsSync, openSync, readSync, statSync, watch, type FSWatcher } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { evolveDir, LEGACY_AGENT_MEMORY_DIR } from '../common.js';
import { readEvolveSessions, workflowDbPath } from '../runtime/session-queries.js';

export type ExternalMutationCategory =
  | '/api/v1/sessions/external'
  | '/api/v1/kb/external'
  | '/api/v1/wiki/external'
  | '/api/v1/hook-jobs/external'
  | '/api/v1/code/external';

export interface ExternalMutationEvent {
  path: ExternalMutationCategory;
  workspace: string;
  source: 'fs-watch';
}

export interface PanelExternalWatcherOptions {
  onMutation: (event: ExternalMutationEvent) => void;
  debounceMs?: number;
  selfWriteCooldownMs?: number;
  fallbackPollMs?: number;
  fallbackScanBudget?: number;
  watchImpl?: typeof watch;
}

type WatchSlot = 'root' | 'evolve' | 'legacy-evolve' | 'runs' | 'hook-jobs' | 'wiki' | 'wiki-entries' | 'codegraph';

interface ActiveWatchEntry {
  watcher: FSWatcher;
  dir: string;
  identity: string | null;
}

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_SELF_WRITE_COOLDOWN_MS = 500;
const DEFAULT_FALLBACK_POLL_MS = 2000;
const DEFAULT_FALLBACK_SCAN_BUDGET = 200;

const IGNORED_SEGMENTS = new Set(['tmp', '.preview', '.git', 'node_modules']);
const IGNORED_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

const EVOLVE_FILE_CATEGORY_MAP: Readonly<Record<string, ExternalMutationCategory>> = {
  'workflow.db': '/api/v1/sessions/external',
  'workflow.db-wal': '/api/v1/sessions/external',
  'workflow.db-journal': '/api/v1/sessions/external',
  'history-signals.db': '/api/v1/sessions/external',
  'history-signals.db-wal': '/api/v1/sessions/external',
  'history-signals.db-journal': '/api/v1/sessions/external',
  'memory.db': '/api/v1/kb/external',
  'memory.db-wal': '/api/v1/kb/external',
  'memory.db-journal': '/api/v1/kb/external',
  'closeout.db': '/api/v1/wiki/external',
  'closeout.db-wal': '/api/v1/wiki/external',
  'closeout.db-journal': '/api/v1/wiki/external',
  'pending-reminders.json': '/api/v1/hook-jobs/external',
};

const CODEGRAPH_FILE_CATEGORY_MAP: Readonly<Record<string, ExternalMutationCategory>> = {
  'codegraph.db': '/api/v1/code/external',
  'codegraph.db-wal': '/api/v1/code/external',
  'codegraph.db-journal': '/api/v1/code/external',
};

const EVOLVE_SQLITE_DBS = [
  'workflow.db',
  'history-signals.db',
  'memory.db',
  'closeout.db',
] as const;

const LEGACY_SQLITE_DBS = [
  'workflow.db',
  'memory.db',
  'closeout.db',
] as const;

const LEGACY_SQLITE_DB_SET = new Set<string>(LEGACY_SQLITE_DBS);

const CODEGRAPH_SQLITE_DBS = ['codegraph.db'] as const;

const REMINDERS_FILENAME = 'pending-reminders.json';

function sqliteBaseName(relPath: string): string | null {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.db-wal')) return lower.slice(0, -4);
  if (lower.endsWith('.db-journal')) return lower.slice(0, -8);
  if (lower.endsWith('.db')) return lower;
  return null;
}

function readHeadHex(filePath: string, length: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, 0);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('hex') : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Computes a lightweight change fingerprint for a SQLite database and its non-empty WAL/journal sidecars.
 * Empty (0-byte) `-wal` / `-journal` files created and unlinked by read-only SQLite connections normalize
 * to `empty`, preventing read-only GET queries from triggering false external mutation loops.
 */
function computeSqliteDbFingerprint(dir: string, dbName: string): string {
  const dbPath = join(dir, dbName);
  const walPath = `${dbPath}-wal`;
  const journalPath = `${dbPath}-journal`;

  let dbPart = 'db:none';
  try {
    const st = statSync(dbPath);
    if (st.isFile()) {
      const header = st.size >= 28 ? readHeadHex(dbPath, 28).slice(48, 56) : '';
      dbPart = `db:${st.size}:${st.mtimeMs}:${header}`;
    }
  } catch {
    // missing or inaccessible
  }

  let walPart = 'wal:empty';
  try {
    const st = statSync(walPath);
    if (st.isFile() && st.size > 0) {
      const head = readHeadHex(walPath, Math.min(32, st.size));
      walPart = `wal:${st.size}:${st.mtimeMs}:${head}`;
    }
  } catch {
    // missing or inaccessible
  }

  let journalPart = 'journal:empty';
  try {
    const st = statSync(journalPath);
    if (st.isFile() && st.size > 0) {
      journalPart = `journal:${st.size}:${st.mtimeMs}`;
    }
  } catch {
    // missing or inaccessible
  }

  return `${dbPart}|${walPart}|${journalPart}`;
}

function computePlainFileFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath);
    if (st.isFile()) {
      return `f:${st.size}:${st.mtimeMs}`;
    }
  } catch {
    // missing or inaccessible
  }
  return 'f:none';
}

function isDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function getDirIdentity(dir: string): string | null {
  try {
    const st = statSync(dir, { bigint: true });
    if (!st.isDirectory()) return null;
    return st.ino !== 0n ? `${st.dev}:${st.ino}` : null;
  } catch {
    return null;
  }
}

export function normalizeWatchPath(filename: string | Buffer | null | undefined): string | null {
  if (filename === null || filename === undefined) return null;
  const raw = Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename);
  const normalized = raw
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '');
  return normalized || null;
}

export function isIgnoredExternalWatchPath(relPath: string): boolean {
  const segments = relPath.split('/').filter(Boolean).map(seg => seg.toLowerCase());
  if (!segments.length) return true;
  for (const segment of segments) {
    if (IGNORED_SEGMENTS.has(segment)) return true;
  }
  const base = segments[segments.length - 1]!;
  if (IGNORED_BASENAMES.has(base)) return true;
  if (base.endsWith('-shm')) return true;
  if (base.startsWith('.memory-file-locks.db')) return true;
  if (base.endsWith('.lock')) return true;
  if (base.endsWith('.tmp') || base.includes('.tmp.')) return true;
  if (base.endsWith('.swp') || base.endsWith('.swo') || base.endsWith('.part') || base.endsWith('~')) return true;
  return false;
}

export function classifyEvolveWatchFile(relPath: string | null): ExternalMutationCategory | null {
  if (!relPath) return null;
  if (isIgnoredExternalWatchPath(relPath)) return null;
  if (relPath.includes('/')) return null;
  return EVOLVE_FILE_CATEGORY_MAP[relPath.toLowerCase()] ?? null;
}

export function classifyCodeGraphWatchFile(relPath: string | null): ExternalMutationCategory | null {
  if (!relPath) return null;
  if (isIgnoredExternalWatchPath(relPath)) return null;
  if (relPath.includes('/')) return null;
  return CODEGRAPH_FILE_CATEGORY_MAP[relPath.toLowerCase()] ?? null;
}

export function categoriesForStudioAction(action: string | undefined): ExternalMutationCategory[] {
  switch (action) {
    case 'harvest-pending':
    case 'harvest-session':
      return [
        '/api/v1/wiki/external',
        '/api/v1/sessions/external',
        '/api/v1/hook-jobs/external',
        '/api/v1/kb/external',
      ];
    case 'kb-consolidate':
    case 'kb-config':
      return ['/api/v1/kb/external'];
    default:
      return [];
  }
}

export function categoriesForPanelMutationPath(
  path: string,
  body?: Record<string, unknown>,
): ExternalMutationCategory[] {
  if (path.startsWith('/api/v1/sessions')) return ['/api/v1/sessions/external'];
  if (path.startsWith('/api/v1/kb') || path.startsWith('/api/v1/conflicts') || path.startsWith('/api/v1/export')) {
    return ['/api/v1/kb/external'];
  }
  if (path.startsWith('/api/v1/wiki') || path.startsWith('/api/v1/candidates')) {
    return ['/api/v1/wiki/external', '/api/v1/kb/external'];
  }
  if (
    path.startsWith('/api/v1/hook-jobs')
    || path.startsWith('/api/v1/reminders')
    || path.startsWith('/api/v1/hooks')
  ) {
    return ['/api/v1/hook-jobs/external'];
  }
  if (path.startsWith('/api/v1/code')) return ['/api/v1/code/external'];
  if (path.startsWith('/api/v1/studio/action')) {
    const action = typeof body?.action === 'string' ? body.action : undefined;
    return categoriesForStudioAction(action);
  }
  return [];
}

/**
 * Bounded asynchronous incremental DFS scanner for non-recursive `runs/` fallback polling.
 * Each tick performs at most `budget` async `stat` calls via `fs/promises` and resumes on
 * subsequent ticks, guaranteeing complete tree coverage without blocking the event loop.
 * When `getSkippedTopDirs` is provided, completed historical session directories are skipped
 * entirely so polling stays focused on active sessions.
 */
class AsyncIncrementalDirectoryScanner {
  private dirQueue: Array<{ abs: string; rel: string }> = [];
  private entryQueue: Array<{ abs: string; rel: string }> = [];
  private baseline = new Map<string, string>();
  private currentPass = new Map<string, string>();
  private currentPassSkippedTopDirs = new Set<string>();
  private baselineComplete = false;
  private inFlight = false;
  private disposed = false;

  constructor(
    private readonly rootDir: string,
    private readonly getSkippedTopDirs?: () => ReadonlySet<string>,
  ) {}

  dispose(): void {
    this.disposed = true;
    this.dirQueue = [];
    this.entryQueue = [];
    this.baseline.clear();
    this.currentPass.clear();
    this.currentPassSkippedTopDirs.clear();
  }

  async poll(budget: number): Promise<'unchanged' | 'changed' | 'missing'> {
    if (this.disposed || this.inFlight) return 'unchanged';
    this.inFlight = true;
    try {
      const rootStat = await stat(this.rootDir).catch(() => null);
      if (this.disposed) return 'unchanged';
      if (!rootStat || !rootStat.isDirectory()) {
        const hadEntries = this.baseline.size > 0;
        this.baseline.clear();
        this.currentPass.clear();
        this.currentPassSkippedTopDirs.clear();
        this.dirQueue = [];
        this.entryQueue = [];
        this.baselineComplete = true;
        return hadEntries ? 'missing' : 'unchanged';
      }

      if (this.dirQueue.length === 0 && this.entryQueue.length === 0) {
        this.dirQueue = [{ abs: this.rootDir, rel: '' }];
        this.currentPass = new Map();
        this.currentPassSkippedTopDirs = new Set(this.getSkippedTopDirs?.() ?? []);
      }

      let visited = 0;
      let changed = false;

      while (visited < budget && !this.disposed && (this.entryQueue.length > 0 || this.dirQueue.length > 0)) {
        if (this.entryQueue.length === 0) {
          const node = this.dirQueue.pop()!;
          const entries = await readdir(node.abs, { withFileTypes: true }).catch(() => null);
          if (this.disposed || !entries) continue;
          entries.sort((a, b) => a.name.localeCompare(b.name));
          // Push in reverse so pop() visits in deterministic lexicographical order
          for (let i = entries.length - 1; i >= 0; i -= 1) {
            const entry = entries[i]!;
            const rel = node.rel ? `${node.rel}/${entry.name}` : entry.name;
            if (isIgnoredExternalWatchPath(rel)) continue;
            if (!node.rel && this.currentPassSkippedTopDirs.has(entry.name)) continue;
            this.entryQueue.push({ abs: join(node.abs, entry.name), rel });
          }
          continue;
        }

        const item = this.entryQueue.pop()!;
        const st = await stat(item.abs).catch(() => null);
        if (this.disposed) return 'unchanged';
        visited += 1;
        if (!st) continue;

        const isDir = st.isDirectory();
        const sig = `${isDir ? 'd' : 'f'}:${st.size}:${Math.trunc(st.mtimeMs)}`;
        this.currentPass.set(item.rel, sig);
        const prev = this.baseline.get(item.rel);
        if (prev !== undefined) {
          if (prev !== sig) {
            changed = true;
            this.baseline.set(item.rel, sig);
          }
        } else {
          if (this.baselineComplete) changed = true;
          this.baseline.set(item.rel, sig);
        }
        if (isDir) {
          this.dirQueue.push({ abs: item.abs, rel: item.rel });
        }
      }

      if (!this.disposed && this.dirQueue.length === 0 && this.entryQueue.length === 0) {
        if (this.baselineComplete) {
          for (const key of this.baseline.keys()) {
            if (!this.currentPass.has(key)) {
              const topDir = key.split('/')[0]!;
              if (!this.currentPassSkippedTopDirs.has(topDir)) {
                changed = true;
              }
            }
          }
        }
        this.baseline = this.currentPass;
        this.baselineComplete = true;
        this.currentPass = new Map();
      }

      return !this.disposed && changed ? 'changed' : 'unchanged';
    } finally {
      this.inFlight = false;
    }
  }
}

export class PanelExternalStateWatcher {
  private workspace: string;
  private active = false;
  private readonly watchers = new Map<WatchSlot, ActiveWatchEntry>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly sqliteFingerprints = new Map<string, string>();
  private readonly plainFileFingerprints = new Map<string, string>();
  private runsPollTimer: ReturnType<typeof setInterval> | null = null;
  private runsScanner: AsyncIncrementalDirectoryScanner | null = null;
  private runsFallbackIdentity: string | null = null;
  private completedSessionCache: { workspace: string; dbKey: string; fingerprint: string; ids: Set<string> } | null = null;

  private readonly onMutation: (event: ExternalMutationEvent) => void;
  private readonly debounceMs: number;
  private readonly selfWriteCooldownMs: number;
  private readonly fallbackPollMs: number;
  private readonly fallbackScanBudget: number;
  private readonly watchImpl: typeof watch;

  constructor(initialWorkspace: string, options: PanelExternalWatcherOptions) {
    this.workspace = initialWorkspace;
    this.onMutation = options.onMutation;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.selfWriteCooldownMs = Math.max(0, options.selfWriteCooldownMs ?? DEFAULT_SELF_WRITE_COOLDOWN_MS);
    this.fallbackPollMs = Math.max(50, options.fallbackPollMs ?? DEFAULT_FALLBACK_POLL_MS);
    this.fallbackScanBudget = Math.max(1, options.fallbackScanBudget ?? DEFAULT_FALLBACK_SCAN_BUDGET);
    this.watchImpl = options.watchImpl ?? watch;
  }

  getWorkspace(): string {
    return this.workspace;
  }

  isActive(): boolean {
    return this.active;
  }

  getActiveWatchCount(): number {
    return this.watchers.size;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.attachAllForCurrentWorkspace();
  }

  stop(): void {
    if (!this.active && this.watchers.size === 0 && this.debounceTimers.size === 0 && !this.runsPollTimer) {
      return;
    }
    this.active = false;
    this.teardownWatchersAndTimers();
  }

  close(): void {
    this.stop();
    this.cooldownUntil.clear();
  }

  setWorkspace(nextWorkspace: string): void {
    if (!nextWorkspace || nextWorkspace === this.workspace) return;
    this.workspace = nextWorkspace;
    if (this.active) {
      this.teardownWatchersAndTimers();
      this.attachAllForCurrentWorkspace();
    }
  }

  recordSelfMutation(workspace: string, categories: readonly ExternalMutationCategory[]): void {
    if (!categories.length) return;
    const until = Date.now() + this.selfWriteCooldownMs;
    const evolveRoot = evolveDir(workspace);
    const legacyRoot = join(workspace, LEGACY_AGENT_MEMORY_DIR);
    const codegraphRoot = join(workspace, '.codegraph');

    for (const category of categories) {
      const key = this.categoryKey(workspace, category);
      this.cooldownUntil.set(key, until);
      const pending = this.debounceTimers.get(key);
      if (pending) {
        clearTimeout(pending);
        this.debounceTimers.delete(key);
      }
      if (this.active && workspace === this.workspace) {
        if (category === '/api/v1/sessions/external') {
          this.seedSqliteFingerprints(evolveRoot, ['workflow.db', 'history-signals.db']);
          if (this.watchers.has('legacy-evolve')) {
            this.seedSqliteFingerprints(legacyRoot, ['workflow.db']);
          }
        } else if (category === '/api/v1/kb/external') {
          this.seedSqliteFingerprints(evolveRoot, ['memory.db']);
          if (this.watchers.has('legacy-evolve')) {
            this.seedSqliteFingerprints(legacyRoot, ['memory.db']);
          }
        } else if (category === '/api/v1/wiki/external') {
          this.seedSqliteFingerprints(evolveRoot, ['closeout.db']);
          if (this.watchers.has('legacy-evolve')) {
            this.seedSqliteFingerprints(legacyRoot, ['closeout.db']);
          }
        } else if (category === '/api/v1/hook-jobs/external') {
          this.seedPlainFileFingerprint(join(evolveRoot, REMINDERS_FILENAME));
        } else if (category === '/api/v1/code/external') {
          this.seedSqliteFingerprints(codegraphRoot, CODEGRAPH_SQLITE_DBS);
        }
      }
    }
  }

  private categoryKey(workspace: string, category: ExternalMutationCategory): string {
    return `${workspace}\0${category}`;
  }

  private getRemainingCooldownMs(key: string): number {
    const until = this.cooldownUntil.get(key);
    if (until === undefined) return 0;
    const remaining = until - Date.now();
    if (remaining > 0) return remaining;
    this.cooldownUntil.delete(key);
    return 0;
  }

  private schedule(
    workspace: string,
    category: ExternalMutationCategory,
    options?: { deferPastCooldown?: boolean },
  ): void {
    if (!this.active || workspace !== this.workspace) return;
    const key = this.categoryKey(workspace, category);
    const remainingCooldown = this.getRemainingCooldownMs(key);
    const deferPastCooldown = Boolean(options?.deferPastCooldown);

    if (remainingCooldown > 0 && !deferPastCooldown) {
      return;
    }

    const delay = deferPastCooldown && remainingCooldown > 0
      ? Math.max(this.debounceMs, remainingCooldown)
      : this.debounceMs;

    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (!this.active || workspace !== this.workspace) return;
      if (!deferPastCooldown && this.getRemainingCooldownMs(key) > 0) return;
      try {
        this.onMutation({ path: category, workspace, source: 'fs-watch' });
      } catch {
        // isolate subscriber errors
      }
    }, delay);
    timer.unref?.();
    this.debounceTimers.set(key, timer);
  }

  private teardownWatchersAndTimers(): void {
    for (const entry of this.watchers.values()) {
      try {
        entry.watcher.close();
      } catch {
        // ignore close errors
      }
    }
    this.watchers.clear();
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.sqliteFingerprints.clear();
    this.plainFileFingerprints.clear();
    this.stopRunsFallbackPoll();
  }

  private stopRunsFallbackPoll(): void {
    if (this.runsPollTimer) {
      clearInterval(this.runsPollTimer);
      this.runsPollTimer = null;
    }
    if (this.runsScanner) {
      this.runsScanner.dispose();
      this.runsScanner = null;
    }
    this.runsFallbackIdentity = null;
    this.completedSessionCache = null;
  }

  private getCompletedSessionIds(ws: string): ReadonlySet<string> {
    const dbPath = workflowDbPath(ws);
    if (!existsSync(dbPath)) {
      this.completedSessionCache = null;
      return new Set();
    }
    const fp = computeSqliteDbFingerprint(dirname(dbPath), 'workflow.db');
    if (
      this.completedSessionCache
      && this.completedSessionCache.workspace === ws
      && this.completedSessionCache.dbKey === dbPath
      && this.completedSessionCache.fingerprint === fp
    ) {
      return this.completedSessionCache.ids;
    }
    const ids = new Set<string>();
    try {
      for (const session of readEvolveSessions(ws)) {
        if (session.status === 'completed') {
          ids.add(session.id);
        }
      }
    } catch {
      // Fall back to scanning all runs directories if workflow.db is transiently unreadable
      return new Set();
    }
    this.completedSessionCache = { workspace: ws, dbKey: dbPath, fingerprint: fp, ids };
    return ids;
  }

  private detachSlot(slot: WatchSlot): void {
    const existing = this.watchers.get(slot);
    if (existing) {
      this.watchers.delete(slot);
      try {
        existing.watcher.close();
      } catch {
        // ignore close errors
      }
    }
    if (slot === 'runs') {
      this.stopRunsFallbackPoll();
    }
    if (slot === 'wiki') {
      this.detachSlot('wiki-entries');
    }
  }

  private seedSqliteFingerprints(dir: string, dbNames: readonly string[]): void {
    for (const dbName of dbNames) {
      const key = join(dir, dbName);
      this.sqliteFingerprints.set(key, computeSqliteDbFingerprint(dir, dbName));
    }
  }

  private clearSqliteFingerprints(dir: string, dbNames: readonly string[]): void {
    for (const dbName of dbNames) {
      this.sqliteFingerprints.delete(join(dir, dbName));
    }
  }

  private seedPlainFileFingerprint(filePath: string): void {
    this.plainFileFingerprints.set(filePath, computePlainFileFingerprint(filePath));
  }

  private hasPlainFileChanged(filePath: string): boolean {
    const next = computePlainFileFingerprint(filePath);
    const prev = this.plainFileFingerprints.get(filePath);
    this.plainFileFingerprints.set(filePath, next);
    if (prev === undefined) {
      return next !== 'f:none';
    }
    return next !== prev;
  }

  private hasSqliteDbChanged(dir: string, relPath: string): boolean {
    const dbName = sqliteBaseName(relPath);
    if (!dbName) return true;
    const key = join(dir, dbName);
    const next = computeSqliteDbFingerprint(dir, dbName);
    const prev = this.sqliteFingerprints.get(key);
    this.sqliteFingerprints.set(key, next);
    if (prev === undefined) {
      return next !== 'db:none|wal:empty|journal:empty';
    }
    return next !== prev;
  }

  private isLegacyDbActive(ws: string, dbName: string): boolean {
    const evolveRoot = evolveDir(ws);
    return !existsSync(join(evolveRoot, dbName));
  }

  private attachAllForCurrentWorkspace(): void {
    const ws = this.workspace;
    const evolveRoot = evolveDir(ws);
    const legacyRoot = join(ws, LEGACY_AGENT_MEMORY_DIR);
    const wikiRoot = join(ws, 'wiki');
    const codegraphRoot = join(ws, '.codegraph');

    this.attachRootWatcher(ws, evolveRoot, legacyRoot, wikiRoot, codegraphRoot);
    this.attachEvolveWatcher(ws, evolveRoot, true);
    if (legacyRoot !== evolveRoot) {
      this.attachLegacyEvolveWatcher(ws, legacyRoot, true);
    }
    this.attachRunsWatcher(ws, join(evolveRoot, 'runs'));
    this.attachHookJobsWatcher(ws, join(evolveRoot, 'hook-jobs'));
    this.attachWikiWatcher(ws, wikiRoot);
    this.attachCodeGraphWatcher(ws, codegraphRoot, true);
  }

  private createWatcher(
    slot: WatchSlot,
    dir: string,
    recursive: boolean,
    onEvent: (filename: string | Buffer | null | undefined) => void,
  ): boolean {
    if (!this.active || !isDirectory(dir)) return false;
    this.detachSlot(slot);
    const identity = getDirIdentity(dir);
    try {
      const watcher = this.watchImpl(
        dir,
        { persistent: false, ...(recursive ? { recursive: true } : {}) },
        (_eventType, filename) => {
          if (!this.active) return;
          onEvent(filename);
        },
      );
      watcher.on('error', () => {
        this.detachSlot(slot);
      });
      this.watchers.set(slot, { watcher, dir, identity });
      return true;
    } catch {
      return false;
    }
  }

  private reconcileDirectorySlot(
    slot: WatchSlot,
    dir: string,
    handlers: {
      attach: () => void;
      onAppearOrReplace: () => void;
      onDisappear: () => void;
    },
  ): void {
    const exists = isDirectory(dir);
    const existing = this.watchers.get(slot);
    if (!exists) {
      if (existing) {
        this.detachSlot(slot);
        handlers.onDisappear();
      }
      return;
    }
    const nextIdentity = getDirIdentity(dir);
    if (!existing) {
      handlers.attach();
      handlers.onAppearOrReplace();
      return;
    }
    if (existing.identity !== null && nextIdentity !== null && existing.identity !== nextIdentity) {
      this.detachSlot(slot);
      handlers.attach();
      handlers.onAppearOrReplace();
    }
  }

  private attachRootWatcher(
    ws: string,
    evolveRoot: string,
    legacyRoot: string,
    wikiRoot: string,
    codegraphRoot: string,
  ): void {
    this.createWatcher('root', ws, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      const top = rel ? rel.split('/')[0]!.toLowerCase() : null;

      if (evolveRoot !== ws && (!top || top === '.evolve')) {
        this.reconcileDirectorySlot('evolve', evolveRoot, {
          attach: () => this.attachEvolveWatcher(ws, evolveRoot, false),
          onAppearOrReplace: () => {
            this.detachSlot('runs');
            this.detachSlot('hook-jobs');
            this.scanNewlyCreatedEvolveDir(ws, evolveRoot);
          },
          onDisappear: () => {
            this.detachSlot('runs');
            this.detachSlot('hook-jobs');
            this.clearSqliteFingerprints(evolveRoot, EVOLVE_SQLITE_DBS);
            this.plainFileFingerprints.delete(join(evolveRoot, REMINDERS_FILENAME));
            this.schedule(ws, '/api/v1/sessions/external', { deferPastCooldown: true });
            this.schedule(ws, '/api/v1/kb/external', { deferPastCooldown: true });
            this.schedule(ws, '/api/v1/wiki/external', { deferPastCooldown: true });
            this.schedule(ws, '/api/v1/hook-jobs/external', { deferPastCooldown: true });
          },
        });
      }

      if (legacyRoot !== evolveRoot && (!top || top === LEGACY_AGENT_MEMORY_DIR)) {
        this.reconcileDirectorySlot('legacy-evolve', legacyRoot, {
          attach: () => this.attachLegacyEvolveWatcher(ws, legacyRoot, false),
          onAppearOrReplace: () => this.scanNewlyCreatedLegacyDir(ws, legacyRoot),
          onDisappear: () => {
            this.clearSqliteFingerprints(legacyRoot, LEGACY_SQLITE_DBS);
            for (const dbName of LEGACY_SQLITE_DBS) {
              if (this.isLegacyDbActive(ws, dbName)) {
                const cat = EVOLVE_FILE_CATEGORY_MAP[dbName];
                if (cat) this.schedule(ws, cat, { deferPastCooldown: true });
              }
            }
          },
        });
      }

      if (!top || top === 'wiki') {
        this.reconcileDirectorySlot('wiki', wikiRoot, {
          attach: () => this.attachWikiWatcher(ws, wikiRoot),
          onAppearOrReplace: () => this.schedule(ws, '/api/v1/wiki/external'),
          onDisappear: () => this.schedule(ws, '/api/v1/wiki/external', { deferPastCooldown: true }),
        });
      }

      if (!top || top === '.codegraph') {
        this.reconcileDirectorySlot('codegraph', codegraphRoot, {
          attach: () => this.attachCodeGraphWatcher(ws, codegraphRoot, false),
          onAppearOrReplace: () => {
            if (this.hasSqliteDbChanged(codegraphRoot, 'codegraph.db')) {
              this.schedule(ws, '/api/v1/code/external', { deferPastCooldown: true });
            }
          },
          onDisappear: () => {
            this.clearSqliteFingerprints(codegraphRoot, CODEGRAPH_SQLITE_DBS);
            this.schedule(ws, '/api/v1/code/external', { deferPastCooldown: true });
          },
        });
      }
    });
  }

  private scanNewlyCreatedEvolveDir(ws: string, evolveRoot: string): void {
    const runsDir = join(evolveRoot, 'runs');
    if (isDirectory(runsDir)) {
      this.attachRunsWatcher(ws, runsDir);
      this.schedule(ws, '/api/v1/sessions/external');
    }
    const hookJobsDir = join(evolveRoot, 'hook-jobs');
    if (isDirectory(hookJobsDir)) {
      this.attachHookJobsWatcher(ws, hookJobsDir);
      this.schedule(ws, '/api/v1/hook-jobs/external');
    }
    for (const dbName of EVOLVE_SQLITE_DBS) {
      if (this.hasSqliteDbChanged(evolveRoot, dbName)) {
        const cat = EVOLVE_FILE_CATEGORY_MAP[dbName];
        if (cat) this.schedule(ws, cat, { deferPastCooldown: true });
      }
    }
    const remindersFile = join(evolveRoot, REMINDERS_FILENAME);
    if (this.hasPlainFileChanged(remindersFile)) {
      this.schedule(ws, '/api/v1/hook-jobs/external', { deferPastCooldown: true });
    }
  }

  private scanNewlyCreatedLegacyDir(ws: string, legacyRoot: string): void {
    for (const dbName of LEGACY_SQLITE_DBS) {
      if (!this.isLegacyDbActive(ws, dbName)) continue;
      if (this.hasSqliteDbChanged(legacyRoot, dbName)) {
        const cat = EVOLVE_FILE_CATEGORY_MAP[dbName];
        if (cat) this.schedule(ws, cat, { deferPastCooldown: true });
      }
    }
  }

  private attachEvolveWatcher(ws: string, evolveRoot: string, seedBaselines = true): void {
    const runsDir = join(evolveRoot, 'runs');
    const hookJobsDir = join(evolveRoot, 'hook-jobs');
    const remindersFile = join(evolveRoot, REMINDERS_FILENAME);
    if (seedBaselines && isDirectory(evolveRoot)) {
      this.seedSqliteFingerprints(evolveRoot, EVOLVE_SQLITE_DBS);
      this.seedPlainFileFingerprint(remindersFile);
    }
    this.createWatcher('evolve', evolveRoot, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      const top = rel ? rel.split('/')[0]!.toLowerCase() : null;

      if (!top || top === 'runs') {
        const hasActiveRuns = this.watchers.has('runs') || this.runsScanner !== null;
        const nextIdentity = getDirIdentity(runsDir);
        const currentIdentity = this.watchers.get('runs')?.identity ?? this.runsFallbackIdentity;
        if (!isDirectory(runsDir)) {
          if (hasActiveRuns) {
            this.detachSlot('runs');
            this.schedule(ws, '/api/v1/sessions/external', { deferPastCooldown: true });
          }
        } else if (!hasActiveRuns || (currentIdentity !== null && nextIdentity !== null && currentIdentity !== nextIdentity)) {
          this.detachSlot('runs');
          this.attachRunsWatcher(ws, runsDir);
          this.schedule(ws, '/api/v1/sessions/external');
        }
      }

      if (!top || top === 'hook-jobs') {
        this.reconcileDirectorySlot('hook-jobs', hookJobsDir, {
          attach: () => this.attachHookJobsWatcher(ws, hookJobsDir),
          onAppearOrReplace: () => this.schedule(ws, '/api/v1/hook-jobs/external'),
          onDisappear: () => this.schedule(ws, '/api/v1/hook-jobs/external', { deferPastCooldown: true }),
        });
      }

      if (!rel) {
        for (const dbName of EVOLVE_SQLITE_DBS) {
          if (this.hasSqliteDbChanged(evolveRoot, dbName)) {
            const cat = EVOLVE_FILE_CATEGORY_MAP[dbName];
            if (cat) this.schedule(ws, cat, { deferPastCooldown: true });
          }
        }
        if (this.hasPlainFileChanged(remindersFile)) {
          this.schedule(ws, '/api/v1/hook-jobs/external', { deferPastCooldown: true });
        }
        return;
      }

      const category = classifyEvolveWatchFile(rel);
      if (!category) return;
      if (rel.toLowerCase() === REMINDERS_FILENAME) {
        if (this.hasPlainFileChanged(remindersFile)) {
          this.schedule(ws, category, { deferPastCooldown: true });
        }
        return;
      }
      if (this.hasSqliteDbChanged(evolveRoot, rel)) {
        this.schedule(ws, category, { deferPastCooldown: true });
      }
    });
  }

  private attachLegacyEvolveWatcher(ws: string, legacyRoot: string, seedBaselines = true): void {
    if (seedBaselines && isDirectory(legacyRoot)) {
      this.seedSqliteFingerprints(legacyRoot, LEGACY_SQLITE_DBS);
    }
    this.createWatcher('legacy-evolve', legacyRoot, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (!rel) {
        for (const dbName of LEGACY_SQLITE_DBS) {
          if (!this.isLegacyDbActive(ws, dbName)) continue;
          if (this.hasSqliteDbChanged(legacyRoot, dbName)) {
            const cat = EVOLVE_FILE_CATEGORY_MAP[dbName];
            if (cat) this.schedule(ws, cat, { deferPastCooldown: true });
          }
        }
        return;
      }

      const category = classifyEvolveWatchFile(rel);
      if (!category) return;
      const dbName = sqliteBaseName(rel);
      if (!dbName || !LEGACY_SQLITE_DB_SET.has(dbName)) return;
      if (!this.isLegacyDbActive(ws, dbName)) return;
      if (this.hasSqliteDbChanged(legacyRoot, rel)) {
        this.schedule(ws, category, { deferPastCooldown: true });
      }
    });
  }

  private attachRunsWatcher(ws: string, runsDir: string): void {
    if (!isDirectory(runsDir)) return;
    const onRunsEvent = (filename: string | Buffer | null | undefined) => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (rel !== null && isIgnoredExternalWatchPath(rel)) return;
      this.schedule(ws, '/api/v1/sessions/external');
    };

    const recursiveOk = this.createWatcher('runs', runsDir, true, onRunsEvent);
    if (recursiveOk) {
      this.stopRunsFallbackPoll();
      return;
    }

    // Fallback for platforms where fs.watch({ recursive: true }) is unsupported.
    // Avoid attaching a redundant non-recursive watcher on `runsDir` alongside polling,
    // because reading child directories can update `atime` and self-trigger fs.watch.
    this.startRunsFallbackPoll(ws, runsDir);
  }

  private startRunsFallbackPoll(ws: string, runsDir: string): void {
    this.stopRunsFallbackPoll();
    const scanner = new AsyncIncrementalDirectoryScanner(runsDir, () => this.getCompletedSessionIds(ws));
    this.runsScanner = scanner;
    this.runsFallbackIdentity = getDirIdentity(runsDir);

    const tick = () => {
      if (!this.active || ws !== this.workspace || this.runsScanner !== scanner) {
        return;
      }
      void scanner.poll(this.fallbackScanBudget).then(outcome => {
        if (!this.active || ws !== this.workspace || this.runsScanner !== scanner) {
          return;
        }
        if (outcome === 'missing') {
          this.detachSlot('runs');
          this.schedule(ws, '/api/v1/sessions/external', { deferPastCooldown: true });
        } else if (outcome === 'changed') {
          this.schedule(ws, '/api/v1/sessions/external', { deferPastCooldown: true });
        }
      });
    };

    tick();
    this.runsPollTimer = setInterval(tick, this.fallbackPollMs);
    this.runsPollTimer.unref?.();
  }

  private attachHookJobsWatcher(ws: string, hookJobsDir: string): void {
    this.createWatcher('hook-jobs', hookJobsDir, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (rel !== null && isIgnoredExternalWatchPath(rel)) return;
      this.schedule(ws, '/api/v1/hook-jobs/external');
    });
  }

  private attachWikiWatcher(ws: string, wikiRoot: string): void {
    if (!isDirectory(wikiRoot)) return;
    const entriesDir = join(wikiRoot, 'entries');
    const onWikiEvent = (filename: string | Buffer | null | undefined) => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (rel !== null && isIgnoredExternalWatchPath(rel)) return;
      this.schedule(ws, '/api/v1/wiki/external');
    };

    const recursiveOk = this.createWatcher('wiki', wikiRoot, true, onWikiEvent);
    if (recursiveOk) return;

    // Fallback: watch wiki/ and wiki/entries/ non-recursively
    this.createWatcher('wiki', wikiRoot, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      const top = rel ? rel.split('/')[0]!.toLowerCase() : null;
      if (!top || top === 'entries') {
        this.reconcileDirectorySlot('wiki-entries', entriesDir, {
          attach: () => this.createWatcher('wiki-entries', entriesDir, false, onWikiEvent),
          onAppearOrReplace: () => this.schedule(ws, '/api/v1/wiki/external'),
          onDisappear: () => this.schedule(ws, '/api/v1/wiki/external', { deferPastCooldown: true }),
        });
      }
      onWikiEvent(filename);
    });
    if (isDirectory(entriesDir)) {
      this.createWatcher('wiki-entries', entriesDir, false, onWikiEvent);
    }
  }

  private attachCodeGraphWatcher(ws: string, codegraphRoot: string, seedBaselines = true): void {
    if (seedBaselines && isDirectory(codegraphRoot)) {
      this.seedSqliteFingerprints(codegraphRoot, CODEGRAPH_SQLITE_DBS);
    }
    this.createWatcher('codegraph', codegraphRoot, false, filename => {
      if (ws !== this.workspace) return;
      const rel = normalizeWatchPath(filename);
      if (!rel) {
        for (const dbName of CODEGRAPH_SQLITE_DBS) {
          if (this.hasSqliteDbChanged(codegraphRoot, dbName)) {
            this.schedule(ws, '/api/v1/code/external', { deferPastCooldown: true });
          }
        }
        return;
      }
      const category = classifyCodeGraphWatchFile(rel);
      if (category && this.hasSqliteDbChanged(codegraphRoot, rel)) {
        this.schedule(ws, category, { deferPastCooldown: true });
      }
    });
  }
}
