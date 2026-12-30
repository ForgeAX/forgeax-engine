import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  createMaterialError,
  MATERIAL_ERROR_CODES,
  MATERIAL_ERROR_EXPECTED,
  MATERIAL_ERROR_HINTS,
  type MaterialError,
  type MaterialErrorCode,
  type MaterialErrorFor,
} from '../material/errors.js';

const expectedCodes = [
  'material-output-contract-invalid',
  'material-not-found',
  'material-parent-not-found',
  'material-circular-inheritance',
  'material-inheritance-depth-exceeded',
  'material-child-contract-invalid',
  'material-no-effective-pass',
  'material-value-unknown',
  'material-value-type-mismatch',
  'material-parameter-type-unsupported',
  'material-contract-program-mismatch',
  'shader-module-id-missing',
  'shader-module-id-duplicate',
  'shader-module-not-found',
  'shader-module-namespace-reserved',
  'material-reflection-binding-mismatch',
  'material-specialization-not-cooked',
  'material-specialization-stale-generation',
  'gltf-material-uv-set-missing',
  'material-derived-interface-mismatch',
  'material-texture-coordinate-invalid',
  'material-payload-bounds',
  'material-transmission-contract-invalid',
  'material-physical-contract-invalid',
  'material-tangent-required',
  'material-surface-slot-missing',
  'material-surface-abi-mismatch',
  'material-surface-forbidden-interface',
  'material-parallax-contract-invalid',
  'material-layer-unsupported',
  'material-light-function-contract-invalid',
  'material-light-function-abi-mismatch',
  'material-light-function-forbidden-interface',
] as const;

