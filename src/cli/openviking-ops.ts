import { InputError } from '../common.js';
import { finishCompletedSession } from '../openviking/session-completion.js';
import type { BoundaryContract, Mutation, SessionGoal, SessionPolicy, WorkflowStep } from '../runtime/session-queries.js';
import type { WorkflowStore } from '../workflow-runtime.js';
import { selectOption } from './context.js';

export async function handleExperienceCommand(
  root: string,
  action: string | undefined,
  args: string[],
  values: Record<string, unknown>,
  print: (value: unknown) => void,
): Promise<void> {
  const { experienceCommand, experienceHelp } = await import('../openviking/experience.js');
  if (!action || values.help) {
    process.stdout.write(experienceHelp + '\n');
    return;
  }
  print(await experienceCommand(root, action, args, {
    relation: values.relation as string | undefined,
    related: values.related as string | undefined,
    approval: values.approval as string | undefined,
    limit: values.limit as string | undefined,
  }));
}

export async function handleIgnoreCommand(
  root: string,
  action: string | undefined,
  args: string[],
  values: Record<string, unknown>,
  print: (value: unknown) => void,
): Promise<void> {
  const { ignoreHelp, manageEvolveIgnore } = await import('../install/ignore.js');
  if (values.help || action === 'help') {
    process.stdout.write(ignoreHelp + '\n');
    return;
  }
  if (args.length) throw new InputError(ignoreHelp);
  const mode = action === undefined ? 'apply' : selectOption(action, ['check', 'apply'] as const, 'ignore action');
  print(manageEvolveIgnore(root, mode));
}

export async function openSessionWithOpenViking(
  root: string,
  store: WorkflowStore,
  sessionId: string,
  objective: string,
  definitionOfDone: string,
  steps: WorkflowStep[],
  mutation: Mutation,
  options: { boundaryContract?: BoundaryContract; goals?: SessionGoal[]; policy?: SessionPolicy },
): Promise<object> {
  const { readProject } = await import('../openviking/config.js');
  const profile = readProject(root);
  const existing = store.find(sessionId);
  let seed = existing?.openviking
    ? {
      project_id: existing.openviking.project_id,
      release_id: existing.openviking.release_id,
      manifest_sha256: existing.openviking.manifest_sha256,
    }
    : undefined;
  let fallback: string | undefined;
  if (!existing && profile && profile.enabled !== false) {
    const { isUnavailable, OpenVikingClient } = await import('../openviking/client.js');
    const { readProjectHead } = await import('../openviking/assets.js');
    try {
      const { head } = await readProjectHead(new OpenVikingClient(), profile);
      seed = { project_id: profile.project_id, release_id: head.release_id, manifest_sha256: head.manifest_sha256 };
    } catch (error) {
      if (profile.failure_policy === 'fail' || !isUnavailable(error)) throw error;
      fallback = error instanceof Error ? error.message : 'OPENVIKING_UNAVAILABLE';
      console.warn('OpenViking unavailable; opening local Session: ' + fallback);
    }
  }
  let session: object = store.open(
    sessionId,
    objective,
    definitionOfDone,
    steps,
    mutation,
    { ...options, ...(seed ? { openviking: seed } : {}) },
  );
  if (seed) {
    if (existing?.openviking?.phase === 'ready') {
      session = store.status(sessionId);
    } else {
      const { prepareSession } = await import('../openviking/lifecycle.js');
      session = await prepareSession(root, store, sessionId, {
        ...mutation,
        requestId: undefined,
        revision: store.status(sessionId).revision,
      });
    }
  }
  if (fallback) {
    session = { ...session, knowledge_backend: { configured: 'openviking', active: 'local', fallback_reason: fallback } };
  }
  return session;
}

export async function finalizeSessionWithOpenViking(
  root: string,
  store: WorkflowStore,
  completion: ReturnType<WorkflowStore['completeSession']>,
  mutation: Mutation,
  print: (value: unknown) => void,
): Promise<void> {
  const { completedExperience } = await import('../openviking/experience-candidates.js');
  const experience = completedExperience(root, completion.session_id);
  const result = experience ? { ...completion, personal_experience: experience } : completion;
  if (process.env.EVOLVE_OMP_AGENT_KIND === 'sub' && store.status(completion.session_id).openviking?.publication?.state === 'pending') {
    print({ ...result, asset_publication: { state: 'deferred', reason: 'main_session_required',
      next_action: `/evolve-init openviking finish ${completion.session_id}` } });
    return;
  }
  const { fields, failed } = await finishCompletedSession(store, completion, mutation);
  print({ ...result, ...fields });
  if (failed) process.exitCode = 1;
}
