import { color } from '@forgeax/engine-math';
import {
  DEFAULT_STANDARD_PBR_PARAM_SCHEMA,
  STANDARD_PARALLAX_HEIGHT_PAIR,
} from '@forgeax/engine-shader';
import type {
  MaterialColorSpace,
  MaterialParameter,
  MaterialPass,
  MaterialRenderState,
  MaterialRootAsset,
  MaterialSceneDepth,
  MaterialStaticSwitches,
  MaterialValue,
} from '@forgeax/engine-types';
import {
  DEFAULT_SKIN_PROFILE,
  deriveStandardLayerPlan,
  MATERIAL_PARALLAX_HINTS,
  RenderQueue,
  STANDARD_DISPLACEMENT_MODES,
  STANDARD_MATERIAL_PARAM_SCHEMA,
  type StandardDisplacementMode,
  standardMaterialStaticSwitches,
  standardSurfaceParameters,
  subsurfaceProfileShape,
  unlitMaterialParameters,
} from '@forgeax/engine-types';
import {
  DEFAULT_STANDARD_SURFACE_MODULE,
  projectStandardSurfacePasses,
} from './assembly/material/surface-projection';
import { shadowCasterRenderState } from './material-render-state';

export type MaterialTransmissionValidationReason = 'non-finite' | 'range' | 'shape';

export type MaterialAuthoringValidationReason = 'non-finite' | 'range' | 'shape' | 'conflict';

function materialAuthoringHint(
  parameter: MaterialAuthoringContractError['detail']['parameter'],
  reason: MaterialAuthoringValidationReason,
  actual?: unknown,
): string {
  if (reason === 'conflict' && parameter === 'displacementMode') {
    return MATERIAL_PARALLAX_HINTS[
      actual === 'metallicTexture' ? 'metallicTexture' : 'normalTexture'
    ];
  }
  if (reason === 'conflict') {
    return parameter === 'triplanar'
      ? `remove triplanar, normalMapSpace 'object', alpha masking (alphaCutoff, alphaHash) or the slots it cannot project (${TRIPLANAR_UNSUPPORTED_SLOTS.join(', ')}); depth, shadow and temporal coverage sample by UV`
      : 'remove normalMapSpace or bumpTexture; an object-space normal map replaces the height-derived normal';
  }
  switch (parameter) {
    case 'profileShapeMm':
      return 'set profileShapeMm to three finite RGB support radii in [0, 12] millimetres';
    case 'scatterMask':
      return 'set scatterMask to a finite number in [0, 1] before publishing the material';
    case 'normalScale':
      return 'set normalScale to two finite numbers [x, y] before publishing the material';
    case 'triplanar':
      return "set triplanar to { space: 'world' | 'object', scale > 0, sharpness >= 1 } before publishing the material";
    case 'normalMapSpace':
      return "set normalMapSpace to 'tangent' or 'object' before publishing the material";
    case 'displacementMode':
      return "set displacementMode to 'vertex' or 'parallax' before publishing the material";
    case 'directMultiscattering':
      return "set directMultiscattering to 'fit' or 'lut' before publishing the material";
    case 'alphaCutoff':
      return 'set alphaCutoff to a finite number in [0, 1] before publishing the material';
    default:
      return `set ${parameter} to a finite number before publishing the material`;
  }
}

/**
 * Slots that keep UV sampling: height maps displace/perturb along the UV
 * tangent frame, and the specular/transmission/physical layers are sampled
 * outside the projected base Surface.
 */
const TRIPLANAR_UNSUPPORTED_SLOTS = [
  'bumpTexture',
  'displacementTexture',
  'specularTexture',
  'specularColorTexture',
  'transmissionTexture',
  'thicknessTexture',
  'clearcoatTexture',
  'clearcoatRoughnessTexture',
  'clearcoatNormalTexture',
  'anisotropyTexture',
  'sheenColorTexture',
  'sheenRoughnessTexture',
  'iridescenceTexture',
  'iridescenceThicknessTexture',
  'diffuseTransmissionTexture',
  'diffuseTransmissionColorTexture',
] as const;

/** Structured authoring failure for a built-in Standard material parameter. */
export class MaterialAuthoringContractError extends Error {
  readonly code = 'material-authoring-contract-invalid' as const;
  readonly expected =
    'Standard material authoring values are finite and within their declared ranges';
  readonly hint: string;
  readonly detail: {
    readonly code: 'material-authoring-contract-invalid';
    readonly material: 'Standard';
    readonly parameter:
      | 'alphaClip'
      | 'alphaCutoff'
      | 'normalScale'
      | 'bumpScale'
      | 'displacementScale'
      | 'displacementBias'
      | 'displacementMode'
      | 'triplanar'
      | 'normalMapSpace'
      | 'flatShading'
      | 'directMultiscattering'
      | 'profileShapeMm'
      | 'scatterMask';
    readonly reason: MaterialAuthoringValidationReason;
    readonly actual?: unknown;
  };

  constructor(
    parameter: MaterialAuthoringContractError['detail']['parameter'],
    reason: MaterialAuthoringValidationReason,
    actual?: unknown,
  ) {
    super(`Materials.standard: ${parameter} violates the authoring contract (${reason})`);
    this.name = 'MaterialAuthoringContractError';
    this.hint = materialAuthoringHint(parameter, reason, actual);
    this.detail = {
      code: 'material-authoring-contract-invalid',
      material: 'Standard',
      parameter,
      reason,
      ...(actual === undefined ? {} : { actual }),
    };
  }
}

/** Structured authoring failure for the Standard transmission contract. */
export class MaterialTransmissionContractError extends Error {
  readonly code = 'material-transmission-contract-invalid' as const;
  readonly expected = 'transmission material values satisfy finite ranges and Forward depth rules';
  readonly hint =
    'repair the named transmission value or pass state before publishing the material';
  readonly detail: {
    readonly code: 'material-transmission-contract-invalid';
    readonly material: 'Standard';
    readonly parameter:
      | 'transmission'
      | 'ior'
      | 'thickness'
      | 'attenuationColor'
      | 'attenuationDistance';
    readonly reason: MaterialTransmissionValidationReason;
    readonly actual?: unknown;
  };

  constructor(
    parameter: (typeof MaterialTransmissionContractError.prototype.detail)['parameter'],
    reason: MaterialTransmissionValidationReason,
    actual?: unknown,
  ) {
    super(`Materials.standard: ${parameter} violates the transmission contract (${reason})`);
    this.name = 'MaterialTransmissionContractError';
    this.detail = {
      code: 'material-transmission-contract-invalid',
      material: 'Standard',
      parameter,
      reason,
      ...(actual === undefined ? {} : { actual }),
    };
  }
}

export const SPRITE_PREMULTIPLIED_ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

/**
 * Additive light: UE `BLEND_Additive` (colour One + One). With premultiplied
 * output the draw adds `color * opacity` and leaves destination alpha unchanged,
 * so the result does not depend on draw order.
 */
export const ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
};

const UNLIT_MODULE = 'forgeax_material::unlit';
const SPRITE_MODULE = 'forgeax_material::sprite';

export type MaterialColorTuple3 = readonly [number, number, number];
export type MaterialColorTuple4 = readonly [number, number, number, number];
export type MaterialColorInput3 = MaterialColorTuple3 | string | number;
export type MaterialColorInput4 = MaterialColorTuple4 | string | number;

function colorHexFromNumber(value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
    throw new Error(`material color number must be an integer in [0, 0xffffff], got ${value}`);
  }
  return `#${value.toString(16).padStart(6, '0')}`;
}

function linearColorFromInput(
  input: MaterialColorInput3 | MaterialColorInput4,
  channels: 3 | 4,
): readonly number[] {
  if (typeof input === 'number' || typeof input === 'string') {
    const parsed = color.create();
    color.fromCss(parsed, typeof input === 'number' ? colorHexFromNumber(input) : input);
    return channels === 3
      ? [parsed[0] as number, parsed[1] as number, parsed[2] as number]
      : Array.from(parsed);
  }
  if (input.length !== channels) {
    throw new Error(`material color tuple must contain ${channels} channels, got ${input.length}`);
  }
  return [...input];
}

/** Convert an explicit sRGB numeric tuple into the linear tuple factories store. */
export function srgb(input: MaterialColorTuple3): MaterialColorTuple3;
export function srgb(input: MaterialColorTuple4): MaterialColorTuple4;
export function srgb(input: readonly number[]): readonly number[] {
  if (input.length !== 3 && input.length !== 4) {
    throw new Error(`sRGB material color tuple must contain 3 or 4 channels, got ${input.length}`);
  }
  const parsed = color.create(input[0] ?? 0, input[1] ?? 0, input[2] ?? 0, input[3] ?? 1);
  color.srgbToLinear(parsed, parsed);
  return input.length === 3
    ? [parsed[0] as number, parsed[1] as number, parsed[2] as number]
    : [parsed[0] as number, parsed[1] as number, parsed[2] as number, parsed[3] as number];
}

/**
 * Convert an explicit Display P3 (sRGB transfer, P3 primaries) tuple into the linear
 * Rec.709 tuple factories store. Colors outside Rec.709 keep negative components so a
 * `display-p3` renderer output re-encodes them exactly; an sRGB output clips them.
 */
