import type {
  KernelBindGroupLayoutEntry,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
} from '@forgeax/engine-render-kernel';
import {
  ATMOSPHERE_CLOUD_AERIAL_CORE_WGSL,
  ATMOSPHERE_FOG_SEGMENT_WGSL,
  ATMOSPHERE_SAMPLING_CORE_WGSL,
  preprocessWgslDefines,
} from '@forgeax/engine-shader';
import { CLOUD_AERIAL_WGSL, CLOUD_SHADOW_WGSL } from '@forgeax/engine-shader/embedded/cloud';
import { RENDER_CLOUD_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-cloud';
import {
  type KernelGraphAtmosphereBundle,
  readGraphAtmosphereBundle,
} from '@forgeax/engine-shader/kernel-frame';

type View = 'main' | 'capture' | 'aerial';
export interface LightingBindings {
  readonly flags: Set<string>;
  readonly textures: Map<number, KernelGraphTextureHandle>;
  readonly layout: KernelBindGroupLayoutEntry[];
}

type AddTexture = (
  binding: number,
  handle: KernelGraphTextureHandle | undefined,
  viewDimension?: GPUTextureViewDimension,
  sampleType?: GPUTextureSampleType,
) => void;

function addAerialPerspective(
  view: View,
  atmosphere: KernelGraphAtmosphereBundle | undefined,
  extras: KernelPipelineTargets['extras'],
  meta: KernelPipelineTargets['extraMeta'],
  flags: Set<string>,
  add: AddTexture,
): void {
  const capture = view === 'capture';
  const fast = atmosphere?.isFastAerialPerspective();
  const packed = atmosphere && !atmosphere.supportsCompute;
  const volume = capture
    ? extras?.['atmo-ibl-aerial']
    : packed
      ? fast
        ? atmosphere.packedAerialFast
        : atmosphere.packedAerial
      : fast
        ? atmosphere?.aerialFast
        : atmosphere?.aerialPerspective;
  const ray = extras?.['atmo-aerial-ray'];
  const mie = extras?.['atmo-aerial-mie'];
  if (view === 'main' && meta?.cloudHighQuality === true) {
    flags.add('CLOUD_DEFER_AP');
  } else if (view !== 'aerial' && atmosphere?.hasAerialPerspective()) {
    if (volume === undefined) {
      flags.add('CLOUD_AP_NO_VOLUME');
      add(22, atmosphere.multipleScattering);
    } else {
      flags.add('CLOUD_AP');
      if (packed) flags.add('CLOUD_AP_PACKED');
      if (!capture && ray !== undefined && mie !== undefined) {
        flags.add('CLOUD_AP_SPLIT');
        add(18, ray, '3d');
        add(19, mie, '3d');
      } else add(17, volume, packed ? '2d' : '3d', packed ? 'uint' : 'float');
    }
  }
}

const uniform = (binding: number): KernelBindGroupLayoutEntry => ({
  binding,
  buffer: { type: 'uniform' },
});
const sampler: KernelBindGroupLayoutEntry = { binding: 13, sampler: { type: 'filtering' } };

/** Derive the declarations, dependency edges, and bind entries together at graph installation. */
export function lightingBindings(
  view: View | 'fog',
  targets?: KernelPipelineTargets,
): LightingBindings {
  const capture = view === 'capture';
  const aerial = view === 'aerial';
  const extras = targets?.extras;
  const meta = targets?.extraMeta;
  const atmosphere = targets && readGraphAtmosphereBundle(targets);
  const flags = new Set<string>();
  const layout: KernelBindGroupLayoutEntry[] = [uniform(16)];
  const textures = new Map<number, KernelGraphTextureHandle>();
  const add: AddTexture = (binding, handle, viewDimension = '2d', sampleType = 'float') => {
    layout.push({ binding, texture: { viewDimension, sampleType } });
    if (handle !== undefined) textures.set(binding, handle);
  };
  add(12, atmosphere?.distantSkyLight);
  if (view !== 'fog' || extras?.['volumetric-fog-integrated-3d']) layout.push(sampler);
  if (!capture && extras?.['volumetric-fog-integrated-3d']) {
    flags.add('CLOUD_FROXEL');
    add(20, extras['volumetric-fog-integrated-3d'], '3d');
  }
  if (view === 'fog') return { layout, flags, textures };
  if (capture) flags.add('CLOUD_CAPTURE');
  layout.push(uniform(10));
  add(11, atmosphere?.transmittance);
  if (aerial) {
    flags.add('CLOUD_AP_ONLY');
    add(15, extras?.['cloud-shadow-1']);
    add(17, extras?.['cloud-sky-ao']);
    add(22, atmosphere?.multipleScattering);
  }
  for (const index of [0, 1]) {
    if (aerial && index === 1) continue;
    const map = extras?.[`cloud-shadow-${index}`];
    if (!map) continue;
    flags.add(`CLOUD_SHADOW_${index}`);
    add(14 + index, map);
  }
  addAerialPerspective(view, atmosphere, extras, meta, flags, add);
  const opaque = aerial ? meta?.cloudAtmosphereOpaque : meta?.cloudOpaque;
  if (!capture && opaque && extras?.['cloud-opaque-shadow']) {
    flags.add('CLOUD_OPAQUE');
    add(21, extras['cloud-opaque-shadow'], '2d-array', 'depth');
  }
  if (view === 'main' && meta?.cloudLocalLights === true) {
    flags.add('CLOUD_LOCALS');
    add(23, undefined, '2d', 'uint');
  }
  return { flags, textures, layout };
}

export function cloudLightingKey(targets: KernelPipelineTargets, view: View = 'main'): string {
  const { flags } = lightingBindings(view, targets);
  return [...flags].join('.');
}

export function cloudLightingLayout(view: View, targets?: KernelPipelineTargets) {
  return lightingBindings(view, targets).layout;
}
export function cloudFogLayout(targets: KernelPipelineTargets) {
  return lightingBindings('fog', targets).layout;
}
function fogSource(flags: Set<string>): string {
  return [
    ATMOSPHERE_FOG_SEGMENT_WGSL,
    preprocessWgslDefines(RENDER_WGSL_ASSETS['cloud/kernel/probe-atmo-bindings'], flags),
  ].join('\n');
}
export function cloudFogWgsl(targets: KernelPipelineTargets): string {
  return fogSource(lightingBindings('fog', targets).flags);
}
export function cloudLightingWgsl(view: View, targets?: KernelPipelineTargets): string {
  const { flags } = lightingBindings(view, targets);
  return [
    `const CLOUD_DEFER_AP = ${flags.has('CLOUD_DEFER_AP')};`,
    view === 'aerial' ? ATMOSPHERE_CLOUD_AERIAL_CORE_WGSL : ATMOSPHERE_SAMPLING_CORE_WGSL,
    CLOUD_SHADOW_WGSL,
    fogSource(flags),
    preprocessWgslDefines(RENDER_WGSL_ASSETS['cloud/kernel/kernel-real-atmosphere'], flags),
    preprocessWgslDefines(CLOUD_AERIAL_WGSL, flags),
  ].join('\n');
}
