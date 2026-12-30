import type { MaterialAsset, MaterialRootAsset, MaterialValue } from './asset.js';

/** Standard PBR material static switches supported directly by built-in Standard surfaces. */
export const STANDARD_MATERIAL_STATIC_SWITCH_NAMES = [
  'textures',
  'normalMapping',
  'displacement',
  'clearcoat',
  'sheen',
  'anisotropy',
  'iridescence',
  'diffuseTransmission',
  'twoSidedFoliage',
  'cloth',
  'hair',
  'eye',
  'subsurface',
  'preintegratedSkin',
  'transmission',
  'thinTranslucent',
  'subsurfaceDiffusion',
  'alphaClipping',
  'alphaHash',
  'triplanarProjection',
  'objectSpaceNormal',
  'directMultiscattering',
  // Standard split-sum environment BRDF defaults to the analytic fit.
  // Explicit false compiles the preintegrated LUT fetch.
  // Selects code only, never the ABI.
  'environmentBrdfApprox',
  /** Curvature roughening for smooth normals. Disable only on known flat surfaces. */
  'specularAa',
  /** Opt into the cheaper joint visibility and single-scatter fit for Forward. */
  'mobileBrdf',
] as const;

/** Opt-in water simulation runtime static switches (disabled by default). */
export const WATER_MATERIAL_STATIC_SWITCH_NAMES = [
  'waterBakedSimulation',
  'waterFluidSimulation',
  'waterOceanPatch',
] as const;

/** Author choices select compiled material features; they never enter uniform values. */
export const MATERIAL_STATIC_SWITCH_NAMES = [
  ...STANDARD_MATERIAL_STATIC_SWITCH_NAMES,
  ...WATER_MATERIAL_STATIC_SWITCH_NAMES,
] as const;

const STANDARD_MATERIAL_STATIC_SWITCH_SET: ReadonlySet<string> = new Set(
  STANDARD_MATERIAL_STATIC_SWITCH_NAMES,
);
const WATER_MATERIAL_STATIC_SWITCH_SET: ReadonlySet<string> = new Set(
  WATER_MATERIAL_STATIC_SWITCH_NAMES,
);

/** Whether a static switch belongs to the built-in Standard surface contract. */
export function isStandardStaticSwitchName(name: string): boolean {
  return STANDARD_MATERIAL_STATIC_SWITCH_SET.has(name);
}

/** Whether a static switch belongs to the built-in Single-Layer Water surface contract. */
export function isWaterStaticSwitchName(name: string): boolean {
  return WATER_MATERIAL_STATIC_SWITCH_SET.has(name);
}

export type MaterialStaticSwitchName = (typeof MATERIAL_STATIC_SWITCH_NAMES)[number];
export type MaterialStaticSwitches = Readonly<Partial<Record<MaterialStaticSwitchName, boolean>>>;

/**
 * Optional physical layers are compiled only after an explicit author opt-in.
 * Diffuse transmission is not optional code: every Standard root evaluates its
 * scalar lobe behind a factor branch on Forward and Deferred (Two-Sided
 * Foliage G-buffer data), so authored values are kept unless an author sets
 * `diffuseTransmission: false`.
 */
export const STANDARD_OPTIONAL_LAYER_SWITCHES = {
  clearcoat: false,
  sheen: false,
  anisotropy: false,
  iridescence: false,
} as const satisfies MaterialStaticSwitches;

const STANDARD_ROOT_MODULES = new Set([
  'forgeax::default-standard-pbr',
  'forgeax::pbr-skin',
  'forgeax_material::standard',
  'forgeax_material::terrain',
  'forgeax_material::pbr-skin',
]);

const BUILTIN_STANDARD_SURFACE_MODULES: ReadonlySet<string> = new Set([
  '',
  'forgeax::standard_surface',
  'forgeax_material::standard_surface',
  'forgeax::default_standard_surface',
  'forgeax_material::default_standard_surface',
  'forgeax_material::opaque_surface',
  'forgeax::default-standard-pbr',
]);

export type BuiltinStandardSurfaceCandidate = {
  readonly domain?: string;
  readonly surface?: { readonly model?: string; readonly module?: string };
  readonly passes?: readonly {
    readonly program: {
      readonly module: string;
      readonly moduleSlots?: Readonly<Record<string, string>>;
    };
    readonly renderState?: {
      readonly tags?: Readonly<Record<string, unknown>>;
    };
  }[];
};

