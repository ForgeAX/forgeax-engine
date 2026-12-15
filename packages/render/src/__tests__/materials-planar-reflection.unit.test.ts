// Restored from 9f09ae2490~1 & adapted to surviving capture/planar-material + render-kernel VIEW_UNIFORM_SLOT_STRIDE

import { VIEW_UNIFORM_BYTES, VIEW_UNIFORM_SLOT_STRIDE } from '@forgeax/engine-render-kernel';
import {
  DEFAULT_STANDARD_PBR_PARAM_SCHEMA,
  STANDARD_PIPELINE_PARAM_SCHEMA,
} from '@forgeax/engine-shader';
import { standardSurfaceParameters } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { materialUsesPlanarReflection } from '../capture/planar-material';
import { Materials } from '../materials';

describe('Standard planar reflection capability (Wave E)', () => {
  it('stays absent from the default and baseline Standard contracts', () => {
    expect(
      Materials.standard({ baseColor: [1, 1, 1, 1] }).parameters?.some(
        (p) => p.name === 'planarReflection',
      ),
    ).toBe(false);
    for (const schema of [
      DEFAULT_STANDARD_PBR_PARAM_SCHEMA,
      STANDARD_PIPELINE_PARAM_SCHEMA,
      standardSurfaceParameters([]),
    ]) {
      expect(materialUsesPlanarReflection(schema)).toBe(false);
    }
  });

  it('publishes one real u32 field and keeps both forward and deferred passes for opaque planar receivers', () => {
    const material = Materials.standard({ baseColor: [1, 1, 1, 1], planarReflection: true });
    expect(material.parameters).toContainEqual({
      name: 'planarReflection',
      type: 'u32',
      default: 1,
      optional: true,
    });
    expect(material.values?.planarReflection).toBe(1);
    expect(materialUsesPlanarReflection(material.parameters)).toBe(true);
    expect(material.passes?.map((p) => p.name)).toContain('forward');
    expect(material.passes?.map((p) => p.name)).toContain('deferred');
  });

  it('drops the Deferred pass when transmission is also active (reads backdrop)', () => {
    const material = Materials.standard({
      baseColor: [1, 1, 1, 1],
      transmission: 0.5,
      planarReflection: true,
    });
    expect(material.passes?.map((p) => p.name)).not.toContain('deferred');
  });

  it('keeps ViewUniform expanded to 2048B within the fixed 2048B dynamic slot stride (zero VRAM growth)', () => {
    expect(VIEW_UNIFORM_SLOT_STRIDE).toBe(2048);
    expect(VIEW_UNIFORM_BYTES).toBe(2048);
  });
});
