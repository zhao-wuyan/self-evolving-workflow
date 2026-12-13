import type { Mutation, WorkflowStore } from '../workflow-runtime.js';
import { isUnavailable } from './client.js';
import { readProject } from './config.js';
import { finishSession } from './lifecycle.js';

// 本地完成回执已提交。发布失败只报告恢复方式，不重做完成事务。
export async function finishCompletedSession(store: WorkflowStore, completion: ReturnType<WorkflowStore['completeSession']>, mutation: Mutation) {
  const sessionId = completion.session_id;
  const session = store.status(sessionId);
  if (!session.openviking) return { failed: false, fields: {} };
  const recovery = (revision: number) => [
    'evolve', 'openviking', 'finish', '--session', sessionId, '--actor', mutation.actor,
    '--expected-orchestration-revision', String(revision),
  ];
  const publication = session.openviking.publication;
  if ('replayed' in completion || session.revision !== completion.orchestration_revision) {
    const failed = publication?.state === 'failed' || publication?.state === 'conflict';
    const unfinished = failed || publication?.state === 'pending' || publication?.state === 'running';
    return { failed, fields: {
      orchestration_revision: session.revision,
      asset_publication: unfinished ? publication : {
        session_id: sessionId, openviking: session.openviking, orchestration_revision: session.revision, replayed: true,
      },
      ...(unfinished && publication?.state !== 'running' ? { recovery: recovery(session.revision) } : {}),
    } };
  }
  try {
    const publication = await finishSession(store.root, store, sessionId, {
      ...mutation, revision: completion.orchestration_revision, requestId: undefined,
    });
    return { failed: false, fields: {
      asset_publication: publication, orchestration_revision: publication.orchestration_revision,
    } };
  } catch (error) {
    const latest = store.status(sessionId);
    const fallback = isUnavailable(error) && readProject(store.root)?.failure_policy !== 'fail';
    const code = error instanceof Error ? error.message.match(/^OPENVIKING_[A-Z_]+/)?.[0] : undefined;
    return { failed: !fallback, fields: {
      asset_publication: latest.openviking?.publication,
      publication_error: code ?? 'OPENVIKING_FINISH_FAILED',
      orchestration_revision: latest.revision,
      ...(fallback ? { knowledge_backend: { active: 'local', fallback_reason: 'OPENVIKING_UNAVAILABLE' } } : {}),
      recovery: recovery(latest.revision),
    } };
  }
}
