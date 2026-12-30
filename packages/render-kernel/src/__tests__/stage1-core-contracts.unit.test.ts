import { SURFACE_HOST_WGSL } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import {
  compileSurfaceWgslModule,
  Float32SlabTable,
  INVALID_SLAB_SLOT,
  MAT4_FLOATS,
  RENDER_PATH_ORDER,
  RenderPathComposer,
  type RenderPathPassRecord,
  SceneSlabSet,
} from '../index.js';

describe('Stage 1 universal core contracts', () => {
  it('Float32SlabTable preserves subarray stability across chunk growth and recycles slots', () => {
    const table = new Float32SlabTable(MAT4_FLOATS);
    expect(table.slotsPerChunk).toBe(2048);

    const slot0 = table.alloc();
    const view0 = table.view(slot0);
    view0[12] = 77.5;
    const chunk0 = table.chunk(0);

    for (let i = 1; i < 2500; i += 1) {
      const s = table.alloc();
      table.view(s)[12] = i;
    }
    expect(table.chunkCount).toBe(2);
    // Chunk 0 never relocated; view0 still aliases chunk 0 directly.
    expect(table.chunk(0)).toBe(chunk0);
    expect(view0[12]).toBe(77.5);
    expect(table.count).toBe(2500);

    expect(table.free(42)).toBe(true);
    expect(table.isAlive(42)).toBe(false);
    const reused = table.alloc();
    expect(reused).toBe(42);
    expect(table.count).toBe(2500);
  });

  it('SceneSlabSet propagates multi-level hierarchy TRS and flushes only dirty bound objects', () => {
    const slabs = new SceneSlabSet();
    const parent = slabs.allocTransformSlot(0, INVALID_SLAB_SLOT);
    const child = slabs.allocTransformSlot(101, parent);
    const untouched = slabs.allocTransformSlot(102, INVALID_SLAB_SLOT);

    slabs.setLocalTrs(parent, 10, 20, 30, 0, 0, 0, 1, 2, 2, 2);
    slabs.setLocalTrs(child, 3, 4, 5);
    slabs.localTransforms.clearDirty(untouched);
    slabs.globalTransforms.clearDirty(untouched);

    const updated = slabs.propagateHierarchy();
    expect(updated).toBe(2);

    const cw = slabs.globalTransforms.view(child);
    expect(cw[12]).toBeCloseTo(16, 5);
    expect(cw[13]).toBeCloseTo(28, 5);
    expect(cw[14]).toBeCloseTo(40, 5);
    expect(cw[0]).toBeCloseTo(2, 5);

    const flushedIds: number[] = [];
    const flushedX: number[] = [];
    const n = slabs.flushDirtyGlobals({
      setTransforms(ids, mats, count) {
        for (let i = 0; i < count; i += 1) {
          flushedIds.push(ids[i]);
          flushedX.push(mats[i * 16 + 12]);
        }
      },
    });
    // Only bound object 101 flushed (parent has objectId=0, untouched was clean).
    expect(n).toBe(1);
    expect(flushedIds).toEqual([101]);
    expect(flushedX[0]).toBeCloseTo(16, 5);

    // Subsequent frame with no dirty writes does 0 work.
    expect(slabs.propagateHierarchy()).toBe(0);
    expect(slabs.flushDirtyGlobals({ setTransforms() {} })).toBe(0);
  });

  it('compileSurfaceWgslModule links eval_surface() into canonical surface-host.wgsl deterministically', () => {
    const desc = {
      key: 'test-pbr-custom',
      evalSurfaceWgsl: `fn eval_surface(in_v: SurfaceVertexInput) -> SurfaceOutput {
  var s = default_surface_output(in_v);
  s.base_color = vec3<f32>(0.8, 0.2, 0.1);
  return s;
}`,
      uniforms: [
        { name: 'uTint', kind: 'vec4' as const, byteOffset: 0, dynamic: true },
        { name: 'uRoughness', kind: 'f32' as const, byteOffset: 16, dynamic: false },
      ],
      textures: [{ name: 'uAlbedo', textureBinding: 1, samplerBinding: 2 }],
    };
    const a = compileSurfaceWgslModule(SURFACE_HOST_WGSL, desc);
    const b = compileSurfaceWgslModule(SURFACE_HOST_WGSL, desc);
    expect(a.cacheKey).toBe(b.cacheKey);
    expect(a.wgsl).toContain('fn eval_surface(in_v: SurfaceVertexInput)');
    expect(a.wgsl).toContain('fn shade_surface_direct_ldr(');
    expect(a.uniformByteLength).toBe(32); // 20B aligned to 16B
    expect(a.dynamicUniformIndices).toEqual([0]);
  });

  it('RenderPathComposer orders features deterministically and skips disabled features with zero setup calls', () => {
    const passes: RenderPathPassRecord[] = [];
    const composer = new RenderPathComposer('mobile-1pass-forward');
    let waterSetupCalls = 0;

    composer
      .register({
        id: 'native-ui',
        order: RENDER_PATH_ORDER.UI_COMPOSITE,
        setup(ctx) {
          ctx.graph.addPass({
            id: 'vello-ui-fused',
            featureId: 'native-ui',
            reads: ['sceneColor'],
            writes: ['uiTarget'],
          });
        },
      })
      .register({
        id: 'forward-direct',
        order: RENDER_PATH_ORDER.OPAQUE,
        setup(ctx) {
          ctx.graph.addPass({
            id: 'standard-forward-direct',
            featureId: 'forward-direct',
            reads: [],
            writes: ['sceneColor', 'sceneDepth'],
          });
        },
      })
      .register({
        id: 'water-opt-in',
        order: RENDER_PATH_ORDER.TRANSPARENT,
        isEnabled: () => false,
        setup() {
          waterSetupCalls += 1;
        },
      });

    const active = composer.recordFrame({
      pipelineKind: 'mobile-1pass-forward',
      width: 1280,
      height: 720,
      frameIndex: 1,
      elapsedSeconds: 0.016,
      resources: {},
      graph: {
        addPass(p) {
          passes.push(p);
        },
      },
    });
    expect(active).toBe(2);
    expect(waterSetupCalls).toBe(0);
    expect(passes.map((p) => p.id)).toEqual(['standard-forward-direct', 'vello-ui-fused']);
  });
});