export function displayP3(input: MaterialColorTuple3): MaterialColorTuple3;
export function displayP3(input: MaterialColorTuple4): MaterialColorTuple4;
export function displayP3(input: readonly number[]): readonly number[] {
  if (input.length !== 3 && input.length !== 4) {
    throw new Error(
      `Display P3 material color tuple must contain 3 or 4 channels, got ${input.length}`,
    );
  }
  const parsed = color.create(input[0] ?? 0, input[1] ?? 0, input[2] ?? 0, input[3] ?? 1);
  color.displayP3ToLinear(parsed, parsed);
  return input.length === 3
    ? [parsed[0] as number, parsed[1] as number, parsed[2] as number]
    : [parsed[0] as number, parsed[1] as number, parsed[2] as number, parsed[3] as number];
}

function addStandardTextureNames(names: Set<string>, opts: StandardOpts): void {
  // Loading state does not select the compiled sampling path. An authored
  // but not-yet-resident slot still needs its fallback.
  for (const parameter of DEFAULT_STANDARD_PBR_PARAM_SCHEMA) {
    if (
      parameter.type === 'texture2d' &&
      opts[parameter.name as keyof StandardOpts] !== undefined
    ) {
      names.add(parameter.name);
    }
  }
  // The cooked fragment stage borrows this pair for the authored height.
  if (opts.displacementMode === 'parallax' && opts.displacementTexture !== undefined) {
    names.add(STANDARD_PARALLAX_HEIGHT_PAIR.host);
  }
}

function standardParameters(
  colorSpace: MaterialColorSpace,
  opts: StandardOpts,
): readonly MaterialParameter[] {
  const physicalNames = new Set<string>();
  const addPhysical = (...names: readonly string[]) => {
    for (const name of names) physicalNames.add(name);
  };
  if (
    opts.clearcoat !== undefined ||
    opts.clearcoatRoughness !== undefined ||
    opts.clearcoatNormalScale !== undefined ||
    opts.clearcoatTexture !== undefined ||
    opts.clearcoatRoughnessTexture !== undefined ||
    opts.clearcoatNormalTexture !== undefined
  ) {
    addPhysical(
      'clearcoat',
      'clearcoatRoughness',
      'clearcoatNormalScale',
      ...(opts.clearcoatTexture === undefined ? [] : ['clearcoatTexture']),
      ...(opts.clearcoatRoughnessTexture === undefined ? [] : ['clearcoatRoughnessTexture']),
      ...(opts.clearcoatNormalTexture === undefined ? [] : ['clearcoatNormalTexture']),
    );
  }
  if (
    opts.anisotropyStrength !== undefined ||
    opts.anisotropyRotation !== undefined ||
    opts.anisotropyTexture !== undefined
  ) {
    addPhysical('anisotropyStrength', 'anisotropyRotation');
    if (opts.anisotropyTexture !== undefined) addPhysical('anisotropyTexture');
  }
  if (
    opts.sheenColor !== undefined ||
    opts.sheenRoughness !== undefined ||
    opts.sheenColorTexture !== undefined ||
    opts.sheenRoughnessTexture !== undefined
  ) {
    addPhysical('sheenColor', 'sheenRoughness');
    if (opts.sheenColorTexture !== undefined) addPhysical('sheenColorTexture');
    if (opts.sheenRoughnessTexture !== undefined) addPhysical('sheenRoughnessTexture');
  }
  if (
    opts.diffuseTransmission !== undefined ||
    opts.diffuseTransmissionColor !== undefined ||
    opts.diffuseTransmissionTexture !== undefined ||
    opts.diffuseTransmissionColorTexture !== undefined
  ) {
    addPhysical('diffuseTransmission', 'diffuseTransmissionColor');
    if (opts.diffuseTransmissionTexture !== undefined) addPhysical('diffuseTransmissionTexture');
    if (opts.diffuseTransmissionColorTexture !== undefined) {
      addPhysical('diffuseTransmissionColorTexture');
    }
  }
  if (
    opts.iridescence !== undefined ||
    opts.iridescenceIor !== undefined ||
    opts.iridescenceThicknessMinimum !== undefined ||
    opts.iridescenceThicknessMaximum !== undefined ||
    opts.iridescenceTexture !== undefined ||
    opts.iridescenceThicknessTexture !== undefined
  ) {
    addPhysical(
      'iridescence',
      'iridescenceIor',
      'iridescenceThicknessMinimum',
      'iridescenceThicknessMaximum',
      ...(opts.iridescenceTexture === undefined ? [] : ['iridescenceTexture']),
      ...(opts.iridescenceThicknessTexture === undefined ? [] : ['iridescenceThicknessTexture']),
    );
  }
  const baseNames = new Set([
    'baseColor',
    'metallic',
    'roughness',
    'profileShapeMm',
    'scatterMask',
    'metallicChannel',
    'roughnessChannel',
    'aoChannel',
    'extraChannel',
    'emissive',
    'emissiveIntensity',
    'occlusionStrength',
    'alphaCutoff',
    'alphaHash',
    'shadowAlphaMode',
    'alphaMode',
    'alphaToCoverage',
    'normalScale',
    'bumpScale',
    'displacementScale',
    'displacementBias',
    'displacementMode',
    'specular',
    'specularColor',
    'triplanarSpace',
    'triplanarScale',
    'triplanarSharpness',
    'normalMapSpace',
    // IOR is part of the always-present dielectric F0 contract. The
    // transmission layer may be absent, but the Standard shader still
    // consumes this scalar for the base reflection path.
    'ior',
  ]);
  if (opts.flatShading !== undefined) baseNames.add('flatShading');
  if (opts.specularTexture !== undefined) baseNames.add('specularTexture');
  if (opts.directMultiscattering === 'lut') baseNames.add('directMultiscatteringLut');
  if (opts.planarReflection === true) baseNames.add('planarReflection');
  if (opts.specularColorTexture !== undefined) baseNames.add('specularColorTexture');
  if (
    opts.transmission !== undefined ||
    opts.ior !== undefined ||
    opts.thickness !== undefined ||
    opts.transmissionTexture !== undefined ||
    opts.thicknessTexture !== undefined ||
    opts.attenuationColor !== undefined ||
    opts.attenuationDistance !== undefined
  ) {
    for (const name of [
      'transmission',
      'ior',
      'thickness',
      'attenuationColor',
      'attenuationDistance',
    ]) {
      baseNames.add(name);
    }
  }
  addStandardTextureNames(baseNames, opts);
  // All Standard fields come from one root schema. Physical fields are
  // projected by the authored option membership above; appending a second
  // physical schema would create a parallel ABI authority.
  const availableSchema = STANDARD_MATERIAL_PARAM_SCHEMA;
  // Keep the generated Standard UBO's numeric run contiguous before any
  // texture coordinate records. The built-in WGSL places the complete
  // physical root (including clearcoat scalars) after the base numeric run
  // and before all coordinate pairs; appending physical entries after the
  // base texture records would otherwise derive a different ABI.
  const numericSchema = availableSchema.filter((entry) => !entry.type.startsWith('texture'));
  const textureSchema = availableSchema.filter((entry) => entry.type.startsWith('texture'));
  const orderedSchema = [...numericSchema, ...textureSchema];
  return orderedSchema
    .filter((entry) => baseNames.has(entry.name) || physicalNames.has(entry.name))
    .map((entry) => {
      const type = entry.type.startsWith('texture') ? 'texture' : entry.type;
      const isRequired =
        entry.name === 'baseColor' || entry.name === 'metallic' || entry.name === 'roughness';
      const authoredColor =
        entry.type === 'color' || (entry.type === 'vec3' && entry.name !== 'attenuationColor');
      const schemaColorSpace = 'colorSpace' in entry ? entry.colorSpace : undefined;
      const colorSpaceProjection: { colorSpace?: MaterialColorSpace } = {};
      if (authoredColor && !(type === 'color' && colorSpace === 'srgb')) {
        colorSpaceProjection.colorSpace = colorSpace;
      } else if (!authoredColor && schemaColorSpace !== undefined) {
        colorSpaceProjection.colorSpace = schemaColorSpace;
      }
      return {
        name: entry.name,
        type,
        ...colorSpaceProjection,
        ...('default' in entry && entry.default !== undefined ? { default: entry.default } : {}),
        ...(isRequired ? {} : { optional: true }),
      } as MaterialParameter;
    });
}

function pass(
  name: string,
  module: string,
  renderState: MaterialRenderState | undefined,
  fragmentEntry?: string,
  queue?: number,
): MaterialPass {
  const lightMode =
    name === 'shadow-caster' ? 'ShadowCaster' : name === 'deferred' ? 'Deferred' : 'Forward';
  const authoredState = (renderState ?? {}) as Readonly<Record<string, unknown>>;
  const authoredTags = authoredState.tags as Readonly<Record<string, string>> | undefined;
  return {
    name,
    program: {
      module,
      ...(fragmentEntry === undefined ? {} : { fragmentEntry }),
    },
    renderState: {
      ...authoredState,
      tags: { LightMode: lightMode, ...authoredTags },
      ...(queue === undefined ? {} : { queue }),
    },
  };
}