const expectedPolicy = {
  'material-output-contract-invalid': {
    expected: 'ordered named color outputs with valid formats and independent blend/write states',
    hint: 'repair the material output declaration and bind matching RenderGraph attachments',
  },
  'material-not-found': {
    expected: 'the requested material GUID resolves to a MaterialAsset',
    hint: 'fix the material GUID or register the material before resolving',
  },
  'material-parent-not-found': {
    expected: 'every parent GUID resolves to a MaterialAsset',
    hint: 'fix the parent GUID or include the parent material before resolving',
  },
  'material-circular-inheritance': {
    expected: 'the parent chain is acyclic',
    hint: 'remove the repeated GUID from the parent chain',
  },
  'material-inheritance-depth-exceeded': {
    expected: 'material inheritance depth does not exceed the bounded maximum',
    hint: 'flatten the material inheritance chain to at most the maximum supported depth',
  },
  'material-child-contract-invalid': {
    expected: 'a parent-bearing material child contains only parent, overrides, and switches',
    hint: 'remove domain, colorSpace, passes, parameters, surface, and lightFunction from the child; let the parent root provide the shader and parameter contract',
  },
  'material-no-effective-pass': {
    expected: 'the resolved material has at least one pass',
    hint: 'add a pass to the root material or an inherited parent',
  },
  'material-value-unknown': {
    expected: 'every value name is declared by the effective contract',
    hint: 'remove the value or declare the parameter in the root contract',
  },
  'material-value-type-mismatch': {
    expected: 'each value matches its declared parameter type',
    hint: 'change the value to the declared parameter type. Valid parameter types and value forms: bool (true|false), f32 (finite number), i32 (integer), u32 (integer >= 0), vec2/vec3/vec4/color (array of 2/3/4/4 finite numbers), texture | texture_2d_array | texture_3d | texture_cube | texture_external (asset guid string, integer asset handle, or texture descriptor object). The parameter type is spelled texture, not texture2d.',
  },
  'material-parameter-type-unsupported': {
    expected: 'each material parameter uses a producer-supported ABI type',
    hint: 'replace the boolean parameter with a supported numeric, vector, color, or texture type and recook the material',
  },
  'material-contract-program-mismatch': {
    expected: 'the program satisfies the material contract',
    hint: 'align the program entries with the root contract',
  },
  'shader-module-id-missing': {
    expected: 'each WGSL source declares a module ID',
    hint: 'add a compiler-native module ID declaration to the WGSL source',
  },
  'shader-module-id-duplicate': {
    expected: 'each module ID has one source provenance',
    hint: 'rename one module or remove the duplicate source',
  },
  'shader-module-not-found': {
    expected: 'every referenced module exists in the source catalog',
    hint: 'add the module to the source catalog or fix the reference',
  },
  'shader-module-namespace-reserved': {
    expected: 'user modules use a non-reserved namespace',
    hint: 'choose a module ID outside the reserved namespace',
  },
  'material-reflection-binding-mismatch': {
    expected: 'reflection matches the material contract bindings',
    hint: 'update the contract or WGSL binding and cook again',
  },
  'material-specialization-not-cooked': {
    expected: 'the requested specialization has a cooked artifact',
    hint: 'run the build or development cook path for this selection',
  },
  'material-specialization-stale-generation': {
    expected: 'all specialization dependencies share one generation',
    hint: 'retry after dependent assets and sources settle',
  },
  'gltf-material-uv-set-missing': {
    expected: 'each texture slot references an available primitive UV set',
    hint: 'add the requested UV set to the primitive and re-import it',
  },
  'material-derived-interface-mismatch': {
    expected: 'the generated material interface matches the derived schema interface',
    hint: 'repair the schema or WGSL producer and recook the material',
  },
  'material-texture-coordinate-invalid': {
    expected: 'every texture coordinate record is finite and complete',
    hint: 'repair the texture metadata or coordinates and recook the material',
  },
  'material-payload-bounds': {
    expected: 'every material payload write stays within the derived payload',
    hint: 'repair the derived payload owner before submitting the draw',
  },
  'material-transmission-contract-invalid': {
    expected: 'transmission material values satisfy finite ranges and Forward depth rules',
    hint: 'repair the named transmission value or pass state before publishing the material',
  },
  'material-physical-contract-invalid': {
    expected: 'the Standard physical contract contains complete declared layers and valid passes',
    hint: 'repair the root parameters or pass policy and derive the material again',
  },
  'material-tangent-required': {
    expected: 'the physical material tangent input is complete and valid before draw admission',
    hint: 'provide a finite tangent: vec4 or repair the named normal, UV, and triangle topology inputs',
  },
  'material-surface-slot-missing': {
    expected: 'the Standard material pass has one surface module slot',
    hint: 'add moduleSlots.surface to the Standard pass and recook the material',
  },
  'material-surface-abi-mismatch': {
    expected:
      'the Surface module exports evaluate_surface with the input and output types required by its selected material model',
    hint: 'repair the authored Surface export to the producer-reported ABI and recook the material',
  },
  'material-surface-forbidden-interface': {
    expected: 'the Surface module declares no stage entry, resource binding, or vertex mutation',
    hint: 'remove the forbidden interface from the Surface source and recook the material',
  },
  'material-parallax-contract-invalid': {
    expected:
      'displacementMode parallax has a normalTexture value and no independent metallicTexture value',
    hint: 'parallax needs normalTexture; bumpTexture is ignored in parallax mode',
  },
  'material-layer-unsupported': {
    expected:
      'the Standard program selected for the material evaluates every authored physical layer',
    hint: 'bind the material to a cooked Standard alias that declares the named layer (or keep it on Forward), or remove the authored values',
  },
  'material-light-function-contract-invalid': {
    expected:
      "a Light Function root material declares domain 'light-function' paired with a valid lightFunction.module and no conflicting surface, authored passes, staticSwitches, particleInputs, or subsurfaceProfile",
    hint: "set domain: 'light-function' with a valid lightFunction.module and remove any conflicting surface, authored passes, staticSwitches, particleInputs, or subsurfaceProfile before publishing the material",
  },
  'material-light-function-abi-mismatch': {
    expected:
      'the Light Function module exports fn evaluate_light_function(input: LightFunctionInput) -> vec3<f32>',
    hint: 'repair the authored evaluate_light_function export to match LightFunctionInput -> vec3<f32> and recook the material',
  },
  'material-light-function-forbidden-interface': {
    expected:
      'the Light Function module declares no stage entry, resource binding, or forbidden sceneDepth/GBuffer/worldPosition reads',
    hint: 'remove the forbidden interface from the Light Function source and recook the material',
  },
} satisfies Record<MaterialErrorCode, { expected: string; hint: string }>;

