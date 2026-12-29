import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Box, Eye, Grid2X2, RotateCcw, ScanLine } from 'lucide-react';
import { IconButton, MenuDropdown, PreviewStatsOverlay, Toolbar, Tooltip, useOverlayRoot, usePanelVisible, ViewportOutputMenu } from '@forgeax/view-components';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import type { ViewportOutputInspection, ViewportOutputMode, WorkspacePreview, WorkspacePreviewDisplay, WorkspacePreviewDisplayOptions } from '@forgeax/view-workspace-core/contract';
import { meshPreviewFactRows, previewFactValue } from '@forgeax/view-workspace-core/preview-facts';
import { selectWorkspaceResourcePreview, selectWorkspaceResourceSubject } from '@forgeax/view-workspace-core/resource-open';
import { createWorkspaceObservation, type WorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { PAGE_TYPE } from '../identity.ts';
import { useTranslation } from '../i18n/useTranslation';
import { MeshUvOverlay } from './MeshUvOverlay';
import type { UvViewport } from './uv-viewport';

const HUD_MARGIN = 8;
const HUD_MAX_WIDTH = 280;

type HudBounds = { left: number; top: number; width: number; height: number };

function isMeshPageActive(doc: Document | null | undefined): boolean {
  const active = doc?.documentElement?.dataset?.forgeaxViewActivePage;
  return active === undefined || active === PAGE_TYPE;
}

export function MeshDisplayControls({ client, preview, reader, surfaceRef, surfaceElement, surfaceHidden = false, resetDisabled, onReset }: {
  client: ViewWorkspaceClient; preview: WorkspacePreview; reader: WorkspaceStateReader;
  surfaceRef?: RefObject<HTMLDivElement | null>; surfaceElement?: HTMLElement | null; surfaceHidden?: boolean;
  resetDisabled: boolean; onReset: () => void;
}) {
  const { t } = useTranslation();
  const visible = usePanelVisible();
  const overlayRoot = useOverlayRoot();
  const [pageActive, setPageActive] = useState(() => isMeshPageActive(typeof document === 'undefined' ? undefined : document));
  const [hudBounds, setHudBounds] = useState<HudBounds | null>(null);
  const [display, setDisplay] = useState<WorkspacePreviewDisplay>();
  const [outputInspection, setOutputInspection] = useState<ViewportOutputInspection | null>(null);
  const [outputPending, setOutputPending] = useState(false);
  const [stats, setStats] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [uvSelection, setUvSelection] = useState<{ binding: string; channel: number; viewport: UvViewport | null } | null>(null);
  const [uvLayout, setUvLayout] = useState<NonNullable<WorkspacePreviewDisplay['uv']>['layout']>();
  const [uvError, setUvError] = useState('');
  const [uvPending, setUvPending] = useState(false);
  const observationRef = useRef<ReturnType<typeof createWorkspaceObservation> | undefined>(undefined);
  const target = preview.target;
  const guid = preview.asset?.guid;
  const publication = preview.assetBinding?.publication;
  const bindingKey = JSON.stringify(publication ?? preview.assetBinding?.meta ?? null);
  const uvChannel = uvSelection?.binding === bindingKey ? uvSelection.channel : null;
  const changeUvViewport = useCallback((viewport: UvViewport | null) => {
    setUvSelection(current => current?.binding === bindingKey && current.channel === uvChannel ? { ...current, viewport } : current);
  }, [bindingKey, uvChannel]);
  useEffect(() => {
    setUvSelection(current => current && current.binding !== bindingKey ? null : current);
  }, [bindingKey]);
  useEffect(() => {
    if (!visible) return;
    const observation = createWorkspaceObservation(reader, state => {
      const current = selectWorkspaceResourcePreview(state, guid)?.target;
      return selectWorkspaceResourceSubject(state, ['mesh'])?.guid === guid && current?.targetId === target.targetId && current?.generation === target.generation;
    });
    observationRef.current = observation;
    setPending(false);
    void client.capabilities().then(capabilities => {
      if (!capabilities || typeof capabilities !== 'object' || !('operations' in capabilities) || !Array.isArray(capabilities.operations) || !capabilities.operations.includes('preview.display.get')) return undefined;
      return client.getPreviewDisplay({ targetId: target.targetId, targetGeneration: target.generation, signal: observation.signal, reportError: false });
    })
      .then(value => { if (!observation.signal.aborted) { setDisplay(value); setError(''); } })
      .catch(reason => { if (!observation.signal.aborted) { setDisplay(undefined); setError(String(reason instanceof Error ? reason.message : reason)); } });
    if (typeof client.getViewportOutput === 'function') {
      void client.capabilities()
        .then(capabilities => {
          if (!capabilities || typeof capabilities !== 'object' || !('operations' in capabilities) || !Array.isArray(capabilities.operations) || !capabilities.operations.includes('viewport.output.get')) return null;
          return client.getViewportOutput({ targetId: target.targetId, targetGeneration: target.generation, signal: observation.signal, reportError: false });
        })
        .then(value => { if (!observation.signal.aborted) setOutputInspection(value); })
        .catch(() => { if (!observation.signal.aborted) setOutputInspection(null); });
    }
    return () => { observation.dispose(); observationRef.current = undefined; };
  }, [client, reader, target.targetId, target.generation, guid, visible, bindingKey]);
  useEffect(() => {
    const surface = surfaceElement ?? surfaceRef?.current ?? null;
    if (!surface) return;
    if (display?.mode === 'wireframe') surface.dataset.forgeaxMeshWireframe = 'true';
    else delete surface.dataset.forgeaxMeshWireframe;
    return () => { delete surface.dataset.forgeaxMeshWireframe; };
  }, [display?.mode, surfaceElement, surfaceRef]);

  useEffect(() => {
    setUvLayout(undefined);
    setUvError('');
    setUvPending(false);
    if (!visible || uvChannel === null) return;
    const observation = createWorkspaceObservation(reader, state => {
      const current = selectWorkspaceResourcePreview(state, guid);
      return selectWorkspaceResourceSubject(state, ['mesh'])?.guid === guid
        && current?.target.targetId === target.targetId && current.target.generation === target.generation
        && JSON.stringify(current.assetBinding?.publication ?? current.assetBinding?.meta ?? null) === bindingKey;
    });
    setUvPending(true);
    void client.getPreviewDisplay({ targetId: target.targetId, targetGeneration: target.generation, uvChannel, signal: observation.signal, reportError: false })
      .then(value => {
        if (observation.signal.aborted) return;
        const layout = value.uv?.layout;
        if (!layout || layout.channel !== uvChannel || JSON.stringify(layout.assetBinding.publication ?? layout.assetBinding.meta ?? null) !== bindingKey)
          throw new Error(t('mesh.uvBindingChanged'));
        setUvLayout(layout);
      })
      .catch(reason => { if (!observation.signal.aborted) setUvError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (!observation.signal.aborted) setUvPending(false); });
    return () => observation.dispose();
  }, [client, reader, target.targetId, target.generation, guid, visible, bindingKey, uvChannel, t]);
  const change = (options: WorkspacePreviewDisplayOptions) => {
    const signal = observationRef.current?.signal;
    if (!signal || signal.aborted || pending || !display) return;
    setPending(true);
    void client.setPreviewDisplay(options, { targetId: target.targetId, targetGeneration: target.generation, signal, reportError: false })
      .then(value => { if (!signal.aborted) { setDisplay(value); setError(''); } })
      .catch(reason => { if (!signal.aborted) setError(String(reason instanceof Error ? reason.message : reason)); })
      .finally(() => { if (!signal.aborted) setPending(false); });
  };
  const changeOutput = (mode: ViewportOutputMode) => {
    const signal = observationRef.current?.signal;
    if (!signal || signal.aborted || outputPending) return;
    setOutputPending(true);
    void client.call<ViewportOutputInspection>('viewport.output.set', { targetId: target.targetId, targetGeneration: target.generation, mode }, { signal, reportError: false })
      .then(value => { if (!signal.aborted) { setOutputInspection(value); setError(''); } })
      .catch(reason => { if (!signal.aborted) setError(String(reason instanceof Error ? reason.message : reason)); })
      .finally(() => { if (!signal.aborted) setOutputPending(false); });
  };
  useLayoutEffect(() => {
    const surface = surfaceElement ?? surfaceRef?.current ?? null;
    const doc = surface?.ownerDocument ?? (typeof document === 'undefined' ? null : document);
    const syncActive = () => setPageActive(isMeshPageActive(doc));
    syncActive();
    const activeObserver = doc && typeof MutationObserver === 'function'
      ? new MutationObserver(syncActive)
      : undefined;
    if (doc) {
      activeObserver?.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-forgeax-view-active-page'] });
    }
    if (!surface || !visible || surfaceHidden) {
      setHudBounds(null);
      return () => activeObserver?.disconnect();
    }
    const measure = () => {
      const rect = surface.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const next: HudBounds = {
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
        setHudBounds((current) =>
          current && current.left === next.left && current.top === next.top
            && current.width === next.width && current.height === next.height
            ? current : next,
        );
      } else {
        setHudBounds((current) => (current === null ? current : null));
      }
    };
    measure();
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    resizeObserver?.observe(surface);
    const win = doc?.defaultView;
    win?.addEventListener('resize', measure);
    win?.addEventListener('scroll', measure, true);
    return () => {
      activeObserver?.disconnect();
      resizeObserver?.disconnect();
      win?.removeEventListener('resize', measure);
      win?.removeEventListener('scroll', measure, true);
    };
  }, [surfaceElement, surfaceRef, visible, surfaceHidden, pageActive]);
  const unavailable = t('mesh.valueUnavailable');
  const showHud = visible && pageActive && !surfaceHidden;
  const showUv = Boolean(
    uvLayout && showHud && uvLayout.channel === uvChannel
    && JSON.stringify(uvLayout.assetBinding.publication ?? uvLayout.assetBinding.meta ?? null) === bindingKey,
  );
  const hudContent = (stats || showUv) && showHud ? (
    <>
      {stats && <PreviewStatsOverlay label={t('mesh.statistics')} rows={meshPreviewFactRows(preview.assetBinding).map(row => ({
        id: row.key, label: t(`mesh.stats.${row.key}`), value: previewFactValue(row.value, unavailable, t('mesh.present'), t('mesh.none')),
      }))} />}
      {showUv && uvLayout ? <MeshUvOverlay layout={uvLayout} viewport={uvSelection?.viewport ?? null} onViewportChange={changeUvViewport} /> : null}
    </>
  ) : null;
  const portalTarget = overlayRoot ?? (typeof document === 'undefined' ? null : document.body);
  const canPortal = Boolean(hudBounds && hudBounds.width > 0 && hudBounds.height > 0 && portalTarget);
  const hudNode = hudContent ? (
    canPortal && hudBounds && portalTarget
      ? createPortal(
          <div
            className="fx-mesh-preview-hud fx-mesh-preview-hud--portaled fx-ui"
            style={{
              left: hudBounds.left + HUD_MARGIN,
              top: hudBounds.top + HUD_MARGIN,
              width: Math.min(HUD_MAX_WIDTH, Math.max(0, hudBounds.width - HUD_MARGIN * 2)),
              maxHeight: Math.max(0, hudBounds.height - HUD_MARGIN * 2),
            }}
          >
            {hudContent}
          </div>,
          portalTarget,
        )
      : <div className="fx-mesh-preview-hud">{hudContent}</div>
  ) : null;
  const displayErrorText = uvError || error;
  const displayErrorNode = displayErrorText && showHud ? (
    canPortal && hudBounds && portalTarget
      ? createPortal(
          <p
            className="fx-mesh-display-error fx-mesh-display-error--portaled fx-ui"
            role="alert"
            style={{
              left: hudBounds.left + HUD_MARGIN,
              top: hudBounds.top + hudBounds.height - HUD_MARGIN,
              width: Math.max(0, hudBounds.width - HUD_MARGIN * 2),
            }}
          >
            <ScanLine className="fx-icon" />
            {displayErrorText}
          </p>,
          portalTarget,
        )
      : <p className="fx-mesh-display-error" role="alert"><ScanLine className="fx-icon" />{displayErrorText}</p>
  ) : null;
  return <>
    {hudNode}
    <Toolbar className="fx-toolbar--viewport fx-mesh-preview-toolbar" aria-label={t('mesh.previewOptions')}>
      <Tooltip title={t('mesh.viewMode')} description={t('mesh.viewModeDescription')} placement="bottom" portaled>
        <MenuDropdown label={t('mesh.viewMode')} trigger={<IconButton label={t('mesh.viewMode')} title="" icon={<Box className="fx-icon" />} variant="secondary" size="compact" />} items={[
          { id: 'material', label: t('mesh.materialMode'), selection: 'radio', checked: display?.mode === 'material', disabled: !display || pending, onSelect: () => change({ mode: 'material' }) },
          { id: 'wireframe', label: t('mesh.wireframe'), selection: 'radio', checked: display?.mode === 'wireframe', disabled: !display?.capabilities.wireframe || pending, onSelect: () => change({ mode: 'wireframe' }) },
        ]} />
      </Tooltip>
      <ViewportOutputMenu
        value={outputInspection?.requestedMode ?? 'lit'}
        busy={outputPending}
        disabled={outputInspection !== null && !outputInspection.enabled}
        unavailable={outputInspection?.activePath === 'unavailable'}
        caveats={outputInspection?.caveats ?? []}
        testId="mesh-viewport-output"
        onSelect={changeOutput}
        labels={{
          title: t('mesh.outputMode'),
          description: t('mesh.outputModeDescription'),
          groupLighting: t('mesh.outputGroupLighting'),
          groupBuffers: t('mesh.outputGroupBuffers'),
          unavailable: t('mesh.outputUnavailable'),
          modes: {
            lit: t('mesh.outputLit'),
            'lighting-only': t('mesh.outputLightingOnly'),
            overview: t('mesh.outputOverview'),
            'base-color': t('mesh.outputBaseColor'),
            'world-normal': t('mesh.outputWorldNormal'),
            'geometric-normal': t('mesh.outputGeometricNormal'),
            metallic: t('mesh.outputMetallic'),
            roughness: t('mesh.outputRoughness'),
            'material-ao': t('mesh.outputMaterialAo'),
            'screen-ao': t('mesh.outputScreenAo'),
            emissive: t('mesh.outputEmissive'),
            depth: t('mesh.outputDepth'),
          },
        }}
      />
      <Tooltip title={t('mesh.uv')} description={!display?.uv ? t('mesh.valueUnavailable') : !display.uv.channels.length ? t('mesh.noUv') : t('mesh.uvDescription')} placement="bottom" portaled>
        <MenuDropdown label={t('mesh.uv')} trigger={<IconButton label={t('mesh.uv')} title="" icon={<Grid2X2 className="fx-icon" />} variant="secondary" size="compact" data-testid="mesh-uv-menu" disabled={!display?.uv?.channels.length} aria-busy={uvPending} />} items={[
          { id: 'uv-none', label: t('mesh.none'), selection: 'radio', checked: uvChannel === null, onSelect: () => setUvSelection(null) },
          ...(display?.uv?.channels ?? []).map(channel => ({ id: `uv-${channel}`, label: t('mesh.uvChannel', { channel }), selection: 'radio' as const, checked: uvChannel === channel, onSelect: () => setUvSelection({ binding: bindingKey, channel, viewport: null }) })),
        ]} />
      </Tooltip>
      <Tooltip title={t('mesh.show')} description={t('mesh.showDescription')} placement="bottom" portaled>
        <MenuDropdown label={t('mesh.show')} trigger={<IconButton label={t('mesh.show')} title="" icon={<Eye className="fx-icon" />} variant="secondary" size="compact" />} items={[
          { id: 'collision', label: t('mesh.collision'), selection: 'checkbox', checked: display?.collision, closeOnSelect: false, disabled: !display?.capabilities.collision || pending, buttonProps: { title: meshPreviewFactRows(preview.assetBinding).some(row => row.key === 'collisionData' && row.value === false) ? t('mesh.noCollision') : !display ? unavailable : undefined }, onSelect: () => change({ collision: !display?.collision }) },
          { id: 'bounds', label: t('mesh.bounds'), selection: 'checkbox', checked: display?.bounds, closeOnSelect: false, disabled: !display?.capabilities.bounds || pending, onSelect: () => change({ bounds: !display?.bounds }) },
          { type: 'separator' },
          { id: 'statistics', label: t('mesh.statistics'), selection: 'checkbox', checked: stats, closeOnSelect: false, onSelect: () => setStats(value => !value) },
        ]} />
      </Tooltip>
      <Tooltip title={t('mesh.resetView')} description={t('mesh.resetViewDescription')} placement="bottom" portaled>
        <IconButton label={t('mesh.resetView')} title="" icon={<RotateCcw className="fx-icon" />} size="compact" variant="secondary" data-testid="mesh-reset-view" disabled={resetDisabled} onClick={onReset} />
      </Tooltip>
    </Toolbar>
    {displayErrorNode}
  </>;
}
