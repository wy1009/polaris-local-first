import { Worker } from 'node:worker_threads';
import { prepareProfile } from './profilePrompt.js';

async function boundedRules<T>(data: unknown): Promise<T> {
  const worker = new Worker(new URL('./profileRegexWorker.js', import.meta.url), {
    workerData: data,
    resourceLimits: { maxOldGenerationSizeMb: 96 },
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('profile_rule_timeout')), 1500);
      worker.once('message', (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      worker.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      worker.once('exit', () => {
        clearTimeout(timer);
        reject(Error('profile_rule_stopped'));
      });
    });
  } finally {
    await worker.terminate();
  }
}
export function prepareTurn(...[profile, modelId, turns]: Parameters<typeof prepareProfile>) {
  if (!profile.advanced?.regexRules && !profile.advanced?.regexTriggers)
    return prepareProfile(profile, modelId, turns);
  return boundedRules<Awaited<ReturnType<typeof prepareProfile>>>({ mode: 'prepare', profile, modelId, turns });
}
export function prepareOutput(text: string, rules?: string) {
  return rules ? boundedRules<string>({ mode: 'output', text, rules }) : text;
}
