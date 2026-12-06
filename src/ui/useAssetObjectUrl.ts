import { useEffect, useState } from 'react';
import {
  getAssetBlob,
  getAssetMeta,
  getAssetPreviewBlob,
  type StoredAssetMeta
} from '../infrastructure/assetStore';
import { reportPersistenceError } from '../infrastructure/persistenceDiagnostics';

function canCreateObjectUrl() {
  return typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

export function useAssetObjectUrl(assetId: string | undefined, preferPreview = false) {
  return useAssetObjectUrlState(assetId, preferPreview) ?? null;
}

// undefined while waiting, null once the read fails to produce a URL.
export function useAssetObjectUrlState(assetId: string | undefined, preferPreview = false, attempt = 0) {
  const [result, setResult] = useState<{ assetId: string; preferPreview: boolean; attempt: number; url: string | null }>();

  useEffect(() => {
    if (!assetId) {
      setResult(undefined);
      return;
    }
    const setUrl = (url: string | null) => {
      if (!cancelled) setResult({ assetId, preferPreview, attempt, url });
    };

    let revokedUrl: string | null = null;
    let cancelled = false;

    void (async () => {
      try {
        const blob = preferPreview
          ? (await getAssetPreviewBlob(assetId)) ?? (await getAssetBlob(assetId))
          : await getAssetBlob(assetId);
        if (cancelled) return;
        if (!blob) {
          setUrl(null);
          return;
        }

        if (!canCreateObjectUrl()) {
          setUrl(null);
          return;
        }

        revokedUrl = URL.createObjectURL(blob);
        setUrl(revokedUrl);
      } catch (error) {
        reportPersistenceError({ label: '[asset:display]', store: 'asset', operation: 'read-url' }, error);
        if (!cancelled) {
          setUrl(null);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (revokedUrl) {
        URL.revokeObjectURL(revokedUrl);
      }
    };
  }, [assetId, preferPreview, attempt]);

  return result && result.assetId === assetId && result.preferPreview === preferPreview && result.attempt === attempt ? result.url : undefined;
}

export function useAssetMeta(assetId: string | undefined) {
  const [meta, setMeta] = useState<StoredAssetMeta | null>(null);

  useEffect(() => {
    if (!assetId) {
      setMeta(null);
      return;
    }

    let cancelled = false;

    void (async () => {
      try {
        const nextMeta = await getAssetMeta(assetId);
        if (!cancelled) {
          setMeta(nextMeta);
        }
      } catch (error) {
        reportPersistenceError({ label: '[asset:display]', store: 'asset', operation: 'read-meta' }, error);
        if (!cancelled) {
          setMeta(null);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [assetId]);

  return meta;
}
