import { useEffect, useRef, useState } from 'react';

export function useNearViewportAssetLoading() {
  const ref = useRef<HTMLDivElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element || shouldLoad) return;

    if (typeof IntersectionObserver === 'undefined') {
      setShouldLoad(true);
      return;
    }

    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setShouldLoad(true);
      observer.disconnect();
    }, {
      root: null,
      rootMargin: '600px 0px'
    });

    observer.observe(element);
    return () => observer.disconnect();
  }, [shouldLoad]);

  return { ref, shouldLoad };
}
