import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseDocument } from 'yaml';
import { InputError, requireText } from './common.js';
import { isWikiCategory, type WikiCategory } from './wiki-entry.js';
import { historicalWorkflowName, odysseyModes, orchestrationSteps, workflowName } from './workflow-names.js';

export interface ArtifactType {
  kind: string;
  schema: string;
  role: string;
  alias?: string;
}
export interface OutputSlot extends ArtifactType {
  path: string;
  required?: boolean;
}
export interface InputSlot extends ArtifactType {
  required?: boolean;
  accepts_negative_evidence?: boolean;
}
export interface WorkflowSkill {
  skill_id: string;
  commit: string;
  tree: string;
  package_path: string;
  entry: string;
  required_links: string[];
  consumes: InputSlot[];
  produces: OutputSlot[];
  gates: { entry: string[]; exit: string[] };
  wiki_categories?: WikiCategory[];
  search_profile?: { wiki?: string[]; memory?: string[] };
}

const internal = new Set(orchestrationSteps.map(workflowName));
const odyssey = new Map(odysseyModes.map(mode => ['ew-odyssey-' + mode, mode]));
export const commandNames = [
  ...internal, ...odyssey.keys(), 'ew-swarm', 'ew-impeccable',
];

export function workflowHash(bytes: Buffer | string) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

function git(root: string, ...args: string[]) {
  try {
    return execFileSync('git', args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw new InputError('Git could not read the workflow revision or path: ' + args.slice(1).join(' '), { cause: error });
  }
}

export function workflowHead(root: string) {
  return git(root, 'rev-parse', 'HEAD^{commit}').toString().trim();
}

export function workflowPath(value: string, extension?: string) {
  if (!value || /[\\:\u0000-\u001f*?[\]]/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..') ||
      (extension && !value.toLowerCase().endsWith(extension))) {
    throw new InputError('Invalid workflow path: ' + value);
  }
  return value;
}

function findTreeMember(root: string, commit: string, path: string) {
  workflowPath(path);
  const record = git(root, 'ls-tree', '-z', commit, '--', path).toString();
  if (!record) return;
  const match = /^(100644|100755|040000) (blob|tree) ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/.exec(record);
  if (!match || match[4] !== path) throw new InputError('Workflow path is unavailable or is not a regular entry: ' + path);
  return { type: match[2], object: match[3] };
}

function treeMember(root: string, commit: string, path: string) {
  const member = findTreeMember(root, commit, path);
  if (!member) throw new InputError('Workflow path is unavailable: ' + path);
  return member;
}

export function workflowBlob(root: string, commit: string, path: string) {
  const member = treeMember(root, commit, path);
  if (member.type !== 'blob') throw new InputError('Expected a regular workflow file: ' + path);
  return git(root, 'cat-file', 'blob', member.object);
}

export function workflowHeader(text: string): Record<string, unknown> {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.replace(/^\uFEFF/, ''));
  if (!header) return {};
  const doc = parseDocument(header[1], { strict: true, uniqueKeys: true });
  if (doc.errors.length > 0) {
    const detail = doc.errors[0].message.split('\n')[0];
    throw new InputError(`Invalid YAML frontmatter: ${detail}`, { cause: doc.errors[0] });
  }
  return workflowRecord(doc.toJS(), 'YAML frontmatter');
}

export function workflowRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Invalid ' + label);
  return value as Record<string, unknown>;
}

export function workflowStrings(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new InputError(label + ' must be an array');
  return value.map(item => requireText(item, label));
}

export function workflowMeta(value: unknown): ArtifactType {
  const item = workflowRecord(value, 'artifact metadata');
  return {
    kind: requireText(item.kind, 'artifact kind'), schema: requireText(item.schema, 'artifact schema'),
    role: requireText(item.role, 'artifact role'),
    ...(item.alias === undefined ? {} : { alias: requireText(item.alias, 'artifact alias') }),
  };
}

function linkPath(from: string, destination: string) {
  const path = decodeURI(destination.split('#', 1)[0]);
  if (!path || path.startsWith('/') || /[\\:]/.test(path)) throw new InputError('Use a package-relative Markdown link');
  return workflowPath(posix.join(posix.dirname(from), path), '.md');
}

export function readWorkflowMarkdown(root: string, skill: WorkflowSkill, path: string) {
  const bytes = workflowBlob(root, skill.commit, skill.package_path + '/' + workflowPath(path, '.md'));
  return { path, markdown: bytes.toString('utf8'), sha256: workflowHash(bytes) };
}

