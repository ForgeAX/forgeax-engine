import { resourcePreviewRequestId } from '@forgeax/view-workspace-core/resource-open';
import type { PreviewOwner, ViewPresentation as PreviewPresentation } from '@forgeax/view-workspace-core/engine-presentation';
import { Button, EmptyState, IconButton, Toolbar, Tooltip, useClipboardAction, usePanelVisible, ViewportOutputMenu } from '@forgeax/view-components';
import { AlertTriangle, Check, Copy, RefreshCw, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { bindWorkspacePreviewSurface } from '@forgeax/view-workspace-core/preview-surface';
import {
  clearRendererHealth,
  getRendererHealth,
  subscribeRendererHealth,
} from '@forgeax/view-workspace-core/renderer-health';
import {
  selectWorkspaceResourcePreview,
  selectWorkspaceResourceSubject,
} from '@forgeax/view-workspace-core/resource-open';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import { VIEW_WORKSPACE_TAB_ID, type MaterialPreviewBackdrop, type MaterialPreviewMesh, type MaterialPreviewState, type ViewportOutputInspection, type ViewportOutputMode } from '@forgeax/view-workspace-core/contract';
import { createWorkspaceObservation, createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import {
  previewShouldCapture,
  rememberInitialPreviewCamera,
  restorePreviewCamera,
  commitPreviewCameraPivot,
} from '@forgeax/view-workspace-core/preview-camera';
import { attachMaterialRotation } from '../preview-navigation.ts';
import { MaterialPreviewMeshControls } from './MaterialPreviewMeshControls';
import { PAGE_TYPE, RESOURCE_KINDS } from '../identity.ts';
import {
  extractMaterialPreviewFailure,
  formatPreviewFailureCopyText,
  normalizeMaterialPreviewError,
  type MaterialPreviewFailure,
} from '../preview-failure.ts';
import { useTranslation } from '../i18n/useTranslation';
import './material.css';

type InputController = {
  attach: (element: HTMLElement) => (reason?: string) => void;
  abort?: (reason?: string) => Promise<void> | void;
  finish?: () => Promise<void>;
};
type InputControllerOptions = {
  api: ViewWorkspaceClient;
  targetId: string;
  targetGeneration?: number;
  bindings?: 'scene' | 'orbit';
  dollyStepLimit?: number;
  tabId: string;
  shouldCapture: (event: Event) => boolean;
  document?: Document;
  window?: Window;
};
type InputControllerFactory = (options: InputControllerOptions) => InputController;

export function MaterialPreviewPanel({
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
    return <PreviewEmpty title={t('material.previewEmpty')} description={t('material.previewUnavailable')} />;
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
    <div className="fx-asset-viewer fx-asset-preview fx-ui" data-testid="panel-material-preview">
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
  const visible = usePanelVisible();
  const workspace = useSyncExternalStore(reader.subscribe, reader.getSnapshot, reader.getSnapshot);
  const rendererHealth = useSyncExternalStore(subscribeRendererHealth, getRendererHealth, getRendererHealth);
  const subject = selectWorkspaceResourceSubject(workspace, RESOURCE_KINDS);
  const preview = selectWorkspaceResourcePreview(workspace, subject?.guid);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<InputController | null>(null);
  const [failure, setFailure] = useState<MaterialPreviewFailure>();
  const [copiedError, setCopiedError] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [initialPose, setInitialPose] = useState<unknown>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const [material, setMaterial] = useState<MaterialPreviewState>();
  const [outputInspection, setOutputInspection] = useState<ViewportOutputInspection | null>(null);
  const [outputPending, setOutputPending] = useState(false);
  const rotationRef = useRef<ReturnType<typeof attachMaterialRotation> | null>(null);
  const observationRef = useRef<ReturnType<typeof createWorkspaceObservation> | null>(null);
  const busyRef = useRef(false);
  const targetId = preview?.target?.targetId;
  const targetGeneration = preview?.target?.generation;
  const bindingFailure = extractMaterialPreviewFailure(workspace, preview, subject);
  const deviceLostFailure: MaterialPreviewFailure | undefined =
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
    if (!container || !target || !visible) return undefined;
    const observation = createWorkspaceObservation(reader, state => {
      const current = selectWorkspaceResourcePreview(state, subject?.guid)?.target;
      return current?.targetId === target.targetId && current?.generation === target.generation;
    });
    observationRef.current = observation;
    const signal = observation.signal;
    let cancelled = false;
    let ready = false;
    let removeInput: ((reason?: string) => void) | undefined;
    let controller: InputController | undefined;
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
      setFailure(normalizeMaterialPreviewError(bound.error) ?? bound.error);
      setInitialPose(null);
      observation.dispose();
      return undefined;
    }
    setFailure(undefined);
    setMaterial(undefined);
    setInitialPose(null);
    setRestoring(false); busyRef.current = false;
    const document = container.ownerDocument;
    const pageActive = () => {
      const active = document?.documentElement?.dataset?.forgeaxViewActivePage;
      return active === undefined || active === PAGE_TYPE;
    };
    const inspectFrameRendererError = () => {
      if (cancelled || signal.aborted || !document) return;
      const frames = document.querySelectorAll<HTMLIFrameElement>(
        `iframe[data-forgeax-preview-target="${CSS.escape(String(target.targetId))}"], iframe[data-forgeax-asset-preview="${CSS.escape(String(target.targetId))}"]`,
      );
      for (const frame of frames) {
        try {
          const win = frame.contentWindow as (Window & {
            __forgeaxGameInspection?: { renderer?: () => { rendererError?: unknown; lastError?: unknown } | undefined };
          }) | null;
          const rendererState = win?.__forgeaxGameInspection?.renderer?.();
          const detected = normalizeMaterialPreviewError(rendererState?.rendererError ?? rendererState?.lastError, true);
          if (detected) {
            setFailure(detected);
            return;
          }
        } catch {
          /* Cross-origin preview frames cannot be inspected synchronously. */
        }
      }
    };
    const onRenderError = (event: Event) => {
      if (cancelled || signal.aborted) return;
      const detail = (event as CustomEvent<unknown>).detail;
      const detected = normalizeMaterialPreviewError(detail, true);
      if (detected) setFailure(detected);
    };
    container.addEventListener('forgeax:render-error', onRenderError);
    const detachInput = () => {
      const remove = removeInput;
      removeInput = undefined;
      rotationRef.current?.dispose(); rotationRef.current = null;
      controllerRef.current = null;
      remove?.('input-detached');
    };
    const attachInput = () => {
      if (cancelled || signal.aborted || !ready || removeInput || !pageActive()) return;
      const factory = inputControllerFactory?.();
      if (typeof factory !== 'function') return;
      controller = factory({
        api: client,
        targetId: String(target.targetId),
        targetGeneration: target.generation,
        bindings: 'orbit',
        dollyStepLimit: 0.25,
        tabId: VIEW_WORKSPACE_TAB_ID,
        document,
        window: document?.defaultView ?? undefined,
        shouldCapture: (event) => !busyRef.current && previewShouldCapture(event, container, PAGE_TYPE)
          && !(event.type === 'pointerdown' && (event as PointerEvent).button === 0),
      });
      controllerRef.current = controller;
      removeInput = controller.attach(container);
      rotationRef.current = attachMaterialRotation({
        element: container, client, target, signal,
        shouldCapture: event => !busyRef.current && previewShouldCapture(event, container, PAGE_TYPE),
        onError: error => setRestoreError(error instanceof Error ? error.message : String(error)),
      });
    };
    signal.addEventListener('abort', detachInput, { once: true });
    let frameErrorTimer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      try {
        await bound.ready;
      } catch (error: unknown) {
        if (!signal.aborted && !cancelled) {
          setFailure(normalizeMaterialPreviewError(error, true) ?? { hint: String(error), compile: true });
        }
        return;
      }
      if (signal.aborted) return;
      inspectFrameRendererError();
      frameErrorTimer = setTimeout(inspectFrameRendererError, 800);
      const capabilities = await client.capabilities({ signal });
      if (signal.aborted) return;
      const operations = capabilities && typeof capabilities === 'object' && 'operations' in capabilities && Array.isArray(capabilities.operations) ? capabilities.operations : [];
      if (!capabilities || typeof capabilities !== 'object' || !('operations' in capabilities)
        || !Array.isArray(capabilities.operations)
        || !['get', 'set', 'rotate', 'reset'].every(action => operations.includes(`preview.material.${action}`))) {
        setRestoreError(t('material.meshUnavailable')); return;
      }
      let info: MaterialPreviewState;
      try {
        info = await client.call<MaterialPreviewState>('preview.material.get', {
          targetId: target.targetId, targetGeneration: target.generation,
        }, { signal });
      } catch (error: unknown) {
        if (!signal.aborted && !cancelled) {
          setFailure(normalizeMaterialPreviewError(error, true) ?? { hint: String(error), compile: true });
        }
        return;
      }
      if (signal.aborted) return;
      const infoError = normalizeMaterialPreviewError(
        (info as MaterialPreviewState & { error?: unknown; compileError?: unknown; shaderError?: unknown }).compileError
        ?? (info as MaterialPreviewState & { error?: unknown; compileError?: unknown; shaderError?: unknown }).shaderError
        ?? (info as MaterialPreviewState & { error?: unknown; compileError?: unknown; shaderError?: unknown }).error,
        true,
      );
      if (infoError) {
        setFailure(infoError);
        return;
      }
      const camera = await client.getCamera({ targetId: target.targetId, targetGeneration: target.generation, signal });
      if (signal.aborted) return;
      if (!(camera?.camera as { pivot?: unknown } | undefined)?.pivot && info.center.length === 3)
        await commitPreviewCameraPivot(client, target, info.center as [number, number, number], { signal });
      const pose = await rememberInitialPreviewCamera(client, target, { signal });
      if (signal.aborted) return;
      setMaterial(info); setInitialPose(pose ?? null); setRestoreError('');
      if (typeof client.getViewportOutput === 'function') {
        void client.capabilities()
          .then(capabilities => {
            if (!capabilities || typeof capabilities !== 'object' || !('operations' in capabilities) || !Array.isArray(capabilities.operations) || !capabilities.operations.includes('viewport.output.get')) return null;
            return client.getViewportOutput({ targetId: target.targetId, targetGeneration: target.generation, signal, reportError: false });
          })
          .then(value => { if (!signal.aborted) setOutputInspection(value); })
          .catch(() => { if (!signal.aborted) setOutputInspection(null); });
      }
      ready = true; attachInput();
    })().catch((error: unknown) => {
      if (!signal.aborted) setRestoreError(error instanceof Error ? error.message : String(error));
    });
    const observer = document && typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
        if (pageActive()) attachInput();
        else detachInput();
      })
      : undefined;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-forgeax-view-active-page'] });
    return () => {
      cancelled = true;
      if (frameErrorTimer !== undefined) clearTimeout(frameErrorTimer);
      container.removeEventListener('forgeax:render-error', onRenderError);
      observation.dispose();
      if (observationRef.current === observation) observationRef.current = null;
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
    inputControllerFactory,
    reader, visible, subject?.guid,
  ]);

  const restoreView = () => {
    const target = preview?.target;
    const signal = observationRef.current?.signal;
    if (!target || initialPose == null || busyRef.current || !signal || signal.aborted) return;
    busyRef.current = true;
    setRestoring(true);
    setRestoreError('');
    void Promise.resolve(rotationRef.current?.settle())
      .then(() => controllerRef.current?.finish?.())
      .then(async () => {
        signal.throwIfAborted();
        const info = await client.call<MaterialPreviewState>('preview.material.reset', { targetId: target.targetId, targetGeneration: target.generation }, { signal });
        signal.throwIfAborted(); setMaterial(info);
        await restorePreviewCamera(client, target, initialPose, { signal });
      })
      .catch((error: unknown) => {
        if (!signal.aborted) setRestoreError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (!signal.aborted) { busyRef.current = false; setRestoring(false); } });
  };

  const changeMesh = (mesh: MaterialPreviewMesh) => {
    const target = preview?.target, signal = observationRef.current?.signal;
    if (!target || !material || material.mesh === mesh || busyRef.current || !signal || signal.aborted) return;
    busyRef.current = true; setRestoring(true); setRestoreError('');
    void Promise.resolve(rotationRef.current?.settle()).then(() => controllerRef.current?.finish?.())
      .then(() => { signal.throwIfAborted(); return client.call<MaterialPreviewState>('preview.material.set', {
        targetId: target.targetId, targetGeneration: target.generation, mesh,
      }, { signal }); })
      .then(info => { if (!signal.aborted) setMaterial(info); })
      .catch(error => { if (!signal.aborted) setRestoreError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!signal.aborted) { busyRef.current = false; setRestoring(false); } });
  };

  const changeBackdrop = (backdrop: MaterialPreviewBackdrop) => {
    const target = preview?.target, signal = observationRef.current?.signal;
    if (!target || !material || material.backdrop === backdrop || busyRef.current || !signal || signal.aborted) return;
    busyRef.current = true; setRestoring(true); setRestoreError('');
    void Promise.resolve(rotationRef.current?.settle()).then(() => controllerRef.current?.finish?.())
      .then(() => { signal.throwIfAborted(); return client.call<MaterialPreviewState>('preview.material.set', {
        targetId: target.targetId, targetGeneration: target.generation, backdrop,
      }, { signal }); })
      .then(info => { if (!signal.aborted) setMaterial(info); })
      .catch(error => { if (!signal.aborted) setRestoreError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!signal.aborted) { busyRef.current = false; setRestoring(false); } });
  };

  const changeOutput = (mode: ViewportOutputMode) => {
    const target = preview?.target, signal = observationRef.current?.signal;
    if (!target || outputPending || !signal || signal.aborted) return;
    setOutputPending(true);
    void client.call<ViewportOutputInspection>('viewport.output.set', {
      targetId: target.targetId, targetGeneration: target.generation, mode,
    }, { signal, reportError: false })
      .then(value => { if (!signal.aborted) { setOutputInspection(value); setRestoreError(''); } })
      .catch(error => { if (!signal.aborted) setRestoreError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!signal.aborted) setOutputPending(false); });
  };

  const copyFailureDiagnostics = (targetFailure: MaterialPreviewFailure) => {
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
    const projectId = workspace?.project?.id;
    const task = typeof client.openAsset === 'function'
      ? client.openAsset(subject.guid, { projectId, tabId: VIEW_WORKSPACE_TAB_ID })
      : client.call('asset.open', { projectId, tabId: VIEW_WORKSPACE_TAB_ID, guid: subject.guid });
    void Promise.resolve(task)
      .catch(error => {
        setFailure(normalizeMaterialPreviewError(error, true) ?? { hint: String(error) });
      })
      .finally(() => setRetrying(false));
  };

  const renderFailureCard = (targetFailure: MaterialPreviewFailure) => {
    const title = targetFailure.deviceLost
      ? t('material.deviceLostTitle')
      : targetFailure.compile
        ? t('material.compileFailedTitle')
        : t('material.previewUnavailable');
    const message = targetFailure.hint ?? targetFailure.expected
      ?? (targetFailure.compile ? t('material.compileFailedDescription') : t('material.previewCapabilityMissing'));
    return (
      <EmptyState
        className="fx-material-preview-error"
        role="alert"
        data-testid="material-preview-error"
        data-error-code={targetFailure.code}
        icon={<AlertTriangle className="fx-icon" aria-hidden />}
        title={title}
        description={(
          <div className="fx-preview-error-card__body">
            {targetFailure.code ? (
              <code className="fx-preview-error-card__code">{targetFailure.code}</code>
            ) : null}
            <p className="fx-preview-error-card__message">{message}</p>
          </div>
        )}
        action={(
          <div className="fx-preview-error-card__actions">
            <Button
              variant="secondary"
              size="compact"
              data-testid="material-preview-copy-error"
              leadingIcon={copiedError ? <Check className="fx-icon" aria-hidden /> : <Copy className="fx-icon" aria-hidden />}
              onClick={() => copyFailureDiagnostics(targetFailure)}
            >
              {copiedError ? t('material.copiedDiagnostics') : t('material.copyDiagnostics')}
            </Button>
            {subject?.guid ? (
              <Button
                variant="primary"
                size="compact"
                data-testid="material-preview-retry"
                disabled={retrying}
                loading={retrying}
                leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
                onClick={retryPreview}
              >
                {t('material.retryPreview')}
              </Button>
            ) : null}
          </div>
        )}
      />
    );
  };

  if (!subject) {
    return <PreviewEmpty title={t('material.previewEmpty')} description={t('material.previewEmptyDescription')} />;
  }
  if (!preview?.target) {
    return (
      <div className="fx-asset-viewer fx-asset-preview fx-material-preview fx-ui" data-testid="panel-material-preview">
        {bindingFailure ? (
          renderFailureCard(bindingFailure)
        ) : (
          <EmptyState
            title={t('material.previewUnavailable')}
            description={t('material.previewCapabilityMissing')}
          />
        )}
      </div>
    );
  }
  return (
    <div className="fx-asset-viewer fx-asset-preview fx-material-preview fx-ui" data-testid="panel-material-preview">
      <Toolbar className="fx-toolbar--viewport fx-material-preview-toolbar" aria-label={t('material.previewTitle')}>
        <Tooltip title={t('material.restoreView')} description={t('material.restoreViewDescription')} placement="bottom" portaled>
          <IconButton
            label={t('material.restoreView')}
            title=""
            icon={<RotateCcw className="fx-icon" />}
            size="compact"
            variant="secondary"
            data-testid="material-restore-view"
            disabled={initialPose == null || restoring || Boolean(activeFailure)}
            onClick={restoreView}
          />
        </Tooltip>
        <MaterialPreviewMeshControls mesh={material?.mesh} backdrop={material?.backdrop} disabled={!material || restoring || Boolean(activeFailure)} onChange={changeMesh} onBackdropChange={changeBackdrop} />
        <ViewportOutputMenu
          value={outputInspection?.requestedMode ?? 'lit'}
          busy={outputPending}
          disabled={Boolean(activeFailure) || (outputInspection !== null && !outputInspection.enabled)}
          unavailable={outputInspection?.activePath === 'unavailable'}
          caveats={outputInspection?.caveats ?? []}
          testId="material-viewport-output"
          onSelect={changeOutput}
          labels={{
            title: t('material.outputMode'),
            description: t('material.outputModeDescription'),
            groupLighting: t('material.outputGroupLighting'),
            groupBuffers: t('material.outputGroupBuffers'),
            unavailable: t('material.outputUnavailable'),
            modes: {
              lit: t('material.outputLit'),
              'lighting-only': t('material.outputLightingOnly'),
              overview: t('material.outputOverview'),
              'base-color': t('material.outputBaseColor'),
              'world-normal': t('material.outputWorldNormal'),
              'geometric-normal': t('material.outputGeometricNormal'),
              metallic: t('material.outputMetallic'),
              roughness: t('material.outputRoughness'),
              'material-ao': t('material.outputMaterialAo'),
              'screen-ao': t('material.outputScreenAo'),
              emissive: t('material.outputEmissive'),
              depth: t('material.outputDepth'),
            },
          }}
        />
      </Toolbar>
      {restoreError && !activeFailure ? (
        <p className="fx-material-restore-error" role="alert">{restoreError}</p>
      ) : null}
      <div
        ref={containerRef}
        className="fx-asset-preview-surface"
        data-forgeax-asset-preview={preview.target.targetId}
        hidden={Boolean(activeFailure)}
      />
      {activeFailure ? renderFailureCard(activeFailure) : null}
    </div>
  );
}
