import { memoryModelSettings } from './memory-config.js';
import { createModelClient as createHttpModelClient, type LlmClient } from './upstream/llm.js';
import { delegateOmpModel } from './omp/delegate.js';

export function createModelClient(root: string): LlmClient {
  const settings = memoryModelSettings(root);
  if (settings.provider === 'omp') {
    return { chat: ({ system, prompt }) => delegateOmpModel(root, system, prompt, settings.timeoutMs ?? 240_000) };
  }
  return createHttpModelClient(root);
}