export function readWorkflowLink(root: string, skill: WorkflowSkill, from: string, destination: string) {
  const source = readWorkflowMarkdown(root, skill, from);
  const links = [...source.markdown.matchAll(/\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)/g)]
    .map(match => match[1].replace(/^<|>$/g, ''));
  if (!links.includes(destination)) throw new InputError('Select a declared Markdown link from ' + from);
  return readWorkflowMarkdown(root, skill, linkPath(from, destination));
}

// 通用根目录、Evolve 隔离目录与跨宿主标准 .agents/skills 优先，兼容 .omp/skills、各宿主及原生插件 Skill 目录。
export const projectSkillRoots = [
  'skills',
  '.evolve/skills',
  '.agents/skills',
  '.omp/skills',
  '.codex/skills',
  '.claude/skills',
  '.agents/plugins/self-evolving-workflow/skills',
  '.codex/plugins/self-evolving-workflow/skills',
  '.claude/plugins/self-evolving-workflow/skills',
] as const;

export type ProjectSkillRoot = typeof projectSkillRoots[number];

export function projectSkillRootOf(path: string): ProjectSkillRoot | undefined {
  return projectSkillRoots.find(skillRoot => path.startsWith(skillRoot + '/'));
}

export function isProjectSkillPath(path: string) {
  return projectSkillRoots.some(skillRoot => path.startsWith(skillRoot + '/'));
}

export function isProjectSkillEntry(path: string) {
  return projectSkillRoots.some(skillRoot => {
    const prefix = skillRoot + '/';
    if (!path.startsWith(prefix) || !path.endsWith('/SKILL.md')) return false;
    const packagePath = path.slice(prefix.length, -'/SKILL.md'.length);
    return packagePath.length > 0 && !packagePath.startsWith('/');
  });
}

export function projectSkillPackageKey(path: string) {
  for (const skillRoot of projectSkillRoots) {
    const prefix = skillRoot + '/';
    if (!path.startsWith(prefix)) continue;
    const name = path.slice(prefix.length).split('/')[0];
    return name ? `${skillRoot}/${name}` : undefined;
  }
  return undefined;
}

export function findProjectSkillAsset(files: readonly { path: string }[], packageName: string, relativePath: string) {
  const suffix = '/' + packageName + '/' + relativePath;
  for (const skillRoot of projectSkillRoots) {
    const path = skillRoot + suffix;
    if (files.some(file => file.path === path)) return path;
  }
  return undefined;
}

function readPackageTree(root: string, treeOid: string): Map<string, { type: string; object: string }> {
  const raw = git(root, 'ls-tree', '-r', '-z', treeOid).toString('utf8');
  const members = new Map<string, { type: string; object: string }>();
  for (const record of raw.split('\0').filter(Boolean)) {
    const match = /^(100644|100755|040000) (blob|tree) ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/.exec(record);
    if (match) members.set(match[4], { type: match[2], object: match[3] });
  }
  return members;
}

function readBlobsBatch(root: string, oids: string[]): Map<string, Buffer> {
  const unique = [...new Set(oids)];
  const map = new Map<string, Buffer>();
  if (!unique.length) return map;
  const raw = execFileSync('git', ['cat-file', '--batch'], {
    cwd: root, input: unique.join('\n') + '\n', windowsHide: true,
    maxBuffer: 128 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let offset = 0;
  for (const oid of unique) {
    const nl = raw.indexOf(0x0a, offset);
    if (nl < 0) throw new InputError('Git could not read workflow blob: ' + oid);
    const header = raw.subarray(offset, nl).toString('utf8');
    const match = /^[a-f0-9]+ blob (\d+)$/.exec(header);
    if (!match) throw new InputError('Workflow object is not a regular blob: ' + header);
    const size = Number(match[1]);
    const start = nl + 1;
    const end = start + size;
    if (end > raw.length) throw new InputError('Git workflow blob output truncated: ' + oid);
    map.set(oid, Buffer.from(raw.subarray(start, end)));
    offset = end + 1;
  }
  return map;
}

export function findWorkflowPackageTree(
  root: string,
  commit: string,
  packageName: string,
  isStep: boolean,
  legacy = false,
) {
  const suffix = isStep
    ? (legacy ? 'maestro/steps/' : 'ew-orchestrate/steps/') + packageName
    : packageName;
  const candidates = projectSkillRoots.map(skillRoot => workflowPath(`${skillRoot}/${suffix}`));
  const raw = git(root, 'ls-tree', '-z', commit, '--', ...candidates).toString('utf8');
  if (!raw) return undefined;
  const found = new Map<string, { type: string; object: string }>();
  for (const record of raw.split('\0').filter(Boolean)) {
    const match = /^(100644|100755|040000) (blob|tree) ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/.exec(record);
    if (!match) throw new InputError('Workflow path is unavailable or is not a regular entry: ' + record);
    found.set(match[4], { type: match[2], object: match[3] });
  }
  for (const packagePath of candidates) {
    const tree = found.get(packagePath);
    if (tree?.type === 'tree') return { packagePath, tree };
  }
  return undefined;
}

function parseProfileTags(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const items = [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim()))];
    return items.length ? items : undefined;
  }
  if (typeof value === 'string' && value.trim() && value.trim() !== 'optional') {
    return [value.trim()];
  }
  return undefined;
}

