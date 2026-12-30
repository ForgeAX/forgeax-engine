import { assert, describe, expect, it } from 'vitest';
import type {
  KernelAssetApi,
  KernelGraphComputeEncoder,
  KernelGraphFrameResources,
  KernelGraphTextureRef,
} from '../../kernel-interfaces.js';
import type { KernelStandardPipelineFrame } from '../../types.js';
import type { ClusterLodPreparedViewPlan } from '../cluster-lod-controller.js';
import { ClusterLodHzb, canOcclude, clusterDepthLayout } from '../cluster-lod-hzb.js';
import { CLUSTER_DEPTH_PARTITION } from '../cluster-lod-hzb-wgsl.js';

function fixture(limit = 64 * 1024 * 1024) {
  const programs = new Map<number, string>();
  const assets = {
    registerShaderProgram({ computeEntryPoint }: { computeEntryPoint: string }) {
      const value = programs.size + 1;
      programs.set(value, computeEntryPoint);
      return { ok: true, value };
    },
    createBuffer: () => ({ ok: true, value: 99 }),
    destroyBuffer() {},
  } as unknown as KernelAssetApi;
  const depth = new ClusterLodHzb(assets, limit);
  const uniforms: Uint32Array[] = [];
  const resources = {
    writeUniform(data: Uint32Array) {
      uniforms.push(data.slice());
      return { offset: 0, length: data.byteLength };
    },
    beginBindingSet: () => ({ bindUniformSlice() {}, bindBuffer() {}, finish: () => 1 }),
    bindTexture() {},
  } as unknown as KernelGraphFrameResources;
  const events: string[] = [];
  const pass = {
    dispatch(shader: number) {
      events.push(programs.get(shader) ?? 'finalize');
    },
  } as unknown as KernelGraphComputeEncoder;
  const batches = [11, 12].map((drawPairsBuffer) => ({
    drawPairsBuffer,
    batchSize: 1,
    batchUniformBytes: new Uint32Array(16),
    asset: { sectionCount: 1 },
    hierarchyTraverse: { visibleRecordStride: 32 },
  }));
  const draws = batches.map((b, i) => ({
    drawPairBuffer: b.drawPairsBuffer,
    selectedDrawByteOffset: 0,
    objectId: i + 1,
  }));
  const plan = {
    active: true,
    draws,
    dispatches: batches,
    finishShaderId: 42,
  } as unknown as ClusterLodPreparedViewPlan;
  const viewProj = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  const camera = { viewProj, viewHistoryKey: 'a', historyVersion: 0 };
  const frame = { width: 3840, height: 2160, renderScale: 0.5, camera, clusterLodMainPlan: plan };
  function prepare(ids = [1, 2], valid = true) {
    events.length = uniforms.length = 0;
    depth.beginFrame();
    depth.prepare(
      frame as unknown as KernelStandardPipelineFrame,
      resources,
      1 as unknown as KernelGraphTextureRef,
      valid,
      ids.map((objectId) => ({ item: { objectId } })),
    );
    return depth.testing;
  }
  function submit() {
    if (depth.ready) depth.publish(pass);
    depth.commit();
  }
  return { depth, camera, frame, draws, batches, plan, pass, uniforms, events, prepare, submit };
}

