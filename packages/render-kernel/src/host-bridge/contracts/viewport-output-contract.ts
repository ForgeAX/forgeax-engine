import type { RhiCaps, RhiLimits } from '@forgeax/engine-types/internal/rhi';
import type { Antialias } from './color-space.js';
import type { StandardProfile } from './standard-profile.js';
export const VIEWPORT_OUTPUT_MODES = [
  'lit',
  'base-color',
  'world-normal',
  'geometric-normal',
  'metallic',
  'roughness',
  'material-ao',
  'screen-ao',
  'emissive',
  'depth',
  'lighting-only',
  'overview',
  'indirect-gi',
  'reflections',
  'screen-probes',
  'radiance-cache',
  'radiance-cache-surface',
  'radiance-cache-atlas',
  'dynamic-gi-overview',
  'dynamic-gi-performance-overview',
  'surface-cache',
  'surface-cache-direct',
  'surface-cache-indirect',
  'surface-cache-albedo',
  'surface-cache-normal',
  'surface-cache-emissive',
  'surface-cache-card-placement',
  'surface-cache-cards-3d',
  'surface-cache-atlas',
  'gi-history',
  'velocity',
  'visibility-triangles',
  'visibility-material-bins',
  'visibility-draw-rows',
  'visibility-overview',
  'cluster-lod-clusters',
  'cluster-lod-groups',
  'cluster-lod-levels',
  'cluster-lod-error',
  'cluster-lod-overview',
  'geometry-routing',
] as const;
export type ViewportOutputMode = (typeof VIEWPORT_OUTPUT_MODES)[number];
type ViewportOutputTopologyBucketU0 = 'surface-only' | 'surface-with-ao';
type ViewportOutputTopologyBucketU1 = 'lighting-only' | 'overview';
export type ViewportOutputTopologyBucket =
  | ViewportOutputTopologyBucketU0
  | ViewportOutputTopologyBucketU1;
type ViewportOutputCaveatU0 = 'forward-only-omitted' | 'msaa-suspended-for-gbuffer';
type ViewportOutputCaveatU1 = 'roughness-includes-specular-aa' | 'screen-ao-disabled';
export type ViewportOutputCaveat =
  | ViewportOutputCaveatU0
  | ViewportOutputCaveatU1
  | 'geometric-normal-unavailable-in-compact-gbuffer';
export type ViewportOutputUnavailableReason =
  | 'extension-not-installed'
  | 'device-lacks-gbuffer'
  | 'mode-unsupported';
export type ViewportOutputInspection = Readonly<
  Record<'requestedMode' | 'effectiveMode', ViewportOutputMode>
> & {
  readonly enabled: boolean;
  readonly activePath: 'native' | 'gbuffer-visualizer' | 'unavailable';
  readonly unavailableReason?: ViewportOutputUnavailableReason | undefined;
  readonly caveats: readonly ViewportOutputCaveat[];
};
export type ViewportOutputResolution = ViewportOutputInspection &
  Readonly<Record<'suspendMsaa' | 'suspendTemporalAa', boolean>> & {
    readonly topologyBucket?: ViewportOutputTopologyBucket | undefined;
  };
export type ViewportOutputResolveInput = Readonly<
  Record<'ambientOcclusionEnabled' | 'compactGbuffer' | 'hasReceiverGeometry', boolean>
> & {
  readonly profile: StandardProfile | undefined;
  readonly deviceLimits: Pick<RhiLimits, 'maxColorAttachmentBytesPerSample'>;
  readonly deviceCaps: Pick<RhiCaps, 'storageBuffer' | 'maxColorAttachments' | 'backendKind'>;
  readonly antialias?: Antialias | undefined;
};
export interface ViewportOutputExtension {
  readonly kind: 'viewport-output-extension/1';
  getMode(): ViewportOutputMode;
  setMode(mode: ViewportOutputMode): void;
  resolveView(input: ViewportOutputResolveInput): ViewportOutputResolution;
}
const VIEWPORT_OUTPUT_MODE_SET: ReadonlySet<string> = new Set(VIEWPORT_OUTPUT_MODES);
export function isViewportOutputMode(value: unknown): value is ViewportOutputMode {
  return typeof value === 'string' && VIEWPORT_OUTPUT_MODE_SET.has(value);
}
const DISABLED_INSPECTION: ViewportOutputInspection = Object.freeze({
  enabled: false,
  requestedMode: 'lit',
  effectiveMode: 'lit',
  activePath: 'native',
  caveats: Object.freeze([]),
});
const ENABLED_LIT_INSPECTION: ViewportOutputInspection = Object.freeze({
  enabled: true,
  requestedMode: 'lit',
  effectiveMode: 'lit',
  activePath: 'native',
  caveats: Object.freeze([]),
});
export function defaultViewportOutputInspection(enabled = false): ViewportOutputInspection {
  return enabled ? ENABLED_LIT_INSPECTION : DISABLED_INSPECTION;
}

export function isVisibilityViewportMode(mode: ViewportOutputMode): boolean {
  return (
    mode === 'visibility-triangles' ||
    mode === 'visibility-material-bins' ||
    mode === 'visibility-draw-rows' ||
    mode === 'visibility-overview'
  );
}

export function isClusterLodViewportMode(mode: ViewportOutputMode): boolean {
  return (
    mode === 'cluster-lod-clusters' ||
    mode === 'cluster-lod-groups' ||
    mode === 'cluster-lod-levels' ||
    mode === 'cluster-lod-error' ||
    mode === 'cluster-lod-overview'
  );
}

export function isGeometryRoutingViewportMode(mode: ViewportOutputMode): boolean {
  return mode === 'geometry-routing';
}

export function isClusterOrVisibilityViewportMode(mode: ViewportOutputMode): boolean {
  return (
    isVisibilityViewportMode(mode) ||
    isClusterLodViewportMode(mode) ||
    isGeometryRoutingViewportMode(mode)
  );
}