interface BoundSkillContext {
  skill: WorkflowSkill;
  entryText: string;
  header: Record<string, unknown>;
  modeHeader?: Record<string, unknown>;
  treeMembers: Map<string, { type: string; object: string }>;
  blobCache: Map<string, Buffer>;
}

function bindWorkflowSkillInternal(root: string, command: string, commit: string): BoundSkillContext {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(command) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
    throw new InputError('Invalid Skill command or Git commit');
  }
  const name = workflowName(command);
  const mode = odyssey.get(name);
  const expectedId = mode ? 'ew-odyssey' : name;
  const isStep = internal.has(name);
  let matched = findWorkflowPackageTree(root, commit, isStep ? name : expectedId, isStep);
  const oldName = historicalWorkflowName(expectedId);
  if (!matched && oldName) {
    matched = findWorkflowPackageTree(root, commit, oldName, isStep, true);
  }
  if (!matched) {
    const fallbackPath = isStep ? 'skills/ew-orchestrate/steps/' + name : 'skills/' + expectedId;
    throw new InputError('Workflow package is unavailable: ' + fallbackPath);
  }
  const { packagePath, tree } = matched;
  const entry = 'SKILL.md';
  const treeMembers = readPackageTree(root, tree.object);
  const requireBlobOid = (relPath: string): string => {
    const normalized = workflowPath(relPath);
    const member = treeMembers.get(normalized);
    if (!member) {
      // 回退到精确路径检查，确保非法条目（如符号链接）抛出一致错误。
      const exact = treeMember(root, commit, packagePath + '/' + normalized);
      if (exact.type !== 'blob') throw new InputError('Expected a regular workflow file: ' + packagePath + '/' + normalized);
      return exact.object;
    }
    if (member.type !== 'blob') throw new InputError('Expected a regular workflow file: ' + packagePath + '/' + normalized);
    return member.object;
  };
  const preparation = mode ? 'references/prepare/odyssey-' + mode + '.md' : undefined;
  const entryOid = requireBlobOid(entry);
  const prepOid = preparation ? requireBlobOid(preparation) : undefined;
  const blobCache = readBlobsBatch(root, prepOid ? [entryOid, prepOid] : [entryOid]);
  const entryText = blobCache.get(entryOid)!.toString('utf8');
  const header = workflowHeader(entryText);
  const skillId = requireText(header.name, 'Skill name');
  if (workflowName(skillId) !== expectedId) throw new InputError('Skill name does not match ' + name);
  const modeHeader = prepOid ? workflowHeader(blobCache.get(prepOid)!.toString('utf8')) : undefined;
  const contract = workflowRecord(modeHeader?.contract ?? header.contract ?? {}, 'Skill contract');
  const links = preparation ? [preparation, ...workflowStrings(modeHeader?.required_links ?? [], 'required_links')]
    : workflowStrings(header.required_links ?? [], 'required_links');
  const gates = workflowRecord(contract.gates ?? {}, 'Skill gates');
  const consumes = Array.isArray(contract.consumes) ? contract.consumes.map(value => ({
    ...workflowMeta(value), required: value.required === true, accepts_negative_evidence: value.accepts_negative_evidence === true,
  })) : [];
  const produces = Array.isArray(contract.produces) ? contract.produces.map(value => ({
    ...workflowMeta(value), path: workflowPath(requireText(value.path, 'output path')), required: value.required === true,
  })) : [];
  if (produces.some(item => !item.path.startsWith('outputs/'))) throw new InputError('Skill output slots belong under outputs/');
  const rawCategories = parseProfileTags(modeHeader?.wiki_categories ?? header.wiki_categories)?.filter(isWikiCategory);
  const rawProfile = modeHeader?.search_profile ?? header.search_profile;
  const profileObj = rawProfile && typeof rawProfile === 'object' && !Array.isArray(rawProfile)
    ? rawProfile as Record<string, unknown>
    : undefined;
  const wikiProfile = parseProfileTags(profileObj?.wiki);
  const memoryProfile = parseProfileTags(profileObj?.memory);
  const searchProfile = wikiProfile?.length || memoryProfile?.length
    ? { ...(wikiProfile?.length ? { wiki: wikiProfile } : {}), ...(memoryProfile?.length ? { memory: memoryProfile } : {}) }
    : undefined;
  const skill: WorkflowSkill = {
    skill_id: skillId, commit, tree: tree.object, package_path: packagePath, entry,
    required_links: [entry, ...links.map(link => linkPath(entry, link))],
    consumes, produces, gates: { entry: workflowStrings(gates.entry ?? [], 'entry gates'), exit: workflowStrings(gates.exit ?? [], 'exit gates') },
    ...(rawCategories?.length ? { wiki_categories: rawCategories } : {}),
    ...(searchProfile ? { search_profile: searchProfile } : {}),
  };
  if (links.length) {
    const declared = new Set([...entryText.matchAll(/\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)/g)]
      .map(match => match[1].replace(/^<|>$/g, '')));
    for (const link of links) {
      if (!declared.has(link)) throw new InputError('Select a declared Markdown link from ' + entry);
      requireBlobOid(linkPath(entry, link));
    }
  }
  return { skill, entryText, header, modeHeader, treeMembers, blobCache };
}

