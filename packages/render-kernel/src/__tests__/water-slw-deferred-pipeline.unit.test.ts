import { readFileSync } from 'node:fs';
import { createDynamicGiKernelFeature } from '@forgeax/engine-shader/feature-dynamic-gi';
import { createKernelDepthPyramidShaders } from '@forgeax/engine-shader/feature-hzb';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
  packKernelMeshVertices,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { FrameRecorder, TEXTURE_FORMAT_RGBA8_UNORM } from '../command-stream.js';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { ok } from '../errors.js';
import { KernelRenderGraphBuilder } from '../graph/builder.js';
import { mountRenderPluginsSync, RenderPluginSlotRegistry } from '../graph/render-plugin-host.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { BufferId, CullId, SamplerId, ShaderProgramId, TextureId } from '../handles.js';
import { buildKernel4BglCustomSurfaceWgsl } from '../pipeline/shaders.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { hzbPlugin } from '../plugins/hzb.js';
import { waterSlwPlugin } from '../plugins/water-slw.js';
import { LAYOUT_FAMILY_SCENE_4BGL } from '../pso-key.js';
import { createDeferredKernelPipeline } from '../render-paths/deferred.js';
import {
  createKernelWaterSlwShaders,
  createKernelWaterSlwTileBuffers,
  WATER_SLW_COMPOSITE_BLEND_STATE,
} from '../render-paths/stages/targets.js';

function loadAuthoritativeWaterSlwSources() {
  const shaderDir = new URL('../../../shader/src/', import.meta.url);
  const read = (rel: string) => readFileSync(new URL(rel, shaderDir), 'utf8');
  const stripDirectives = (source: string) => {
    const out: string[] = [];
    const active: boolean[] = [];
    for (const line of source.split('\n')) {
      const text = line.trimStart();
      if (!text.startsWith('#')) {
        if (active.every(Boolean)) out.push(line);
        continue;
      }
      const [dir, name = ''] = text.split(/\s+/);
      if (dir === '#if') {
        const neg = name.startsWith('!');
        const tok = neg ? name.slice(1) : name;
        active.push(neg ? tok !== '' : false);
      } else if (dir === '#ifdef') active.push(false);
      else if (dir === '#ifndef') active.push(true);
      else if (dir === '#else') active.push(!active.pop());
      else if (dir === '#endif') active.pop();
    }
    return out.join('\n');
  };
  const section = (src: string, start: string, end?: string) => {
    const s = src.indexOf(start);
    if (s < 0) throw new Error(`Missing marker ${start}`);
    if (end === undefined) return src.slice(s);
    const e = src.indexOf(end, s + start.length);
    if (e < 0) throw new Error(`Missing end marker ${end}`);
    return src.slice(s, e);
  };

  const gbufBody = stripDirectives(read('standard-gbuffer.wgsl')).replace(
    /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
    'const standardSceneNormalLayout : u32 = 1u;',
  );
  const depthSampleBody = stripDirectives(read('depth-pyramid-sample.wgsl'));
  const sceneTemporalBody = stripDirectives(read('scene-temporal.wgsl'));
  const ssrRayBody = stripDirectives(read('ssr-ray.wgsl'));
  const commonSsr = section(
    stripDirectives(read('common.wgsl')),
    'fn screenSpaceReflectionRoughnessFade(',
    'struct Mesh {',
  );
  const ssrTraceClean = stripDirectives(read('ssr-trace.wgsl')).replace(
    /^@group\(\d+\)\s+@binding\(\d+\)\s+var[^\n]*\n/gm,
    '',
  );
  const viewStruct = `
struct View {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  temporalPreviousViewProj : mat4x4<f32>,
  temporalCurrentViewProj : mat4x4<f32>,
  temporalProjection : vec4<f32>,
  cameraPos : vec3<f32>,
  viewportWidth : f32,
  temporalPreviousCameraPos : vec4<f32>,
  ssrParams : vec4<f32>,
  ssrQuality : vec4<f32>,
  viewportHeight : f32,
  _pad0 : f32,
  _pad1 : f32,
  _pad2 : f32,
};
struct WaterSsrParams {
  historyUvScaleBias : vec4<f32>,
  historyUvClamp : vec4<f32>,
  hitColorUvScaleBias : vec4<f32>,
  hitColorUvClamp : vec4<f32>,
  hitColorParams : vec4<f32>,
};
`;
  const baseBindings = [
    '@group(0) @binding(0) var<uniform> view : View;',
    '@group(0) @binding(1) var<uniform> waterParams : WaterSsrParams;',
    '@group(0) @binding(2) var waterOriginDepth : texture_depth_2d;',
    '@group(0) @binding(3) var sceneDepth : texture_depth_2d;',
    '@group(0) @binding(4) var depthPyramid : texture_2d<f32>;',
    '@group(0) @binding(5) var sceneNormal : texture_2d<u32>;',
    '@group(0) @binding(6) var sceneColor : texture_2d<f32>;',
    '@group(0) @binding(7) var sceneTemporal : texture_2d<f32>;',
    '@group(0) @binding(8) var sceneColorHistory : texture_2d<f32>;',
    '@group(0) @binding(9) var<storage, read> waterTileList : array<u32>;',
    '@group(0) @binding(10) var traceOutput : texture_storage_2d<rgba16float, write>;',
  ].join('\n');
  const sharedBody = [
    section(ssrTraceClean, 'fn isFinite(', 'fn ssrSourceReactivity('),
    section(ssrTraceClean, 'fn ssrPreviousHitUv(', 'fn waterSsrReceiver('),
    section(ssrTraceClean, 'fn waterHitHistoryColor(', 'fn ssrPreviousHitUvFromRawDepth('),
    section(ssrTraceClean, 'fn waterGBufferReceiver(', 'fn traceWaterGBufferWorldRay('),
    section(ssrTraceClean, 'fn waterTiledPixel(', 'fn storeWaterReflection('),
    `
fn traceWaterGBufferDepthRay(receiver : WaterSsrReceiver, size : vec2<u32>) -> SsrRayHit {
  let direction = reflect(-receiver.toCamera, receiver.normal);
  if (dot(receiver.normal, direction) <= 0.0) { return SsrRayHit(vec2<f32>(0.0), 0.0, false); }
  return traceSsrRayAtDepth(depthPyramid, sceneDepth, view, size, receiver.origin,
    direction, 0.0, ssrStepCount(0.0), false);
}
fn storeWaterGBufferDepthReflection(pixelCoord : vec2<u32>, context : texture_2d<u32>, compact : bool) {
  let size = textureDimensions(waterOriginDepth, 0);
  if (any(pixelCoord >= size)) { return; }
  let pixel = vec2<i32>(pixelCoord);
  let receiver = waterGBufferReceiver(pixel, size, context, compact);
  var reflection = vec4<f32>(0.0);
  if (receiver.valid && screenSpaceReflectionRoughnessFade(receiver.roughness, view.ssrParams.z, false) > 0.0) {
    let hit = traceWaterGBufferDepthRay(receiver, size);
    if (hit.found) { reflection = waterHistoryReflection(hit, receiver.roughness); }
  }
  textureStore(traceOutput, pixel, reflection);
}
`,
  ].join('\n');

  return {
    tileClassifyWgsl: `${gbufBody}\n${read('water-tile-classify.wgsl')}`,
    reflectionCompositeWgsl: `${gbufBody}\n${read('water-reflection-composite.wgsl')}`,
    ssrTraceFullWgsl: [
      depthSampleBody,
      gbufBody,
      sceneTemporalBody,
      viewStruct,
      commonSsr,
      ssrRayBody,
      baseBindings,
      sharedBody,
      `@compute @workgroup_size(8, 8, 1)
fn ssr_water_trace_gbuffer_full_tiled_history(@builtin(workgroup_id) groupId : vec3<u32>, @builtin(local_invocation_id) localId : vec3<u32>) {
  storeWaterGBufferDepthReflection(waterTiledPixel(groupId, localId), sceneNormal, false);
}`,
    ].join('\n'),
    ssrTraceCompactWgsl: [
      depthSampleBody,
      gbufBody,
      sceneTemporalBody,
      viewStruct,
      commonSsr,
      ssrRayBody,
      baseBindings,
      '@group(0) @binding(11) var defaultGBufferB : texture_2d<u32>;',
      sharedBody,
      `@compute @workgroup_size(8, 8, 1)
fn ssr_water_trace_gbuffer_compact_tiled_history(@builtin(workgroup_id) groupId : vec3<u32>, @builtin(local_invocation_id) localId : vec3<u32>) {
  storeWaterGBufferDepthReflection(waterTiledPixel(groupId, localId), defaultGBufferB, true);
}`,
    ].join('\n'),
  };
}

