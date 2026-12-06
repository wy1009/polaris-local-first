import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Conversation } from '../../types/domain';
import { hasServerRepository, useServerChat } from '../sync/session';
import { buildCollectionFileCards, filterFileCards, type CollectionFileCard } from './collectionFileCards';

export type CollectionFileCatalog =
  | { status: 'loading' }
  | { status: 'error'; retry: () => void }
  | { status: 'ready'; files: CollectionFileCard[] };

export function useCollectionFileCards(conversations: Conversation[], owner: string | null, searchTerm: string): CollectionFileCatalog {
  const server = useServerChat();
  const cursor = server?.view?.snapshot.cursor;
  const [result, setResult] = useState<{ scope: string; files: CollectionFileCard[] | null }>();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setResult(undefined);
    setAttempt(n => n + 1);
  }, []);

  useEffect(() => {
    if (!server) return;
    const abort = new AbortController();
    const { scope, connection } = server;
    async function load() {
      try {
        const response = await connection.request('/v1/collection/files', { signal: abort.signal });
        const files: CollectionFileCard[] = await response.json();
        if (!Array.isArray(files)) throw new Error('Invalid attachment catalog');
        if (!abort.signal.aborted) setResult({ scope, files });
      } catch {
        if (!abort.signal.aborted) setResult({ scope, files: null });
      }
    }
    void load();
    return () => abort.abort();
  }, [server, cursor, attempt]);

  return useMemo(() => {
    if (!server && !hasServerRepository()) {
      return { status: 'ready', files: buildCollectionFileCards({ conversations, collaboratorScopeId: owner, searchTerm }) };
    }
    if (!server || result?.scope !== server.scope) return { status: 'loading' };
    if (!result.files) return { status: 'error', retry };

    // Groups are synced as whole workspace records, separately from the paged direct-chat timelines.
    const groups = buildCollectionFileCards({
      conversations: conversations.filter(room => room.kind === 'group'), collaboratorScopeId: owner, searchTerm: '',
    });
    const files = filterFileCards([...result.files.filter(f => !owner || f.collaboratorId === owner), ...groups], searchTerm);
    return { status: 'ready', files };
  }, [conversations, owner, searchTerm, result, retry, server]);
}
