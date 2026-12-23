import { expect, it } from 'vitest';
import { BINDING_KIND_MESH_VB, BINDING_KIND_TEXTURE, FrameRecorder } from '../../command-stream.js';
import type { ClusterLodPreparedViewPlan } from '../cluster-lod-controller.js';
import { type ClusterRasterInput, planClusterRaster } from '../cluster-lod-fine-raster.js';
import {
  buildClusterRasterPrograms,
  type ClusterRasterRequest,
  classifyClusterRasterBounds,
  encodeClusterRasterBins,
  encodeClusterRasterSoftware,
  prepareClusterRaster,
} from '../cluster-lod-raster-pass.js';

const view = {
  width: 1920,
  height: 1080,
  projectionY: 2,
  far: 100,
  viewProj: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
  vertexStrideBytes: 12,
  firstVisible: 41,
  frontFace: 'ccw',
  twoSided: true,
  deviceGeneration: 2,
  softwareProgram: 27,
  output: 'visibility',
  textureAtomic64: true,
} as const;
const batch = {
  batchSize: 2,
  visibleRecordStride: 400,
  clusterCount: 400,
  sectionCount: 1,
  rasterBoundsBytes: new Uint8Array(400 * 28),
};
const compiled = { deviceGeneration: 2, program: 27, derivatives: 'none' } as const;
const request: ClusterRasterInput = { ...batch, ...view, compiled };

it('classifies an absent FXCL extension before a raster upload or any per-cluster decision', () => {
  const original = { clusterCount: batch.clusterCount };
  expect(classifyClusterRasterBounds(original)).toBe('hardware-missing-bounds');
  expect(classifyClusterRasterBounds({ ...original, rasterBoundsBytes: new Uint8Array() })).toBe(
    'hardware-invalid-bounds-size',
  );
  expect(classifyClusterRasterBounds(batch)).toBe('available');
  for (const clusterCount of [0, batch.clusterCount - 1, batch.clusterCount + 1]) {
    expect(classifyClusterRasterBounds({ ...batch, clusterCount })).toBe(
      'hardware-invalid-bounds-size',
    );
  }
});

it('keeps unsupported or unproven raster work on the original hardware route', () => {
  expect(planClusterRaster({ ...request, textureAtomic64: false })).toBeUndefined();
  expect(planClusterRaster({ ...request, rasterBoundsBytes: undefined })).toBeUndefined();
  expect(planClusterRaster({ ...request, sectionCount: 2 })).toBeUndefined();
  expect(planClusterRaster({ ...request, partitioned: true })).toBeUndefined();
  for (const info of [
    undefined,
    { ...compiled, derivatives: 'unknown' as const },
    { ...compiled, derivatives: 'used' as const },
    { ...compiled, program: 29 },
    { ...compiled, deviceGeneration: 1 },
  ]) {
    expect(planClusterRaster({ ...request, compiled: info })?.software).toBe(false);
  }
});

it('uses the active shader and device, viewport height and the independent 32 pixel split', () => {
  const plan = planClusterRaster(request);
  if (!plan) throw new Error('Expected a valid raster plan');
  expect(plan.software).toBe(true);
  expect(plan.binBytes).toBe(32 + 800 * 4);
  expect(plan.uniforms.byteLength).toBe(96);
  expect(new Float32Array(plan.uniforms.buffer)[20]).toBe(1080 / 32);
  expect(plan.uniforms[19]).toBe(3);
  expect(planClusterRaster({ ...request, vertexStrideBytes: 48 })?.uniforms[19]).toBe(12);
  expect(planClusterRaster({ ...request, textureAtomic64: false, output: 'depth' })?.software).toBe(
    true,
  );
});

it('rejects wraparound and over-budget inputs before buffer allocation', () => {
  for (const fields of [
    { width: 0 },
    { height: 3.5 },
    { projectionY: NaN },
    { far: 0 },
    { vertexStrideBytes: 9 },
    { firstVisible: 0xffffff - 799 },
    { batchSize: 65536 },
    { batchSize: 15000 },
    { visibleRecordStride: 401 },
    { rasterBoundsBytes: new Uint8Array(399 * 28) },
  ]) {
    expect(planClusterRaster({ ...request, ...fields })).toBeUndefined();
  }
  expect(planClusterRaster({ ...request, firstVisible: 0xffffff - 800 })?.uniforms[23]).toBe(
    0xffffff - 800,
  );
});

