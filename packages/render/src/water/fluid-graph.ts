import {
  type BindingSetId,
  type BufferId,
  gpuTextureFormatToCode,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphBufferHandle,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelRenderFeature,
  type KernelRenderFeatureStage,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  kernelErr,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  ok,
  type Result,
  type SampledTextureAsset,
  type WaterFluidTarget,
  type WaterFluidTargetSource,
} from '@forgeax/engine-types';
import {
  type WaterFluidFrame,
  type WaterFluidStep,
  type WaterWaveUploadBody,
  waterBodyOwnerKey,
} from '@forgeax/engine-water';
import type { RenderableSnapshot } from '../render-system-extract';
import type { WaterAdvancedShallowFoamSource } from './advanced-feature';
import { type WaterFluidRenderFrame, waterFluidSimulationKey } from './fluid-feature';
import {
  WATER_FLUID_FOAM_EVENT_CAPACITY,
  WATER_FLUID_FOAM_EVENT_STRIDE_BYTES,
  waterFluidFoamOwnerKey,
} from './fluid-foam';
import type { WaterInfoDescriptorRow, WaterInfoFramePublication } from './water-info-feature';

/** Canonical WGSL module paths in `@forgeax/engine-shader` serving as single shader authority. */
export const WATER_FLUID_SHADER_AUTHORITY = Object.freeze({
  fluidSampling: 'forgeax_material::water_fluid',
  foamField: 'forgeax::water_foam_field',
  impulseField: 'forgeax::water_impulse_field',
  riverField: 'forgeax::water_river_field',
  normalField: 'forgeax::water_normal_field',
});

export type WaterFluidStage =
  | 'initialize'
  | 'forces'
  | 'velocity-forces'
  | 'ripple'
  | 'advect-height'
  | 'advect-velocity'
  | 'height-divergence'
  | 'gravity'
  | 'normal-height'
  | 'wave'
  | 'foam-diffuse'
  | 'foam-tonemap'
  | 'contact-foam'
  | 'shallow-foam'
  | 'atlas';

const FLUID_FULLSCREEN_WGSL = /* wgsl */ `
struct VertexOutput { @builtin(position) position: vec4<f32> };
@vertex fn vs_main(@builtin(vertex_index) vertex: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return VertexOutput(vec4<f32>(positions[vertex], 0.0, 1.0));
}
`;

const FLUID_EQUATIONS: Readonly<Record<WaterFluidStage, string>> = {
  'shallow-foam': `
    let world = p[1].xy + (uv - vec2<f32>(0.5)) * p[1].zw;
    let mapping = textureLoad(source2, vec2<i32>(0, 0), 0);
    let settings = textureLoad(source2, vec2<i32>(1, 0), 0);
    var foam = sample0(uv).r;
    if (all(mapping.zw > vec2<f32>(0.0))) {
      let offset = world - mapping.xy;
      let c = cos(settings.x); let s = sin(settings.x);
      let local = vec2<f32>(c * offset.x + s * offset.y, -s * offset.x + c * offset.y) / mapping.zw + vec2<f32>(0.5);
      if (all(local >= vec2<f32>(0.0)) && all(local <= vec2<f32>(1.0))) {
        let edgeCells = min(local, vec2<f32>(1.0) - local) * vec2<f32>(textureDimensions(source1));
        foam = max(foam, sample1(local).r * smoothstep(0.0, 4.0, min(edgeCells.x, edgeCells.y)));
      }
    }
    return vec4<f32>(foam, 0.0, 0.0, 1.0);`,
  'contact-foam': `
    let world = p[1].xy + (uv - vec2<f32>(0.5)) * p[1].zw;
    var foam = sample0(uv).r * exp(-p[2].x * p[0].z);
    for (var i = 0u; i < u32(p[0].w); i++) {
      let brush = inputs[i * 2u]; let motion = inputs[i * 2u + 1u];
      let feather = max(p[1].z / p[0].x, brush.z * 0.15);
      let distance = length(world - brush.xy);
      let rim = 1.0 - smoothstep(0.0, feather, abs(distance - brush.z));
      let disk = 1.0 - smoothstep(max(0.0, brush.z - feather), brush.z + feather, distance);
      foam = max(foam, select(rim, disk, motion.w > 0.5) * brush.w * exp(-p[2].x * motion.z));
    }
    return vec4<f32>(clamp(foam, 0.0, 1.0), 0.0, 0.0, 1.0);`,
  initialize: `
    if (p[8].w > 0.5) { let field = terrain(uv); return vec4<f32>(max(field.x - field.y, 0.0), field.y, 0.0, 1.0); }
    return p[11];`,
  forces: `
    var result = p[12];
    let world = p[1].xy + (uv - vec2<f32>(0.5)) * p[1].zw;
    for (var i = 0u; i < u32(p[0].w); i++) {
      let brush = inputs[i * 3u]; let extra = inputs[i * 3u + 1u];
      let weight = clamp(1.0 - length((world - brush.xy) / brush.z), 0.0, 1.0);
      let noise = textureSample(source0, impulseNoiseSampler, (world - brush.xy) / (2.0 * brush.z) + vec2<f32>(0.5)).r;
      result.r += brush.w * weight * impulseNoisePower(noise);
      result.g += clamp((weight - 0.75) / 0.25, 0.0, 1.0) * max(abs(brush.w * 100.0) - 0.25, 0.0) * extra.x;
    }
    return result;`,
  'velocity-forces': `return vec4<f32>(0.0, 0.0, 0.0, 1.0);`,
  ripple: `
    let offset = (p[1].xy - p[2].xy) / p[1].zw;
    let offset2 = (p[1].xy - p[3].xy) / p[1].zw;
    let q = uv + offset;
    let h = sample0(q).r; let previous = sample1(uv + offset2).r;
    let sum4 = sample0(q + vec2<f32>(texel.x, 0.0)).r + sample0(q - vec2<f32>(texel.x, 0.0)).r
      + sample0(q + vec2<f32>(0.0, texel.y)).r + sample0(q - vec2<f32>(0.0, texel.y)).r;
    let force = sample2(uv);
    let height = (0.5 * (4.0 * h + p[4].x * (sum4 - 4.0 * h)) - previous) * clamp(1.0 - p[4].y, 0.0, 1.0) + force.r;
    let shore = select(1.0, clamp(terrain(uv).x - terrain(uv).y, 0.0, 1.0), p[8].w > 0.5);
    let mask = clamp(ceil(force.a - p[5].w), 0.0, 1.0);
    let foamAverage = (sample0(q).g + sample0(q + vec2<f32>(texel.x, 0.0)).g
      + sample0(q - vec2<f32>(texel.x, 0.0)).g + sample0(q + vec2<f32>(0.0, texel.y)).g
      + sample0(q - vec2<f32>(0.0, texel.y)).g) / 5.0;
    let foam = clamp(foamAverage + max(-h * 100.0 - 2.0, 0.0) * p[19].w, 1.5 / p[0].x, 1.0 - 1.5 / p[0].x) * p[19].z;
    return vec4<f32>(vec2<f32>(height, foam + abs(force.g)) * mask * shore, 0.0, 1.0);`,
  'advect-height': `
    let q = uv + (p[1].xy - p[2].xy) / p[1].zw;
    let velocity = 0.5 * (sample1(q).rg + vec2<f32>(sample1(q + vec2<f32>(texel.x, 0.0)).r, sample1(q + vec2<f32>(0.0, texel.y)).g));
    let source = sample0(q - velocity * p[0].z / p[1].zw);
    var depth = source.r - p[5].y * p[0].z + sample2(uv).r;
    var bed = select(0.0, p[7].y - p[5].x, p[14].z >= 2.0);
    if (p[7].z > 0.5) {
      let field = terrain(uv); let targetDepth = max(field.x - field.y, 0.0);
      depth = mix(select(targetDepth, depth, source.g > -650.0), targetDepth, 1.0 - exp(-p[15].y * p[0].z));
      bed = mix(field.y, select(-targetDepth, p[7].y - targetDepth, p[14].z >= 2.0), p[15].z);
    }
    var foam = 0.0;
    if (p[7].w > 0.5) {
      let normal = normal0(q, p[15].w, 0.0, 0.0);
      foam = source.b * clamp(1.0 - p[16].x * p[0].z, 0.0, 1.0)
        + p[16].y * clamp(length(sample1(q).rg) / p[16].z, 0.0, 1.0) * clamp((length(normal.xz) - p[16].w) / p[17].x, 0.0, 1.0);
    }
    return vec4<f32>(depth, bed, foam, 1.0);`,
  'advect-velocity': `
    let q = uv + (p[1].xy - p[2].xy) / p[1].zw;
    let vx = sample0(q).r; let vz = sample0(q).g;
    let vxOther = sample0(q + vec2<f32>(-texel.x, texel.y) * 0.5).g;
    let vzOther = sample0(q + vec2<f32>(texel.x, -texel.y) * 0.5).r;
    return vec4<f32>(sample0(q - vec2<f32>(vx, vxOther) * p[0].z / (2.0 * p[1].zw)).r,
      sample0(q - vec2<f32>(vzOther, vz) * p[0].z / (2.0 * p[1].zw)).g, 0.0, 1.0);`,
  'height-divergence': `
    let value = sample0(uv); let velocity = sample1(uv).rg;
    let cell = p[1].zw / (p[0].xy - vec2<f32>(1.0));
    let divergence = (sample1(uv + vec2<f32>(texel.x, 0.0)).r - velocity.x) / cell.x
      + (sample1(uv + vec2<f32>(0.0, texel.y)).g - velocity.y) / cell.y;
    let expansion = select(clamp(max(divergence * p[0].z, 0.0), 0.0, 1.0), clamp(divergence * p[0].z, -0.5, 1.0), p[14].z >= 2.0);
    return vec4<f32>(max(value.r / (1.0 + expansion), 0.0), value.g, select(value.g * 100.0, value.b, p[14].z >= 2.0), 1.0);`,
  gravity: `
    let value = sample0(uv); let left = sample0(uv - vec2<f32>(texel.x, 0.0)); let down = sample0(uv - vec2<f32>(0.0, texel.y));
    let surface = value.r + value.g; let cell = p[1].zw / (p[0].xy - vec2<f32>(1.0));
    let slope = (vec2<f32>(left.r + left.g, down.r + down.g) - vec2<f32>(surface)) / cell;
    let edgeDepth = select(vec2<f32>(value.r), vec2<f32>(left.r, down.r), vec2<f32>(left.r + left.g, down.r + down.g) > vec2<f32>(surface));
    let velocity = (sample1(uv).rg + slope * p[4].w * p[0].z * clamp(edgeDepth / p[15].x, vec2<f32>(0.0), vec2<f32>(1.0))) * exp(-p[4].z * p[0].z);
    return vec4<f32>(velocity, 0.0, 1.0);`,
  'normal-height': `
    if (p[7].x < 0.5) {
      let offset = 1.0 / 1024.0;
      let positiveX = sample0(uv + vec2<f32>(offset, 0.0)).r; let negativeX = sample0(uv - vec2<f32>(offset, 0.0)).r;
      let positiveY = sample0(uv + vec2<f32>(0.0, offset)).r; let negativeY = sample0(uv - vec2<f32>(0.0, offset)).r;
      let normal = normalize(vec3<f32>(-(positiveX - negativeX) / 0.01, 1.0, -(positiveY - negativeY) / 0.01));
      return vec4<f32>(normal.xz, positiveX, 1.0);
    }
    let value = sample0(uv); let normal = normal0(uv, p[5].z, p[18].y, p[18].z);
    let ao = clamp((boxMask2D(uv, p[18].w) - 0.02) / 0.98, 0.0, 1.0);
    let surface = select(p[7].y, value.r + value.g, value.r > 0.0);
    let displacement = select(value.r - p[18].x, surface - p[7].y, p[14].z >= 2.0);
    return vec4<f32>(vec3<f32>(normal.xz, displacement) * ao, clamp(ao * value.b, 0.0, 1.0));`,
  wave: `
    let world = p[1].xy + (uv - vec2<f32>(0.5)) * p[1].zw;
    var wave = legacyGerstner(world);
    for (var iteration = 0u; iteration < 4u; iteration++) { wave = legacyGerstner(world - wave.displacement.xz); }
    let crest = sqrt(boxMask2D(uv, p[6].w)) * (clamp(-wave.normal.y - p[17].y, 0.0, 1.0) * p[6].x + max((wave.displacement.y - p[17].z) / p[17].w, 0.0));
    return vec4<f32>(crest, sample0(uv).r, wave.displacement.y, 1.0);`,
  'foam-diffuse': `
    let q = uv + (p[1].xy - p[2].xy) / p[1].zw;
    let current = sample0(q);
    let average = current.r + sample0(q + vec2<f32>(texel.x, 0.0)).r + sample0(q - vec2<f32>(texel.x, 0.0)).r
      + sample0(q + vec2<f32>(0.0, texel.y)).r + sample0(q - vec2<f32>(0.0, texel.y)).r;
    let wave = sample1(uv);
    let edge = pow(1.0 - clamp(length(max(abs(uv - vec2<f32>(.5)) - vec2<f32>(.5 - p[13].x), vec2<f32>(0.0))) / p[13].x, 0.0, 1.0), 1.0 / 16.0);
    return vec4<f32>((mix(current.r, average / 5.0, p[6].z) * (1.0 - p[6].y) + wave.r) * edge,
      clamp(wave.g * p[13].y + current.g * (1.0 - p[13].z), 0.0, 1.0), wave.b, 1.0);`,
  'foam-tonemap': `let value = sample0(uv); return vec4<f32>(1.0 - exp(-value.r * p[13].w), value.gb, 1.0);`,
  atlas: `
    let pixel = vec2<i32>(input.position.xy);
    if (any(pixel >= vec2<i32>(textureDimensions(source0)))) { return vec4<f32>(0.0); }
    return textureLoad(source0, pixel, 0);`,
};

