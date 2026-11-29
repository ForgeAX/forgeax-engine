import { describe, expect, it } from 'vitest';
import { Materials, type SurfaceMaterialOptions } from '../materials.js';

describe('Standard pass projection', () => {
  it('projects stock and custom hair to double-sided forward draws and masked shadows', () => {
    const root = Materials.surface({ shadingModel: 'hair', alphaCutoff: 0.48 });
    const custom = Materials.surface({
      shadingModel: 'hair',
      surfaceModule: 'game::strands',
      parameters: [],
      values: {},
      alphaClip: true,
      backlit: 0,
    });
    for (const material of [root, custom]) {
      expect(material.passes?.map((pass) => pass.name)).toEqual(['forward', 'shadow-caster']);
      expect(material.passes?.[0]?.renderState?.cullMode).toBe('none');
      expect(material.staticSwitches?.hair).toBe(true);
      expect(material.parameters?.some((parameter) => parameter.name === 'backlit')).toBe(true);
    }
    expect(root.values).toMatchObject({ roughness: 0.35, backlit: 1, alphaCutoff: 0.48 });
    expect(() =>
      Materials.standard({ baseColor: '#221710', staticSwitches: { hair: true } }),
    ).toThrow(/shadingModel/);
    expect(custom.values?.backlit).toBe(0);
    expect(custom.staticSwitches?.alphaClipping).toBe(true);
    for (const backlit of [-1, 1.1, NaN]) {
      expect(() => Materials.surface({ shadingModel: 'hair', backlit })).toThrow();
    }
  });

  it('publishes one thin sheet as two forward draws in one transparent queue', () => {
    const root = Materials.surface({
      shadingModel: 'thin-translucent',
      transmittanceColor: [0, 0.4, 1],
      surfaceCoverage: 0,
    });
    expect(root.values).toMatchObject({
      transmittanceColor: [0, 0.4, 1],
      surfaceCoverage: 0,
      coatingOpacity: 0,
    });
    expect(root.passes?.map((p) => p.name)).toEqual(['thin-filter', 'thin-radiance']);
    for (const pass of root.passes ?? [])
      expect(pass.renderState).toMatchObject({
        depthWriteEnabled: false,
        cullMode: 'none',
        queue: 3000,
        tags: { LightMode: 'Forward' },
        blend: { alpha: { srcFactor: 'zero', dstFactor: 'one' } },
      });
    expect(root.passes?.[0]?.renderState?.blend).toMatchObject({
      color: { srcFactor: 'zero', dstFactor: 'src' },
    });
    expect(root.passes?.[1]?.renderState?.blend).toMatchObject({
      color: { srcFactor: 'one', dstFactor: 'one' },
    });
    const custom = Materials.surface({
      shadingModel: 'thin-translucent',
      surfaceModule: 'game::pane',
      parameters: [],
      values: {},
    });
    expect(custom.passes?.every((p) => p.program.moduleSlots?.surface === 'game::pane')).toBe(true);
    expect(() =>
      Materials.surface({ shadingModel: 'thin-translucent', coatingOpacity: NaN }),
    ).toThrow();
    expect(() =>
      Materials.surface({ shadingModel: 'thin-translucent', transmittanceColor: [1.5, 1, 1] }),
    ).toThrow();
  });

  it('keeps default and custom base surfaces on the base pass family', () => {
    const material = Materials.standard({ baseColor: [1, 1, 1, 1] });
    expect(material.passes?.map((pass) => pass.name)).toEqual([
      'forward',
      'deferred',
      'shadow-caster',
    ]);
  });

  it('uses the same physical forward-only projection for a zero-factor declaration', () => {
    const material = Materials.standard({
      staticSwitches: { clearcoat: true },
      baseColor: [1, 1, 1, 1],
      clearcoat: 0,
      clearcoatRoughness: 0,
    });
    expect(material.passes?.map((pass) => pass.name)).toEqual(['forward', 'shadow-caster']);
    expect(material.parameters?.some((parameter) => parameter.name === 'clearcoat')).toBe(true);
  });
});