function hasInlineSurfaceWgslTag(pass: {
  readonly program?: { readonly moduleSlots?: Readonly<Record<string, string>> };
  readonly renderState?: { readonly tags?: Readonly<Record<string, unknown>> };
}): boolean {
  const slot = pass.program?.moduleSlots?.surface;
  if (typeof slot !== 'string' || !slot.startsWith('inline::surface_')) return false;
  const raw = pass.renderState?.tags?.SurfaceWgsl;
  return typeof raw === 'string' && raw.trim().length > 0;
}

/** Shared ownership predicate for Standard authoring and publication. */
export function isStandardRootModule(module: string): boolean {
  return STANDARD_ROOT_MODULES.has(module);
}

/**
 * Whether an authored material targets the built-in Standard PBR surface or a
 * self-contained runtime inline `surfaceWgsl` hook (so runtime admission can
 * synthesize it directly without a pre-cooked Pack specialization).
 */
export function isBuiltinStandardRuntimeSurface(
  asset: BuiltinStandardSurfaceCandidate | undefined,
): boolean {
  if (asset?.domain !== 'surface' || !Array.isArray(asset.passes) || asset.passes.length === 0) {
    return false;
  }
  const direct = asset.surface?.module;
  if (typeof direct === 'string' && !BUILTIN_STANDARD_SURFACE_MODULES.has(direct)) return false;
  for (const pass of asset.passes) {
    const slot = pass.program?.moduleSlots?.surface;
    if (
      typeof slot === 'string' &&
      !BUILTIN_STANDARD_SURFACE_MODULES.has(slot) &&
      !hasInlineSurfaceWgslTag(pass)
    ) {
      return false;
    }
  }
  return asset.passes.some((pass) => isStandardRootModule(pass.program.module));
}

/**
 * Whether an authored material targets the built-in Single-Layer Water surface
 * (`forgeax::single-layer-water` + `forgeax_material::water_surface`), whose
 * runtime surface-model provider compiles its static-switch variants on demand.
 */
export function isBuiltinWaterRuntimeSurface(
  asset: BuiltinStandardSurfaceCandidate | undefined,
): boolean {
  if (asset?.domain !== 'surface' || !Array.isArray(asset.passes) || asset.passes.length === 0) {
    return false;
  }
  if (
    asset.surface?.model !== 'single-layer-water' ||
    asset.surface?.module !== 'forgeax_material::water_surface'
  ) {
    return false;
  }
  return asset.passes.some((pass) => pass.program.module === 'forgeax::single-layer-water');
}

/** Resolve choices after inheritance; runtime weights never select a layer. */
export function standardMaterialStaticSwitches(
  authored?: MaterialStaticSwitches,
): MaterialStaticSwitches {
  return { ...STANDARD_OPTIONAL_LAYER_SWITCHES, ...authored };
}

const DISABLE_BY_PREFIX: readonly (readonly [MaterialStaticSwitchName, string])[] = [
  ['clearcoat', 'clearcoat'],
  ['sheen', 'sheen'],
  ['anisotropy', 'anisotropy'],
  ['iridescence', 'iridescence'],
  ['diffuseTransmission', 'diffuseTransmission'],
  ['displacement', 'displacement'],
  ['triplanarProjection', 'triplanar'],
];

const DISABLE_BY_NAMES: readonly (readonly [MaterialStaticSwitchName, readonly string[]])[] = [
  [
    'transmission',
    [
      'transmission',
      'transmissionTexture',
      'thickness',
      'thicknessTexture',
      'dispersion',
      'attenuationColor',
      'attenuationDistance',
    ],
  ],
  ['normalMapping', ['normalTexture', 'bumpTexture', 'clearcoatNormalTexture']],
  ['subsurfaceDiffusion', ['profileShapeMm', 'scatterMask']],
  ['alphaClipping', ['alphaCutoff']],
  ['alphaHash', ['alphaHash']],
  ['objectSpaceNormal', ['normalMapSpace']],
  ['directMultiscattering', ['directMultiscatteringLut']],
];

const REQUIRE_TRUE_NAMES: readonly (readonly [MaterialStaticSwitchName, readonly string[]])[] = [
  ['waterOceanPatch', ['waterOceanPatchTexture']],
];