export function waterFluidShader(
  stage: WaterFluidStage,
  count: number,
  linear: readonly boolean[],
  waterInfo: boolean,
  repeat: readonly boolean[] = [],
): string {
  const textures = Array.from(
    { length: count },
    (_, index) => `@group(0) @binding(${index}) var source${index}: texture_2d<f32>;`,
  ).join('\n');
  const samples = Array.from(
    { length: count },
    (_, index) => `
fn tap${index}(pixel: vec2<i32>) -> vec4<f32> {
  let size = vec2<i32>(textureDimensions(source${index}));
  return textureLoad(source${index}, ${stage !== 'ripple' && repeat[index] === true ? '(pixel % size + size) % size' : 'clamp(pixel, vec2<i32>(0), size - vec2<i32>(1))'}, 0);
}
fn sample${index}(uv: vec2<f32>) -> vec4<f32> {
  let pixel = uv * vec2<f32>(textureDimensions(source${index})) - vec2<f32>(0.5);
  ${
    linear[index] === false
      ? `return tap${index}(vec2<i32>(floor(pixel + vec2<f32>(0.5))));`
      : `let base = vec2<i32>(floor(pixel)); let weight = fract(pixel);
  return mix(mix(tap${index}(base), tap${index}(base + vec2<i32>(1,0)), weight.x),
    mix(tap${index}(base + vec2<i32>(0,1)), tap${index}(base + vec2<i32>(1,1)), weight.x), weight.y);`
  }
}`,
  ).join('\n');
  return `${FLUID_FULLSCREEN_WGSL}
${textures}
@group(0) @binding(${count}) var<storage, read> p: array<vec4<f32>>;
@group(0) @binding(${count + 1}) var<storage, read> inputs: array<vec4<f32>>;
${waterInfo ? `@group(0) @binding(${count + 2}) var waterInfo: texture_2d_array<f32>;` : ''}
${stage === 'forces' ? `@group(0) @binding(${count + 2}) var impulseNoiseSampler: sampler;\nfn impulseNoisePower(value: f32) -> f32 { if (value <= 2.980233e-8) { return 0.0; } return pow(value, 0.001); }` : ''}
${samples}
${
  stage === 'wave'
    ? `struct LegacyWave { displacement: vec3<f32>, normal: vec3<f32> };
fn legacyGerstner(world: vec2<f32>) -> LegacyWave {
  var displacement = vec3<f32>(0.0); var normal = vec3<f32>(0.0);
  for (var index = 0u; index < u32(p[19].x); index++) {
    let wave = inputs[index * 2u]; let shape = inputs[index * 2u + 1u];
    let phase = dot(world, wave.xy) * shape.y - shape.z * p[19].y;
    let sine = sin(phase); let cosine = cos(phase); let horizontal = -shape.w * wave.z * sine;
    displacement += vec3<f32>(wave.x * horizontal, wave.z * cosine, wave.y * horizontal);
    normal += vec3<f32>(sine * wave.z * shape.y * wave.x, cosine * shape.x * clamp(wave.z * 50.0 / wave.w, 0.0, 1.0), sine * wave.z * shape.y * wave.y);
  }
  let waveNormal = normalize(vec3<f32>(normal.x, 1.0 - normal.y, normal.z));
  let packed = floor(displacement * 10000.0) + (waveNormal + vec3<f32>(1.01)) / 2.02;
  return LegacyWave(floor(packed) / 10000.0, fract(packed) * 2.02 - vec3<f32>(1.01));
}`
    : ''
}
fn boxMask2D(uv: vec2<f32>, falloff: f32) -> f32 {
  return 1.0 - clamp(length(max(abs(uv - vec2<f32>(0.5)) - vec2<f32>(0.5 - falloff), vec2<f32>(0.0))) / falloff, 0.0, 1.0);
}
fn terrain(uv: vec2<f32>) -> vec2<f32> {
  ${
    waterInfo
      ? `let world = p[1].xy + (uv - vec2<f32>(0.5)) * p[1].zw;
  let infoUv = clamp((world - p[8].xy) / p[9].xy + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let size = vec2<i32>(textureDimensions(waterInfo));
  let data = textureLoad(waterInfo, clamp(vec2<i32>(infoUv * vec2<f32>(size)), vec2<i32>(0), size - vec2<i32>(1)), i32(p[8].z), 0);
  let ground = data.a * (p[9].w - p[10].x) + p[10].x;
  let water = select(data.b * (p[9].w - p[9].z) + p[9].z, ground - 2.56, data.b == 0.0);
  return vec2<f32>(water, ground);`
      : 'return vec2<f32>(p[7].y, p[7].y - p[5].x);'
  }
}
${
  count > 0
    ? `fn elevation0(uv: vec2<f32>, foamDensity: f32, foamHeightScale: f32) -> f32 {
  let value = sample0(uv); let cell = p[1].z / (p[0].x - 1.0);
  let surface = select(value.r + value.g, p[7].y, p[14].z >= 2.0 && value.r <= 0.0);
  return surface + (1.0 - exp(-value.b * foamDensity)) * foamHeightScale * cell;
}
fn normal0(uv: vec2<f32>, heightScale: f32, foamDensity: f32, foamHeightScale: f32) -> vec3<f32> {
  let texel = vec2<f32>(1.0) / p[0].xy; let point = (floor(uv * p[0].xy) + vec2<f32>(0.5)) / p[0].xy;
  let cell = p[1].zw / (p[0].xy - vec2<f32>(1.0));
  let dx = (elevation0(point + vec2<f32>(texel.x, 0.0), foamDensity, foamHeightScale) - elevation0(point - vec2<f32>(texel.x, 0.0), foamDensity, foamHeightScale)) / (2.0 * cell.x);
  let dz = (elevation0(point + vec2<f32>(0.0, texel.y), foamDensity, foamHeightScale) - elevation0(point - vec2<f32>(0.0, texel.y), foamDensity, foamHeightScale)) / (2.0 * cell.y);
  return normalize(vec3<f32>(-dx * heightScale, 1.0, -dz * heightScale));
}`
    : ''
}
@fragment fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.position.xy / p[0].xy; let texel = vec2<f32>(1.0) / p[0].xy;
  ${FLUID_EQUATIONS[stage]}
}`;
}

export const WATER_FLUID_DESCRIPTOR_STRIDE_FLOATS = 32;

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;
const GPU_BUF_STORAGE = 0x80;
const GPU_BUF_COPY_DST = 0x08;

const CLEAR_DESCRIPTOR: WaterFluidTargetSource = {
  format: 'rgba32float',
  filter: 'linear',
  address: 'clamp-to-edge',
  origin: 'top-left',
  channels: 'normal-xz-height-m',
  clear: [0, 0, 0, 0],
};

const CONTACT_FOAM_DESCRIPTOR: WaterFluidTargetSource = {
  format: 'rgba16float',
  filter: 'linear',
  address: 'clamp-to-edge',
  origin: 'top-left',
  channels: 'foam',
  clear: [0, 0, 0, 1],
};

export interface WaterFluidMaterialPublication {
  readonly render: WaterFluidRenderFrame;
  readonly waterInfo: WaterInfoFramePublication | undefined;
}

export type WaterFluidMaterialTopology = readonly [
  bodyCapacity: number,
  simulations: number,
  hasFoam: boolean,
  deviceGeneration: number,
  hasWaterInfo: boolean,
];

export interface WaterFluidBodyDescriptorInspection {
  readonly viewIdentity: string;
  readonly frameId: number | undefined;
  readonly deviceGeneration: number | undefined;
  readonly resource: string;
  readonly bodyIndex: number;
  readonly sharedFoam: boolean;
}

export type WaterFluidBodyDescriptorReader = (
  owner: NonNullable<RenderableSnapshot['waterOwner']>,
) => WaterFluidBodyDescriptorInspection | undefined;

export interface WaterFluidKernelNoiseBinding {
  readonly textureId: TextureId;
  readonly asset: SampledTextureAsset;
}

export interface WaterFluidKernelShallowFoamBinding {
  readonly foam: Readonly<{
    textureId: TextureId;
    format: GPUTextureFormat;
    width: number;
    height: number;
  }>;
  readonly mapping: Readonly<{
    textureId: TextureId;
    format: GPUTextureFormat;
    width: number;
    height: number;
  }>;
}

export interface WaterFluidKernelFrameInput {
  readonly waterFluid: WaterFluidRenderFrame;
  readonly waterInfoPublication: WaterInfoFramePublication | undefined;
  readonly heldSimulations?: ReadonlySet<string> | undefined;
  readonly resolveWaterInfoTexture?:
    | ((
        targetName: string,
        viewIdentity: string,
      ) =>
        | Readonly<{
            textureId: TextureId;
            format: GPUTextureFormat;
            width: number;
            height: number;
            layers: number;
          }>
        | undefined)
    | undefined;
  readonly resolveImpulseNoise?:
    | ((
        entry: WaterFluidRenderFrame['simulations'][number],
      ) => WaterFluidKernelNoiseBinding | undefined)
    | undefined;
  readonly resolveShallowFoamSource?:
    | ((source: WaterAdvancedShallowFoamSource) => WaterFluidKernelShallowFoamBinding | undefined)
    | undefined;
}

export interface WaterFluidKernelResourceSnapshot {
  readonly persistentTextures: ReadonlyMap<string, TextureId>;
  readonly buffers: ReadonlyMap<string, { readonly id: BufferId; readonly byteSize: number }>;
  readonly materialFieldsTextureId: TextureId | undefined;
  readonly contactFoamTextureId: TextureId | undefined;
  readonly descriptorBufferId: BufferId | undefined;
}

export interface WaterFluidKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly enabled?: boolean | undefined;
}

