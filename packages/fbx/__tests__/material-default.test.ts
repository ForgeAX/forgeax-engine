// material-default.test.ts -- D20: fallback and Lambert explicit placeholders + diagnostics.

import { describe, expect, it } from 'vitest';
import {
  FBX_NEUTRAL_BASE_COLOR,
  FBX_NEUTRAL_METALLIC,
  FBX_NEUTRAL_ROUGHNESS,
  type FbxRawMaterial,
  parseMaterial,
} from '../src/parse-material.js';

describe('parseMaterial fallback and lambert (D20)', () => {
  it('emits explicit neutral placeholder + diagnostics for kind=fallback (never silently white)', () => {
    const parsed = parseMaterial({ kind: 'fallback', name: 'Mystery' });
    expect(parsed.name).toBe('Mystery');
    expect(parsed.baseColorFactor).toEqual(FBX_NEUTRAL_BASE_COLOR);
    expect(parsed.baseColorFactor).not.toEqual([1, 1, 1, 1]);
    expect(parsed.metallicFactor).toBe(FBX_NEUTRAL_METALLIC);
    expect(parsed.roughnessFactor).toBe(FBX_NEUTRAL_ROUGHNESS);
    expect(parsed.diagnostics.map((d) => d.code)).toContain('fbx-material-fallback-placeholder');
    expect(parsed.diagnostics.map((d) => [d.code, d.property])).toContainEqual([
      'fbx-material-pbr-channel-missing',
      'baseColor',
    ]);
  });

  it('preserves lambert diffuse color and reports unmapped shading model + missing PBR channels', () => {
    const raw: FbxRawMaterial = {
      name: 'Lamb',
      kind: 'lambert',
      diffuse: [0.7, 0.3, 0.1],
    };
    const parsed = parseMaterial(raw);
    expect(parsed.name).toBe('Lamb');
    expect(parsed.baseColorFactor).toEqual([0.7, 0.3, 0.1, 1]);
    expect(parsed.metallicFactor).toBe(FBX_NEUTRAL_METALLIC);
    expect(parsed.roughnessFactor).toBe(FBX_NEUTRAL_ROUGHNESS);
    expect(parsed.diagnostics.map((d) => [d.code, d.property])).toEqual([
      ['fbx-material-shading-model-unmapped', 'shadingModel'],
      ['fbx-material-pbr-channel-missing', 'metallic'],
      ['fbx-material-pbr-channel-missing', 'roughness'],
    ]);
  });
});
