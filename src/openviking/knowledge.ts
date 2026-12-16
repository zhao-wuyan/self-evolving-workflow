import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, type rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { InputError, removeTempPath, renameWithRetry, type RenameRetryOptions } from '../common.js';
import { MemoryStore, defaultMemoryDbPath } from '../memory.js';
import { exactMemoryValues } from '../memory-evidence.js';
import { applyWikiChange, listWikiChanges, proposeWikiSnapshot } from '../wiki-change.js';
import { Wiki, readWikiPages } from '../wiki.js';
import { replaceJson } from './config.js';
import { downloadAsset, manifestBytes, runBounded, sha256, stableJson, validateManifest } from './assets.js';
import type { OpenVikingClient } from './client.js';
import type { AssetFile, OpenVikingProject, ProjectManifest, SharedMemory, WikiApproval } from './types.js';

interface Share { operation: 'share'; version: number; content_sha256: string; metadata: SharedMemory['metadata'] }
export type MemorySelection = Share | { operation: 'unshare' };
type Selection = MemorySelection;
interface SelectionFile { schema_version: 'openviking-memory-selection/1.0'; changes: Record<string, Selection> }
export interface WikiPublicationChanges { [entry: string]: { change_id: string; result_sha256: string } }
interface WikiPublication { schema_version: 'openviking-local-publication/1.0'; changes: WikiPublicationChanges }

export function fileRecord(path: string, body: Buffer, mode: AssetFile['mode'] = '100644'): AssetFile {
  return { path, mode, size: body.length, sha256: sha256(body) };
}
export function selectMemory(root: string, id: string, operation: 'share' | 'unshare') {
  const path = join(root, '.agent-memory', 'openviking', 'share.json');
  const raw = existsSync(path) ? readFileSync(path) : undefined;
  const selection: SelectionFile = raw ? JSON.parse(raw.toString('utf8')) : { schema_version: 'openviking-memory-selection/1.0', changes: {} };
  if (selection.schema_version !== 'openviking-memory-selection/1.0') throw new InputError('OPENVIKING_MEMORY_SELECTION_INVALID');
  if (operation === 'unshare') selection.changes[id] = { operation };
  else {
    const store = new MemoryStore(defaultMemoryDbPath(root));
    try {
      const record = store.get(id, { trackUsage: false });
      if (!record) throw new InputError('Memory not found');
      const { id: _id, content, cooldownUntil: _cooldownUntil, tierUpdatedAt: _tierUpdatedAt, ...metadata } = record;
      metadata.exactValues = [...new Set([...(metadata.exactValues ?? []), ...exactMemoryValues(content)])].sort();
      selection.changes[id] = { operation, version: record.version, content_sha256: sha256(content), metadata };
    } finally { store.close(); }
  }
  replaceJson(path, raw, selection);
  return { origin_id: id, selection: selection.changes[id], publication: 'pending' };
}

export function sourceWikiHashes(root: string) {
  return Object.fromEntries(readWikiPages(root, true).map(page => [page.id, sha256(readFileSync(join(root, page.path)))]));
}

interface WikiApprovalEdge { before: string | null; after: string }
interface WikiHistoryEdge extends WikiApprovalEdge { state: 'pending' | 'applying' | 'applied' }

// 仅在追溯审批基线时忽略检出造成的换行差异，文件和审批凭证仍按原始字节校验。
function baselineText(content: string) {
  return content.replaceAll('\r\n', '\n');
}

export function checkBaseline(
  root: string, entry: string, remote: WikiApproval | undefined, approval: WikiApprovalEdge,
  changes?: readonly WikiHistoryEdge[],
) {
  if (!remote) return;
  // validateManifest 已核对远端审批的 after 与文件 SHA-256。
  const { after }: WikiApprovalEdge = JSON.parse(remote.payload_json);
  const baseline = baselineText(after);
  if (baseline === baselineText(approval.after)) return;
  const pending = approval.before === null ? [] : [baselineText(approval.before)];
  if (pending[0] === baseline) return;

  // 只沿已应用的变更回溯；同一正文可能由多条审批路径产生。
  const parents = new Map<string, string[]>();
  for (const change of changes ?? listWikiChanges(new Wiki(root), { entry })) {
    if (change.state !== 'applied' || change.before === null) continue;
    const result = baselineText(change.after);
    const previous = parents.get(result) ?? [];
    previous.push(baselineText(change.before));
    parents.set(result, previous);
  }
  while (pending.length) {
    const result = pending.pop()!;
    if (result === baseline) return;
    const previous = parents.get(result);
    if (!previous) continue;
    parents.delete(result);
    pending.push(...previous);
  }
  throw new InputError('OPENVIKING_PUBLICATION_CONFLICT: ' + entry + '; review the remote Wiki and approve changes from its current baseline');
}

