// Restored from 9f09ae2490~1 & adapted to live render-kernel Wave E StandardMaterialProgramKey / Tier-1 layout

import {
  buildStandardMaterial4BglWgsl,
  deriveStandardMaterialProgramKey,
} from '@forgeax/engine-render-kernel';
import { STANDARD_MATERIAL_PARAM_SCHEMA } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Materials } from '../materials';

describe('Standard clearcoat root contract (Wave E live kernel)', () => {
  it('keeps a declared factor-zero clearcoat physical and forward-only in Deferred mode', () => {
    const mat = Materials.standard({
      staticSwitches: { clearcoat: true },
      baseColor: [0.8, 0.2, 0.1, 1],
      clearcoat: 0,
      clearcoatRoughness: 0.2,
    });
    expect(mat.passes?.map((p) => p.name)).toContain('forward');
    expect(mat.passes?.map((p) => p.name)).not.toContain('deferred');
    const key = deriveStandardMaterialProgramKey({
      pass: 'forward',
      shadingModel: 'clear-coat',
      clearcoat: 0,
      clearcoatEnabled: true,
    });
    expect(key.shadingModel).toBe('clear-coat');
  });

  it('retains equivalent StandardMaterialProgramKey layout identity across equivalent coat map sets', () => {
    const keyA = deriveStandardMaterialProgramKey({
      pass: 'forward',
      shadingModel: 'clear-coat',
      clearcoat: 1,
      extendedMapSlots: ['clearcoatTexture', 'clearcoatRoughnessTexture', 'clearcoatNormalTexture'],
    });
    const keyB = deriveStandardMaterialProgramKey({
      pass: 'forward',
      shadingModel: 'clear-coat',
      clearcoat: 0.5,
      extendedMapSlots: ['clearcoatNormalTexture', 'clearcoatTexture', 'clearcoatRoughnessTexture'],
    });
    expect(keyA.textureMask).toBe(keyB.textureMask);
    expect(keyA.layerBits).toBe(keyB.layerBits);
  });

  it('appends physical clearcoat maps into Tier-1 @group(1) without reserving duplicate environment slots', () => {
    const built = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'clear-coat',
      extendedMapSlots: ['clearcoatTexture', 'clearcoatRoughnessTexture', 'clearcoatNormalTexture'],
    });
    expect(built.tier).toBe(1);
    expect(built.wgsl).toContain('evaluateClearcoatDirect');
    expect(built.wgsl).toContain('evaluateClearcoatEnvironment');
    expect(
      built.customMaterialLayout.some((e) => e.binding === 0 && e.kind === 'uniform-buffer'),
    ).toBe(true);
    const texBindings = built.customMaterialLayout.filter((e) => e.kind.startsWith('texture-'));
    // 5 base + 3 clearcoat maps, zero environment cubemap duplication in @group(1)
    expect(texBindings.every((e) => e.kind === 'texture-2d')).toBe(true);
  });

  it('preserves canonical clearcoat schema fields in STANDARD_MATERIAL_PARAM_SCHEMA', () => {
    const names = new Set(STANDARD_MATERIAL_PARAM_SCHEMA.map((f) => f.name));
    expect(names.has('clearcoat')).toBe(true);
    expect(names.has('clearcoatRoughness')).toBe(true);
    expect(names.has('clearcoatNormalScale')).toBe(true);
    expect(names.has('clearcoatTexture')).toBe(true);
    expect(names.has('clearcoatRoughnessTexture')).toBe(true);
    expect(names.has('clearcoatNormalTexture')).toBe(true);
  });
});
