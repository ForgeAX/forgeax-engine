import { describe, expect, it } from 'vitest';
import {
  COLOR_DOMAIN_LINEAR_HDR,
  CULL_FLAG_COMPUTE_VISIBLE_BOUNDS,
  CULL_FLAG_CULL_LIGHTS,
  DELTA_FLAG_BASELINE,
  DRAW_FLAG_INSTANCING,
  type LightId,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  PASS_TAG_FORWARD_OPAQUE,
  PASS_TAG_FORWARD_TRANSPARENT,
  PASS_TAG_SHADOW_DEPTH,
  packPsoKeyInto,
  type RenderObjectId,
  SORT_BACK_TO_FRONT,
  SORT_MATERIAL_PSO,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../index.js';
import type { WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const IDENTITY_VP = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const SIMPLE_SHADER = `
@vertex
fn vs_main(@location(0) pos: vec3<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.2, 0.7, 0.9, 1.0);
}
`;

const FULLSCREEN_SHADER = `
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(pos[idx], 0.0, 1.0);
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.9, 0.4, 0.1, 1.0);
}
`;

function runReferenceScenario(kernel: WasmWgpuRenderKernel) {
  const vertices = new Float32Array([-0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.0, 0.5, 0.5]);
  const indices = new Uint16Array([0, 1, 2]);
  const mesh = kernel.assets
    .createMesh(
      { vertexLayoutId: 1, vertexCount: 3, indexCount: 3, isUint32Index: false, label: 'tri' },
      new Uint8Array(vertices.buffer),
      new Uint8Array(indices.buffer),
    )
    .unwrap();
  const shader = kernel.assets
    .registerShaderProgram({
      code: SIMPLE_SHADER,
      layoutFamilyId: 1,
      colorFormats: ['rgba16float'],
      label: 'pbr-basic',
    })
    .unwrap();
  const postShader = kernel.assets
    .registerShaderProgram({
      code: FULLSCREEN_SHADER,
      layoutFamilyId: 0,
      colorFormats: ['rgba8unorm'],
      label: 'tonemap',
    })
    .unwrap();
  const dynTex = kernel.assets
    .createDynamicTexture({
      width: 64,
      height: 64,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      label: 'canvas-0',
    })
    .unwrap();

  // Same-size Canvas updates must be in-place (false), resize triggers reallocation (true).
  const pixels64 = new Uint8Array(64 * 64 * 4);
  const pixels128 = new Uint8Array(128 * 128 * 4);
  const sameSize1 = kernel.assets.uploadDynamicTexture(dynTex, 1, 64, 64, pixels64).unwrap();
  const sameSize2 = kernel.assets.uploadDynamicTexture(dynTex, 2, 64, 64, pixels64).unwrap();
  const resized = kernel.assets.uploadDynamicTexture(dynTex, 3, 128, 128, pixels128).unwrap();

  const opaqueMat = kernel.assets
    .createMaterial(
      {
        shaderProgramId: shader,
        layoutFamilyId: 1,
        renderStateBits: 0x11,
        queue: 1000,
        dynamicTextureIds: [dynTex],
      },
      new Uint8Array(64),
    )
    .unwrap();
  const transMat = kernel.assets
    .createMaterial(
      { shaderProgramId: shader, layoutFamilyId: 1, renderStateBits: 0x22, queue: 3000 },
      new Uint8Array(64),
    )
    .unwrap();

  // Baseline FXK1 SceneDelta: 2 identical opaque inside, 1 culled outside, 2 transparent at distinct depths
  const delta = kernel.beginSceneDelta();
  delta
    .reset(1, 1, 0, DELTA_FLAG_BASELINE, 0.016, 0.016, 0.016, 0)
    .upsertObjects([
      {
        objectId: 10 as RenderObjectId,
        meshId: mesh,
        materialId: opaqueMat,
        queue: 1000,
        entityOrder: 1,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_FRUSTUM_CULLED,
        localBoundsMin: [-0.2, -0.2, -0.2],
        localBoundsMax: [0.2, 0.2, 0.2],
      },
      {
        objectId: 11 as RenderObjectId,
        meshId: mesh,
        materialId: opaqueMat,
        queue: 1000,
        entityOrder: 2,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_FRUSTUM_CULLED,
        localBoundsMin: [-0.2, -0.2, -0.2],
        localBoundsMax: [0.2, 0.2, 0.2],
      },
      {
        objectId: 12 as RenderObjectId,
        meshId: mesh,
        materialId: opaqueMat,
        queue: 1000,
        entityOrder: 3,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_FRUSTUM_CULLED,
        localBoundsMin: [-0.2, -0.2, -0.2],
        localBoundsMax: [0.2, 0.2, 0.2],
      },
      {
        objectId: 13 as RenderObjectId,
        meshId: mesh,
        materialId: transMat,
        queue: 3000,
        entityOrder: 4,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_TRANSPARENT | OBJ_FLAG_FRUSTUM_CULLED,
        localBoundsMin: [-0.1, -0.1, -0.1],
        localBoundsMax: [0.1, 0.1, 0.1],
      },
      {
        objectId: 14 as RenderObjectId,
        meshId: mesh,
        materialId: transMat,
        queue: 3000,
        entityOrder: 5,
        objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_TRANSPARENT | OBJ_FLAG_FRUSTUM_CULLED,
        localBoundsMin: [-0.1, -0.1, -0.1],
        localBoundsMax: [0.1, 0.1, 0.1],
      },
    ])
    .setTransforms(
      [10, 11, 12, 13, 14],
      new Float32Array([
        // 10: inside
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.0, 0.0, 0.4, 1,
        // 11: inside (folds with 10 via instancing!)
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.3, 0.0, 0.4, 1,
        // 12: outside frustum (x=50)
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 50.0, 0.0, 0.4, 1,
        // 13: transparent near
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.0, 0.0, 0.2, 1,
        // 14: transparent far
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.0, 0.0, 0.8, 1,
      ]),
    )
    .setLights([
      {
        lightId: 100 as LightId,
        kind: 0,
        castShadow: true,
        cascadeCount: 3,
        position: [0, 10, 0],
        intensity: 3.0,
        direction: [0, -1, 0],
        color: [1, 0.98, 0.92],
      },
    ]);
  const rev = kernel.commitSceneDelta(delta).unwrap();

  const rec = kernel.beginFrame(1, 1280, 800).unwrap();
  const cull = kernel
    .cull({
      viewProj: IDENTITY_VP,
      cameraPos: [0, 0, 0],
      flags: CULL_FLAG_CULL_LIGHTS | CULL_FLAG_COMPUTE_VISIBLE_BOUNDS,
    })
    .unwrap();

  // Pass 1: Shadow depth pass
  const shadowTex = rec.acquireTempTexture(
    TEXTURE_FORMAT_DEPTH32_FLOAT,
    1024,
    1024,
    1,
    1,
    1,
    0x14,
    COLOR_DOMAIN_LINEAR_HDR,
  );
  rec.beginRenderPass({
    labelId: 1,
    colorAttachments: [],
    depthAttachment: { texture: shadowTex, loadOp: 'clear', storeOp: 'store', clearDepth: 0.0 },
  });
  rec.drawRenderers({
    cullId: cull.cullId,
    passTag: PASS_TAG_SHADOW_DEPTH,
    queueMin: 0,
    queueMax: 2499,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags: DRAW_FLAG_INSTANCING,
    passAttachmentId: 1,
  });
  rec.endRenderPass();

  // Pass 2 & Pass 3: Opaque + Transparent on identical attachments (loadOp='load' merges passes!)
  const hdrTex = rec.acquireTempTexture(
    TEXTURE_FORMAT_RGBA16_FLOAT,
    0,
    0,
    1,
    1,
    1,
    0x14,
    COLOR_DOMAIN_LINEAR_HDR,
  );
  const depthTex = rec.acquireTempTexture(
    TEXTURE_FORMAT_DEPTH32_FLOAT,
    0,
    0,
    1,
    1,
    1,
    0x10,
    COLOR_DOMAIN_LINEAR_HDR,
  );
  rec.beginRenderPass({
    labelId: 2,
    colorAttachments: [{ texture: hdrTex, loadOp: 'clear', clearColor: [0, 0, 0, 1] }],
    depthAttachment: { texture: depthTex, loadOp: 'clear', clearDepth: 0.0 },
  });
  rec.drawRenderers({
    cullId: cull.cullId,
    passTag: PASS_TAG_FORWARD_OPAQUE,
    queueMin: 0,
    queueMax: 2499,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags: DRAW_FLAG_INSTANCING,
    passAttachmentId: 2,
  });
  rec.endRenderPass();

  rec.beginRenderPass({
    labelId: 3,
    colorAttachments: [{ texture: hdrTex, loadOp: 'load' }],
    depthAttachment: { texture: depthTex, loadOp: 'load' },
  });
  rec.drawRenderers({
    cullId: cull.cullId,
    passTag: PASS_TAG_FORWARD_TRANSPARENT,
    queueMin: 2500,
    queueMax: 5000,
    sortMode: SORT_BACK_TO_FRONT,
    drawFlags: 0,
    passAttachmentId: 2,
  });
  rec.endRenderPass();

  // Pass 4: Post fullscreen pass into final RGBA8 target
  const outTex = rec.acquireTempTexture(
    TEXTURE_FORMAT_RGBA8_UNORM,
    0,
    0,
    1,
    1,
    1,
    0x11,
    COLOR_DOMAIN_LINEAR_HDR,
  );
  const postBindings = rec.beginBindingSet().bindTexture(0, hdrTex).finish();
  rec.beginRenderPass({
    labelId: 4,
    colorAttachments: [{ texture: outTex, loadOp: 'clear', clearColor: [0, 0, 0, 1] }],
  });
  rec.drawFullscreen(postShader, postBindings);
  rec.endRenderPass();

  const receipt = kernel.submitFrame(rec).unwrap();
  return { sameSize1, sameSize2, resized, rev, cull, receipt };
}

describe('RenderKernel Rust WASM core determinism, safety, and hot-path contracts', () => {
  it('produces deterministic physical command streams, cull summaries, and receipts', async () => {
    const kernelA = await createOwnedHeadlessKernel();
    const kernelB = await createOwnedHeadlessKernel();

    try {
      const a = runReferenceScenario(kernelA);
      const b = runReferenceScenario(kernelB);

      expect(a.sameSize1).toBe(false);
      expect(a.sameSize2).toBe(false);
      expect(a.resized).toBe(true);
      expect(b.sameSize1).toBe(false);
      expect(b.sameSize2).toBe(false);
      expect(b.resized).toBe(true);

      expect(a.rev).toBe(1);
      expect(b.rev).toBe(1);
      expect(a.cull.candidateCount).toBe(5);
      expect(a.cull.visibleOpaqueCount).toBe(2);
      expect(a.cull.visibleTransparentCount).toBe(2);
      expect(a.cull.visibleLights.length).toBe(1);
      expect(b.cull).toEqual(a.cull);

      // Compatible opaque+transparent passes merge into one physical pass -> 3 total passes, 1 merged
      expect(a.receipt.submittedPassCount).toBe(3);
      expect(a.receipt.mergedPassCount).toBe(1);
      expect(b.receipt.submittedPassCount).toBe(a.receipt.submittedPassCount);
      expect(b.receipt.mergedPassCount).toBe(a.receipt.mergedPassCount);
      expect(b.receipt.submittedDrawCount).toBe(a.receipt.submittedDrawCount);
      expect(b.receipt.poolTextureCount).toBe(a.receipt.poolTextureCount);
      expect(Array.from(b.receipt.submittedBitmap)).toEqual(Array.from(a.receipt.submittedBitmap));
      expect(Array.from(b.receipt.resolvedPhysicalCommands)).toEqual(
        Array.from(a.receipt.resolvedPhysicalCommands),
      );
    } finally {
      kernelA.dispose();
      kernelB.dispose();
    }
  });

  it('rejects pass read/write conflicts, stale handles, and post-dispose calls cleanly', async () => {
    const kernel = await createOwnedHeadlessKernel();
    try {
      const dyn = kernel.assets
        .createDynamicTexture({ width: 16, height: 16, format: TEXTURE_FORMAT_RGBA8_UNORM })
        .unwrap();
      // Unchanged revision returns false without error.
      const px = new Uint8Array(16 * 16 * 4);
      expect(kernel.assets.uploadDynamicTexture(dyn, 1, 16, 16, px).unwrap()).toBe(false);
      expect(kernel.assets.uploadDynamicTexture(dyn, 1, 16, 16, px).unwrap()).toBe(false);

      expect(kernel.assets.destroyDynamicTexture(dyn).ok).toBe(true);
      const dup = kernel.assets.destroyDynamicTexture(dyn);
      expect(dup.ok).toBe(false);
      if (!dup.ok) expect(dup.error.code).toBe('kernel-handle-stale-generation');

      // writeBuffer distinguishes stale generation from invalid handle.
      const buf = kernel.assets.createBuffer({ size: 64, usage: 0x48 }).unwrap();
      expect(kernel.assets.writeBuffer(buf, 0, new Uint8Array(16)).ok).toBe(true);
      expect(kernel.assets.destroyBuffer(buf).ok).toBe(true);
      const staleWrite = kernel.assets.writeBuffer(buf, 0, new Uint8Array(16));
      expect(staleWrite.ok).toBe(false);
      if (!staleWrite.ok) expect(staleWrite.error.code).toBe('kernel-handle-stale-generation');

      const rec = kernel.beginFrame(1, 64, 64).unwrap();
      const rt = rec.acquireTempTexture(TEXTURE_FORMAT_RGBA8_UNORM, 64, 64, 1, 1, 1, 0x14);
      rec.beginRenderPass({ colorAttachments: [{ texture: rt }] });
      // Illegal: sampling the exact attachment currently being rendered to in the same pass!
      rec.beginBindingSet().bindTexture(0, rt).finish();
      rec.endRenderPass();
      const bad = kernel.submitFrame(rec);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.code).toBe('kernel-pass-resource-conflict');

      // Disposing mid-frame rejects subsequent operations with kernel-disposed.
      const midRec = kernel.beginFrame(2, 64, 64).unwrap();
      kernel.dispose();
      const afterSubmit = kernel.submitFrame(midRec);
      expect(afterSubmit.ok).toBe(false);
      if (!afterSubmit.ok) expect(afterSubmit.error.code).toBe('kernel-disposed');
      const afterTex = kernel.assets.createTexture({
        width: 4,
        height: 4,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
      });
      expect(afterTex.ok).toBe(false);
      if (!afterTex.ok) expect(afterTex.error.code).toBe('kernel-disposed');
      const afterCull = kernel.cull({ viewProj: IDENTITY_VP, cameraPos: [0, 0, 0] });
      expect(afterCull.ok).toBe(false);
      if (!afterCull.ok) expect(afterCull.error.code).toBe('kernel-disposed');
    } finally {
      kernel.dispose();
    }
  });

  it('packs 128-bit PsoKey deterministically', () => {
    const out = new Uint32Array(4);
    // The shader handle keeps its generation bits: 0x0110_0007 is slot 7, generation 17.
    packPsoKeyInto(out, 0, 0x0110_0007, 3, 2, 1, 4, 0x1234_5678, 0x00ab);
    expect(out[0]).toBe(((3 << 24) | (2 << 8) | 1) >>> 0);
    expect(out[1]).toBe(0x0110_0007);
    expect(out[2]).toBe(((0x5678 << 16) | 0x00ab) >>> 0);
    expect(out[3]).toBe(((4 << 16) | 0x1234) >>> 0);
  });
});