interface UnlitOpts {
  readonly baseColorTexture?: MaterialValue;
  /** Independent coverage; green by default, like Standard alphaTexture. */
  readonly alphaTexture?: MaterialValue;
  readonly alphaChannel?: number;
  readonly alphaCutoff?: number;
  /** Object-space stochastic coverage. Keep blending disabled and depth writes enabled. */
  readonly alphaHash?: boolean;
  /** Texture-only shadow coverage ignores scalar opacity, vertex alpha and stochastic coverage. */
  readonly shadowAlphaMode?: 'material' | 'texture';
  /** Output alpha is independent of the sampled coverage used by depth/shadows. */
  readonly alphaMode?: 'preserve' | 'opaque' | 'premultiplied';
  /**
   * `'additive'` (UE `BLEND_Additive`, Three `AdditiveBlending`): `ADDITIVE_BLEND`,
   * no depth write, Transparent queue and premultiplied output. Explicit
   * `renderState` fields, `queue` and `alphaMode` override these defaults.
   */
  readonly blendMode?: 'additive';
  readonly renderState?: MaterialRenderState;
  readonly queue?: number;
}

/** Unlit shading modes; the value is the `shading` scalar the unlit module reads. */
const UNLIT_SHADING = { color: 0, normal: 1, matcap: 2, displayNormal: 3 } as const;

function unlit(rgba: MaterialColorInput4, opts?: UnlitOpts): MaterialRootAsset {
  return unlitMaterial('unlit', rgba, UNLIT_SHADING.color, opts);
}

function unlitMaterial(
  factory: 'unlit' | 'matcap' | 'normal',
  rgba: MaterialColorInput4,
  shading: (typeof UNLIT_SHADING)[keyof typeof UNLIT_SHADING],
  authored?: UnlitOpts,
): MaterialRootAsset {
  const opts = authored?.blendMode === 'additive' ? additiveUnlitOpts(authored) : authored;
  if (opts?.alphaCutoff !== undefined && (opts.alphaCutoff < 0 || opts.alphaCutoff > 1)) {
    throw new Error(`Materials.${factory}: alphaCutoff must be in [0, 1], got ${opts.alphaCutoff}`);
  }
  const values: Record<string, MaterialValue> = { baseColor: linearColorFromInput(rgba, 4) };
  if (shading !== UNLIT_SHADING.color) values.shading = shading;
  if (opts?.baseColorTexture !== undefined) values.baseColorTexture = opts.baseColorTexture;
  if (opts?.alphaTexture !== undefined) values.alphaTexture = opts.alphaTexture;
  validateChannel('alphaChannel', opts?.alphaChannel);
  if (opts?.alphaChannel !== undefined) values.alphaChannel = opts.alphaChannel;
  values.shadowAlphaMode = opts?.shadowAlphaMode === 'texture' ? 1 : 0;
  if (opts?.alphaCutoff !== undefined) values.alphaCutoff = opts.alphaCutoff;
  if (opts?.alphaHash !== undefined) values.alphaHash = Number(opts.alphaHash);
  values.alphaMode = opts?.alphaMode === 'opaque' ? 1 : opts?.alphaMode === 'premultiplied' ? 2 : 0;
  values.alphaToCoverage = Number(opts?.renderState?.alphaToCoverageEnabled ?? false);
  const passes: [MaterialPass, ...MaterialPass[]] = [
    pass('forward', UNLIT_MODULE, opts?.renderState, undefined, opts?.queue),
  ];
  const shadow = pass('shadow-caster', UNLIT_MODULE, shadowCasterRenderState(opts?.renderState));
  passes.push({ ...shadow, program: { ...shadow.program, vertexEntry: 'vs_shadow' } });
  return {
    kind: 'material',
    colorSpace: 'linear',
    passes,
    parameters: unlitMaterialParameters('linear'),
    values,
  };
}

function additiveUnlitOpts(opts: UnlitOpts): UnlitOpts {
  return {
    ...opts,
    alphaMode: opts.alphaMode ?? 'premultiplied',
    renderState: { blend: ADDITIVE_BLEND, depthWriteEnabled: false, ...opts.renderState },
    queue: opts.queue ?? RenderQueue.Transparent,
  };
}

interface MatcapOpts extends Omit<UnlitOpts, 'baseColorTexture'> {
  /** Tint multiplied with the matcap sample; numeric tuples are linear. */
  readonly color?: MaterialColorInput4;
}

/**
 * Three.js `MeshMatcapMaterial`: the sphere image is looked up by the
 * view-space normal, so shading follows the camera without any light.
 */
function matcap(matcapTexture: MaterialValue, opts?: MatcapOpts): MaterialRootAsset {
  return unlitMaterial('matcap', opts?.color ?? [1, 1, 1, 1], UNLIT_SHADING.matcap, {
    ...opts,
    baseColorTexture: matcapTexture,
  });
}

interface NormalOpts extends Omit<UnlitOpts, 'baseColorTexture'> {
  /** Only alpha is read; the color is the encoded view-space normal. */
  readonly opacity?: number;
  /** Data writes packed values directly; display decodes them before the sRGB finishing pass. */
  readonly encoding?: 'data' | 'display';
}

/**
 * Three.js `MeshNormalMaterial`: writes `viewNormal * 0.5 + 0.5`. Pair it with
 * a camera whose tonemap is `'none'` when the encoded value must read back exactly.
 */
function normal(opts?: NormalOpts): MaterialRootAsset {
  return unlitMaterial(
    'normal',
    [1, 1, 1, opts?.opacity ?? 1],
    opts?.encoding === 'display' ? UNLIT_SHADING.displayNormal : UNLIT_SHADING.normal,
    opts,
  );
}

export interface StandardTriplanarOptions {
  readonly space: 'world' | 'object';
  readonly scale?: number;
  readonly sharpness?: number;
}

interface StandardOpts {
  /** Shade with each triangle's geometric normal; defaults to smooth vertex normals. */
  readonly flatShading?: boolean;
  readonly staticSwitches?: MaterialStaticSwitches;
  /** Numeric tuples are linear; Hex/CSS strings and numbers are sRGB inputs. */
  readonly baseColor: MaterialColorInput4;
  readonly metallic?: number;
  readonly roughness?: number;
  /** Direct-light multiscattering: mobile-friendly fit by default; LUT adds one sampled texture. */
  readonly directMultiscattering?: 'fit' | 'lut';
  /**
   * Mirror the camera's PlanarReflection where this surface lies on its plane.
   * Roughness fades the mirror out by 0.5, or, when the capture has
   * `generateMipmaps`, selects its mip (`roughness × (levels − 1)`). The
   * material adds one sampled texture and renders forward while a capture is
   * published; without one it is an ordinary deferred surface (and so an SSR
   * receiver).
   */
  readonly planarReflection?: boolean;
  /** RGB Burley shape distances in millimetres, each finite in [0,12]. */
  readonly profileShapeMm?: readonly [number, number, number];
  /** Fraction of diffuse replaced by surface diffusion, finite in [0,1]. */
  readonly scatterMask?: number;
  /** Texture channel used for the metallic factor; glTF defaults to B (2). */
  readonly metallicChannel?: number;
  /** Texture channel used for the roughness factor; glTF defaults to G (1). */
  readonly roughnessChannel?: number;
  /** Alpha map channel; Three.js defaults to G (1). */
  readonly alphaChannel?: number;
  readonly clearcoat?: number;
  readonly clearcoatRoughness?: number;
  readonly clearcoatTexture?: MaterialValue;
  readonly clearcoatRoughnessTexture?: MaterialValue;
  readonly clearcoatNormalTexture?: MaterialValue;
  readonly clearcoatNormalScale?: number;
  readonly anisotropyStrength?: number;
  readonly anisotropyRotation?: number;
  readonly anisotropyTexture?: MaterialValue;
  readonly sheenColor?: MaterialColorInput3;
  readonly sheenRoughness?: number;
  readonly sheenColorTexture?: MaterialValue;
  readonly sheenRoughnessTexture?: MaterialValue;
  /**
   * Fraction of non-specular light transmitted diffusely through a thin
   * surface (KHR_materials_diffuse_transmission). Foliage and paper lit from
   * behind glow on the viewer side; pair with `renderState.cullMode: 'none'`.
   */
  readonly diffuseTransmission?: number;
  /** Linear tint of the transmitted light; it does not inherit baseColor. */
  readonly diffuseTransmissionColor?: MaterialColorInput3;
  /** Linear A channel multiplies `diffuseTransmission`. */
  readonly diffuseTransmissionTexture?: MaterialValue;
  /** sRGB RGB channels multiply `diffuseTransmissionColor`. */
  readonly diffuseTransmissionColorTexture?: MaterialValue;
  readonly iridescence?: number;
  readonly iridescenceIor?: number;
  readonly iridescenceThicknessMinimum?: number;
  readonly iridescenceThicknessMaximum?: number;
  readonly iridescenceTexture?: MaterialValue;
  readonly iridescenceThicknessTexture?: MaterialValue;
  readonly specular?: number;
  readonly specularColor?: MaterialColorInput3;
  readonly specularTexture?: MaterialValue;
  readonly specularColorTexture?: MaterialValue;
  readonly emissive?: MaterialColorInput3;
  readonly emissiveIntensity?: number;
  readonly emissiveTexture?: MaterialValue;
  readonly baseColorTexture?: MaterialValue;
  readonly metallicRoughnessTexture?: MaterialValue;
  /** Independent map overrides the corresponding packed metallic-roughness channel. */
  readonly metallicTexture?: MaterialValue;
  readonly roughnessTexture?: MaterialValue;
  /** Multiplies base-color and vertex opacity; uses the existing blend/cutoff policy. */
  readonly alphaTexture?: MaterialValue;
  readonly normalTexture?: MaterialValue;
  readonly normalScale?: readonly [number, number];
  /**
   * `'object'` reads `normalTexture` as an object-space normal (RGB * 2 - 1,
   * Three.js `ObjectSpaceNormalMap`); no tangents are needed. Default `'tangent'`.
   */
  readonly normalMapSpace?: 'tangent' | 'object';
  /**
   * Project base color, metallic/roughness, alpha, normal, emissive and
   * occlusion maps along the three axes of `space` instead of mesh UVs.
   * `scale` is texture repeats per unit; `sharpness` (>= 1) narrows the
   * blend between planes. Slot coordinate transforms still apply per plane.
   */
  readonly triplanar?: StandardTriplanarOptions;
  readonly bumpTexture?: MaterialValue;
  readonly bumpScale?: number;
  /** Linear red height in [0, 1], sampled at mip zero. Requires sufficient mesh vertices. */
  readonly displacementTexture?: MaterialValue;
  /** Object-space displacement = height * scale + bias. Defaults to 1 and 0. */
  readonly displacementScale?: number;
  readonly displacementBias?: number;
  /**
   * How the same height renders. `'vertex'` (default) moves vertices. `'parallax'`
   * ray-marches it per pixel and shifts every slot on the height slot's UV set;
   * geometry, depth, shadows, temporal, picking and bounds stay at the base mesh.
   *
   * Parallax constraints:
   * - needs `normalTexture` (it fades to plain normal mapping); `bumpTexture` is ignored;
   * - not with an independent `metallicTexture` (its pair hosts the fragment height);
   *   use `metallicRoughnessTexture`;
   * - with transmission below the dedicated sampled-texture budget it falls back
   *   to plain normal mapping, reported as a material readiness warning.
   */
  readonly displacementMode?: StandardDisplacementMode;
  readonly occlusionTexture?: MaterialValue;
  readonly occlusionStrength?: number;
  readonly alphaCutoff?: number;
  /** Object-space stochastic coverage. Keep blending disabled and depth writes enabled. */
  readonly alphaHash?: boolean;
  /** Texture-only shadow coverage ignores scalar opacity, vertex alpha and stochastic coverage. */
  readonly shadowAlphaMode?: 'material' | 'texture';
  /** Output alpha is independent of the sampled coverage used by depth/shadows. */
  readonly alphaMode?: 'preserve' | 'opaque' | 'premultiplied';
  readonly transmission?: number;
  readonly transmissionTexture?: MaterialValue;
  readonly ior?: number;
  readonly thickness?: number;
  readonly thicknessTexture?: MaterialValue;
  readonly attenuationColor?: readonly [number, number, number];
  readonly attenuationDistance?: number;
  readonly renderState?: MaterialRenderState;
  readonly queue?: number;
}