export interface WaterFluidKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setFrameInput(input: WaterFluidKernelFrameInput | undefined): void;
  /** Installs all fluid & contact-foam passes onto an explicit `KernelRenderGraphBuilder`. */
  installIntoGraph<Frame>(
    builder: KernelRenderGraphBuilderLike<Frame>,
    input: WaterFluidKernelFrameInput,
  ): Result<
    {
      readonly materialFields: KernelGraphTextureHandle;
      readonly contactFoam?: KernelGraphTextureHandle;
    },
    KernelError
  >;
  /** Writes the 32-float `WaterFluidDescriptor` table matching `packages/shader/src/water-fluid.wgsl`. */
  updateBodyDescriptors(
    publication: WaterFluidMaterialPublication,
    viewIdentity: string,
  ): Result<BufferId, KernelError>;
  inspectBodyDescriptor(
    owner: NonNullable<RenderableSnapshot['waterOwner']>,
  ): WaterFluidBodyDescriptorInspection | undefined;
  inspectResources(): WaterFluidKernelResourceSnapshot;
  /** Releases retired persistent textures from previous simulation generations (for iOS memory trimming). */
  trimRetired(): void;
  dispose(): void;
}

function waterFluidBodyCapacity(publication: WaterFluidMaterialPublication): number {
  return Math.max(1, publication.waterInfo?.waveUploadPlan.bodyData.length ?? 0);
}

export function waterFluidMaterialTopology(
  publication: WaterFluidMaterialPublication | undefined,
): WaterFluidMaterialTopology | undefined {
  if (publication === undefined) return undefined;
  const { render, waterInfo } = publication;
  return [
    waterFluidBodyCapacity(publication),
    render.simulations.length,
    render.contactFoam !== undefined,
    render.deviceGeneration,
    waterInfo !== undefined,
  ];
}

export function matchesWaterFluidMaterialTopology(
  shape: WaterFluidMaterialTopology | undefined,
  publication: WaterFluidMaterialPublication | undefined,
): boolean {
  if (shape === undefined || publication === undefined)
    return shape === undefined && publication === undefined;
  const { render, waterInfo } = publication;
  return (
    shape[0] === waterFluidBodyCapacity(publication) &&
    shape[1] === render.simulations.length &&
    shape[2] === (render.contactFoam !== undefined) &&
    shape[3] === render.deviceGeneration &&
    shape[4] === (waterInfo !== undefined)
  );
}

