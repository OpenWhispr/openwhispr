import type { LlamaContext } from 'llama.rn';

let context: LlamaContext | null = null;
let loaded: string | null = null;
let queue: Promise<unknown> = Promise.resolve();

export function runLlamaExclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work, work);
  queue = result.catch(() => undefined);
  return result;
}

export function getLoadedLlama(): { context: LlamaContext | null; loaded: string | null } {
  return { context, loaded };
}

export function setLoadedLlama(nextContext: LlamaContext | null, nextModel: string | null): void {
  context = nextContext;
  loaded = nextModel;
}

export function releaseLoadedLlamaContext(): Promise<void> {
  return runLlamaExclusive(async () => {
    if (context) await context.release();
    context = null;
    loaded = null;
  });
}