/** Built-in Standard authoring surface with engine-owned parameter defaults. */
export interface DefaultStandardOptions extends StandardOpts {
  readonly surfaceModule?: never;
  readonly parameters?: never;
  readonly values?: never;
}

/** Import-first Standard Surface authoring; the root parameter contract stays caller-owned. */
export interface CustomStandardSurfaceOptions {
  /** Explicit camera-depth input; this Surface shades forward only. */
  readonly sceneDepth?: MaterialSceneDepth;
  readonly staticSwitches?: MaterialStaticSwitches;
  readonly surfaceModule: string;
  readonly parameters: readonly MaterialParameter[];
  readonly values: Readonly<Record<string, MaterialValue>>;
  /** Select Surface threshold coverage at cook time. Defaults to false; LOD/clipping remain independent. */
  readonly alphaClip?: boolean;
  readonly colorSpace?: MaterialColorSpace;
  readonly renderState?: MaterialRenderState;
  readonly queue?: number;
  readonly baseColor?: never;
  readonly metallic?: never;
  readonly roughness?: never;
  readonly directMultiscattering?: never;
  /**
   * Opt this Surface into the display Camera's `PlanarReflection` capture, as the
   * built-in `planarReflection` does: the material gains the real u32 field and
   * shades forward while a capture is published (deferred, so an SSR receiver,
   * otherwise). The Surface's per-pixel `normalWS` distorts the mirror
   * lookup by `PlanarReflection.distortion` (a world-space sphere radius), and
   * its `roughness` fades the mirror into the prefiltered environment, or blurs
   * it through the mip chain when the
   * capture has `generateMipmaps` (wet-ground ripples and puddles).
   */
  readonly planarReflection?: boolean;
  readonly profileShapeMm?: never;
  readonly scatterMask?: never;
  readonly metallicChannel?: never;
  readonly roughnessChannel?: never;
  readonly clearcoat?: never;
  readonly clearcoatRoughness?: never;
  readonly clearcoatTexture?: never;
  readonly clearcoatRoughnessTexture?: never;
  readonly clearcoatNormalTexture?: never;
  readonly clearcoatNormalScale?: never;
  readonly anisotropyStrength?: never;
  readonly anisotropyRotation?: never;
  readonly anisotropyTexture?: never;
  readonly clothWeight?: never;
  readonly sheenColor?: never;
  readonly sheenRoughness?: never;
  readonly sheenColorTexture?: never;
  readonly sheenRoughnessTexture?: never;
  readonly diffuseTransmission?: never;
  readonly diffuseTransmissionColor?: never;
  readonly diffuseTransmissionTexture?: never;
  readonly diffuseTransmissionColorTexture?: never;
  readonly iridescence?: never;
  readonly iridescenceIor?: never;
  readonly iridescenceThicknessMinimum?: never;
  readonly iridescenceThicknessMaximum?: never;
  readonly iridescenceTexture?: never;
  readonly iridescenceThicknessTexture?: never;
  readonly specular?: never;
  readonly specularColor?: never;
  readonly specularTexture?: never;
  readonly specularColorTexture?: never;
  readonly emissive?: never;
  readonly emissiveIntensity?: never;
  readonly emissiveTexture?: never;
  readonly baseColorTexture?: never;
  readonly metallicRoughnessTexture?: never;
  readonly metallicTexture?: never;
  readonly roughnessTexture?: never;
  readonly alphaTexture?: never;
  readonly alphaChannel?: never;
  readonly normalTexture?: never;
  readonly normalScale?: never;
  readonly normalMapSpace?: never;
  readonly triplanar?: never;
  readonly bumpTexture?: never;
  readonly bumpScale?: never;
  readonly displacementTexture?: never;
  readonly displacementScale?: never;
  readonly displacementBias?: never;
  readonly displacementMode?: never;
  readonly occlusionTexture?: never;
  readonly occlusionStrength?: never;
  readonly alphaCutoff?: never;
  readonly alphaHash?: never;
  readonly transmission?: never;
  readonly transmissionTexture?: never;
  readonly ior?: never;
  readonly thickness?: never;
  readonly thicknessTexture?: never;
  readonly attenuationColor?: never;
  readonly attenuationDistance?: never;
}

export type StandardOptions = DefaultStandardOptions | CustomStandardSurfaceOptions;

function validateChannel(
  name: 'metallicChannel' | 'roughnessChannel' | 'alphaChannel',
  value: number | undefined,
): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 3)) {
    throw new Error(`Materials.standard: ${name} must be an integer in [0, 3], got ${value}`);
  }
}

function validateFiniteRange(
  name: 'transmission' | 'ior' | 'thickness' | 'attenuationDistance',
  value: number | undefined,
  minimum: number,
  maximum?: number,
): void {
  if (value === undefined || !Number.isFinite(value)) {
    if (value === undefined) return;
    throw new MaterialTransmissionContractError(name, 'non-finite', value);
  }
  if (value < minimum || (maximum !== undefined && value > maximum)) {
    throw new MaterialTransmissionContractError(name, 'range', value);
  }
}

function validateProjection(opts: StandardOpts): void {
  const normalSpace = opts.normalMapSpace;
  if (normalSpace !== undefined && normalSpace !== 'tangent' && normalSpace !== 'object') {
    throw new MaterialAuthoringContractError('normalMapSpace', 'range', normalSpace);
  }
  if (normalSpace === 'object' && opts.bumpTexture !== undefined) {
    throw new MaterialAuthoringContractError('normalMapSpace', 'conflict', 'bumpTexture');
  }
  const triplanar = opts.triplanar;
  if (triplanar === undefined) return;
  if (triplanar.space !== 'world' && triplanar.space !== 'object') {
    throw new MaterialAuthoringContractError('triplanar', 'range', triplanar);
  }
  const scale = triplanar.scale ?? 1;
  const sharpness = triplanar.sharpness ?? 1;
  if (!Number.isFinite(scale) || !Number.isFinite(sharpness)) {
    throw new MaterialAuthoringContractError('triplanar', 'non-finite', triplanar);
  }
  if (scale <= 0 || sharpness < 1) {
    throw new MaterialAuthoringContractError('triplanar', 'range', triplanar);
  }
  if (normalSpace === 'object') {
    throw new MaterialAuthoringContractError('triplanar', 'conflict', 'normalMapSpace');
  }
  if ((opts.alphaCutoff ?? 0) > 0) {
    throw new MaterialAuthoringContractError('triplanar', 'conflict', 'alphaCutoff');
  }
  if (opts.alphaHash === true) {
    throw new MaterialAuthoringContractError('triplanar', 'conflict', 'alphaHash');
  }
  const conflict = TRIPLANAR_UNSUPPORTED_SLOTS.find((name) => opts[name] !== undefined);
  if (conflict !== undefined) {
    throw new MaterialAuthoringContractError('triplanar', 'conflict', conflict);
  }
}

