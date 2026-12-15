import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { InputError, requireText } from '../common.js';
import { WorkflowStore, workflowId, type Mutation } from '../workflow-runtime.js';
import { installHosts, provisionProjectInstructions, type InstallHost } from '../workflow-install.js';
import { initializeProject, prepareSession, finishSession, type OpenVikingSkillTarget } from './lifecycle.js';
import { isUnavailable, OpenVikingClient } from './client.js';
import { parseSkillsRoot, projectFile, readProject, replaceJson } from './config.js';
import { loadRelease, readProjectHead } from './assets.js';
import { selectMemory } from './knowledge.js';
import { manageEvolutionPolicy } from './policy.js';
import { previewSkillPublication, publishSkillPublication } from './skill-publication.js';
import { previewWikiPublication, publishWikiPublication } from './wiki-publication.js';

export const openVikingHelp = [
  'evolve openviking init [--policy <file>] [--project-id <UUID>] [--host evolve|agy|omp|codex|claude|generic] [--skills-root <path>] [--instructions] [--root <project>]',
  'evolve openviking policy [--entry <skill> --runner <script> --scenarios <file> [--apply <preview-id>]]',
  'evolve openviking config [--enabled true|false] [--failure-policy local|fail] [--skills-root <path>|auto] [--root <project>]',
  'Use --skills-root .evolve/skills to manage only that directory. Preview and approve root migrations with skills preview/publish. Use auto to restore discovery.',
  'evolve openviking status [--root <project>]',
  'evolve openviking sync --session <id> --actor <actor> --expected-orchestration-revision <n> [--refresh] [--request-id <id>]',
  'sync --refresh retries an unbound preparing Session against the latest descendant release and current Git HEAD after Skill publication.',
  'evolve openviking finish --session <id> --actor <actor> --expected-orchestration-revision <n> [--candidate-commit <sha>] [--request-id <id>]',
  'evolve openviking abandon --session <id> --actor <actor> --expected-orchestration-revision <n> --confirm [--request-id <id>]',
  'abandon permanently skips this pending publication only. Local work and future sync settings are preserved. No remote writes.',
  'evolve openviking memory share|unshare <local-memory-id> [--root <project>]',
  'evolve openviking knowledge preview [entries/<id> ...] [--root <project>]',
  'evolve openviking knowledge publish --approval <preview-sha256> [--root <project>]',
  'evolve openviking skills preview [--force] [--root <project>]',
  'evolve openviking skills publish --approval <preview-sha256> [--root <project>]',
  'No project profile: local backend. init enables OpenViking; failure-policy defaults to local.',
  'init defaults to .evolve/evolution.json and creates an empty policy when absent. Empty targets sync assets without evolving Skills.',
  'init reuses a single existing managed Skill root or defaults to .evolve/skills (and commits .evolve/agents locally; override with --host; pass --instructions to update AGENTS.md).',
  'policy previews by default; --apply creates a local Git commit and never publishes.',
  'sync prepares/pulls Session assets; finish publishes completed Session assets. Use knowledge for Wiki approved after closeout or without a Session.',
  'OpenViking knowledge preview reads remote state without uploading; publish requires authorization for the exact preview and preserves remote Skills/Memory.',
  'OpenViking skills preview/publish syncs intentional local Skill baseline changes (e.g. root migration or bundled upgrades) to remote while preserving remote Wiki/Memory.',
  'Fallback never publishes, bypasses integrity checks, or substitutes local data for an ov: ID.',
].join('\n');

function parseOpenVikingSkillTarget(value: string | undefined): OpenVikingSkillTarget | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'evolve' || normalized === 'generic' || installHosts.includes(normalized as InstallHost)) {
    return normalized as OpenVikingSkillTarget;
  }
  throw new InputError(`Choose evolve, ${installHosts.join(', ')} or generic for --host`);
}

