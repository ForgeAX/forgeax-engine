import { World } from '@forgeax/engine-ecs';
import { describe, expect, it, vi } from 'vitest';
import {
  reportUnsupportedStandardLayers,
  unsupportedStandardLayers,
} from '../material-layer-support';
import { Materials, type StandardOptions, standard as standardMaterial } from '../materials';

const ROOT = 'forgeax::default-standard-pbr';
const standard = (options: Partial<StandardOptions>) =>
  standardMaterial({ baseColor: [1, 1, 1, 1], ...options } as StandardOptions);

describe('Standard layer support diagnostics', () => {
  it('accepts scalar diffuse transmission on the default Standard root', () => {
    const material = standard({
      diffuseTransmission: 0.4,
      diffuseTransmissionColor: [0.2, 0.8, 0.1],
    });
    expect(material.passes.map((pass) => pass.name)).toEqual([
      'forward',
      'deferred',
      'shadow-caster',
    ]);
    expect(unsupportedStandardLayers(material, ROOT, true, 'leaf')).toEqual([]);
  });

  it('names layers the layer-free default root drops on both paths', () => {
    const material = standard({
      clearcoat: 1,
      sheenColor: [1, 0, 0],
      diffuseTransmission: 0.5,
      diffuseTransmissionTexture: 7,
    });
    expect(unsupportedStandardLayers(material, ROOT, false, 'coat')).toEqual([
      expect.objectContaining({
        code: 'material-layer-unsupported',
        material: 'coat',
        layer: 'sheen',
        parameters: ['sheenColor', 'sheenRoughness'],
        program: ROOT,
        path: 'forward-and-deferred',
        reason: 'layer-free-root',
      }),
      expect.objectContaining({
        layer: 'clearcoat',
        parameters: ['clearcoat', 'clearcoatRoughness', 'clearcoatNormalScale'],
      }),
      expect.objectContaining({
        layer: 'diffuseTransmission',
        parameters: ['diffuseTransmissionTexture'],
      }),
    ]);
    // A cooked alias owns its layers; explicitly disabled switches are an author choice.
    expect(unsupportedStandardLayers(material, 'sha256:cooked-alias', false, 'coat')).toEqual([]);
    expect(
      unsupportedStandardLayers(
        { ...material, staticSwitches: { clearcoat: false, sheen: false, textures: false } },
        ROOT,
        false,
        'coat',
      ),
    ).toEqual([]);
  });

  it('reports diffuse transmission that loses the Deferred custom-data word to subsurface', () => {
    const material = standard({
      profileShapeMm: [1, 0.5, 0.25],
      scatterMask: 1,
      diffuseTransmission: 0.3,
    });
    expect(unsupportedStandardLayers(material, ROOT, true, 'skin-leaf')).toEqual([
      {
        code: 'material-layer-unsupported',
        material: 'skin-leaf',
        layer: 'diffuseTransmission',
        parameters: ['diffuseTransmission', 'scatterMask'],
        program: ROOT,
        path: 'deferred',
        reason: 'custom-data-owned-by-subsurface',
      },
    ]);
    expect(unsupportedStandardLayers(material, ROOT, false, 'skin-leaf')).toEqual([]);
  });

  it('reports diffuse transmission under the ordinary Subsurface shading model on Deferred', () => {
    const material = Materials.surface({
      shadingModel: 'subsurface',
      baseColor: [1, 1, 1, 1],
      diffuseTransmission: 0.3,
    });
    expect(unsupportedStandardLayers(material, ROOT, true, 'wax')).toMatchObject([
      { parameters: ['diffuseTransmission', 'subsurfaceOpacity'], path: 'deferred' },
    ]);
  });

  it('routes each dropped layer once per World and material publication', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const world = new World();
      const material = standard({ clearcoat: 1 });
      reportUnsupportedStandardLayers(world, material, ROOT, true, () => 'coat');
      reportUnsupportedStandardLayers(world, material, ROOT, true, () => 'coat');
      expect(errors).toHaveBeenCalledTimes(1);
      const [system, error] = errors.mock.calls[0] ?? [];
      expect(system).toBe('[RenderSystem.extract (material-layer-unsupported)]');
      expect(error).toMatchObject({
        code: 'material-layer-unsupported',
        detail: { material: 'coat', layer: 'clearcoat', reason: 'layer-free-root' },
      });
      // A new accepted publication is a new material object.
      reportUnsupportedStandardLayers(world, standard({ clearcoat: 1 }), ROOT, true, () => 'coat');
      expect(errors).toHaveBeenCalledTimes(2);
      reportUnsupportedStandardLayers(undefined, material, ROOT, true, () => 'coat');
      expect(errors).toHaveBeenCalledTimes(2);
    } finally {
      errors.mockRestore();
    }
  });
});