/** Packs the 20-vec4 (`80`-float) fluid solver uniform array in place (zero JS heap allocation). */
export function packWaterFluidParamsInto(
  values: Float32Array,
  frame: WaterFluidFrame,
  step: WaterFluidStep | undefined,
  info: WaterInfoDescriptorRow | undefined,
  width: number,
  height: number,
  clear: readonly number[],
  waveBody?: WaterWaveUploadBody,
  domain: 'solver' | 'wave-foam' = 'solver',
): Float32Array {
  values.fill(0);
  const recipe = frame.instance.recipe;
  const p = recipe.parameters;
  const foam = domain === 'wave-foam';
  const current = foam ? frame.waveFoamCenterM : (step?.centerM ?? frame.previousCenterM);
  const previous = foam
    ? frame.previousWaveFoamCenterM
    : (step?.previousCenterM ?? frame.previousFrameCenterM);
  const previous2 = foam
    ? frame.previous2WaveFoamCenterM
    : (step?.previous2CenterM ?? frame.previous2CenterM);
  const extent = foam
    ? ([recipe.waveFoam.gridExtentM, recipe.waveFoam.gridExtentM] as const)
    : recipe.gridExtentM;
  values.set(
    [
      width,
      height,
      step?.dt ?? 1 / recipe.virtualFps,
      step?.impulses.length ?? frame.impulses.length,
    ],
    0,
  );
  values.set([current[0], current[2], ...extent], 4);
  values.set([previous[0], previous[2], 0, 0], 8);
  values.set([previous2[0], previous2[2], 0, 0], 12);
  values.set(
    [p.travelSpeed, p.rippleDamping, p.fluidDampingPerSecond, p.gravityMPerSecSquared],
    16,
  );
  values.set(
    [p.constantWaterDepthM, p.evaporationMPerSecond, p.normalHeightScale, p.maskThreshold],
    20,
  );
  values.set([p.waveNormalAmount, p.foamFadePerFrame, p.foamDiffusion, p.waveEdgeFalloff], 24);
  values.set(
    [
      recipe.solverMode === 'shallow' ? 1 : 0,
      current[1],
      recipe.terrainMode === 'water-info' ? 1 : 0,
      recipe.shallowFoamEnabled ? 1 : 0,
    ],
    28,
  );
  if (info !== undefined && recipe.terrainMode === 'water-info') {
    const c = info.context;
    values.set([...c.centerXZ, info.slice, 1], 32);
    values.set([...c.extentXZ, c.waterYMinM, c.waterYMaxM], 36);
    values.set([c.groundYMinM, 0, 0, 0], 40);
  }
  values.set(clear, 44);
  values.set(recipe.targets.forces.clear, 48);
  values.set(
    [p.foamEdgeFalloff, p.foamWetPerMeter, p.foamWetFadePerFrame, p.foamToneMapDensity],
    52,
  );
  values.set(
    [
      (current[0] - previous[0]) / extent[0],
      (current[2] - previous[2]) / extent[1],
      recipe.configurationVersion,
      0,
    ],
    56,
  );
  values.set(
    [
      p.shallowEdgeLengthM,
      p.shallowFadingBackPerSecond,
      p.terrainUseWaterDepthOnly,
      p.shallowNormalHeightScale,
    ],
    60,
  );
  values.set(
    [
      p.shallowFoamFadePerSecond,
      p.shallowFoamInjection,
      p.shallowVelocityForFoamMPerSecond,
      p.shallowFoamSlopeMinimum,
    ],
    64,
  );
  values.set(
    [p.shallowFoamSlopeRange, p.waveNormalBias, p.waveMinimumHeightM, p.waveHeightDivisorM],
    68,
  );
  values.set(
    [p.normalDefaultDepthM, p.normalFoamAmount, p.normalFoamHeightScale, p.normalEdgeFalloff],
    72,
  );
  values.set(
    [
      waveBody?.supportsWaves ? waveBody.waveSet.waves.length : 0,
      (waveBody?.timeSeconds ?? frame.timeSeconds) + p.waveTimeBiasSeconds,
      p.rippleFoamDamping,
      p.rippleFoamErasure,
    ],
    76,
  );
  return values;
}

/** Writes the per-body `WaterFluidDescriptor` rows matching `packages/shader/src/water-fluid.wgsl`. */
export function writeWaterFluidBodyDescriptors(
  table: Float32Array,
  source: WaterFluidMaterialPublication,
): void {
  const publication = source.waterInfo;
  for (const [index, item] of source.render.simulations.entries()) {
    const frame = item.frame;
    const body = publication?.waveBodies.find(
      (row) =>
        row.worldId === item.worldIndex &&
        row.bodyGuid === frame.instance.bodyGuid &&
        row.bodyGeneration === frame.instance.bodyGeneration,
    );
    if (body === undefined || publication === undefined) continue;
    const key = waterBodyOwnerKey(
      body.worldIdentity,
      body.bodyGuid,
      body.bodyGeneration,
      body.zoneGeneration,
    );
    const bodyIndex = publication.waveUploadPlan.bodyIndices.get(key);
    if (bodyIndex === undefined) continue;
    const center = frame.previousCenterM;
    const recipe = frame.instance.recipe;
    const addresses = [
      recipe.targets.normalHeight,
      recipe.solverMode === 'shallow' ? recipe.targets.velocity : recipe.targets.velocityForces,
      recipe.targets.forces,
      recipe.targets.foam,
      recipe.targets.normalHeight,
    ];
    const repeatMask = addresses.reduce(
      (mask, target, field) => mask | (target.address === 'repeat' ? 1 << field : 0),
      0,
    );
    const linearMask = addresses.reduce(
      (mask, target, field) => mask | (target.filter === 'linear' ? 1 << field : 0),
      0,
    );
    table.set(
      [
        center[0],
        center[2],
        ...recipe.gridExtentM,
        index * 5,
        1,
        frame.simulationGeneration,
        frame.steps.at(-1)?.fixedStep ?? frame.baseStep,
        frame.deviceGeneration,
        frame.instance.bodyGeneration,
        frame.instance.recipe.foamEnabled ? 1 : 0,
        0,
        ...recipe.resolution,
        repeatMask,
        linearMask,
        frame.previousFrameCenterM[0],
        frame.previousFrameCenterM[2],
        ...recipe.gridExtentM,
        frame.waveFoamCenterM[0],
        frame.waveFoamCenterM[2],
        recipe.waveFoam.gridExtentM,
        recipe.waveFoam.gridExtentM,
        frame.previousWaveFoamCenterM[0],
        frame.previousWaveFoamCenterM[2],
        recipe.waveFoam.gridExtentM,
        recipe.waveFoam.gridExtentM,
        recipe.waveFoam.resolution,
        recipe.waveFoam.resolution,
        0,
        0,
      ],
      bodyIndex * WATER_FLUID_DESCRIPTOR_STRIDE_FLOATS,
    );
  }
  const contactFoam = source.render.contactFoam;
  if (publication !== undefined && contactFoam !== undefined) {
    const owners = new Set(contactFoam.owners.map(waterFluidFoamOwnerKey));
    for (const body of publication.waveBodies) {
      if (
        !owners.has(
          waterFluidFoamOwnerKey({
            worldIdentity: body.worldIdentity,
            bodyGuid: body.bodyGuid,
            bodyGeneration: body.bodyGeneration,
          }),
        )
      )
        continue;
      const key = waterBodyOwnerKey(
        body.worldIdentity,
        body.bodyGuid,
        body.bodyGeneration,
        body.zoneGeneration,
      );
      const index = publication.waveUploadPlan.bodyIndices.get(key);
      if (index === undefined) continue;
      table[index * WATER_FLUID_DESCRIPTOR_STRIDE_FLOATS + 11] = 1;
    }
  }
}

interface OwnedTexRecord {
  readonly id: TextureId;
  readonly width: number;
  readonly height: number;
  readonly layers: number;
  readonly format: GPUTextureFormat;
  lastFrameUsed: number;
}

interface OwnedBufRecord {
  readonly id: BufferId;
  readonly byteSize: number;
  lastFrameUsed: number;
}

interface FluidKernelSource {
  readonly ref: KernelGraphTextureRef;
  readonly descriptor: {
    readonly format: GPUTextureFormat;
    readonly filter: 'linear' | 'nearest';
    readonly address: 'repeat' | 'clamp-to-edge';
  };
}

interface FluidKernelTarget extends FluidKernelSource {
  readonly texture: KernelGraphTextureHandle;
  readonly descriptor: WaterFluidTargetSource;
  readonly resolution: readonly [number, number];
}

function fluidInvalid(field: string): Result<never, KernelError> {
  return kernelErr(
    'kernel-handle-invalid',
    'water-fluid-kernel',
    `same-generation Water fluid ${field}`,
    'unavailable',
  );
}

function infoRowForFluid(
  publication: WaterInfoFramePublication | undefined,
  worldIndex: number,
  worldIdentity: string,
  frame: WaterFluidFrame,
): WaterInfoDescriptorRow | undefined {
  return [...(publication?.rows.values() ?? [])].find(
    (row) =>
      row.worldId === worldIndex &&
      row.worldIdentity === worldIdentity &&
      row.bodyGuid === frame.instance.bodyGuid &&
      row.bodyGeneration === frame.instance.bodyGeneration &&
      row.deviceGeneration === frame.deviceGeneration,
  );
}

function fluidStepStages(
  solverMode: WaterFluidRenderFrame['simulations'][number]['frame']['instance']['recipe']['solverMode'],
  step: WaterFluidRenderFrame['simulations'][number]['frame']['steps'][number],
  get: (name: string) => FluidKernelTarget,
): readonly (readonly [
  WaterFluidStage,
  readonly FluidKernelTarget[],
  FluidKernelTarget,
  boolean?,
])[] {
  if (solverMode === 'ripple')
    return [
      [
        'ripple',
        [get(`height${step.before.current}`), get(`height${step.before.previous}`), get('forces')],
        get(`height${step.after.current}`),
        true,
      ],
    ];
  const h0 = get(`height${step.before.heightReadSide}`);
  const h1 = get(`height${1 - step.before.heightReadSide}`);
  const v0 = get(`velocity${step.before.velocityReadSide}`);
  const v1 = get(`velocity${1 - step.before.velocityReadSide}`);
  return [
    ['advect-height', [h0, v0, get('forces')], h1, true],
    ['advect-velocity', [v0], v1],
    ['height-divergence', [h1, v1], h0],
    ['gravity', [h0, v1], v0],
  ];
}

/**
 * Creates a `KernelRenderGraph`-native Water Fluid & Contact/Shallow Foam Simulation feature.
 *
 * Uses `KernelAssetApi` persistent ping-pong history textures, `TransientTexturePool`-aliased
 * intermediates, dense Vulkan-compatible bindings, zero per-frame JS parameter/event scratch
 * allocations, and deterministic `trimRetired()` / `dispose()` memory management.
 */