describe('MaterialError policy ownership', () => {
  it('preserves the exact material error tuple and its public type', () => {
    expect(MATERIAL_ERROR_CODES).toEqual(expectedCodes);
    expectTypeOf<typeof MATERIAL_ERROR_CODES>().toEqualTypeOf<typeof expectedCodes>();
    expectTypeOf<MaterialErrorCode>().toEqualTypeOf<(typeof expectedCodes)[number]>();
  });

  it('derives both public projections with byte-identical values and key order', () => {
    expect(Object.keys(MATERIAL_ERROR_EXPECTED)).toEqual(expectedCodes);
    expect(Object.keys(MATERIAL_ERROR_HINTS)).toEqual(expectedCodes);

    for (const code of expectedCodes) {
      expect(MATERIAL_ERROR_EXPECTED[code]).toBe(expectedPolicy[code].expected);
      expect(MATERIAL_ERROR_HINTS[code]).toBe(expectedPolicy[code].hint);
    }
  });

  it('keeps projection types and ordinary object enumerability unchanged', () => {
    expectTypeOf<typeof MATERIAL_ERROR_EXPECTED>().toEqualTypeOf<
      Readonly<Record<MaterialErrorCode, string>>
    >();
    expectTypeOf<typeof MATERIAL_ERROR_HINTS>().toEqualTypeOf<
      Readonly<Record<MaterialErrorCode, string>>
    >();

    for (const projection of [MATERIAL_ERROR_EXPECTED, MATERIAL_ERROR_HINTS]) {
      for (const code of expectedCodes) {
        expect(Object.getOwnPropertyDescriptor(projection, code)).toMatchObject({
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  it('preserves correlated factory output and default/explicit messages', () => {
    const detail = {
      code: 'material-value-type-mismatch',
      material: 'demo',
      parameter: 'baseColor',
      expectedType: 'color',
      actualType: 'texture',
    } as const;
    const defaultMessage = createMaterialError('material-value-type-mismatch', detail);
    const explicitMessage = createMaterialError(
      'material-value-type-mismatch',
      detail,
      'custom diagnostic',
    );

    expectTypeOf(defaultMessage).toEqualTypeOf<MaterialErrorFor<'material-value-type-mismatch'>>();
    expectTypeOf<MaterialError>().toMatchTypeOf<MaterialErrorFor<MaterialErrorCode>>();
    expect(defaultMessage).toEqual({
      code: 'material-value-type-mismatch',
      expected: expectedPolicy['material-value-type-mismatch'].expected,
      hint: expectedPolicy['material-value-type-mismatch'].hint,
      detail,
      message: 'material-value-type-mismatch: each value matches its declared parameter type',
    });
    expect(explicitMessage.message).toBe('custom diagnostic');
    expect(Object.keys(defaultMessage)).toEqual(['code', 'expected', 'hint', 'detail', 'message']);
  });

  it('constructs derived-interface, coordinate, and payload failures with narrowed details', () => {
    const mismatch = createMaterialError('material-derived-interface-mismatch', {
      code: 'material-derived-interface-mismatch',
      stage: 'compile',
      material: 'demo',
      layoutIdentity: 'sha256-expected',
      expectedIdentity: 'sha256-expected',
      actualIdentity: 'sha256-actual',
      parameter: 'roughness',
      action: 'recook',
    });
    const coordinate = createMaterialError('material-texture-coordinate-invalid', {
      code: 'material-texture-coordinate-invalid',
      stage: 'record',
      material: 'demo',
      layoutIdentity: 'sha256-layout',
      parameter: 'albedo',
      slot: 'slot-0',
      reason: 'non-finite',
      action: 'recook',
    });
    const bounds = createMaterialError('material-payload-bounds', {
      code: 'material-payload-bounds',
      stage: 'record',
      material: 'demo',
      layoutIdentity: 'sha256-layout',
      slot: 'slot-0',
      byteOffset: 80,
      byteLength: 16,
      payloadBytes: 96,
      action: 'stop-draw',
    });

    expect(mismatch.detail.action).toBe('recook');
    expect(coordinate.detail.parameter).toBe('albedo');
    expect(bounds.detail.byteOffset + bounds.detail.byteLength).toBe(96);
    expect(mismatch.expected).toBe(expectedPolicy[mismatch.code].expected);
    expect(coordinate.hint).toContain('recook');
    expect(bounds.hint).toContain('payload');
  });
});
