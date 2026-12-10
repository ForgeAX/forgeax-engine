import type {
  BindingSetId,
  KernelAssetApi,
  KernelError,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderGraphBuilderLike,
  SamplerId,
  ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { PLANAR_REFLECTION_WGSL } from '@forgeax/engine-shader';
import { ok, type Result } from '@forgeax/engine-types';
import { WATER_TILE_DRAW_INDIRECT_OFFSET } from './slw-tiles';

export interface WaterSlwCompositeEnvironment {
  readonly skylight: KernelGraphBufferHandle;
  readonly prefilter: KernelGraphTextureRef;
  readonly brdfLut: KernelGraphTextureRef;
  readonly planarReflection?: KernelGraphTextureRef | undefined;
  readonly planarUniform?: KernelGraphBufferHandle | undefined;
}

export interface WaterSlwCompositeInput<Frame = unknown> {
  readonly state: WaterSlwCompositeState;
  readonly color: KernelGraphTextureHandle;
  readonly colorFormat: GPUTextureFormat;
  readonly gbufferA: KernelGraphTextureRef;
  readonly gbufferB: KernelGraphTextureRef;
  readonly waterDepth: KernelGraphTextureRef;
  readonly opaqueRawDepth: KernelGraphTextureRef;
  readonly view: KernelGraphBufferHandle;
  readonly compact: boolean;
  readonly environment: WaterSlwCompositeEnvironment;
  readonly waterSsr?: KernelGraphTextureRef | undefined;
  readonly tiles?:
    | Readonly<{
        readonly tileList: KernelGraphBufferHandle;
        readonly indirect: KernelGraphBufferHandle;
      }>
    | undefined;
  /** When `false` (WebGL2), forces non-tiled fullscreen triangle path with IBL/Planar fallback. */
  readonly supportsCompute?: boolean | undefined;
  readonly when?: ((frame: Frame) => boolean) | undefined;
}

const SLW_COMPOSITE_SHADER_CACHE = new Map<string, string>();

interface CompositeBindingSlots {
  readonly ssr: number;
  readonly tileList: number;
  readonly planarTex: number;
  readonly planarUbo: number;
}

function resolveCompositeBindingSlots(
  hasSsr: boolean,
  tiled: boolean,
  hasPlanar: boolean,
): CompositeBindingSlots {
  let next = 9;
  const ssr = hasSsr ? next++ : -1;
  const tileList = tiled ? next++ : -1;
  const planarTex = hasPlanar ? next++ : -1;
  const planarUbo = hasPlanar ? next++ : -1;
  return { ssr, tileList, planarTex, planarUbo };
}

export function slwCompositeSource(
  compact: boolean,
  hasSsr: boolean,
  tiled: boolean,
  hasPlanar = false,
): string {
  const key = `${compact ? 'c' : 'f'}:${hasSsr ? 's' : 'e'}:${tiled ? 't' : 'u'}:${hasPlanar ? 'p' : 'n'}`;
  const cached = SLW_COMPOSITE_SHADER_CACHE.get(key);
  if (cached !== undefined) return cached;

  const slots = resolveCompositeBindingSlots(hasSsr, tiled, hasPlanar);
  const vertexStage = tiled
    ? `
@group(0) @binding(${slots.tileList}) var<storage, read> waterTileList: array<u32>;
const QUAD_CORNERS = array<vec2<u32>, 6>(
  vec2<u32>(0u, 0u), vec2<u32>(1u, 0u), vec2<u32>(0u, 1u),
  vec2<u32>(1u, 0u), vec2<u32>(1u, 1u), vec2<u32>(0u, 1u),
);
@vertex fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> @builtin(position) vec4<f32> {
  let packed = waterTileList[iid];
  let tile = vec2<u32>(packed & 0xffffu, packed >> 16u);
  let dims = vec2<f32>(textureDimensions(gbufferA, 0));
  let pixel = min(vec2<f32>((tile + QUAD_CORNERS[vid]) * 8u), dims);
  let uv = pixel / dims;
  return vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
}`
    : `
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(positions[vid], 0.0, 1.0);
}`;

  const decodeWater = compact
    ? `
  let gbB = textureLoad(gbufferB, pixel, 0).r;
  if (((gbB >> 24u) & 15u) != 10u) { discard; }
  let gbA = textureLoad(gbufferA, pixel, 0).r;
  if (((gbA >> 30u) & 1u) == 0u) { discard; }
  let normal = decodeXyz10(gbA);
  let bUnorm = unpack4x8unorm(gbB);
  let coverage = bUnorm.x;
  let f0 = bUnorm.y * 0.08;
  let roughness = bUnorm.z;`
    : `
  let gbA = textureLoad(gbufferA, pixel, 0).rg;
  if ((gbA.y & (1u << 20u)) == 0u || (gbA.y & (1u << 21u)) == 0u) { discard; }
  let normal = decodeXyz10(gbA.x);
  let roughness = f32(gbA.y & 255u) / 255.0;
  let coverage = f32((gbA.y >> 8u) & 255u) / 255.0;
  let gbB = textureLoad(gbufferB, pixel, 0).r;
  let f0 = unpack4x8unorm(gbB).x * 0.08;`;

  const planarModule = hasPlanar ? PLANAR_REFLECTION_WGSL : '';
  const planarBindings = hasPlanar
    ? `
@group(0) @binding(${slots.planarTex}) var planarReflectionTex: texture_2d<f32>;
@group(0) @binding(${slots.planarUbo}) var<uniform> planarReflectionUniform: PlanarReflectionUniform;`
    : '';
  const planarBlend = hasPlanar
    ? `
  let planar = samplePlanarReflection(planarReflectionUniform, planarReflectionTex, linearSampler, worldPos, normal, toCamera, roughness);
  reflected = planar.rgb + reflected * (1.0 - planar.a);`
    : '';

  const ssrBlend = hasSsr
    ? `
  let ssr = textureLoad(waterSsr, pixel, 0);
  reflected = ssr.rgb + reflected * (1.0 - ssr.a);`
    : '';

  const wgsl = `
${planarModule}
struct ViewRaw {
  data: array<vec4<f32>, 88>,
};
struct SkylightUniforms {
  intensity: f32,
  colorR: f32,
  colorG: f32,
  colorB: f32,
  rotation: vec4<f32>,
  diffuseScale: vec4<f32>,
  diffuseRotation: vec4<f32>,
  ambientIrradiance: vec4<f32>,
  ground: vec4<f32>,
};

@group(0) @binding(0) var gbufferA: texture_2d<u32>;
@group(0) @binding(1) var gbufferB: texture_2d<u32>;
@group(0) @binding(2) var waterDepthTex: texture_depth_2d;
@group(0) @binding(3) var opaqueRawDepthTex: texture_2d<f32>;
@group(0) @binding(4) var<uniform> viewRaw: ViewRaw;
@group(0) @binding(5) var<uniform> skylight: SkylightUniforms;
@group(0) @binding(6) var prefilterMap: texture_2d<f32>;
@group(0) @binding(7) var brdfLut: texture_2d<f32>;
@group(0) @binding(8) var linearSampler: sampler;
${hasSsr ? `@group(0) @binding(${slots.ssr}) var waterSsr: texture_2d<f32>;` : ''}${planarBindings}
${vertexStage}

fn decodeXyz10(word: u32) -> vec3<f32> {
  let xyz = vec3<f32>(
    f32(word & 1023u),
    f32((word >> 10u) & 1023u),
    f32((word >> 20u) & 1023u),
  ) * (2.0 / 1023.0) - 1.0;
  return normalize(xyz);
}

fn viewWorldViewProj() -> mat4x4<f32> {
  return mat4x4<f32>(viewRaw.data[0], viewRaw.data[1], viewRaw.data[2], viewRaw.data[3]);
}

fn viewInverseViewProj() -> mat4x4<f32> {
  return mat4x4<f32>(viewRaw.data[11], viewRaw.data[12], viewRaw.data[13], viewRaw.data[14]);
}

fn reconstructWorld(uv: vec2<f32>, rawDepth: f32) -> vec3<f32> {
  let h = viewInverseViewProj() * vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), rawDepth, 1.0);
  return h.xyz / h.w;
}

fn viewDepthM(world: vec3<f32>) -> f32 {
  let clip = viewWorldViewProj() * vec4<f32>(world, 1.0);
  let tp = viewRaw.data[57];
  let ndcDepth = clip.z / max(abs(clip.w), 1e-30);
  let orthoDepth = tp.y - ndcDepth * (tp.y - tp.x);
  return select(clip.w, orthoDepth, tp.z >= 0.5);
}

fn inverseRotateEnvironment(direction: vec3<f32>, rotation: vec4<f32>) -> vec3<f32> {
  let q = normalize(rotation);
  let t = 2.0 * cross(q.xyz, direction);
  return direction - q.w * t + cross(q.xyz, t);
}

fn boxProject(worldPosition: vec3<f32>, direction: vec3<f32>, boxCenter: vec3<f32>, boxExtents: vec3<f32>) -> vec3<f32> {
  let safeExtents = max(boxExtents, vec3<f32>(0.0001));
  if (any(abs(worldPosition - boxCenter) >= safeExtents)) { return normalize(direction); }
  let safeDirection = select(
    select(vec3<f32>(-0.0001), vec3<f32>(0.0001), direction >= vec3<f32>(0.0)),
    direction,
    abs(direction) >= vec3<f32>(0.0001),
  );
  let localPosition = worldPosition - boxCenter;
  let edgeSign = select(vec3<f32>(-1.0), vec3<f32>(1.0), direction >= vec3<f32>(0.0));
  let distances = (edgeSign * safeExtents - localPosition) / safeDirection;
  let travel = min(distances.x, min(distances.y, distances.z));
  return normalize(localPosition + direction * max(travel, 0.0));
}

fn pmremFace(direction: vec3<f32>) -> u32 {
  let a = abs(direction);
  if (a.x > a.z && a.x > a.y) { return select(3u, 0u, direction.x > 0.0); }
  if (a.z >= a.x && a.z > a.y) { return select(5u, 2u, direction.z > 0.0); }
  return select(4u, 1u, direction.y > 0.0);
}

fn pmremFaceUv(d: vec3<f32>, face: u32) -> vec2<f32> {
  var p = vec2<f32>(d.x, d.y) / abs(d.z);
  switch face {
    case 0u: { p = vec2<f32>(d.z, d.y) / abs(d.x); }
    case 1u: { p = -d.xz / abs(d.y); }
    case 2u: { p = vec2<f32>(-d.x, d.y) / abs(d.z); }
    case 3u: { p = vec2<f32>(-d.z, d.y) / abs(d.x); }
    case 4u: { p = vec2<f32>(-d.x, d.z) / abs(d.y); }
    default: {}
  }
  return p * 0.5 + vec2<f32>(0.5);
}

fn pmremLevelUv(dimensions: vec2<f32>, face: u32, faceUv: vec2<f32>, mip: f32) -> vec2<f32> {
  let baseSize = dimensions.y * 0.25;
  let size = exp2(max(mip, 4.0));
  let origin = vec2<f32>(max(4.0 - mip, 0.0) * 48.0, 4.0 * (baseSize - size));
  let tile = vec2<f32>(f32(face % 3u), f32(face / 3u)) * size;
  let pixel = origin + tile + faceUv * (size - 2.0) + vec2<f32>(1.0);
  return pixel / dimensions;
}

fn samplePmremLevel(direction: vec3<f32>, mip: f32) -> vec3<f32> {
  let dimensions = vec2<f32>(textureDimensions(prefilterMap, 0));
  if (dimensions.y == 1.0) { return textureLoad(prefilterMap, vec2<i32>(0), 0).rgb; }
  let face = pmremFace(direction);
  return textureSampleLevel(prefilterMap, linearSampler, pmremLevelUv(dimensions, face, pmremFaceUv(direction, face), mip), 0.0).rgb;
}

fn pmremRoughnessToMip(roughness: f32) -> f32 {
  if (roughness >= 0.8) { return (1.0 - roughness) * 5.0 - 2.0; }
  if (roughness >= 0.4) { return (0.8 - roughness) * 7.5 - 1.0; }
  if (roughness >= 0.305) { return (0.4 - roughness) / 0.095 + 2.0; }
  if (roughness >= 0.21) { return (0.305 - roughness) / 0.095 + 3.0; }
  return -2.0 * log2(max(1.16 * roughness, 1e-6));
}

fn samplePmrem(direction: vec3<f32>, roughness: f32) -> vec3<f32> {
  let maxMip = log2(max(f32(textureDimensions(prefilterMap, 0).y) * 0.25, 1.0));
  let mip = clamp(pmremRoughnessToMip(roughness), -2.0, maxMip);
  let level = floor(mip);
  let first = samplePmremLevel(direction, level);
  if (fract(mip) == 0.0) { return first; }
  return mix(first, samplePmremLevel(direction, level + 1.0), fract(mip));
}

fn sampleWaterReflectionRadiance(worldPosition: vec3<f32>, reflectionDirection: vec3<f32>, roughness: f32) -> vec3<f32> {
  if (viewRaw.data[80].w >= 1048576.0) { return vec3<f32>(0.0); }
  let tint = vec3<f32>(skylight.colorR, skylight.colorG, skylight.colorB);
  if (skylight.intensity < 0.0) {
    var direction = reflectionDirection;
    if (skylight.rotation.w > 0.5) {
      direction = boxProject(worldPosition, direction, tint, skylight.rotation.xyz);
    }
    return samplePmrem(direction, roughness) * (-skylight.intensity - 1.0);
  }
  let rotated = inverseRotateEnvironment(reflectionDirection, skylight.rotation);
  let rFlip = vec3<f32>(rotated.x, -rotated.y, rotated.z);
  return samplePmrem(rFlip, roughness) * tint * skylight.intensity;
}

@fragment fn fs_main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(position.xy);
  ${decodeWater}
  let waterRawDepth = textureLoad(waterDepthTex, pixel, 0);
  if (!(waterRawDepth > 0.0)) { discard; }
  let dims = vec2<f32>(textureDimensions(gbufferA, 0));
  let uv = position.xy / dims;
  let worldPos = reconstructWorld(uv, waterRawDepth);
  let surfaceDepthM = viewDepthM(worldPos);
  let behindRaw = textureLoad(opaqueRawDepthTex, pixel, 0).r;
  let tp = viewRaw.data[57];
  var behindDepthM = tp.y;
  if (behindRaw > 0.0) {
    behindDepthM = viewDepthM(reconstructWorld(uv, behindRaw));
  }
  let shoreFade = clamp(max(0.0, behindDepthM - surfaceDepthM) * 2.0, 0.0, 1.0);
  var toCamera: vec3<f32>;
  if (tp.z >= 0.5) {
    toCamera = normalize(reconstructWorld(vec2<f32>(0.5), 1.0) - reconstructWorld(vec2<f32>(0.5), 0.5));
  } else {
    toCamera = normalize(viewRaw.data[6].xyz - worldPos);
  }
  let lut = textureSampleLevel(brdfLut, linearSampler, vec2<f32>(max(dot(normal, toCamera), 0.0), roughness), 0.0).rg;
  let envBrdf = clamp(f0 * lut.x + clamp(50.0 * f0, 0.0, 1.0) * lut.y, 0.0, 1.0);
  let r2 = roughness * roughness;
  let reflectionDirection = mix(normal, reflect(-toCamera, normal), (1.0 - r2) * (sqrt(1.0 - r2) + r2));
  var reflected = sampleWaterReflectionRadiance(worldPos, reflectionDirection, roughness);
  ${planarBlend}${ssrBlend}
  let contribution = max(reflected * envBrdf * shoreFade * coverage, vec3<f32>(0.0));
  return vec4<f32>(contribution, 1.0);
}
`;
  SLW_COMPOSITE_SHADER_CACHE.set(key, wgsl);
  return wgsl;
}

const SLW_ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
};