export function createWaterFluidKernelFeature(
  assets: KernelAssetApi,
  options: WaterFluidKernelFeatureOptions = {},
): WaterFluidKernelFeatureHandle {
  const featureName = options.name ?? 'kernel.water-fluid';
  const persistentTextures = new Map<string, OwnedTexRecord>();
  const buffers = new Map<string, OwnedBufRecord>();
  const shaderCache = new Map<string, ShaderProgramId>();
  let impulseSamplerId: SamplerId | undefined;

  // Reusable zero-allocation scratch buffers
  const paramScratch = new Float32Array(80);
  const contactEventScratch = new Float32Array(
    WATER_FLUID_FOAM_EVENT_CAPACITY * (WATER_FLUID_FOAM_EVENT_STRIDE_BYTES / 4),
  );
  const emptyForceScratch = new Float32Array(4);
  let descriptorTableScratch = new Float32Array(WATER_FLUID_DESCRIPTOR_STRIDE_FLOATS);
  let descriptorBufferId: BufferId | undefined;
  let descriptorBufferBytes = 0;
  let lastDescriptorPub: WaterFluidMaterialPublication | undefined;
  let lastDescriptorView = 'camera:0';

  let currentInput: WaterFluidKernelFrameInput | undefined;
  let frameEpoch = 0;
  let materialFieldsTextureId: TextureId | undefined;
  let contactFoamTextureId: TextureId | undefined;

  function ensureImpulseSampler(): Result<SamplerId, KernelError> {
    if (impulseSamplerId !== undefined) return ok(impulseSamplerId);
    const created = assets.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'nearest',
      label: `${featureName}.impulse-sampler`,
    });
    if (!created.ok) return created;
    impulseSamplerId = created.value;
    return ok(impulseSamplerId);
  }

  function ensurePersistentTexture(
    key: string,
    width: number,
    height: number,
    layers: number,
    format: GPUTextureFormat,
  ): Result<TextureId, KernelError> {
    const existing = persistentTextures.get(key);
    if (
      existing !== undefined &&
      existing.width === width &&
      existing.height === height &&
      existing.layers === layers &&
      existing.format === format
    ) {
      existing.lastFrameUsed = frameEpoch;
      return ok(existing.id);
    }
    if (existing !== undefined) {
      assets.destroyTexture(existing.id);
      persistentTextures.delete(key);
    }
    const created = assets.createTexture({
      width,
      height,
      arrayLayerCount: layers,
      format: gpuTextureFormatToCode(format),
      usage:
        GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT,
      label: key,
    });
    if (!created.ok) return created;
    persistentTextures.set(key, {
      id: created.value,
      width,
      height,
      layers,
      format,
      lastFrameUsed: frameEpoch,
    });
    return ok(created.value);
  }

  function ensureStorageBuffer(
    key: string,
    data: Float32Array,
    capacityBytes = data.byteLength,
  ): Result<BufferId, KernelError> {
    const alignedBytes = Math.max(16, (capacityBytes + 15) & ~15);
    const existing = buffers.get(key);
    let bufId: BufferId;
    if (existing !== undefined && existing.byteSize === alignedBytes) {
      existing.lastFrameUsed = frameEpoch;
      bufId = existing.id;
    } else {
      if (existing !== undefined) {
        assets.destroyBuffer(existing.id);
        buffers.delete(key);
      }
      const created = assets.createBuffer({
        size: alignedBytes,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: key,
      });
      if (!created.ok) return created;
      bufId = created.value;
      buffers.set(key, { id: bufId, byteSize: alignedBytes, lastFrameUsed: frameEpoch });
    }
    const writeRes = assets.writeBuffer(
      bufId,
      0,
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
    if (!writeRes.ok) return writeRes;
    return ok(bufId);
  }

  function ensureStageShader(
    stage: WaterFluidStage,
    format: GPUTextureFormat,
    sources: readonly FluidKernelSource[],
    hasWaterInfo: boolean,
  ): Result<ShaderProgramId, KernelError> {
    const linear = sources.map((item) => item.descriptor.filter === 'linear');
    const repeat = sources.map((item) => item.descriptor.address === 'repeat');
    const cacheKey = `${stage}|${format}|${sources.length}|${linear.map(Number).join('')}|${hasWaterInfo ? 1 : 0}|${repeat.map(Number).join('')}`;
    const cached = shaderCache.get(cacheKey);
    if (cached !== undefined) return ok(cached);
    const code = waterFluidShader(stage, sources.length, linear, hasWaterInfo, repeat);
    const reg = assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [format],
      label: `water-fluid-${stage}-${format}`,
    });
    if (!reg.ok) return reg;
    shaderCache.set(cacheKey, reg.value);
    return ok(reg.value);
  }

  function importPersistentTarget<Frame>(
    builder: KernelRenderGraphBuilderLike<Frame>,
    key: string,
    descriptor: WaterFluidTargetSource,
    resolution: readonly [number, number],
    layers = 1,
  ): Result<FluidKernelTarget, KernelError> {
    const texRes = ensurePersistentTexture(
      key,
      resolution[0],
      resolution[1],
      layers,
      descriptor.format,
    );
    if (!texRes.ok) return texRes;
    const texId = texRes.value;
    const handleRes = builder.importTexture(
      key,
      {
        format: descriptor.format,
        width: resolution[0],
        height: resolution[1],
        arrayLayerCount: layers,
      },
      () => texId,
    );
    if (!handleRes.ok) return handleRes;
    return ok({
      texture: handleRes.value,
      ref: handleRes.value,
      descriptor,
      resolution,
    });
  }

  function clearFluidTarget<Frame>(
    builder: KernelRenderGraphBuilderLike<Frame>,
    passName: string,
    destination: FluidKernelTarget,
    record?: { readonly render: WaterFluidRenderFrame; readonly id: string },
  ): Result<void, KernelError> {
    record?.render.required.add(record.id);
    const c = destination.descriptor.clear;
    const res = builder.addRasterPass(passName, {
      colorAttachments: [
        {
          target: destination.ref,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, c[3] ?? 0],
        },
      ],
      encode: () => {
        record?.render.encoded.add(record.id);
      },
    });
    return res.ok ? ok(undefined) : res;
  }

  function addFluidRasterPass<Frame>(
    builder: KernelRenderGraphBuilderLike<Frame>,
    passName: string,
    stage: WaterFluidStage,
    sources: readonly FluidKernelSource[],
    destination: FluidKernelTarget,
    paramBuf: KernelGraphBufferHandle,
    inputBuf: KernelGraphBufferHandle,
    waterInfoRef: KernelGraphTextureRef | undefined,
    arrayLayer: number | undefined,
    record?: { readonly render: WaterFluidRenderFrame; readonly id: string },
  ): Result<void, KernelError> {
    const shaderRes = ensureStageShader(
      stage,
      destination.descriptor.format,
      sources,
      waterInfoRef !== undefined,
    );
    if (!shaderRes.ok) return shaderRes;
    const shaderId = shaderRes.value;
    let samplerId: SamplerId | undefined;
    if (stage === 'forces') {
      const sRes = ensureImpulseSampler();
      if (!sRes.ok) return sRes;
      samplerId = sRes.value;
    }
    record?.render.required.add(record.id);
    const reads: KernelGraphTextureRef[] = sources.map((s) => s.ref);
    if (waterInfoRef !== undefined) reads.push(waterInfoRef);
    // Every stage's fs_main computes `let uv = input.position.xy / p[0].xy`, so `p` is always statically used.
    // Only `forces`, `wave`, and `contact-foam` statically reference `inputs`.
    const usesParams = true;
    const usesInputs = stage === 'forces' || stage === 'wave' || stage === 'contact-foam';
    const bufferReads: KernelGraphBufferHandle[] = [];
    if (usesParams) bufferReads.push(paramBuf);
    if (usesInputs) bufferReads.push(inputBuf);
    let bgId: BindingSetId = 0 as BindingSetId;
    const passRes = builder.addRasterPass(passName, {
      reads,
      bufferReads,
      colorAttachments: [
        {
          target: destination.ref,
          ...(arrayLayer === undefined ? {} : { arrayLayer }),
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 0],
        },
      ],
      prepare: (_frame, res) => {
        const b = res.beginBindingSet();
        for (let i = 0; i < sources.length; i++) {
          const src = sources[i];
          if (src !== undefined) res.bindTexture(b, i, src.ref);
        }
        if (usesParams) b.bindBuffer(sources.length, res.buffer(paramBuf));
        if (usesInputs) b.bindBuffer(sources.length + 1, res.buffer(inputBuf));
        if (waterInfoRef !== undefined) {
          res.bindTexture(b, sources.length + 2, waterInfoRef);
        } else if (samplerId !== undefined) {
          b.bindSampler(sources.length + 2, samplerId);
        }
        bgId = b.finish();
      },
      encode: (pass) => {
        pass.drawFullscreen(shaderId, bgId);
        record?.render.encoded.add(record.id);
      },
    });
    return passRes.ok ? ok(undefined) : passRes;
  }

  function installIntoGraph<Frame>(
    builder: KernelRenderGraphBuilderLike<Frame>,
    input: WaterFluidKernelFrameInput,
  ): Result<
    {
      readonly materialFields: KernelGraphTextureHandle;
      readonly contactFoam?: KernelGraphTextureHandle;
    },
    KernelError
  > {
    frameEpoch += 1;
    const render = input.waterFluid;
    const publication = input.waterInfoPublication;
    const emptyForcesRes = ensureStorageBuffer(`${featureName}.empty-forces`, emptyForceScratch);
    if (!emptyForcesRes.ok) return emptyForcesRes;
    const emptyForcesHandleRes = builder.importBuffer(
      `${featureName}.empty-forces`,
      () => emptyForcesRes.value,
    );
    if (!emptyForcesHandleRes.ok) return emptyForcesHandleRes;
    const emptyForcesBuf = emptyForcesHandleRes.value;

    const projections: {
      readonly id: string;
      readonly frame: WaterFluidFrame;
      readonly fields: readonly FluidKernelTarget[];
    }[] = [];

    for (const entry of render.simulations) {
      const { frame, worldIndex } = entry;
      const recipe = frame.instance.recipe;
      const foamResolution = [recipe.waveFoam.resolution, recipe.waveFoam.resolution] as const;
      const id = waterFluidSimulationKey(entry);
      const label = `water-fluid-${id}-${frame.simulationGeneration}-device${frame.deviceGeneration}`;

      const rt = new Map<string, FluidKernelTarget>();
      const physical =
        recipe.solverMode === 'ripple'
          ? ([
              ['height0', 'height'],
              ['height1', 'height'],
              ['height2', 'height'],
            ] as const)
          : ([
              ['height0', 'height'],
              ['height1', 'height'],
              ['velocity0', 'velocity'],
              ['velocity1', 'velocity'],
            ] as const);
      for (const [name, kind] of [
        ...physical,
        ['forces', 'forces'],
        ['velocity-forces', 'velocityForces'],
        ['normal-height', 'normalHeight'],
        ['normal-previous', 'normalHeight'],
        ...(recipe.foamEnabled
          ? [
              ['wave', 'wave'],
              ['foam0', 'foam'],
              ['foam1', 'foam'],
              ['foam-output', 'foam'],
            ]
          : [['foam-neutral', 'foam']]),
      ] as readonly (readonly [string, WaterFluidTarget])[]) {
        const created = importPersistentTarget(
          builder,
          `${label}-${name}`,
          recipe.targets[kind],
          kind === 'wave' || kind === 'foam' ? foamResolution : recipe.resolution,
        );
        if (!created.ok) return created;
        rt.set(name, created.value);
      }
      if (recipe.solverMode === 'ripple') {
        const black = importPersistentTarget(
          builder,
          `${label}-wave-shallow-black`,
          CLEAR_DESCRIPTOR,
          [1, 1],
        );
        if (!black.ok) return black;
        rt.set('wave-shallow-black', black.value);
      }
      const get = (name: string): FluidKernelTarget => {
        const target = rt.get(name);
        if (target === undefined) throw new Error(`Missing fluid target ${label}-${name}`);
        return target;
      };

      const projectFields = () => {
        projections.push({
          id,
          frame,
          fields: [
            get('normal-height'),
            recipe.solverMode === 'shallow'
              ? get(`velocity${frame.roles.velocityReadSide}`)
              : get('velocity-forces'),
            get('forces'),
            get(recipe.foamEnabled ? 'foam-output' : 'foam-neutral'),
            get('normal-previous'),
          ],
        });
      };

      if (input.heldSimulations?.has(id)) {
        projectFields();
        continue;
      }

      const row = infoRowForFluid(publication, worldIndex, entry.worldIdentity, frame);
      const waveBody = publication?.waveBodies.find(
        (body) =>
          body.worldIdentity === entry.worldIdentity &&
          body.worldId === worldIndex &&
          body.bodyGuid === frame.instance.bodyGuid &&
          body.bodyGeneration === frame.instance.bodyGeneration,
      );
      if (
        row !== undefined &&
        (row.worldIdentity !== entry.worldIdentity ||
          row.frameGeneration !== render.frameNumber ||
          publication?.viewIdentity !== render.waterInfoViewIdentity ||
          publication?.frameGeneration !== render.frameNumber ||
          publication?.deviceGeneration !== render.deviceGeneration)
      ) {
        return fluidInvalid(`${id} WaterInfo closure`);
      }
      if (recipe.foamEnabled && (waveBody === undefined || waveBody.waveSet.waves.length > 32)) {
        return fluidInvalid(`${id} legacy wave input (at most 32 waves)`);
      }

      let waveBuf: KernelGraphBufferHandle | undefined;
      if (recipe.foamEnabled && waveBody !== undefined) {
        const waveValues = new Float32Array(Math.max(4, waveBody.waveSet.waves.length * 8));
        waveBody.waveSet.waves.forEach((wave, index) => {
          waveValues.set(
            [
              ...wave.directionXZ,
              wave.amplitudeM,
              wave.wavelengthM,
              wave.steepness,
              wave.kPerM,
              wave.omegaPerSec,
              wave.gpuQ,
            ],
            index * 8,
          );
        });
        const wId = ensureStorageBuffer(`${label}-legacy-waves`, waveValues);
        if (!wId.ok) return wId;
        const wHandle = builder.importBuffer(`${label}-legacy-waves`, () => wId.value);
        if (!wHandle.ok) return wHandle;
        waveBuf = wHandle.value;
      }

      let terrainRef: KernelGraphTextureHandle | undefined;
      if (recipe.terrainMode === 'water-info') {
        const resolved =
          row === undefined
            ? undefined
            : input.resolveWaterInfoTexture?.(
                row.targetName,
                render.waterInfoViewIdentity ?? 'camera:0',
              );
        if (resolved === undefined) return fluidInvalid(`${id} WaterInfo closure`);
        const tHandle = builder.importTexture(
          `${label}-water-info`,
          {
            format: resolved.format,
            width: resolved.width,
            height: resolved.height,
            arrayLayerCount: resolved.layers,
          },
          () => resolved.textureId,
        );
        if (!tHandle.ok) return tHandle;
        terrainRef = tHandle.value;
      }

      const uploadParam = (
        key: string,
        step: WaterFluidStep | undefined,
        res: readonly [number, number],
        clear: readonly number[],
        domain: 'solver' | 'wave-foam' = 'solver',
        overrideCenterXZ?: readonly [number, number],
      ): Result<KernelGraphBufferHandle, KernelError> => {
        packWaterFluidParamsInto(
          paramScratch,
          frame,
          step,
          row,
          res[0],
          res[1],
          clear,
          waveBody,
          domain,
        );
        if (overrideCenterXZ !== undefined) {
          paramScratch[4] = overrideCenterXZ[0];
          paramScratch[5] = overrideCenterXZ[1];
        }
        const bId = ensureStorageBuffer(key, paramScratch);
        if (!bId.ok) return bId;
        return builder.importBuffer(key, () => bId.value);
      };

      if (frame.initialize) {
        for (const [name, destination] of rt) {
          if (name === 'foam-neutral') continue;
          const record = { render, id: `${id}/initialize/${name}` };
          if (
            name.startsWith('height') &&
            recipe.solverMode === 'shallow' &&
            terrainRef !== undefined
          ) {
            const pBuf = uploadParam(
              `${label}-initialize-${name}-params`,
              undefined,
              recipe.resolution,
              destination.descriptor.clear,
            );
            if (!pBuf.ok) return pBuf;
            const initPass = addFluidRasterPass(
              builder,
              `${label}-initialize-${name}`,
              'initialize',
              [],
              destination,
              pBuf.value,
              emptyForcesBuf,
              terrainRef,
              undefined,
              record,
            );
            if (!initPass.ok) return initPass;
          } else {
            const cleared = clearFluidTarget(
              builder,
              `${label}-initialize-${name}`,
              destination,
              record,
            );
            if (!cleared.ok) return cleared;
          }
        }
      }

      const histParam = uploadParam(
        `${label}-history-params`,
        undefined,
        recipe.resolution,
        recipe.targets.normalHeight.clear,
      );
      if (!histParam.ok) return histParam;
      const histPass = addFluidRasterPass(
        builder,
        `${label}-preserve-material-history`,
        'atlas',
        [get('normal-height')],
        get('normal-previous'),
        histParam.value,
        emptyForcesBuf,
        undefined,
        undefined,
        { render, id: `${id}/preserve-material-history` },
      );
      if (!histPass.ok) return histPass;

      const forceData = new Float32Array(Math.max(4, frame.impulses.length * 12));
      frame.impulses.forEach((impulse, index) => {
        forceData.set(
          [
            impulse.positionM[0],
            impulse.positionM[2],
            impulse.radiusM,
            impulse.heightDeltaM,
            impulse.foamStrength,
            impulse.positionM[1],
            impulse.sequence,
            0,
            0,
            0,
            0,
            0,
          ],
          index * 12,
        );
      });
      const forceBufId = ensureStorageBuffer(`${label}-force-snapshot`, forceData);
      if (!forceBufId.ok) return forceBufId;
      const forceBufRes = builder.importBuffer(`${label}-force-snapshot`, () => forceBufId.value);
      if (!forceBufRes.ok) return forceBufRes;
      const forceBuf = forceBufRes.value;

      const forceParam = uploadParam(
        `${label}-force-params`,
        undefined,
        recipe.resolution,
        recipe.targets.forces.clear,
        'solver',
        [frame.previousFrameCenterM[0], frame.previousFrameCenterM[2]],
      );
      if (!forceParam.ok) return forceParam;

      for (const [stage, destination] of [
        ['forces', get('forces')],
        ['velocity-forces', get('velocity-forces')],
      ] as const) {
        const record = { render, id: `${id}/tick-${stage}` };
        if (stage === 'velocity-forces' || frame.impulses.length === 0) {
          const cleared = clearFluidTarget(builder, `${label}-tick-${stage}`, destination, record);
          if (!cleared.ok) return cleared;
        } else {
          const noise = input.resolveImpulseNoise?.(entry);
          if (noise === undefined) return fluidInvalid(`${id} default impulse noise residency`);
          const nHandle = builder.importTexture(
            `${label}-impulse-noise-${entry.impulseNoise?.revision ?? 0}`,
            {
              format: noise.asset.format,
              width: noise.asset.shape.extent.width,
              height: noise.asset.shape.extent.height,
            },
            () => noise.textureId,
          );
          if (!nHandle.ok) return nHandle;
          const forcePass = addFluidRasterPass(
            builder,
            `${label}-tick-${stage}`,
            stage,
            [
              {
                ref: nHandle.value,
                descriptor: { format: noise.asset.format, filter: 'linear', address: 'repeat' },
              },
            ],
            destination,
            forceParam.value,
            forceBuf,
            undefined,
            undefined,
            record,
          );
          if (!forcePass.ok) return forcePass;
        }
      }

      for (const step of frame.steps) {
        const stepParam = uploadParam(
          `${label}-step${step.fixedStep}-params`,
          step,
          recipe.resolution,
          recipe.targets.height.clear,
        );
        if (!stepParam.ok) return stepParam;
        for (const [stage, sources, destination, withTerrain] of fluidStepStages(
          recipe.solverMode,
          step,
          get,
        )) {
          const passRes = addFluidRasterPass(
            builder,
            `${label}-step${step.fixedStep}-${stage}`,
            stage,
            sources,
            destination,
            stepParam.value,
            forceBuf,
            withTerrain ? terrainRef : undefined,
            undefined,
            { render, id: `${id}/step${step.fixedStep}/${stage}` },
          );
          if (!passRes.ok) return passRes;
        }
      }

      const tickParam = uploadParam(
        `${label}-tick-params`,
        undefined,
        recipe.resolution,
        recipe.targets.height.clear,
      );
      if (!tickParam.ok) return tickParam;
      const height = get(
        `height${recipe.solverMode === 'ripple' ? frame.roles.current : frame.roles.heightReadSide}`,
      );
      const normalPass = addFluidRasterPass(
        builder,
        `${label}-tick-normal-height`,
        'normal-height',
        [height],
        get('normal-height'),
        tickParam.value,
        forceBuf,
        undefined,
        undefined,
        { render, id: `${id}/tick-normal-height` },
      );
      if (!normalPass.ok) return normalPass;

      if (!recipe.foamEnabled) {
        const cleared = clearFluidTarget(
          builder,
          `${label}-foam-neutral-clear`,
          get('foam-neutral'),
        );
        if (!cleared.ok) return cleared;
      } else {
        const foamParam = uploadParam(
          `${label}-tick-wave-foam-params`,
          undefined,
          foamResolution,
          recipe.targets.foam.clear,
          'wave-foam',
        );
        if (!foamParam.ok) return foamParam;
        for (const [stage, sources, destination] of [
          [
            'wave',
            [recipe.solverMode === 'shallow' ? height : get('wave-shallow-black')],
            get('wave'),
          ],
          [
            'foam-diffuse',
            [get(`foam${1 - frame.roles.foamReadSide}`), get('wave')],
            get(`foam${frame.roles.foamReadSide}`),
          ],
          ['foam-tonemap', [get(`foam${frame.roles.foamReadSide}`)], get('foam-output')],
        ] as const) {
          const passRes = addFluidRasterPass(
            builder,
            `${label}-tick-${stage}`,
            stage,
            sources,
            destination,
            foamParam.value,
            stage === 'wave' && waveBuf !== undefined ? waveBuf : forceBuf,
            undefined,
            undefined,
            { render, id: `${id}/tick-${stage}` },
          );
          if (!passRes.ok) return passRes;
        }
      }

      projectFields();
    }

    // Material field atlas (`texture_2d_array<f32>`, 5 layers per simulation matching `water-fluid.wgsl`)
    const width = Math.max(
      1,
      ...projections.flatMap((item) => item.fields.map((field) => field.resolution[0])),
    );
    const height = Math.max(
      1,
      ...projections.flatMap((item) => item.fields.map((field) => field.resolution[1])),
    );
    const layers = Math.max(1, projections.length * 5);
    const atlasRes = importPersistentTarget(
      builder,
      'water-fluid-material-fields',
      CLEAR_DESCRIPTOR,
      [width, height],
      layers,
    );
    if (!atlasRes.ok) return atlasRes;
    materialFieldsTextureId = persistentTextures.get('water-fluid-material-fields')?.id;
    if (projections.length === 0) {
      const cleared = clearFluidTarget(
        builder,
        'water-fluid-material-fields-disabled',
        atlasRes.value,
      );
      if (!cleared.ok) return cleared;
    }
    for (const [index, item] of projections.entries()) {
      packWaterFluidParamsInto(
        paramScratch,
        item.frame,
        undefined,
        undefined,
        width,
        height,
        [0, 0, 0, 0],
      );
      const pId = ensureStorageBuffer(`water-fluid-atlas${index}-params`, paramScratch);
      if (!pId.ok) return pId;
      const pHandle = builder.importBuffer(`water-fluid-atlas${index}-params`, () => pId.value);
      if (!pHandle.ok) return pHandle;
      for (const [field, source] of item.fields.entries()) {
        const layerPass = addFluidRasterPass(
          builder,
          `water-fluid-atlas${index}-field${field}`,
          'atlas',
          [source],
          atlasRes.value,
          pHandle.value,
          emptyForcesBuf,
          undefined,
          index * 5 + field,
          input.heldSimulations?.has(item.id)
            ? undefined
            : { render, id: `${item.id}/material-field${field}` },
        );
        if (!layerPass.ok) return layerPass;
      }
    }

    // Shared Contact + Shallow Foam history (`water-fluid-foam`)
    let contactFoamHandle: KernelGraphTextureHandle | undefined;
    const foam = render.contactFoam;
    if (foam !== undefined) {
      const res = [foam.options.resolution, foam.options.resolution] as const;
      const firstKey = `water-fluid-contact-${foam.generation}-device${foam.deviceGeneration}-history0`;
      const secondKey = `water-fluid-contact-${foam.generation}-device${foam.deviceGeneration}-history1`;
      const first = importPersistentTarget(builder, firstKey, CONTACT_FOAM_DESCRIPTOR, res);
      if (!first.ok) return first;
      const second = importPersistentTarget(builder, secondKey, CONTACT_FOAM_DESCRIPTOR, res);
      if (!second.ok) return second;
      const read = foam.readSide === 0 ? second.value : first.value;
      const write = foam.readSide === 0 ? first.value : second.value;

      if (foam.initialize) {
        for (const [side, dest] of [read, write].entries()) {
          const cleared = clearFluidTarget(builder, `water-fluid-contact-initialize${side}`, dest, {
            render,
            id: `contact-foam/initialize${side}`,
          });
          if (!cleared.ok) return cleared;
        }
      }

      paramScratch.fill(0);
      paramScratch.set([...res, foam.deltaSeconds, foam.events.length], 0);
      paramScratch.set([...foam.mapping.centerXZ, foam.mapping.extentM, foam.mapping.extentM], 4);
      paramScratch.set([foam.options.decayPerSecond, 0, 0, 0], 8);

      const usedFloats = Math.max(4, foam.events.length * 8);
      contactEventScratch.fill(0, 0, usedFloats);
      for (const [index, entry] of foam.events.entries()) {
        const contact = entry.event.contact;
        if (contact.kind !== 'water-plane-intersection') return fluidInvalid('contact footprint');
        const speedStrength = Math.min(
          1,
          Math.hypot(...contact.relativeVelocityMps) * foam.options.strengthPerMps,
        );
        contactEventScratch.set(
          [
            contact.positionM[0],
            contact.positionM[2],
            contact.radiusM,
            Math.max('coverage' in entry.event ? entry.event.coverage : 0, speedStrength),
            contact.relativeVelocityMps[0],
            contact.relativeVelocityMps[2],
            Math.max(0, foam.timeSeconds - entry.event.queryTimeSeconds),
            'kind' in entry.event && entry.event.kind === 'visual-probe' ? 1 : 0,
          ],
          index * 8,
        );
      }

      const contactParamId = ensureStorageBuffer('water-fluid-contact-parameters', paramScratch);
      if (!contactParamId.ok) return contactParamId;
      const contactParamHandle = builder.importBuffer(
        'water-fluid-contact-parameters',
        () => contactParamId.value,
      );
      if (!contactParamHandle.ok) return contactParamHandle;

      const eventCapacityBytes =
        WATER_FLUID_FOAM_EVENT_CAPACITY * WATER_FLUID_FOAM_EVENT_STRIDE_BYTES;
      const eventsSlice = contactEventScratch.subarray(0, usedFloats);
      const contactEventId = ensureStorageBuffer(
        'water-fluid-contact-events',
        eventsSlice,
        eventCapacityBytes,
      );
      if (!contactEventId.ok) return contactEventId;
      const contactEventHandle = builder.importBuffer(
        'water-fluid-contact-events',
        () => contactEventId.value,
      );
      if (!contactEventHandle.ok) return contactEventHandle;

      const shallowSources: {
        readonly foam: FluidKernelSource;
        readonly mapping: FluidKernelSource;
      }[] = [];
      for (const [idx, source] of (render.shallowFoamSources ?? []).entries()) {
        if (
          !foam.owners.some(
            (owner) => waterFluidFoamOwnerKey(owner) === waterFluidFoamOwnerKey(source),
          )
        ) {
          return fluidInvalid('shallow foam Body generation');
        }
        const resolved = input.resolveShallowFoamSource?.(source);
        if (resolved === undefined) continue;
        const fHandle = builder.importTexture(
          `water-fluid-shallow-src-foam-${idx}`,
          {
            format: resolved.foam.format,
            width: resolved.foam.width,
            height: resolved.foam.height,
          },
          () => resolved.foam.textureId,
        );
        if (!fHandle.ok) return fHandle;
        const mHandle = builder.importTexture(
          `water-fluid-shallow-src-map-${idx}`,
          {
            format: resolved.mapping.format,
            width: resolved.mapping.width,
            height: resolved.mapping.height,
          },
          () => resolved.mapping.textureId,
        );
        if (!mHandle.ok) return mHandle;
        shallowSources.push({
          foam: {
            ref: fHandle.value,
            descriptor: {
              format: resolved.foam.format,
              filter: 'linear',
              address: 'clamp-to-edge',
            },
          },
          mapping: {
            ref: mHandle.value,
            descriptor: {
              format: resolved.mapping.format,
              filter: 'nearest',
              address: 'clamp-to-edge',
            },
          },
        });
      }

      // TransientTexturePool-aliased intermediates for shallow foam merge
      const scratchTargets: FluidKernelTarget[] = [];
      for (let idx = 0; idx < shallowSources.length; idx++) {
        const tRes = builder.createTexture(`water-fluid-shallow-foam-merge${idx}`, {
          format: CONTACT_FOAM_DESCRIPTOR.format,
          width: res[0],
          height: res[1],
        });
        if (!tRes.ok) return tRes;
        scratchTargets.push({
          texture: tRes.value,
          ref: tRes.value,
          descriptor: CONTACT_FOAM_DESCRIPTOR,
          resolution: res,
        });
      }

      const stamped = addFluidRasterPass(
        builder,
        'water-fluid-contact-stamp',
        'contact-foam',
        [read],
        scratchTargets[0] ?? write,
        contactParamHandle.value,
        contactEventHandle.value,
        undefined,
        undefined,
        { render, id: 'contact-foam/stamp' },
      );
      if (!stamped.ok) return stamped;

      for (const [idx, source] of shallowSources.entries()) {
        const scratchIn = scratchTargets[idx];
        if (scratchIn === undefined) return fluidInvalid('shallow foam intermediate');
        const merged = addFluidRasterPass(
          builder,
          `water-fluid-shallow-foam-merge${idx}`,
          'shallow-foam',
          [scratchIn, source.foam, source.mapping],
          scratchTargets[idx + 1] ?? write,
          contactParamHandle.value,
          contactEventHandle.value,
          undefined,
          undefined,
          { render, id: `contact-foam/shallow${idx}` },
        );
        if (!merged.ok) return merged;
      }

      const output = importPersistentTarget(
        builder,
        'water-fluid-foam-final',
        CONTACT_FOAM_DESCRIPTOR,
        res,
      );
      if (!output.ok) return output;
      contactFoamTextureId = persistentTextures.get('water-fluid-foam-final')?.id;
      const finalWrite = addFluidRasterPass(
        builder,
        'water-fluid-foam-final-write',
        'atlas',
        [write],
        output.value,
        contactParamHandle.value,
        contactEventHandle.value,
        undefined,
        undefined,
        { render, id: 'contact-foam/final' },
      );
      if (!finalWrite.ok) return finalWrite;
      contactFoamHandle = output.value.texture;
    } else {
      contactFoamTextureId = undefined;
    }

    return ok({
      materialFields: atlasRes.value.texture,
      ...(contactFoamHandle === undefined ? {} : { contactFoam: contactFoamHandle }),
    });
  }

  function updateBodyDescriptors(
    publication: WaterFluidMaterialPublication,
    viewIdentity: string,
  ): Result<BufferId, KernelError> {
    const count = waterFluidBodyCapacity(publication);
    const neededFloats = count * WATER_FLUID_DESCRIPTOR_STRIDE_FLOATS;
    if (descriptorTableScratch.length < neededFloats) {
      descriptorTableScratch = new Float32Array(neededFloats);
    }
    const viewSlice = descriptorTableScratch.subarray(0, neededFloats);
    viewSlice.fill(0);
    writeWaterFluidBodyDescriptors(viewSlice, publication);
    const bytes = viewSlice.byteLength;
    if (descriptorBufferId === undefined || descriptorBufferBytes < bytes) {
      if (descriptorBufferId !== undefined) assets.destroyBuffer(descriptorBufferId);
      const created = assets.createBuffer({
        size: Math.max(16, bytes),
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: `${featureName}.descriptors`,
      });
      if (!created.ok) return created;
      descriptorBufferId = created.value;
      descriptorBufferBytes = Math.max(16, bytes);
    }
    const writeRes = assets.writeBuffer(
      descriptorBufferId,
      0,
      new Uint8Array(viewSlice.buffer, viewSlice.byteOffset, viewSlice.byteLength),
    );
    if (!writeRes.ok) return writeRes;
    lastDescriptorPub = publication;
    lastDescriptorView = viewIdentity;
    return ok(descriptorBufferId);
  }

  function inspectBodyDescriptor(
    owner: NonNullable<RenderableSnapshot['waterOwner']>,
  ): WaterFluidBodyDescriptorInspection | undefined {
    if (owner.viewIdentity !== undefined && owner.viewIdentity !== lastDescriptorView) {
      return undefined;
    }
    const key = waterBodyOwnerKey(
      owner.worldIdentity,
      owner.guid,
      owner.generation,
      owner.zoneGeneration,
    );
    const bodyIndex = lastDescriptorPub?.waterInfo?.waveUploadPlan.bodyIndices.get(key);
    if (
      bodyIndex === undefined ||
      (bodyIndex + 1) * WATER_FLUID_DESCRIPTOR_STRIDE_FLOATS > descriptorTableScratch.length
    ) {
      return undefined;
    }
    return {
      viewIdentity: lastDescriptorView,
      frameId: lastDescriptorPub?.render.frameNumber,
      deviceGeneration: lastDescriptorPub?.render.deviceGeneration,
      resource: `water-fluid-material-descriptors-${lastDescriptorView}`,
      bodyIndex,
      sharedFoam:
        (descriptorTableScratch[bodyIndex * WATER_FLUID_DESCRIPTOR_STRIDE_FLOATS + 11] ?? 0) > 0.5,
    };
  }

  function trimRetired(): void {
    for (const [key, rec] of persistentTextures) {
      if (rec.lastFrameUsed < frameEpoch) {
        assets.destroyTexture(rec.id);
        persistentTextures.delete(key);
      }
    }
    for (const [key, rec] of buffers) {
      if (rec.lastFrameUsed < frameEpoch) {
        assets.destroyBuffer(rec.id);
        buffers.delete(key);
      }
    }
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'before-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (currentInput === undefined) return ok(undefined);
      const installed = installIntoGraph(builder, currentInput);
      if (!installed.ok) return installed;
      targets.setExtra?.('water-fluid-material-fields', installed.value.materialFields);
      if (installed.value.contactFoam !== undefined) {
        targets.setExtra?.('water-fluid-foam', installed.value.contactFoam);
      }
      return ok(undefined);
    },
  };

  return {
    feature,
    featureName,
    setFrameInput(next) {
      currentInput = next;
    },
    installIntoGraph,
    updateBodyDescriptors,
    inspectBodyDescriptor,
    inspectResources() {
      const texMap = new Map<string, TextureId>();
      for (const [k, v] of persistentTextures) texMap.set(k, v.id);
      const bufMap = new Map<string, { readonly id: BufferId; readonly byteSize: number }>();
      for (const [k, v] of buffers) bufMap.set(k, { id: v.id, byteSize: v.byteSize });
      return {
        persistentTextures: texMap,
        buffers: bufMap,
        materialFieldsTextureId,
        contactFoamTextureId,
        descriptorBufferId,
      };
    },
    trimRetired,
    dispose() {
      for (const rec of persistentTextures.values()) assets.destroyTexture(rec.id);
      persistentTextures.clear();
      for (const rec of buffers.values()) assets.destroyBuffer(rec.id);
      buffers.clear();
      if (descriptorBufferId !== undefined) {
        assets.destroyBuffer(descriptorBufferId);
        descriptorBufferId = undefined;
        descriptorBufferBytes = 0;
      }
      if (impulseSamplerId !== undefined) {
        assets.destroySampler(impulseSamplerId);
        impulseSamplerId = undefined;
      }
      shaderCache.clear();
      currentInput = undefined;
      lastDescriptorPub = undefined;
      materialFieldsTextureId = undefined;
      contactFoamTextureId = undefined;
    },
  };
}