describe('authored shading models', () => {
  const baseColor = [0.27, 0.012, 0.022, 1] as const;
  it('projects unlit and default-lit into their existing program contracts', () => {
    expect(Materials.surface({ shadingModel: 'unlit', baseColor })).toEqual(
      Materials.unlit(baseColor),
    );
    expect(Materials.surface({ shadingModel: 'default-lit', baseColor })).toEqual(
      Materials.standard({ baseColor }),
    );
  });
  it('projects the full coat by default and retains the forward layer at zero weight', () => {
    for (const weight of [undefined, 0, 0.6]) {
      const coat = Materials.surface({
        shadingModel: 'clear-coat',
        baseColor,
        ...(weight === undefined ? {} : { clearcoat: weight }),
      });
      expect(coat).toEqual(
        Materials.standard({
          baseColor,
          clearcoat: weight ?? 1,
          clearcoatRoughness: 0.1,
          staticSwitches: { clearcoat: true },
        }),
      );
      expect(coat.passes?.map((pass) => pass.name)).toEqual(['forward', 'shadow-caster']);
    }
  });
  it('retains the authored Surface slot, optional physical layers, and explicit coat values', () => {
    const coat = Materials.surface({
      shadingModel: 'clear-coat',
      surfaceModule: 'game::paint',
      parameters: [{ name: 'paintHue', type: 'f32' }],
      values: { paintHue: 0.8, clearcoat: 0.25 },
      staticSwitches: { anisotropy: true },
    });
    expect(coat.staticSwitches).toMatchObject({ clearcoat: true, anisotropy: true });
    expect(coat.passes?.every((pass) => pass.program.moduleSlots?.surface === 'game::paint')).toBe(
      true,
    );
    expect(coat.values).toMatchObject({ paintHue: 0.8, clearcoat: 0.25, clearcoatRoughness: 0.1 });
    for (const name of ['clearcoat', 'clearcoatRoughness']) {
      expect(coat.parameters?.filter((p) => p.name === name)).toEqual([{ name, type: 'f32' }]);
    }
  });
  it('keeps the ordinary subsurface model on opaque passes, including zero payloads', () => {
    const root = Materials.surface({
      shadingModel: 'subsurface',
      baseColor,
      subsurfaceColor: 0,
      subsurfaceOpacity: 0,
    });
    expect(root.staticSwitches).toMatchObject({ subsurface: true, subsurfaceDiffusion: false });
    expect(root.values).toMatchObject({ subsurfaceColor: [0, 0, 0], subsurfaceOpacity: 0 });
    expect(root.passes?.map((pass) => pass.name)).toContain('deferred');
    const custom = Materials.surface({
      shadingModel: 'subsurface',
      surfaceModule: 'test::wax',
      parameters: [],
      values: {},
    });
    expect(custom.values).toMatchObject({ subsurfaceColor: [1, 1, 1], subsurfaceOpacity: 1 });
    expect(() =>
      Materials.surface({ shadingModel: 'subsurface', baseColor, subsurfaceOpacity: 1.2 }),
    ).toThrow();
  });
  it('selects the foliage program, disables culling and preserves zero transmission', () => {
    const leaf = Materials.surface({
      shadingModel: 'two-sided-foliage',
      baseColor,
      diffuseTransmission: 0,
    });
    expect(leaf.staticSwitches?.twoSidedFoliage).toBe(true);
    expect(leaf.staticSwitches?.diffuseTransmission).toBe(true);
    expect(leaf.values?.diffuseTransmission).toBe(0);
    expect(leaf.passes?.find((pass) => pass.name === 'forward')?.renderState?.cullMode).toBe(
      'none',
    );
    expect(leaf.passes?.map((pass) => pass.name)).toEqual(['forward', 'shadow-caster']);
  });
  it('publishes model-owned defaults for native and custom cloth and foliage', () => {
    for (const shadingModel of ['cloth', 'two-sided-foliage'] as const) {
      const native = Materials.surface({ shadingModel, baseColor });
      const custom = Materials.surface({
        shadingModel,
        surfaceModule: 'game::woven',
        parameters: [],
        values: {},
      });
      const modelSwitch = shadingModel === 'cloth' ? 'cloth' : 'twoSidedFoliage';
      expect(native.staticSwitches?.[modelSwitch]).toBe(true);
      expect(custom.staticSwitches?.[modelSwitch]).toBe(true);
      const names =
        shadingModel === 'cloth'
          ? ['clothWeight', 'sheenColor', 'sheenRoughness']
          : ['diffuseTransmission', 'diffuseTransmissionColor'];
      for (const name of names) {
        expect(custom.values?.[name]).toEqual(native.values?.[name]);
        expect(custom.parameters?.filter((p) => p.name === name)).toHaveLength(1);
      }
    }
  });
  it('rejects contradictory model selection and unknown models in untyped authoring', () => {
    for (const invalid of [
      { shadingModel: 'clear-coat', baseColor, staticSwitches: { clearcoat: false } },
      { shadingModel: 'default-lit', baseColor, clearcoat: 1 },
      { shadingModel: 'unlit', baseColor, staticSwitches: { clearcoat: true } },
      { shadingModel: 'cloth', baseColor, staticSwitches: { sheen: false } },
      { shadingModel: 'two-sided-foliage', baseColor, renderState: { cullMode: 'back' } },
      {
        shadingModel: 'two-sided-foliage',
        baseColor,
        staticSwitches: { diffuseTransmission: true },
      },
      { shadingModel: 'missing-model', baseColor },
    ])
      expect(() => Materials.surface(invalid as SurfaceMaterialOptions)).toThrow(
        /Materials.surface/,
      );
  });
});
