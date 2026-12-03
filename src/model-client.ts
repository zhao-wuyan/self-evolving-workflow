import { memoryModelSettings } from './memory-config.js';
import { createModelClient as createHttpModelClient, type LlmClient } from './upstream/llm.js';

export function createModelClient(root: string): LlmClient {
  const settings = memoryModelSettings(root);
  if (settings.provider === 'omp') {
    return {
      chat: async ({ system, prompt }) => {
        const { delegateOmpModel } = await import('./omp/delegate.js');
        return delegateOmpModel(root, system, prompt, settings.timeoutMs ?? 240_000);
      },
    };
  }
  return createHttpModelClient(root);
}
