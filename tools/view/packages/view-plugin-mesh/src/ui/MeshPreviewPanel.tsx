import { resourcePreviewRequestId } from '@forgeax/view-workspace-core/resource-open';
import type { PreviewOwner, ViewPresentation as PreviewPresentation } from '@forgeax/view-workspace-core/engine-presentation';
import { Button, EmptyState, useClipboardAction } from '@forgeax/view-components';
import { AlertTriangle, Check, Copy, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import { VIEW_WORKSPACE_TAB_ID } from '@forgeax/view-workspace-core/contract';
import { unwrapWorkspaceInspection } from '@forgeax/view-workspace-core/inspection-presentation';
import {
  extractPreviewFailure,
  formatPreviewFailureCopyText,
  normalizePreviewFailure,
  type PreviewFailure,
} from '@forgeax/view-workspace-core/preview-facts';
import {
  clearRendererHealth,
  getRendererHealth,
  subscribeRendererHealth,
} from '@forgeax/view-workspace-core/renderer-health';
import {
  cameraPoseWithPivot,
  commitPreviewCameraPivot,
  createViewportInputApi,
  meshAabbCenter,
  previewShouldCapture,
  rememberInitialPreviewCamera,
  restorePreviewCamera,
} from '@forgeax/view-workspace-core/preview-camera';
import { bindWorkspacePreviewSurface } from '@forgeax/view-workspace-core/preview-surface';
import {
  selectWorkspaceResourcePreview,
  selectWorkspaceResourceSubject,
} from '@forgeax/view-workspace-core/resource-open';
import { createWorkspaceObservation, createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { PAGE_TYPE, RESOURCE_KINDS } from '../identity.ts';
import { useTranslation } from '../i18n/useTranslation';
import './mesh.css';
import { MeshDisplayControls } from './MeshDisplayControls';

type InputController = {
  attach: (element: HTMLElement) => (reason?: string) => void;
  abort?: (reason?: string) => Promise<void> | void;
};
type InputControllerOptions = {
  api: ViewWorkspaceClient;
  targetId: string;
  targetGeneration?: number;
  tabId: string;
  bindings?: 'scene' | 'orbit';
  shouldCapture: (event: Event) => boolean;
  onFocusSelection?: () => unknown;
  document?: Document;
  window?: Window;
};
type InputControllerFactory = (options: InputControllerOptions) => InputController;

export function MeshPreviewPanel({
  client,
  presentation,
  owner,
  inputControllerFactory,
}: {
  client?: ViewWorkspaceClient;
  presentation?: PreviewPresentation;
  owner?: PreviewOwner;
  inputControllerFactory?: () => InputControllerFactory | undefined;
}) {
  const { t } = useTranslation();
  if (!client) {
    return <PreviewEmpty title={t('mesh.previewEmpty')} description={t('mesh.previewUnavailable')} />;
  }
  return (
    <LivePreview
      client={client}
      presentation={presentation}
      owner={owner}
      inputControllerFactory={inputControllerFactory}
    />
  );
}

function PreviewEmpty({ title, description }: { title: string; description: string }) {
  return (
    <div className="fx-asset-viewer fx-asset-preview fx-ui" data-testid="panel-mesh-preview">
      <EmptyState title={title} description={description} />
    </div>
  );
}

function LivePreview({
  client,
  presentation,
  owner,
  inputControllerFactory,
}: {
  client: ViewWorkspaceClient;
  presentation?: PreviewPresentation;
  owner?: PreviewOwner;
  inputControllerFactory?: () => InputControllerFactory | undefined;
}) {
  const { t } = useTranslation();
  const writeClipboard = useClipboardAction();
  const reader = useMemo(() => createWorkspaceStateReader(client), [client]);
  const workspace = useSyncExternalStore(reader.subscribe, reader.getSnapshot, reader.getSnapshot);
  const rendererHealth = useSyncExternalStore(subscribeRendererHealth, getRendererHealth, getRendererHealth);
  const subject = selectWorkspaceResourceSubject(workspace, RESOURCE_KINDS);
  const preview = selectWorkspaceResourcePreview(workspace, subject?.guid);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [surfaceElement, setSurfaceElement] = useState<HTMLDivElement | null>(null);
  const setContainerRef = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    setSurfaceElement(node);
  }, []);
  const controllerRef = useRef<InputController | null>(null);
  const pivotRef = useRef<readonly [number, number, number] | undefined>(undefined);
  const restoreRef = useRef<() => void>(() => {});
  const [failure, setFailure] = useState<PreviewFailure>();
  const [copiedError, setCopiedError] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [initialPose, setInitialPose] = useState<unknown>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const targetId = preview?.target?.targetId;
  const targetGeneration = preview?.target?.generation;
  const projectId = workspace?.project?.id;
  const guid = subject?.guid;
  const orbitCenter = meshAabbCenter(preview?.assetBinding);
  const orbitCenterKey = orbitCenter?.join(':') ?? '';
  const bindingFailure = extractPreviewFailure(workspace, preview, subject);
  const deviceLostFailure: PreviewFailure | undefined =
    rendererHealth?.kind === 'device-lost'
      && (!rendererHealth.targetId || !targetId || rendererHealth.targetId === String(targetId))
      ? {
          code: rendererHealth.code,
          hint: rendererHealth.reason,
          details: rendererHealth.details,
          deviceLost: true,
        }
      : undefined;
  const activeFailure = failure ?? bindingFailure ?? deviceLostFailure;

  useEffect(() => {
    const container = containerRef.current;
    const target = preview?.target;
    if (!container || !target) return undefined;
    let cancelled = false;
    let ready = false;
    let removeInput: ((reason?: string) => void) | undefined;
    const bound = bindWorkspacePreviewSurface({
      requestId: resourcePreviewRequestId(workspace, target.targetId),
      presentation,
      target,
      container,
      owner,
      api: client,
      sceneTargetId: workspace?.scenePreview?.target?.targetId,
    });
    if (!bound.ok) {
      setFailure(normalizePreviewFailure(bound.error) ?? bound.error);
      setInitialPose(null);
      pivotRef.current = undefined;
      return undefined;
    }
    const observation = createWorkspaceObservation(reader, (current) => {
      const currentTarget = selectWorkspaceResourcePreview(current, guid)?.target;
      return currentTarget?.targetId === target.targetId && currentTarget?.generation === target.generation;
    });
    const { signal } = observation;
    const onRenderError = (event: Event) => {
      if (cancelled || signal.aborted) return;
      const detail = (event as CustomEvent<unknown>).detail;
      const detected = normalizePreviewFailure(detail);
      if (detected) setFailure(detected);
    };
    container.addEventListener('forgeax:render-error', onRenderError);
    void bound.ready?.catch(error => {
      if (!cancelled && !signal.aborted) {
        setFailure(normalizePreviewFailure(error) ?? { hint: error instanceof Error ? error.message : String(error) });
      }
    });
    setFailure(undefined);
    setInitialPose(null);
    setRestoreError('');
    const document = container.ownerDocument;
    const pageActive = () => {
      const active = document?.documentElement?.dataset?.forgeaxViewActivePage;
      return active === undefined || active === PAGE_TYPE;
    };
    const detachInput = () => {
      const remove = removeInput;
      removeInput = undefined;
      controllerRef.current = null;
      remove?.('input-detached');
    };
    const attachInput = () => {
      if (cancelled || signal.aborted || !ready || removeInput || !pageActive()) return;
      if (presentation?.surfacePlacement === 'owner') return;
      const factory = inputControllerFactory?.();
      if (typeof factory !== 'function') return;
      const controller = factory({
        api: createViewportInputApi(client, presentation, { targetId: String(target.targetId) }),
        targetId: String(target.targetId),
        targetGeneration: target.generation,
        tabId: VIEW_WORKSPACE_TAB_ID,
        document,
        window: document?.defaultView ?? undefined,
        shouldCapture: (event) => previewShouldCapture(event, container, PAGE_TYPE),
        onFocusSelection: () => restoreRef.current(),
      });
      controllerRef.current = controller;
      removeInput = controller.attach(container);
    };
    signal.addEventListener('abort', detachInput, { once: true });
    void (async () => {
      let pose: unknown = null;
      try {
        pose = await rememberInitialPreviewCamera(client, target, { signal, reportError: false });
      } catch (error: unknown) {
        if (!signal.aborted && !cancelled) setRestoreError(error instanceof Error ? error.message : String(error));
      }
      if (signal.aborted || cancelled) return;
      let pivot = orbitCenter;
      if (!pivot && guid && projectId) {
        try {
          const inspected = await client.inspectAsset(guid, {
            projectId,
            tabId: VIEW_WORKSPACE_TAB_ID,
            signal,
            reportError: false,
          });
          pivot = meshAabbCenter(unwrapWorkspaceInspection(inspected));
        } catch (error: unknown) {
          if (!signal.aborted && !cancelled) {
            setRestoreError(error instanceof Error ? error.message : String(error));
          }
          pivot = undefined;
        }
      }
      if (signal.aborted || cancelled) return;
      if (pivot) {
        try {
          await commitPreviewCameraPivot(client, target, pivot, { signal, reportError: false });
        } catch (error: unknown) {
          pivot = undefined;
          if (!signal.aborted && !cancelled) setRestoreError(error instanceof Error ? error.message : String(error));
        }
      }
      if (signal.aborted || cancelled) return;
      pivotRef.current = pivot;
      setInitialPose(pose);
      ready = true;
      attachInput();
    })();
    const observer = document && typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
        if (pageActive()) attachInput();
        else detachInput();
      })
      : undefined;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-forgeax-view-active-page'] });
    return () => {
      cancelled = true;
      container.removeEventListener('forgeax:render-error', onRenderError);
      observation.dispose();
      observer?.disconnect();
      detachInput();
      void bound.dispose?.();
    };
  }, [
    presentation,
    owner,
    targetId,
    targetGeneration,
    preview?.target?.surfaceId,
    workspace?.scenePreview?.target?.targetId,
    client,
    reader,
    inputControllerFactory,
    guid,
    projectId,
    orbitCenterKey,
  ]);

  const restoreView = () => {
    const target = preview?.target;
    if (!target || initialPose == null || restoring) return;
    const pivot = pivotRef.current;
    setRestoring(true);
    setRestoreError('');
    void Promise.resolve(controllerRef.current?.abort?.('camera-restore'))
      .then(() => presentation?.finishPreviewCamera?.({
        targetId: String(target.targetId),
        ...(target.generation === undefined ? {} : { generation: target.generation }),
      }))
      .then(() => restorePreviewCamera(
        client,
        target,
        pivot ? cameraPoseWithPivot(initialPose, pivot) : initialPose,
      ))
      .catch((error: unknown) => {
        setRestoreError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setRestoring(false));
  };
  restoreRef.current = restoreView;

  const copyFailureDiagnostics = (targetFailure: PreviewFailure) => {
    const text = formatPreviewFailureCopyText(targetFailure, {
      assetGuid: subject?.guid,
      targetId: targetId ? String(targetId) : undefined,
    });
    if (!text) return;
    void Promise.resolve(writeClipboard(text)).then(() => {
      setCopiedError(true);
      setTimeout(() => setCopiedError(false), 2000);
    }).catch(() => {});
  };

  const retryPreview = () => {
    if (retrying || !subject?.guid) return;
    setRetrying(true);
    setFailure(undefined);
    clearRendererHealth(targetId ? String(targetId) : undefined);
    const task = typeof client.openAsset === 'function'
      ? client.openAsset(subject.guid, { projectId, tabId: VIEW_WORKSPACE_TAB_ID })
      : client.call('asset.open', { projectId, tabId: VIEW_WORKSPACE_TAB_ID, guid: subject.guid });
    void Promise.resolve(task)
      .catch(error => {
        setFailure(normalizePreviewFailure(error) ?? { hint: String(error) });
      })
      .finally(() => setRetrying(false));
  };

  const renderFailureCard = (targetFailure: PreviewFailure) => {
    const title = targetFailure.deviceLost
      ? t('mesh.deviceLostTitle')
      : targetFailure.compile
        ? t('mesh.compileFailedTitle')
        : t('mesh.previewUnavailable');
    const message = targetFailure.hint ?? targetFailure.expected ?? t('mesh.previewCapabilityMissing');
    return (
      <EmptyState
        className="fx-mesh-preview-error"
        role="alert"
        data-testid="mesh-preview-error"
        data-error-code={targetFailure.code}
        icon={<AlertTriangle className="fx-icon" aria-hidden />}
        title={title}
        description={(
          <div className="fx-mesh-error-card__body">
            {targetFailure.code ? (
              <code className="fx-mesh-error-card__code">{targetFailure.code}</code>
            ) : null}
            <p className="fx-mesh-error-card__message">{message}</p>
          </div>
        )}
        action={(
          <div className="fx-mesh-error-card__actions">
            <Button
              variant="secondary"
              size="compact"
              data-testid="mesh-preview-copy-error"
              leadingIcon={copiedError ? <Check className="fx-icon" aria-hidden /> : <Copy className="fx-icon" aria-hidden />}
              onClick={() => copyFailureDiagnostics(targetFailure)}
            >
              {copiedError ? t('mesh.copiedDiagnostics') : t('mesh.copyDiagnostics')}
            </Button>
            {subject?.guid ? (
              <Button
                variant="primary"
                size="compact"
                data-testid="mesh-preview-retry"
                disabled={retrying}
                loading={retrying}
                leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
                onClick={retryPreview}
              >
                {t('mesh.retryPreview')}
              </Button>
            ) : null}
          </div>
        )}
      />
    );
  };

  if (!subject) return <PreviewEmpty title={t('mesh.previewEmpty')} description={t('mesh.empty')} />;
  if (!preview?.target) {
    return (
      <div className="fx-asset-viewer fx-asset-preview fx-mesh-preview fx-ui" data-testid="panel-mesh-preview">
        {bindingFailure ? (
          renderFailureCard(bindingFailure)
        ) : (
          <EmptyState
            title={t('mesh.previewUnavailable')}
            description={t('mesh.previewCapabilityMissing')}
          />
        )}
      </div>
    );
  }
  return (
    <div className="fx-asset-viewer fx-asset-preview fx-mesh-preview fx-ui" data-testid="panel-mesh-preview">
      <MeshDisplayControls
        key={`${preview.target.targetId}:${preview.target.generation}`}
        client={client}
        preview={preview}
        reader={reader}
        surfaceRef={containerRef}
        surfaceElement={surfaceElement}
        surfaceHidden={Boolean(activeFailure)}
        resetDisabled={initialPose == null || restoring || Boolean(activeFailure)}
        onReset={restoreView}
      />
        {restoreError && !activeFailure ? (
          <p className="fx-mesh-restore-error" role="alert">{restoreError}</p>
        ) : null}
      <div
        ref={setContainerRef}
        className="fx-asset-preview-surface"
        data-forgeax-asset-preview={preview.target.targetId}
        hidden={Boolean(activeFailure)}
      />
      {activeFailure ? renderFailureCard(activeFailure) : null}
    </div>
  );
}
