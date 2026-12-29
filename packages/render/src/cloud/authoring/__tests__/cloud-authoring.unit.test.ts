import { Materials } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import type { CloudMaterialSource } from '../../contracts';
import { resolveCloudParameters, validateCloudMaterial, verifyCloudTexture } from '../material';
import { encodeCloudRendererParameters, volumeTextureNames } from '../renderer-program';

const location = { guid: '019a50a5-0000-7000-8000-000000000004', source: 'clouds.pack.ts' };
const texture = {
  kind: 'texture',
  default: '019a50a5-0000-7000-8000-000000000005',
  dimension: '3d',
  colorSpace: 'linear',
  mipLevels: 2,
} as const;
const parameters = {
  density: { kind: 'scalar', unit: 'm^-1', default: 0, slider: [0, 1] },
  detail: { kind: 'static', default: false },
  noise: texture,
  tint: { kind: 'vector', default: [1, 0.9, 0.8], enabledBy: 'detail' },
} as const;
const input = { version: 2, source: 'volume.wgsl', parameters } satisfies CloudMaterialSource;

describe('Volume authoring', () => {
  it('publishes one typed declaration for the native Pack producer', () => {
    expect(Materials.volume.cloud({ source: input.source, parameters })).toEqual({
      kind: 'cloud-material',
      execution: 'cooked',
      source: input,
    });
    expect(validateCloudMaterial(input, location).unwrap()).toEqual(input);
    expect(
      Materials.volume.cloudInstance({
        material: location.guid,
        parameters,
        overrides: { detail: true },
      }).source,
    ).toEqual({ version: 2, material: location.guid, parameters, overrides: { detail: true } });
  });

  it('rejects obsolete descriptors, traversal, invalid policy and invalid parameter metadata', () => {
    for (const change of [
      { version: 1 },
      { source: '../other.wgsl' },
      { settings: { octaves: 3 } },
      { settings: { advanced: false, perSamplePhase: true } },
      { settings: { customPolicy: true } },
      { parameters: { 'bad-name': texture } },
      { parameters: { tint: { ...parameters.tint, enabledBy: 'missing' } } },
      { parameters: { noise: { ...texture, mipLevels: 0 } } },
      { parameters: { density: { ...parameters.density, slider: [2, 1] } } },
      { parameters: { density: { ...parameters.density, unit: 'seconds' } } },
      {
        parameters: Object.fromEntries(
          Array.from({ length: 5 }, (_, i) => [`flag${i}`, parameters.detail]),
        ),
      },
    ])
      expect(validateCloudMaterial({ ...input, ...change }, location)).toMatchObject({
        ok: false,
        error: { code: 'cloud-material-invalid', detail: location },
      });
  });

  it('keeps sliders advisory and rejects illegal numeric, static, GUID and fixed values', () => {
    expect(resolveCloudParameters(parameters, { density: 2 }, location).unwrap().density).toBe(2);
    for (const overrides of [
      { density: -1 },
      { density: Infinity },
      { density: 1e45 },
      { tint: [1, 2] },
      { detail: 1 },
      { noise: 5 },
      { noise: 'path.ktx2' },
      { unknown: 0 },
    ]) {
      expect(resolveCloudParameters(parameters, overrides, location).ok).toBe(false);
    }
    expect(
      resolveCloudParameters(
        { noise: { ...texture, fixed: true } },
        { noise: location.guid },
        location,
      ).ok,
    ).toBe(false);
  });

  it('validates dimension, sRGB decode, filterability and packed levels on the actual descriptor', () => {
    const volume = {
      shape: { viewDimension: '3d', extent: { width: 2, height: 2, depth: 2 } },
      mips: { kind: 'packed', levelCount: 2 },
      format: 'rgba8unorm',
      colorSpace: 'linear',
    } as const;
    expect(verifyCloudTexture(texture, volume)).toBe(true);
    expect(verifyCloudTexture(texture, { ...volume, format: 'bc3-rgba-unorm' })).toBe(true);
    expect(verifyCloudTexture(texture, { ...volume, format: 'r32float' })).toBe(false);
    expect(verifyCloudTexture(texture, { ...volume, format: 'rgba8unorm-srgb' })).toBe(false);
    expect(verifyCloudTexture(texture, { ...volume, mips: { kind: 'none' } })).toBe(false);
    expect(verifyCloudTexture({ ...texture, dimension: '2d' }, volume)).toBe(false);
  });

  it('uses the natural vec3 tail and deterministic names, with more than eight vec4s', () => {
    const mixed = {
      z: parameters.density,
      a: parameters.tint,
      b: parameters.density,
      x: parameters.tint,
    };
    const bytes = encodeCloudRendererParameters(mixed, { a: [1, 2, 3], b: 4, x: [5, 6, 7], z: 8 });
    expect([...new Float32Array(bytes.buffer)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(volumeTextureNames({ ...parameters, another: texture })).toEqual(['another', 'noise']);
    const many = Object.fromEntries(
      Array.from({ length: 19 }, (_, i) => [`color${i}`, parameters.tint]),
    );
    const values = Object.fromEntries(Object.keys(many).map((name) => [name, [0, 0, 1] as const]));
    expect(encodeCloudRendererParameters(many, values)).toHaveLength(19 * 16);
    expect(() =>
      encodeCloudRendererParameters(mixed, { a: [1, 2, 3], b: Infinity, x: [5, 6, 7], z: 8 }),
    ).toThrow();
  });
});