function validateDirectMultiscattering(
  directMultiscattering: DefaultStandardOptions['directMultiscattering'],
): void {
  if (
    directMultiscattering !== undefined &&
    directMultiscattering !== 'fit' &&
    directMultiscattering !== 'lut'
  ) {
    throw new MaterialAuthoringContractError(
      'directMultiscattering',
      'range',
      directMultiscattering,
    );
  }
}

/** Authored scalars with their Standard defaults; validation and values share one resolution. */
function resolveStandardDefaults(opts: DefaultStandardOptions) {
  return {
    profileShapeMm: opts.profileShapeMm ?? [0, 0, 0],
    scatterMask: opts.scatterMask ?? 0,
    occlusionStrength: opts.occlusionStrength ?? 1,
    transmission: opts.transmission ?? 0,
    ior: opts.ior ?? 1.5,
    thickness: opts.thickness ?? 0,
    attenuationColor: opts.attenuationColor ?? [1, 1, 1],
  };
}

type ResolvedStandardDefaults = ReturnType<typeof resolveStandardDefaults>;

function validateSubsurface(
  profileShapeMm: ResolvedStandardDefaults['profileShapeMm'],
  scatterMask: number,
): void {
  if (!Array.isArray(profileShapeMm) || profileShapeMm.length !== 3) {
    throw new MaterialAuthoringContractError('profileShapeMm', 'shape', profileShapeMm);
  }
  if (profileShapeMm.some((r) => !Number.isFinite(r))) {
    throw new MaterialAuthoringContractError('profileShapeMm', 'non-finite', profileShapeMm);
  }
  if (profileShapeMm.some((r) => r < 0 || r > 12)) {
    throw new MaterialAuthoringContractError('profileShapeMm', 'range', profileShapeMm);
  }
  if (!Number.isFinite(scatterMask)) {
    throw new MaterialAuthoringContractError('scatterMask', 'non-finite', scatterMask);
  }
  if (scatterMask < 0 || scatterMask > 1) {
    throw new MaterialAuthoringContractError('scatterMask', 'range', scatterMask);
  }
}

/** Occlusion, alpha cutoff, normal, bump and displacement scalar contracts. */
function validateSurfaceScalars(opts: DefaultStandardOptions, occlusionStrength: number): void {
  if (occlusionStrength < 0 || occlusionStrength > 1) {
    throw new Error(
      `Materials.standard: occlusionStrength must be in [0, 1], got ${occlusionStrength}`,
    );
  }
  if (opts.alphaCutoff !== undefined && !Number.isFinite(opts.alphaCutoff)) {
    throw new MaterialAuthoringContractError('alphaCutoff', 'non-finite', opts.alphaCutoff);
  }
  if (opts.alphaCutoff !== undefined && (opts.alphaCutoff < 0 || opts.alphaCutoff > 1)) {
    throw new MaterialAuthoringContractError('alphaCutoff', 'range', opts.alphaCutoff);
  }
  if (opts.normalScale !== undefined) {
    if (!Array.isArray(opts.normalScale) || opts.normalScale.length !== 2) {
      throw new MaterialAuthoringContractError('normalScale', 'shape', opts.normalScale);
    }
    if (!Number.isFinite(opts.normalScale[0]) || !Number.isFinite(opts.normalScale[1])) {
      throw new MaterialAuthoringContractError('normalScale', 'non-finite', opts.normalScale);
    }
  }
  if (opts.bumpScale !== undefined && !Number.isFinite(opts.bumpScale)) {
    throw new MaterialAuthoringContractError('bumpScale', 'non-finite', opts.bumpScale);
  }
  for (const name of ['displacementScale', 'displacementBias'] as const) {
    if (opts[name] !== undefined && !Number.isFinite(opts[name])) {
      throw new MaterialAuthoringContractError(name, 'non-finite', opts[name]);
    }
  }
}

function validateTransmission(
  resolved: ResolvedStandardDefaults,
  attenuationDistance: number | undefined,
): void {
  validateFiniteRange('transmission', resolved.transmission, 0, 1);
  validateFiniteRange('ior', resolved.ior, 1);
  validateFiniteRange('thickness', resolved.thickness, 0);
  validateFiniteRange('attenuationDistance', attenuationDistance, Number.MIN_VALUE);
  const attenuationColor = resolved.attenuationColor;
  if (
    attenuationColor.length !== 3 ||
    attenuationColor.some((value) => !Number.isFinite(value) || value < 0 || value > 1)
  ) {
    throw new MaterialTransmissionContractError('attenuationColor', 'shape', attenuationColor);
  }
}

function writeClearcoatValues(values: Record<string, MaterialValue>, opts: DefaultStandardOptions) {
  if (opts.clearcoat !== undefined) values.clearcoat = opts.clearcoat;
  if (opts.clearcoatRoughness !== undefined) values.clearcoatRoughness = opts.clearcoatRoughness;
  if (opts.clearcoatTexture !== undefined) values.clearcoatTexture = opts.clearcoatTexture;
  if (opts.clearcoatRoughnessTexture !== undefined) {
    values.clearcoatRoughnessTexture = opts.clearcoatRoughnessTexture;
  }
  if (opts.clearcoatNormalTexture !== undefined) {
    values.clearcoatNormalTexture = opts.clearcoatNormalTexture;
  }
  if (opts.clearcoatNormalScale !== undefined)
    values.clearcoatNormalScale = opts.clearcoatNormalScale;
}

function writeAnisotropyAndSheenValues(
  values: Record<string, MaterialValue>,
  opts: DefaultStandardOptions,
) {
  if (opts.anisotropyStrength !== undefined) values.anisotropyStrength = opts.anisotropyStrength;
  if (opts.anisotropyRotation !== undefined) values.anisotropyRotation = opts.anisotropyRotation;
  if (opts.anisotropyTexture !== undefined) values.anisotropyTexture = opts.anisotropyTexture;
  if (opts.sheenColor !== undefined) values.sheenColor = linearColorFromInput(opts.sheenColor, 3);
  if (opts.sheenRoughness !== undefined) values.sheenRoughness = opts.sheenRoughness;
  if (opts.sheenColorTexture !== undefined) values.sheenColorTexture = opts.sheenColorTexture;
  if (opts.sheenRoughnessTexture !== undefined) {
    values.sheenRoughnessTexture = opts.sheenRoughnessTexture;
  }
}

function writeDiffuseTransmissionValues(
  values: Record<string, MaterialValue>,
  opts: DefaultStandardOptions,
) {
  if (opts.diffuseTransmission !== undefined) {
    values.diffuseTransmission = opts.diffuseTransmission;
  }
  if (opts.diffuseTransmissionColor !== undefined) {
    values.diffuseTransmissionColor = linearColorFromInput(opts.diffuseTransmissionColor, 3);
  }
  if (opts.diffuseTransmissionTexture !== undefined) {
    values.diffuseTransmissionTexture = opts.diffuseTransmissionTexture;
  }
  if (opts.diffuseTransmissionColorTexture !== undefined) {
    values.diffuseTransmissionColorTexture = opts.diffuseTransmissionColorTexture;
  }
}

function writeIridescenceValues(
  values: Record<string, MaterialValue>,
  opts: DefaultStandardOptions,
) {
  if (opts.iridescence !== undefined) values.iridescence = opts.iridescence;
  if (opts.iridescenceIor !== undefined) values.iridescenceIor = opts.iridescenceIor;
  if (opts.iridescenceThicknessMinimum !== undefined) {
    values.iridescenceThicknessMinimum = opts.iridescenceThicknessMinimum;
  }
  if (opts.iridescenceThicknessMaximum !== undefined) {
    values.iridescenceThicknessMaximum = opts.iridescenceThicknessMaximum;
  }
  if (opts.iridescenceTexture !== undefined) values.iridescenceTexture = opts.iridescenceTexture;
  if (opts.iridescenceThicknessTexture !== undefined) {
    values.iridescenceThicknessTexture = opts.iridescenceThicknessTexture;
  }
}

/** Emissive, base color, metallic/roughness and alpha texture inputs. */
function writeEmissiveAndBaseTextureValues(
  values: Record<string, MaterialValue>,
  opts: DefaultStandardOptions,
) {
  if (opts.emissive !== undefined) values.emissive = linearColorFromInput(opts.emissive, 3);
  if (opts.emissiveIntensity !== undefined) values.emissiveIntensity = opts.emissiveIntensity;
  if (opts.emissiveTexture !== undefined) values.emissiveTexture = opts.emissiveTexture;
  if (opts.baseColorTexture !== undefined) values.baseColorTexture = opts.baseColorTexture;
  if (opts.metallicRoughnessTexture !== undefined) {
    values.metallicRoughnessTexture = opts.metallicRoughnessTexture;
  }
  if (opts.metallicTexture !== undefined) values.metallicTexture = opts.metallicTexture;
  if (opts.roughnessTexture !== undefined) values.roughnessTexture = opts.roughnessTexture;
  if (opts.alphaTexture !== undefined) values.alphaTexture = opts.alphaTexture;
  if (opts.alphaChannel !== undefined) values.alphaChannel = opts.alphaChannel;
}

/** Normal-map, triplanar projection and bump inputs. */
function writeNormalAndProjectionValues(
  values: Record<string, MaterialValue>,
  opts: DefaultStandardOptions,
) {
  if (opts.normalTexture !== undefined) values.normalTexture = opts.normalTexture;
  if (opts.normalScale !== undefined) values.normalScale = [...opts.normalScale];
  if (opts.normalMapSpace === 'object') values.normalMapSpace = 1;
  if (opts.triplanar !== undefined) {
    values.triplanarSpace = opts.triplanar.space === 'world' ? 1 : 2;
    values.triplanarScale = opts.triplanar.scale ?? 1;
    values.triplanarSharpness = opts.triplanar.sharpness ?? 1;
  }
  if (opts.bumpTexture !== undefined) values.bumpTexture = opts.bumpTexture;
  if (opts.bumpScale !== undefined) values.bumpScale = opts.bumpScale;
}

