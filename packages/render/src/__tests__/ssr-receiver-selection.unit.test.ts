import { describe, expect, it } from 'vitest';
import { admitSsrSpatial } from '../ssr/admission';
import { estimateSsrSpatialMemory } from '../ssr/resources';
import { ssrGBufferConstants, ssrShaderGBufferMismatch } from '../ssr/shader-layout';

const FULL_CAPS = {
  compute: true,
  storageTexture: true,
  rgba16floatRenderable: true,
  r32floatSampledStorage: true,
} as const;

describe('SSR spatial receiver admission and GBuffer layout contract', () => {
  it('admits deferred SSR with compute + previous-frame temporal + reflection fallback', () => {
    const res = admitSsrSpatial({
      camera: {
        projection: 'perspective',
        near: 0.1,
        far: 100,
        screenSpaceReflection: { maxDistance: 30, thickness: 0.15, maxRoughness: 0.55 },
      },
      environment: {
        lane: 'deferred',
        m0: { status: 'admitted' },
        sceneInputs: true,
        temporal: true,
        reflectionFallback: true,
        capabilities: FULL_CAPS,
      },
    });
    expect(res.status).toBe('admitted');
  });

  it('admits inline forward SSR over opaque depth and previous-frame history', () => {
    const res = admitSsrSpatial({
      camera: {
        projection: 'perspective',
        near: 0.1,
        far: 100,
        screenSpaceReflection: { maxDistance: 24, thickness: 0.1, maxRoughness: 0.5 },
      },
      environment: {
        lane: 'forward',
        inline: true,
        m0: { status: 'admitted' },
        sceneInputs: true,
        temporal: true,
        reflectionFallback: true,
        capabilities: FULL_CAPS,
      },
    });
    expect(res.status).toBe('admitted');
  });

  it('checks GBuffer V2 vs compact GBuffer shader layout constants', () => {
    expect(
      ssrShaderGBufferMismatch(
        {
          trace: 'ssr-trace',
          compose: 'ssr-compose',
          gbuffer: 'standard-gbuffer/2',
        } as never,
        { gbufferV2: true },
      ),
    ).toBeUndefined();

    expect(
      ssrShaderGBufferMismatch(
        {
          trace: 'ssr-trace',
          compose: 'ssr-compose',
        } as never,
        { gbufferV2: true },
      ),
    ).toEqual({ expected: 'standard-gbuffer/2', actual: 'missing' });

    expect(ssrGBufferConstants({ gbufferV2: true })).toBeDefined();
    expect(ssrGBufferConstants({})).toBeUndefined();
  });

  it('bounds half-res spatial SSR memory well within budget at 4K', () => {
    const full = estimateSsrSpatialMemory({ width: 3840, height: 2160 }, { resolutionScale: 1 });
    const half = estimateSsrSpatialMemory({ width: 3840, height: 2160 }, { resolutionScale: 0.5 });
    expect(full.withinBudget).toBe(true);
    expect(half.withinBudget).toBe(true);
    expect(half.traceBytes).toBeLessThan(full.traceBytes);
    expect(half.ssrOwnedBytes).toBeLessThan(full.ssrOwnedBytes);
  });
});