export interface WaterSlwCompositeState {
  ensureShader(
    colorFormat: GPUTextureFormat,
    compact: boolean,
    hasSsr: boolean,
    tiled: boolean,
    hasPlanar?: boolean,
  ): Result<ShaderProgramId, KernelError>;
  ensureLinearSampler(): Result<SamplerId, KernelError>;
  dispose(): void;
}

export function createWaterSlwCompositeState(assets: KernelAssetApi): WaterSlwCompositeState {
  const shaders = new Map<string, ShaderProgramId>();
  let linearSampler: SamplerId | undefined;

  function ensureShader(
    colorFormat: GPUTextureFormat,
    compact: boolean,
    hasSsr: boolean,
    tiled: boolean,
    hasPlanar = false,
  ): Result<ShaderProgramId, KernelError> {
    const key = `${colorFormat}:${compact ? 'c' : 'f'}:${hasSsr ? 's' : 'e'}:${tiled ? 't' : 'u'}:${hasPlanar ? 'p' : 'n'}`;
    const cached = shaders.get(key);
    if (cached !== undefined) return ok(cached);
    const label = `water_slw_composite_${compact ? 'compact' : 'full'}_${hasSsr ? 'ssr' : 'env'}_${tiled ? 'tiled' : 'fs'}${hasPlanar ? '_planar' : ''}`;
    const reg = assets.registerShaderProgram({
      code: slwCompositeSource(compact, hasSsr, tiled, hasPlanar),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      blendState: SLW_ADDITIVE_BLEND,
      primitiveTopology: 'triangle-list',
      label,
    });
    if (!reg.ok) return reg;
    shaders.set(key, reg.value);
    return ok(reg.value);
  }

  function ensureLinearSampler(): Result<SamplerId, KernelError> {
    if (linearSampler !== undefined) return ok(linearSampler);
    const created = assets.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      label: 'water-slw-composite.linear',
    });
    if (!created.ok) return created;
    linearSampler = created.value;
    return ok(linearSampler);
  }

  function dispose(): void {
    for (const id of shaders.values()) assets.destroyShaderProgram(id);
    shaders.clear();
    if (linearSampler !== undefined) {
      assets.destroySampler(linearSampler);
      linearSampler = undefined;
    }
  }

  return { ensureShader, ensureLinearSampler, dispose };
}

