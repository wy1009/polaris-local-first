import { execFileSync } from 'node:child_process';
import { tickSchedules } from './schedules.js';
import {
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  renameSync,
  openSync,
  closeSync,
  fsyncSync,
  unlinkSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { QQChannel } from './qq.js';
import { Weixin } from './weixin.js';
import { createApi } from './http.js';
import { defaultSystemPrompt } from './collaborator.js';
import { WorkspaceLogin } from './login.js';
import { Store } from './store.js';
import { Projection } from './projection.js';
import { GatewayLogs } from './gatewayLogs.js';
import { configuredSereinName, sereinToolConnection } from './memory.js';
import { sereinServerId } from './socialMcp.js';
import { Worker } from './worker.js';
import { SpeechWorker } from './speech.js';

function required(name: string) {
  const s = process.env[name];
  if (!s) throw new Error('Missing ' + name);
  return s;
}
const admin = required('POLARIS_ADMIN_TOKEN');
if (Buffer.byteLength(admin) < 32)
  throw new Error('Use at least 32 random characters for POLARIS_ADMIN_TOKEN');
const apiKey = process.env.POLARIS_MODEL_API_KEY || '';
const env = process.env;
const entrySource = env.POLARIS_SEREIN_ENTRIES_URL ? {
  apiUrl: env.POLARIS_SEREIN_ENTRIES_URL,
  token: readFileSync(required('POLARIS_SEREIN_ENTRIES_TOKEN_FILE'), 'utf8').trim(),
} : undefined;
if (entrySource && !entrySource.token) throw Error('Empty Serein entry memory token');
process.umask(0o077);
const base = resolve(env.POLARIS_STATE_DIR || './polaris-state');
mkdirSync(base, { recursive: true, mode: 0o700 });
const pointer = join(base, 'active-generation');
function publishGeneration(id: string) {
  if (id) {
    const tmp = pointer + '.tmp';
    writeFileSync(tmp, id, { mode: 0o600, flush: true });
    renameSync(tmp, pointer);
  } else if (existsSync(pointer)) unlinkSync(pointer);
  const fd = openSync(base, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function open() {
  const id = existsSync(pointer) ? readFileSync(pointer, 'utf8').trim() : '';
  if (id && !/^[0-9a-f-]{36}$/.test(id)) throw Error('invalid_generation');
  const dir = id ? join(base, 'generations', id) : base;
  if (id && !existsSync(join(dir, 'chat.sqlite'))) throw Error('missing_generation');
  if (existsSync(join(dir, '.pending-serein.zip'))) {
    execFileSync(env.POLARIS_PYTHON || 'python3', [resolve('server/selfhost/ops/canonical_restore.py'), dir], {
      env: { PATH: env.PATH, POLARIS_SEREIN_DATABASE: env.POLARIS_SEREIN_DATABASE, PYTHONDONTWRITEBYTECODE: '1' },
      timeout: 1800000,
    });
  }
  const store = new Store(join(dir, 'chat.sqlite'));
  store.recoverSpeech();
  const speech = new SpeechWorker(store, dir, {
    key: env.POLARIS_ELEVENLABS_KEY || '',
    voiceId: env.POLARIS_ELEVENLABS_VOICE || '',
    model: env.POLARIS_ELEVENLABS_MODEL || 'eleven_multilingual_v2',
  });
  const projection = env.POLARIS_SEREIN_CONFIG
    ? new Projection(store, dir, env.POLARIS_SEREIN_CONFIG, env.POLARIS_SEREIN_PYTHON || 'python3')
    : undefined;
  if (env.POLARIS_PERSONA_FILE)
    store.db
      .prepare("INSERT OR IGNORE INTO settings VALUES ('persona',?)")
      .run(readFileSync(env.POLARIS_PERSONA_FILE, 'utf8'));
  const nativeTools = env.POLARIS_SEREIN_NATIVE_TOOLS === '1';
  const extraTools = env.POLARIS_SEREIN_WRITE_TOOLS?.split(',').map(name => configuredSereinName(name.trim()));
  const sereinCatalog = sereinToolConnection({ nativeTools, entrySource, extraTools, ownerDirect: true }, () => true);
  if (sereinCatalog) {
    store.seedMcpServer({
      id: sereinServerId, handle: 'serein', name: sereinCatalog.label, description: sereinCatalog.topic,
      url: sereinCatalog.url, transport: sereinCatalog.transport, headers: [], isActive: true,
    });
  }
  const mcpTargets = [
      ...(env.POLARIS_XHS_MCP_URL ? [{ service: 'xhs' as const, workspaceUrl: env.POLARIS_XHS_MCP_URL, connectUrl: env.POLARIS_XHS_MCP_CONNECT_URL }] : []),
      ...(env.POLARIS_LETO_MCP_URL ? [{ service: 'leto' as const, workspaceUrl: env.POLARIS_LETO_MCP_URL }] : []),
    ];
  const report = (code: string) => console.info('selfhost', code);
  let logs: GatewayLogs | undefined;
  try {
    logs = new GatewayLogs(join(base, 'gateway-logs.sqlite'), report);
  } catch {
    report('gateway_logs_unavailable');
  }
  const worker = new Worker(
    store,
    {
      apiKey,
      blobRoot: dir,
      vision: env.POLARIS_MODEL_VISION === '1',
      modelId: env.POLARIS_MODEL_ID || 'Pro/deepseek-ai/DeepSeek-V3.2',
      baseUrl: env.POLARIS_MODEL_BASE_URL || 'https://api.siliconflow.cn/v1',
      systemPrompt: defaultSystemPrompt,
      memory: {
        entrySource,
        nativeTools,
        extraTools,
        mcpUrl: env.POLARIS_SEREIN_MCP_URL,
        apiUrl: env.POLARIS_SEREIN_API_URL,
        evidenceUrl: env.POLARIS_SEREIN_EVIDENCE_URL,
        token: env.POLARIS_SEREIN_TOKEN,
      },
    },
    report,
    undefined,
    projection,
    speech,
    mcpTargets,
    logs,
  );
  let frozen = false;
  const wake = () => {
    worker.wake();
    speech.wake();
  };
  const qq = new QQChannel(store, join(base, 'qq-bot.json'), join(dir, 'blobs'), wake);
  const weixin = env.POLARIS_WEIXIN_ROOM && env.POLARIS_WEIXIN_STATE_DIR
    ? new Weixin(store, env.POLARIS_WEIXIN_ROOM, join(env.POLARIS_WEIXIN_STATE_DIR, 'channel.sqlite'), wake)
    : undefined;
  const app = createApi(store, admin, wake, {
    sereinCatalog,
    weixin,
    qq,
    wake: { token: () => env.POLARIS_WAKE_TOKEN },
    flushMemory: projection ? () => projection.flush() : undefined,
    downloadPageDir: env.POLARIS_CLIENT_DOWNLOAD_PAGE_DIR,
    mcpTargets,
    logs,
    speech: () => speech.available(),
    defaultVoice: () => speech.available(false),
    voiceProvider: () => speech.hasKey(),
    login: env.POLARIS_SEREIN_WEB_URL ? new WorkspaceLogin(
      env.POLARIS_SEREIN_WEB_URL, env.POLARIS_SEREIN_WEB_USER, env.POLARIS_SEREIN_WEB_INTERNAL_URL,
      env.POLARIS_DOWNLOAD_BROWSER_SESSION_URL,
    ) : undefined,
    root: dir,
    origins: [
      'http://localhost',
      'capacitor://localhost',
      'polaris://app',
      ...(env.POLARIS_CLIENT_ORIGINS || '').split(',').filter(Boolean),
    ],
    frozen: () => frozen,
    backup: {
      base,
      managedReload: env.POLARIS_MANAGED_MEMORY_RELOAD === '1',
      root: dir,
      memory: projection
        ? 'managed'
        : env.POLARIS_SEREIN_MCP_URL || env.POLARIS_SEREIN_API_URL
          ? 'external'
          : 'none',
      flush: projection ? () => projection.flush() : undefined,
      activate(next) {
        frozen = true;
        setImmediate(async () => {
          try {
            await app.close();
            publishGeneration(next);
            await launch();
          } catch {
            console.error('workspace_activation_failed');
            if (env.POLARIS_SEREIN_DATABASE && existsSync(pointer) && readFileSync(pointer, 'utf8').trim() === next) {
              // Activation is durable; resume it before serving chat after a process interruption.
              process.exit(1);
            }
            publishGeneration(id);
            try {
              await launch();
            } catch {
              process.exitCode = 1;
            }
          }
        });
      },
    },
  });
  const timer = setInterval(() => {
    if (frozen) return;
    try { tickSchedules(store); } catch { console.error('schedule_tick_failed'); }
    wake();
  }, 15000);
  timer.unref();
  const flushBark = () => store.bark.flush(store.epoch, room => store.runProfile(room, defaultSystemPrompt).profile.name || '北极星')
    .catch(() => report('bark_queue_unavailable'));
  const barkTimer = setInterval(flushBark, 2000).unref();
  const logExpiry = setInterval(() => logs?.expire(), 3600_000).unref();
  app.addHook('onReady', async () => { weixin?.start(); qq.start(); });
  app.addHook('onClose', async () => {
    await qq.close();
    await weixin?.close();
    clearInterval(timer);
    clearInterval(barkTimer);
    clearInterval(logExpiry);
    await worker.close();
    await speech.close();
    await store.bark.idle();
    logs?.db.close();
    store.db.close();
  });
  return { app, wake };
}
let current: ReturnType<typeof open>;
async function launch() {
  current = open();
  await current.app.listen({ host: '127.0.0.1', port: Number(env.POLARIS_PORT || 4785) });
  current.wake();
}
await launch();
for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.once(s, () => {
    void current.app.close();
  });
