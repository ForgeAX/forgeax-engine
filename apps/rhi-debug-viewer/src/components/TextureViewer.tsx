import type { RhiDebugError } from '@forgeax/engine-rhi-debug';
import { Button, EmptyState, Field, Select, Spinner, TextInput } from '@forgeax/view-components';
import {
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { drawCallTextures, resolveTextureResource } from '../draw-call-resources';
import { type Translate, useViewerTranslation } from '../i18n';
import { useSelection } from '../selection-context';
import {
  capabilityAnchor,
  drawCallViewerAnchor,
  readbackDomainAnchor,
  rtStatusAnchor,
  texelInfoAnchor,
  textureSliceAnchor,
  textureZoomAnchor,
} from '../selectors';
import {
  classifyReadbackDomain,
  DEFAULT_TEXTURE_VIEW_STATE,
  type DecodedTextureReadback,
  formatStatValue,
  MAX_EXPOSURE_EV,
  MIN_EXPOSURE_EV,
  type ProjectedTexturePreview,
  pointerToTexelCoords,
  projectTexturePreview,
  readTexelSample,
  summarizeImageStats,
  type TexelHoverSample,
  type TextureChannel,
  type TextureTonemap,
  type TextureViewState,
  textureAspectOptions,
  textureDescriptorFacts,
} from '../texture-view-state';
import {
  useInspectWork,
  useReadResource,
  useViewerCapability,
  useViewerContext,
  useViewModel,
} from '../viewer-context';

type PixelStatus = 'no-rt' | 'no-webgpu' | 'loading' | 'ok' | 'error';

function pixelStatusText(status: PixelStatus, t: Translate): string {
  switch (status) {
    case 'ok':
      return t('pixelsReady');
    case 'no-webgpu':
      return t('noWebgpu');
    case 'no-rt':
      return t('noRt');
    default:
      return t(status);
  }
}

interface TexturePan {
  readonly x: number;
  readonly y: number;
}

interface TextureDrag {
  readonly pointerId: number;
  readonly originX: number;
  readonly originY: number;
  readonly pan: TexturePan;
}

const ZERO_TEXTURE_PAN: TexturePan = { x: 0, y: 0 };
const MIN_TEXTURE_ZOOM = 1;
const MAX_TEXTURE_ZOOM = 65_536;
const WHEEL_ZOOM_RATE = 0.002;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function TextureDisplayControls(props: {
  readonly t: Translate;
  readonly viewState: TextureViewState;
  readonly setViewState: Dispatch<SetStateAction<TextureViewState>>;
}) {
  const { t, viewState, setViewState } = props;
  const evText =
    viewState.exposureEv > 0
      ? `+${viewState.exposureEv.toFixed(1)}`
      : viewState.exposureEv.toFixed(1);
  return (
    <div className="forgeax-texture-controls border-b border-border py-fx-8">
      <Field label={t('tonemap')} htmlFor="rhi-texture-tonemap">
        <Select
          id="rhi-texture-tonemap"
          value={viewState.tonemap}
          onChange={(event) =>
            setViewState((state) => ({
              ...state,
              tonemap: event.target.value as TextureTonemap,
            }))
          }
        >
          <option value="clamp">{t('tonemapClamp')}</option>
          <option value="auto">{t('tonemapAuto')}</option>
          <option value="reinhard">{t('tonemapReinhard')}</option>
        </Select>
      </Field>
      <Field label={`${t('exposureEv')} (${evText})`} htmlFor="rhi-texture-exposure">
        <input
          id="rhi-texture-exposure"
          aria-label={t('exposureEv')}
          type="range"
          min={MIN_EXPOSURE_EV}
          max={MAX_EXPOSURE_EV}
          step={0.5}
          value={viewState.exposureEv}
          onChange={(event) => {
            const value = Number(event.target.value);
            if (!Number.isFinite(value)) return;
            setViewState((state) => ({
              ...state,
              exposureEv: clamp(value, MIN_EXPOSURE_EV, MAX_EXPOSURE_EV),
            }));
          }}
        />
      </Field>
      <Field label={t('channel')} htmlFor="rhi-texture-channel">
        <Select
          id="rhi-texture-channel"
          value={viewState.channel}
          onChange={(event) =>
            setViewState((state) => ({
              ...state,
              channel: event.target.value as TextureChannel,
            }))
          }
        >
          <option value="rgb">{t('channelRgb')}</option>
          <option value="r">{t('channelR')}</option>
          <option value="g">{t('channelG')}</option>
          <option value="b">{t('channelB')}</option>
          <option value="a">{t('channelA')}</option>
          <option value="luma">{t('channelLuma')}</option>
          <option value="velocity-r32u">{t('channelVelocity')}</option>
        </Select>
      </Field>
      <label className="flex items-center gap-fx-4 text-caption text-muted-foreground">
        <input
          id="rhi-texture-nan"
          type="checkbox"
          checked={viewState.highlightNonFinite}
          onChange={(event) =>
            setViewState((state) => ({
              ...state,
              highlightNonFinite: event.target.checked,
            }))
          }
        />
        <span>{t('highlightNonFinite')}</span>
      </label>
      <label className="flex items-center gap-fx-4 text-caption text-muted-foreground">
        <input
          id="rhi-texture-tile"
          type="checkbox"
          checked={viewState.tileEnabled}
          onChange={(event) =>
            setViewState((state) => ({
              ...state,
              tileEnabled: event.target.checked,
            }))
          }
        />
        <span>{t('atlasTile')}</span>
      </label>
      {viewState.tileEnabled && (
        <>
          <Field label={t('tileWidth')} htmlFor="rhi-texture-tile-w">
            <TextInput
              id="rhi-texture-tile-w"
              aria-label={t('tileWidth')}
              className="font-mono"
              size={3}
              value={viewState.tileWidth}
              onChange={(event) =>
                setViewState((state) => ({
                  ...state,
                  tileWidth: parsePositiveInt(event.target.value, state.tileWidth),
                }))
              }
            />
          </Field>
          <Field label={t('tileHeight')} htmlFor="rhi-texture-tile-h">
            <TextInput
              id="rhi-texture-tile-h"
              aria-label={t('tileHeight')}
              className="font-mono"
              size={3}
              value={viewState.tileHeight}
              onChange={(event) =>
                setViewState((state) => ({
                  ...state,
                  tileHeight: parsePositiveInt(event.target.value, state.tileHeight),
                }))
              }
            />
          </Field>
          <Field label={t('tileIndex')} htmlFor="rhi-texture-tile-index">
            <TextInput
              id="rhi-texture-tile-index"
              aria-label={t('tileIndex')}
              className="font-mono"
              size={4}
              value={viewState.tileIndex}
              onChange={(event) =>
                setViewState((state) => ({
                  ...state,
                  tileIndex: parseNonNegativeInt(event.target.value, state.tileIndex),
                }))
              }
            />
          </Field>
        </>
      )}
    </div>
  );
}

function TextureStatusOverlay(props: {
  readonly pixelStatus: PixelStatus;
  readonly readbackError: RhiDebugError | null;
  readonly t: Translate;
}) {
  const { pixelStatus, readbackError, t } = props;
  if (pixelStatus === 'ok') return null;
  return (
    <div className="forgeax-texture-overlay" data-forgeax-texture-overlay={pixelStatus}>
      {pixelStatus === 'no-webgpu' ? (
        <div className="min-w-0 w-full max-w-md space-y-fx-4">
          <strong>{t('pixelsUnavailable')}</strong>
          <p className="text-muted-foreground">{t('structureAvailable')}</p>
          {readbackError !== null && (
            <div
              className="text-danger min-w-0 space-y-fx-4"
              data-forgeax-readback-error={readbackError.code}
            >
              <strong>{readbackError.code}</strong>
              <p
                className="forgeax-error-detail font-mono text-caption"
                data-forgeax-readback-detail
              >
                {JSON.stringify(readbackError.detail)}
              </p>
              <p data-forgeax-readback-expected>{readbackError.expected}</p>
              <p data-forgeax-readback-hint>{readbackError.hint}</p>
            </div>
          )}
        </div>
      ) : pixelStatus === 'no-rt' ? (
        <div className="text-muted-foreground">
          <p className="font-medium text-foreground">{t('replayReady')}</p>
          <p className="mt-fx-4">{t('chooseTexture')}</p>
        </div>
      ) : pixelStatus === 'loading' ? (
        <div data-forgeax-texture-loading-overlay="">
          <Spinner label={t('replaying')} />
          <p className="mt-fx-12 font-medium text-foreground">{t('replaying')}</p>
          <p className="mt-fx-4 text-muted-foreground">{t('keepViewport')}</p>
        </div>
      ) : (
        <div
          className="text-danger min-w-0 w-full max-w-md space-y-fx-4"
          data-forgeax-readback-error={readbackError?.code ?? 'readback-failed'}
        >
          <strong>{readbackError?.code ?? 'readback-failed'}</strong>
          <p className="forgeax-error-detail font-mono text-caption" data-forgeax-readback-detail>
            {readbackError === null ? t('pixelFailed') : JSON.stringify(readbackError.detail)}
          </p>
          <p data-forgeax-readback-expected>{readbackError?.expected ?? t('successfulReadback')}</p>
          <p data-forgeax-readback-hint>{readbackError?.hint ?? t('retryReadback')}</p>
        </div>
      )}
    </div>
  );
}

function formatDomainLabel(
  domain: ReturnType<typeof classifyReadbackDomain>,
  t: Translate,
): string {
  switch (domain) {
    case 'linear-hdr':
      return t('domainLinearHdr');
    case 'depth-stencil':
      return t('domainDepthStencil');
    case 'integer':
      return t('domainInteger');
    default:
      return t('domainUnormSrgb');
  }
}

function TextureReadout(props: {
  readonly preview: ProjectedTexturePreview | null;
  readonly hoverSample: TexelHoverSample | null;
  readonly pixelStatus: PixelStatus;
  readonly t: Translate;
}) {
  const { preview, hoverSample, pixelStatus, t } = props;
  const statsSummary = preview?.stats ? summarizeImageStats(preview.stats) : null;
  const readoutText =
    preview === null
      ? pixelStatus === 'loading'
        ? t('automaticReadback')
        : t('noTexels')
      : hoverSample !== null
        ? hoverSample.floatRgba !== null
          ? t('hoverTexelFloat', {
              width: preview.width,
              height: preview.height,
              x: hoverSample.x,
              y: hoverSample.y,
              rgba8: hoverSample.rgba8.join(', '),
              floatValues: hoverSample.floatRgba.map(formatStatValue).join(', '),
            })
          : t('hoverTexel', {
              width: preview.width,
              height: preview.height,
              x: hoverSample.x,
              y: hoverSample.y,
              rgba8: hoverSample.rgba8.join(', '),
            })
        : t('firstTexel', {
            width: preview.width,
            height: preview.height,
            values: Array.from(preview.rgba.slice(0, 4)).join(', '),
          });
  return (
    <div className="flex flex-wrap items-center gap-x-fx-12 gap-y-fx-4 text-caption text-muted-foreground">
      <span className="font-mono" {...{ [texelInfoAnchor()]: '' }}>
        {readoutText}
      </span>
      {statsSummary !== null && (
        <span className="font-mono">
          {t('textureStats', {
            min: statsSummary.min,
            mean: statsSummary.mean,
            max: statsSummary.max,
            nonFinite: statsSummary.nonFinite,
          })}
        </span>
      )}
      {preview?.tileError !== null && preview?.tileError !== undefined && (
        <span className="text-danger">{preview.tileError}</span>
      )}
    </div>
  );
}

function TextureSubresourceControls(props: {
  readonly t: Translate;
  readonly viewState: TextureViewState;
  readonly setViewState: Dispatch<SetStateAction<TextureViewState>>;
  readonly resetViewTransform: (zoom: TextureViewState['zoom']) => void;
  readonly mipLevelCount: number;
  readonly arrayLayerCount: number;
  readonly aspectOptions: readonly GPUTextureAspect[];
  readonly effectiveAspect: GPUTextureAspect;
}) {
  const {
    t,
    viewState,
    setViewState,
    resetViewTransform,
    mipLevelCount,
    arrayLayerCount,
    aspectOptions,
    effectiveAspect,
  } = props;
  return (
    <div className="forgeax-texture-controls border-y border-border py-fx-8">
      <div className="forgeax-texture-presets">
        <Button size="compact" onClick={() => resetViewTransform('fit')}>
          {t('fit')}
        </Button>
        <Button size="compact" onClick={() => resetViewTransform(100)}>
          1:1
        </Button>
      </div>
      <Field label={t('zoom')} htmlFor="rhi-texture-zoom">
        <TextInput
          id="rhi-texture-zoom"
          aria-label={t('textureZoom')}
          className="font-mono"
          size={6}
          value={viewState.zoom === 'fit' ? t('fitValue') : viewState.zoom}
          onChange={(event) => {
            const value = Number(event.target.value);
            resetViewTransform(
              Number.isFinite(value)
                ? clamp(Math.round(value), MIN_TEXTURE_ZOOM, MAX_TEXTURE_ZOOM)
                : 'fit',
            );
          }}
          {...{
            [textureZoomAnchor()]: viewState.zoom === 'fit' ? 'fit' : String(viewState.zoom),
          }}
        />
      </Field>
      <Field label={t('mip')} htmlFor="rhi-texture-mip">
        <Select
          id="rhi-texture-mip"
          className="font-mono"
          value={viewState.mipLevel}
          onChange={(event) =>
            setViewState((state) => ({ ...state, mipLevel: Number(event.target.value) }))
          }
        >
          {Array.from({ length: mipLevelCount }, (_, value) => ({
            key: `mip-${value}`,
            value,
          })).map((option) => (
            <option key={option.key} value={option.value}>
              {option.value}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('slice')} htmlFor="rhi-texture-slice">
        <Select
          id="rhi-texture-slice"
          className="font-mono"
          value={viewState.arrayLayer}
          onChange={(event) =>
            setViewState((state) => ({ ...state, arrayLayer: Number(event.target.value) }))
          }
          {...{ [textureSliceAnchor()]: String(viewState.arrayLayer) }}
        >
          {Array.from({ length: arrayLayerCount }, (_, value) => ({
            key: `layer-${value}`,
            value,
          })).map((option) => (
            <option key={option.key} value={option.value}>
              {option.value}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('aspect')} htmlFor="rhi-texture-aspect">
        <Select
          id="rhi-texture-aspect"
          value={effectiveAspect}
          onChange={(event) =>
            setViewState((state) => ({
              ...state,
              aspect: event.target.value as TextureViewState['aspect'],
            }))
          }
        >
          {aspectOptions.map((aspect) => (
            <option key={aspect} value={aspect}>
              {t(
                aspect === 'depth-only'
                  ? 'depthOnly'
                  : aspect === 'stencil-only'
                    ? 'stencilOnly'
                    : 'all',
              )}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}

function TextureResourceList(props: {
  readonly t: Translate;
  readonly textures: readonly { readonly resourceId: string }[];
  readonly explicitResourceId: string | undefined;
  readonly onSelect: (resourceId: string) => void;
}) {
  const { t, textures, explicitResourceId, onSelect } = props;
  return (
    <div className="shrink-0 space-y-fx-4">
      <div className="flex items-center justify-between">
        <div className="text-caption font-medium text-muted-foreground">{t('drawTextures')}</div>
        <span className="text-caption text-muted-foreground">{textures.length}</span>
      </div>
      {textures.length === 0 ? (
        <p className="text-muted-foreground">{t('noTextures')}</p>
      ) : (
        <div className="grid max-h-48 grid-cols-2 gap-fx-4 overflow-y-auto pr-fx-4 pb-fx-4">
          {textures.map((resource, index) => (
            <button
              type="button"
              key={resource.resourceId}
              className={
                explicitResourceId === resource.resourceId
                  ? 'truncate rounded border border-border bg-muted px-fx-8 py-fx-6 text-left text-code text-foreground'
                  : 'truncate rounded border border-border px-fx-8 py-fx-6 text-left text-code text-muted-foreground hover:bg-muted hover:text-foreground'
              }
              title={resource.resourceId}
              onClick={() => onSelect(resource.resourceId)}
              data-forgeax-texture-thumbnail={String(index)}
            >
              {resource.resourceId}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function TextureResourceBadge(props: {
  readonly resourceId: string;
  readonly isResourceReadback: boolean;
  readonly activeFormat: string | null;
  readonly readbackDomain: ReturnType<typeof classifyReadbackDomain>;
  readonly t: Translate;
}) {
  const { resourceId, isResourceReadback, activeFormat, readbackDomain, t } = props;
  return (
    <div className="flex flex-wrap items-center gap-x-fx-8 gap-y-fx-4 text-code text-foreground">
      <span>
        {t(isResourceReadback ? 'resource' : 'attachment')} · {resourceId}
      </span>
      <span
        className="rounded border border-border bg-muted px-fx-6 py-fx-2 text-caption text-muted-foreground"
        {...{
          [readbackDomainAnchor()]: `${isResourceReadback ? 'resource' : 'attachment'}:${readbackDomain}`,
        }}
      >
        {t(isResourceReadback ? 'domainResource' : 'domainAttachment')}
        {activeFormat !== null ? ` · ${activeFormat}` : ''} · {formatDomainLabel(readbackDomain, t)}
      </span>
    </div>
  );
}

function pixelStatusClass(pixelStatus: PixelStatus): string {
  if (pixelStatus === 'ok') return 'text-caption text-success';
  if (pixelStatus === 'error') return 'text-caption text-danger';
  return 'text-caption text-muted-foreground';
}

export function DrawCallViewer(_props?: { readonly className?: string }) {
  const t = useViewerTranslation();
  const viewerContext = useViewerContext();
  const model = useViewModel();
  const inspectWork = useInspectWork();
  const readResource = useReadResource();
  const capability = useViewerCapability();
  const gpuTimingStatus = viewerContext?.gpuTiming?.status;
  const { selectedWorkIndex, selectedResourceId, selectResource } = useSelection();
  const [status, setStatus] = useState<PixelStatus | null>(null);
  const [readbackError, setReadbackError] = useState<RhiDebugError | null>(null);
  const [rawReadback, setRawReadback] = useState<DecodedTextureReadback | null>(null);
  const [viewState, setViewState] = useState<TextureViewState>(DEFAULT_TEXTURE_VIEW_STATE);
  const [pan, setPan] = useState<TexturePan>(ZERO_TEXTURE_PAN);
  const [dragging, setDragging] = useState(false);
  const [hoverCoords, setHoverCoords] = useState<{ readonly x: number; readonly y: number } | null>(
    null,
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<TextureDrag | null>(null);
  const works = model?.works ?? [];
  const work = works.find((candidate) => candidate.workIndex === selectedWorkIndex);
  const textures = model === null ? [] : drawCallTextures(model, work);
  const selectedResourceTexture =
    model !== null && selectedResourceId !== null
      ? resolveTextureResource(model, selectedResourceId)
      : undefined;
  const explicitTexture = textures.find(
    (resource) => resource.resourceId === selectedResourceTexture?.resourceId,
  );
  const workTexture = textures[0];
  const selectedTexture = explicitTexture ?? workTexture;
  const textureFacts = textureDescriptorFacts(selectedTexture?.descriptor);
  const aspectOptions = textureAspectOptions(textureFacts.format);
  const effectiveAspect = aspectOptions.includes(viewState.aspect)
    ? viewState.aspect
    : aspectOptions[0];
  const selected = work !== undefined;
  const pixelStatus = !selected
    ? 'no-rt'
    : (status ?? (capability.kind === 'webgpu' ? 'loading' : 'no-webgpu'));

  const pixels = useMemo(
    () => (rawReadback === null ? null : projectTexturePreview(rawReadback, viewState)),
    [rawReadback, viewState],
  );
  const hoverSample = useMemo(
    () =>
      pixels === null || hoverCoords === null
        ? null
        : readTexelSample(pixels, hoverCoords.x, hoverCoords.y),
    [hoverCoords, pixels],
  );
  const activeFormat = rawReadback?.format ?? textureFacts.format;
  const readbackDomain = classifyReadbackDomain(activeFormat);
  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (dragging || pixels === null) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const coords = pointerToTexelCoords({
        clientX: event.clientX,
        clientY: event.clientY,
        rect,
        imageWidth: pixels.width,
        imageHeight: pixels.height,
        objectFitContain: viewState.zoom === 'fit',
      });
      setHoverCoords(coords);
    },
    [dragging, pixels, viewState.zoom],
  );
  const handleCanvasPointerLeave = useCallback(() => {
    setHoverCoords(null);
  }, []);

  const paintCanvas = useCallback(() => {
    if (pixels === null || canvasRef.current === null) return;
    const canvas = canvasRef.current;
    canvas.width = pixels.width;
    canvas.height = pixels.height;
    const context = canvas.getContext('2d');
    if (context === null) return;
    const image = context.createImageData(pixels.width, pixels.height);
    image.data.set(pixels.rgba);
    context.putImageData(image, 0, 0);
  }, [pixels]);

  useLayoutEffect(() => {
    paintCanvas();
  }, [paintCanvas]);

  useEffect(() => {
    if (gpuTimingStatus === 'ready' || gpuTimingStatus === 'error') {
      paintCanvas();
    }
  }, [gpuTimingStatus, paintCanvas]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const onRestored = () => paintCanvas();
    canvas.addEventListener('contextrestored', onRestored);
    return () => canvas.removeEventListener('contextrestored', onRestored);
  }, [paintCanvas]);

  const resetViewTransform = useCallback((zoom: TextureViewState['zoom']) => {
    setPan(ZERO_TEXTURE_PAN);
    setViewState((state) => ({ ...state, zoom }));
  }, []);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (pixels === null) return;
      event.preventDefault();
      const stage = event.currentTarget.getBoundingClientRect();
      if (stage.width <= 0 || stage.height <= 0) return;

      const currentScale =
        viewState.zoom === 'fit'
          ? Math.min(stage.width / pixels.width, stage.height / pixels.height)
          : viewState.zoom / 100;
      const currentWidth = pixels.width * currentScale;
      const currentHeight = pixels.height * currentScale;
      const currentLeft = stage.left + (stage.width - currentWidth) / 2 + pan.x;
      const currentTop = stage.top + (stage.height - currentHeight) / 2 + pan.y;
      const anchorX = clamp((event.clientX - currentLeft) / currentWidth, 0, 1);
      const anchorY = clamp((event.clientY - currentTop) / currentHeight, 0, 1);
      const wheelDelta =
        event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.height : 1);
      const nextZoom = Math.round(
        clamp(
          currentScale * Math.exp(-wheelDelta * WHEEL_ZOOM_RATE) * 100,
          MIN_TEXTURE_ZOOM,
          MAX_TEXTURE_ZOOM,
        ),
      );
      const nextWidth = pixels.width * (nextZoom / 100);
      const nextHeight = pixels.height * (nextZoom / 100);
      const nextBaseLeft = stage.left + (stage.width - nextWidth) / 2;
      const nextBaseTop = stage.top + (stage.height - nextHeight) / 2;

      setPan({
        x: event.clientX - anchorX * nextWidth - nextBaseLeft,
        y: event.clientY - anchorY * nextHeight - nextBaseTop,
      });
      setViewState((state) => ({ ...state, zoom: nextZoom }));
    },
    [pan.x, pan.y, pixels, viewState.zoom],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || pixels === null) return;
      event.preventDefault();
      dragRef.current = {
        pointerId: event.pointerId,
        originX: event.clientX,
        originY: event.clientY,
        pan,
      };
      setDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    [pan, pixels],
  );

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    setPan({
      x: drag.pan.x + event.clientX - drag.originX,
      y: drag.pan.y + event.clientY - drag.originY,
    });
  }, []);

  const finishPointerDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  const inspectPixels = useCallback(
    async (signal?: AbortSignal) => {
      if (explicitTexture === undefined && (work === undefined || inspectWork === null)) return;
      setStatus(capability.kind === 'webgpu' ? 'loading' : 'no-webgpu');
      setReadbackError(null);
      const result =
        explicitTexture !== undefined && readResource !== null
          ? await readResource(
              explicitTexture.resourceId,
              {
                mipLevel: viewState.mipLevel,
                arrayLayer: viewState.arrayLayer,
                aspect: effectiveAspect,
              },
              signal,
            )
          : work === undefined || inspectWork === null
            ? null
            : await inspectWork(work.workIndex, ['pixels'], signal);
      if (signal?.aborted) return;
      const noWebGpu = capability.kind === 'no-webgpu';
      if (result === null) return;
      if (!result.ok) {
        setRawReadback(null);
        setReadbackError(result.error);
        setStatus(noWebGpu ? 'no-webgpu' : 'error');
        return;
      }
      setReadbackError(null);
      const attachment = 'attachment' in result.value ? result.value.attachment : result.value;
      if (
        attachment?.kind !== 'texture' ||
        attachment.format === undefined ||
        attachment.width === undefined ||
        attachment.height === undefined
      ) {
        setRawReadback(null);
        setReadbackError({
          code: 'readback-failed',
          expected: 'a texture attachment with format, width, height, and bytes',
          hint: 'inspect the selected resource descriptor and retry the readback operation',
          detail: {
            stage: 'readback',
            cause: 'canonical readback did not contain a decodable texture attachment',
          },
        });
        setStatus('error');
        return;
      }
      const nextReadback: DecodedTextureReadback = {
        format: attachment.format,
        width: attachment.width,
        height: attachment.height,
        bytes: attachment.bytes,
        aspect: effectiveAspect,
      };
      if (projectTexturePreview(nextReadback, DEFAULT_TEXTURE_VIEW_STATE) === null) {
        setRawReadback(null);
        setReadbackError({
          code: 'readback-failed',
          expected: 'a decodable color texture readback',
          hint: 'inspect the recorded texture format and retry the readback operation',
          detail: {
            stage: 'readback',
            cause: `texture format ${attachment.format} could not be decoded by the viewer`,
          },
        });
        setStatus('error');
        return;
      }
      setRawReadback(nextReadback);
      setHoverCoords(null);
      setStatus('ok');
    },
    [
      capability.kind,
      explicitTexture,
      inspectWork,
      readResource,
      viewState.arrayLayer,
      effectiveAspect,
      viewState.mipLevel,
      work,
    ],
  );

  useEffect(() => {
    if (!selected) return;
    const request = new AbortController();
    void inspectPixels(request.signal);
    return () => request.abort();
  }, [inspectPixels, selected]);

  return (
    <section
      className="forgeax-panel flex flex-col overflow-auto"
      {...{ [drawCallViewerAnchor()]: selected ? 'selected' : 'default' }}
      {...{ [capabilityAnchor()]: capability.kind }}
    >
      {!selected ? (
        <EmptyState title={t('noWork')} description={t('selectAttachment')} />
      ) : (
        <div className="space-y-fx-12 p-fx-12 text-compact">
          <div className="flex items-center justify-between gap-fx-8">
            <span className="text-muted-foreground">
              {explicitTexture === undefined
                ? t('drawAttachment', { index: work.workIndex })
                : t('selectedResource')}
            </span>
            <span
              className={pixelStatusClass(pixelStatus)}
              {...{ [rtStatusAnchor()]: pixelStatus }}
            >
              {pixelStatusText(pixelStatus, t)}
            </span>
          </div>
          {selectedTexture !== undefined && (
            <div className="space-y-fx-4">
              <TextureResourceBadge
                resourceId={selectedTexture.resourceId}
                isResourceReadback={explicitTexture !== undefined}
                activeFormat={activeFormat}
                readbackDomain={readbackDomain}
                t={t}
              />
              <details>
                <summary className="text-caption text-muted-foreground">
                  {t('textureDescriptor')}
                </summary>
                <pre className="forgeax-code-block">
                  {JSON.stringify(selectedTexture.descriptor, null, 2)}
                </pre>
              </details>
            </div>
          )}
          <TextureSubresourceControls
            t={t}
            viewState={viewState}
            setViewState={setViewState}
            resetViewTransform={resetViewTransform}
            mipLevelCount={textureFacts.mipLevelCount}
            arrayLayerCount={textureFacts.arrayLayerCount}
            aspectOptions={aspectOptions}
            effectiveAspect={effectiveAspect}
          />
          <TextureDisplayControls t={t} viewState={viewState} setViewState={setViewState} />
          <div
            className="forgeax-status-card space-y-fx-8"
            {...{ [rtStatusAnchor()]: pixelStatus }}
          >
            <div
              className={`forgeax-texture-stage ${dragging ? 'is-dragging' : ''}`}
              data-forgeax-texture-stage=""
              onWheel={handleWheel}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={finishPointerDrag}
              onPointerCancel={finishPointerDrag}
              onLostPointerCapture={finishPointerDrag}
            >
              {pixels !== null && (
                <canvas
                  aria-label={t('texturePixels')}
                  data-forgeax-rt-canvas=""
                  ref={canvasRef}
                  className="image-pixelated"
                  onPointerMove={handleCanvasPointerMove}
                  onPointerLeave={handleCanvasPointerLeave}
                  style={
                    viewState.zoom === 'fit'
                      ? {
                          width: '100%',
                          height: '100%',
                          maxWidth: '100%',
                          maxHeight: '100%',
                          objectFit: 'contain',
                          transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
                        }
                      : {
                          width: `${Math.max(1, pixels.width * (viewState.zoom / 100))}px`,
                          height: `${Math.max(1, pixels.height * (viewState.zoom / 100))}px`,
                          maxWidth: 'none',
                          maxHeight: 'none',
                          transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
                        }
                  }
                />
              )}
              <TextureStatusOverlay pixelStatus={pixelStatus} readbackError={readbackError} t={t} />
            </div>
          </div>
          <TextureReadout
            preview={pixels}
            hoverSample={hoverSample}
            pixelStatus={pixelStatus}
            t={t}
          />
          <TextureResourceList
            t={t}
            textures={textures}
            explicitResourceId={explicitTexture?.resourceId}
            onSelect={selectResource}
          />
        </div>
      )}
    </section>
  );
}
