import { describe, expect, it } from 'vitest';
import {
  createMaterialSpecializationKey,
  type MaterialSpecializationKeyInput,
} from '../material/specialization-key.js';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT } from '../material/variant-context.js';
import { stockShaderVariants } from '../stock-shader-families.js';

const basePass = {
  name: 'forward',
  module: 'game::custom_surface',
  entries: { vertex: 'vs_main', fragment: 'fs_main' },
  sourceClosure: {
    'game::custom_surface':
      '@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }',
    'game::helper': 'fn tint() -> vec3<f32> { return vec3<f32>(1.0); }',
  },
  defs: { ALPHA_MASK: false },
  moduleSlots: { surface: 'game::custom_surface' },
  renderState: { cullMode: 'back' },
};

const baseInput: MaterialSpecializationKeyInput = {
  contractHash: 'sha256:layout-v1',
  passes: [basePass],
  vertexInputs: [{ semantic: 'position', location: 0, format: 'float32x3' }],
  versions: {
    profile: 'forgeax-material-wgsl-v1',
    adapter: 'webgpu',
    compiler: 'naga-oil-1',
  },
  variantContext: DEFAULT_MATERIAL_VARIANT_CONTEXT,
};

describe('shader specialization key hygiene (Task 09)', () => {
  it('reuses identical program identity when only non-structural metadata (path/generation) varies', () => {
    const first = createMaterialSpecializationKey({
      ...baseInput,
      path: 'a.mat.json',
      generation: 1,
    });
    const second = createMaterialSpecializationKey({
      ...baseInput,
      path: 'b.mat.json',
      generation: 42,
    });
    expect(second.digest).toBe(first.digest);
    expect(second.preimage).toBe(first.preimage);
  });

  it('invalidates program identity on structural define changes or included module edits', () => {
    const baseline = createMaterialSpecializationKey(baseInput);
    const defineChanged = createMaterialSpecializationKey({
      ...baseInput,
      passes: [
        {
          ...basePass,
          defs: { ALPHA_MASK: true },
        },
      ],
    });
    const includeChanged = createMaterialSpecializationKey({
      ...baseInput,
      passes: [
        {
          ...basePass,
          sourceClosure: {
            ...basePass.sourceClosure,
            'game::helper': 'fn tint() -> vec3<f32> { return vec3<f32>(0.5); }',
          },
        },
      ],
    });
    expect(defineChanged.digest).not.toBe(baseline.digest);
    expect(includeChanged.digest).not.toBe(baseline.digest);
    expect(defineChanged.digest).not.toBe(includeChanged.digest);
  });

  it('omits retired sprite stock shader family expansion (D46)', () => {
    expect(
      stockShaderVariants(
        'sprite.wgsl',
        '#define_import_path forgeax_material::sprite\n#ifdef SPRITE_LIT\n#endif\n',
      ),
    ).toBeUndefined();
  });
});
