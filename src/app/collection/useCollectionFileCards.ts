import { useEffect, useMemo, useState } from 'react';
import type { Conversation } from '../../types/domain';
import { cached } from '../sync/cache';
import { connectionNotice, useServerChat } from '../sync/session';
import { buildCollectionFileCards, filterFileCards, type CollectionFileCard } from './collectionFileCards';

export function useCollectionFileCards(conversations: Conversation[], owner: string | null, searchTerm: string) {
  const server = useServerChat();
  const cursor = server?.view?.snapshot.cursor;
  const [result, setResult] = useState<{ scope: string; files: CollectionFileCard[] }>();
  useEffect(() => {
    if (!server || cursor === undefined) return;
    const abort = new AbortController();
    const { scope } = server;
    const load = async () => {
      try {
        const response = await server.connection.request('/v1/collection/files', { signal: abort.signal });
        const files: CollectionFileCard[] = await response.json();
        if (abort.signal.aborted) return;
        setResult({ scope, files });
        await cached(scope, 'collection-files', files);
      } catch (e) {
        if (abort.signal.aborted) return;
        const files = await cached<CollectionFileCard[]>(scope, 'collection-files').catch(() => null);
        if (abort.signal.aborted) return;
        if (files) setResult({ scope, files });
        connectionNotice('附件目录暂未更新：' + String(e));
      }
    };
    void load();
    return () => abort.abort();
  }, [server, cursor]);

  return useMemo(() => {
    if (!server || result?.scope !== server.scope)
      return buildCollectionFileCards({ conversations, collaboratorScopeId: owner, searchTerm });
    const groups = buildCollectionFileCards({
      conversations: conversations.filter(room => room.kind === 'group'), collaboratorScopeId: owner, searchTerm: '',
    });
    return filterFileCards([...result.files.filter(f => !owner || f.collaboratorId === owner), ...groups], searchTerm);
  }, [conversations, owner, searchTerm, result, server]);
}
