import { existsSync } from 'node:fs';
import { componentRoutes, resolveComponentRoute } from './component-routing.js';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  cliWikiContext, commandFlags, initTraceTracker, numberOption, resolveHookRoot,
  type KnowledgeCliEnv, type KnowledgeScope,
} from './cli/context.js';
import { handleHistoryCommand } from './cli/history-ops.js';
import { handleKbCommand } from './cli/kb-ops.js';
import { handleCodeCommand, handleUnifiedSearchCommand } from './cli/search-code.js';
import { handleSkillEvolveOrReviewCommand } from './cli/skill-evolve-ops.js';
import { kbHelp, knowledgeHelp, knowledgeOptions, searchHelp } from './cli/options.js';
import { evolveDir, InputError } from './common.js';
import { KnowledgeStore, type KnowledgeFilters, type KnowledgeLayer } from './kb.js';
import { openKnowledgeSources, type KnowledgeSources } from './knowledge-sources.js';
import { readMemoryHookInput } from './memory-hook-jobs.js';
import { defaultMemoryDbPath, MemoryStore } from './memory.js';
import { createModelClient } from './model-client.js';
import { readProject } from './openviking/config.js';
import { appendRemoteReads } from './openviking/evidence.js';
import { FrozenMemoryReader } from './openviking/frozen.js';
import { parseRemoteMemoryId } from './openviking/memory.js';
import { createOpenVikingSyncTracker, withOpenVikingSync, type OpenVikingSyncTracker } from './openviking/publication-hint.js';
import type { OutputFormat } from './search-format.js';
import { Wiki } from './wiki.js';

export { knowledgeHelp, knowledgeOptions };

