import { memoryModelSettings } from './memory-config.js';
import { createModelClient as createHttpModelClient, type LlmClient, type ModelClientOverrides } from './upstream/llm.js';

export function createModelClient(root: string, overrides?: ModelClientOverrides): LlmClient {
  const settings = memoryModelSettings(root);
  if (settings.provider === 'omp') {
    const timeoutMs = overrides?.timeoutMs ?? settings.timeoutMs ?? 240_000;
    return {
      chat: async ({ system, prompt }) => {
        const { delegateOmpModel } = await import('./omp/delegate.js');
        return delegateOmpModel(root, system, prompt, timeoutMs);
      },
    };
  }
  return createHttpModelClient(root, overrides);
}
