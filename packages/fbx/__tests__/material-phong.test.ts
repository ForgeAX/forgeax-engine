// material-phong.test.ts -- D20: truthful FBX Phong source facts without PBR appearance fitting.

import { describe, expect, it } from 'vitest';
import {
  extractFbxMaterialFacts,
  FBX_NEUTRAL_BASE_COLOR,
  FBX_NEUTRAL_METALLIC,
  FBX_NEUTRAL_ROUGHNESS,
  type FbxRawMaterial,
  parseMaterial,
} from '../src/parse-material.js';

describe('parseMaterial phong source facts (D20)', () => {
  it('preserves Phong diffuse color without silently turning white', () => {
    const raw: FbxRawMaterial = {
      name: 'Phong_25',
      kind: 'phong',
      diffuse: [0.8, 0.6, 0.4],
      shininess: 25,
      specular: [0.9, 0.9, 0.9],
    };
    const parsed = parseMaterial(raw, { slotIndex: 2 });
    expect(parsed.baseColorFactor).toEqual([0.8, 0.6, 0.4, 1]);
    expect(parsed.facts.slotIndex).toBe(2);
    expect(parsed.facts.sourceKind).toBe('phong');
    expect(parsed.facts.shadingModel).toBe('phong');
    expect(parsed.facts.properties.diffuse).toEqual([0.8, 0.6, 0.4]);
    expect(parsed.facts.properties.shininess).toBe(25);
    expect(parsed.facts.properties.specular).toEqual([0.9, 0.9, 0.9]);
    expect(parsed.facts.replaced).toBe(false);
  });

  it('does NOT heuristically fit Phong shininess into PBR roughness', () => {
    for (const shininess of [0, 25, 100, 200]) {
      const parsed = parseMaterial({
        name: `Phong_${shininess}`,
        kind: 'phong',
        diffuse: [0.5, 0.5, 0.5],
        shininess,
      });
      // Neutral matte placeholder (1), never 1 - sqrt(shininess / 100).
      expect(parsed.roughnessFactor).toBe(FBX_NEUTRAL_ROUGHNESS);
      expect(parsed.metallicFactor).toBe(FBX_NEUTRAL_METALLIC);
      expect(parsed.facts.properties.shininess).toBe(shininess);
      expect(parsed.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'fbx-material-shading-model-unmapped',
          property: 'shadingModel',
        }),
      );
      expect(parsed.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'fbx-material-property-unmapped',
          property: 'shininess',
        }),
      );
      expect(parsed.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'fbx-material-pbr-channel-missing',
          property: 'roughness',
        }),
      );
      expect(parsed.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'fbx-material-pbr-channel-missing',
          property: 'metallic',
        }),
      );
    }
  });

  it('reports explicit diagnostic when diffuse is absent rather than silently substituting', () => {
    const raw: FbxRawMaterial = {
      name: 'NoDiffuse',
      kind: 'phong',
      shininess: 50,
    };
    const parsed = parseMaterial(raw);
    expect(parsed.baseColorFactor).toEqual(FBX_NEUTRAL_BASE_COLOR);
    expect(parsed.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'fbx-material-pbr-channel-missing',
        property: 'baseColor',
      }),
    );
    expect(extractFbxMaterialFacts(raw).properties.shininess).toBe(50);
  });

  it('applies explicit caller replacement without losing truthful source facts', () => {
    const raw: FbxRawMaterial = {
      name: 'CarPaint',
      kind: 'phong',
      diffuse: [0.8, 0.1, 0.1],
      shininess: 64,
    };
    const parsed = parseMaterial(raw, {
      slotIndex: 0,
      materialReplacements: (facts) =>
        facts.name === 'CarPaint'
          ? {
              baseColorFactor: [0.75, 0.05, 0.05, 1],
              metallicFactor: 0.85,
              roughnessFactor: 0.18,
            }
          : undefined,
    });
    expect(parsed.baseColorFactor).toEqual([0.75, 0.05, 0.05, 1]);
    expect(parsed.metallicFactor).toBe(0.85);
    expect(parsed.roughnessFactor).toBe(0.18);
    expect(parsed.facts.replaced).toBe(true);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.facts.properties.shininess).toBe(64);
    expect(parsed.facts.properties.diffuse).toEqual([0.8, 0.1, 0.1]);
  });
});
