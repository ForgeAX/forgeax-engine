import { mat4 } from '@forgeax/engine-math';
import type { Result } from '@forgeax/engine-types';
import type { RhiError } from '@forgeax/engine-types/internal/rhi';
import { computeProjectionMatrix, computeViewMatrix } from '../camera-projection-matrix';
import { LIGHTING_CHANNELS_DEFAULT } from '../components/lighting-channels';
import { groundSolarTransmittance } from '../environment/ground-solar';
import { type AtmosphereParameters, type FogFrame, fogIsActive } from '../extract/environment';
import { GPU_SHADER_STAGE_COMPUTE, GPU_SHADER_STAGE_FRAGMENT } from '../gpu-stage';
import type { CameraSnapshot } from '../render-contract';
import type {
  BindGroupLayout,
  RhiDevice,
  ShaderModule,
  ShaderModuleDescriptor,
} from './test-rhi-types.fixture';

/** Matches `struct View` byte size in `packages/shader/src/common.wgsl`. */
export const VIEW_UNIFORM_BYTES = 1408;

export type ModuleFactory = (desc: ShaderModuleDescriptor) => Result<ShaderModule, RhiError>;

/** Packs `AtmosphereMedium` + `atmosphereControl` into `struct View` at float offset 292. */
export function writeAtmosphereUniform(
  out: Float32Array,
  offset: number,
  p: AtmosphereParameters,
  referenceSamples = 0,
  ue5NearMeters?: number,
): void {
  for (let axis = 0; axis < 3; axis++) {
    out[offset + axis] = (p.groundOrigin[axis] ?? 0) * 0.001;
    out[offset + 4 + axis] = (p.rayleighScattering[axis] ?? 0) * 1000;
    out[offset + 12 + axis] = (p.absorption[axis] ?? 0) * 1000;
    out[offset + 16 + axis] = p.groundAlbedo[axis] ?? 0;
  }
  out[offset + 3] = p.planetRadius * 0.001;
  out[offset + 7] = p.rayleighScaleHeight * 0.001;
  out[offset + 8] = p.mieScattering * 1000;
  out[offset + 9] = p.mieAbsorption * 1000;
  out[offset + 10] = p.mieScaleHeight * 0.001;
  out[offset + 11] = p.mieAnisotropy;
  out[offset + 15] = p.absorptionPeakHeight * 0.001;
  out[offset + 19] = p.absorptionHalfWidth * 0.001;
  out[offset + 20] = p.atmosphereHeight * 0.001;
  out[offset + 21] = p.multipleScattering;
  out[offset + 22] = Math.max(p.aerialPerspectiveStart, ue5NearMeters ?? 0) * 0.001;
  out[offset + 23] = p.aerialPerspectiveDistanceScale;
  out[offset + 24] = referenceSamples;
  out[offset + 25] = p.sunAngularRadius;
  out[offset + 26] = 96;
  out[offset + 27] = Number(!p.backgroundOnly) + (ue5NearMeters === undefined ? 0 : 4);
}

const visibilityLayouts = new WeakMap<RhiDevice, BindGroupLayout>();
const STAGE_FC = GPU_SHADER_STAGE_FRAGMENT | GPU_SHADER_STAGE_COMPUTE;

/** Group 1 visibility layout shared by `atmosphere-luts.wgsl` and `atmosphere-luts-fragment.wgsl`. */
export function atmosphereVisibilityLayout(device: RhiDevice): BindGroupLayout {
  const existing = visibilityLayouts.get(device);
  if (existing !== undefined) return existing;
  const created = device
    .createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: STAGE_FC,
          texture: { sampleType: 'depth', viewDimension: '2d-array' },
        },
        { binding: 1, visibility: STAGE_FC, sampler: { type: 'comparison' } },
        {
          binding: 2,
          visibility: STAGE_FC,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        { binding: 3, visibility: STAGE_FC, sampler: { type: 'filtering' } },
        {
          binding: 4,
          visibility: STAGE_FC,
          buffer: { type: 'uniform', minBindingSize: VIEW_UNIFORM_BYTES },
        },
      ],
    })
    .unwrap();
  visibilityLayouts.set(device, created);
  return created;
}

export interface AtmosphereTestDirectionalLight {
  readonly direction: ArrayLike<number>;
  readonly color: ArrayLike<number>;
  readonly contactShadowLength?: number;
  readonly lightingChannels?: number;
  readonly perPixelAtmosphereTransmittance?: boolean;
}

/**
 * Packs a `struct View` (1408 B) payload matching `packages/shader/src/common.wgsl`
 * for standalone GPU shader tests covering atmosphere, fog, and camera projection.
 */
export function buildAtmosphereViewPayload(
  camera: CameraSnapshot,
  light: AtmosphereTestDirectionalLight,
  fog: FogFrame | undefined,
  atmosphere: AtmosphereParameters | undefined,
): Float32Array {
  const payload = new Float32Array(VIEW_UNIFORM_BYTES / 4);
  const words = new Uint32Array(payload.buffer);
  const projection = computeProjectionMatrix(camera, mat4.create());
  const view = computeViewMatrix(camera, mat4.create());
  const viewProj = mat4.multiply(mat4.create(), projection, view);
  const invViewProj = mat4.invert(mat4.create(), viewProj);

  payload.set(viewProj, 0);
  payload.set(invViewProj, 44);
  payload.set(viewProj, 196);

  payload[16] = light.direction[0] ?? 0;
  payload[17] = light.direction[1] ?? -1;
  payload[18] = light.direction[2] ?? 0;
  words[19] = light.lightingChannels ?? LIGHTING_CHANNELS_DEFAULT;
  payload[20] = light.color[0] ?? 0;
  payload[21] = light.color[1] ?? 0;
  payload[22] = light.color[2] ?? 0;
  payload[23] = 1;
  payload[24] = camera.position[0] ?? 0;
  payload[25] = camera.position[1] ?? 0;
  payload[26] = camera.position[2] ?? 0;
  payload[27] = 1;

  payload[131] = light.contactShadowLength ?? 0;
  payload[228] = camera.near;
  payload[229] = camera.far;
  payload[230] = camera.projection === 'orthographic' ? 1 : 0;

  if (fog !== undefined && fogIsActive(fog)) {
    const linear = fog.mode === 'linear';
    const law = linear ? fog.far : fog.mode === 'exp2' ? -fog.density : fog.density;
    payload[284] = fog.color[0];
    payload[285] = fog.color[1];
    payload[286] = fog.color[2];
    payload[287] = law;
    payload[288] = linear ? fog.near : fog.heightFalloff;
    payload[289] = linear ? -fog.maxOpacity : fog.maxOpacity;
    payload[320] = fog.skyOpacity;
    payload[321] = fog.sunScatter ?? 0;
  }

  if (atmosphere !== undefined) {
    writeAtmosphereUniform(payload, 292, atmosphere);
    const ground = groundSolarTransmittance(
      atmosphere,
      [light.direction[0] ?? 0, light.direction[1] ?? -1, light.direction[2] ?? 0],
      true,
    );
    payload.set(ground, 344);
    payload[347] =
      !atmosphere.backgroundOnly && light.perPixelAtmosphereTransmittance === false ? 1 : 2;
  }

  return payload;
}