describe('submitted cluster depth', () => {
  it('seeds once and retests a turn with the current jittered projection before finalizing', () => {
    const f = fixture();
    expect(f.prepare()).toBe(false);
    expect(f.depth.bufferBytes).toBe(2765208);
    f.submit();
    f.camera.viewProj[0] = -1;
    f.camera.viewProj[10] = -1;
    f.camera.viewProj[8] = 1 / 1920;
    expect(f.prepare([1])).toBe(true);
    const configs = f.uniforms.filter((u) => u.length === 276);
    expect(configs.map((u) => Array.from(u.slice(16, 21)))).toEqual([
      [1920, 1080, 32, 0, 1],
      [1920, 1080, 32, 1, 1],
    ]);
    const matrices = configs.map((u) => new Float32Array(u.buffer));
    expect(matrices[0]?.[0]).toBe(1);
    expect(matrices[0]?.[8]).toBe(0);
    expect(matrices[1]?.[0]).toBe(-1);
    expect(matrices[1]?.[8]).toBe(Math.fround(1 / 1920));
    f.depth.main(f.pass);
    f.depth.post(f.pass);
    f.depth.restore(f.pass);
    expect(f.events).toEqual([
      'partitionCut',
      ...clusterDepthLayout(1920, 1080).levels.map(() => 'reduce'),
      'partitionCut',
      'finalize',
    ]);
    f.submit();
    f.camera.viewProj[0] = 1;
    expect(f.prepare()).toBe(true);
    const previous = f.uniforms.find((u) => u.length === 276);
    assert(previous);
    expect(new Float32Array(previous.buffer)[0]).toBe(-1);
  });
  it('does not borrow another submitted view even when its velocity history is warm', () => {
    const f = fixture();
    f.prepare();
    f.submit();
    f.camera.viewHistoryKey = 'b';
    expect(f.prepare()).toBe(false);
    f.submit();
    expect(f.prepare()).toBe(true);
    f.submit();
    f.camera.historyVersion++;
    expect(f.prepare()).toBe(false);
    f.submit();
    expect(f.prepare()).toBe(true);
  });
  it('invalidates missed submissions, temporal resets, skipped frames and resized depth', () => {
    const f = fixture();
    f.prepare();
    f.depth.publish(f.pass);
    expect(f.prepare()).toBe(false);
    f.submit();
    expect(f.prepare([1], false)).toBe(false);
    f.submit();
    expect(f.prepare()).toBe(true);
    f.submit();
    f.depth.beginFrame();
    expect(f.prepare()).toBe(false);
    f.submit();
    f.frame.renderScale = 1;
    expect(f.prepare()).toBe(false);
    expect(f.depth.bufferBytes).toBe(clusterDepthLayout(3840, 2160).bytes);
  });
  it('keeps moving rows on ordinary selection and still seeds the next frame', () => {
    const f = fixture();
    f.prepare();
    f.submit();
    expect(f.prepare([])).toBe(false);
    expect(f.depth.ready).toBe(true);
    f.submit();
    expect(f.prepare()).toBe(true);
  });
  it.each(['skipTemporal', 'viewport', 'scissor'])('cannot reuse depth across %s', (field) => {
    const f = fixture();
    f.prepare();
    f.submit();
    Object.assign(f.camera, {
      [field]: field === 'skipTemporal' ? true : { x: 0, y: 0, width: 960, height: 540 },
    });
    expect(f.prepare()).toBe(false);
    expect(f.depth.ready).toBe(false);
    f.submit();
    Object.assign(f.camera, { [field]: undefined });
    expect(f.prepare()).toBe(false);
    f.submit();
    expect(f.prepare()).toBe(true);
  });
  it('keeps original slot offsets when only the later batch contains static draws', () => {
    const f = fixture();
    f.prepare();
    f.submit();
    expect(f.prepare([2])).toBe(true);
    expect(f.depth.isCandidate(1)).toBe(false);
    expect(f.depth.isCandidate(2)).toBe(true);
    const configs = f.uniforms.filter((u) => u.length === 276);
    expect(configs.map((u) => u[20])).toEqual([1, 1]);
    f.depth.main(f.pass);
    f.depth.restore(f.pass);
    expect(f.events).toEqual(['partitionCut', 'finalize']);
    f.submit();
    expect(f.prepare([2], false)).toBe(false);
    expect(f.depth.isCandidate(2)).toBe(false);
  });
  it('falls back before any partition on insufficient storage or mismatched pairs', () => {
    const small = fixture(2765207);
    expect(small.prepare()).toBe(false);
    expect(small.depth.ready).toBe(false);
    expect(small.depth.bufferBytes).toBe(0);
    const f = fixture();
    f.prepare();
    f.submit();
    assert(f.draws[1]);
    f.draws[1].selectedDrawByteOffset = 40;
    expect(f.prepare()).toBe(false);
    f.depth.main(f.pass);
    f.depth.restore(f.pass);
    expect(f.events).toEqual([]);
    assert(f.batches[0]);
    f.batches[0].batchSize = 8193;
    expect(canOcclude(f.plan)).toBe(false);
  });
  it('uses unified cooperative index copy and culls offscreen overhang strictly on post pass', () => {
    expect(CLUSTER_DEPTH_PARTITION).toContain(
      'if (offscreen && (cfg.post & 1u) != 0u) { return true; }',
    );
    expect(CLUSTER_DEPTH_PARTITION).toContain('copies[ticket&63u]=vec3u(range,offset);');
    expect(CLUSTER_DEPTH_PARTITION).not.toContain('if(compact && !post)');
    expect(CLUSTER_DEPTH_PARTITION).not.toContain('for(var t=0u;t<range.y;t++)');
  });
});
