// Restored from 9f09ae2490~1 & adapted to Materials.standard + Wave E Tier-1 vertex/fragment displacement layout
import { buildStandardMaterial4BglWgsl } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { MaterialAuthoringContractError, Materials } from '../materials';

describe('Standard vertex & parallax displacement contract (Wave E)', () => {
  it('binds displacementTexture with VERTEX visibility when displacementMode === 0 and FRAGMENT when mode === 1 (POM)', () => {
    const vertexDisp = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      displacementMode: 0,
      extendedMapSlots: ['displacementTexture'],
    });
    expect(vertexDisp.tier).toBe(1);
    const dispEntry = vertexDisp.customMaterialLayout.find(
      (e) => e.slotName === 'displacementTexture',
    );
    expect(dispEntry?.visibility).toMatch(/vertex/);
    expect(vertexDisp.wgsl).toContain('textureSampleLevel');

    const parallaxDisp = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      displacementMode: 1,
      extendedMapSlots: ['displacementTexture'],
    });
    const pomEntry = parallaxDisp.customMaterialLayout.find(
      (e) => e.slotName === 'displacementTexture',
    );
    expect(pomEntry?.visibility).toBe('fragment');
  });

  it('publishes signed displacementScale / displacementBias and rejects non-finite or invalid displacementMode', () => {
    const mat = Materials.standard({
      baseColor: [1, 1, 1, 1],
      displacementTexture: 'tex/height',
      displacementScale: -0.25,
      displacementBias: 0.1,
    });
    expect(mat.values?.displacementScale).toBe(-0.25);
    expect(mat.values?.displacementBias).toBe(0.1);
    expect(() =>
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        displacementScale: Number.NaN,
      }),
    ).toThrow(MaterialAuthoringContractError);
  });

  it('requires normalTexture when authoring parallax occlusion mapping', () => {
    expect(() =>
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        displacementTexture: 'tex/height',
        displacementMode: 'parallax' as never,
      }),
    ).toThrow(MaterialAuthoringContractError);
  });
});
