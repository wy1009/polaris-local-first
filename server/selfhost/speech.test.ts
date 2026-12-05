import { expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from './store.js';
import { SpeechWorker } from './speech.js';

it('attaches a server-generated original once, preserves the old voice on edits and fences deleted versions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'polaris-speech-'));
  mkdirSync(join(root, 'blobs'));
  const store = new Store(join(root, 'chat.sqlite'));
  const request = vi.fn<typeof fetch>(async (url, options) => {
    expect(String(url)).toContain('/v1/text-to-speech/native-voice?');
    expect(JSON.parse(String(options?.body))).toEqual({ text: 'spoken fixture', model_id: 'native-model' });
    expect(new Headers(options?.headers).get('xi-api-key')).toBe('native-key');
    return new Response('sample MP3 bytes', { headers: { 'content-type': 'audio/mpeg' } });
  });
  const speech = new SpeechWorker(
    store,
    root,
    { key: 'fixture', model: 'server-default', voiceId: 'default-voice' },
    request,
  );
  try {
    const profile = store.collaborator();
    store.updateCollaborator(store.epoch, profile.config.id, profile.revision, { voice: { voiceId: 'voice1', model: 'fixture' } });
    const saveVoice = (enabled: boolean) => {
      const { epoch, versions } = store.workspace.view(true);
      store.updateWorkspace({ epoch, versions, values: { voiceGeneration: {
        enabled, providerType: 'elevenlabs', voice: 'native-voice', model: 'native-model', apiKey: 'native-key',
      } } }, true);
    };
    expect(speech.available()).toBe(true);
    saveVoice(false);
    expect(speech.available()).toBe(false);
    saveVoice(true);
    const base = () => ({ opId: randomUUID(), epoch: store.epoch, conversationId: 'room' });
    const c = store.command({ ...base(), type: 'conversation.create' });
    store.command({
      ...base(),
      type: 'message.send',
      branchId: c.branchId,
      expectedHead: null,
      payload: { messageId: 'u', text: 'hello' },
    });
    store.finish(store.claim()!, { text: 'reply fixture', speech: 'spoken fixture' });
    const timeline = () => store.conversation('room');
    const old = timeline().messages[1];
    expect(old.speech).toBe('queued');
    expect(old.assets?.some(a => a.transcript)).toBe(false);
    speech.wake();
    await vi.waitFor(() => expect(timeline().messages[1].speech).toBe('done'));
    const audio = timeline().messages[1].assets![0];
    expect(timeline().messages[1].native?.voiceCache).toMatchObject({ assetId: 'server-asset:' + audio.id });
    expect(audio.transcript).toEqual({ kind: 'sent', text: 'spoken fixture', replacesBody: false });
    expect(store.modelHistory(old.versionId).turns.at(-1)?.assets?.[0].transcript).toEqual(audio.transcript);
    expect(readFileSync(join(root, 'blobs', audio.sha256), 'utf8')).toBe('sample MP3 bytes');
    store.command({
      ...base(),
      type: 'voice.generate',
      branchId: c.branchId,
      expectedHead: old.versionId,
      payload: { versionId: old.versionId },
    });
    expect(store.claimSpeech()).toBeUndefined();
    store.command({
      ...base(),
      type: 'message.edit',
      branchId: c.branchId,
      expectedHead: old.versionId,
      payload: { versionId: old.versionId, text: 'new reply', generate: false },
    });
    const current = timeline(),
      now = current.messages[1];
    expect(now.assets).toEqual([]);
    expect(store.conversation('room', c.branchId).messages[1].assets).toEqual([audio]);
    const cmd = {
      ...base(),
      type: 'voice.generate' as const,
      branchId: current.branchId,
      expectedHead: now.versionId,
      payload: { versionId: now.versionId },
    };
    store.command(cmd);
    const orphan = store.claimSpeech()!;
    store.recoverSpeech();
    expect(store.claimSpeech()).toBeUndefined();
    expect(timeline().messages[1].speech).toBe('interrupted');
    store.command(cmd);
    expect(store.claimSpeech()).toBeUndefined();
    store.command({ ...cmd, opId: randomUUID() });
    const next = store.claimSpeech()!;
    store.finishSpeech(now.versionId, orphan.attempt, audio);
    expect(timeline().messages[1].speech).toBe('running');
    expect(timeline().messages[1].assets?.some(a => a.transcript)).toBe(false);
    const readAloudAudio = { ...audio, id: randomUUID() };
    store.finishSpeech(now.versionId, next.attempt, readAloudAudio);
    expect(timeline().messages[1].assets?.[0].transcript).toEqual({
      text: 'new reply', kind: 'readAloud', replacesBody: false,
    });
    store.command({
      ...base(),
      type: 'message.delete',
      branchId: current.branchId,
      expectedHead: now.versionId,
      payload: { versionId: now.versionId },
    });
    store.finishSpeech(now.versionId, next.attempt, audio);
    expect(store.db.prepare('SELECT count(*) AS n FROM speech_jobs').get()?.n).toBe(0);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    await speech.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