function createBoxMesh(hx: number, hy: number, hz: number) {
  const positions = new Float32Array([
    -hx,
    hy,
    -hz,
    hx,
    hy,
    -hz,
    hx,
    hy,
    hz,
    -hx,
    hy,
    hz,
    -hx,
    -hy,
    hz,
    hx,
    -hy,
    hz,
    hx,
    -hy,
    -hz,
    -hx,
    -hy,
    -hz,
  ]);
  const normals = new Float32Array([
    0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
  ]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint32Array([0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6]);
  return {
    positions,
    vertices: packKernelMeshVertices(Array.from(positions), Array.from(normals), Array.from(uvs)),
    channels: packKernelMeshChannels(positions, normals, uvs),
    indices,
  };
}

function translationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

function measureRoiRgb(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { readonly r: number; readonly g: number; readonly b: number } {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      r += pixels[idx] ?? 0;
      g += pixels[idx + 1] ?? 0;
      b += pixels[idx + 2] ?? 0;
      n += 1;
    }
  }
  return n === 0 ? { r: 0, g: 0, b: 0 } : { r: r / n, g: g / n, b: b / n };
}

describe('RT-U01-B3: Opaque SLW BasePass + Deferred Water GBuffer / Tile Classify / HZB SSR / Reflection Composite', () => {
  it('compiles Deferred SLW pass sequence (Compact & Full, Above & Underwater, Post-SLW HZB refresh)', () => {
    let nextShader = 1;
    let nextBuf = 1;
    let nextTex = 1;
    let nextSmp = 1;
    const registeredShaders: Parameters<
      import('@forgeax/engine-shader/kernel-frame').KernelAssetApi['registerShaderProgram']
    >[0][] = [];
    const mockAssets = {
      registerShaderProgram(
        desc: Parameters<
          import('@forgeax/engine-shader/kernel-frame').KernelAssetApi['registerShaderProgram']
        >[0],
      ) {
        registeredShaders.push(desc);
        return ok(nextShader++ as ShaderProgramId);
      },
      destroyShaderProgram() {},
      createBuffer() {
        return ok(nextBuf++ as BufferId);
      },
      destroyBuffer() {},
      createTexture() {
        return ok(nextTex++ as TextureId);
      },
      destroyTexture() {},
      createSampler() {
        return ok(nextSmp++ as SamplerId);
      },
      destroySampler() {},
    } as unknown as import('@forgeax/engine-shader/kernel-frame').KernelAssetApi;

    const s = loadAuthoritativeWaterSlwSources();
    const slwShaders = createKernelWaterSlwShaders(mockAssets, 'rgba16float', {
      tileClassify: s.tileClassifyWgsl,
      ssrTraceFull: s.ssrTraceFullWgsl,
      ssrTraceCompact: s.ssrTraceCompactWgsl,
      reflectionComposite: s.reflectionCompositeWgsl,
      hitColorDownsample: '/* test */',
    }).unwrap();
    const slwBuffers = createKernelWaterSlwTileBuffers(mockAssets, 256).unwrap();
    const hzbShaders = createKernelDepthPyramidShaders(mockAssets, true).unwrap();

    // Verify TStaticBlendState<CW_RGB, BO_Add, BF_One, BF_SourceAlpha> on composite shaders
    const compCompact = registeredShaders.find(
      (s) => s.label === 'water-slw.reflection-composite-compact',
    );
    const compFull = registeredShaders.find(
      (s) => s.label === 'water-slw.reflection-composite-full',
    );
    const compCompactVolFog = registeredShaders.find(
      (s) => s.label === 'water-slw.reflection-composite-compact-volfog',
    );
    const compFullVolFog = registeredShaders.find(
      (s) => s.label === 'water-slw.reflection-composite-full-volfog',
    );
    expect(compCompact?.colorTargets?.[0]).toEqual({
      format: 'rgba16float',
      writeMask: 0x7,
      blendState: WATER_SLW_COMPOSITE_BLEND_STATE,
    });
    expect(compFull?.colorTargets?.[0]).toEqual({
      format: 'rgba16float',
      writeMask: 0x7,
      blendState: WATER_SLW_COMPOSITE_BLEND_STATE,
    });
    expect(compCompactVolFog?.colorTargets?.[0]).toEqual({
      format: 'rgba16float',
      writeMask: 0x7,
      blendState: WATER_SLW_COMPOSITE_BLEND_STATE,
    });
    expect(compFullVolFog?.colorTargets?.[0]).toEqual({
      format: 'rgba16float',
      writeMask: 0x7,
      blendState: WATER_SLW_COMPOSITE_BLEND_STATE,
    });

    for (const compactGbuffer of [true, false]) {
      const builder = new KernelRenderGraphBuilder();
      const testSlots = new RenderPluginSlotRegistry();
      mountRenderPluginsSync(testSlots, [deferredPipelinePlugin, hzbPlugin]);
      const pipeline = createDeferredKernelPipeline(
        {
          supportsScene4Bgl: true,
          supportsCompute: true,
          deferredPath: true,
          compactGbuffer,
          hasWaterSlw: true,
          hasTransparent: true,
          deferredAo: true,
          hdrFormat: 'rgba16float',
          outputFormat: 'rgba8unorm',
          headless: true,
          surfaceWidth: 128,
          surfaceHeight: 128,
        },
        {
          slots: testSlots,
          depthPyramidShaders: hzbShaders,
          waterSlwShaders: slwShaders,
          waterSlwBuffers: slwBuffers,
          slwDeferredQueues: [
            {
              queue: 2550,
              shaderId: 901 as ShaderProgramId,
              compactShaderId: 902 as ShaderProgramId,
            },
          ],
        },
      );
      expect(pipeline.build(builder, []).ok).toBe(true);
      const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
      const passNames = compiled.inspect().passes.map((p) => p.name);

      const gbufIdx = passNames.indexOf('standard-gbuffer');
      const litIdx = passNames.indexOf('standard-deferred-lighting');
      const innerIdx = passNames.indexOf('water-slw-inner-color');
      const resetIdx = passNames.indexOf('water-tile-reset');
      const classifyIdx = passNames.indexOf('water-tile-classify');
      const ssrIdx = passNames.indexOf('water-ssr-trace');
      const compIdx = passNames.indexOf('water-reflection-composite');
      const postHzbIdx = passNames.findIndex((n) => n.startsWith('water-post-slw-hzb'));
      const transpIdx = passNames.indexOf('standard-forward-transparent');

      expect(gbufIdx).toBeGreaterThanOrEqual(0);
      expect(litIdx).toBeGreaterThan(gbufIdx);
      expect(innerIdx).toBeGreaterThan(litIdx);
      expect(resetIdx).toBeGreaterThan(innerIdx);
      expect(classifyIdx).toBeGreaterThan(resetIdx);
      expect(ssrIdx).toBeGreaterThan(classifyIdx);
      expect(compIdx).toBeGreaterThan(ssrIdx);
      expect(postHzbIdx).toBeGreaterThan(compIdx);
      expect(transpIdx).toBeGreaterThan(postHzbIdx);

      // Verify water-slw-inner-color binds 3 MRT targets (hdrColor + normalPacked + specular) + writable depth
      const innerInfo = compiled.inspect().passes[innerIdx];
      expect(innerInfo?.colorAttachments?.length).toBe(3);
      expect(innerInfo?.depthAttachment?.readOnly).toBe(false);
    }

    slwBuffers.dispose();
  });

  it('isolates opaque queue-2550 SLW Deferred Water GBuffer materials from pre-lighting standard-gbuffer and switches cleanly between Forward & Deferred in KernelStandardSceneRenderer', () => {
    let nextTexId = 10;
    let nextBufId = 10;
    let nextSampId = 10;
    let nextShaderId = 10;
    let nextMatId = 10;
    let nextMeshId = 10;
    const assets = {
      createTexture: () => ok(nextTexId++ as TextureId),
      destroyTexture: () => {},
      writeTexture: () => ok(undefined),
      createBuffer: () => ok(nextBufId++ as BufferId),
      destroyBuffer: () => {},
      writeBuffer: () => ok(undefined),
      createSampler: () => ok(nextSampId++ as SamplerId),
      destroySampler: () => {},
      registerShaderProgram: () => ok(nextShaderId++ as ShaderProgramId),
      destroyShaderProgram: () => {},
      createMaterial: () => ok(nextMatId++ as import('../handles.js').MaterialId),
      destroyMaterial: () => {},
      updateMaterialParams: () => ok(undefined),
      createMesh: () => ok(nextMeshId++ as import('../handles.js').MeshId),
      destroyMesh: () => {},
      setSceneLtcTextures: () => {},
      setSceneShadowArrays: () => {},
      setScenePlanarReflection: () => {},
    };
    let submittedFrames = 0;
    let nextCullId = 1;
    const kernel = {
      backendKind: 'webgpu',
      supportsScene4Bgl: () => true,
      supportsCompute: () => true,
      supportsStorageTexture: () => true,
      supportsDepth32FloatStencil8: () => true,
      supportsRg11b10ufloatRenderable: () => true,
      beginFrame: () => ok(new FrameRecorder()),
      cull: () => ok({ cullId: nextCullId++ as CullId, visibleCount: 0 }),
      submitFrame: () => {
        submittedFrames += 1;
        return ok({ submitId: submittedFrames });
      },
      assets,
    } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [deferredPipelinePlugin, hzbPlugin, waterSlwPlugin]);
    try {
      renderer.registerCustomShader('slw-fwd', '/* fwd */').unwrap();
      renderer
        .registerCustomShader('slw-def-full', '/* def full */', {
          temporalVariant: {
            key: 'slw-def-full-temporal',
            build: () => ({ code: '/* def full temporal */', options: {} }),
          },
        })
        .unwrap();
      renderer
        .registerCustomShader('slw-def-compact', '/* def compact */', {
          temporalVariant: {
            key: 'slw-def-compact-temporal',
            build: () => ({ code: '/* def compact temporal */', options: {} }),
          },
        })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'slw-opaque',
          baseColor: [0.1, 0.2, 0.3, 1.0],
          transparent: false,
          depthWrite: true,
          blendMode: 'none',
          queue: 2550,
          customShaderKey: 'slw-fwd',
          customDeferredGbufferShaderKey: 'slw-def-full',
          compactDeferredShaderKey: 'slw-def-compact',
        } as Parameters<typeof renderer.ensureMaterial>[0])
        .unwrap();

      const internal = renderer as unknown as {
        customDeferredGbufferQueueList: readonly { queue: number }[];
        customSlwDeferredQueueList: readonly {
          queue: number;
          shaderKey?: string;
          shaderId?: number;
          compactShaderKey?: string;
          compactShaderId?: number;
          temporal?: {
            shaderKey?: string;
            shaderId?: number;
            compactShaderKey?: string;
            compactShaderId?: number;
          };
        }[];
        passes: {
          prepareFrameGraph(
            input: Record<string, unknown>,
            width: number,
            height: number,
            hasTransparent: boolean,
            shadowRev: number | undefined,
            forceRgba8: boolean,
          ): import('../errors.js').Result<
            {
              readonly graph: {
                readonly info: {
                  readonly passes: readonly {
                    readonly name: string;
                    readonly colorAttachments?: readonly unknown[];
                  }[];
                };
              };
            },
            import('../errors.js').KernelError
          >;
        };
      };

      // Queue 2550 MUST NOT leak into pre-lighting standard-gbuffer customDeferredGbufferQueueList!
      expect(internal.customDeferredGbufferQueueList).toEqual([]);
      expect(internal.customSlwDeferredQueueList.length).toBe(1);
      expect(internal.customSlwDeferredQueueList[0]?.queue).toBe(2550);
      expect(internal.customSlwDeferredQueueList[0]?.temporal?.shaderKey).toBe(
        'slw-def-full-temporal',
      );
      expect(internal.customSlwDeferredQueueList[0]?.temporal?.compactShaderKey).toBe(
        'slw-def-compact-temporal',
      );
      // Explicit pass-time resolution materializes the lazy temporal variants on demand.
      expect(renderer.resolveShaderForPass('slw-def-full-temporal')).toMatchObject({
        status: 'ready',
        shaderId: expect.any(Number),
      });
      expect(renderer.resolveShaderForPass('slw-def-compact-temporal')).toMatchObject({
        status: 'ready',
        shaderId: expect.any(Number),
      });

      const vp = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const camera = { position: [0, 2, 5] as const, viewProj: vp };

      // Deferred mode with deferredSsr (allocates dgbuf.temporal -> 4 MRT color targets on water-slw-inner-color!)
      const defPrep = internal.passes
        .prepareFrameGraph(
          {
            width: 128,
            height: 128,
            lights: [],
            camera,
            deferredPath: true,
            compactGbuffer: true,
            hasWaterSlw: true,
            deferredSsr: { enabled: true },
          },
          128,
          128,
          true,
          undefined,
          false,
        )
        .unwrap();
      const defPasses = defPrep.graph.inspect().passes.map((p) => p.name);
      expect(defPasses).toContain('water-slw-inner-color');
      expect(defPasses).toContain('water-tile-reset');
      expect(defPasses).toContain('water-tile-classify');
      expect(defPasses).toContain('water-ssr-trace');
      expect(defPasses).toContain('water-reflection-composite');
      const defInner = defPrep.graph
        .inspect()
        .passes.find((p) => p.name === 'water-slw-inner-color');
      expect(defInner?.colorAttachments?.length).toBe(4);

      // Forward mode with same material uses single-target water-slw-inner-color and no Deferred SLW composite
      const fwdPrep = internal.passes
        .prepareFrameGraph(
          {
            width: 128,
            height: 128,
            lights: [],
            camera,
            deferredPath: false,
            hasWaterSlw: true,
          },
          128,
          128,
          true,
          undefined,
          false,
        )
        .unwrap();
      const fwdPasses = fwdPrep.graph.inspect().passes.map((p) => p.name);
      expect(fwdPasses).toContain('water-slw-inner-color');
      expect(fwdPasses).not.toContain('water-tile-classify');
      expect(fwdPasses).not.toContain('water-reflection-composite');

      // Execute full renderer.renderFrame() in Deferred mode to exercise prepare() + encode()
      // (including quaternion envCubeRotation, 0.55px guard band, dispatchIndirect, drawFullscreen).
      renderer.ensureMesh({ key: 'quad', ...createBoxMesh(2, 0.05, 2) }).unwrap();
      const frameRes = renderer.renderFrame({
        width: 128,
        height: 128,
        deferredPath: true,
        compactGbuffer: true,
        hasWaterSlw: true,
        envCubeRotation: [0, 0.3826834, 0, 0.9238795],
        skylight: {
          skyColor: [0.6, 0.8, 1.0],
          groundColor: [0.1, 0.1, 0.1],
          intensity: 1.5,
        },
        camera: {
          position: [0, 2, 5],
          near: 0.1,
          far: 100,
          viewProj: vp,
        },
        lights: [],
        objects: [
          {
            entityId: 10,
            meshKey: 'quad',
            materialKey: 'slw-opaque',
            worldMatrix: translationMatrix(0, 0, 0),
          },
        ],
      });
      expect(frameRes.ok).toBe(true);
      expect(submittedFrames).toBeGreaterThan(0);
      const executed = renderer.getExecutedPassNames();
      expect(executed).toContain('water-slw-inner-color');
      expect(executed).toContain('water-tile-reset');
      expect(executed).toContain('water-tile-classify');
      expect(executed).toContain('water-ssr-trace');
      expect(executed).toContain('water-reflection-composite');
    } finally {
      renderer.dispose();
    }
  });

  it('executes end-to-end Opaque Deferred SLW (Compact & Full Water GBuffer) on Native Metal GPU via KernelStandardSceneRenderer', () => {
    if (!isNativeRenderKernelAvailable()) return;
    const created = createNativeStandardSceneRenderer({
      width: 96,
      height: 64,
      headless: true,
      hdrFormat: 'rgba16float',
    });
    if (!created.ok) return;
    const session = created.value;
    const { renderer } = session;
    try {
      const sources = loadAuthoritativeWaterSlwSources();

      const gbufHelpers =
        sources.tileClassifyWgsl?.slice(
          0,
          sources.tileClassifyWgsl.indexOf('// 8x8 Single-Layer Water GBuffer tile classification'),
        ) ?? '';

      // Forward SLW shader (1 color target, opaque depth write)
      const fwdSlwWgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        forwardExtras: true,
      });
      expect(
        renderer.registerCustomShader('slw-forward-opaque', fwdSlwWgsl, {
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          blendMode: 'none',
          cullMode: 'none',
          colorFormats: ['rgba16float'],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'greater-equal',
          },
        }).ok,
      ).toBe(true);

      // Deferred Compact Water GBuffer shader (hdrColor + r32uint gbA + r32uint gbB, opaque depth write)
      const base4BglVertex = fwdSlwWgsl.slice(0, fwdSlwWgsl.indexOf('@fragment'));
      const compactDeferredSlwWgsl = `${base4BglVertex}
${gbufHelpers}
struct SlwCompactOut {
  @location(0) color: vec4<f32>,
  @location(1) gbA: u32,
  @location(2) gbB: u32,
};
@fragment
fn fs_main(in: VsOut) -> SlwCompactOut {
  let n = normalize(in.world_n);
  let wb = encodeCompactWaterGBuffer(n, 1.0, 0.04, 0.04, COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR);
  return SlwCompactOut(vec4<f32>(0.02, 0.08, 0.14, 1.0), wb.x, wb.y);
}
`;
      expect(
        renderer.registerCustomShader('slw-deferred-compact', compactDeferredSlwWgsl, {
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          blendMode: 'none',
          cullMode: 'none',
          colorTargets: [
            { format: 'rgba16float', blendMode: 'none' },
            { format: 'r32uint', blendMode: 'none' },
            { format: 'r32uint', blendMode: 'none' },
          ],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'greater-equal',
          },
        }).ok,
      ).toBe(true);

      // Deferred Full Water GBuffer shader (hdrColor + rg32uint gbA + r32uint gbB, opaque depth write)
      const fullDeferredSlwWgsl = `${base4BglVertex}
${gbufHelpers}
struct SlwFullOut {
  @location(0) color: vec4<f32>,
  @location(1) gbA: vec2<u32>,
  @location(2) gbB: u32,
};
@fragment
fn fs_main(in: VsOut) -> SlwFullOut {
  let n = normalize(in.world_n);
  let gbA = encodeFullWaterGBufferNormal(n, 0.04, 1.0, COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR);
  let gbB = encodeFullWaterGBufferSpecular(0.04, 1.0);
  return SlwFullOut(vec4<f32>(0.02, 0.08, 0.14, 1.0), gbA, gbB);
}
`;
      expect(
        renderer.registerCustomShader('slw-deferred-full', fullDeferredSlwWgsl, {
          layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
          blendMode: 'none',
          cullMode: 'none',
          colorTargets: [
            { format: 'rgba16float', blendMode: 'none' },
            { format: 'rg32uint', blendMode: 'none' },
            { format: 'r32uint', blendMode: 'none' },
          ],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'greater-equal',
          },
        }).ok,
      ).toBe(true);

      renderer.ensureMesh({ key: 'floor', ...createBoxMesh(4.0, 0.2, 4.0) }).unwrap();
      renderer.ensureMesh({ key: 'water', ...createBoxMesh(3.5, 0.05, 3.5) }).unwrap();

      renderer
        .ensureMaterial({
          key: 'floor-mat',
          baseColor: [0.1, 0.1, 0.1, 1],
          metallic: 0.0,
          roughness: 0.9,
        })
        .unwrap();

      const slwMatInput = {
        key: 'slw-opaque-water',
        baseColor: [0.05, 0.15, 0.25, 1.0] as const,
        transparent: false,
        depthWrite: true,
        blendMode: 'none' as const,
        queue: 2550,
        customShaderKey: 'slw-forward-opaque',
        customDeferredGbufferShaderKey: 'slw-deferred-full',
        compactDeferredShaderKey: 'slw-deferred-compact',
      };
      renderer.ensureMaterial(slwMatInput).unwrap();

      const width = 96;
      const height = 64;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      // Grazing camera angle looking across the water surface so Fresnel EnvBRDF + skylight reflection are strong
      kernelMat4LookAt([0.0, 0.65, 3.2], [0.0, 0.0, -1.5], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 60, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const historyPool = new TemporalHistoryPool(session.kernel.assets);
      let darkSkyFullRoi:
        | { readonly r: number; readonly g: number; readonly b: number }
        | undefined;
      for (const compactGbuffer of [true, false]) {
        const renderWithSky = (skyIntensity: number) => {
          const frame = {
            width,
            height,
            deferredPath: true,
            compactGbuffer,
            hasWaterSlw: true,
            camera: {
              position: [0.0, 0.65, 3.2] as const,
              near: 0.1,
              far: 60,
              view,
              proj,
              viewProj,
              tonemap: 'aces' as const,
              exposure: 1.0,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'floor-mat',
                worldMatrix: translationMatrix(0, -1.2, 0),
              },
              {
                entityId: 2,
                meshKey: 'water',
                materialKey: 'slw-opaque-water',
                worldMatrix: translationMatrix(0, 0.0, 0),
              },
            ],
            lights: [],
            skylight: {
              skyColor: [2.5, 1.2, 0.4] as const,
              groundColor: [0.2, 0.2, 0.2] as const,
              intensity: skyIntensity,
            },
          };
          const witness = renderer.renderWitnessFrame(frame).unwrap();
          return {
            passes: renderer.getExecutedPassNames(),
            waterRoi: measureRoiRgb(new Uint8Array(witness.image.pixels), width, 32, 34, 64, 54),
          };
        };

        const darkSky = renderWithSky(0.0);
        const brightSky = renderWithSky(3.0);
        if (!compactGbuffer) darkSkyFullRoi = darkSky.waterRoi;

        expect(brightSky.passes).toContain('standard-gbuffer');
        expect(brightSky.passes).toContain('standard-deferred-lighting');
        expect(brightSky.passes).toContain('water-slw-inner-color');
        expect(brightSky.passes).toContain('water-tile-reset');
        expect(brightSky.passes).toContain('water-tile-classify');
        expect(brightSky.passes).toContain('water-ssr-trace');
        expect(brightSky.passes).toContain('water-reflection-composite');

        // Deferred water-reflection-composite adds warm grazing skylight reflection onto opaque SLW BasePass!
        const diag = JSON.stringify({
          compactGbuffer,
          dark: darkSky.waterRoi,
          bright: brightSky.waterRoi,
        });
        expect(brightSky.waterRoi.r - darkSky.waterRoi.r, diag).toBeGreaterThan(18);
        expect(brightSky.waterRoi.g - darkSky.waterRoi.g, diag).toBeGreaterThan(10);
        expect(brightSky.passes).toContain('water-ssr-clear');

        // Pre-exposure invariance: water-reflection-composite multiplies env/sky reflections by frame.preExposure
        const preExp4Witness = renderer
          .renderWitnessFrame({
            width,
            height,
            deferredPath: true,
            compactGbuffer,
            hasWaterSlw: true,
            camera: {
              position: [0.0, 0.65, 3.2] as const,
              near: 0.1,
              far: 60,
              view,
              proj,
              viewProj,
              tonemap: 'aces' as const,
              exposure: 1.0,
              preExposureHint: 4.0,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'floor-mat',
                worldMatrix: translationMatrix(0, -1.2, 0),
              },
              {
                entityId: 2,
                meshKey: 'water',
                materialKey: 'slw-opaque-water',
                worldMatrix: translationMatrix(0, 0.0, 0),
              },
            ],
            lights: [],
            skylight: {
              skyColor: [2.5, 1.2, 0.4] as const,
              groundColor: [0.2, 0.2, 0.2] as const,
              intensity: 3.0,
            },
          })
          .unwrap();
        const preExp4Roi = measureRoiRgb(
          new Uint8Array(preExp4Witness.image.pixels),
          width,
          32,
          34,
          64,
          54,
        );
        expect(Math.abs(preExp4Roi.r - brightSky.waterRoi.r)).toBeLessThanOrEqual(4);
        expect(Math.abs(preExp4Roi.g - brightSky.waterRoi.g)).toBeLessThanOrEqual(4);
      }

      // Verify envCube vs skylight mutual exclusion (no double-counting) and conjugate R(q^-1) envCubeRotation!
      const faceColors: readonly (readonly [number, number, number, number])[] = [
        [255, 0, 0, 255], // +X: Red
        [0, 0, 255, 255], // -X: Blue
        [10, 10, 10, 255], // +Y: Dim
        [10, 10, 10, 255], // -Y: Dim
        [0, 255, 0, 255], // +Z: Green
        [10, 10, 10, 255], // -Z: Dim
      ];
      const cubeBytes = new Uint8Array(6 * 4 * 4 * 4);
      for (let f = 0; f < 6; f++) {
        const c = faceColors[f] ?? [0, 0, 0, 255];
        for (let p = 0; p < 16; p++) {
          const o = (f * 16 + p) * 4;
          cubeBytes[o] = c[0];
          cubeBytes[o + 1] = c[1];
          cubeBytes[o + 2] = c[2];
          cubeBytes[o + 3] = c[3];
        }
      }
      const dirCubeTexId = renderer
        .ensureTexture({
          key: 'slw-dir-env-cube',
          width: 4,
          height: 4,
          arrayLayerCount: 6,
          mipLevelCount: 1,
          textureBindingViewDimension: 'cube',
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          data: cubeBytes,
        })
        .unwrap();
      const renderEnvCube = (
        envCubeIntensity: number,
        envCubeRotation: readonly [number, number, number, number],
      ) => {
        const w = renderer
          .renderWitnessFrame({
            width,
            height,
            deferredPath: true,
            compactGbuffer: false,
            hasWaterSlw: true,
            camera: {
              position: [0.0, 0.65, 3.2] as const,
              near: 0.1,
              far: 60,
              view,
              proj,
              viewProj,
              tonemap: 'aces' as const,
              exposure: 1.0,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'floor-mat',
                worldMatrix: translationMatrix(0, -1.2, 0),
              },
              {
                entityId: 2,
                meshKey: 'water',
                materialKey: 'slw-opaque-water',
                worldMatrix: translationMatrix(0, 0.0, 0),
              },
            ],
            lights: [],
            envCubeTextureId: dirCubeTexId,
            envCubeIntensity,
            envCubeMipCount: 1,
            envCubeRotation,
            skylight: {
              skyColor: [4.0, 4.0, 0.0] as const,
              groundColor: [0.0, 0.0, 0.0] as const,
              intensity: 4.0,
            },
          })
          .unwrap();
        return measureRoiRgb(new Uint8Array(w.image.pixels), width, 32, 34, 64, 54);
      };
      // Zero envCubeIntensity with bright yellow skylight -> must NOT double-count skylight!
      const zeroEnvRoi = renderEnvCube(0.0, [0, 0, 0, 1]);
      expect(Math.abs(zeroEnvRoi.r - (darkSkyFullRoi?.r ?? 0))).toBeLessThanOrEqual(2);
      expect(Math.abs(zeroEnvRoi.g - (darkSkyFullRoi?.g ?? 0))).toBeLessThanOrEqual(2);
      // +90 deg Y rotation maps skybox +X (Red) into -Z reflection direction via R(q^-1)
      const rotPos90 = renderEnvCube(3.0, [0, Math.SQRT1_2, 0, Math.SQRT1_2]);
      // -90 deg Y rotation maps skybox -X (Blue) into -Z reflection direction via R(q^-1)
      const rotNeg90 = renderEnvCube(3.0, [0, -Math.SQRT1_2, 0, Math.SQRT1_2]);
      expect(rotPos90.r - rotPos90.b).toBeGreaterThan(25);
      expect(rotNeg90.b - rotNeg90.r).toBeGreaterThan(25);

      // Verify Deferred SLW x DynamicGi HWRT SLW reflections (#6401) when native ray query is supported
      const dynamicGi = createDynamicGiKernelFeature(session.kernel.assets, {
        historyPool,
        giEnabled: true,
        mode: 'screen-probe',
        lightingMode: 'hit-lighting-for-reflections',
        reflectionsEnabled: true,
        raysPerProbe: 4,
        giIntensity: 0.4,
        reflectionsIntensity: 1.0,
        maxReflectionRoughness: 0.55,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      });
      const caps = session.kernel.getThreadStats();
      if (dynamicGi.ok && caps.ok && caps.value.rayQuery) {
        expect(renderer.registerFeature(dynamicGi.value.feature).ok).toBe(true);
        renderer.ensureMesh({ key: 'emerald-roof', ...createBoxMesh(12.0, 0.2, 12.0) }).unwrap();
        renderer
          .ensureMaterial({
            key: 'emerald-roof-mat',
            baseColor: [0.02, 0.9, 0.1, 1],
            emissive: [0.0, 14.0, 1.0],
            metallic: 0.0,
            roughness: 0.9,
          })
          .unwrap();
        const renderDeferredDynamicGiWater = (reflOn: boolean, useCompact: boolean) => {
          dynamicGi.value.setParams({ reflectionsEnabled: reflOn });
          dynamicGi.value.resetHistory();
          const f = {
            width,
            height,
            deferredPath: true,
            compactGbuffer: useCompact,
            hasWaterSlw: true,
            mrtGBuffer: true,
            camera: {
              position: [0.0, 1.2, 2.6] as const,
              near: 0.1,
              far: 60,
              view,
              proj,
              viewProj,
              tonemap: 'aces' as const,
              exposure: 1.0,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'floor-mat',
                worldMatrix: translationMatrix(0, -1.2, 0),
              },
              {
                entityId: 2,
                meshKey: 'water',
                materialKey: 'slw-opaque-water',
                worldMatrix: translationMatrix(0, 0.0, 0),
              },
              {
                entityId: 3,
                meshKey: 'emerald-roof',
                materialKey: 'emerald-roof-mat',
                worldMatrix: translationMatrix(0, 4.2, -1.0),
              },
            ],
            lights: [],
          };
          for (let i = 0; i < 6; i++) renderer.renderFrame(f).unwrap();
          const w = renderer.renderWitnessFrame(f).unwrap();
          return {
            passes: renderer.getExecutedPassNames(),
            waterRoi: measureRoiRgb(new Uint8Array(w.image.pixels), width, 32, 34, 64, 54),
          };
        };
        for (const useCompact of [true, false]) {
          const dynamicGiOff = renderDeferredDynamicGiWater(false, useCompact);
          const dynamicGiOn = renderDeferredDynamicGiWater(true, useCompact);
          expect(dynamicGiOn.passes).toContain('water-reflection-composite');
          expect(dynamicGiOn.passes).toContain('dynamic-gi.slw.unpack-water-gbuffer');
          expect(dynamicGiOn.passes).not.toContain('dynamic-gi.slw.prepass');
          expect(dynamicGiOn.passes).not.toContain('dynamic-gi.slw.copy-depth');
          expect(dynamicGiOn.passes).not.toContain('water-ssr-trace');
          // Even with reflections off, water-slw-inner-color must draw its teal surface
          // (0.02, 0.08, 0.14) into targets.currentColor after dynamic-gi.composite swaps it.
          expect(dynamicGiOff.waterRoi.b).toBeGreaterThan(dynamicGiOff.waterRoi.r * 1.5);
          // With DynamicGi HWRT SLW reflections enabled, the bright [0, 14, 1] emerald roof reflects
          // strongly into green (ACES Filmic highlight rolloff keeps g > 1.35*r and g > 1.15*b).
          expect(dynamicGiOn.waterRoi.g - dynamicGiOff.waterRoi.g).toBeGreaterThan(50);
          expect(dynamicGiOn.waterRoi.g).toBeGreaterThan(dynamicGiOn.waterRoi.r * 1.35);
          expect(dynamicGiOn.waterRoi.g).toBeGreaterThan(dynamicGiOn.waterRoi.b * 1.15);
        }

        // Regression: scaled internal resolution (e.g. TemporalUpscaler 50%, renderScale = 0.5) must match
        // opaqueDepthSnapshot against resolveRenderScaledExtent(width, height, renderScale) so
        // standard-opaque-depth-snapshot populates slwOpaqueRawDepthTexture instead of skipping.
        const scaledWidth = 128;
        const scaledHeight = 72;
        const scaledDepthExt = { width: 64, height: 32 }; // resolveRenderScaledExtent(128, 72, 0.5)
        expect(
          renderer.ensureOpaqueDepthSnapshotTexture(scaledDepthExt.width, scaledDepthExt.height).ok,
        ).toBe(true);
        renderer
          .renderFrame({
            width: scaledWidth,
            height: scaledHeight,
            renderScale: 0.5,
            deferredPath: true,
            compactGbuffer: false,
            hasWaterSlw: true,
            needOpaqueDepthSnapshot: true,
            mrtGBuffer: true,
            camera: {
              position: [0.0, 1.2, 2.6] as const,
              near: 0.1,
              far: 60,
              view,
              proj,
              viewProj,
              tonemap: 'aces' as const,
              exposure: 1.0,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'floor',
                materialKey: 'floor-mat',
                worldMatrix: translationMatrix(0, -1.2, 0),
              },
              {
                entityId: 2,
                meshKey: 'water',
                materialKey: 'slw-opaque-water',
                worldMatrix: translationMatrix(0, 0.0, 0),
              },
            ],
            lights: [],
          })
          .unwrap();
        expect(renderer.getExecutedPassNames()).toContain('standard-opaque-depth-snapshot');
        dynamicGi.value.dispose();
      }
      historyPool.dispose();
    } finally {
      session.dispose();
    }
  }, 30_000);
});