/** UE 5.8 SingleLayerWaterComposite pass: load+blend reflections directly onto HDR SceneColor. */
export function addWaterSlwCompositePass<Frame>(
  graph: KernelRenderGraphBuilderLike<Frame>,
  input: WaterSlwCompositeInput<Frame>,
): Result<void, KernelError> {
  const allowCompute = input.supportsCompute !== false;
  const waterSsr = allowCompute ? input.waterSsr : undefined;
  const tiles = allowCompute ? input.tiles : undefined;
  const planarReflection = input.environment.planarReflection;
  const planarUniform = input.environment.planarUniform;
  const hasSsr = waterSsr !== undefined;
  const tiled = tiles !== undefined;
  const hasPlanar = planarReflection !== undefined && planarUniform !== undefined;
  const slots = resolveCompositeBindingSlots(hasSsr, tiled, hasPlanar);

  const shaderRes = input.state.ensureShader(
    input.colorFormat,
    input.compact,
    hasSsr,
    tiled,
    hasPlanar,
  );
  if (!shaderRes.ok) return shaderRes;
  const samplerRes = input.state.ensureLinearSampler();
  if (!samplerRes.ok) return samplerRes;

  const shaderId = shaderRes.value;
  const linearSamplerId = samplerRes.value;
  const reads: KernelGraphTextureRef[] = [
    input.gbufferA,
    input.gbufferB,
    input.waterDepth,
    input.opaqueRawDepth,
    input.environment.prefilter,
    input.environment.brdfLut,
  ];
  if (waterSsr !== undefined) reads.push(waterSsr);
  if (hasPlanar && planarReflection !== undefined) reads.push(planarReflection);

  const bufferReads: KernelGraphBufferHandle[] = [input.view, input.environment.skylight];
  if (tiles !== undefined) {
    bufferReads.push(tiles.tileList, tiles.indirect);
  }
  if (hasPlanar && planarUniform !== undefined) {
    bufferReads.push(planarUniform);
  }

  let bgId: BindingSetId = 0 as BindingSetId;
  const passRes = graph.addRasterPass('water-reflection-composite', {
    ...(input.when === undefined ? {} : { when: input.when }),
    reads,
    bufferReads,
    colorAttachments: [
      {
        target: input.color,
        loadOp: 'load',
        storeOp: 'store',
      },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, input.gbufferA);
      res.bindTexture(b, 1, input.gbufferB);
      res.bindTexture(b, 2, input.waterDepth);
      res.bindTexture(b, 3, input.opaqueRawDepth);
      b.bindBuffer(4, res.buffer(input.view));
      b.bindBuffer(5, res.buffer(input.environment.skylight));
      res.bindTexture(b, 6, input.environment.prefilter);
      res.bindTexture(b, 7, input.environment.brdfLut);
      b.bindSampler(8, linearSamplerId);
      if (waterSsr !== undefined) {
        res.bindTexture(b, slots.ssr, waterSsr);
      }
      if (tiles !== undefined) {
        b.bindBuffer(slots.tileList, res.buffer(tiles.tileList));
      }
      if (hasPlanar && planarReflection !== undefined && planarUniform !== undefined) {
        res.bindTexture(b, slots.planarTex, planarReflection);
        b.bindBuffer(slots.planarUbo, res.buffer(planarUniform));
      }
      bgId = b.finish();
    },
    encode: (pass, _frame, res) => {
      if (tiles !== undefined) {
        pass.setShaderPipeline(shaderId);
        pass.setBindGroup(0, bgId);
        pass.drawIndirect(res.buffer(tiles.indirect), WATER_TILE_DRAW_INDIRECT_OFFSET);
      } else {
        pass.drawFullscreen(shaderId, bgId);
      }
    },
  });
  return passRes.ok ? ok(undefined) : passRes;
}
