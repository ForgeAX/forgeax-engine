import {
  type GraphBuffer,
  type GraphTexture,
  type GraphTextureView,
  type RenderGraphBuilder,
  RenderGraphError,
  type RenderGraphFrame,
} from '@forgeax/engine-render-graph';
import type {
  BindGroupLayout,
  RenderPipeline,
  Sampler,
  Texture,
  TextureFormat,
} from '@forgeax/engine-rhi';
import {
  deriveTextureLayout,
  err,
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
import { resolvedGraphBuffer, resolvedGraphView } from '../compute-graph-state';
import type { SharedGraphTextureExport } from '../features/shared-graph-textures';
import type { RenderSystemInternals } from '../record/render-context';
import type { RenderPipelineBuildContext, RenderPipelineFrame } from '../render-pipeline';
import type { RenderableSnapshot } from '../render-system-extract';
import type { WaterAdvancedShallowFoamSource } from './advanced-feature';
import { type WaterFluidRenderFrame, waterFluidSimulationKey } from './fluid-feature';
import {
  WATER_FLUID_FOAM_EVENT_CAPACITY,
  WATER_FLUID_FOAM_EVENT_STRIDE_BYTES,
  waterFluidFoamContactStrength,
  waterFluidFoamOwnerKey,
} from './fluid-foam';
import type { WaterInfoDescriptorRow, WaterInfoFramePublication } from './water-info-feature';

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

export interface WaterFluidGraphFrame extends RenderGraphFrame {
  readonly runtime: Pick<RenderSystemInternals, 'device'>;
}
interface WaterFluidRasterFrame extends WaterFluidGraphFrame {
  readonly runtime: Pick<
    RenderSystemInternals,
    'device' | 'immediateShaderModuleFactory' | 'shaderModuleFactory'
  >;
}
export interface WaterFluidNoiseBinding {
  readonly texture: Texture;
  readonly asset: SampledTextureAsset;
}

type SharedContext = Pick<
  RenderPipelineBuildContext<RenderPipelineFrame>,
  'viewIdentity' | 'getFeatureGraphTextureBinding'
> & {
  readonly graph: RenderGraphBuilder<WaterFluidGraphFrame>;
  readonly waterFluid: WaterFluidRenderFrame;
  readonly heldSimulations?: ReadonlySet<string>;
  readonly waterInfoPublication: WaterInfoFramePublication | undefined;
  readonly resolveShallowFoamSource?: (source: WaterAdvancedShallowFoamSource) =>
    | Readonly<{
        foam: Readonly<{ view: GraphTextureView; format: TextureFormat }>;
        mapping: Readonly<{ view: GraphTextureView; format: TextureFormat }>;
      }>
    | undefined;
  readonly resolveImpulseNoise?: (
    entry: WaterFluidRenderFrame['simulations'][number],
  ) => WaterFluidNoiseBinding | undefined;
};

interface FluidSource {
  view: GraphTextureView;
  descriptor: {
    readonly format: TextureFormat;
    readonly filter: 'linear' | 'nearest';
    readonly address: 'repeat' | 'clamp-to-edge';
  };
}
interface FluidTexture extends FluidSource {
  texture: GraphTexture;
}
interface FluidTarget extends FluidTexture {
  descriptor: WaterFluidTargetSource;
  resolution: readonly [number, number];
}
export interface WaterFluidGraphInputs {
  readonly fields: GraphTextureView;
  readonly descriptors: GraphBuffer;
  readonly foam?: GraphTextureView;
  readonly inspectBodyDescriptor: WaterFluidBodyDescriptorReader;
}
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
interface SimulationProjection {
  id: string;
  frame: WaterFluidFrame;
  worldIndex: number;
  worldIdentity: string;
  fields: readonly FluidTarget[];
}
const pipelines = new WeakMap<
  object,
  Map<string, { pipeline: RenderPipeline; layout: BindGroupLayout; sampler?: Sampler }>
>();
const viewProjections = new WeakMap<object, Map<string, WaterFluidGraphInputs>>();
/** The installed graph retains readers of its exact descriptor upload, without a second registry. */
export function waterFluidBodyDescriptorReader(
  graph: object,
): WaterFluidBodyDescriptorReader | undefined {
  const views = viewProjections.get(graph);
  return views === undefined
    ? undefined
    : (owner) => {
        for (const inputs of views.values()) {
          const descriptor = inputs.inspectBodyDescriptor(owner);
          if (descriptor !== undefined) return descriptor;
        }
        return undefined;
      };
}
const STRIDE_FLOATS = 32;
const CLEAR_DESCRIPTOR: WaterFluidTargetSource = {
  format: 'rgba32float',
  filter: 'linear',
  address: 'clamp-to-edge',
  origin: 'top-left',
  channels: 'normal-xz-height-m',
  clear: [0, 0, 0, 0],
};

function invalid(field: string): Result<never, RenderGraphError> {
  return err(
    new RenderGraphError({
      code: 'resource-descriptor-invalid',
      expected: `same-generation Water fluid ${field}`,
      hint: 'repair the recipe or WaterInfo producer and retry without advancing the simulation',
      detail: {
        resourceLabel: 'water-fluid',
        field,
        expected: 'complete producer inputs',
        actual: 'unavailable',
      },
    }),
  );
}

function upload<Frame extends WaterFluidGraphFrame>(
  graph: RenderGraphBuilder<Frame>,
  name: string,
  data: Float32Array,
  capacityBytes = data.byteLength,
): Result<GraphBuffer, RenderGraphError> {
  const buffer = graph.createBuffer(name, { size: Math.max(16, capacityBytes) });
  if (!buffer.ok) return buffer;
  const added = graph.addCopyPass(`${name}-upload`, {
    accesses: [{ resource: buffer.value, usage: 'copy-dst' }],
    encodeDirect: (_encoder, frame, resources) => {
      frame.runtime.device.queue
        .writeBuffer(resolvedGraphBuffer(resources, buffer.value), 0, data)
        .unwrap();
    },
  });
  return added.ok ? ok(buffer.value) : added;
}

function params(
  frame: WaterFluidFrame,
  step: WaterFluidStep | undefined,
  info: WaterInfoDescriptorRow | undefined,
  width: number,
  height: number,
  clear: readonly number[],
  waveBody?: WaterWaveUploadBody,
  domain: 'solver' | 'wave-foam' = 'solver',
): Float32Array {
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
  const values = new Float32Array(80);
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

function target<Frame extends WaterFluidGraphFrame>(
  graph: RenderGraphBuilder<Frame>,
  label: string,
  descriptor: WaterFluidTargetSource,
  resolution: readonly [number, number],
  layers = 1,
  lifetime: 'persistent' | 'transient' = 'persistent',
): Result<FluidTarget, RenderGraphError> {
  const texture = graph.createTexture(label, {
    format: descriptor.format,
    size: {
      width: resolution[0],
      height: resolution[1],
      depthOrArrayLayers: layers,
    },
    lifetime,
    usage: 0x01 | 0x04 | 0x10,
  });
  if (!texture.ok) return texture;
  const view = graph.view(texture.value, {
    dimension: layers === 1 ? '2d' : '2d-array',
    arrayLayerCount: layers,
    label: `${label}.view`,
  });
  return view.ok ? ok({ texture: texture.value, view: view.value, descriptor, resolution }) : view;
}

function retainViews<Frame extends WaterFluidGraphFrame>(
  graph: RenderGraphBuilder<Frame>,
  entries: Iterable<readonly [string, FluidTarget]>,
): Result<void, RenderGraphError> {
  for (const [passName, retained] of entries) {
    const keep = graph.addComputePass(passName, {
      accesses: [{ resource: retained.view, usage: 'sampled-read' }],
      encodeDirect: () => {},
    });
    if (!keep.ok) return keep;
  }
  return ok(undefined);
}

function clearTarget<Frame extends WaterFluidGraphFrame>(
  graph: RenderGraphBuilder<Frame>,
  label: string,
  destination: FluidTarget,
  record?: { render: WaterFluidRenderFrame; id: string },
): Result<void, RenderGraphError> {
  record?.render.required.add(record.id);
  const c = destination.descriptor.clear;
  return graph.addRasterPass(label, {
    accesses: [{ resource: destination.view, usage: 'color-attachment' }],
    colorAttachments: [
      {
        view: destination.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: c[0], g: c[1], b: c[2], a: c[3] },
      },
    ],
    encodeDirect: () => {
      record?.render.encoded.add(record.id);
    },
  });
}

function raster<Frame extends WaterFluidRasterFrame>(
  graph: RenderGraphBuilder<Frame>,
  label: string,
  stage: WaterFluidStage,
  sources: readonly FluidSource[],
  destination: FluidTarget,
  parameterBuffer: GraphBuffer,
  forces: GraphBuffer,
  info: GraphTextureView | undefined,
  width: number,
  height: number,
  record?: { render: WaterFluidRenderFrame; id: string },
): Result<void, RenderGraphError> {
  if (sources.some((source) => 'texture' in source && source.texture === destination.texture))
    return invalid(`${label} non-aliasing source and attachment`);
  const source = waterFluidShader(
    stage,
    sources.length,
    sources.map((item) => item.descriptor.filter === 'linear'),
    info !== undefined,
    sources.map((item) => item.descriptor.address === 'repeat'),
  );
  const entries = [
    ...sources.map((texture, binding) => ({
      binding,
      visibility: 2,
      texture: {
        sampleType:
          texture.descriptor.format === 'rgba32float' || texture.descriptor.format === 'rg32float'
            ? ('unfilterable-float' as const)
            : ('float' as const),
        viewDimension: '2d' as const,
      },
    })),
    { binding: sources.length, visibility: 2, buffer: { type: 'read-only-storage' as const } },
    { binding: sources.length + 1, visibility: 2, buffer: { type: 'read-only-storage' as const } },
    ...(info === undefined
      ? []
      : [
          {
            binding: sources.length + 2,
            visibility: 2,
            texture: {
              sampleType: 'unfilterable-float' as const,
              viewDimension: '2d-array' as const,
            },
          },
        ]),
    ...(stage === 'forces'
      ? [{ binding: sources.length + 2, visibility: 2, sampler: { type: 'filtering' as const } }]
      : []),
  ];
  record?.render.required.add(record.id);
  return graph.addRasterPass(label, {
    accesses: [
      ...sources.map((texture) => ({ resource: texture.view, usage: 'sampled-read' as const })),
      { resource: parameterBuffer, usage: 'storage-read' },
      { resource: forces, usage: 'storage-read' },
      ...(info === undefined ? [] : [{ resource: info, usage: 'sampled-read' as const }]),
      { resource: destination.view, usage: 'color-attachment' },
    ],
    colorAttachments: [
      {
        view: destination.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      },
    ],
    encodeDirect: (pass, frame, resources) => {
      const device = frame.runtime.device;
      let cache = pipelines.get(device);
      if (cache === undefined) {
        cache = new Map();
        pipelines.set(device, cache);
      }
      const key = `${destination.descriptor.format}:${source}`;
      let state = cache.get(key);
      if (state === undefined) {
        const factory =
          frame.runtime.immediateShaderModuleFactory ?? frame.runtime.shaderModuleFactory;
        if (factory === undefined) return invalid(`${label} shader module factory`).unwrap();
        const module = factory
          .createShaderModule({ code: source, label: `water-fluid-${stage}` })
          .unwrap();
        const layout = device.createBindGroupLayout({ entries }).unwrap();
        const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap();
        const pipeline = device
          .createRenderPipeline({
            label: `water-fluid-${stage}-${destination.descriptor.format}`,
            layout: pipelineLayout,
            vertex: { module, entryPoint: 'vs_main', buffers: [] },
            fragment: {
              module,
              entryPoint: 'fs_main',
              targets: [{ format: destination.descriptor.format }],
            },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
          })
          .unwrap();
        state = {
          pipeline,
          layout,
          ...(stage === 'forces'
            ? {
                sampler: device
                  .createSampler({
                    addressModeU: 'repeat',
                    addressModeV: 'repeat',
                    magFilter: 'linear',
                    minFilter: 'linear',
                    mipmapFilter: 'nearest',
                  })
                  .unwrap(),
              }
            : {}),
        };
        cache.set(key, state);
      }
      const bindGroup = device
        .createBindGroup({
          layout: state.layout,
          entries: [
            ...sources.map((texture, binding) => ({
              binding,
              resource: {
                kind: 'textureView' as const,
                value: resolvedGraphView(resources, texture.view),
              },
            })),
            {
              binding: sources.length,
              resource: {
                kind: 'buffer',
                value: { buffer: resolvedGraphBuffer(resources, parameterBuffer) },
              },
            },
            {
              binding: sources.length + 1,
              resource: {
                kind: 'buffer',
                value: { buffer: resolvedGraphBuffer(resources, forces) },
              },
            },
            ...(info === undefined
              ? []
              : [
                  {
                    binding: sources.length + 2,
                    resource: {
                      kind: 'textureView' as const,
                      value: resolvedGraphView(resources, info),
                    },
                  },
                ]),
            ...(state.sampler === undefined
              ? []
              : [
                  {
                    binding: sources.length + 2,
                    resource: { kind: 'sampler' as const, value: state.sampler },
                  },
                ]),
          ],
        })
        .unwrap();
      pass.setPipeline(state.pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.setViewport(0, 0, width, height, 0, 1);
      pass.draw(3);
      record?.render.encoded.add(record.id);
    },
  });
}

function infoRow(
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

function createFluidTargets(
  graph: RenderGraphBuilder<WaterFluidGraphFrame>,
  label: string,
  recipe: WaterFluidRenderFrame['simulations'][number]['frame']['instance']['recipe'],
): Result<Map<string, FluidTarget>, RenderGraphError> {
  const foamResolution = [recipe.waveFoam.resolution, recipe.waveFoam.resolution] as const;
  const rt = new Map<string, FluidTarget>();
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
    const created = target(
      graph,
      `${label}-${name}`,
      recipe.targets[kind],
      kind === 'wave' || kind === 'foam' ? foamResolution : recipe.resolution,
    );
    if (!created.ok) return created;
    rt.set(name, created.value);
  }
  if (recipe.solverMode === 'ripple') {
    const black = target(graph, `${label}-wave-shallow-black`, CLEAR_DESCRIPTOR, [1, 1]);
    if (!black.ok) return black;
    rt.set('wave-shallow-black', black.value);
  }
  return ok(rt);
}

function fluidStepStages(
  solverMode: WaterFluidRenderFrame['simulations'][number]['frame']['instance']['recipe']['solverMode'],
  step: WaterFluidRenderFrame['simulations'][number]['frame']['steps'][number],
  get: (name: string) => FluidTarget,
): readonly (readonly [WaterFluidStage, readonly FluidTarget[], FluidTarget, boolean?])[] {
  if (solverMode === 'ripple')
    return [
      [
        'ripple',
        [get(`height${step.before.current}`), get(`height${step.before.previous}`), get('forces')],
        get(`height${step.after.current}`),
        true,
      ],
    ];
  const h0 = get(`height${step.before.heightReadSide}`),
    h1 = get(`height${1 - step.before.heightReadSide}`);
  const v0 = get(`velocity${step.before.velocityReadSide}`),
    v1 = get(`velocity${1 - step.before.velocityReadSide}`);
  return [
    ['advect-height', [h0, v0, get('forces')], h1, true],
    ['advect-velocity', [v0], v1],
    ['height-divergence', [h1, v1], h0],
    ['gravity', [h0, v1], v0],
  ];
}

function simulate(
  graph: RenderGraphBuilder<WaterFluidGraphFrame>,
  render: WaterFluidRenderFrame,
  entry: WaterFluidRenderFrame['simulations'][number],
  publication: WaterInfoFramePublication | undefined,
  context: SharedContext,
): Result<SimulationProjection, RenderGraphError> {
  const { frame, worldIndex } = entry;
  const recipe = frame.instance.recipe;
  const foamResolution = [recipe.waveFoam.resolution, recipe.waveFoam.resolution] as const;
  const id = waterFluidSimulationKey(entry);
  const label = `water-fluid-${id}-${frame.simulationGeneration}-device${frame.deviceGeneration}`;
  const createdTargets = createFluidTargets(graph, label, recipe);
  if (!createdTargets.ok) return createdTargets;
  const rt = createdTargets.value;
  const get = (name: string): FluidTarget => {
    const value = rt.get(name);
    return value === undefined ? invalid(`${label} target ${name}`).unwrap() : value;
  };
  const projectFields = (): Result<SimulationProjection, RenderGraphError> => {
    // A held simulation retains the same physical usages and material fields.
    // It emits no submitted-step markers, so pending impulses stay queued.
    const kept = retainViews(
      graph,
      [...rt].map(([name, retained]) => [`${label}-retain-${name}`, retained] as const),
    );
    if (!kept.ok) return kept;
    return ok({
      id,
      frame,
      worldIndex,
      worldIdentity: entry.worldIdentity,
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
  if (context.heldSimulations?.has(id)) return projectFields();
  const row = infoRow(publication, worldIndex, entry.worldIdentity, frame);
  const captureFluidWaveInputs = () => {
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
    )
      return invalid(`${id} WaterInfo closure`);
    if (recipe.foamEnabled && (waveBody === undefined || waveBody.waveSet.waves.length > 32))
      return invalid(`${id} legacy wave input (at most 32 waves)`);
    const uploadLegacyWaveInputs = () => {
      const waveValues = new Float32Array(Math.max(4, (waveBody?.waveSet.waves.length ?? 0) * 8));
      waveBody?.waveSet.waves.forEach((wave, index) => {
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
      const waveInputs = recipe.foamEnabled
        ? upload(graph, `${label}-legacy-waves`, waveValues)
        : undefined;
      if (waveInputs !== undefined && !waveInputs.ok) return waveInputs;
      return ok(waveInputs);
    };
    const uploaded = uploadLegacyWaveInputs();
    if (!uploaded.ok) return uploaded;
    const waveInputs = uploaded.value;
    const terrain =
      recipe.terrainMode === 'water-info' && row !== undefined
        ? context.getFeatureGraphTextureBinding?.(
            row.targetName,
            render.waterInfoViewIdentity ?? context.viewIdentity ?? 'camera:0',
          )?.view
        : undefined;
    if (recipe.terrainMode === 'water-info' && terrain === undefined)
      return invalid(`${id} WaterInfo closure`);
    return ok({ waveBody, waveInputs, terrain });
  };
  const waveResult = captureFluidWaveInputs();
  if (!waveResult.ok) return waveResult;
  const { waveBody, waveInputs, terrain } = waveResult.value;
  const emptyForces = upload(graph, `${label}-empty-forces`, new Float32Array(4));
  if (!emptyForces.ok) return emptyForces;
  const initializeFluidTargets = () => {
    if (frame.initialize)
      for (const [name, destination] of rt) {
        if (name === 'foam-neutral') continue;
        const record = { render, id: `${id}/initialize/${name}` };
        if (name.startsWith('height') && recipe.solverMode === 'shallow' && terrain !== undefined) {
          const values = upload(
            graph,
            `${label}-initialize-${name}-parameters`,
            params(frame, undefined, row, ...recipe.resolution, destination.descriptor.clear),
          );
          if (!values.ok) return values;
          const pass = raster(
            graph,
            `${label}-initialize-${name}`,
            'initialize',
            [],
            destination,
            values.value,
            emptyForces.value,
            terrain,
            ...recipe.resolution,
            record,
          );
          if (!pass.ok) return pass;
        } else {
          const cleared = clearTarget(graph, `${label}-initialize-${name}`, destination, record);
          if (!cleared.ok) return cleared;
        }
      }
    return undefined;
  };
  const initializationFailure = initializeFluidTargets();
  if (initializationFailure !== undefined) return initializationFailure;
  const historyValues = upload(
    graph,
    `${label}-history-parameters`,
    params(frame, undefined, row, ...recipe.resolution, recipe.targets.normalHeight.clear),
  );
  if (!historyValues.ok) return historyValues;
  const history = raster(
    graph,
    `${label}-preserve-material-history`,
    'atlas',
    [get('normal-height')],
    get('normal-previous'),
    historyValues.value,
    emptyForces.value,
    undefined,
    ...recipe.resolution,
    { render, id: `${id}/preserve-material-history` },
  );
  if (!history.ok) return history;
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
  const batch = upload(graph, `${label}-force-snapshot`, forceData);
  if (!batch.ok) return batch;
  const drawFluidForceCanvas = () => {
    {
      const forceValues = params(
        frame,
        undefined,
        row,
        ...recipe.resolution,
        recipe.targets.forces.clear,
      );
      // The force canvas is drawn before this Tick's solver callbacks move the grid.
      forceValues.set([frame.previousFrameCenterM[0], frame.previousFrameCenterM[2]], 4);
      const forceParameters = upload(graph, `${label}-force-parameters`, forceValues);
      if (!forceParameters.ok) return forceParameters;
      for (const [stage, destination] of [
        ['forces', get('forces')],
        ['velocity-forces', get('velocity-forces')],
      ] as const) {
        const record = { render, id: `${id}/tick-${stage}` };
        let sources: FluidTexture[] = [];
        if (stage === 'forces' && frame.impulses.length > 0) {
          const noise = context.resolveImpulseNoise?.(entry);
          if (noise === undefined) return invalid(`${id} default impulse noise residency`);
          const texture = graph.importTexture(
            `${label}-impulse-noise-${entry.impulseNoise?.revision}`,
            {
              format: noise.asset.format,
              size: {
                width: noise.asset.shape.extent.width,
                height: noise.asset.shape.extent.height,
                depthOrArrayLayers: 1,
              },
              mipLevelCount: deriveTextureLayout(noise.asset).unwrap().levels.length,
              usage: 0x04,
            },
            () => noise.texture,
          );
          if (!texture.ok) return texture;
          const view = graph.view(texture.value, { dimension: '2d' });
          if (!view.ok) return view;
          sources = [
            {
              texture: texture.value,
              view: view.value,
              descriptor: { format: noise.asset.format, filter: 'linear', address: 'repeat' },
            },
          ];
        }
        const written =
          stage === 'velocity-forces' || frame.impulses.length === 0
            ? clearTarget(graph, `${label}-tick-${stage}`, destination, record)
            : raster(
                graph,
                `${label}-tick-${stage}`,
                stage,
                sources,
                destination,
                forceParameters.value,
                batch.value,
                undefined,
                ...recipe.resolution,
                record,
              );
        if (!written.ok) return written;
      }
    }
    return undefined;
  };
  const forceFailure = drawFluidForceCanvas();
  if (forceFailure !== undefined) return forceFailure;
  const runStage = (
    prefix: string,
    recordPrefix: string,
    parameterBuffer: GraphBuffer,
    resolution: readonly [number, number],
    stage: WaterFluidStage,
    sources: readonly FluidTarget[],
    destination: FluidTarget,
    withTerrain = false,
  ) =>
    raster(
      graph,
      `${prefix}-${stage}`,
      stage,
      sources,
      destination,
      parameterBuffer,
      stage === 'wave' && waveInputs?.ok ? waveInputs.value : batch.value,
      withTerrain ? terrain : undefined,
      ...resolution,
      { render, id: `${recordPrefix}${stage}` },
    );
  const runBatch = (
    prefix: string,
    recordPrefix: string,
    parameterBuffer: GraphBuffer,
    resolution: readonly [number, number],
    stages: readonly (readonly [WaterFluidStage, readonly FluidTarget[], FluidTarget, boolean?])[],
  ): Result<void, RenderGraphError> => {
    for (const [stage, sources, destination, withTerrain] of stages) {
      const added = runStage(
        prefix,
        recordPrefix,
        parameterBuffer,
        resolution,
        stage,
        sources,
        destination,
        withTerrain,
      );
      if (!added.ok) return added;
    }
    return ok(undefined);
  };
  for (const step of frame.steps) {
    const values = upload(
      graph,
      `${label}-step${step.fixedStep}-parameters`,
      params(frame, step, row, ...recipe.resolution, recipe.targets.height.clear, waveBody),
    );
    if (!values.ok) return values;
    const stepped = runBatch(
      `${label}-step${step.fixedStep}`,
      `${id}/step${step.fixedStep}/`,
      values.value,
      recipe.resolution,
      fluidStepStages(recipe.solverMode, step, get),
    );
    if (!stepped.ok) return stepped;
  }
  const frameValues = upload(
    graph,
    `${label}-tick-parameters`,
    params(frame, undefined, row, ...recipe.resolution, recipe.targets.height.clear, waveBody),
  );
  if (!frameValues.ok) return frameValues;
  const height = get(
    `height${recipe.solverMode === 'ripple' ? frame.roles.current : frame.roles.heightReadSide}`,
  );
  const normal = runStage(
    `${label}-tick`,
    `${id}/tick-`,
    frameValues.value,
    recipe.resolution,
    'normal-height',
    [height],
    get('normal-height'),
  );
  if (!normal.ok) return normal;
  const finalizeFoam = (): Result<void, RenderGraphError> => {
    if (!recipe.foamEnabled)
      return clearTarget(graph, `${label}-foam-neutral-clear`, get('foam-neutral'));
    const foamValues = upload(
      graph,
      `${label}-tick-wave-foam-parameters`,
      params(
        frame,
        undefined,
        row,
        ...foamResolution,
        recipe.targets.foam.clear,
        waveBody,
        'wave-foam',
      ),
    );
    if (!foamValues.ok) return foamValues;
    return runBatch(`${label}-tick`, `${id}/tick-`, foamValues.value, foamResolution, [
      ['wave', [recipe.solverMode === 'shallow' ? height : get('wave-shallow-black')], get('wave')],
      [
        'foam-diffuse',
        [get(`foam${1 - frame.roles.foamReadSide}`), get('wave')],
        get(`foam${frame.roles.foamReadSide}`),
      ],
      ['foam-tonemap', [get(`foam${frame.roles.foamReadSide}`)], get('foam-output')],
    ]);
  };
  const foamDone = finalizeFoam();
  if (!foamDone.ok) return foamDone;
  return projectFields();
}

function addContactFoam(
  context: SharedContext,
): Result<SharedGraphTextureExport | undefined, RenderGraphError> {
  const render = context.waterFluid;
  const foam = render.contactFoam;
  if (foam === undefined) return ok(undefined);
  const graph = context.graph;
  const resolution = [foam.options.resolution, foam.options.resolution] as const;
  const descriptor: WaterFluidTargetSource = {
    format: 'rgba16float',
    filter: 'linear',
    address: 'clamp-to-edge',
    origin: 'top-left',
    channels: 'foam',
    clear: [0, 0, 0, 1],
  };
  const makeHistory = (side: 0 | 1) =>
    target(
      graph,
      `water-fluid-contact-${foam.generation}-device${foam.deviceGeneration}-history${side}`,
      descriptor,
      resolution,
    );
  const first = makeHistory(0);
  if (!first.ok) return first;
  const second = makeHistory(1);
  if (!second.ok) return second;
  const read = foam.readSide === 0 ? second.value : first.value;
  const write = foam.readSide === 0 ? first.value : second.value;
  const initializeFoamHistory = () => {
    if (foam.initialize) {
      for (const [side, destination] of [read, write].entries()) {
        const cleared = clearTarget(graph, `water-fluid-contact-initialize${side}`, destination, {
          render,
          id: `contact-foam/initialize${side}`,
        });
        if (!cleared.ok) return cleared;
      }
    }
    return undefined;
  };
  const initializeFoamHistoryFailure = initializeFoamHistory();
  if (initializeFoamHistoryFailure !== undefined) return initializeFoamHistoryFailure;
  const values = new Float32Array(80);
  values.set([...resolution, foam.deltaSeconds, foam.events.length], 0);
  values.set([...foam.mapping.centerXZ, foam.mapping.extentM, foam.mapping.extentM], 4);
  values.set([foam.options.decayPerSecond, 0, 0, 0], 8);
  const events = new Float32Array(Math.max(4, foam.events.length * 8));
  const captureFoamContactEvents = () => {
    for (const [index, entry] of foam.events.entries()) {
      const contact = entry.event.contact;
      if (contact.kind !== 'water-plane-intersection') return invalid('contact footprint');
      events.set(
        [
          contact.positionM[0],
          contact.positionM[2],
          contact.radiusM,
          Math.max(
            'coverage' in entry.event ? entry.event.coverage : 0,
            waterFluidFoamContactStrength(contact.relativeVelocityMps, foam.options.strengthPerMps),
          ),
          contact.relativeVelocityMps[0],
          contact.relativeVelocityMps[2],
          Math.max(0, foam.timeSeconds - entry.event.queryTimeSeconds),
          'kind' in entry.event && entry.event.kind === 'visual-probe' ? 1 : 0,
        ],
        index * 8,
      );
    }
    return undefined;
  };
  const eventFailure = captureFoamContactEvents();
  if (eventFailure !== undefined) return eventFailure;
  const parameters = upload(graph, 'water-fluid-contact-parameters', values);
  if (!parameters.ok) return parameters;
  const brushes = upload(
    graph,
    'water-fluid-contact-events',
    events,
    WATER_FLUID_FOAM_EVENT_CAPACITY * WATER_FLUID_FOAM_EVENT_STRIDE_BYTES,
  );
  if (!brushes.ok) return brushes;
  const sources: { foam: FluidSource; mapping: FluidSource }[] = [];
  const captureShallowFoamSources = () => {
    for (const source of render.shallowFoamSources ?? []) {
      if (
        !foam.owners.some(
          (owner) => waterFluidFoamOwnerKey(owner) === waterFluidFoamOwnerKey(source),
        )
      )
        return invalid('shallow foam Body generation');
      const resolved = context.resolveShallowFoamSource?.(source);
      if (resolved === undefined) continue;
      const { foam: field, mapping } = resolved;
      sources.push({
        foam: {
          view: field.view,
          descriptor: { format: field.format, filter: 'linear', address: 'clamp-to-edge' },
        },
        mapping: {
          view: mapping.view,
          descriptor: { format: mapping.format, filter: 'nearest', address: 'clamp-to-edge' },
        },
      });
    }
    return undefined;
  };
  const sourceFailure = captureShallowFoamSources();
  if (sourceFailure !== undefined) return sourceFailure;
  const scratch: FluidTarget[] = [];
  for (let index = 0; index < sources.length; index++) {
    const created = target(
      graph,
      `water-fluid-shallow-foam-merge${index}`,
      descriptor,
      resolution,
      1,
      'transient',
    );
    if (!created.ok) return created;
    scratch.push(created.value);
  }
  const stamped = raster(
    graph,
    'water-fluid-contact-stamp',
    'contact-foam',
    [read],
    scratch[0] ?? write,
    parameters.value,
    brushes.value,
    undefined,
    ...resolution,
    { render, id: 'contact-foam/stamp' },
  );
  if (!stamped.ok) return stamped;
  const mergeShallowFoamFields = () => {
    for (const [index, source] of sources.entries()) {
      const input = scratch[index];
      if (input === undefined) return invalid('shallow foam intermediate');
      const merged = raster(
        graph,
        `water-fluid-shallow-foam-merge${index}`,
        'shallow-foam',
        [input, source.foam, source.mapping],
        scratch[index + 1] ?? write,
        parameters.value,
        brushes.value,
        undefined,
        ...resolution,
        { render, id: `contact-foam/shallow${index}` },
      );
      if (!merged.ok) return merged;
    }
    return undefined;
  };
  const mergeFailure = mergeShallowFoamFields();
  if (mergeFailure !== undefined) return mergeFailure;
  const output = target(graph, 'water-fluid-foam-final', descriptor, resolution);
  if (!output.ok) return output;
  const copied = raster(
    graph,
    'water-fluid-foam-final-write',
    'atlas',
    [write],
    output.value,
    parameters.value,
    brushes.value,
    undefined,
    ...resolution,
    { render, id: 'contact-foam/final' },
  );
  if (!copied.ok) return copied;
  // Both ping-pong sides belong to the shared graph across view recreation.
  const historyFailure = retainViews(graph, [
    ['water-fluid-contact-retain0', read],
    ['water-fluid-contact-retain1', write],
  ]);
  if (!historyFailure.ok) return historyFailure;
  return ok({
    name: 'water-fluid-foam',
    label: 'water-fluid-foam-final',
    scope: 'frame',
    descriptor: {
      format: 'rgba16float',
      size: { width: resolution[0], height: resolution[1] },
      lifetime: 'persistent',
      usage: 0x01 | 0x04 | 0x10,
    },
    view: { dimension: '2d' },
  });
}

/** All views share physical simulation fields; only their Body row projection differs. */
export function addWaterFluidSharedGraph(
  context: SharedContext,
): Result<readonly SharedGraphTextureExport[], RenderGraphError> {
  const graph = context.graph;
  const render = context.waterFluid;
  const publication = context.waterInfoPublication;
  const simulations: SimulationProjection[] = [];
  for (const entry of render.simulations) {
    const simulated = simulate(graph, render, entry, publication, context);
    if (!simulated.ok) return simulated;
    simulations.push(simulated.value);
  }
  const width = Math.max(
    1,
    ...simulations.flatMap((item) => item.fields.map((field) => field.resolution[0])),
  );
  const height = Math.max(
    1,
    ...simulations.flatMap((item) => item.fields.map((field) => field.resolution[1])),
  );
  const layers = Math.max(1, simulations.length * 5);
  const array = target(
    graph,
    'water-fluid-material-fields',
    CLEAR_DESCRIPTOR,
    [width, height],
    layers,
  );
  if (!array.ok) return array;
  if (simulations.length === 0) {
    const cleared = clearTarget(graph, 'water-fluid-material-fields-disabled', array.value);
    if (!cleared.ok) return cleared;
  }
  for (const [index, item] of simulations.entries()) {
    const values = upload(
      graph,
      `water-fluid-atlas${index}-parameters`,
      params(item.frame, undefined, undefined, width, height, [0, 0, 0, 0]),
    );
    if (!values.ok) return values;
    const forces = upload(graph, `water-fluid-atlas${index}-empty-forces`, new Float32Array(4));
    if (!forces.ok) return forces;
    for (const [field, source] of item.fields.entries()) {
      const view = graph.view(array.value.texture, {
        dimension: '2d',
        baseArrayLayer: index * 5 + field,
        arrayLayerCount: 1,
      });
      if (!view.ok) return view;
      const destination = { ...array.value, view: view.value };
      const copied = raster(
        graph,
        `water-fluid-atlas${index}-field${field}`,
        'atlas',
        [source],
        destination,
        values.value,
        forces.value,
        undefined,
        width,
        height,
        context.heldSimulations?.has(item.id)
          ? undefined
          : { render, id: `${item.id}/material-field${field}` },
      );
      if (!copied.ok) return copied;
    }
  }
  const fields: SharedGraphTextureExport = {
    name: 'water-fluid-material-fields',
    label: 'water-fluid-material-fields',
    scope: 'frame',
    descriptor: {
      format: 'rgba32float',
      size: { width, height, depthOrArrayLayers: layers },
      usage: 0x01 | 0x04 | 0x10,
      lifetime: 'persistent',
    },
    view: { dimension: '2d-array', arrayLayerCount: layers },
  };
  const foam = addContactFoam(context);
  return foam.ok ? ok(foam.value === undefined ? [fields] : [fields, foam.value]) : foam;
}

function writeBodyDescriptors(table: Float32Array, source: WaterFluidMaterialPublication): void {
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
      bodyIndex * STRIDE_FLOATS,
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
      table[index * STRIDE_FLOATS + 11] = 1;
    }
  }
}

/** Views bind the selected shared output; every encode projects its current Body rows. */
export function addWaterFluidGraph(
  context: RenderPipelineBuildContext<RenderPipelineFrame>,
): Result<WaterFluidGraphInputs, RenderGraphError> {
  const graph = context.graph;
  const viewIdentity = context.viewIdentity ?? 'camera:0';
  const cached = viewProjections.get(graph)?.get(viewIdentity);
  if (cached !== undefined) return ok(cached);
  const source = context.waterFluid;
  const initial = source?.publication;
  const read = source?.read;
  const topology = waterFluidMaterialTopology(initial);
  let fields = context.getSharedGraphTextureBinding?.('water-fluid-material-fields')?.view;
  if (fields === undefined) {
    if ((initial?.render.simulations.length ?? 0) > 0)
      return invalid('submitted shared material field producer');
    const neutral = target(graph, `water-fluid-disabled-${viewIdentity}`, CLEAR_DESCRIPTOR, [1, 1]);
    if (!neutral.ok) return neutral;
    const cleared = clearTarget(graph, 'water-fluid-disabled-clear', neutral.value);
    if (!cleared.ok) return cleared;
    const array = graph.view(neutral.value.texture, { dimension: '2d-array', arrayLayerCount: 1 });
    if (!array.ok) return array;
    fields = array.value;
  }
  const count = topology?.[0] ?? 1;
  const table = new Float32Array(count * STRIDE_FLOATS);
  let encoded: WaterFluidMaterialPublication | undefined;
  const descriptorResource = `water-fluid-material-descriptors-${viewIdentity}`;
  const descriptors = graph.createBuffer(descriptorResource, { size: table.byteLength });
  if (!descriptors.ok) return descriptors;
  const uploaded = graph.addCopyPass(`${descriptorResource}-upload`, {
    accesses: [{ resource: descriptors.value, usage: 'copy-dst' }],
    encodeDirect: (_encoder, frame, resources) => {
      const current = read?.(frame);
      if (
        read !== undefined &&
        (current === undefined ||
          !matchesWaterFluidMaterialTopology(topology, current) ||
          (current.waterInfo !== undefined &&
            (current.waterInfo.frameGeneration !== current.render.frameNumber ||
              current.waterInfo.deviceGeneration !== current.render.deviceGeneration ||
              current.waterInfo.viewIdentity !== viewIdentity)))
      )
        invalid('recording material publication').unwrap();
      encoded = undefined;
      table.fill(0);
      if (current !== undefined) writeBodyDescriptors(table, current);
      frame.runtime.device.queue
        .writeBuffer(resolvedGraphBuffer(resources, descriptors.value), 0, table)
        .unwrap();
      encoded = current;
    },
  });
  if (!uploaded.ok) return uploaded;
  const foam = context.getSharedGraphTextureBinding?.('water-fluid-foam')?.view;
  if (initial?.render.contactFoam !== undefined && foam === undefined)
    return invalid('submitted shared FoamRT producer');
  const value: WaterFluidGraphInputs = {
    fields,
    descriptors: descriptors.value,
    ...(foam === undefined ? {} : { foam }),
    inspectBodyDescriptor: (owner) => {
      if (owner.viewIdentity !== undefined && owner.viewIdentity !== viewIdentity) return undefined;
      const key = waterBodyOwnerKey(
        owner.worldIdentity,
        owner.guid,
        owner.generation,
        owner.zoneGeneration,
      );
      const bodyIndex = encoded?.waterInfo?.waveUploadPlan.bodyIndices.get(key);
      if (bodyIndex === undefined || (bodyIndex + 1) * STRIDE_FLOATS > table.length)
        return undefined;
      return {
        viewIdentity,
        frameId: encoded?.render.frameNumber,
        deviceGeneration: encoded?.render.deviceGeneration,
        resource: descriptorResource,
        bodyIndex,
        sharedFoam: (table[bodyIndex * STRIDE_FLOATS + 11] ?? 0) > 0.5,
      };
    },
  };
  let views = viewProjections.get(graph);
  if (views === undefined) {
    views = new Map();
    viewProjections.set(graph, views);
  }
  views.set(viewIdentity, value);
  return ok(value);
}
