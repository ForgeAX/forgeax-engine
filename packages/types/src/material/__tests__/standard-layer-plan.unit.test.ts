import { describe, expect, it } from 'vitest';
import type { MaterialParameter } from '../asset.js';
import { deriveStandardLayerPlan, MaterialPhysicalContractError } from '../standard-layer-plan.js';

const baseParameters: readonly MaterialParameter[] = [
  { name: 'baseColor', type: 'color' },
  { name: 'metallic', type: 'f32' },
  { name: 'roughness', type: 'f32' },
];

describe('Standard layer plan contract', () => {
  it('derives base-only without reading values', () => {
    const plan = deriveStandardLayerPlan(baseParameters);
    expect(plan.mode).toBe('base-only');
    expect(plan.layers).toEqual([]);
    expect(plan.passFamily).toEqual(['forward', 'deferred', 'shadow']);
  });

  it('keeps a declared zero-factor layer present', () => {
    const plan = deriveStandardLayerPlan([
      ...baseParameters,
      { name: 'clearcoat', type: 'f32', default: 0 },
      { name: 'clearcoatRoughness', type: 'f32', default: 0 },
    ]);
    expect(plan.mode).toBe('physical');
    expect(plan.layers).toEqual([
      { name: 'clearcoat', parameters: ['clearcoat', 'clearcoatRoughness'] },
    ]);
    expect(plan.passFamily).toEqual(['forward', 'deferred', 'shadow']);
  });

  it('uses one canonical order for multiple declared layers', () => {
    const plan = deriveStandardLayerPlan([
      ...baseParameters,
      { name: 'sheenColor', type: 'vec3' },
      { name: 'sheenRoughness', type: 'f32' },
      { name: 'clearcoat', type: 'f32' },
      { name: 'clearcoatRoughness', type: 'f32' },
    ]);
    expect(plan.layers.map((layer) => layer.name)).toEqual(['sheen', 'clearcoat']);
  });
  it('keeps scalar diffuse transmission Deferred-capable (Two-Sided Foliage G-buffer)', () => {
    const plan = deriveStandardLayerPlan([
      ...baseParameters,
      { name: 'diffuseTransmission', type: 'f32', default: 0 },
      { name: 'diffuseTransmissionColor', type: 'vec3', default: [1, 1, 1] },
    ]);
    expect(plan.mode).toBe('physical');
    expect(plan.layers).toEqual([
      {
        name: 'diffuseTransmission',
        parameters: ['diffuseTransmission', 'diffuseTransmissionColor'],
      },
    ]);
    expect(plan.passFamily).toEqual(['forward', 'deferred', 'shadow']);
  });

  it('moves diffuse transmission Forward when a texture or another layer joins it', () => {
    const scalar = [
      ...baseParameters,
      { name: 'diffuseTransmission', type: 'f32' },
      { name: 'diffuseTransmissionColor', type: 'vec3' },
    ] as const satisfies readonly MaterialParameter[];
    expect(
      deriveStandardLayerPlan([...scalar, { name: 'diffuseTransmissionTexture', type: 'texture' }])
        .passFamily,
    ).toEqual(['forward', 'shadow']);
    expect(
      deriveStandardLayerPlan([
        ...scalar,
        { name: 'sheenColor', type: 'vec3' },
        { name: 'sheenRoughness', type: 'f32' },
      ]).passFamily,
    ).toEqual(['forward', 'shadow']);
    expect(
      deriveStandardLayerPlan([
        ...scalar,
        { name: 'clearcoat', type: 'f32' },
        { name: 'clearcoatRoughness', type: 'f32' },
        { name: 'clearcoatNormalTexture', type: 'texture' },
      ]).passFamily,
    ).toEqual(['forward', 'shadow']);
    // The authored Two-Sided Foliage BxDF is evaluated by the Forward program only.
    expect(
      deriveStandardLayerPlan(scalar, undefined, {
        diffuseTransmission: true,
        twoSidedFoliage: true,
      }).passFamily,
    ).toEqual(['forward', 'shadow']);
  });

  it('names the incomplete diffuse-transmission layer and rejects a Deferred textured layer', () => {
    let incomplete: unknown;
    try {
      deriveStandardLayerPlan([...baseParameters, { name: 'diffuseTransmission', type: 'f32' }]);
    } catch (error) {
      incomplete = error;
    }
    expect(incomplete).toBeInstanceOf(MaterialPhysicalContractError);
    expect((incomplete as MaterialPhysicalContractError).detail).toMatchObject({
      layer: 'diffuseTransmission',
      missing: ['diffuseTransmissionColor'],
      reason: 'incomplete-layer',
    });
    let deferred: unknown;
    try {
      deriveStandardLayerPlan(
        [
          ...baseParameters,
          { name: 'diffuseTransmission', type: 'f32' },
          { name: 'diffuseTransmissionColor', type: 'vec3' },
          { name: 'diffuseTransmissionTexture', type: 'texture' },
        ],
        [{ name: 'deferred' } as never],
      );
    } catch (error) {
      deferred = error;
    }
    expect((deferred as MaterialPhysicalContractError).detail).toMatchObject({
      layer: 'diffuseTransmission',
      pass: 'deferred',
      reason: 'deferred-pass',
    });
  });
});