export function bindWorkflowSkill(root: string, command: string, commit = workflowHead(root)): WorkflowSkill {
  return bindWorkflowSkillInternal(root, command, commit).skill;
}

function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function hasHeadingFragment(markdown: string, fragment: string): boolean {
  const decoded = decodeURIComponent(fragment).trim().toLowerCase();
  const targetSlug = headingSlug(decoded);
  for (const match of markdown.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const rawHeading = match[1].trim().toLowerCase();
    if (rawHeading === decoded || headingSlug(rawHeading) === targetSlug) return true;
  }
  return false;
}

function resolvePackageMarkdownLink(
  root: string,
  skill: WorkflowSkill,
  from: string,
  destination: string,
): { path: string; fragment?: string } {
  const hashIdx = destination.indexOf('#');
  const rawPath = hashIdx >= 0 ? destination.slice(0, hashIdx) : destination;
  const fragment = hashIdx >= 0 ? destination.slice(hashIdx + 1) : undefined;
  const path = linkPath(from, rawPath);
  readWorkflowMarkdown(root, skill, path);
  return { path, ...(fragment ? { fragment } : {}) };
}

export function discoverWorkflowCommands(root: string, commit = workflowHead(root)): string[] {
  const discovered = new Set<string>();
  const raw = git(root, 'ls-tree', '-r', '--name-only', '-z', commit, '--', ...projectSkillRoots).toString('utf8');
  if (raw) {
    for (const file of raw.split('\0')) {
      if (!file.endsWith('/SKILL.md')) continue;
      const skillRoot = projectSkillRoots.find(candidate => file.startsWith(candidate + '/'));
      if (!skillRoot) continue;
      const rel = file.slice(skillRoot.length + 1, -'/SKILL.md'.length);
      if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(rel)) {
        discovered.add(rel);
        if (rel === 'ew-odyssey') {
          for (const mode of odysseyModes) discovered.add(`ew-odyssey-${mode}`);
        }
      } else if (/^ew-orchestrate\/steps\/([a-z0-9]+(?:-[a-z0-9]+)*)$/i.test(rel)) {
        const step = rel.split('/').at(-1)!;
        discovered.add(step);
      }
    }
  }
  return [...discovered].sort();
}

