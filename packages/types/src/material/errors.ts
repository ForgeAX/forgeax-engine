import { type ErrorGuidance, errorGuidanceTables } from '../domain-error.js';

export const MATERIAL_ERROR_CODES = [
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

export type MaterialErrorCode = (typeof MATERIAL_ERROR_CODES)[number];

export interface MaterialGenerationVector {
  readonly dependencies: Readonly<Record<string, number>>;
}

export interface MaterialNotFoundDetail {
  readonly code: 'material-not-found';
  readonly material: string;
}

export interface MaterialParentNotFoundDetail {
  readonly code: 'material-parent-not-found';
  readonly leaf: string;
  readonly missingParent: string;
  readonly chain: readonly string[];
}

export interface MaterialCircularInheritanceDetail {
  readonly code: 'material-circular-inheritance';
  readonly leaf: string;
  readonly chain: readonly string[];
}

export interface MaterialInheritanceDepthExceededDetail {
  readonly code: 'material-inheritance-depth-exceeded';
  readonly leaf: string;
  readonly maxDepth: number;
  readonly chain: readonly string[];
}

export interface MaterialChildContractInvalidDetail {
  readonly code: 'material-child-contract-invalid';
  readonly material: string;
  readonly parent: string;
  readonly forbidden: readonly (
    | 'colorSpace'
    | 'passes'
    | 'parameters'
    | 'surface'
    | 'domain'
    | 'lightFunction'
  )[];
  readonly action: 'remove-forbidden-fields';
}

export interface MaterialNoEffectivePassDetail {
  readonly code: 'material-no-effective-pass';
  readonly material: string;
}

export interface MaterialValueUnknownDetail {
  readonly code: 'material-value-unknown';
  readonly material: string;
  readonly parameter: string;
}

export interface MaterialValueTypeMismatchDetail {
  readonly code: 'material-value-type-mismatch';
  readonly material: string;
  readonly parameter: string;
  readonly expectedType: string;
  readonly actualType: string;
}

export interface MaterialParameterTypeUnsupportedDetail {
  readonly code: 'material-parameter-type-unsupported';
  readonly stage: 'cook' | 'runtime';
  readonly material: string;
  readonly parameter: string;
  readonly type: string;
  readonly action: 'use-supported-type';
}

export interface MaterialContractProgramMismatchDetail {
  readonly code: 'material-contract-program-mismatch';
  readonly material: string;
  readonly pass: string;
  readonly program: string;
  readonly expectedProgram: string;
}

export interface ShaderModuleIdMissingDetail {
  readonly code: 'shader-module-id-missing';
  readonly source: string;
}

export interface ShaderModuleIdDuplicateDetail {
  readonly code: 'shader-module-id-duplicate';
  readonly module: string;
  readonly sources: readonly string[];
}

export interface ShaderModuleNotFoundDetail {
  readonly code: 'shader-module-not-found';
  readonly module: string;
  readonly source: string;
}

export interface ShaderModuleNamespaceReservedDetail {
  readonly code: 'shader-module-namespace-reserved';
  readonly module: string;
  readonly namespace: string;
}

export interface MaterialReflectionBindingMismatchDetail {
  readonly code: 'material-reflection-binding-mismatch';
  readonly material: string;
  readonly pass: string;
  readonly parameter: string;
  readonly expected: string;
  readonly actual: string;
}

export interface MaterialSpecializationNotCookedDetail {
  readonly code: 'material-specialization-not-cooked';
  readonly material: string;
  readonly staticSelection: readonly string[];
}

export interface MaterialSpecializationStaleGenerationDetail {
  readonly code: 'material-specialization-stale-generation';
  readonly material: string;
  readonly dependencies: readonly string[];
  readonly observed: MaterialGenerationVector;
  readonly current: MaterialGenerationVector;
}

export interface GltfMaterialUvSetMissingDetail {
  readonly material: string;
  readonly primitive: string;
  readonly slot: string;
  readonly requestedSet: number;
  readonly availableSets: readonly number[];
}

export interface MaterialInterfaceFacts {
  readonly group?: number;
  readonly binding?: number;
  readonly resourceKind?: string;
  readonly member?: string;
  readonly type?: string;
  readonly offset?: number;
  readonly size?: number;
  readonly alignment?: number;
  readonly span?: number;
}

export interface MaterialDerivedInterfaceMismatchDetail {
  readonly code: 'material-derived-interface-mismatch';
  readonly stage: 'compile' | 'cook' | 'extract' | 'record';
  readonly material: string;
  readonly layoutIdentity: string;
  readonly expectedIdentity?: string;
  readonly actualIdentity?: string;
  readonly parameter?: string;
  readonly action: 'recook';
  readonly pass?: string;
  readonly module?: string;
  readonly source?: string;
  readonly context?: Readonly<Record<string, string>>;
  readonly expected?: MaterialInterfaceFacts;
  readonly actual?: MaterialInterfaceFacts;
}

export interface MaterialTextureCoordinateInvalidDetail {
  readonly code: 'material-texture-coordinate-invalid';
  readonly stage: 'compile' | 'cook' | 'extract' | 'record';
  readonly material: string;
  readonly layoutIdentity: string;
  readonly parameter: string;
  readonly slot: string;
  readonly reason: 'missing' | 'non-finite' | 'shape';
  readonly action: 'recook';
}

export interface MaterialPayloadBoundsDetail {
  readonly code: 'material-payload-bounds';
  readonly stage: 'compile' | 'cook' | 'extract' | 'record';
  readonly material: string;
  readonly layoutIdentity: string;
  readonly slot: string;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly payloadBytes: number;
  readonly action: 'stop-draw';
}

export interface MaterialTransmissionContractInvalidDetail {
  readonly code: 'material-transmission-contract-invalid';
  readonly material: string;
  readonly parameter:
    | 'transmission'
    | 'ior'
    | 'thickness'
    | 'dispersion'
    | 'attenuationColor'
    | 'attenuationDistance'
    | 'transmissionTexture'
    | 'thicknessTexture';
  readonly reason: 'non-finite' | 'range' | 'shape' | 'blend' | 'depth-write';
  readonly actual?: unknown;
}

export type MaterialPhysicalLayer =
  | 'clearcoat'
  | 'anisotropy'
  | 'sheen'
  | 'iridescence'
  | 'specular'
  | 'diffuseTransmission'
  | 'root';

export interface MaterialPhysicalContractInvalidDetail {
  readonly code: 'material-physical-contract-invalid';
  readonly material: string;
  readonly layer: MaterialPhysicalLayer;
  readonly missing?: readonly string[];
  readonly conflicting?: readonly string[];
  readonly pass?: string;
  readonly reason: 'incomplete-layer' | 'deferred-pass';
}

/**
 * A selected program silently cannot evaluate an authored layer. Reported once
 * per material publication as a warning; the material still renders without it.
 */
export interface MaterialLayerUnsupportedDetail {
  readonly code: 'material-layer-unsupported';
  readonly material: string;
  readonly layer: MaterialPhysicalLayer;
  readonly parameters: readonly string[];
  readonly program: string;
  /** Render path that drops the layer. */
  readonly path: 'forward-and-deferred' | 'deferred';
  readonly reason: 'layer-free-root' | 'custom-data-owned-by-subsurface';
}

export interface MaterialTangentRequiredDetail {
  readonly code: 'material-tangent-required';
  readonly material: string;
  readonly mesh: string;
  readonly layer: string;
  readonly uv: string;
  readonly attributes: readonly string[];
  readonly reason: string;
}

export interface MaterialParallaxContractInvalidDetail {
  readonly code: 'material-parallax-contract-invalid';
  readonly material: string;
  readonly parameter: 'displacementMode';
  readonly field: 'normalTexture' | 'metallicTexture';
  readonly action: 'provide-normal-texture' | 'use-packed-metallic-roughness';
}

export interface MaterialSurfaceSlotMissingDetail {
  readonly code: 'material-surface-slot-missing';
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly slot: 'surface';
  readonly action: 'add-surface-slot';
}

export interface MaterialSurfaceAbiMismatchDetail {
  readonly code: 'material-surface-abi-mismatch';
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly slot: 'surface';
  readonly expected: string;
  readonly actual: string;
  readonly action: 'repair-surface-export';
}

export interface MaterialSurfaceForbiddenInterfaceDetail {
  readonly code: 'material-surface-forbidden-interface';
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly slot: 'surface';
  readonly interface:
    | 'fragment-entry'
    | 'vertex-entry'
    | 'compute-entry'
    | 'resource-binding'
    | 'engine-entry'
    | 'vertex-position-mutation';
  readonly action: 'remove-forbidden-interface';
}

export interface MaterialLightFunctionContractInvalidDetail {
  readonly code: 'material-light-function-contract-invalid';
  readonly material: string;
  readonly reason: 'surface-conflict' | 'invalid-declaration' | 'unsupported-domain';
  readonly action: 'repair-light-function-contract';
}

export interface MaterialLightFunctionAbiMismatchDetail {
  readonly code: 'material-light-function-abi-mismatch';
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly slot: 'light_function';
  readonly expected: string;
  readonly actual: string;
  readonly action: 'repair-light-function-export';
}

export interface MaterialLightFunctionForbiddenInterfaceDetail {
  readonly code: 'material-light-function-forbidden-interface';
  readonly material: string;
  readonly pass: string;
  readonly source: string;
  readonly slot: 'light_function';
  readonly interface:
    | 'fragment-entry'
    | 'vertex-entry'
    | 'compute-entry'
    | 'resource-binding'
    | 'engine-entry'
    | 'scene-depth'
    | 'gbuffer'
    | 'world-position';
  readonly action: 'remove-forbidden-interface';
}

export interface MaterialOutputContractInvalidDetail {
  readonly code: 'material-output-contract-invalid';
  readonly material: string;
  readonly pass: string;
  readonly location: number;
  readonly reason: string;
}

interface MaterialErrorDetailByCode {
  readonly 'material-output-contract-invalid': MaterialOutputContractInvalidDetail;
  readonly 'material-not-found': MaterialNotFoundDetail;
  readonly 'material-parent-not-found': MaterialParentNotFoundDetail;
  readonly 'material-circular-inheritance': MaterialCircularInheritanceDetail;
  readonly 'material-inheritance-depth-exceeded': MaterialInheritanceDepthExceededDetail;
  readonly 'material-child-contract-invalid': MaterialChildContractInvalidDetail;
  readonly 'material-no-effective-pass': MaterialNoEffectivePassDetail;
  readonly 'material-value-unknown': MaterialValueUnknownDetail;
  readonly 'material-value-type-mismatch': MaterialValueTypeMismatchDetail;
  readonly 'material-parameter-type-unsupported': MaterialParameterTypeUnsupportedDetail;
  readonly 'material-contract-program-mismatch': MaterialContractProgramMismatchDetail;
  readonly 'shader-module-id-missing': ShaderModuleIdMissingDetail;
  readonly 'shader-module-id-duplicate': ShaderModuleIdDuplicateDetail;
  readonly 'shader-module-not-found': ShaderModuleNotFoundDetail;
  readonly 'shader-module-namespace-reserved': ShaderModuleNamespaceReservedDetail;
  readonly 'material-reflection-binding-mismatch': MaterialReflectionBindingMismatchDetail;
  readonly 'material-specialization-not-cooked': MaterialSpecializationNotCookedDetail;
  readonly 'material-specialization-stale-generation': MaterialSpecializationStaleGenerationDetail;
  readonly 'gltf-material-uv-set-missing': GltfMaterialUvSetMissingDetail;
  readonly 'material-derived-interface-mismatch': MaterialDerivedInterfaceMismatchDetail;
  readonly 'material-texture-coordinate-invalid': MaterialTextureCoordinateInvalidDetail;
  readonly 'material-payload-bounds': MaterialPayloadBoundsDetail;
  readonly 'material-transmission-contract-invalid': MaterialTransmissionContractInvalidDetail;
  readonly 'material-physical-contract-invalid': MaterialPhysicalContractInvalidDetail;
  readonly 'material-tangent-required': MaterialTangentRequiredDetail;
  readonly 'material-surface-slot-missing': MaterialSurfaceSlotMissingDetail;
  readonly 'material-surface-abi-mismatch': MaterialSurfaceAbiMismatchDetail;
  readonly 'material-surface-forbidden-interface': MaterialSurfaceForbiddenInterfaceDetail;
  readonly 'material-parallax-contract-invalid': MaterialParallaxContractInvalidDetail;
  readonly 'material-layer-unsupported': MaterialLayerUnsupportedDetail;
  readonly 'material-light-function-contract-invalid': MaterialLightFunctionContractInvalidDetail;
  readonly 'material-light-function-abi-mismatch': MaterialLightFunctionAbiMismatchDetail;
  readonly 'material-light-function-forbidden-interface': MaterialLightFunctionForbiddenInterfaceDetail;
}

export type MaterialErrorDetail = MaterialErrorDetailByCode[MaterialErrorCode];

export type MaterialErrorFor<C extends MaterialErrorCode> = {
  readonly code: C;
  readonly expected: string;
  readonly hint: string;
  readonly detail: MaterialErrorDetailByCode[C];
  readonly message: string;
};

export type MaterialError = {
  [C in MaterialErrorCode]: MaterialErrorFor<C>;
}[MaterialErrorCode];

/** Per-field hints for `material-parallax-contract-invalid`; the policy hint is the normal-map case. */
export const MATERIAL_PARALLAX_HINTS = {
  normalTexture: 'parallax needs normalTexture; bumpTexture is ignored in parallax mode',
  metallicTexture:
    'parallax hosts its fragment height in the metallic pair; use packed metallicRoughnessTexture instead of metallicTexture',
} as const satisfies Readonly<Record<MaterialParallaxContractInvalidDetail['field'], string>>;

const MATERIAL_ERROR_POLICY: Record<MaterialErrorCode, ErrorGuidance> = /* @__PURE__ */ (() => ({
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
  'material-output-contract-invalid': {
    expected: 'ordered named color outputs with valid formats and independent blend/write states',
    hint: 'repair the material output declaration and bind matching RenderGraph attachments',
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
    hint: MATERIAL_PARALLAX_HINTS.normalTexture,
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
}))();
const MATERIAL_ERROR_GUIDANCE = /* @__PURE__ */ errorGuidanceTables(
  MATERIAL_ERROR_POLICY,
  MATERIAL_ERROR_CODES,
);
export const MATERIAL_ERROR_EXPECTED: Readonly<Record<MaterialErrorCode, string>> =
  /* @__PURE__ */ (() => MATERIAL_ERROR_GUIDANCE.expected)();
export const MATERIAL_ERROR_HINTS: Readonly<Record<MaterialErrorCode, string>> =
  /* @__PURE__ */ (() => MATERIAL_ERROR_GUIDANCE.hints)();

export function createMaterialError<C extends MaterialErrorCode>(
  code: C,
  detail: MaterialErrorDetailByCode[C],
  message = `${code}: ${MATERIAL_ERROR_EXPECTED[code]}`,
): MaterialErrorFor<C> {
  return {
    code,
    expected: MATERIAL_ERROR_EXPECTED[code],
    hint: MATERIAL_ERROR_HINTS[code],
    detail,
    message,
  };
}
