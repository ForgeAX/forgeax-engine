import { lazy, Suspense, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { LiveRhiCaptureOutcome } from '../../../apps/rhi-debug-viewer/src/App';
import { getViewLocale, subscribeViewLocale, diagnosticText } from '../i18n.ts';
import './viewer.css';
// Reuse the real existing linked work/resource viewer, including replay and its no-GPU errors.
const TapeViewer = lazy(async () => ({ default: (await import('../../../apps/rhi-debug-viewer/src/App')).App }));
function RhiDebugPanel({ onLiveCapture }: { readonly onLiveCapture?: () => Promise<LiveRhiCaptureOutcome> }) {
 const locale = useSyncExternalStore(subscribeViewLocale, getViewLocale, getViewLocale);
 return (
  <Suspense fallback={<p role="status">{diagnosticText('loadingRhi')}</p>}>
   <TapeViewer locale={locale} {...(onLiveCapture === undefined ? {} : { onLiveCapture })} />
  </Suspense>
 );
}
export function mountRhiDebugPanel({
 mountElement,
 onLiveCapture,
}: {
 mountElement: HTMLElement;
 onLiveCapture?: () => Promise<LiveRhiCaptureOutcome>;
}) {
 mountElement.classList.add('fx-rhi-tool');
 const root: Root = createRoot(mountElement);
 root.render(<RhiDebugPanel {...(onLiveCapture === undefined ? {} : { onLiveCapture })} />);
 return () => root.unmount();
}
