import { parentPort, workerData } from 'node:worker_threads';
import { prepareProfile } from './profilePrompt.js';
import { applyRegexRules } from '../../src/engines/regexProcessor.js';

const result =
  workerData.mode === 'output'
    ? applyRegexRules(workerData.text, workerData.rules, 'output')
    : await prepareProfile(workerData.profile, workerData.modelId, workerData.turns);
parentPort!.postMessage(result);