export function exportWiki(root: string, base?: ProjectManifest, initial?: Record<string, string>, selection?: readonly string[]) {
  const wiki = new Wiki(root);
  const path = join(root, '.agent-memory', 'openviking', 'published-wiki.json');
  const publication: WikiPublication = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8'))
    : { schema_version: 'openviking-local-publication/1.0', changes: {} };
  const entries = new Map((base?.wiki ?? []).map(item => [item.entry, item]));
  const bodies = new Map<string, Buffer>();
  const consumed: WikiPublication['changes'] = {};
  const localOnly: string[] = [];
  for (const page of readWikiPages(root, true)) {
    if (selection && !selection.includes(page.id)) continue;
    const bytes = readFileSync(join(root, page.path));
    const content = bytes.toString('utf8');
    const hash = sha256(bytes);
    const changes = listWikiChanges(wiki, { entry: page.id });
    const applied = changes.findLast(change => change.state === 'applied' && change.after === content);
    // 首次发布只纳入已审批的条目；本地迁移并不授权上传。
    if (selection && !applied) throw new InputError('OPENVIKING_WIKI_UNAPPROVED: ' + page.id);
    if (!base && !applied) {
      localOnly.push(page.id);
      continue;
    }
    const original = entries.get(page.id);
    const originalFile = base?.files.find(item => item.path === original?.path);
    if (applied && originalFile?.sha256 === hash && original?.approval.id === applied.id) {
      consumed[page.id] = { change_id: applied.id, result_sha256: hash }; continue;
    }
    if (base && initial?.[page.id] === hash && (!applied || publication.changes[page.id]?.change_id === applied.id)) continue;
    if (!applied || base && initial?.[page.id] !== hash && publication.changes[page.id]?.change_id === applied.id) {
      throw new InputError('OPENVIKING_WIKI_UNAPPROVED: ' + page.id);
    }
    const payload = { operation: applied.operation, entry: applied.entry, before: applied.before, after: applied.after, sources: applied.sources,
      ...(applied.candidate ? { candidate: applied.candidate } : {}), ...(applied.review ? { review: applied.review } : {}) };
    const payload_json = JSON.stringify(payload);
    if (sha256(payload_json) !== applied.id) throw new InputError('OPENVIKING_WIKI_UNAPPROVED');
    checkBaseline(root, page.id, original?.approval, applied, changes);
    const approval: WikiApproval = { id: applied.id, payload_json };
    entries.set(page.id, { entry: page.id, path: page.path, approval }); bodies.set(page.path, bytes);
    consumed[page.id] = { change_id: applied.id, result_sha256: hash };
  }
  if (base && initial) {
    for (const entry of Object.keys(initial)) {
      if (!existsSync(join(root, 'wiki', entry + '.md'))) throw new InputError('OPENVIKING_WIKI_UNAPPROVED: use retire, not physical deletion');
    }
  }
  return { wiki: [...entries.values()], bodies, consumed, localOnly };
}
export function exportMemory(root: string, base?: ProjectManifest) {
  const path = join(root, '.agent-memory', 'openviking', 'share.json');
  const raw = existsSync(path) ? readFileSync(path) : undefined;
  const selection: SelectionFile = raw ? JSON.parse(raw.toString('utf8')) : { schema_version: 'openviking-memory-selection/1.0', changes: {} };
  if (selection.schema_version !== 'openviking-memory-selection/1.0') throw new InputError('OPENVIKING_MEMORY_SELECTION_INVALID');
  const memory = new Map((base?.memory ?? []).map(item => [item.origin_id, item]));
  const bodies = new Map<string, Buffer>();
  if (Object.keys(selection.changes).length) {
    const store = new MemoryStore(defaultMemoryDbPath(root));
    try {
      for (const [id, choice] of Object.entries(selection.changes)) {
        if (choice.operation === 'unshare') { memory.delete(id); continue; }
        const record = store.get(id, { trackUsage: false });
        if (!record || record.version !== choice.version || sha256(record.content) !== choice.content_sha256) {
          throw new InputError('OPENVIKING_MEMORY_APPROVAL_CHANGED');
        }
        const { id: _id, content, cooldownUntil: _cooldownUntil, tierUpdatedAt: _tierUpdatedAt, ...metadata } = record;
        metadata.exactValues = [...new Set([...(metadata.exactValues ?? []), ...exactMemoryValues(content)])].sort();
        if (stableJson(metadata) !== stableJson(choice.metadata)) throw new InputError('OPENVIKING_MEMORY_APPROVAL_CHANGED');
        const path = `memory/${sha256(id)}.md`;
        memory.set(id, { origin_id: id, path, metadata }); bodies.set(path, Buffer.from(content));
      }
    } finally { store.close(); }
  }
  return { memory: [...memory.values()], bodies, consumed: selection.changes };
}
export function acknowledgeKnowledge(root: string, wiki: WikiPublication['changes'], memory: Record<string, Selection>) {
  const folder = join(root, '.agent-memory', 'openviking');
  const wikiPath = join(folder, 'published-wiki.json');
  const raw = existsSync(wikiPath) ? readFileSync(wikiPath) : undefined;
  const previous: WikiPublication = raw ? JSON.parse(raw.toString('utf8')) : { schema_version: 'openviking-local-publication/1.0', changes: {} };
  replaceJson(wikiPath, raw, { ...previous, changes: { ...previous.changes, ...wiki } });
  const path = join(folder, 'share.json');
  if (!Object.keys(memory).length || !existsSync(path)) return;
  const shareRaw = readFileSync(path);
  const selection: SelectionFile = JSON.parse(shareRaw.toString('utf8'));
  for (const [id, consumed] of Object.entries(memory)) {
    if (stableJson(selection.changes[id]) === stableJson(consumed)) delete selection.changes[id];
  }
  replaceJson(path, shareRaw, selection);
}