/** Displacement, occlusion and specular texture inputs. */
function writeDetailTextureValues(
  values: Record<string, MaterialValue>,
  opts: DefaultStandardOptions,
) {
  if (opts.displacementTexture !== undefined) values.displacementTexture = opts.displacementTexture;
  if (opts.occlusionTexture !== undefined) values.occlusionTexture = opts.occlusionTexture;
  if (opts.specularTexture !== undefined) values.specularTexture = opts.specularTexture;
  if (opts.specularColorTexture !== undefined) {
    values.specularColorTexture = opts.specularColorTexture;
  }
}

/** Alpha clip/hash/blend, shadow alpha and multiscattering selection. */
function writeAlphaModeValues(values: Record<string, MaterialValue>, opts: DefaultStandardOptions) {
  if (opts.alphaCutoff !== undefined) values.alphaCutoff = opts.alphaCutoff;
  if (opts.alphaHash !== undefined) values.alphaHash = Number(opts.alphaHash);
  values.shadowAlphaMode = opts.shadowAlphaMode === 'texture' ? 1 : 0;
  values.alphaMode = opts.alphaMode === 'opaque' ? 1 : opts.alphaMode === 'premultiplied' ? 2 : 0;
  values.alphaToCoverage = Number(opts.renderState?.alphaToCoverageEnabled ?? false);
  if (opts.directMultiscattering === 'lut') values.directMultiscatteringLut = 1;
  if (opts.planarReflection === true) values.planarReflection = 1;
}

function writeTransmissionTextureValues(
  values: Record<string, MaterialValue>,
  opts: DefaultStandardOptions,
) {
  if (opts.transmissionTexture !== undefined) values.transmissionTexture = opts.transmissionTexture;
  if (opts.thicknessTexture !== undefined) values.thicknessTexture = opts.thicknessTexture;
  if (opts.attenuationDistance !== undefined) values.attenuationDistance = opts.attenuationDistance;
}

/** Projects authored options onto material values in the Standard parameter order. */
function standardDefaultValues(
  opts: DefaultStandardOptions,
  resolved: ResolvedStandardDefaults,
): Record<string, MaterialValue> {
  const values: Record<string, MaterialValue> = {
    profileShapeMm: [...resolved.profileShapeMm],
    scatterMask: resolved.scatterMask,
    baseColor: linearColorFromInput(opts.baseColor, 4),
    metallic: opts.metallic ?? 0,
    roughness: opts.roughness ?? 1,
    occlusionStrength: resolved.occlusionStrength,
    displacementScale: opts.displacementScale ?? 1,
    displacementBias: opts.displacementBias ?? 0,
    displacementMode: STANDARD_DISPLACEMENT_MODES[opts.displacementMode ?? 'vertex'],
    specular: opts.specular ?? 1,
    specularColor:
      opts.specularColor === undefined ? [1, 1, 1] : linearColorFromInput(opts.specularColor, 3),
    transmission: resolved.transmission,
    ior: resolved.ior,
    thickness: resolved.thickness,
    attenuationColor: resolved.attenuationColor,
  };
  if (opts.flatShading !== undefined) values.flatShading = Number(opts.flatShading);
  if (opts.metallicChannel !== undefined) values.metallicChannel = opts.metallicChannel;
  if (opts.roughnessChannel !== undefined) values.roughnessChannel = opts.roughnessChannel;
  writeClearcoatValues(values, opts);
  writeAnisotropyAndSheenValues(values, opts);
  writeDiffuseTransmissionValues(values, opts);
  writeIridescenceValues(values, opts);
  writeEmissiveAndBaseTextureValues(values, opts);
  writeNormalAndProjectionValues(values, opts);
  writeDetailTextureValues(values, opts);
  writeAlphaModeValues(values, opts);
  writeTransmissionTextureValues(values, opts);
  return values;
}

function standardDefault(opts: DefaultStandardOptions): MaterialRootAsset {
  validateDirectMultiscattering(opts.directMultiscattering);
  const resolved = resolveStandardDefaults(opts);
  validateSubsurface(resolved.profileShapeMm, resolved.scatterMask);
  validateSurfaceScalars(opts, resolved.occlusionStrength);
  if (
    opts.displacementMode !== undefined &&
    !Object.hasOwn(STANDARD_DISPLACEMENT_MODES, opts.displacementMode)
  )
    throw new MaterialAuthoringContractError('displacementMode', 'range', opts.displacementMode);
  if (opts.displacementMode === 'parallax' && opts.normalTexture === undefined)
    throw new MaterialAuthoringContractError('displacementMode', 'conflict', 'normalTexture');
  if (opts.displacementMode === 'parallax' && opts.metallicTexture !== undefined)
    throw new MaterialAuthoringContractError('displacementMode', 'conflict', 'metallicTexture');
  validateProjection(opts);
  validateChannel('metallicChannel', opts.metallicChannel);
  validateChannel('roughnessChannel', opts.roughnessChannel);
  validateChannel('alphaChannel', opts.alphaChannel);
  validateTransmission(resolved, opts.attenuationDistance);
  const transmission = resolved.transmission;
  const values = standardDefaultValues(opts, resolved);
  const forwardRenderState =
    transmission > 0 ? { depthWriteEnabled: false, ...opts.renderState } : opts.renderState;
  const parameters = standardSurfaceParameters(standardParameters('linear', opts));
  const declaredNames = new Set(parameters.map((parameter) => parameter.name));
  for (const name of Object.keys(values)) {
    if (!declaredNames.has(name)) delete values[name];
  }
  const layerPlan = deriveStandardLayerPlan(
    parameters,
    undefined,
    standardMaterialStaticSwitches(opts.staticSwitches),
  );
  const projected = projectStandardSurfacePasses({
    surfaceModule: DEFAULT_STANDARD_SURFACE_MODULE,
    values,
    ...(forwardRenderState === undefined ? {} : { renderState: forwardRenderState }),
    ...(opts.queue === undefined ? {} : { queue: opts.queue }),
    layerPlan,
  });
  // Transmission reads the opaque backdrop, so it shades forward. A planar
  // mirror keeps its Deferred pass: extraction routes it forward only while
  // its world publishes a PlanarReflection capture, and otherwise it is an
  // ordinary G-buffer surface that receives screen-space reflections.
  const passes = (
    transmission > 0 ? projected.filter((entry) => entry.name !== 'deferred') : projected
  ) as [MaterialPass, ...MaterialPass[]];
  return {
    kind: 'material',
    colorSpace: 'linear',
    ...(opts.staticSwitches === undefined ? {} : { staticSwitches: opts.staticSwitches }),
    passes,
    parameters,
    values,
  };
}

function standardCustom(opts: CustomStandardSurfaceOptions): MaterialRootAsset {
  if (
    opts.alphaClip !== undefined &&
    opts.staticSwitches?.alphaClipping !== undefined &&
    opts.alphaClip !== opts.staticSwitches.alphaClipping
  )
    throw new MaterialAuthoringContractError(
      'alphaClip',
      'conflict',
      'staticSwitches.alphaClipping',
    );
  // Publish one coverage authority for Pack, compiler and runtime consumers.
  // Custom threshold/hash code is explicitly selected; implicit Standard
  // defaults must not make every custom Surface an alpha-tested program.
  const staticSwitches: MaterialStaticSwitches = {
    ...opts.staticSwitches,
    alphaClipping: opts.alphaClip ?? opts.staticSwitches?.alphaClipping ?? false,
    alphaHash: opts.staticSwitches?.alphaHash ?? false,
  };
  const layerPlan = deriveStandardLayerPlan(
    opts.parameters.filter((parameter) => parameter.optional !== true),
    undefined,
    standardMaterialStaticSwitches(staticSwitches),
  );
  const planar = opts.planarReflection === true;
  if (planar && opts.parameters.some((parameter) => parameter.name === 'planarReflection'))
    throw new Error(
      "Materials.standard: 'planarReflection' is engine-owned; pass planarReflection: true instead of declaring it",
    );
  const projected = projectStandardSurfacePasses({
    surfaceModule: opts.surfaceModule,
    ...(opts.sceneDepth === undefined ? {} : { sceneDepth: opts.sceneDepth }),
    values: opts.values,
    ...(opts.renderState === undefined ? {} : { renderState: opts.renderState }),
    ...(opts.queue === undefined ? {} : { queue: opts.queue }),
    layerPlan,
  });
  // A planar Surface keeps its Deferred pass; extraction routes it forward
  // only while a PlanarReflection capture is published (see planarRoutedPasses).
  const passes = projected as [MaterialPass, ...MaterialPass[]];
  return {
    kind: 'material',
    staticSwitches,
    ...(opts.colorSpace === undefined || opts.colorSpace === 'srgb'
      ? {}
      : { colorSpace: opts.colorSpace }),
    passes,
    parameters: standardSurfaceParameters(
      planar
        ? [
            ...opts.parameters,
            { name: 'planarReflection', type: 'u32', default: 1, optional: true },
          ]
        : opts.parameters,
    ),
    values: planar ? { ...opts.values, planarReflection: 1 } : opts.values,
  };
}