export function validateWorkflowSkill(root: string, command: string, commit = workflowHead(root)) {
  let bound: BoundSkillContext;
  try {
    bound = bindWorkflowSkillInternal(root, command, commit);
  } catch (error) {
    const normalized = workflowName(command);
    if (error instanceof InputError && /Workflow package is unavailable/.test(error.message)) {
      const diskCandidates = [
        join(root, 'skills', normalized, 'SKILL.md'),
        join(root, 'skills', 'ew-orchestrate', 'steps', normalized, 'SKILL.md'),
      ];
      if (diskCandidates.some(path => existsSync(path))) {
        throw new InputError(`${error.message} (uncommitted changes exist on disk; commit before running skill validate)`);
      }
    }
    throw error;
  }
  const { skill, entryText, header, modeHeader, treeMembers, blobCache } = bound;
  const description = requireText(header.description, 'Skill description');
  if (header['session-mode'] !== undefined && header['session-mode'] !== 'none' && header['session-mode'] !== 'run') {
    throw new InputError(`Invalid session-mode in ${skill.skill_id}: ${String(header['session-mode'])}`);
  }
  if (header['session-mode'] === 'run' && !(modeHeader?.contract ?? header.contract)) {
    throw new InputError(`Stateful Skill (session-mode: run) requires a contract: ${skill.skill_id}`);
  }
  if (header.version !== undefined) {
    const ver = String(header.version).trim();
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ver)) {
      throw new InputError(`Invalid semver version in ${skill.skill_id}: ${ver}`);
    }
  }
  // 校验 required_links 与入口正文中相对 Markdown 链接及其 #heading 锚点。
  const rawLinks = Array.isArray(modeHeader?.required_links ?? header.required_links)
    ? (modeHeader?.required_links ?? header.required_links) as unknown[]
    : [];
  const resolvedLinks: Array<{ path: string; fragment?: string; oid: string }> = [];
  const checkDestination = (dest: string) => {
    const hashIdx = dest.indexOf('#');
    const rawPath = hashIdx >= 0 ? dest.slice(0, hashIdx) : dest;
    const fragment = hashIdx >= 0 ? dest.slice(hashIdx + 1) : undefined;
    const path = linkPath(skill.entry, rawPath);
    const member = treeMembers.get(path);
    if (!member) {
      const exact = treeMember(root, commit, `${skill.package_path}/${path}`);
      if (exact.type !== 'blob') throw new InputError(`Expected a regular workflow file: ${skill.package_path}/${path}`);
      resolvedLinks.push({ path, fragment, oid: exact.object });
      return;
    }
    if (member.type !== 'blob') throw new InputError(`Expected a regular workflow file: ${skill.package_path}/${path}`);
    resolvedLinks.push({ path, fragment, oid: member.object });
  };
  for (const item of rawLinks) {
    if (typeof item === 'string') checkDestination(item);
  }
  for (const match of entryText.matchAll(/\[[^\]]*\]\(\s*(<[^>]+>|[^\s)]+)/g)) {
    const dest = match[1].replace(/^<|>$/g, '');
    if (!dest || dest.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(dest)) continue;
    checkDestination(dest);
  }
  const openaiMember = treeMembers.get('agents/openai.yaml');
  const oidsToFetch = [
    ...resolvedLinks.filter(item => item.fragment && !blobCache.has(item.oid)).map(item => item.oid),
    ...(openaiMember?.type === 'blob' && !blobCache.has(openaiMember.object) ? [openaiMember.object] : []),
  ];
  if (oidsToFetch.length) {
    for (const [oid, buf] of readBlobsBatch(root, oidsToFetch)) blobCache.set(oid, buf);
  }
  for (const { path, fragment, oid } of resolvedLinks) {
    if (fragment) {
      const markdown = blobCache.get(oid)!.toString('utf8');
      if (!hasHeadingFragment(markdown, fragment)) {
        throw new InputError(`Missing Markdown heading #${fragment} in ${path}`);
      }
    }
  }
  // 校验宿主调用对等性（disable-model-invocation 与 agents/openai.yaml）。
  if (openaiMember?.type === 'blob') {
    const openaiDoc = parseDocument(blobCache.get(openaiMember.object)!.toString('utf8'), {
      strict: true, uniqueKeys: true,
    });
    if (openaiDoc.errors.length) {
      throw new InputError(`Invalid agents/openai.yaml in ${skill.skill_id}: ${openaiDoc.errors[0].message.split('\n')[0]}`);
    }
    const openaiJs = openaiDoc.toJS() as { policy?: { allow_implicit_invocation?: unknown } } | null;
    const disabledInSkill = header['disable-model-invocation'] === true;
    const disabledInOpenAi = openaiJs?.policy?.allow_implicit_invocation === false;
    if (disabledInSkill !== disabledInOpenAi) {
      throw new InputError(
        `Invocation parity mismatch in ${skill.skill_id}: disable-model-invocation (${disabledInSkill}) vs agents/openai.yaml allow_implicit_invocation=false (${disabledInOpenAi})`,
      );
    }
  }
  // 校验 <!-- evolve:learning:... --> 块配对与数量统计。
  const starts = [...entryText.matchAll(/<!-- evolve:learning:([a-f0-9]{20}) -->/g)].length;
  const ends = [...entryText.matchAll(/<!-- \/evolve:learning -->/g)].length;
  if (starts !== ends) {
    throw new InputError(`Unbalanced learning markers in ${skill.skill_id}: ${starts} start vs ${ends} end`);
  }
  return {
    ...skill,
    description,
    session_mode: (header['session-mode'] as string | undefined) ?? 'unspecified',
    disable_model_invocation: header['disable-model-invocation'] === true,
    ...(header.version !== undefined ? { version: String(header.version) } : {}),
    validated: true,
  };
}
