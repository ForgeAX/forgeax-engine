import type {
  LensEffectsData,
  LensEffectsSnapshot,
  VolumetricFogAuthoring,
} from '@forgeax/engine-render';
import {
  BufferGeometry,
  type Camera,
  type DirectionalLight,
  Float32BufferAttribute,
  type Material,
  Mesh,
  NoToneMapping,
  type Object3D,
  OrthographicCamera,
  type PointLight,
  type SpotLight,
  type ToneMapping,
} from 'three/src/Three.Core.js';
import { invalid } from './errors';

export interface ThreeOutputEffectsOptions {
  readonly fxaa?: boolean;
  readonly temperature?: number;
  readonly tint?: number;
  readonly lens?: Partial<
    Omit<
      LensEffectsData,
      'chromaticAberration' | 'chromaticAberrationStartOffset' | 'vignetteColor'
    >
  > & { readonly vignetteColor?: readonly [number, number, number] };
}
export interface ThreeOutputEffects extends Omit<ThreeOutputEffectsOptions, 'lens'> {
  readonly lens: LensEffectsSnapshot | undefined;
}
export interface ContextNodeLike {
  readonly isContextNode?: boolean;
  readonly value?: Record<string, unknown> | null;
  getFlowContextData?(): Record<string, unknown> | null | undefined;
}

const assertRange = (value: number, low: number, high: number, message: string): void => {
  if (!Number.isFinite(value) || value < low || value > high) invalid(message).unwrap();
};

export function resolveThreeOutputEffects(options: ThreeOutputEffectsOptions): ThreeOutputEffects {
  const { lens, ...fx } = options;
  assertRange(
    fx.temperature ?? 6504,
    1000,
    40000,
    'Camera temperature must be finite in [1000, 40000]',
  );
  assertRange(fx.tint ?? 0, -1, 1, 'Camera tint must be finite in [-1, 1]');
  if (!lens) return { ...fx, lens: undefined };
  const resolved: LensEffectsSnapshot = {
    vignetteIntensity: lens.vignetteIntensity ?? 0,
    vignetteRadius: lens.vignetteRadius ?? 0.5,
    vignetteSoftness: lens.vignetteSoftness ?? 0.5,
    vignetteColor: Array.from(lens.vignetteColor ?? [0, 0, 0]),
    chromaticAberration: 0,
    chromaticAberrationStartOffset: 0,
    grainIntensity: lens.grainIntensity ?? 0,
    grainSize: lens.grainSize ?? 1,
  };
  for (const [key, low, high] of [
    ['vignetteIntensity', 0, 1],
    ['vignetteRadius', 0, 1],
    ['vignetteSoftness', 0.001, 1],
    ['grainIntensity', 0, 1],
    ['grainSize', 1, 8],
  ] as const) {
    assertRange(resolved[key], low, high, `LensEffects.${key} must be finite in [${low}, ${high}]`);
  }
  for (const channel of resolved.vignetteColor) {
    assertRange(channel, 0, 1, 'LensEffects.vignetteColor channels must be finite in [0, 1]');
  }
  return {
    ...fx,
    lens: resolved.vignetteIntensity === 0 && resolved.grainIntensity === 0 ? undefined : resolved,
  };
}

const PROBE_NODE = { isNode: true };
const BUILDER_ON = { material: { toneMapped: true, premultipliedAlpha: false } };
const BUILDER_OFF = { material: { toneMapped: false, premultipliedAlpha: false } };

interface RenderOutputNodeProbe {
  isRenderOutputNode?: boolean;
  /** @internal */
  _toneMapping?: ToneMapping | null;
  outputColorSpace?: string | null;
  getToneMapping?(): ToneMapping | null | undefined;
}