export function standard(options: StandardOptions): MaterialRootAsset {
  if (options.staticSwitches?.preintegratedSkin)
    throw new Error('Materials.standard: select preintegrated-skin through Materials.surface');
  if (options.staticSwitches?.eye)
    throw new Error('Materials.standard: select eye through Materials.surface');
  if (options.staticSwitches?.hair)
    throw new Error(
      "Materials.standard: select hair with Materials.surface({ shadingModel: 'hair' })",
    );
  return options.surfaceModule === undefined ? standardDefault(options) : standardCustom(options);
}

/** Model selection is resolved while authoring the root, before its passes and schema are cooked. */
type SurfaceSwitches = Omit<
  MaterialStaticSwitches,
  'clearcoat' | 'twoSidedFoliage' | 'cloth' | 'hair' | 'eye' | 'subsurface' | 'preintegratedSkin'
> & {
  readonly clearcoat?: never;
  readonly subsurface?: never;
  readonly preintegratedSkin?: never;
  readonly twoSidedFoliage?: never;
  readonly cloth?: never;
  readonly hair?: never;
  readonly eye?: never;
};
type CoatInput = Extract<keyof StandardOpts, `clearcoat${string}`>;
type LitSurface<OwnedSwitch extends keyof MaterialStaticSwitches = never> = (
  | DefaultStandardOptions
  | CustomStandardSurfaceOptions
) & {
  readonly staticSwitches?: SurfaceSwitches & Partial<Record<OwnedSwitch, never>>;
};

type ThinSheetInputs = {
  readonly shadingModel: 'thin-translucent';
  readonly transmittanceColor?: readonly [number, number, number];
  readonly surfaceCoverage?: number;
  readonly coatingOpacity?: number;
  readonly queue?: number;
  readonly renderState?: Pick<MaterialRenderState, 'cullMode' | 'fog' | 'depthCompare'>;
};

type ThinSheetOptions = ThinSheetInputs &
  (
    | Partial<
        Pick<
          DefaultStandardOptions,
          | 'baseColor'
          | 'roughness'
          | 'ior'
          | 'normalTexture'
          | 'normalScale'
          | 'emissive'
          | 'surfaceModule'
        >
      >
    | Pick<CustomStandardSurfaceOptions, 'surfaceModule' | 'parameters' | 'values'>
  );

type EyeOptions = {
  readonly shadingModel: 'eye';
  /** UV0 center X/Y and radius of the circular iris. Local +Z faces forward. */
  readonly irisRegion?: readonly [number, number, number];
  /** Central iris depth as a fraction of the iris radius. */
  readonly irisDepth?: number;
} & (
  | Partial<Pick<DefaultStandardOptions, 'baseColor' | 'baseColorTexture' | 'roughness' | 'ior'>>
  | Pick<CustomStandardSurfaceOptions, 'surfaceModule' | 'parameters' | 'values'>
);

type HairOptions = {
  readonly shadingModel: 'hair';
  readonly backlit?: number;
} & (
  | Partial<
      Pick<
        DefaultStandardOptions,
        | 'baseColor'
        | 'baseColorTexture'
        | 'roughness'
        | 'roughnessTexture'
        | 'alphaCutoff'
        | 'alphaTexture'
      >
    >
  | Pick<CustomStandardSurfaceOptions, 'surfaceModule' | 'parameters' | 'values' | 'alphaClip'>
);

type ColoredSubsurfaceOptions<Model extends 'subsurface' | 'preintegrated-skin'> = {
  readonly shadingModel: Model;
  readonly subsurfaceColor?: MaterialColorInput3;
  /** For preintegrated skin, 1 is flat and 0 selects the broadest scattering. */
  readonly subsurfaceOpacity?: number;
  readonly profileShapeMm?: never;
  readonly scatterMask?: never;
} & LitSurface<'subsurfaceDiffusion'> &
  Partial<Record<CoatInput, never>>;

export type SurfaceMaterialOptions =
  | EyeOptions
  | HairOptions
  | ThinSheetOptions
  | ({ readonly shadingModel: 'unlit'; readonly baseColor: MaterialColorInput4 } & UnlitOpts)
  | ({ readonly shadingModel: 'default-lit' } & LitSurface & Partial<Record<CoatInput, never>>)
  | ({ readonly shadingModel: 'clear-coat' } & LitSurface)
  | ({
      readonly shadingModel: 'two-sided-foliage';
      readonly renderState?: MaterialRenderState & { readonly cullMode?: 'none' };
    } & LitSurface<'diffuseTransmission'> &
      Partial<Record<CoatInput, never>>)
  | ColoredSubsurfaceOptions<'subsurface'>
  | ColoredSubsurfaceOptions<'preintegrated-skin'>
  | ({
      readonly shadingModel: 'subsurface-profile';
      readonly profile?: string;
      readonly scatterMaskTexture?: MaterialValue;
      readonly scatterMask?: number;
      readonly profileShapeMm?: never;
    } & LitSurface<'subsurfaceDiffusion'> &
      Partial<Record<CoatInput, never>>)
  | ({ readonly shadingModel: 'cloth'; readonly clothWeight?: number } & LitSurface<'sheen'> &
      Partial<Record<CoatInput, never>>);

export type ShadingModel = SurfaceMaterialOptions['shadingModel'];

const physicalSurfaceModels = {
  'clear-coat': { layer: 'clearcoat', defaults: { clearcoat: 1, clearcoatRoughness: 0.1 } },
  'two-sided-foliage': {
    layer: 'diffuseTransmission',
    defaults: { diffuseTransmission: 0.55, diffuseTransmissionColor: [0.45, 0.8, 0.16] },
  },
  cloth: {
    layer: 'sheen',
    defaults: { clothWeight: 1, sheenColor: [0.4, 0.4, 0.4], sheenRoughness: 0.65 },
  },
} as const;

function modelParameters(
  authored: readonly MaterialParameter[],
  defaults: Readonly<Record<string, MaterialValue>>,
  model: ShadingModel,
) {
  const parameters = [...authored];
  for (const [name, value] of Object.entries(defaults)) {
    const type = typeof value === 'number' ? 'f32' : 'vec3';
    const existing = parameters.find((entry) => entry.name === name);
    if (existing === undefined) parameters.push({ name, type });
    else if (existing.type !== type || existing.optional === true)
      throw new Error(`Materials.surface: ${name} must be a required ${type} for ${model}`);
  }
  return parameters;
}

function physicalSurface(
  options: Extract<SurfaceMaterialOptions, { shadingModel: keyof typeof physicalSurfaceModels }>,
): MaterialRootAsset {
  const foliage = options.shadingModel === 'two-sided-foliage';
  const { layer, defaults } = physicalSurfaceModels[options.shadingModel];
  if (options.staticSwitches?.[layer] !== undefined)
    throw new Error('Materials.surface: the selected model owns its static switch');
  if (
    foliage &&
    options.renderState?.cullMode !== undefined &&
    options.renderState.cullMode !== 'none'
  )
    throw new Error('Materials.surface: two-sided-foliage requires cullMode none');
  const staticSwitches = {
    ...options.staticSwitches,
    [layer]: true,
    ...(foliage ? { twoSidedFoliage: true } : {}),
    ...(options.shadingModel === 'cloth' ? { cloth: true } : {}),
  };
  const renderState = foliage
    ? { ...options.renderState, cullMode: 'none' as const }
    : options.renderState;
  const state = { staticSwitches, ...(renderState === undefined ? {} : { renderState }) };
  if (options.surfaceModule === undefined) {
    const root = standardDefault({ ...defaults, ...options, ...state });
    if (options.shadingModel !== 'cloth') return root;
    return {
      ...root,
      parameters: [...(root.parameters ?? []), { name: 'clothWeight', type: 'f32' }],
      values: {
        ...root.values,
        clothWeight: options.clothWeight ?? physicalSurfaceModels.cloth.defaults.clothWeight,
      },
    };
  }
  return standardCustom({
    ...options,
    ...state,
    parameters: modelParameters(options.parameters, defaults, options.shadingModel),
    values: {
      ...defaults,
      ...options.values,
    },
  });
}

function coloredSubsurface(
  options: Extract<SurfaceMaterialOptions, { shadingModel: 'subsurface' | 'preintegrated-skin' }>,
): MaterialRootAsset {
  if (
    options.profileShapeMm !== undefined ||
    options.scatterMask !== undefined ||
    options.staticSwitches?.subsurfaceDiffusion !== undefined
  )
    throw new Error(`Materials.surface: ${options.shadingModel} owns its model payload`);
  const inputs = {
    subsurfaceColor: linearColorFromInput(options.subsurfaceColor ?? [1, 1, 1], 3),
    subsurfaceOpacity:
      options.subsurfaceOpacity ?? (options.shadingModel === 'preintegrated-skin' ? 0.35 : 1),
  };
  if (
    !Number.isFinite(inputs.subsurfaceOpacity) ||
    inputs.subsurfaceOpacity < 0 ||
    inputs.subsurfaceOpacity > 1
  )
    throw new Error('Materials.surface: subsurfaceOpacity must be finite and in [0, 1]');
  const staticSwitches = {
    ...options.staticSwitches,
    subsurfaceDiffusion: false,
    ...(options.shadingModel === 'preintegrated-skin'
      ? { preintegratedSkin: true }
      : { subsurface: true }),
  };
  if (options.surfaceModule !== undefined) {
    return standardCustom({
      ...options,
      staticSwitches,
      parameters: modelParameters(options.parameters, inputs, options.shadingModel),
      values: { ...inputs, ...options.values },
    });
  }
  const root = standardDefault({ ...options, staticSwitches });
  return {
    ...root,
    parameters: modelParameters(root.parameters ?? [], inputs, options.shadingModel),
    values: { ...root.values, ...inputs },
  };
}

