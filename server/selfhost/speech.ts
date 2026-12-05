import { createHash, randomUUID } from 'node:crypto';
import { link, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './store.js';
import type { Asset } from '../../shared/protocol/chat.js';

interface Voice {
  key: string;
  voiceId: string;
  model: string;
}
export class SpeechWorker {
  private pending?: Promise<void>;
  private stop = new AbortController();
  constructor(
    private store: Store,
    private root: string,
    private voice: Voice,
    private request: typeof fetch = fetch,
  ) {}
  private settings(withProfile = true) {
    const global = this.store.workspace.value('voiceGeneration') as
      | {
          enabled?: boolean;
          providerType?: string;
          apiKey?: string;
          voice?: string;
          model?: string;
          baseUrl?: string;
          path?: string;
        }
      | undefined;
    const saved =
      global?.enabled &&
      global.providerType === 'elevenlabs' &&
      (!global.baseUrl || global.baseUrl.replace(/\/+$/, '') === 'https://api.elevenlabs.io/v1') &&
      (!global.path || global.path === '/text-to-speech')
        ? global
        : undefined;
    // Older servers allowed per-profile voice overrides. The native voice page owns any configured workspace.
    const profile = !global && withProfile ? this.store.collaborator().config.voice : undefined;
    if (global && !saved) return { key: '', voiceId: '', model: '' };
    return {
      key: saved?.apiKey || this.voice.key,
      voiceId: profile?.voiceId?.trim() || saved?.voice || this.voice.voiceId,
      model: profile?.model?.trim() || saved?.model || this.voice.model,
    };
  }
  hasKey() {
    return !!this.settings(false).key;
  }
  available(withProfile = true) {
    const settings = this.settings(withProfile);
    return !!(settings.key && settings.voiceId);
  }
  wake() {
    if (this.stop.signal.aborted || this.pending) return;
    this.pending = this.drain()
      .catch(() => console.error('speech_storage_failure'))
      .finally(() => {
        this.pending = undefined;
      });
  }
  private async drain() {
    while (!this.stop.signal.aborted) {
      const job = this.store.claimSpeech();
      if (!job) return;
      let result: Asset | 'interrupted' | 'failed';
      try {
        result = await this.synthesize(job.text);
      } catch {
        result = this.stop.signal.aborted ? 'interrupted' : 'failed';
      }
      this.store.finishSpeech(job.versionId, job.attempt, result);
    }
  }
  private async synthesize(text: string): Promise<Asset> {
    const voice = this.settings();
    const url =
      'https://api.elevenlabs.io/v1/text-to-speech/' +
      encodeURIComponent(voice.voiceId) +
      '?output_format=mp3_44100_128';
    const response = await this.request(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(120000)]),
      headers: { 'content-type': 'application/json', accept: 'audio/mpeg', 'xi-api-key': voice.key },
      body: JSON.stringify({ model_id: voice.model, text }),
    });
    if (
      !response.ok ||
      !/^audio\/(mpeg|mp3)\b/i.test(response.headers.get('content-type') || '') ||
      !response.body
    ) {
      await response.body?.cancel();
      throw Error('speech_provider_error');
    }
    const id = randomUUID(),
      dir = join(this.root, 'blobs'),
      tmp = join(dir, '.speech-' + id);
    const file = await open(tmp, 'wx', 0o600);
    const hash = createHash('sha256');
    let size = 0;
    try {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 24 * 1024 * 1024) throw Error('speech_file_too_large');
          hash.update(value);
          await file.writeFile(value);
        }
      } finally {
        await reader.cancel();
      }
      if (!size) throw Error('speech_empty');
      await file.sync();
      const sha256 = hash.digest('hex');
      try {
        await link(tmp, join(dir, sha256));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      return { id, name: '语音.mp3', mime: 'audio/mpeg', size, sha256 };
    } finally {
      await file.close();
      await rm(tmp, { force: true });
    }
  }
  async close() {
    this.stop.abort();
    await this.pending;
  }
}