export async function runKnowledgeCli(argv: string[], invocation: 'evolve' = 'evolve'): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: knowledgeOptions, allowPositionals: true });
  const [command, action, ...args] = positionals;
  if (command && !['kb', 'search', 'code', 'history', 'session', 'skill'].includes(command)) {
    throw new InputError('Unknown command: ' + command);
  }
  if (values.help || !command) {
    if (command === 'kb') {
      process.stdout.write(kbHelp(invocation, Boolean(values.all || values.verbose)));
    } else if (command === 'search') {
      process.stdout.write(searchHelp(invocation));
    } else {
      process.stdout.write(knowledgeHelp(invocation));
    }
    return;
  }
  const format = (values.format ?? 'json') as OutputFormat;
  if (format !== 'json' && format !== 'compact') throw new InputError('format must be json or compact');
  if (values.json && values.format === 'compact') throw new InputError('Use either --json or --format compact, not both');
  const verbose = Boolean(values.verbose);
  let openvikingSyncTracker: OpenVikingSyncTracker | undefined;
  let routedRoot: string | undefined;
  const print = (result: unknown, pretty = verbose): void => {
    const annotate = (item: unknown) => routedRoot && item && typeof item === 'object'
      ? { ...item, component_root: routedRoot } : item;
    const synced = withOpenVikingSync(result, openvikingSyncTracker);
    const output = Array.isArray(synced) ? synced.map(annotate) : annotate(synced);
    process.stdout.write(JSON.stringify(output, null, pretty ? 2 : 0) + '\n');
  };

  const isHookCommand = command === 'kb' && ['codex-hook', 'host-hook', 'session-start-hook'].includes(action ?? '');
  const hookInput: unknown = isHookCommand ? await readMemoryHookInput() : undefined;
  const rawRoot = isHookCommand && values['root-b64'] !== undefined
    ? Buffer.from(values['root-b64'], 'base64url').toString('utf8') : values.root ?? '.';
  let root = isHookCommand ? resolveHookRoot(rawRoot, hookInput) : resolve(rawRoot);
  if (!root) return print(action === 'host-hook' && values.host === 'agy' ? { decision: 'stop' } : {});

  if (command === 'code' && action === 'roots') {
    if (values.component !== undefined || values['component-context'] !== undefined) throw new InputError('code roots lists the host routes; omit --component');
    return print({ root, components: componentRoutes(root) });
  }
  if (values['component-context'] !== undefined && !values.component) throw new InputError('--component-context requires --component');
  if (values.component !== undefined) {
    const allowed = command === 'search' || command === 'code' ||
      (command === 'kb' && ['get', 'search', 'list'].includes(action ?? ''));
    if (!allowed || values.scope === 'global' || values.global || values.db !== undefined || values['wiki-root'] !== undefined) {
      throw new InputError('--component supports project search, code and kb get/search/list without storage overrides');
    }
    root = resolveComponentRoute(root, values.component, values['component-context']);
    routedRoot = root;
    process.stderr.write(`[evolve:component] ${values.component} -> ${root} (${values['component-context']})\n`);
  }

  const globalRoot = evolveDir(homedir());
  const explicitIsolation = values.db !== undefined || values['wiki-root'] !== undefined;
  const scope = (values.scope ?? (values.global ? 'global' : (values['no-global'] || explicitIsolation) ? 'project' : 'local')) as KnowledgeScope;
  if (scope !== 'project' && scope !== 'global' && scope !== 'local') throw new InputError('scope must be project, global or local');
  if (values.global && values.scope && values.scope !== 'global') throw new InputError('--global requires --scope global');
  if (values['no-global'] && (values.global || values.scope === 'global')) throw new InputError('--no-global cannot be combined with --global or --scope global');

  const writeScope = scope === 'global' ? 'global' : 'project';
  const writeRoot = writeScope === 'global' ? globalRoot : root;
  const frozen = process.env.EVOLVE_KNOWLEDGE_SNAPSHOT;
  const wiki = new Wiki(frozen ?? values['wiki-root'] ?? writeRoot);
  const modelClient = () => createModelClient(root);
  const contextValues = cliWikiContext(values as Record<string, unknown>, root);
  const limit = numberOption(values.limit, 'limit');
  const page = numberOption(values.page, 'page');
  const hop = numberOption(values.hop, 'hop');
  const kind = values.kind as KnowledgeCliEnv['kind'];
  if (kind !== undefined && kind !== 'episodic' && kind !== 'reference' && kind !== 'constraint') {
    throw new InputError('kind must be episodic, reference or constraint');
  }
  const status = values.status;
  const filteringRecords = command === 'search' || (command === 'kb' && ['get', 'list', 'search'].includes(action ?? ''));
  if (filteringRecords && status !== undefined && !['active', 'deprecated', 'needs_review', 'all'].includes(status)) {
    throw new InputError('Invalid knowledge status');
  }
  const tier = values.tier as KnowledgeFilters['tier'];
  if (tier !== undefined && !['hot', 'warm', 'fuzzy', 'deep', 'top', 'all'].includes(tier)) {
    throw new InputError('tier must be hot, warm, fuzzy, deep, top or all');
  }
  const recordKind = values['record-kind'] as KnowledgeFilters['recordKind'];
  if (recordKind !== undefined && !['atomic', 'fuzzy', 'all'].includes(recordKind)) {
    throw new InputError('record-kind must be atomic, fuzzy or all');
  }
  const tagList = values.tag as string[] | undefined;
  if (values.reads && values['trace-file'] && values.reads !== values['trace-file']) {
    throw new InputError('Use either --reads or --trace-file, not both');
  }
  const traceFile = values.reads ?? values['trace-file'];
  const { initialTrace, knowledgeReads, persistTrace, withTrace: baseWithTrace } = initTraceTracker(traceFile, values.trace);

  const backend = values['memory-backend'];
  if (backend !== undefined && backend !== 'local' && backend !== 'openviking') {
    throw new InputError('memory-backend must be local or openviking');
  }
  const workflowSession = values['workflow-session'] ??
    (command === 'search' && values.mode === 'context' ? values.session : undefined);
  const frozenWrites: Record<string, true> = {
    add: true, update: true, delete: true, init: true, build: true, import: true, propose: true, apply: true, ingest: true,
    config: true, sync: true, extract: true, 'codex-hook': true, 'host-hook': true, 'codex-sync': true, 'hook-jobs': true,
    'hook-worker': true, 'session-start-hook': true, 'codex-install': true, harvest: true, candidates: true,
  };
  if (frozen && command === 'kb' && ((action !== undefined && frozenWrites[action]) || (action === 'reminders' && args[0] === 'ack'))) {
    throw new InputError('Frozen knowledge is read-only');
  }
  openvikingSyncTracker = createOpenVikingSyncTracker({
    command, action, args, apply: values.apply, root, writeScope, wiki, frozen: Boolean(frozen),
  });

  let activeKnowledge: KnowledgeSources | undefined;
  let readSourcesPending: Promise<KnowledgeSources> | undefined;
  const readSources = () => (readSourcesPending ??= openKnowledgeSources(root, {
    session: workflowSession, db: values.db, namespace: values.namespace,
    wikiRoot: values['wiki-root'], traceFile, memoryBackend: backend, includeMemory: true, readOnly: true,
  }));

  const withTrace = (result: unknown) => {
    const remoteReads = activeKnowledge?.memory?.drainRemoteReads?.() ?? [];
    if (traceFile && activeKnowledge?.releaseId && activeKnowledge.repositoryId && remoteReads.length) {
      appendRemoteReads(traceFile + '.openviking.json', activeKnowledge.repositoryId, activeKnowledge.releaseId, remoteReads);
    }
    if (activeKnowledge?.backend?.configured === 'openviking') {
      result = result && typeof result === 'object' && !Array.isArray(result)
        ? { ...result, knowledge_backend: activeKnowledge.backend, ...(remoteReads.length ? { openviking_reads: remoteReads } : {}) }
        : { result, knowledge_backend: activeKnowledge.backend, ...(remoteReads.length ? { openviking_reads: remoteReads } : {}) };
    }
    return baseWithTrace(result);
  };

  const filters: KnowledgeFilters = {
    scope, kind, status: filteringRecords ? status as KnowledgeFilters['status'] : undefined,
    task: contextValues.task, paths: contextValues.paths, categories: contextValues.categories,
    repository: contextValues.repository, keyword: contextValues.keyword,
    includePathScoped: contextValues.includePathScoped, includeHistory: values.history, resolved: values.resolved,
    type: values.type, scene: values.scene, session: values['memory-session'] ?? values.session,
    tier, recordKind, topic: values.topic, tag: tagList?.[0],
    withinFuzzyId: values.within, expandFuzzy: Boolean(values['expand-fuzzy']),
    includeMembers: Boolean(values.members),
    occurredAfter: typeof values['occurred-after'] === 'string' ? values['occurred-after'] : undefined,
    occurredBefore: typeof values['occurred-before'] === 'string' ? values['occurred-before'] : undefined,
    limit, page, hop, knowledgeReads, fromSearchId: values['from-search'],
    telemetrySession: values.session,
    ...(routedRoot ? { trackUsage: false } : {}),
  };

  const stores: MemoryStore[] = [];
  const openMemory = (layerRoot: string, readOnly: boolean, projectLayer: boolean) => {
    const db = frozen
      ? process.env.AGENT_MEMORY_DB ?? join(frozen, 'memory.db')
      : projectLayer && values.db !== undefined ? values.db : defaultMemoryDbPath(layerRoot);
    const memory = new MemoryStore(db, { namespace: values.namespace, readOnly: readOnly || Boolean(frozen) });
    stores.push(memory);
    return memory;
  };
  const openKnowledge = async (writable = false) => {
    const layers: KnowledgeLayer[] = [];
    if (frozen) {
      const db = process.env.AGENT_MEMORY_DB ?? join(frozen, 'memory.db');
      const memory = new MemoryStore(db, { namespace: values.namespace, readOnly: true });
      stores.push(memory);
      layers.push({
        scope: 'project', root: frozen, wiki: new Wiki(frozen), memory,
        memoryReader: new FrozenMemoryReader(frozen, db, values.namespace),
      });
      return new KnowledgeStore(layers);
    }
    const sources = !writable && scope !== 'global' ? await readSources() : undefined;
    if (sources) {
      activeKnowledge = sources;
      if (sources.repositoryId && contextValues.repository === undefined) {
        contextValues.repository = sources.repositoryId;
        if (command === 'search' && values.mode === 'context') filters.repository = sources.repositoryId;
      }
    }
    const addLayer = (layerScope: 'project' | 'global', layerRoot: string, layerSources?: KnowledgeSources) => {
      const layerWiki = layerSources?.wiki ?? new Wiki(layerScope === 'project' ? values['wiki-root'] ?? layerRoot : layerRoot);
      layers.push({
        scope: layerScope,
        root: layerRoot,
        wiki: writable || layerWiki.hasWiki() || layerWiki.readableIndexPath() ? layerWiki : undefined,
        memory: openMemory(layerRoot, !writable || layerScope !== writeScope, layerScope === 'project'),
        ...(layerSources?.memory && !(layerSources.memory instanceof MemoryStore) ? { memoryReader: layerSources.memory } : {}),
      });
    };
    if (scope !== 'global') addLayer('project', root, sources);
    if (scope !== 'project' && (resolve(root) !== resolve(globalRoot) || scope === 'global')) addLayer('global', globalRoot);
    return new KnowledgeStore(layers);
  };
  const recordRemoteHint = !frozen && traceFile && !workflowSession
    ? (remoteId: string) => {
      if (existsSync(traceFile + '.openviking.json')) return;
      const profile = readProject(root);
      if (profile && profile.enabled !== false) {
        appendRemoteReads(traceFile + '.openviking.json', profile.project_id, parseRemoteMemoryId(remoteId).release);
      }
    }
    : undefined;
  const readRemoteMemory = !frozen
    ? async (id: string, fromSearchId?: string) => {
      const sources = await readSources();
      activeKnowledge = sources;
      if (!sources.memory) throw new InputError('Memory reader is not configured');
      if (!sources.releaseId && readProject(root)) throw new InputError('OPENVIKING_REMOTE_ID_UNAVAILABLE');
      return sources.memory.get(id, { knowledgeReads, fromSearchId });
    }
    : undefined;
  const prefix = () => [invocation, 'kb', ...commandFlags({
    root, scope, db: values.db, namespace: values.namespace,
  })];

  const env: KnowledgeCliEnv = {
    invocation, command, action, args, values: values as Record<string, unknown>,
    root, globalRoot, scope, writeScope, writeRoot, format, verbose,
    limit, page, hop, kind, status, contextValues, filters, wiki, modelClient,
    traceFile, initialTrace, knowledgeReads, hookInput,
    print, persistTrace, withTrace, openMemory, openKnowledge, recordRemoteHint, readRemoteMemory, prefix,
  };

  try {
    if (command === 'search') { await handleUnifiedSearchCommand(env); return; }
    if (command === 'code') { await handleCodeCommand(env); return; }
    if (command === 'history') { await handleHistoryCommand(env); return; }
    if (command === 'kb' && await handleKbCommand(env)) return;
    if (await handleSkillEvolveOrReviewCommand(env)) return;
    throw new InputError(`Unknown command. Run ${invocation} --help`);
  } finally {
    activeKnowledge?.memory?.close?.();
    for (const memory of stores) memory.close();
  }
}
