import { describe, expect, it } from 'vitest';
import { deriveDeviceFeatureAdmission } from '../assembly/device-feature-admission.js';
import type { RhiAdapter } from './test-rhi-types.fixture';

function adapter(
  features: string[],
  limits?: Readonly<Record<string, number>>,
): Pick<RhiAdapter, 'features'> & Partial<Pick<RhiAdapter, 'limits'>> {
  return {
    features: new Set(features) as RhiAdapter['features'],
    ...(limits === undefined ? {} : { limits }),
  };
}

describe('shared device feature admission', () => {
  it.each([
    undefined,
    0,
    8,
    9,
    10,
    16,
    32,
  ])('preserves the adapter storage-stage capacity %s for late material publication', (limit) => {
    const admitted = deriveDeviceFeatureAdmission(
      adapter([], limit === undefined ? {} : { maxStorageBuffersPerShaderStage: limit }),
    );
    expect(admitted.requiredLimits?.maxStorageBuffersPerShaderStage).toBe(
      limit !== undefined && limit > 8 ? limit : undefined,
    );
  });
  it('admits available float32 HDR & depth32float-stencil8 features only when advertised by the adapter', () => {
    const full = deriveDeviceFeatureAdmission(
      adapter(
        [
          'depth32float-stencil8',
          'float32-filterable',
          'float32-blendable',
          'texture-formats-tier2',
        ],
        {
          maxComputeWorkgroupStorageSize: 65536,
        },
      ),
    );
    expect(full.requiredFeatures).toEqual([
      'depth32float-stencil8',
      'float32-filterable',
      'float32-blendable',
    ]);
    expect(full.requiredFeatures).not.toContain('texture-formats-tier2');
    expect(full.requiredLimits).toBeUndefined();
    const minimum = deriveDeviceFeatureAdmission(
      adapter([], { maxComputeWorkgroupStorageSize: 16384 }),
    );
    expect(minimum.requiredFeatures).toEqual([]);
    expect(minimum.requiredLimits).toBeUndefined();
    const partial = deriveDeviceFeatureAdmission(adapter(['float32-filterable']));
    expect(partial.requiredFeatures).toEqual(['float32-filterable']);
    expect(partial.requiredLimits).toBeUndefined();
  });
  it('admits visible-surface features only with the complete attachment capability', () => {
    const limits = { maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 52 };
    const admitted = deriveDeviceFeatureAdmission(adapter(['primitive-index'], limits));
    expect(admitted.requiredFeatures).toContain('primitive-index');
    expect(admitted.requiredLimits?.maxColorAttachmentBytesPerSample).toBe(52);
    // The seven-target opt-in must not lower WebGPU's ordinary eight-target default.
    expect(admitted.requiredLimits).toEqual({ maxColorAttachmentBytesPerSample: 52 });
    for (const [features, supported] of [
      [[], limits],
      [['primitive-index'], { ...limits, maxColorAttachmentBytesPerSample: 32 }],
      [['primitive-index'], { ...limits, maxColorAttachments: 6 }],
    ] as const) {
      expect(
        deriveDeviceFeatureAdmission(adapter([...features], supported)).requiredFeatures,
      ).not.toContain('primitive-index');
    }
  });
  it.each([
    [[], 32, undefined],
    [[], 36, 36],
    [[], 40, 40],
    [[], 44, 44],
    [[], 48, 48],
    [[], 52, 48],
    [[], 64, 48],
    [['primitive-index'], 48, 48],
    [['primitive-index'], 52, 52],
    [['primitive-index'], 56, 56],
    [['primitive-index'], 60, 60],
    [['primitive-index'], 64, 64],
    [['primitive-index'], 68, 64],
    [['primitive-index'], 72, 64],
    [['primitive-index'], 128, 64],
  ] as const)('requests supported temporal MRT capacity for %j / %i bytes', (features, bytes, requested) => {
    const admitted = deriveDeviceFeatureAdmission(
      adapter([...features], {
        maxColorAttachments: 8,
        maxColorAttachmentBytesPerSample: bytes,
      }),
    );
    expect(admitted.requiredLimits?.maxColorAttachmentBytesPerSample).toBe(requested);
    expect(admitted.requiredLimits ?? {}).not.toHaveProperty('maxColorAttachments');
  });
  it('requests packed HDR rendering only on adapters that advertise it', () => {
    const feature = 'rg11b10ufloat-renderable';
    expect(deriveDeviceFeatureAdmission(adapter([feature])).requiredFeatures).toContain(feature);
    expect(deriveDeviceFeatureAdmission(adapter([])).requiredFeatures).not.toContain(feature);
  });

  it('admits supported timestamps for a late DRS component and omits unsupported features', () => {
    const supported = adapter([
      'depth32float-stencil8',
      'timestamp-query',
      'texture-compression-bc',
    ]);
    const available = deriveDeviceFeatureAdmission(supported);
    const unsupported = deriveDeviceFeatureAdmission(adapter(['texture-compression-bc']));

    expect(available.requiredFeatures).toEqual([
      'depth32float-stencil8',
      'texture-compression-bc',
      'timestamp-query',
    ]);
    expect(unsupported.requiredFeatures).toEqual(['texture-compression-bc']);
  });

  it('admits adapter-supported indirect-first-instance for two-phase GPU occlusion', () => {
    expect(
      deriveDeviceFeatureAdmission(adapter(['indirect-first-instance'])).requiredFeatures,
    ).toEqual(['indirect-first-instance']);
  });

  it('adds only adapter-supported timestamp-query once for either timing producer', () => {
    const result = deriveDeviceFeatureAdmission(adapter(['timestamp-query']));

    expect(result.requiredFeatures).toEqual(['timestamp-query']);
  });

  it.each([
    [48, 32],
    [32, 32],
    [31, 30],
    [30, 30],
    [29, 28],
    [28, 28],
    [27, 21],
    [26, 21],
    [25, 21],
    [24, 21],
    [23, 21],
    [21, 21],
    [20, undefined],
    [18, undefined],
    [17, undefined],
    [16, undefined],
  ])('requests an admitted topology within adapter limit %s', (limit, requested) => {
    expect(
      deriveDeviceFeatureAdmission(
        adapter([], { maxSampledTexturesPerShaderStage: limit as number }),
      ),
    ).toEqual({
      requiredFeatures: [],
      ...(requested === undefined
        ? {}
        : { requiredLimits: { maxSampledTexturesPerShaderStage: requested } }),
    });
  });

  it('derives byte-identical initial and recovery request descriptors', () => {
    const supported = adapter(['texture-compression-etc2', 'timestamp-query']);

    expect(deriveDeviceFeatureAdmission(supported)).toEqual(
      deriveDeviceFeatureAdmission(supported),
    );
  });
});