export interface CacheReleaseOptions {
  renameOptions?: RenameRetryOptions;
  rm?: typeof rmSync;
}

export async function cacheRelease(
  root: string,
  client: OpenVikingClient,
  project: OpenVikingProject,
  release: string,
  manifest: ProjectManifest,
  scope: 'all' | 'wiki' = 'all',
  options: CacheReleaseOptions = {},
) {
  validateManifest(manifest, project);
  if (sha256(manifestBytes(manifest)) !== release) throw new InputError('OPENVIKING_MANIFEST_HASH_MISMATCH');
  const folder = join(root, '.agent-memory', 'openviking', scope === 'all' ? 'releases' : 'wiki-releases');
  const target = join(folder, release);
  const verify = () => {
    if (!readFileSync(join(target, 'manifest.json')).equals(manifestBytes(manifest))) throw new InputError('OPENVIKING_CACHE_CHANGED');
    for (const file of manifest.files.filter(file => scope === 'all' ? !file.path.startsWith('memory/') : file.path.startsWith('wiki/'))) {
      const body = readFileSync(join(target, 'assets', file.path));
      if (body.length !== file.size || sha256(body) !== file.sha256) throw new InputError('OPENVIKING_CACHE_CHANGED');
    }
    for (const entry of manifest.wiki) {
      const body = readFileSync(join(target, 'wiki', entry.path));
      if (sha256(body) !== manifest.files.find(file => file.path === entry.path)!.sha256) throw new InputError('OPENVIKING_CACHE_CHANGED');
    }
  };
  if (existsSync(target)) { verify(); return target; }
  mkdirSync(folder, { recursive: true });
  const temporary = mkdtempSync(join(folder, '.release-'));
  let failed = false;
  try {
    const filesToCache = manifest.files.filter(file => scope === 'all' ? !file.path.startsWith('memory/') : file.path.startsWith('wiki/'));
    const downloaded = new Array<Buffer>(filesToCache.length);
    await runBounded(filesToCache, 8, async (file, index) => {
      downloaded[index] = await downloadAsset(client, project, file);
    });
    for (let i = 0; i < filesToCache.length; i++) {
      const path = join(temporary, 'assets', filesToCache[i].path);
      mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, downloaded[i], { flag: 'wx' });
    }
    const wikiRoot = join(temporary, 'wiki');
    mkdirSync(join(wikiRoot, 'wiki'), { recursive: true });
    const wiki = new Wiki(wikiRoot);
    for (const entry of manifest.wiki) {
      const bytes = readFileSync(join(temporary, 'assets', entry.path));
      if (!Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new InputError('OPENVIKING_WIKI_INVALID_UTF8');
      const proposal = proposeWikiSnapshot(wiki, { entry: entry.entry, content: bytes.toString('utf8'), approval: entry.approval },
        [`${project.root_uri}/releases/${release}/manifest.json`, `sha256:${release}`]);
      applyWikiChange(wiki, proposal.id);
    }
    wiki.build();
    writeFileSync(join(temporary, 'manifest.json'), manifestBytes(manifest));
    try { renameWithRetry(temporary, target, options.renameOptions); }
    catch (error) { if (!existsSync(target)) throw error; verify(); }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    removeTempPath(temporary, { recursive: true, ignoreErrors: failed, rm: options.rm });
  }
  return target;
}
