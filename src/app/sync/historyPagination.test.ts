import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Timeline } from '../../../shared/protocol/chat';
import { SyncController } from './controller';
import { Connection } from './transport';

function page(id: string, before?: string): Timeline {
  return {
    title: 'History', conversationId: 'room', activeBranchId: 'main', branchId: 'main',
    head: 'latest', branches: [], before, run: null,
    messages: [{ messageId: id, versionId: id, parentId: null, text: id, role: 'user', createdAt: 1 }],
  };
}

function client() {
  const connection = new Connection({ base: 'https://example.test', token: 'test', deviceId: 'phone', epoch: 'epoch' });
  const read = vi.spyOn(connection, 'timeline');
  const controller = new SyncController(connection, vi.fn());
  controller.view = {
    snapshot: { epoch: 'epoch', cursor: 1, conversations: [] },
    timeline: page('latest', 'latest'),
  };
  return { controller, read };
}

describe('paging older chat messages', () => {
  beforeEach(() => { vi.stubGlobal('localStorage', { getItem: () => null }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('retries the same cursor after a failed request without losing the current page', async () => {
    const { controller, read } = client();
    read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(page('first'));
    await expect(controller.earlier()).rejects.toThrow('offline');
    expect(controller.view?.timeline?.before).toBe('latest');
    await controller.earlier();
    expect(read.mock.calls).toEqual([['room', 'latest', 'main'], ['room', 'latest', 'main']]);
    expect(controller.view?.timeline?.messages.map(m => m.versionId)).toEqual(['first', 'latest']);
  });

  it('shares a page boundary across queued requests and stops at the first message', async () => {
    const { controller, read } = client();
    read.mockResolvedValueOnce(page('middle', 'middle')).mockResolvedValueOnce(page('first'));
    await Promise.all([controller.earlier(), controller.earlier()]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(controller.view?.timeline?.before).toBe('middle');
    await controller.earlier();
    await controller.earlier();
    expect(read).toHaveBeenCalledTimes(2);
    expect(controller.view?.timeline?.messages.map(m => m.versionId)).toEqual(['first', 'middle', 'latest']);
  });
});
