import { useMemo } from 'react';
import { fingerprintDiagnosticId } from '../../../../infrastructure/persistenceDiagnostics';

type Dimensions = { width: number; height: number };
const sizes = new Map<string, Dimensions>();

// The timeline unmounts offscreen rows. Keep intrinsic dimensions without retaining
// the image blob, a signed URL, or an inline base64 image after the row is gone.
export function useChatImageDimensions(source: string) {
  const key = useMemo(() => source.length + ':' + fingerprintDiagnosticId(source), [source]);
  return {
    size: sizes.get(key),
    remember(image: HTMLImageElement) {
      const { naturalWidth: width, naturalHeight: height } = image;
      if (!width || !height) return;
      sizes.delete(key);
      sizes.set(key, { width, height });
      if (sizes.size > 512) sizes.delete(sizes.keys().next().value!);
    },
  };
}
