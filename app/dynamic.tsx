'use client';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

// A component loaded on first render (its own chunk), with an optional
// placeholder meanwhile — the `next/dynamic` contract Charon relies on.
// `ssr` is accepted and ignored: nothing renders on the server any more.
// A failed chunk load throws to the nearest error boundary (§14.57).
// Not React.lazy: once its fallback is on screen, React holds the component
// back for 300 ms, even a chunk that is already here.

type ComponentModule<P> = { default: ComponentType<P> };
type Loader<P> = () => Promise<ComponentType<P> | ComponentModule<P>>;
type Options = {
  ssr?: boolean;
  loading?: (props: { isLoading?: boolean; pastDelay?: boolean; error?: Error | null }) => ReactNode;
};

export default function dynamic<P = object>(loader: Loader<P>, options: Options = {}): ComponentType<P> {
  let loaded: ComponentType<P> | null = null;
  let loading: Promise<ComponentType<P>> | null = null;
  const load = () => loading ??= loader().then(
    (m) => loaded = ('default' in (m as object) ? (m as ComponentModule<P>).default : m) as ComponentType<P>,
    (e) => { loading = null; throw e; },
  );
  const Loading = options.loading;
  function Dynamic(props: P) {
    const [Component, setComponent] = useState(() => loaded);
    const [failed, setFailed] = useState<{ error: unknown } | null>(null);
    useEffect(() => {
      if (Component) return;
      let dead = false;
      load().then((c) => { if (!dead) setComponent(() => c); }, (error: unknown) => { if (!dead) setFailed({ error }); });
      return () => { dead = true; };
    }, [Component]);
    if (failed) throw failed.error;
    if (!Component) return Loading ? <Loading isLoading pastDelay error={null} /> : null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return <Component {...(props as any)} />;
  }
  return Dynamic;
}
