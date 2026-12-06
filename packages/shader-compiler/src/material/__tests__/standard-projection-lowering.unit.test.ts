import {
  STANDARD_OBJECT_SPACE_NORMAL_BIT,
  STANDARD_PARALLAX_DISPLACEMENT_BIT,
  STANDARD_PARALLAX_HEIGHT_DEFINE,
  STANDARD_PARALLAX_HEIGHT_PAIR,
  STANDARD_TRIPLANAR_PROJECTION_BIT,
  standardProjectionMask,
  standardSharedTransmissionDefines,
} from '@forgeax/engine-shader';
import type { ParamSchemaEntry } from '@forgeax/engine-types';
import { STANDARD_MATERIAL_PARAM_SCHEMA } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  lowerStandardPhysicalBindings,
  standardMaterialDefines,
} from '../lower-standard-contract.js';

const UV_ONLY: readonly ParamSchemaEntry[] = STANDARD_MATERIAL_PARAM_SCHEMA.filter(
  (entry) => entry.name !== 'triplanarSpace' && entry.name !== 'normalMapSpace',
);

describe('Standard projection lowering', () => {
  it('derives the projection defines from the declared contract', () => {
    expect(standardMaterialDefines(STANDARD_MATERIAL_PARAM_SCHEMA)).toMatchObject({
      ALPHA_CLIPPING_AVAILABLE: true,
      TRIPLANAR_PROJECTION_AVAILABLE: true,
      OBJECT_SPACE_NORMAL_AVAILABLE: true,
    });
    const uvOnly = standardMaterialDefines(UV_ONLY);
    expect(uvOnly).not.toHaveProperty('TRIPLANAR_PROJECTION_AVAILABLE');
    expect(uvOnly).not.toHaveProperty('OBJECT_SPACE_NORMAL_AVAILABLE');
    expect(
      standardMaterialDefines(
        STANDARD_MATERIAL_PARAM_SCHEMA.filter((entry) => entry.name !== 'alphaCutoff'),
      ),
    ).not.toHaveProperty('ALPHA_CLIPPING_AVAILABLE');
  });

  it('specializes projection helpers on the texture-mask override bits', () => {
    const lowered = lowerStandardPhysicalBindings('', STANDARD_MATERIAL_PARAM_SCHEMA, true);
    expect(lowered).toContain(
      `fn standardUsesTriplanarProjection() -> bool { return (standardTextureMask & ${STANDARD_TRIPLANAR_PROJECTION_BIT}u) != 0u; }`,
    );
    expect(lowered).toContain(
      `fn standardUsesObjectSpaceNormal() -> bool { return (standardTextureMask & ${STANDARD_OBJECT_SPACE_NORMAL_BIT}u) != 0u; }`,
    );
    // The override default carries presence bits only; projection is opt-in per pipeline.
    const mask = Number(/override standardTextureMask: u32 = (\d+)u;/.exec(lowered)?.[1]);
    expect(mask & (STANDARD_TRIPLANAR_PROJECTION_BIT | STANDARD_OBJECT_SPACE_NORMAL_BIT)).toBe(0);
    expect(lowered).toContain(
      `fn standardUsesParallaxDisplacement() -> bool { return (standardTextureMask & ${STANDARD_PARALLAX_DISPLACEMENT_BIT}u) != 0u; }`,
    );
    expect(mask).toBeLessThan(STANDARD_PARALLAX_DISPLACEMENT_BIT);
  });

  it("selects the projection a cooked root's values choose, not what its schema declares", () => {
    // A game Pack cooks its own root: there is no pipeline override to read, and
    // without this the authored triplanar option sampled by mesh UV.
    const selected = lowerStandardPhysicalBindings(
      '',
      STANDARD_MATERIAL_PARAM_SCHEMA,
      false,
      {},
      standardProjectionMask((name) => ({ triplanarSpace: 2, normalMapSpace: 1 })[name]),
    );
    expect(selected).toContain('fn standardUsesTriplanarProjection() -> bool { return true; }');
    expect(selected).toContain('fn standardUsesObjectSpaceNormal() -> bool { return true; }');
    // The full schema declares both parameters; left at their defaults they select nothing.
    // Treating the declaration as the choice tiled a UV atlas across every surface.
    const defaults = lowerStandardPhysicalBindings(
      '',
      STANDARD_MATERIAL_PARAM_SCHEMA,
      false,
      {},
      standardProjectionMask(() => undefined),
    );
    expect(defaults).toContain('fn standardUsesTriplanarProjection() -> bool { return false; }');
    expect(defaults).toContain('fn standardUsesObjectSpaceNormal() -> bool { return false; }');
  });

  it('keeps the UV/tangent path for an unspecialized entry', () => {
    const lowered = lowerStandardPhysicalBindings('', STANDARD_MATERIAL_PARAM_SCHEMA, false);
    expect(lowered).toContain('fn standardUsesTriplanarProjection() -> bool { return false; }');
    expect(lowered).toContain('fn standardUsesObjectSpaceNormal() -> bool { return false; }');
    expect(lowered).not.toContain('override standardTextureMask');
    // A sparse cooked root has no override: its cooked projection bit selects parallax uniformly.
    expect(lowered).toContain('fn standardUsesParallaxDisplacement() -> bool { return false; }');
    const parallaxSelected = lowerStandardPhysicalBindings(
      '',
      STANDARD_MATERIAL_PARAM_SCHEMA,
      false,
      {},
      standardProjectionMask((name) => ({ displacementMode: 1 })[name]),
    );
    expect(parallaxSelected).toContain(
      'fn standardUsesParallaxDisplacement() -> bool { return true; }',
    );
    const modeless = lowerStandardPhysicalBindings(
      '',
      STANDARD_MATERIAL_PARAM_SCHEMA.filter((entry) => entry.name !== 'displacementMode'),
      false,
      {},
      standardProjectionMask((name) => ({ displacementMode: 1 })[name]),
    );
    expect(modeless).toContain('fn standardUsesParallaxDisplacement() -> bool { return false; }');
    const heightless = lowerStandardPhysicalBindings(
      '',
      STANDARD_MATERIAL_PARAM_SCHEMA.filter((entry) => entry.name !== 'displacementTexture'),
      false,
    );
    expect(heightless).not.toContain('standardUsesParallaxDisplacement');
  });

  it('projects the derived fragment height binding onto its hosted pair', () => {
    const call = 'march(parallaxHeightTexture, parallaxHeightTexture_sampler);';
    const canonical = lowerStandardPhysicalBindings(call, STANDARD_MATERIAL_PARAM_SCHEMA, true);
    expect(canonical).toContain(
      `march(${STANDARD_PARALLAX_HEIGHT_PAIR.host}, ${STANDARD_PARALLAX_HEIGHT_PAIR.host}_sampler);`,
    );
    // A sparse cooked parallax root keeps metallic texture selection compile-time uniform
    // so fragment textureSampleBias remains in uniform control flow on GPU-driven lanes.
    const cookedParallax = lowerStandardPhysicalBindings(
      call,
      STANDARD_MATERIAL_PARAM_SCHEMA,
      false,
      {},
      standardProjectionMask((name) => ({ displacementMode: 1 })[name]),
    );
    expect(cookedParallax).toContain(
      `march(${STANDARD_PARALLAX_HEIGHT_PAIR.host}, ${STANDARD_PARALLAX_HEIGHT_PAIR.host}_sampler);`,
    );
    expect(cookedParallax).not.toContain('march(displacementTexture');
    expect(cookedParallax).toContain('fn standardUsesMetallicTexture() -> bool { return false; }');
    const cookedVertex = lowerStandardPhysicalBindings(call, STANDARD_MATERIAL_PARAM_SCHEMA, false);
    expect(cookedVertex).toContain('fn standardUsesMetallicTexture() -> bool { return true; }');
    expect(standardMaterialDefines(STANDARD_MATERIAL_PARAM_SCHEMA)).toMatchObject({
      [STANDARD_PARALLAX_HEIGHT_DEFINE]: true,
    });
    for (const absent of ['normalTexture', STANDARD_PARALLAX_HEIGHT_PAIR.host]) {
      const schema = STANDARD_MATERIAL_PARAM_SCHEMA.filter((entry) => entry.name !== absent);
      expect(standardMaterialDefines(schema), absent).not.toHaveProperty(
        STANDARD_PARALLAX_HEIGHT_DEFINE,
      );
    }
    const hostless = lowerStandardPhysicalBindings(
      '',
      STANDARD_MATERIAL_PARAM_SCHEMA.filter((entry) => entry.name !== 'normalTexture'),
      false,
    );
    expect(hostless).toContain('fn standardUsesMetallicTexture() -> bool { return true; }');
    expect(
      standardSharedTransmissionDefines({
        TRANSMISSION_AVAILABLE: true,
        PROJECTOR_AVAILABLE: false,
        EXTENDED_LIGHTING_AVAILABLE: false,
      }),
    ).toMatchObject({
      [STANDARD_PARALLAX_HEIGHT_DEFINE]: false,
      METALLIC_TEXTURE_AVAILABLE: false,
    });
  });
});