function profileSurface(
  options: Extract<SurfaceMaterialOptions, { shadingModel: 'subsurface-profile' }>,
): MaterialRootAsset {
  const shape = subsurfaceProfileShape(DEFAULT_SKIN_PROFILE);
  if (!shape) throw new Error('Invalid built-in skin diffusion profile');
  const inputs = {
    profileShapeMm: shape,
    scatterMask: options.scatterMask ?? 1,
  };
  validateSubsurface(inputs.profileShapeMm, inputs.scatterMask);
  const staticSwitches = { ...options.staticSwitches, subsurfaceDiffusion: true };
  const root =
    options.surfaceModule === undefined
      ? standardDefault({ ...options, ...inputs, metallic: 0, staticSwitches })
      : standardCustom({
          ...options,
          staticSwitches,
          parameters: modelParameters(options.parameters, inputs, 'subsurface-profile'),
          values: { ...options.values, ...inputs },
        });
  const maskTexture = options.scatterMaskTexture;
  return {
    ...root,
    ...(options.profile === undefined ? {} : { subsurfaceProfile: options.profile }),
    ...(maskTexture === undefined
      ? {}
      : {
          parameters: [
            ...(root.parameters ?? []),
            { name: 'scatterMaskTexture', type: 'texture' as const },
          ],
          values: { ...root.values, scatterMaskTexture: maskTexture },
        }),
  };
}

function eyeSurface(options: EyeOptions): MaterialRootAsset {
  const irisRegion = options.irisRegion ?? [0.5, 0.5, 0.14];
  const irisDepth = options.irisDepth ?? 0.35;
  if (!irisRegion.every(Number.isFinite) || irisRegion[2] <= 0)
    throw new Error('Materials.surface: irisRegion requires a finite center and positive radius');
  if (!Number.isFinite(irisDepth) || irisDepth < 0 || irisDepth > 1)
    throw new Error('Materials.surface: irisDepth must be in [0, 1]');
  const state = { staticSwitches: { eye: true } };
  const root =
    'surfaceModule' in options
      ? standardCustom({ ...options, ...state })
      : standardDefault({
          ...options,
          baseColor: options.baseColor ?? [1, 1, 1, 1],
          roughness: options.roughness ?? 0.16,
          ior: options.ior ?? 1.336,
          ...state,
        });
  const inputs = { irisDepth, irisRegion };
  return {
    ...root,
    parameters: modelParameters(root.parameters ?? [], inputs, 'eye'),
    values: { ...root.values, ...inputs },
  };
}

function hairSurface(options: HairOptions): MaterialRootAsset {
  const backlit = options.backlit ?? 1;
  if (!Number.isFinite(backlit) || backlit < 0 || backlit > 1)
    throw new Error('Materials.surface: hair backlit must be finite and in [0, 1]');
  const state = { staticSwitches: { hair: true }, renderState: { cullMode: 'none' as const } };
  const root =
    'surfaceModule' in options
      ? standardCustom({ ...options, ...state })
      : standardDefault({
          ...options,
          baseColor: options.baseColor ?? [0.12, 0.045, 0.018, 1],
          roughness: options.roughness ?? 0.35,
          ...state,
        });
  return {
    ...root,
    parameters: modelParameters(root.parameters ?? [], { backlit }, 'hair'),
    values: { ...root.values, backlit },
  };
}

function thinSheetSurface(options: ThinSheetOptions): MaterialRootAsset {
  const authoredState = options.renderState as MaterialRenderState | undefined;
  if (authoredState?.blend !== undefined || authoredState?.depthWriteEnabled === true)
    throw new Error('Materials.surface: thin-translucent owns blend and disables depth writes');
  const inputs = {
    transmittanceColor: options.transmittanceColor ?? [0.5, 0.5, 0.5],
    surfaceCoverage: options.surfaceCoverage ?? 1,
    coatingOpacity: options.coatingOpacity ?? 0,
  };
  for (const value of [
    ...inputs.transmittanceColor,
    inputs.surfaceCoverage,
    inputs.coatingOpacity,
  ]) {
    if (!Number.isFinite(value) || value < 0 || value > 1)
      throw new Error('Materials.surface: thin-sheet inputs must be finite and in [0, 1]');
  }
  if (inputs.transmittanceColor.length !== 3)
    throw new Error('Materials.surface: transmittanceColor requires three channels');
  const state = {
    ...options.renderState,
    depthWriteEnabled: false,
    cullMode: options.renderState?.cullMode ?? 'none',
  } as const;
  const keepAlpha = { operation: 'add', srcFactor: 'zero', dstFactor: 'one' } as const;
  const filter = {
    color: { operation: 'add', srcFactor: 'zero', dstFactor: 'src' },
    alpha: keepAlpha,
  } as const;
  const add = {
    color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
    alpha: keepAlpha,
  } as const;
  const queue = options.queue ?? 3000;
  if (!Number.isInteger(queue) || queue < 3000)
    throw new Error('Materials.surface: thin-translucent requires a transparent queue');
  const common = { queue, renderState: { ...state, blend: filter } };
  const root =
    options.surfaceModule === undefined
      ? standardDefault({
          ...options,
          baseColor: options.baseColor ?? [1, 1, 1, 1],
          roughness: options.roughness ?? 0.14,
          ...common,
        })
      : standardCustom({ ...options, ...common });
  const forward = root.passes?.[0];
  if (!forward) throw new Error('Materials.surface: missing Standard forward pass');
  const tags = forward.renderState?.tags as Record<string, string>;
  const sheetPass = (stage: 'filter' | 'radiance', blend: GPUBlendState): MaterialPass => ({
    ...forward,
    name: `thin-${stage}`,
    renderState: { ...forward.renderState, blend, tags: { ...tags, ThinTranslucent: stage } },
  });
  return {
    ...root,
    parameters: modelParameters(root.parameters ?? [], inputs, 'thin-translucent'),
    values: { ...root.values, ...inputs },
    passes: [sheetPass('filter', filter), sheetPass('radiance', add)],
  };
}

const SURFACE_MODEL_SWITCHES = [
  ['preintegratedSkin', 'preintegrated-skin'],
  ['eye', 'eye'],
  ['hair', 'hair'],
  ['subsurface', 'subsurface'],
  ['cloth', 'cloth'],
  ['twoSidedFoliage', 'foliage'],
  ['clearcoat', 'clearcoat'],
] as const satisfies readonly (readonly [keyof MaterialStaticSwitches, string])[];

function surface(options: SurfaceMaterialOptions): MaterialRootAsset {
  if ('staticSwitches' in options) {
    const switches: MaterialStaticSwitches | undefined = options.staticSwitches;
    for (const [key, model] of SURFACE_MODEL_SWITCHES) {
      if (switches?.[key] !== undefined)
        throw new Error(`Materials.surface: select ${model} through shadingModel`);
    }
  }
  if (
    options.shadingModel !== 'clear-coat' &&
    Object.keys(options).some((key) => key.startsWith('clearcoat'))
  )
    throw new Error("Materials.surface: clearcoat inputs require shadingModel 'clear-coat'");
  switch (options.shadingModel) {
    case 'eye':
      return eyeSurface(options);
    case 'hair':
      return hairSurface(options);
    case 'thin-translucent':
      return thinSheetSurface(options);
    case 'unlit':
      return unlit(options.baseColor, options);
    case 'preintegrated-skin':
    case 'subsurface':
      return coloredSubsurface(options);
    case 'subsurface-profile':
      return profileSurface(options);
    case 'default-lit':
      return standard(options);
    case 'clear-coat':
    case 'two-sided-foliage':
    case 'cloth': {
      return physicalSurface(options);
    }
    default:
      throw new Error('Materials.surface: unknown shadingModel');
  }
}

/** Diffuse-only authoring inputs; specular and physical layers stay Standard-owned. */
export type LambertOptions = Pick<
  StandardOpts,
  | 'baseColor'
  | 'baseColorTexture'
  | 'alphaTexture'
  | 'alphaChannel'
  | 'normalTexture'
  | 'normalScale'
  | 'normalMapSpace'
  | 'flatShading'
  | 'bumpTexture'
  | 'bumpScale'
  | 'emissive'
  | 'emissiveIntensity'
  | 'emissiveTexture'
  | 'occlusionTexture'
  | 'occlusionStrength'
  | 'alphaCutoff'
  | 'alphaHash'
  | 'triplanar'
  | 'renderState'
  | 'queue'
>;

/**
 * Three.js `MeshLambertMaterial` / Unreal Substrate F0 = 0: the Standard
 * lighting path with metallic 0, roughness 1 and no specular. F90 is derived
 * from F0, so the grazing Fresnel lobe vanishes and only diffuse remains;
 * shadows, IBL irradiance, clustered lights and deferred shading stay shared.
 */
function lambert(options: LambertOptions): MaterialRootAsset {
  return standardDefault({ ...options, metallic: 0, roughness: 1, specular: 0 });
}

export const Materials = { surface, unlit, matcap, normal, lambert, standard, srgb } as const;

export { SPRITE_MODULE };
