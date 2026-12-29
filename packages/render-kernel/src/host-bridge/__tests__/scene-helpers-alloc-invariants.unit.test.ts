import { describe, expect, it } from 'vitest';
import { KernelRowIdAllocator } from '../row-id-allocator.js';
import { appendBridgeSubmeshUpserts } from '../scene-helpers.js';
import { resolveKernelCapabilities } from '../viewport-output.js';

describe('scene-helpers and viewport-output allocation-free invariants', () => {
  it('writes exact skin and rayTracingFarField fields without stray undefined properties', () => {
    const rowIds = new KernelRowIdAllocator();
    const worldMatrix = new Float32Array(16);
    worldMatrix[0] = worldMatrix[5] = worldMatrix[10] = worldMatrix[15] = 1;
    const upserts: Record<string, unknown>[] = [];

    const emitted = appendBridgeSubmeshUpserts({
      rowIds,
      eNum: 7,
      effMesh: 1,
      matKeys: [2],
      worldMatrix,
      cpuInst: undefined,
      nextChunks: 1,
      skin: { skinSlot: 4, skinKey: 'sk:a', useEntityWorld: false, skinInLocalSpace: true },
      castShadow: true,
      receiveShadow: true,
      frustumCulled: true,
      rayTracingFarField: true,
      hasGpuOverride: false,
      renderLayers: 1,
      lightingChannels: undefined,
      tint: undefined,
      layerValue: 0,
      upserts: upserts as never,
    });
    expect(emitted).toBe(1);
    expect(upserts[0]?.skinSlot).toBe(4);
    expect(upserts[0]?.skinKey).toBe('sk:a');
    expect(upserts[0]?.skinInLocalSpace).toBe(true);
    expect(upserts[0]?.rayTracingFarField).toBe(true);

    const rigid: Record<string, unknown>[] = [];
    appendBridgeSubmeshUpserts({
      rowIds,
      eNum: 8,
      effMesh: 1,
      matKeys: [2],
      worldMatrix,
      cpuInst: undefined,
      nextChunks: 1,
      skin: { skinSlot: 0, useEntityWorld: false, skinInLocalSpace: false },
      castShadow: true,
      receiveShadow: true,
      frustumCulled: true,
      rayTracingFarField: false,
      hasGpuOverride: false,
      renderLayers: 1,
      lightingChannels: undefined,
      tint: undefined,
      layerValue: 0,
      upserts: rigid as never,
    });
    expect('skinSlot' in (rigid[0] ?? {})).toBe(false);
    expect('skinKey' in (rigid[0] ?? {})).toBe(false);
    expect('skinInLocalSpace' in (rigid[0] ?? {})).toBe(false);
    expect('rayTracingFarField' in (rigid[0] ?? {})).toBe(false);
  });

  it('resolves kernel capability flags from functions, booleans, and fallbacks with owned output', () => {
    const kernel = {
      backendKind: 'rust-wgpu-native',
      supportsHdrColorTargets: true,
      supportsDepth32FloatStencil8: () => true,
      supportsRg11b10ufloatRenderable: () => false,
      supportsSceneAccel: () => true,
      supportsIndirectFirstInstance: true,
      supportsRgba16FloatStorageLoad: () => true,
      supportsRg16FloatStorageLoad: false,
      supportsR16FloatStorageLoad: () => false,
      deviceLimits: () => ({ maxBlasGeometryCount: 5, maxColorAttachments: 6 }),
      timestampPeriodNanoseconds: () => 1,
      float32Filterable: true,
    };
    const renderer = {
      supportsScene4Bgl: true,
      supportsCompute: true,
      supportsForwardExtras: true,
      supportsExtendedLighting: true,
    };
    const a = resolveKernelCapabilities(kernel as never, renderer, 'rgba16float');
    const b = resolveKernelCapabilities(kernel as never, renderer, 'rgba16float');
    expect(a).not.toBe(b);
    expect(a.rhiCaps).not.toBe(b.rhiCaps);
    expect(a.backendKind).toBe('wgpu-native');
    expect(a.supportsHdrColorTargets).toBe(true);
    expect(a.supportsDepth32FloatStencil8).toBe(true);
    expect(a.supportsRg11b10ufloatRenderable).toBe(false);
    expect(a.rhiCaps.firstInstanceIndirect).toBe(true);
    expect(a.rhiCaps.rgba16floatStorageLoad).toBe(true);
    expect(a.rhiCaps.rg16floatStorageLoad).toBe(false);
    expect(a.rhiCaps.r16floatStorageLoad).toBe(false);
    expect(a.rhiCaps.rayQuery).toMatchObject({ supported: true, maxBlasGeometryCount: 5 });
    expect(a.rhiCaps.maxColorAttachments).toBe(6);
  });
});