/** Authored declarations survive; the selected graph derives the compiled ABI. */
export function standardMaterialParameterEnabled(
  parameter: { readonly name: string; readonly type: string },
  switches: MaterialStaticSwitches | undefined,
): boolean {
  if (switches === undefined) return true;
  const { name, type } = parameter;
  if ((type === 'texture' || type.startsWith('texture')) && switches.textures === false)
    return false;
  if (DISABLE_BY_PREFIX.some(([sw, prefix]) => switches[sw] === false && name.startsWith(prefix)))
    return false;
  if (DISABLE_BY_NAMES.some(([sw, names]) => switches[sw] === false && names.includes(name)))
    return false;
  if (REQUIRE_TRUE_NAMES.some(([sw, names]) => switches[sw] !== true && names.includes(name)))
    return false;
  return true;
}

/** Validate the closed author vocabulary at source and publication boundaries. */
export function isMaterialStaticSwitches(value: unknown): value is MaterialStaticSwitches {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([name, enabled]) =>
        (MATERIAL_STATIC_SWITCH_NAMES as readonly string[]).includes(name) &&
        typeof enabled === 'boolean',
    )
  );
}

/** Cook the active contract without mutating author assets or inherited values. */
export function selectMaterialStaticContract(
  asset: MaterialRootAsset,
  standardSource?: boolean,
): MaterialRootAsset;
export function selectMaterialStaticContract(
  asset: MaterialAsset,
  standardSource?: boolean,
): MaterialAsset;
export function selectMaterialStaticContract(
  asset: MaterialAsset,
  standardSource = asset.passes?.some((pass) => isStandardRootModule(pass.program.module)) ?? false,
): MaterialAsset {
  if (asset.parameters === undefined) return asset;
  const standard = standardSource;
  const switches = standard
    ? standardMaterialStaticSwitches(asset.staticSwitches)
    : asset.staticSwitches;
  if (switches === undefined) return asset;
  const featureParameters = asset.parameters.filter((parameter) =>
    standardMaterialParameterEnabled(parameter, switches),
  );
  const stock =
    standard &&
    (asset.surface?.module === undefined ||
      asset.surface.module === 'forgeax_material::default_standard_surface') &&
    asset.passes?.every(
      (pass) =>
        pass.program.moduleSlots?.surface === undefined ||
        pass.program.moduleSlots.surface === 'forgeax_material::default_standard_surface' ||
        pass.program.moduleSlots.surface === 'forgeax_material::opaque_surface',
    );
  const names = new Set(featureParameters.map((parameter) => parameter.name));
  const dependencies: Readonly<Record<string, readonly string[]>> = {
    alphaChannel: ['alphaTexture'],
    metallicChannel: ['metallicTexture', 'metallicRoughnessTexture'],
    roughnessChannel: ['roughnessTexture', 'metallicRoughnessTexture'],
    occlusionStrength: ['occlusionTexture'],
    normalScale: ['normalTexture'],
    clearcoatNormalScale: ['clearcoatNormalTexture'],
    bumpScale: ['bumpTexture'],
    displacementScale: ['displacementTexture'],
    displacementBias: ['displacementTexture'],
    displacementMode: ['displacementTexture'],
    normalMapSpace: ['normalTexture'],
    triplanarSpace: [
      'baseColorTexture',
      'metallicRoughnessTexture',
      'metallicTexture',
      'roughnessTexture',
      'alphaTexture',
      'normalTexture',
      'emissiveTexture',
      'occlusionTexture',
    ],
    triplanarScale: ['triplanarSpace'],
    triplanarSharpness: ['triplanarSpace'],
  };
  // Dead channel selectors have no stock Surface consumer. Custom Surfaces
  // retain their declared fields, including names that resemble stock inputs.
  if (stock) {
    names.delete('aoChannel');
    names.delete('extraChannel');
    for (const [name, maps] of Object.entries(dependencies)) {
      if (!maps.some((map) => names.has(map))) names.delete(name);
    }
  }
  const parameters = featureParameters.filter((parameter) => names.has(parameter.name));
  const active = new Set(parameters.map((parameter) => parameter.name));
  const values: Record<string, MaterialValue | null> = {};
  for (const [name, value] of Object.entries(asset.values ?? {})) {
    if (active.has(name)) values[name] = value;
  }
  return { ...asset, staticSwitches: switches, parameters, values } as MaterialAsset;
}
