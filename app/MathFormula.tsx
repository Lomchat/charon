import { useEffect, useMemo, useState } from 'react';

// One formula of a Markdown bubble (`markdownMath.ts`). KaTeX is not in the
// main bundle: the first formula on screen loads it (`katexRender.ts`); until
// then, or if the chunk fails, the TeX source shows as code.

type Render = (tex: string, display: boolean) => string | null;

let render: Render | null = null;
let loading: Promise<Render> | null = null;

function loadKatex(): Promise<Render> {
  loading ??= import('./katexRender').then(
    (m) => (render = m.renderTex),
    (error: unknown) => { loading = null; throw error; },
  );
  return loading;
}

export default function MathFormula({ tex, display }: { tex: string; display: boolean }) {
  const [ready, setReady] = useState<Render | null>(() => render);
  useEffect(() => {
    if (ready) return;
    let live = true;
    loadKatex().then((r) => { if (live) setReady(() => r); }, () => {});
    return () => { live = false; };
  }, [ready]);
  const html = useMemo(() => (ready ? ready(tex, display) : null), [ready, tex, display]);
  const className = display ? 'md-math md-math-display' : 'md-math';
  if (html === null) return <code className={`${className} md-math-src`}>{tex}</code>;
  return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}
