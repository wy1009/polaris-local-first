import { mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createApi } from './http.js';
import { Store } from './store.js';
import { Worker } from './worker.js';

function required(name: string) {
  const s = process.env[name];
  if (!s) throw new Error('Missing ' + name);
  return s;
}
const admin = required('POLARIS_ADMIN_TOKEN');
if (Buffer.byteLength(admin) < 32)
  throw new Error('Use at least 32 random characters for POLARIS_ADMIN_TOKEN');
const apiKey = required('POLARIS_MODEL_API_KEY');
const env = process.env;
process.umask(0o077);
const dir = resolve(env.POLARIS_STATE_DIR || './polaris-state');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const store = new Store(join(dir, 'chat.sqlite'));
const worker = new Worker(
  store,
  {
    apiKey,
    modelId: env.POLARIS_MODEL_ID || 'Pro/deepseek-ai/DeepSeek-V3.2',
    baseUrl: env.POLARIS_MODEL_BASE_URL || 'https://api.siliconflow.cn/v1',
    systemPrompt: env.POLARIS_PERSONA_FILE
      ? readFileSync(env.POLARIS_PERSONA_FILE, 'utf8')
      : 'You are a conversational assistant.',
    memory: {
      mcpUrl: env.POLARIS_SEREIN_MCP_URL,
      apiUrl: env.POLARIS_SEREIN_API_URL,
      evidenceUrl: env.POLARIS_SEREIN_EVIDENCE_URL,
      token: env.POLARIS_SEREIN_TOKEN,
    },
  },
  (code) => console.info('selfhost', code),
);
const app = createApi(store, admin, () => worker.wake());
const timer = setInterval(() => worker.wake(), 15_000);
timer.unref();
app.addHook('onClose', async () => {
  clearInterval(timer);
  await worker.close();
  store.db.close();
});
await app.listen({ host: '127.0.0.1', port: Number(env.POLARIS_PORT || 4785) });
worker.wake();
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void app.close();
  });
