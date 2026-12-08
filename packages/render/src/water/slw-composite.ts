import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type {
  BindGroupLayout,
  BindGroupLayoutEntry,
  RenderPipeline,
  RenderPipelineDescriptor,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { err, type Result, shaderSourceDescriptor } from '@forgeax/engine-types';
import { bgBuf, bglBuf, bglSamp, bglTex, bgSamp, bgView } from '../assembly/bgl-helpers';
import { resolvedGraphBuffer, resolvedGraphView } from '../compute-graph-state';
import { GPU_SHADER_STAGE_FRAGMENT, GPU_SHADER_STAGE_VERTEX } from '../gpu-stage';
import { prepareMaterialSkylight } from '../record/main-pass-material';
import { getOrCreateFromChain } from '../record/mesh-ssbo';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { registerScenePipelinePreparation } from '../record/scene-pipeline-preparation';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../render-pipeline';
import { markPipelinePreparationPending } from '../render-system-presentation';
import { WATER_TILE_DRAW_INDIRECT_OFFSET } from './slw-tiles';

export interface WaterSlwCompositeEnvironment {
  readonly skySh: GraphBuffer;
  readonly prefilter: GraphTextureView;
}

export interface WaterSlwCompositeInput {
  readonly color: RenderPipelineTarget;
  readonly gbufferA: GraphTextureView;
  readonly gbufferB: GraphTextureView;
  readonly waterDepth: GraphTextureView;
  readonly opaqueRawDepth: GraphTextureView;
  readonly view: GraphBuffer;
  readonly compact: boolean;
  readonly environment?: WaterSlwCompositeEnvironment | undefined;
  readonly waterSsr?: GraphTextureView | undefined;
  readonly tiles?:
    | Readonly<{
        readonly tileList: GraphBuffer;
        readonly indirect: GraphBuffer;
      }>
    | undefined;
}

const SLW_COMPOSITE_SHADER_CACHE = new Map<string, string>();

function slwCompositeSource(compact: boolean, hasSsr: boolean, tiled: boolean): string {
  const key = `${compact ? 'c' : 'f'}:${hasSsr ? 's' : 'e'}:${tiled ? 't' : 'u'}`;
  const cached = SLW_COMPOSITE_SHADER_CACHE.get(key);
  if (cached !== undefined) return cached;

  const vertexStage = tiled
    ? `
@group(0) @binding(10) var<storage, read> waterTileList: array<u32>;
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

  const ssrBlend = hasSsr
    ? `
  let ssr = textureLoad(waterSsr, pixel, 0);
  reflected = ssr.rgb + reflected * (1.0 - ssr.a);`
    : '';

  const wgsl = `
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
${hasSsr ? '@group(0) @binding(9) var waterSsr: texture_2d<f32>;' : ''}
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
  ${ssrBlend}
  let contribution = max(reflected * envBrdf * shoreFade * coverage, vec3<f32>(0.0));
  return vec4<f32>(contribution, 1.0);
}
`;
  SLW_COMPOSITE_SHADER_CACHE.set(key, wgsl);
  return wgsl;
}

/** UE 5.8 SingleLayerWaterComposite pass: load+blend reflections directly onto HDR SceneColor. */
export function addWaterSlwCompositePass(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: WaterSlwCompositeInput,
): Result<void, RenderGraphError> {
  const hasSsr = input.waterSsr !== undefined;
  const tiled = input.tiles !== undefined;
  const source = slwCompositeSource(input.compact, hasSsr, tiled);
  const label = `water_slw_composite_${input.compact ? 'compact' : 'full'}_${hasSsr ? 'ssr' : 'env'}_${tiled ? 'tiled' : 'fs'}`;

  let state:
    | {
        readonly device: unknown;
        readonly layout: BindGroupLayout;
        result?: import('@forgeax/engine-types').Result<RenderPipeline, RhiError>;
        pipeline?: RenderPipeline;
        readonly groups: WeakMap<object, unknown>;
      }
    | undefined;

  const prepare = (frame: RenderPipelineFrame) => {
    const internal = frame as _InternalRenderPipelineContext;
    const device = internal.runtime.device;
    if (state === undefined || state.device !== device) {
      const factory =
        device.caps.backendKind === 'webgpu'
          ? (internal.runtime.immediateShaderModuleFactory ?? internal.runtime.shaderModuleFactory)
          : internal.runtime.shaderModuleFactory;
      if (factory === undefined)
        throw new RhiError({
          code: 'rhi-not-available',
          expected: 'Water SLW composite shader module factory',
          hint: 'construct the renderer through a backend pack with shader module support',
        });
      const module = factory.createShaderModule(shaderSourceDescriptor(source, label));
      if (!module.ok) {
        if (factory.isPending?.(module.error) === true) {
          markPipelinePreparationPending(internal.frameState, {
            code: 'scene-pipeline-preparation',
          });
          return undefined;
        }
        throw module.error;
      }
      const entries: BindGroupLayoutEntry[] = [
        bglTex(
          0,
          tiled ? GPU_SHADER_STAGE_VERTEX | GPU_SHADER_STAGE_FRAGMENT : GPU_SHADER_STAGE_FRAGMENT,
          'uint',
        ),
        bglTex(1, GPU_SHADER_STAGE_FRAGMENT, 'uint'),
        bglTex(2, GPU_SHADER_STAGE_FRAGMENT, 'depth'),
        bglTex(3, GPU_SHADER_STAGE_FRAGMENT, 'unfilterable-float'),
        bglBuf(4, GPU_SHADER_STAGE_FRAGMENT, 'uniform'),
        bglBuf(5, GPU_SHADER_STAGE_FRAGMENT, 'uniform'),
        bglTex(6, GPU_SHADER_STAGE_FRAGMENT, 'float'),
        bglTex(7, GPU_SHADER_STAGE_FRAGMENT, 'float'),
        bglSamp(8, GPU_SHADER_STAGE_FRAGMENT, 'filtering'),
      ];
      if (hasSsr) entries.push(bglTex(9, GPU_SHADER_STAGE_FRAGMENT, 'unfilterable-float'));
      if (tiled) entries.push(bglBuf(10, GPU_SHADER_STAGE_VERTEX, 'read-only-storage'));
      const layout = device.createBindGroupLayout({ label: `${label}.bgl`, entries }).unwrap();
      const pipelineLayout = device
        .createPipelineLayout({ label: `${label}.layout`, bindGroupLayouts: [layout] })
        .unwrap();
      const descriptor: RenderPipelineDescriptor = {
        label,
        layout: pipelineLayout,
        vertex: { module: module.value, entryPoint: 'vs_main', buffers: [] },
        fragment: {
          module: module.value,
          entryPoint: 'fs_main',
          targets: [
            {
              format: input.color.format,
              // Exact UE 5.8 SingleLayerWaterComposite blend state: ONE + SRC_ALPHA.
              blend: {
                color: { operation: 'add', srcFactor: 'one', dstFactor: 'src-alpha' },
                alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
              },
            },
          ],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      };
      const flight: NonNullable<typeof state> = { device, layout, groups: new WeakMap() };
      state = flight;
      const create = device.createRenderPipelineAsync;
      const created =
        create === undefined
          ? device.createRenderPipeline(descriptor)
          : create.call(device, descriptor);
      if (created instanceof Promise) {
        created.then(
          (res) => {
            flight.result = res;
          },
          (cause: unknown) => {
            flight.result = err(
              cause instanceof RhiError
                ? cause
                : new RhiError({
                    code: 'webgpu-runtime-error',
                    expected: `${label} native compilation completes`,
                    hint: String(cause),
                  }),
            );
          },
        );
      } else {
        flight.result = created;
      }
    }
    if (state.result === undefined) {
      markPipelinePreparationPending(internal.frameState, { code: 'scene-pipeline-preparation' });
      return undefined;
    }
    if (!state.result.ok) {
      const error = state.result.error;
      state = undefined;
      throw error;
    }
    state.pipeline ??= state.result.value;
    return state;
  };

  registerScenePipelinePreparation(
    graph,
    (frame) => {
      prepare(frame);
      return false;
    },
    'utility',
  );

  return graph.addRasterPass('water-reflection-composite', {
    accesses: [
      { resource: input.color.view, usage: 'color-attachment' },
      { resource: input.gbufferA, usage: 'sampled-read' },
      { resource: input.gbufferB, usage: 'sampled-read' },
      { resource: input.waterDepth, usage: 'sampled-read' },
      { resource: input.opaqueRawDepth, usage: 'sampled-read' },
      { resource: input.view, usage: 'uniform-read' },
      ...(input.environment === undefined
        ? []
        : [
            { resource: input.environment.skySh, usage: 'uniform-read' as const },
            { resource: input.environment.prefilter, usage: 'sampled-read' as const },
          ]),
      ...(input.waterSsr === undefined
        ? []
        : [{ resource: input.waterSsr, usage: 'sampled-read' as const }]),
      ...(input.tiles === undefined
        ? []
        : [
            { resource: input.tiles.tileList, usage: 'storage-read' as const },
            { resource: input.tiles.indirect, usage: 'indirect-read' as const },
          ]),
    ],
    colorAttachments: [
      {
        view: input.color.view,
        loadOp: 'load',
        storeOp: 'store',
      },
    ],
    encodeDirect: (pass, frame, resources) => {
      const prepared = prepare(frame);
      if (prepared === undefined || prepared.pipeline === undefined) return;
      const internal = frame as _InternalRenderPipelineContext;
      const environment =
        input.environment === undefined
          ? internal
          : {
              ...internal,
              environmentIbl: {
                skySh: resolvedGraphBuffer(resources, input.environment.skySh),
                prefilter: resolvedGraphView(resources, input.environment.prefilter),
              },
            };
      const sky = prepareMaterialSkylight(environment).skylightResources;
      const gbA = resolvedGraphView(resources, input.gbufferA);
      const gbB = resolvedGraphView(resources, input.gbufferB);
      const waterDepth = resolvedGraphView(resources, input.waterDepth);
      const opaqueRawDepth = resolvedGraphView(resources, input.opaqueRawDepth);
      const viewBuffer = resolvedGraphBuffer(resources, input.view);
      const ssrView =
        input.waterSsr === undefined ? undefined : resolvedGraphView(resources, input.waterSsr);
      const tileListBuffer =
        input.tiles === undefined
          ? undefined
          : resolvedGraphBuffer(resources, input.tiles.tileList);

      const keys: object[] = [
        gbA,
        gbB,
        waterDepth,
        opaqueRawDepth,
        viewBuffer,
        sky.intensityBuffer,
        sky.prefilterView,
        sky.brdfLutView,
        sky.prefilterSampler,
        ...(ssrView === undefined ? [] : [ssrView]),
        ...(tileListBuffer === undefined ? [] : [tileListBuffer]),
      ];
      const bindGroup = getOrCreateFromChain(
        prepared.groups,
        keys,
        label,
        () =>
          internal.runtime.device
            .createBindGroup({
              label: `${label}.bg`,
              layout: prepared.layout,
              entries: [
                bgView(0, gbA),
                bgView(1, gbB),
                bgView(2, waterDepth),
                bgView(3, opaqueRawDepth),
                bgBuf(4, viewBuffer, 0, VIEW_UNIFORM_BYTES),
                bgBuf(5, sky.intensityBuffer),
                bgView(6, sky.prefilterView),
                bgView(7, sky.brdfLutView),
                bgSamp(8, sky.prefilterSampler),
                ...(ssrView === undefined ? [] : [bgView(9, ssrView)]),
                ...(tileListBuffer === undefined ? [] : [bgBuf(10, tileListBuffer)]),
              ],
            })
            .unwrap(),
        internal.bindGroupCounts,
      );
      pass.setPipeline(prepared.pipeline);
      pass.setBindGroup(0, bindGroup);
      if (input.tiles !== undefined) {
        pass.drawIndirect(
          resolvedGraphBuffer(resources, input.tiles.indirect),
          WATER_TILE_DRAW_INDIRECT_OFFSET,
        );
      } else {
        pass.draw(3, 1, 0, 0);
      }
    },
  });
}
