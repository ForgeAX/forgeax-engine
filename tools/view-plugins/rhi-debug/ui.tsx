import { lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { LiveRhiCaptureOutcome } from '../../../apps/rhi-debug-viewer/src/App';
import type { DiagnosticsStatusSnapshot } from '../../../apps/rhi-debug-viewer/src/viewer-context';
import { getViewLocale, subscribeViewLocale, diagnosticText } from '../i18n.ts';
import './viewer.css';
// Reuse the real existing linked work/resource viewer, including replay and its no-GPU errors.
const TapeViewer = lazy(async () => ({ default: (await import('../../../apps/rhi-debug-viewer/src/App')).App }));
type ArmPlayRhiFn = (
 onStage?: (stage: 'starting-play' | 'restarting-play' | 'capturing') => void,
) => Promise<LiveRhiCaptureOutcome>;
function RhiDebugPanel({
 mountElement,
 onLiveCapture,
 onArmPlayRhiAndCapture,
 readStatus,
}: {
 readonly mountElement: HTMLElement;
 readonly onLiveCapture?: () => Promise<LiveRhiCaptureOutcome>;
 readonly onArmPlayRhiAndCapture?: ArmPlayRhiFn;
 readonly readStatus?: () => Promise<DiagnosticsStatusSnapshot | null>;
}) {
 const locale = useSyncExternalStore(subscribeViewLocale, getViewLocale, getViewLocale);
 const [status, setStatus] = useState<DiagnosticsStatusSnapshot | null>(null);
 const refreshStatus = useCallback(() => {
  if (!readStatus) return;
  void readStatus().then((next) => {
   if (next !== null) setStatus(next);
  });
 }, [readStatus]);
 useEffect(() => {
  if (!readStatus) return;
  refreshStatus();
  const onFocus = () => refreshStatus();
  window.addEventListener('focus', onFocus);
  const timer = window.setInterval(() => {
   if (document.hidden || !mountElement.isConnected) return;
   if (mountElement.getBoundingClientRect().width <= 0) return;
   refreshStatus();
  }, 2500);
  return () => {
   window.removeEventListener('focus', onFocus);
   window.clearInterval(timer);
  };
 }, [mountElement, readStatus, refreshStatus]);
 const wrappedCapture = useCallback(async () => {
  if (!onLiveCapture) return { ok: false as const, code: 'capture-unavailable', hint: 'Unavailable' };
  try {
   return await onLiveCapture();
  } finally {
   refreshStatus();
  }
 }, [onLiveCapture, refreshStatus]);
 const wrappedArm = useCallback(
  async (onStage?: (stage: 'starting-play' | 'restarting-play' | 'capturing') => void) => {
   if (!onArmPlayRhiAndCapture) return { ok: false as const, code: 'capture-unavailable', hint: 'Unavailable' };
   try {
    return await onArmPlayRhiAndCapture(onStage);
   } finally {
    refreshStatus();
   }
  },
  [onArmPlayRhiAndCapture, refreshStatus],
 );
 return (
  <Suspense fallback={<p role="status">{diagnosticText('loadingRhi')}</p>}>
   <TapeViewer
    locale={locale}
    diagnosticsStatus={status}
    {...(readStatus === undefined ? {} : { onRefreshStatus: refreshStatus })}
    {...(onLiveCapture === undefined ? {} : { onLiveCapture: wrappedCapture })}
    {...(onArmPlayRhiAndCapture === undefined ? {} : { onArmPlayRhiAndCapture: wrappedArm })}
   />
  </Suspense>
 );
}
export function mountRhiDebugPanel({
 mountElement,
 onLiveCapture,
 onArmPlayRhiAndCapture,
 readStatus,
}: {
 mountElement: HTMLElement;
 onLiveCapture?: () => Promise<LiveRhiCaptureOutcome>;
 onArmPlayRhiAndCapture?: ArmPlayRhiFn;
 readStatus?: () => Promise<DiagnosticsStatusSnapshot | null>;
}) {
 mountElement.classList.add('fx-rhi-tool');
 const root: Root = createRoot(mountElement);
 root.render(
  <RhiDebugPanel
   mountElement={mountElement}
   {...(onLiveCapture === undefined ? {} : { onLiveCapture })}
   {...(onArmPlayRhiAndCapture === undefined ? {} : { onArmPlayRhiAndCapture })}
   {...(readStatus === undefined ? {} : { readStatus })}
  />,
 );
 return () => root.unmount();
}