export function resolveContextNodeOutput(
  contextNode: unknown,
  fallbackToneMapping: ToneMapping,
  fallbackColorSpace: string,
) {
  const defaults = {
    toneMapping: fallbackToneMapping,
    outputColorSpace: fallbackColorSpace,
    honorMaterialToneMapped: false,
  };
  if (!contextNode || typeof contextNode !== 'object') return defaults;
  const node = contextNode as ContextNodeLike;
  const getOutput = (
    typeof node.getFlowContextData === 'function' ? node.getFlowContextData() : node.value
  )?.getOutput;
  if (typeof getOutput !== 'function') return defaults;
  try {
    const call = getOutput as (
      out: unknown,
      builder: unknown,
    ) => RenderOutputNodeProbe | null | undefined;
    const mapped = call(PROBE_NODE, BUILDER_ON);
    if (!mapped || mapped.isRenderOutputNode !== true) return defaults;
    const rawTone =
      typeof mapped.getToneMapping === 'function' ? mapped.getToneMapping() : mapped._toneMapping;
    const toneMapping: ToneMapping = typeof rawTone === 'number' ? rawTone : fallbackToneMapping;
    const outputColorSpace = mapped.outputColorSpace || fallbackColorSpace;
    const unmapped = toneMapping !== NoToneMapping ? call(PROBE_NODE, BUILDER_OFF) : null;
    const unmappedTone = unmapped?.isRenderOutputNode
      ? unmapped.getToneMapping
        ? unmapped.getToneMapping()
        : unmapped._toneMapping
      : null;
    return {
      toneMapping,
      outputColorSpace,
      honorMaterialToneMapped: unmappedTone === NoToneMapping,
    };
  } catch {
    return defaults;
  }
}

export const MAX_THREE_VOLUMETRIC_FOG_OWNERS = 11;
export interface ThreeVolumetricFogOptions
  extends Omit<VolumetricFogAuthoring, 'light' | 'spotLight' | 'density' | 'sampling'> {
  readonly light: DirectionalLight | PointLight | SpotLight;
}

const isValidVecRange = (
  vec: readonly [number, number, number],
  min: number,
  max = Infinity,
): boolean => vec.every((entry) => Number.isFinite(entry) && entry >= min && entry <= max);

export function copyAndValidateThreeVolumetricFog(
  settings: readonly ThreeVolumetricFogOptions[],
): readonly ThreeVolumetricFogOptions[] {
  if (settings.length > MAX_THREE_VOLUMETRIC_FOG_OWNERS) {
    invalid(`Volumetric fog supports up to ${MAX_THREE_VOLUMETRIC_FOG_OWNERS} owners`).unwrap();
  }
  const copied = settings.map(
    (entry): ThreeVolumetricFogOptions => ({
      ...entry,
      bounds: { min: [...entry.bounds.min], max: [...entry.bounds.max] },
      extinction: [...entry.extinction],
      albedo: [...entry.albedo],
      emission: [...entry.emission],
    }),
  );
  for (const entry of copied) {
    const validBounds =
      entry.bounds.min.every(Number.isFinite) &&
      entry.bounds.max.every(Number.isFinite) &&
      entry.bounds.max.every((value, idx) => value > (entry.bounds.min[idx] ?? value));
    if (!validBounds) invalid('Volumetric fog bounds must satisfy min < max').unwrap();
    if (
      !isValidVecRange(entry.extinction, 0) ||
      !isValidVecRange(entry.albedo, 0, 1) ||
      !isValidVecRange(entry.emission, 0) ||
      !Number.isFinite(entry.anisotropy) ||
      entry.anisotropy <= -1 ||
      entry.anisotropy >= 1 ||
      !Number.isFinite(entry.maxDistance) ||
      entry.maxDistance <= 0
    ) {
      invalid('Volumetric fog parameters out of valid range').unwrap();
    }
  }
  return copied;
}

const quadGeometry = new BufferGeometry();
quadGeometry.setAttribute(
  'position',
  new Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3),
);
quadGeometry.setAttribute('uv', new Float32BufferAttribute([0, -1, 0, 1, 2, 1], 2));
const quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

export class QuadMesh extends Mesh {
  readonly camera = quadCamera;
  readonly isQuadMesh = true;
  constructor(material: Material) {
    super(quadGeometry, material);
  }
  render(renderer: {
    init(): Promise<unknown>;
    render(object: Object3D, camera: Camera): void;
  }): void {
    renderer.render(this, this.camera);
  }
  async renderAsync(renderer: {
    init(): Promise<unknown>;
    render(object: Object3D, camera: Camera): void;
  }): Promise<void> {
    await renderer.init();
    this.render(renderer);
  }
}