export async function runOpenVikingCli(argv: string[]): Promise<void> {
  const string = { type: 'string' } as const;
  const { values, positionals: [action, ...args] } = parseArgs({ args: argv, allowPositionals: true, options: {
    root: string, policy: string, 'project-id': string, host: string, session: string, actor: string,
    'skills-root': string, refresh: { type: 'boolean' },
    entry: string, runner: string, scenarios: string, apply: string, approval: string,
    'expected-orchestration-revision': string, 'request-id': string, 'candidate-commit': string,
    enabled: string, 'failure-policy': string, instructions: { type: 'boolean' }, force: { type: 'boolean' }, confirm: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
  } });
  if (!action || values.help) { process.stdout.write(openVikingHelp + '\n'); return; }
  if (values.refresh && action !== 'sync' || values['skills-root'] !== undefined && action !== 'init' && action !== 'config') {
    throw new InputError(openVikingHelp);
  }
  if (action === 'abandon') {
    const allowed = ['root', 'session', 'actor', 'expected-orchestration-revision', 'request-id', 'confirm', 'json'];
    if (args.length || Object.keys(values).some(key => !allowed.includes(key))) throw new InputError(openVikingHelp);
    if (!values.confirm) throw new InputError('OPENVIKING_CONFIRM_REQUIRED: 加上 --confirm 将永久放弃该会话的待发布任务，保留本地成果。');
  } else if (values.confirm) throw new InputError(openVikingHelp);
  const root = resolve(values.root ?? '.');
  const print = (value: unknown) => { process.stdout.write(JSON.stringify(value, null, 2) + '\n'); };
  if (action === 'knowledge') {
    if (values.session !== undefined || values.actor !== undefined || values.policy !== undefined || values.apply !== undefined ||
        values['candidate-commit'] !== undefined || values['expected-orchestration-revision'] !== undefined) throw new InputError(openVikingHelp);
    if (args[0] === 'preview' && values.approval === undefined) return print(await previewWikiPublication(root, args.slice(1)));
    if (args[0] === 'publish' && args.length === 1) return print(await publishWikiPublication(root, requireText(values.approval, 'preview approval SHA-256')));
    throw new InputError(openVikingHelp);
  }
  if (action === 'skills') {
    if (values.session !== undefined || values.actor !== undefined || values.policy !== undefined || values.apply !== undefined ||
        values['candidate-commit'] !== undefined || values['expected-orchestration-revision'] !== undefined) throw new InputError(openVikingHelp);
    if (args[0] === 'preview' && args.length === 1 && values.approval === undefined) {
      return print(await previewSkillPublication(root, { force: Boolean(values.force) }));
    }
    if (args[0] === 'publish' && args.length === 1 && !values.force) {
      return print(await publishSkillPublication(root, requireText(values.approval, 'preview approval SHA-256')));
    }
    throw new InputError(openVikingHelp);
  }
  if (action === 'init') {
    if (args.length) throw new InputError(openVikingHelp);
    const skillTarget = parseOpenVikingSkillTarget(values.host);
    const selected = values['skills-root'] === undefined ? undefined : parseSkillsRoot(values['skills-root']);
    const result = await initializeProject(root, values.policy, values['project-id'], undefined, skillTarget, selected);
    const instructions = values.instructions
      ? provisionProjectInstructions(root, 'skills_root' in result ? result.skills_root : skillTarget ?? 'evolve')
      : undefined;
    return print(instructions ? { ...result, instructions } : result);
  }
  if (action === 'policy') {
    if (args.length) throw new InputError(openVikingHelp);
    const target = [values.entry, values.runner, values.scenarios, values.apply].some(value => value !== undefined)
      ? { entry: requireText(values.entry, 'Skill entry'), runner: requireText(values.runner, 'replay runner'), scenarios: requireText(values.scenarios, 'replay scenarios') }
      : undefined;
    return print(manageEvolutionPolicy(root, target, values.apply));
  }
  const project = readProject(root);
  if (action === 'status' && !project) return print({ backend: 'local', enabled: false, configured: false });
  if (!project) throw new InputError('OPENVIKING_PROJECT_REQUIRED: run openviking init --policy <file>');
  if (action === 'config') {
    if (args.length || values.enabled !== undefined && !['true', 'false'].includes(values.enabled) ||
        values['failure-policy'] !== undefined && !['local', 'fail'].includes(values['failure-policy'])) throw new InputError(openVikingHelp);
    const next = { ...project, ...(values.enabled === undefined ? {} : { enabled: values.enabled === 'true' }),
      ...(values['failure-policy'] === undefined ? {} : { failure_policy: values['failure-policy'] }) };
    const selected = values['skills-root'];
    if (selected === 'auto') delete next.skills_root;
    else if (selected !== undefined) next.skills_root = parseSkillsRoot(selected);
    if (values.enabled !== undefined || values['failure-policy'] !== undefined || selected !== undefined) {
      replaceJson(projectFile(root), readFileSync(projectFile(root)), next);
    }
    return print({ project: next, backend: next.enabled === false ? 'local' : 'openviking' });
  }
  if (action === 'status') {
    if (args.length) throw new InputError(openVikingHelp);
    if (project.enabled === false) return print({ project, backend: 'local', enabled: false });
    try {
      const client = new OpenVikingClient();
      const { head } = await readProjectHead(client, project);
      const manifest = await loadRelease(client, project, head.release_id);
      return print({ project, backend: 'openviking', head, files: manifest.files.length, memory: manifest.memory.length, wiki: manifest.wiki.length });
    } catch (error) {
      if (project.failure_policy === 'fail' || !isUnavailable(error)) throw error;
      return print({ project, backend: 'local', fallback_reason: error instanceof Error ? error.message : 'OPENVIKING_UNAVAILABLE' });
    }
  }
  if (action === 'memory') {
    if (!['share', 'unshare'].includes(args[0]) || args.length !== 2) throw new InputError(openVikingHelp);
    return print(selectMemory(root, requireText(args[1], 'local Memory ID'), args[0] as 'share' | 'unshare'));
  }
  if (action !== 'sync' && action !== 'finish' && action !== 'abandon' || args.length) throw new InputError(openVikingHelp);
  const revision = Number(values['expected-orchestration-revision']);
  if (!/^\d+$/.test(values['expected-orchestration-revision'] ?? '') || !Number.isSafeInteger(revision)) throw new InputError('Supply a valid expected orchestration revision');
  const mutation: Mutation = { actor: workflowId(values.actor, 'actor'), revision, requestId: values['request-id'] };
  const id = workflowId(values.session, 'Session ID');
  const store = new WorkflowStore(root);
  try {
    if (action === 'abandon') {
      if (store.status(id).openviking?.project_id !== project.project_id) throw new InputError('OPENVIKING_BINDING_MISMATCH');
      return print(store.recordAssetPublication(id, { state: 'abandoned' }, mutation));
    }
    const result = action === 'sync' ? await prepareSession(root, store, id, mutation, values.refresh)
      : await finishSession(root, store, id, mutation, values['candidate-commit']);
    print(result);
  } catch (error) {
    // 放弃失败后必须重新查看状态，不能给出带新版本的自动重试命令。
    if (action === 'abandon') throw error;
    const status = store.status(id);
    print({ session_id: id, status: status.status, orchestration_revision: status.revision, openviking: status.openviking,
      recovery: ['evolve', 'openviking', action, '--root', root, '--session', id, '--actor', mutation.actor,
        '--expected-orchestration-revision', String(status.revision), ...(values.refresh ? ['--refresh'] : [])] });
    throw error;
  } finally { store.close(); }
}
