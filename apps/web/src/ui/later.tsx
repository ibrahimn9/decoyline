import { lazy, useState } from 'react';
import type { ComponentType } from 'react';

/**
 * A screen in a file of its own, fetched the first time it is needed. When the address already
 * names it, it is fetched at once, beside everything else. A screen that is there when it is first
 * drawn is drawn at once: through `lazy` alone, React would show a fallback first and then wait
 * up to 300 ms before showing it (NFR-PERF-04).
 */
export function later<P extends object>(
  path: string,
  load: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  let loaded: ComponentType<P> | null = null;
  let loading: Promise<{ default: ComponentType<P> }> | null = null;
  const start = () =>
    (loading ??= load().then((module) => {
      loaded = module.default;
      return module;
    }));
  if (window.location.pathname === path) void start();
  const Fetched = lazy(start);
  return function Later(props: P) {
    // Chosen once for each time it appears, so that it never changes under its own state.
    const [Ready] = useState(() => loaded);
    return Ready ? <Ready {...props} /> : <Fetched {...props} />;
  };
}
