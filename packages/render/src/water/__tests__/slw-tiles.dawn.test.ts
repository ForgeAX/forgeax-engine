import {
  createKernelStandardPipeline,
  gpuTextureFormatToCode,
  type KernelRenderFeature,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { createOwnedHeadlessKernelWithDevice } from '../../kernel/__tests__/owned-kernel.fixture';
import { addWaterTileClassificationPasses, createWaterTileClassifierState } from '../slw-tiles';

const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

it('classifies 8x8 SingleLayerWater GBuffer tiles on Dawn GPU and emits exact indirect draw/dispatch args', async () => {
  const errors: string[] = [];
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
    validation: true,
    deviceCreated(device) {
      device.addEventListener('uncapturederror', (e) => errors.push(e.error.message));
    },
  });
  const state = createWaterTileClassifierState(kernel.assets);
  try {
    // 32x16 GBuffer -> 4x2 = 8 tiles (8x8 each). Mark only tiles (1,0) and (3,1) with ShadingModel ID 10.
    const width = 32;
    const height = 16;
    const gbufData = new Uint32Array(width * height);
    const slwMarker = 10 << 24;
    gbufData[2 * width + 10] = slwMarker; // tile (1, 0)
    gbufData[12 * width + 27] = slwMarker; // tile (3, 1)

    const gbufTexId = kernel.assets
      .createTexture(
        {
          format: gpuTextureFormatToCode('r32uint'),
          width,
          height,
          usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
          label: 'test-compact-gbuffer-b',
        },
        new Uint8Array(gbufData.buffer),
      )
      .unwrap();

    // Small 8x1 r32uint output texture that copies the 8 words of `water-tile-indirect` + first 2 tileList entries
    const probeTexId = kernel.assets
      .createTexture({
        format: gpuTextureFormatToCode('rgba32float'),
        width: 10,
        height: 1,
        usage: GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC | GPU_TEX_TEXTURE_BINDING,
        label: 'test-tile-probe',
      })
      .unwrap();
    const probeShader = kernel.assets
      .registerShaderProgram({
        code: `
@group(0) @binding(0) var<storage, read> indirect: array<u32, 8>;
@group(0) @binding(1) var<storage, read> tileList: array<u32>;
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(pos[vid], 0.0, 1.0);
}
@fragment fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let idx = u32(pos.x);
  if (idx < 8u) {
    return vec4<f32>(f32(indirect[idx]), 0.0, 0.0, 1.0);
  }
  let packed = tileList[idx - 8u];
  return vec4<f32>(f32(packed & 0xffffu), f32(packed >> 16u), 0.0, 1.0);
}
`,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba32float'],
        label: 'test-tile-probe-shader',
      })
      .unwrap();

    const builder = new KernelRenderGraphBuilder<undefined>();
    const gbufHandle = builder
      .importTexture('gbuffer-b', { format: 'r32uint', width, height }, () => gbufTexId)
      .unwrap();
    const tiles = addWaterTileClassificationPasses(builder, {
      state,
      width,
      height,
      compact: true,
      gbufferSource: gbufHandle,
    }).unwrap();
    const probeHandle = builder
      .importTexture(
        'tile-probe',
        { format: 'rgba32float', width: 10, height: 1 },
        () => probeTexId,
      )
      .unwrap();
    let probeBg = 0;
    builder
      .addRasterPass('probe-tile-results', {
        bufferReads: [tiles.indirect, tiles.tileList],
        colorAttachments: [
          { target: probeHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare: (_f, res) => {
          probeBg = Number(
            res
              .beginBindingSet()
              .bindBuffer(0, res.buffer(tiles.indirect))
              .bindBuffer(1, res.buffer(tiles.tileList))
              .finish(),
          );
        },
        encode: (pass) => {
          pass.drawFullscreen(probeShader, probeBg as never);
        },
      })
      .unwrap();
    builder
      .addReadbackPass('readback-tile-probe', {
        source: probeHandle,
        ticketId: 9101,
      })
      .unwrap();

    const compiled = builder.compile({ surfaceSize: { width, height } }).unwrap();
    compiled.execute(kernel, undefined).unwrap();
    const img = (await kernel.readbackTicket(9101)).unwrap();
    const f32 = new Float32Array(
      img.pixels.buffer,
      img.pixels.byteOffset,
      img.pixels.byteLength / 4,
    );
    // Indirect buffer layout: [dispatchX=2, dispatchY=1, dispatchZ=1, pad=0, drawVerts=6, drawInstances=2, firstV=0, firstI=0]
    expect(f32[0 * 4]).toBe(2);
    expect(f32[1 * 4]).toBe(1);
    expect(f32[2 * 4]).toBe(1);
    expect(f32[3 * 4]).toBe(0);
    expect(f32[4 * 4]).toBe(6);
    expect(f32[5 * 4]).toBe(2);
    expect(f32[6 * 4]).toBe(0);
    expect(f32[7 * 4]).toBe(0);
    // Classified tile coordinates (in either workgroup completion order): (1,0) and (3,1)
    const classified = [
      `${f32[8 * 4]},${f32[8 * 4 + 1]}`,
      `${f32[9 * 4]},${f32[9 * 4 + 1]}`,
    ].sort();
    expect(classified).toEqual(['1,0', '3,1']);
    state.trimRetired();
    expect(errors).toEqual([]);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    state.dispose();
    kernel.dispose();
    native.destroy();
  }
});

it('omits dead single-layer-medium-nearest-resolve pass and reverses SLW vs transparent order when underwater', () => {
  const mkWaterFeature = (): KernelRenderFeature<KernelStandardPipelineFrame> => ({
    name: 'test.water-slw',
    stage: 'before-medium',
    enabled: true,
    install(builder, targets) {
      return builder.addRasterPass('water-slw-marker', {
        colorAttachments: [
          { target: targets.currentColor ?? targets.sceneColor, loadOp: 'load', storeOp: 'store' },
        ],
        encode: () => {},
      }).ok
        ? ok(undefined)
        : ok(undefined);
    },
  });

  const baseTopology = {
    hdrFormat: 'rgba16float' as const,
    outputFormat: 'rgba8unorm' as const,
    depthFormat: 'depth32float' as const,
    supportsScene4Bgl: true,
    hasShadowLight: false,
    shadowAtlasDim: 1024,
    hasSkybox: false,
    hasTransparent: true,
    hasSingleLayerMedium: true,
    sampleCount: 4 as const,
    bloomEnabled: false,
    fxaaEnabled: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    hasReadback: false,
  };

  const aboveBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
  createKernelStandardPipeline({ ...baseTopology, waterUnderwater: false })
    .build(aboveBuilder, [mkWaterFeature()])
    .unwrap();
  const above = aboveBuilder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
  const aboveNames = above.inspect().passes.map((p) => p.name);
  expect(aboveNames).not.toContain('single-layer-medium-nearest-resolve');
  expect(aboveNames.indexOf('water-slw-marker')).toBeGreaterThanOrEqual(0);
  expect(aboveNames.indexOf('standard-forward-transparent')).toBeGreaterThanOrEqual(0);
  expect(aboveNames.indexOf('water-slw-marker')).toBeLessThan(
    aboveNames.indexOf('standard-forward-transparent'),
  );

  const underwaterBuilder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
  createKernelStandardPipeline({ ...baseTopology, waterUnderwater: true })
    .build(underwaterBuilder, [mkWaterFeature()])
    .unwrap();
  const underwater = underwaterBuilder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
  const underwaterNames = underwater.inspect().passes.map((p) => p.name);
  expect(underwaterNames).not.toContain('single-layer-medium-nearest-resolve');
  expect(underwaterNames.indexOf('standard-forward-transparent')).toBeGreaterThanOrEqual(0);
  expect(underwaterNames.indexOf('water-slw-marker')).toBeGreaterThanOrEqual(0);
  expect(underwaterNames.indexOf('standard-forward-transparent')).toBeLessThan(
    underwaterNames.indexOf('water-slw-marker'),
  );
});