function cut(tables: Pick<ClusterRasterInput, 'clusterCount' | 'rasterBoundsBytes'> = batch) {
  const asset = {
    meshId: 42,
    sectionCount: 1,
    tables,
    groupsBuffer: 21,
    clustersBuffer: 22,
    sourceIndicesBuffer: 23,
  };
  const viewPlan = {
    active: true,
    draws: [0, 40].map((selectedDrawByteOffset) => ({
      meshId: 42,
      drawPairBuffer: 17,
      selectedDrawByteOffset,
      renderStateBits: 0,
      vertexStrideBytes: 12,
    })),
    dispatches: [
      {
        asset,
        batchSize: 2,
        drawPairsBuffer: 17,
        countersBuffer: 18,
        selectParamsBuffer: 19,
        hierarchyTraverse: { visibleRecordsBuffer: 20, visibleRecordStride: 400 },
      },
    ],
  } as unknown as ClusterLodPreparedViewPlan;
  const params = {
    ...view,
    device: { supportsTextureAtomic64: true },
    compiled,
    programs: { clear: 24, bin: 25, publish: 26, software: 27, hardware: 28 },
    bounds: { asset, buffer: 31 },
    scratch: { bin: 32, args: 33, binBytes: 3232 },
    target: { output: 'visibility', texture: 41 },
  } as unknown as ClusterRasterRequest;
  return { viewPlan, params };
}

it('preserves the selected and fallback draws when an asset has no usable raster table', () => {
  for (const rasterBoundsBytes of [undefined, batch.rasterBoundsBytes.subarray(1)]) {
    const { viewPlan, params } = cut({ clusterCount: batch.clusterCount, rasterBoundsBytes });
    const rec = new FrameRecorder();
    const before = structuredClone(viewPlan.draws);
    expect(prepareClusterRaster(rec, viewPlan, 0, 0, params)).toBeUndefined();
    expect(rec.commandWordLength).toBe(0);
    expect(rec.uniformDataSlice.length).toBe(0);
    expect(viewPlan.draws).toEqual(before);
  }
});

it('binds the selected record and original mesh to both writers, with no second ID store', () => {
  const { viewPlan, params } = cut();
  const rec = new FrameRecorder();
  const p = prepareClusterRaster(rec, viewPlan, 0, 0, params);
  if (!p) throw new Error('No bindings');
  expect(p.software).toBe(true);
  expect([p.x, p.y]).toEqual([7, 2]);
  const bindings = rec.commandSlice;
  expect(Array.from(bindings.slice(-6))).toEqual([
    (BINDING_KIND_MESH_VB << 16) | 5,
    42,
    0,
    (BINDING_KIND_TEXTURE << 16) | 6,
    41,
    0,
  ]);
  const programs = buildClusterRasterPrograms('visibility');
  for (const stage of [programs.hardware, programs.software]) {
    expect(stage.bindGroupLayouts?.[0]?.[6]?.storageTexture).toEqual({
      access: 'atomic',
      format: 'r64uint',
    });
    expect(stage.code).toContain('textureAtomicMax(');
  }
  encodeClusterRasterBins(rec, p);
  const end = rec.commandWordLength;
  encodeClusterRasterSoftware(rec, p);
  expect(Array.from(rec.commandSlice.slice(end + 1))).toEqual([27, p.raster, 33, 0]);
  const next = prepareClusterRaster(rec, viewPlan, 0, 0, { ...params, deviceGeneration: 3 });
  if (!next) throw new Error('Missing hardware path');
  const start = rec.commandWordLength;
  encodeClusterRasterSoftware(rec, next);
  expect(rec.commandWordLength).toBe(start);
});

it('declines a partition, a mismatched slot, stale tables and insufficient scratch before recording', () => {
  const { viewPlan, params } = cut();
  const rec = new FrameRecorder();
  expect(
    prepareClusterRaster(rec, { ...viewPlan, occlusion: {} as never }, 0, 0, params),
  ).toBeUndefined();
  expect(prepareClusterRaster(rec, viewPlan, 0, 1, params)).toBeUndefined();
  expect(
    prepareClusterRaster(rec, viewPlan, 0, 0, {
      ...params,
      bounds: { ...params.bounds, asset: { ...params.bounds.asset } },
    }),
  ).toBeUndefined();
  expect(
    prepareClusterRaster(rec, viewPlan, 0, 0, {
      ...params,
      scratch: { ...params.scratch, binBytes: 3231 },
    }),
  ).toBeUndefined();
  expect(prepareClusterRaster(rec, viewPlan, 0, 0, { ...params, device: {} })).toBeUndefined();
  const batchDispatch = viewPlan.dispatches[0];
  if (!batchDispatch) throw new Error('Missing dispatch');
  for (const scratch of [
    { ...params.scratch, bin: params.bounds.buffer },
    { ...params.scratch, args: batchDispatch.drawPairsBuffer },
    { ...params.scratch, binBytes: NaN },
  ]) {
    expect(prepareClusterRaster(rec, viewPlan, 0, 0, { ...params, scratch })).toBeUndefined();
  }
  expect(
    prepareClusterRaster(rec, viewPlan, 0, 0, {
      ...params,
      target: { output: 'depth', buffer: params.scratch.args, bytes: 1920 * 1080 * 4 },
    }),
  ).toBeUndefined();
  expect(rec.commandWordLength).toBe(0);
  expect(rec.uniformDataSlice.length).toBe(0);
});
