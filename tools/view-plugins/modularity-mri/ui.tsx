import { lazy, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getViewLocale } from '../i18n.ts';
import type { ModularityMriHost } from './frontend.ts';
import locales from './locales.json';

const LazyModularityMriPanel = lazy(async () => ({
  default: (await import('./panel.tsx')).ModularityMriPanel,
}));

export function mountModularityMriPanel({
  mountElement,
  host,
}: {
  readonly mountElement: HTMLElement;
  readonly host: ModularityMriHost;
}) {
  const loadingText = getViewLocale() === 'zh' ? locales.zh.loadingPanel : locales.en.loadingPanel;
  const root: Root = createRoot(mountElement);
  root.render(
    <Suspense fallback={<p role="status">{loadingText}</p>}>
      <LazyModularityMriPanel host={host} />
    </Suspense>,
  );
  return () => root.unmount();
}
