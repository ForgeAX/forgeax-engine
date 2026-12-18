// material-stingray.test.ts -- D20: StingrayPBS direct PBR facts + explicit loss diagnostics.

import { describe, expect, it } from 'vitest';
import {
  FBX_NEUTRAL_BASE_COLOR,
  FBX_NEUTRAL_METALLIC,
  FBX_NEUTRAL_ROUGHNESS,
  type FbxRawMaterial,
  parseMaterial,
} from '../src/parse-material.js';

const MOCK_STINGRAY_MATERIAL: FbxRawMaterial = {
  name: 'StingrayPBS_Mat',
  kind: 'stingray-pbs',
  stingrayProps: {
    baseColor: [0.8, 0.6, 0.4],
    metallic: 0.9,
    roughness: 0.3,
    emissive: [0.1, 0.05, 0],
  },
};

describe('parseMaterial stingray-pbs (D20)', () => {
  it('passes through authored StingrayPBS PBR channels directly', () => {
    const parsed = parseMaterial(MOCK_STINGRAY_MATERIAL);
    expect(parsed.name).toBe('StingrayPBS_Mat');
    expect(parsed.baseColorFactor).toEqual([0.8, 0.6, 0.4, 1]);
    expect(parsed.metallicFactor).toBeCloseTo(0.9);
    expect(parsed.roughnessFactor).toBeCloseTo(0.3);
    expect(parsed.facts.sourceKind).toBe('stingray-pbs');
    expect(parsed.facts.properties.emissive).toEqual([0.1, 0.05, 0]);
  });

  it('reports unmapped emissive property in diagnostics without dropping it from source facts', () => {
    const parsed = parseMaterial(MOCK_STINGRAY_MATERIAL);
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({
        code: 'fbx-material-property-unmapped',
        property: 'emissive',
      }),
    ]);
  });

  it('emits zero diagnostics when all authored StingrayPBS standard channels are direct', () => {
    const parsed = parseMaterial({
      name: 'CompletePbr',
      kind: 'stingray-pbs',
      stingrayProps: {
        baseColor: [0.2, 0.4, 0.6],
        metallic: 0.5,
        roughness: 0.25,
      },
    });
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.baseColorFactor).toEqual([0.2, 0.4, 0.6, 1]);
    expect(parsed.metallicFactor).toBe(0.5);
    expect(parsed.roughnessFactor).toBe(0.25);
  });

  it('reports missing StingrayPBS channels explicitly instead of silently guessing', () => {
    const minimal: FbxRawMaterial = {
      name: 'MinimalStingray',
      kind: 'stingray-pbs',
      stingrayProps: {},
    };
    const parsed = parseMaterial(minimal);
    expect(parsed.baseColorFactor).toEqual(FBX_NEUTRAL_BASE_COLOR);
    expect(parsed.metallicFactor).toBe(FBX_NEUTRAL_METALLIC);
    expect(parsed.roughnessFactor).toBe(FBX_NEUTRAL_ROUGHNESS);
    expect(parsed.diagnostics.map((d) => [d.code, d.property])).toEqual([
      ['fbx-material-pbr-channel-missing', 'baseColor'],
      ['fbx-material-pbr-channel-missing', 'metallic'],
      ['fbx-material-pbr-channel-missing', 'roughness'],
    ]);
  });
});
