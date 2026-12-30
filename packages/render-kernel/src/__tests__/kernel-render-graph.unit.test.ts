import {
  addDebugAndUiOverlayPasses,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import { createNativeRenderKernel, isNativeRenderKernelAvailable } from '../desktop/index.js';
import { ok } from '../errors.js';
import {
  compileKernelRenderPipeline,
  type KernelAssetApi,
  type KernelRenderFeature,
  KernelRenderGraphBuilder,
  type KernelRenderPipeline,
  type MeshId,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type ShaderProgramId,
} from '../index.js';
import { createDebugDrawKernelFeature } from '../pipeline/features/debug-draw-feature.js';
import type { WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

interface TestPipelineFrame {
  readonly quadMesh: MeshId;
  readonly depthShader: ShaderProgramId;
  readonly mrtShader: ShaderProgramId;
  readonly featureShader: ShaderProgramId;
  readonly linearSampler: SamplerId;
  readonly tintRgb: readonly [number, number, number];
  readonly readbackTicketId: number;
}

const WGSL_SHADOW_DEPTH = /* wgsl */ `
struct DepthParams {
  z_val: f32,
  _pad0: f32,
  _pad1: f32,
  _pad2: f32,
};
@group(0) @binding(0) var<uniform> u_params: DepthParams;
@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos, u_params.z_val, 1.0);
}
`;

const WGSL_MRT_SCENE = /* wgsl */ `
struct SceneParams {
  albedo: vec4<f32>,
  aux_data: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_scene: SceneParams;
@group(0) @binding(1) var shadow_tex: texture_depth_2d;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
struct MrtOut {
  @location(0) hdr_color: vec4<f32>,
  @location(1) aux_rg: vec4<f32>,
};

@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> VsOut {
  var o: VsOut;
  o.pos = vec4<f32>(pos, 0.25, 1.0);
  o.uv = pos * 0.5 + vec2<f32>(0.5, 0.5);
  return o;
}

@fragment
fn fs_main(in: VsOut) -> MrtOut {
  let depth_sample = textureLoad(shadow_tex, vec2<i32>(8, 8), 0);
  // Shadow quad wrote depth ~0.40 at center; brighten color when depth is in (0.2, 0.6)
  let shadow_ok = select(0.25, 1.0, depth_sample > 0.2 && depth_sample < 0.6);
  var out: MrtOut;
  out.hdr_color = vec4<f32>(u_scene.albedo.rgb * shadow_ok, 1.0);
  out.aux_rg = vec4<f32>(u_scene.aux_data.x, u_scene.aux_data.y, 0.0, 1.0);
  return out;
}
`;

const WGSL_CUSTOM_FEATURE_COMPOSITE = /* wgsl */ `
struct FeatureParams {
  tint: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_feat: FeatureParams;
@group(0) @binding(1) var hdr_mip1: texture_2d<f32>;
@group(0) @binding(2) var meta_tex: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(hdr_mip1, smp, in.uv);
  let m = textureSample(meta_tex, smp, in.uv);
  return vec4<f32>(
    saturate(c.r * u_feat.tint.r + m.r * 0.2),
    saturate(c.g * u_feat.tint.g + m.g * 0.2),
    saturate(c.b * u_feat.tint.b),
    1.0,
  );
}
`;

function createUnifiedMultiPassPipeline(): {
  readonly pipeline: KernelRenderPipeline<TestPipelineFrame>;
  readonly feature: KernelRenderFeature<TestPipelineFrame>;
} {
  const feature: KernelRenderFeature<TestPipelineFrame> = {
    name: 'user-tint-mip-composite',
    stage: 'before-present',
    install(builder, targets) {
      const metaTex = targets.extras?.meta;
      if (metaTex === undefined) {
        throw new Error('expected MRT meta target');
      }
      const mip1View = builder.view(targets.sceneColor, { baseMipLevel: 1, mipLevelCount: 1 });
      let bindingSetId = 0;
      return builder.addRasterPass('feature-tint-composite', {
        reads: [mip1View, metaTex],
        colorAttachments: [
          {
            target: targets.outputTarget,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare(frame, resources) {
          const u = resources.writeUniform(
            new Float32Array([frame.tintRgb[0], frame.tintRgb[1], frame.tintRgb[2], 1.0]),
          );
          const bs = resources.beginBindingSet();
          bs.bindUniformSlice(0, u.offset, u.length);
          resources.bindTexture(bs, 1, mip1View);
          resources.bindTexture(bs, 2, metaTex);
          bs.bindSampler(3, frame.linearSampler);
          bindingSetId = bs.finish();
        },
        encode(pass, frame) {
          pass.drawFullscreen(frame.featureShader, bindingSetId as never);
        },
      });
    },
  };

  const pipeline: KernelRenderPipeline<TestPipelineFrame> = {
    name: 'unified-mrt-shadow-mip-pipeline',
    build(builder, features) {
      const shadowDepth = builder
        .createTexture('shadow-depth', { format: 'depth32float', width: 32, height: 32 })
        .unwrap();
      const hdrColor = builder
        .createTexture('scene-hdr', { format: 'rgba16float', mipLevelCount: 3 })
        .unwrap();
      const mrtMeta = builder.createTexture('scene-meta', { format: 'rg16float' }).unwrap();
      const sceneDepth = builder.createTexture('scene-depth', { format: 'depth32float' }).unwrap();
      const finalOut = builder.createTexture('final-out', { format: 'rgba8unorm' }).unwrap();

      let shadowBg = 0;
      builder
        .addRasterPass('shadow-depth-pass', {
          colorAttachments: [],
          depthAttachment: {
            target: shadowDepth,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 1.0,
          },
          prepare(_frame, resources) {
            const u = resources.writeUniform(new Float32Array([0.4, 0, 0, 0]));
            shadowBg = resources.beginBindingSet().bindUniformSlice(0, u.offset, u.length).finish();
          },
          encode(pass, frame) {
            pass.setShaderPipeline(frame.depthShader, 1, 1, 1);
            pass.setBindGroup(0, shadowBg as never);
            pass.setVertexBuffer(0, frame.quadMesh);
            pass.draw(6, 1, 0, 0);
          },
        })
        .unwrap();

      const shadowReadView = builder.view(shadowDepth, { aspect: 'depth-only' });
      let mrtBg = 0;
      builder
        .addRasterPass('mrt-scene-pass', {
          reads: [shadowReadView],
          colorAttachments: [
            { target: hdrColor, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
            { target: mrtMeta, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          depthAttachment: {
            target: sceneDepth,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 1.0,
          },
          prepare(_frame, resources) {
            const u = resources.writeUniform(
              new Float32Array([0.6, 0.8, 0.4, 1.0, 0.5, 0.25, 0.0, 0.0]),
            );
            const bs = resources.beginBindingSet();
            bs.bindUniformSlice(0, u.offset, u.length);
            resources.bindTexture(bs, 1, shadowReadView);
            mrtBg = bs.finish();
          },
          encode(pass, frame) {
            pass.setShaderPipeline(frame.mrtShader, 1, 2, 1);
            pass.setBindGroup(0, mrtBg as never);
            pass.setVertexBuffer(0, frame.quadMesh);
            pass.draw(6, 1, 0, 0);
          },
        })
        .unwrap();

      builder.addMipGenPass('hdr-mipgen', hdrColor).unwrap();

      const installRes = builder.installFeatures('before-present', features, {
        sceneColor: hdrColor,
        sceneDepth,
        outputTarget: finalOut,
        extras: { meta: mrtMeta },
      });
      if (!installRes.ok) return installRes;

      builder
        .addReadbackPass('final-readback', {
          source: finalOut,
          ticketId: (frame) => frame.readbackTicketId,
        })
        .unwrap();
      return ok(undefined);
    },
  };

  return { pipeline, feature };
}

function registerSharedTestAssets(assets: {
  createMesh: (
    desc: {
      readonly vertexLayoutId: number;
      readonly vertexCount: number;
      readonly indexCount: number;
    },
    vertexBytes: Uint8Array,
  ) => { unwrap(): MeshId };
  createSampler: (desc: {
    readonly magFilter: GPUFilterMode;
    readonly minFilter: GPUFilterMode;
    readonly mipmapFilter: GPUMipmapFilterMode;
  }) => { unwrap(): SamplerId };
  registerShaderProgram: (desc: import('../contract.js').KernelShaderProgramDesc) => {
    unwrap(): ShaderProgramId;
  };
}): Omit<TestPipelineFrame, 'tintRgb' | 'readbackTicketId'> {
  const quadVerts = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
  const quadMesh = assets
    .createMesh(
      { vertexLayoutId: 1, vertexCount: 6, indexCount: 0 },
      new Uint8Array(quadVerts.buffer, quadVerts.byteOffset, quadVerts.byteLength),
    )
    .unwrap();
  const linearSampler = assets
    .createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
    .unwrap();
  const quadLayout: GPUVertexBufferLayout[] = [
    {
      arrayStride: 8,
      attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 0 }],
    },
  ];
  const depthShader = assets
    .registerShaderProgram({
      code: WGSL_SHADOW_DEPTH,
      vertexEntryPoint: 'vs_main',
      layoutFamilyId: 0,
      vertexBufferLayouts: quadLayout,
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less-equal' },
      label: 'shadow-depth',
    })
    .unwrap();
  const mrtShader = assets
    .registerShaderProgram({
      code: WGSL_MRT_SCENE,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      vertexBufferLayouts: quadLayout,
      colorTargets: [
        { format: 'rgba16float', blendMode: 'none' },
        { format: 'rg16float', blendMode: 'none' },
      ],
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less-equal' },
      label: 'mrt-scene',
    })
    .unwrap();
  const featureShader = assets
    .registerShaderProgram({
      code: WGSL_CUSTOM_FEATURE_COMPOSITE,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['rgba8unorm'],
      label: 'custom-feature-composite',
    })
    .unwrap();
  return { quadMesh, depthShader, mrtShader, featureShader, linearSampler };
}

describe('KernelRenderGraph (declarative cross-backend RenderGraph + custom RenderFeature)', () => {
  it('lets a pass sample one mip of a texture while writing another, and nothing wider', () => {
    const compile = (
      read: { baseMipLevel: number; mipLevelCount?: number } | undefined,
      mipLevel: number | (() => number),
    ) => {
      const builder = new KernelRenderGraphBuilder<undefined>();
      const chain = builder
        .createTexture('chain', { format: 'r32float', mipLevelCount: 3 })
        .unwrap();
      builder
        .addRasterPass('mip0', {
          colorAttachments: [{ target: chain, mipLevel: 0, loadOp: 'clear' }],
          encode() {},
        })
        .unwrap();
      builder
        .addRasterPass('reduce', {
          reads: [read === undefined ? chain : builder.view(chain, read)],
          colorAttachments: [{ target: chain, mipLevel, loadOp: 'clear' }],
          encode() {},
        })
        .unwrap();
      return builder.compile({ surfaceSize: { width: 64, height: 64 } });
    };
    // The reduction step of a mip chain: sample mip 0, write mip 1.
    expect(compile({ baseMipLevel: 0, mipLevelCount: 1 }, 1).ok).toBe(true);
    for (const refused of [
      compile({ baseMipLevel: 1, mipLevelCount: 1 }, 1), // the mip being written
      compile({ baseMipLevel: 0 }, 1), // a view that reaches the written mip
      compile(undefined, 1), // the whole texture
      compile({ baseMipLevel: 0, mipLevelCount: 1 }, () => 1), // a mip known only per frame
    ]) {
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe('kernel-pass-resource-conflict');
    }
  });

  it('validates uninitialized reads, same-pass conflicts, RAW/WAR deps, MSAA auto-discard, and raster batching', () => {
    // 1. Uninitialized transient texture read must fail compilation
    const b1 = new KernelRenderGraphBuilder<undefined>();
    const uninit = b1.createTexture('uninit', { format: 'rgba8unorm' }).unwrap();
    const out = b1.createTexture('out', { format: 'rgba8unorm' }).unwrap();
    b1.addRasterPass('bad-read', {
      reads: [uninit],
      colorAttachments: [{ target: out, loadOp: 'clear' }],
      encode() {},
    }).unwrap();
    const r1 = b1.compile({ surfaceSize: { width: 64, height: 64 } });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.code).toBe('kernel-pass-resource-conflict');

    // 2. Same-pass write + sampled read hazard must fail compilation
    const b2 = new KernelRenderGraphBuilder<undefined>();
    const rt = b2.createTexture('rt', { format: 'rgba8unorm' }).unwrap();
    b2.addRasterPass('init', {
      colorAttachments: [{ target: rt, loadOp: 'clear' }],
      encode() {},
    }).unwrap();
    b2.addRasterPass('hazard', {
      reads: [rt],
      colorAttachments: [{ target: rt, loadOp: 'load' }],
      encode() {},
    }).unwrap();
    const r2 = b2.compile({ surfaceSize: { width: 64, height: 64 } });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('kernel-pass-resource-conflict');

    // 3. MSAA storeOp:'auto' discard + compatible adjacent raster batching + RAW dependency
    const b3 = new KernelRenderGraphBuilder<undefined>();
    const msaa = b3.createTexture('msaa-color', { format: 'rgba8unorm', sampleCount: 4 }).unwrap();
    const resolved = b3.createTexture('resolved-color', { format: 'rgba8unorm' }).unwrap();
    const finalTex = b3.createTexture('final', { format: 'rgba8unorm' }).unwrap();
    b3.addRasterPass('msaa-pass', {
      colorAttachments: [
        { target: msaa, resolveTarget: resolved, loadOp: 'clear', storeOp: 'auto' },
      ],
      encode() {},
    }).unwrap();
    b3.addRasterPass('post-a', {
      reads: [resolved],
      colorAttachments: [{ target: finalTex, loadOp: 'clear', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    b3.addRasterPass('post-b', {
      reads: [resolved],
      colorAttachments: [{ target: finalTex, loadOp: 'load', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    const compiled = b3.compile({ surfaceSize: { width: 128, height: 64 } }).unwrap();
    const info = compiled.inspect();
    expect(info.passes[0]?.autoDiscardedAttachments).toEqual(['msaa-color']);
    expect(info.passes[1]?.rasterBatch).toBe(info.passes[2]?.rasterBatch);
    expect(info.dependencies.some((d) => d.kind === 'RAW' && d.resource === 'resolved-color')).toBe(
      true,
    );

    // 4. Multi-pass MSAA chain (clear -> load -> load, storeOp:'auto') merges into 1 physical
    //    beginRenderPass with resolveTarget on the batch, loadOp:'clear', and storeOp:'discard'.
    const b4 = new KernelRenderGraphBuilder<undefined>();
    const chainMsaa = b4
      .createTexture('chain-msaa', { format: 'rgba16float', sampleCount: 4 })
      .unwrap();
    const chainResolved = b4.createTexture('chain-resolved', { format: 'rgba16float' }).unwrap();
    const chainDepth = b4
      .createTexture('chain-depth', { format: 'depth32float', sampleCount: 4 })
      .unwrap();
    for (const [idx, passName] of ['sky', 'opaque', 'transparent'].entries()) {
      b4.addRasterPass(passName, {
        colorAttachments: [
          {
            target: chainMsaa,
            resolveTarget: chainResolved,
            loadOp: idx === 0 ? 'clear' : 'load',
            storeOp: 'auto',
          },
        ],
        depthAttachment: {
          target: chainDepth,
          loadOp: idx === 0 ? 'clear' : 'load',
          storeOp: 'store',
          clearDepth: 0,
        },
        encode() {},
      }).unwrap();
    }
    const c4 = b4.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const rec4 = new FrameRecorder();
    const begin4 = vi.spyOn(rec4, 'beginRenderPass');
    c4.record(rec4, undefined);
    expect(begin4).toHaveBeenCalledTimes(1);
    expect(begin4.mock.calls[0]?.[0]?.colorAttachments[0]).toMatchObject({
      loadOp: 'clear',
      storeOp: 'discard',
    });
    expect(begin4.mock.calls[0]?.[0]?.colorAttachments[0]?.resolveTarget).toBeDefined();
    const info4 = c4.inspect();
    expect(info4.rasterBatches).toHaveLength(1);
    expect(info4.rasterBatches[0]?.name).toBe('sky + opaque + transparent');
    expect(info4.rasterBatches[0]?.colorAttachments[0]).toMatchObject({
      loadOp: 'clear',
      storeOp: 'discard',
      resolveTarget: 'chain-resolved',
    });
    expect(info4.passes[2]?.autoDiscardedAttachments).toEqual(['chain-msaa']);

    // 5. Unmerged multi-pass MSAA chain (separated by an unrelated copy barrier) still resolves
    //    storeOp:'auto' -> 'discard' on the final loadOp:'load' writer when dead after resolve.
    const b5 = new KernelRenderGraphBuilder<undefined>();
    const splitMsaa = b5
      .createTexture('split-msaa', { format: 'rgba8unorm', sampleCount: 4 })
      .unwrap();
    const splitResolved = b5.createTexture('split-resolved', { format: 'rgba8unorm' }).unwrap();
    const unrelatedSrc = b5.createTexture('unrelated-src', { format: 'rgba8unorm' }).unwrap();
    const unrelatedDst = b5.createTexture('unrelated-dst', { format: 'rgba8unorm' }).unwrap();
    b5.addRasterPass('seed-unrelated', {
      colorAttachments: [{ target: unrelatedSrc, loadOp: 'clear', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    b5.addRasterPass('msaa-first', {
      colorAttachments: [
        { target: splitMsaa, resolveTarget: splitResolved, loadOp: 'clear', storeOp: 'auto' },
      ],
      encode() {},
    }).unwrap();
    b5.addCopyTexturePass('unrelated-barrier', {
      source: unrelatedSrc,
      destination: unrelatedDst,
    }).unwrap();
    b5.addRasterPass('msaa-final', {
      colorAttachments: [
        { target: splitMsaa, resolveTarget: splitResolved, loadOp: 'load', storeOp: 'auto' },
      ],
      encode() {},
    }).unwrap();
    const c5 = b5.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    const rec5 = new FrameRecorder();
    const begin5 = vi.spyOn(rec5, 'beginRenderPass');
    c5.record(rec5, undefined);
    // seed-unrelated (1) + msaa-first (2) + msaa-final (3); barrier prevents batching msaa-first + msaa-final.
    expect(begin5).toHaveBeenCalledTimes(3);
    expect(begin5.mock.calls[1]?.[0]?.colorAttachments[0]).toMatchObject({
      loadOp: 'clear',
      storeOp: 'store',
    });
    expect(begin5.mock.calls[1]?.[0]?.colorAttachments[0]?.resolveTarget).toBeUndefined();
    expect(begin5.mock.calls[2]?.[0]?.colorAttachments[0]).toMatchObject({
      loadOp: 'load',
      storeOp: 'discard',
    });
    expect(begin5.mock.calls[2]?.[0]?.colorAttachments[0]?.resolveTarget).toBeDefined();

    // 6. Conditional (`when`) predicates break batching cleanly while unconditional peers stay merged.
    const b6 = new KernelRenderGraphBuilder<{ readonly runMiddle: boolean }>();
    const rt6 = b6.createTexture('rt6', { format: 'rgba8unorm' }).unwrap();
    b6.addRasterPass('p0', {
      colorAttachments: [{ target: rt6, loadOp: 'clear', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    b6.addRasterPass('p1-cond', {
      when: (frame) => frame.runMiddle,
      colorAttachments: [{ target: rt6, loadOp: 'load', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    b6.addRasterPass('p2', {
      colorAttachments: [{ target: rt6, loadOp: 'load', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    b6.addRasterPass('p3', {
      colorAttachments: [{ target: rt6, loadOp: 'load', storeOp: 'store' }],
      encode() {},
    }).unwrap();
    const c6 = b6.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    expect(c6.inspect().rasterBatches.map((b) => b.name)).toEqual(['p0', 'p1-cond', 'p2 + p3']);
    const rec6Skip = new FrameRecorder();
    const begin6Skip = vi.spyOn(rec6Skip, 'beginRenderPass');
    c6.record(rec6Skip, { runMiddle: false });
    expect(begin6Skip).toHaveBeenCalledTimes(2);
    const rec6Run = new FrameRecorder();
    const begin6Run = vi.spyOn(rec6Run, 'beginRenderPass');
    c6.record(rec6Run, { runMiddle: true });
    expect(begin6Run).toHaveBeenCalledTimes(3);
  });

  it.each([
    'compositor',
    'texture',
    undefined,
  ] as const)('presents a native HUD exactly once for route %s', (nativeUi) => {
    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const surface = builder.importSurface('surface', { format: 'rgba8unorm' }).unwrap();
    const depth = builder.createTexture('depth', { format: 'depth32float' }).unwrap();
    addDebugAndUiOverlayPasses(
      builder,
      { hasDebugLines: false, hasUiOverlay: true, nativeUi },
      surface,
      depth,
      surface,
    ).unwrap();
    const graph = builder
      .compile({ surfaceSize: { width: 64, height: 64 } })
      .unwrap()
      .inspect();
    const expected =
      nativeUi === 'compositor'
        ? ['screen-native-ui']
        : nativeUi === 'texture'
          ? ['screen-native-ui', 'screen-ui-composite']
          : ['screen-ui-composite'];
    expect(graph.passes.map((pass) => pass.name)).toEqual(expected);
    if (nativeUi === 'texture')
      expect(graph.dependencies).toContainEqual({
        kind: 'RAW',
        resource: 'native-ui-output',
        fromPass: 'screen-native-ui',
        toPass: 'screen-ui-composite',
      });
  });

  it('tracks both native UI accesses and rejects a backdrop that aliases its output', () => {
    const builder = new KernelRenderGraphBuilder<undefined>();
    const format = { format: 'rgba8unorm' } as const;
    const backdrop = builder.createTexture('scene', format).unwrap();
    const ui = builder.importTexture('ui', format, () => 1 as never).unwrap();
    expect(builder.addNativeUiPass('alias', { backdrop: ui, output: ui }).ok).toBe(false);
    expect(builder.addNativeUiPass('transient', { backdrop: ui, output: backdrop }).ok).toBe(false);
    builder
      .addRasterPass('draw-scene', {
        colorAttachments: [{ target: backdrop, loadOp: 'clear' }],
        encode() {},
      })
      .unwrap();
    builder.addNativeUiPass('draw-ui', { backdrop, output: ui }).unwrap();
    builder
      .addRasterPass('composite', {
        colorAttachments: [{ target: backdrop, loadOp: 'load' }],
        reads: [ui],
        encode() {},
      })
      .unwrap();
    const { dependencies } = builder
      .compile({ surfaceSize: { width: 64, height: 64 } })
      .unwrap()
      .inspect();
    expect(dependencies).toEqual(
      expect.arrayContaining([
        { kind: 'RAW', resource: 'scene', fromPass: 'draw-scene', toPass: 'draw-ui' },
        { kind: 'RAW', resource: 'ui', fromPass: 'draw-ui', toPass: 'composite' },
      ]),
    );
  });

  it('tracks fused low-res 3D background reads and emits 4-word CMD_RASTER_NATIVE_UI', () => {
    const builder = new KernelRenderGraphBuilder<undefined>();
    const format = { format: 'rgba8unorm' } as const;
    const lowResScene = builder.createTexture('low-res-3d', format).unwrap();
    const swapchain = builder.importTexture('swapchain', format, () => 0 as never).unwrap();
    const ui = builder.importTexture('ui', format, () => 1 as never).unwrap();
    expect(
      builder.addNativeUiPass('bad-bg-alias', {
        backdrop: swapchain,
        output: ui,
        background: swapchain,
      }).ok,
    ).toBe(false);
    builder
      .addRasterPass('draw-3d', {
        colorAttachments: [{ target: lowResScene, loadOp: 'clear' }],
        encode() {},
      })
      .unwrap();
    let synced = false;
    builder
      .addNativeUiPass('fused-ui', {
        backdrop: swapchain,
        output: ui,
        background: lowResScene,
        when: () => {
          synced = true;
          return true;
        },
      })
      .unwrap();
    const compiled = builder.compile({ surfaceSize: { width: 128, height: 128 } }).unwrap();
    const { dependencies } = compiled.inspect();
    expect(dependencies).toEqual(
      expect.arrayContaining([
        { kind: 'RAW', resource: 'low-res-3d', fromPass: 'draw-3d', toPass: 'fused-ui' },
      ]),
    );
    const rec = new FrameRecorder();
    const uiSpy = vi.spyOn(rec, 'rasterNativeUi');
    compiled.record(rec, undefined);
    expect(synced).toBe(true);
    expect(uiSpy).toHaveBeenCalledTimes(1);
    expect(uiSpy.mock.calls[0]?.[2]).toBeDefined();
  });

  const runNative = isNativeRenderKernelAvailable() ? it : it.skip;
  runNative(
    'executes a 5-pass Shadow + 2-MRT + MipGen + Custom KernelRenderFeature + Readback pipeline on Native wgpu (Metal/DX12/Vulkan) and matches Dawn WebGPU pixels',
    async () => {
      const { pipeline, feature } = createUnifiedMultiPassPipeline();
      const compiled = compileKernelRenderPipeline(pipeline, [feature], {
        surfaceSize: { width: 64, height: 64 },
      }).unwrap();
      const info = compiled.inspect();
      expect(info.installedFeatures).toEqual([
        { name: 'user-tint-mip-composite', stage: 'before-present' },
      ]);
      expect(info.passes.map((p) => p.name)).toEqual([
        'shadow-depth-pass',
        'mrt-scene-pass',
        'hdr-mipgen',
        'feature-tint-composite',
        'final-readback',
      ]);

      // --- 1. Native Rust wgpu OS render thread (macOS Metal / Windows DX12 or Vulkan) ---
      const nativeKernel = createNativeRenderKernel({ maxInFlight: 2 }).unwrap();
      let nativePixels: Uint8Array;
      try {
        const assets = registerSharedTestAssets(nativeKernel.assets);
        const receipt = compiled
          .execute(nativeKernel as RenderKernelExecutionTarget, {
            ...assets,
            tintRgb: [1.0, 0.5, 0.75],
            readbackTicketId: 42,
          })
          .unwrap();
        expect(receipt.status).toBe('ready');
        expect(receipt.submittedPassCount).toBeGreaterThanOrEqual(3);

        const rb = (await nativeKernel.readbackTicket(42)).unwrap();
        expect(rb.width).toBe(64);
        expect(rb.height).toBe(64);
        expect(rb.format).toBe('rgba8unorm');
        nativePixels = rb.pixels;

        // Expected center pixel:
        // albedo=[0.6,0.8,0.4] * shadow_ok(1.0) -> hdr_mip1=[0.6,0.8,0.4]
        // meta=[0.5,0.25], tint=[1.0,0.5,0.75]
        // R = 0.6*1.0 + 0.5*0.2 = 0.70 -> ~178
        // G = 0.8*0.5 + 0.25*0.2 = 0.45 -> ~115
        // B = 0.4*0.75 = 0.30 -> ~76
        const center = (32 * 64 + 32) * 4;
        expect(nativePixels[center]).toBeGreaterThan(165);
        expect(nativePixels[center]).toBeLessThan(192);
        expect(nativePixels[center + 1]).toBeGreaterThan(102);
        expect(nativePixels[center + 1]).toBeLessThan(128);
        expect(nativePixels[center + 2]).toBeGreaterThan(64);
        expect(nativePixels[center + 2]).toBeLessThan(90);
        expect(nativePixels[center + 3]).toBe(255);

        // Execute a second frame with a different dynamic tint to prove zero-recompilation reuse!
        compiled
          .execute(nativeKernel as RenderKernelExecutionTarget, {
            ...assets,
            tintRgb: [0.2, 1.0, 0.5],
            readbackTicketId: 43,
          })
          .unwrap();
        const rb2 = (await nativeKernel.readbackTicket(43)).unwrap();
        // R = 0.6*0.2 + 0.1 = 0.22 (~56), G = 0.8*1.0 + 0.05 = 0.85 (~217)
        expect(rb2.pixels[center]).toBeLessThan(70);
        expect(rb2.pixels[center + 1]).toBeGreaterThan(200);
      } finally {
        nativeKernel.dispose();
      }

      // --- 2. Optional Dawn WebGPU cross-backend parity check using the EXACT same compiled graph ---
      let wasmKernel: WasmWgpuRenderKernel | undefined;
      try {
        if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
          const dawn = await import('upstream-webgpu');
          Object.defineProperty(globalThis, 'navigator', {
            value: { gpu: dawn.create([]) },
            configurable: true,
            writable: true,
          });
        }
        wasmKernel = await createOwnedHeadlessKernel();
      } catch {
        // Dawn is optional for this native-only test.
      }

      if (wasmKernel !== undefined) {
        try {
          const assets = registerSharedTestAssets(wasmKernel.assets);
          compiled
            .execute(wasmKernel, {
              ...assets,
              tintRgb: [1.0, 0.5, 0.75],
              readbackTicketId: 99,
            })
            .unwrap();
          expect(wasmKernel.readbackTicket).toBeDefined();
          const dawnRb = (
            await (wasmKernel.readbackTicket as NonNullable<typeof wasmKernel.readbackTicket>)(99)
          ).unwrap();
          expect(dawnRb.width).toBe(64);
          expect(dawnRb.height).toBe(64);
          let maxDiff = 0;
          for (let i = 0; i < nativePixels.length; i++) {
            const diff = Math.abs((nativePixels[i] as number) - (dawnRb.pixels[i] as number));
            if (diff > maxDiff) maxDiff = diff;
          }
          expect(maxDiff).toBeLessThanOrEqual(2);
        } finally {
          wasmKernel.dispose();
        }
      }
    },
  );

  it('keeps DebugDrawKernelFeature when() pure and skips empty frames without draining bound sources', () => {
    const assets: KernelAssetApi = {
      registerShaderProgram: () => ok(1 as ShaderProgramId),
      createBuffer: () => ok(1 as never),
      writeBuffer() {},
      destroyBuffer() {},
    } as unknown as KernelAssetApi;

    let pending = false;
    let takeCalls = 0;
    const packed = new Uint8Array(32);
    const dbg = createDebugDrawKernelFeature(assets, {
      source: {
        hasPending: () => pending,
        take() {
          takeCalls++;
          if (!pending) return null;
          pending = false;
          return { bytes: packed, vertexCount: 2 };
        },
      },
    }).unwrap();

    let capturedPassName: string | undefined;
    let capturedWhen: ((frame: unknown) => boolean) | undefined;
    let capturedPrepare: ((frame: unknown, res: unknown) => void) | undefined;
    const fakeBuilder = {
      addRasterPass(
        name: string,
        desc: { when?: (f: unknown) => boolean; prepare?: (f: unknown, r: unknown) => void },
      ) {
        capturedPassName = name;
        capturedWhen = desc.when;
        capturedPrepare = desc.prepare;
        return ok(undefined);
      },
    };
    const installed = dbg.feature.install(
      fakeBuilder as never,
      {
        sceneColor: {} as never,
        sceneDepth: {} as never,
      } as never,
    );
    expect(installed.ok).toBe(true);
    expect(dbg.feature.name).toBe('kernel.debug-draw');
    expect(capturedPassName).toBe('debug-overlay');
    expect(capturedWhen).toBeDefined();
    expect(capturedPrepare).toBeDefined();

    // Empty source skips the pass without calling take().
    expect(capturedWhen?.({})).toBe(false);
    expect(takeCalls).toBe(0);

    // Repeated when() checks never consume the staged batch.
    pending = true;
    expect(capturedWhen?.({})).toBe(true);
    expect(capturedWhen?.({})).toBe(true);
    expect(takeCalls).toBe(0);

    // prepare() consumes the batch once.
    const frame = { camera: { viewProj: new Float32Array(16), exposure: 1 } };
    const res = {
      writeUniform: () => ({ offset: 0, length: 80 }),
      beginBindingSet: () => ({ bindUniformSlice: () => ({ finish: () => 1 }) }),
    };
    capturedPrepare?.(frame, res);
    expect(takeCalls).toBe(1);
    expect(dbg.vertexCount).toBe(2);
    expect(capturedWhen?.({})).toBe(true);
    dbg.dispose();
  });
});
