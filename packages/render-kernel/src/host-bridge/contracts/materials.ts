import {
  DEFAULT_STANDARD_PBR_PARAM_SCHEMA,
  DEFAULT_STANDARD_SURFACE_MODULE,
  STANDARD_PARALLAX_HEIGHT_PAIR,
} from '@forgeax/engine-shader';
import * as T from '@forgeax/engine-types';
import { kernelColor as color } from './color-space.js';
import { definedProps } from './gpu-resource.js';
import { cloud, cloudInstance, lightFunction, postProcess } from './material-domains.js';
import { shadowCasterRenderState } from './material-render-state.js';
export type MaterialTransmissionValidationReason = 'non-finite' | 'range' | 'shape';
export type MaterialAuthoringValidationReason = 'non-finite' | 'range' | 'shape' | 'conflict';
type U0 = 'alphaClip' | 'alphaCutoff' | 'normalScale' | 'bumpScale' | 'displacementScale';
type U1 = 'displacementBias' | 'displacementMode' | 'triplanar' | 'normalMapSpace';
type U2 = 'flatShading' | 'directMultiscattering' | 'profileShapeMm' | 'scatterMask';
type AuthParam = U0 | U1 | U2 | 'textureScroll';
type TransParam =
  | 'transmission'
  | 'ior'
  | 'thickness'
  | 'dispersion'
  | 'attenuationColor'
  | 'attenuationDistance';
const TRIPLANAR_UNSUPPORTED = ['bumpTexture', 'displacementTexture'] as const;
const HINTS: Partial<Record<AuthParam, string>> = {
  profileShapeMm: 'set profileShapeMm to three finite RGB support radii in [0, 12] millimetres',
  scatterMask: 'set scatterMask to a finite number in [0, 1]',
  normalScale: 'set normalScale to two finite numbers [x, y]',
  triplanar: "set triplanar to { space: 'world' | 'object', scale > 0, sharpness >= 1 }",
  normalMapSpace: "set normalMapSpace to 'tangent' or 'object'",
  displacementMode: "set displacementMode to 'vertex' or 'parallax'",
  directMultiscattering: "set directMultiscattering to 'fit' or 'lut'",
  alphaCutoff: 'set alphaCutoff to a finite number in [0, 1]',
};
export class MaterialAuthoringContractError extends Error {
  readonly code = 'material-authoring-contract-invalid' as const;
  readonly expected =
    'Standard material authoring values are finite and within their declared ranges';
  readonly hint: string;
  readonly detail: {
    readonly code: 'material-authoring-contract-invalid';
    readonly material: 'Standard' | 'Unlit';
    readonly parameter: AuthParam;
    readonly reason: MaterialAuthoringValidationReason;
    readonly actual?: unknown;
  };
  constructor(
    parameter: AuthParam,
    reason: MaterialAuthoringValidationReason,
    actual?: unknown,
    material: 'Standard' | 'Unlit' = 'Standard',
  ) {
    super(
      `Materials.${material === 'Standard' ? 'standard' : 'unlit'}: ${parameter} violates the authoring contract (${reason})`,
    );
    this.name = 'MaterialAuthoringContractError';
    this.hint =
      parameter === 'textureScroll'
        ? reason === 'conflict'
          ? 'remove coordinates.transform.scroll from displacementTexture'
          : 'set coordinates.transform.scroll to two finite numbers [u, v]'
        : reason === 'conflict' && parameter === 'displacementMode'
          ? T.MATERIAL_PARALLAX_HINTS[
              actual === 'metallicTexture' ? 'metallicTexture' : 'normalTexture'
            ]
          : reason === 'conflict'
            ? parameter === 'triplanar'
              ? `remove triplanar or unsupported slots (${TRIPLANAR_UNSUPPORTED.join(', ')})`
              : 'remove normalMapSpace or bumpTexture'
            : (HINTS[parameter] ?? `set ${parameter} to a finite number`);
    this.detail = {
      code: this.code,
      material,
      parameter,
      reason,
      ...(actual !== undefined && { actual }),
    };
  }
}
export class MaterialTransmissionContractError extends Error {
  readonly code = 'material-transmission-contract-invalid' as const;
  readonly expected = 'transmission material values satisfy finite ranges and Forward depth rules';
  readonly hint =
    'repair the named transmission value or pass state before publishing the material';
  readonly detail: {
    readonly code: 'material-transmission-contract-invalid';
    readonly material: 'Standard';
    readonly parameter: TransParam;
    readonly reason: MaterialTransmissionValidationReason;
    readonly actual?: unknown;
  };
  constructor(
    parameter: TransParam,
    reason: MaterialTransmissionValidationReason,
    actual?: unknown,
  ) {
    super(`Materials.standard: ${parameter} violates the transmission contract (${reason})`);
    this.name = 'MaterialTransmissionContractError';
    this.detail = {
      code: this.code,
      material: 'Standard',
      parameter,
      reason,
      ...(actual !== undefined && { actual }),
    };
  }
}
export const ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
};
const STRAIGHT_ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};
export type MaterialColorTuple3 = readonly [number, number, number];
export type MaterialColorTuple4 = readonly [number, number, number, number];
export type MaterialColorInput3 = MaterialColorTuple3 | string | number;
export type MaterialColorInput4 = MaterialColorTuple4 | string | number;
function toLinColor(inp: MaterialColorInput3 | MaterialColorInput4, ch: 3 | 4): readonly number[] {
  if (typeof inp === 'number' || typeof inp === 'string') {
    if (typeof inp === 'number' && (!Number.isInteger(inp) || inp < 0 || inp > 0xffffff))
      throw new Error(`invalid color ${inp}`);
    const p = color.create();
    color.fromCss(p, typeof inp === 'number' ? `#${inp.toString(16).padStart(6, '0')}` : inp);
    return ch === 3 ? [p[0] as number, p[1] as number, p[2] as number] : Array.from(p);
  }
  if (inp.length !== ch) throw new Error(`material color tuple must contain ${ch} channels`);
  return [...inp];
}
function convColor(
  inp: readonly number[],
  fn: (o: ReturnType<typeof color.create>, s: ReturnType<typeof color.create>) => unknown,
): readonly number[] {
  if (inp.length !== 3 && inp.length !== 4)
    throw new Error('color tuple must contain 3 or 4 channels');
  const p = color.create(inp[0] ?? 0, inp[1] ?? 0, inp[2] ?? 0, inp[3] ?? 1);
  fn(p, p);
  return inp.length === 3
    ? [p[0] as number, p[1] as number, p[2] as number]
    : [p[0] as number, p[1] as number, p[2] as number, p[3] as number];
}
export function srgb(input: MaterialColorTuple3): MaterialColorTuple3;
export function srgb(input: MaterialColorTuple4): MaterialColorTuple4;
export function srgb(input: readonly number[]): readonly number[] {
  return convColor(input, color.srgbToLinear);
}
export function displayP3(input: MaterialColorTuple3): MaterialColorTuple3;
export function displayP3(input: MaterialColorTuple4): MaterialColorTuple4;
export function displayP3(input: readonly number[]): readonly number[] {
  return convColor(input, color.displayP3ToLinear);
}
export type StandardTriplanarOptions = { readonly [K in 'scale' | 'sharpness']?: number } & {
  readonly space: 'world' | 'object';
};
export interface StandardOpts {
  /** Shade with each triangle's geometric normal; defaults to smooth vertex normals. */
  readonly flatShading?: boolean;
  /** Flip normals on backfaces for two-sided surfaces (default `true`). Set `false` for foliage cards carrying transferred/bent canopy normals. */
  readonly twoSidedNormalFlip?: boolean;
  readonly staticSwitches?: T.MaterialStaticSwitches;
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
  readonly clearcoatTexture?: T.MaterialValue;
  readonly clearcoatRoughnessTexture?: T.MaterialValue;
  readonly clearcoatNormalTexture?: T.MaterialValue;
  readonly clearcoatNormalScale?: number;
  readonly anisotropyStrength?: number;
  readonly anisotropyRotation?: number;
  readonly anisotropyTexture?: T.MaterialValue;
  readonly sheenColor?: MaterialColorInput3;
  readonly sheenRoughness?: number;
  readonly sheenColorTexture?: T.MaterialValue;
  readonly sheenRoughnessTexture?: T.MaterialValue;
  /**
   * Fraction of non-specular light transmitted diffusely through a thin
   * surface (KHR_materials_diffuse_transmission). Foliage and paper lit from
   * behind glow on the viewer side; pair with `renderState.cullMode: 'none'`.
   */
  readonly diffuseTransmission?: number;
  /** Linear tint of the transmitted light; it does not inherit baseColor. */
  readonly diffuseTransmissionColor?: MaterialColorInput3;
  /** Linear A channel multiplies `diffuseTransmission`. */
  readonly diffuseTransmissionTexture?: T.MaterialValue;
  /** sRGB RGB channels multiply `diffuseTransmissionColor`. */
  readonly diffuseTransmissionColorTexture?: T.MaterialValue;
  readonly iridescence?: number;
  readonly iridescenceIor?: number;
  readonly iridescenceThicknessMinimum?: number;
  readonly iridescenceThicknessMaximum?: number;
  readonly iridescenceTexture?: T.MaterialValue;
  readonly iridescenceThicknessTexture?: T.MaterialValue;
  readonly specular?: number;
  readonly specularColor?: MaterialColorInput3;
  readonly specularTexture?: T.MaterialValue;
  readonly specularColorTexture?: T.MaterialValue;
  readonly emissive?: MaterialColorInput3;
  readonly emissiveIntensity?: number;
  readonly emissiveTexture?: T.MaterialValue;
  readonly baseColorTexture?: T.MaterialValue;
  readonly metallicRoughnessTexture?: T.MaterialValue;
  /** Independent map overrides the corresponding packed metallic-roughness channel. */
  readonly metallicTexture?: T.MaterialValue;
  readonly roughnessTexture?: T.MaterialValue;
  /** Multiplies base-color and vertex opacity; uses the existing blend/cutoff policy. */
  readonly alphaTexture?: T.MaterialValue;
  readonly normalTexture?: T.MaterialValue;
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
  readonly bumpTexture?: T.MaterialValue;
  readonly bumpScale?: number;
  /** Linear red height in [0, 1], sampled at mip zero. Requires sufficient mesh vertices. */
  readonly displacementTexture?: T.MaterialValue;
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
  readonly displacementMode?: T.StandardDisplacementMode;
  readonly occlusionTexture?: T.MaterialValue;
  readonly occlusionStrength?: number;
  readonly alphaCutoff?: number;
  /** Object-space stochastic coverage. Keep blending disabled and depth writes enabled. */
  readonly alphaHash?: boolean;
  /** Texture-only shadow coverage ignores scalar opacity, vertex alpha and stochastic coverage. */
  readonly shadowAlphaMode?: 'material' | 'texture';
  /** Output alpha is independent of the sampled coverage used by depth/shadows. */
  readonly alphaMode?: 'preserve' | 'opaque' | 'premultiplied';
  readonly transmission?: number;
  readonly transmissionTexture?: T.MaterialValue;
  readonly ior?: number;
  readonly thickness?: number;
  readonly thicknessTexture?: T.MaterialValue;
  /** Chromatic dispersion strength (`KHR_materials_dispersion`, default `0`). */
  readonly dispersion?: number;
  readonly attenuationColor?: readonly [number, number, number];
  readonly attenuationDistance?: number;
  readonly renderState?: T.MaterialRenderState;
  readonly queue?: number;
  /** Route color passes to `forgeax::pbr-skin` for code-authored skinned meshes. */
  readonly skinned?: boolean;
}

/** Built-in Standard authoring surface with engine-owned parameter defaults. */
export interface DefaultStandardOptions extends StandardOpts {
  readonly surfaceModule?: never;
  readonly surfaceWgsl?: never;
  readonly parameters?: never;
  readonly values?: never;
}

type CustomForbidden =
  | Exclude<
      keyof StandardOpts,
      | 'staticSwitches'
      | 'planarReflection'
      | 'renderState'
      | 'queue'
      | 'flatShading'
      | 'twoSidedNormalFlip'
      | 'shadowAlphaMode'
      | 'alphaMode'
      | 'skinned'
    >
  | 'clothWeight';
type CustomStandardSurfaceFor<Allow extends CustomForbidden = never> = {
  readonly [K in Exclude<CustomForbidden, Allow>]?: never;
} & {
  readonly [K in 'alphaClip' | 'skinned' | 'planarReflection' | 'forwardOnly']?: boolean;
} & {
  readonly surfaceModule?: string;
  readonly surfaceWgsl?: string;
  readonly parameters?: readonly T.MaterialParameter[];
  readonly values?: Readonly<Record<string, T.MaterialValue>>;
  readonly sceneDepth?: T.MaterialSceneDepth;
  readonly staticSwitches?: T.MaterialStaticSwitches;
  readonly colorSpace?: T.MaterialColorSpace;
  readonly renderState?: T.MaterialRenderState;
  readonly queue?: number;
};
type CustomStandardSurfaceBase = CustomStandardSurfaceFor;
export type CustomStandardSurfaceOptions = CustomStandardSurfaceBase;
type StandardCustomInputFor<Allow extends CustomForbidden = never> =
  | (CustomStandardSurfaceFor<Allow> & {
      readonly surfaceModule: string;
      readonly parameters: readonly T.MaterialParameter[];
      readonly values: Readonly<Record<string, T.MaterialValue>>;
    })
  | (CustomStandardSurfaceFor<Allow> & {
      readonly surfaceWgsl: string;
    });
type StandardCustomInput = StandardCustomInputFor;
export type StandardOptions = DefaultStandardOptions | StandardCustomInput;
const PHYS_GROUPS = [
  [
    'clearcoat,clearcoatRoughness,clearcoatNormalScale',
    'clearcoatTexture,clearcoatRoughnessTexture,clearcoatNormalTexture',
  ],
  ['anisotropyStrength,anisotropyRotation', 'anisotropyTexture'],
  ['sheenColor,sheenRoughness', 'sheenColorTexture,sheenRoughnessTexture'],
  [
    'diffuseTransmission,diffuseTransmissionColor',
    'diffuseTransmissionTexture,diffuseTransmissionColorTexture',
  ],
  [
    'iridescence,iridescenceIor,iridescenceThicknessMinimum,iridescenceThicknessMaximum',
    'iridescenceTexture,iridescenceThicknessTexture',
  ],
].map(([s, t]) => ({
  s: (s ?? '').split(',') as (keyof StandardOpts)[],
  t: (t ?? '').split(',') as (keyof StandardOpts)[],
}));
const TRANS_PARAMS =
  'transmission,ior,thickness,dispersion,attenuationColor,attenuationDistance'.split(
    ',',
  ) as (keyof StandardOpts)[];
const TRANS_TRIGGERS = [
  ...TRANS_PARAMS,
  'transmissionTexture' as const,
  'thicknessTexture' as const,
];
const DIRECT_KEYS =
  'metallicChannel,roughnessChannel,clearcoat,clearcoatRoughness,clearcoatTexture,clearcoatRoughnessTexture,clearcoatNormalTexture,clearcoatNormalScale,anisotropyStrength,anisotropyRotation,anisotropyTexture,sheenRoughness,sheenColorTexture,sheenRoughnessTexture,diffuseTransmission,diffuseTransmissionTexture,diffuseTransmissionColorTexture,iridescence,iridescenceIor,iridescenceThicknessMinimum,iridescenceThicknessMaximum,iridescenceTexture,iridescenceThicknessTexture,emissiveIntensity,emissiveTexture,baseColorTexture,metallicRoughnessTexture,metallicTexture,roughnessTexture,alphaTexture,alphaChannel,normalTexture,bumpTexture,bumpScale,displacementTexture,occlusionTexture,specularTexture,specularColorTexture,alphaCutoff,transmissionTexture,thicknessTexture,dispersion,attenuationDistance'.split(
    ',',
  ) as (keyof DefaultStandardOptions)[];
function standardDeclarations(o: StandardOpts): Set<string> {
  const names = new Set(
    'baseColor,metallic,roughness,profileShapeMm,scatterMask,metallicChannel,roughnessChannel,aoChannel,extraChannel,emissive,emissiveIntensity,occlusionStrength,alphaCutoff,alphaHash,shadowAlphaMode,alphaMode,alphaToCoverage,normalScale,bumpScale,displacementScale,displacementBias,displacementMode,specular,specularColor,triplanarSpace,triplanarScale,triplanarSharpness,normalMapSpace,ior'.split(
      ',',
    ),
  );
  for (const g of PHYS_GROUPS)
    if (g.s.some((k) => o[k] !== undefined) || g.t.some((k) => o[k] !== undefined)) {
      for (const k of g.s) names.add(k);
      for (const k of g.t) if (o[k] !== undefined) names.add(k);
    }
  if (o.flatShading !== undefined) names.add('flatShading');
  if (o.twoSidedNormalFlip !== undefined) names.add('twoSidedNormalFlip');
  if (o.specularTexture !== undefined) names.add('specularTexture');
  if (o.directMultiscattering === 'lut') names.add('directMultiscatteringLut');
  if (o.planarReflection === true) names.add('planarReflection');
  if (o.specularColorTexture !== undefined) names.add('specularColorTexture');
  if (TRANS_TRIGGERS.some((k) => o[k] !== undefined)) for (const k of TRANS_PARAMS) names.add(k);
  for (const p of DEFAULT_STANDARD_PBR_PARAM_SCHEMA)
    if (p.type === 'texture2d' && o[p.name as keyof StandardOpts] !== undefined) names.add(p.name);
  if (o.displacementMode === 'parallax' && o.displacementTexture !== undefined)
    names.add(STANDARD_PARALLAX_HEIGHT_PAIR.host);
  return names;
}
function stdParams(
  cs: T.MaterialColorSpace,
  names: ReadonlySet<string>,
): readonly T.MaterialParameter[] {
  const schema = [
    ...T.STANDARD_MATERIAL_PARAM_SCHEMA.filter((e) => !e.type.startsWith('texture')),
    ...T.STANDARD_MATERIAL_PARAM_SCHEMA.filter((e) => e.type.startsWith('texture')),
  ];
  return schema
    .filter((e) => names.has(e.name))
    .map((e) => {
      const tp = e.type.startsWith('texture') ? 'texture' : e.type;
      const req = e.name === 'baseColor' || e.name === 'metallic' || e.name === 'roughness';
      const isCol = e.type === 'color' || (e.type === 'vec3' && e.name !== 'attenuationColor');
      const scs = 'colorSpace' in e ? e.colorSpace : undefined;
      const outCs = isCol && !(tp === 'color' && cs === 'srgb') ? cs : !isCol ? scs : undefined;
      return {
        name: e.name,
        type: tp,
        ...(outCs && { colorSpace: outCs }),
        ...('default' in e && e.default !== undefined && { default: e.default }),
        ...(!req && { optional: true }),
      } as T.MaterialParameter;
    });
}
const aErr = (p: AuthParam, r: MaterialAuthoringValidationReason, a?: unknown): never => {
  throw new MaterialAuthoringContractError(p, r, a);
};
const aRange = (p: AuthParam, v: number, lo: number, hi: number) => {
  if (!Number.isFinite(v)) aErr(p, 'non-finite', v);
  if (v < lo || v > hi) aErr(p, 'range', v);
};
const tRange = (p: TransParam, v: number | undefined, lo: number, hi?: number) => {
  if (v === undefined) return;
  if (!Number.isFinite(v)) throw new MaterialTransmissionContractError(p, 'non-finite', v);
  if (v < lo || (hi !== undefined && v > hi))
    throw new MaterialTransmissionContractError(p, 'range', v);
};
const chkChan = (nm: string, v: number | undefined) => {
  if (v !== undefined && (!Number.isInteger(v) || v < 0 || v > 3))
    throw new Error(`Materials.standard: ${nm} must be an integer in [0, 3]`);
};
const chkUnit = (v: number, msg: string) => {
  if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error(msg);
};
function chkScroll(o: object, mat: 'Standard' | 'Unlit') {
  for (const [slot, val] of Object.entries(o)) {
    if (!slot.endsWith('Texture') || typeof val !== 'object' || val === null) continue;
    const sc = (val as T.MaterialTextureValue).coordinates?.transform?.scroll;
    if (sc === undefined) continue;
    if (!Array.isArray(sc) || sc.length !== 2)
      throw new MaterialAuthoringContractError('textureScroll', 'shape', { slot, scroll: sc }, mat);
    if (!sc.every(Number.isFinite))
      throw new MaterialAuthoringContractError(
        'textureScroll',
        'non-finite',
        { slot, scroll: sc },
        mat,
      );
    if (slot === 'displacementTexture' && (sc[0] !== 0 || sc[1] !== 0))
      throw new MaterialAuthoringContractError(
        'textureScroll',
        'conflict',
        { slot, scroll: sc },
        mat,
      );
  }
}
function chkSubsurface(shape: readonly number[], mask: number) {
  if (!Array.isArray(shape) || shape.length !== 3) aErr('profileShapeMm', 'shape', shape);
  if (shape.some((r) => !Number.isFinite(r))) aErr('profileShapeMm', 'non-finite', shape);
  if (shape.some((r) => r < 0 || r > 12)) aErr('profileShapeMm', 'range', shape);
  aRange('scatterMask', mask, 0, 1);
}
function applyAlpha(
  vals: Record<string, T.MaterialValue>,
  o?: {
    readonly alphaHash?: boolean;
    readonly shadowAlphaMode?: 'material' | 'texture';
    readonly alphaMode?: 'preserve' | 'opaque' | 'premultiplied';
    readonly renderState?: T.MaterialRenderState;
  },
) {
  if (o?.alphaHash !== undefined) vals.alphaHash = Number(o.alphaHash);
  Object.assign(vals, {
    shadowAlphaMode: o?.shadowAlphaMode === 'texture' ? 1 : 0,
    alphaMode: o?.alphaMode === 'opaque' ? 1 : o?.alphaMode === 'premultiplied' ? 2 : 0,
    alphaToCoverage: Number(o?.renderState?.alphaToCoverageEnabled ?? false),
  });
}
type UnlitOpts = { readonly [K in 'alphaChannel' | 'alphaCutoff' | 'queue']?: number } & ({
  readonly [K in 'baseColorTexture' | 'alphaTexture']?: T.MaterialValue;
} & {
  readonly alphaMode?: 'preserve' | 'opaque' | 'premultiplied';
  readonly alphaHash?: boolean;
  readonly shadowAlphaMode?: 'material' | 'texture';
  readonly blendMode?: 'additive';
  readonly renderState?: T.MaterialRenderState;
});
function mkUnlit(
  fn: string,
  rgba: MaterialColorInput4,
  shading: number,
  raw?: UnlitOpts,
): T.MaterialRootAsset {
  const o =
    raw?.blendMode === 'additive'
      ? {
          ...raw,
          alphaMode: raw.alphaMode ?? 'premultiplied',
          renderState: { blend: ADDITIVE_BLEND, depthWriteEnabled: false, ...raw.renderState },
          queue: raw.queue ?? T.RenderQueue.Transparent,
        }
      : raw;
  if (o) chkScroll(o, 'Unlit');
  if (o?.alphaCutoff !== undefined && (o.alphaCutoff < 0 || o.alphaCutoff > 1))
    throw new Error(`Materials.${fn}: invalid alphaCutoff`);
  chkChan('alphaChannel', o?.alphaChannel);
  const values: Record<string, T.MaterialValue> = {
    baseColor: toLinColor(rgba, 4),
    ...(shading !== 0 && { shading }),
  };
  for (const k of ['baseColorTexture', 'alphaTexture', 'alphaChannel', 'alphaCutoff'] as const)
    if (o?.[k] !== undefined) values[k] = o[k];
  applyAlpha(values, o);
  const mkP = (
    nm: string,
    rs: T.MaterialRenderState | undefined,
    q?: number,
    ve?: string,
  ): T.MaterialPass => {
    const tags = ((rs as Record<string, unknown> | undefined)?.tags ?? {}) as Record<
      string,
      string
    >;
    return {
      name: nm,
      program: { module: 'forgeax_material::unlit', ...(ve && { vertexEntry: ve }) },
      renderState: {
        ...rs,
        tags: { LightMode: nm === 'shadow-caster' ? 'ShadowCaster' : 'Forward', ...tags },
        ...(q !== undefined && { queue: q }),
      },
    };
  };
  return {
    kind: 'material',
    domain: 'surface',
    colorSpace: 'linear',
    passes: [
      mkP('forward', o?.renderState, o?.queue),
      mkP('shadow-caster', shadowCasterRenderState(o?.renderState), undefined, 'vs_shadow'),
    ],
    parameters: T.unlitMaterialParameters('linear'),
    values,
  };
}
function unlit(rgba: MaterialColorInput4, opts?: UnlitOpts): T.MaterialRootAsset {
  return mkUnlit('unlit', rgba, 0, opts);
}
const matcap = (
  tex: T.MaterialValue,
  o?: Omit<UnlitOpts, 'baseColorTexture'> & { readonly color?: MaterialColorInput4 },
) => mkUnlit('matcap', o?.color ?? [1, 1, 1, 1], 2, { ...o, baseColorTexture: tex });
const normal = (
  o?: Omit<UnlitOpts, 'baseColorTexture'> & {
    readonly opacity?: number;
    readonly encoding?: 'data' | 'display';
  },
) => mkUnlit('normal', [1, 1, 1, o?.opacity ?? 1], o?.encoding === 'display' ? 3 : 1, o);
const lightFunctionPreview = (o?: {
  readonly mode?: 'uv' | 'spherical';
  readonly cullMode?: 'none' | 'front' | 'back';
}) =>
  mkUnlit('lightFunctionPreview', [1, 1, 1, 1], o?.mode === 'spherical' ? 5 : 4, {
    renderState: {
      blend: STRAIGHT_ALPHA_BLEND,
      depthWriteEnabled: false,
      cullMode: o?.cullMode ?? 'none',
    },
    queue: T.RenderQueue.Transparent,
  });
type PassName = 'forward' | 'deferred' | 'shadow-caster';
type SurfacePassOptions = {
  readonly sceneDepth?: T.MaterialSceneDepth | undefined;
  readonly forwardOnly?: boolean | undefined;
  readonly surfaceModule: string;
  readonly surfaceWgsl?: string | undefined;
  readonly renderState?: T.MaterialRenderState | undefined;
  readonly queue?: number | undefined;
  readonly skinned?: boolean | undefined;
  readonly layerPlan?: ReturnType<typeof T.deriveStandardLayerPlan> | undefined;
};
function hashInlineSurfaceWgsl(source: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
function passState(nm: PassName, o: SurfacePassOptions) {
  const rs = o.renderState ?? {},
    tags = ((rs as Record<string, unknown>).tags ?? {}) as Record<string, string>;
  const lm = nm === 'shadow-caster' ? 'ShadowCaster' : nm === 'forward' ? 'Forward' : 'Deferred';
  return {
    ...(nm === 'shadow-caster' ? shadowCasterRenderState(rs) : rs),
    tags:
      o.surfaceModule === DEFAULT_STANDARD_SURFACE_MODULE
        ? { LightMode: lm, ...tags }
        : {
            ...tags,
            LightMode: lm,
            SurfaceModule: o.surfaceModule,
            SurfaceKind: 'standard',
            GeometryVariant: o.skinned ? 'skinned' : 'rigid',
            LightingLane: 'direct',
            ...(o.surfaceWgsl !== undefined ? { SurfaceWgsl: o.surfaceWgsl } : {}),
          },
    ...(o.queue !== undefined && { queue: o.queue }),
  };
}
function projectPasses(o: SurfacePassOptions): [T.MaterialPass, ...T.MaterialPass[]] {
  const mk = (nm: PassName): T.MaterialPass => {
    return {
      name: nm,
      program: {
        module:
          nm === 'shadow-caster'
            ? 'forgeax::default-shadow-caster'
            : o.skinned
              ? 'forgeax::pbr-skin'
              : 'forgeax_material::standard',
        fragmentEntry:
          nm === 'forward' ? 'fs_main' : nm === 'deferred' ? 'fs_gbuffer' : 'fs_shadow',
        ...(o.sceneDepth && {
          bindings: 'render-material-and-scene-depth' as const,
          sceneDepth: o.sceneDepth,
        }),
        moduleSlots: { surface: o.surfaceModule },
      },
      renderState: passState(nm, o),
    };
  };
  if (o.sceneDepth !== undefined) {
    if (o.sceneDepth !== 'before-pass' && o.sceneDepth !== 'read-only')
      throw new Error('invalid sceneDepth');
    return [mk('forward')];
  }
  const names: PassName[] = ['forward'];
  if (
    !o.renderState?.blend &&
    o.forwardOnly !== true &&
    (o.layerPlan?.passFamily.includes('deferred') ?? true)
  )
    names.push('deferred');
  names.push('shadow-caster');
  return names.map(mk) as [T.MaterialPass, ...T.MaterialPass[]];
}
function validateStdMapConflicts(o: DefaultStandardOptions): void {
  if (o.displacementMode === 'parallax' && o.normalTexture === undefined)
    aErr('displacementMode', 'conflict', 'normalTexture');
  if (o.displacementMode === 'parallax' && o.metallicTexture !== undefined)
    aErr('displacementMode', 'conflict', 'metallicTexture');
  if (
    o.normalMapSpace !== undefined &&
    o.normalMapSpace !== 'tangent' &&
    o.normalMapSpace !== 'object'
  )
    aErr('normalMapSpace', 'range', o.normalMapSpace);
  if (o.normalMapSpace === 'object' && o.bumpTexture !== undefined)
    aErr('normalMapSpace', 'conflict', 'bumpTexture');
}
function validateStdNormalAndDisp(o: DefaultStandardOptions): void {
  if (o.alphaCutoff !== undefined) aRange('alphaCutoff', o.alphaCutoff, 0, 1);
  if (o.normalScale !== undefined) {
    if (!Array.isArray(o.normalScale) || o.normalScale.length !== 2)
      aErr('normalScale', 'shape', o.normalScale);
    if (!Number.isFinite(o.normalScale[0]) || !Number.isFinite(o.normalScale[1]))
      aErr('normalScale', 'non-finite', o.normalScale);
  }
  for (const k of ['bumpScale', 'displacementScale', 'displacementBias'] as const)
    if (o[k] !== undefined && !Number.isFinite(o[k])) aErr(k, 'non-finite', o[k]);
  chkScroll(o, 'Standard');
  if (
    o.displacementMode !== undefined &&
    !Object.hasOwn(T.STANDARD_DISPLACEMENT_MODES, o.displacementMode)
  )
    aErr('displacementMode', 'range', o.displacementMode);
  validateStdMapConflicts(o);
}

function validateStdTriplanarAndTrans(
  o: DefaultStandardOptions,
  trans: number,
  ior: number,
  thick: number,
  attCol: readonly number[],
): void {
  if (o.triplanar !== undefined) {
    const tp = o.triplanar;
    const sc = tp.scale ?? 1;
    const sh = tp.sharpness ?? 1;
    if (tp.space !== 'world' && tp.space !== 'object') aErr('triplanar', 'range', tp);
    if (!Number.isFinite(sc) || !Number.isFinite(sh)) aErr('triplanar', 'non-finite', tp);
    if (sc <= 0 || sh < 1) aErr('triplanar', 'range', tp);
    if (o.normalMapSpace === 'object' || (o.alphaCutoff ?? 0) > 0 || o.alphaHash === true)
      aErr('triplanar', 'conflict', tp);
    const bad = TRIPLANAR_UNSUPPORTED.find((k) => o[k as keyof StandardOpts] !== undefined);
    if (bad) aErr('triplanar', 'conflict', bad);
  }
  chkChan('metallicChannel', o.metallicChannel);
  chkChan('roughnessChannel', o.roughnessChannel);
  chkChan('alphaChannel', o.alphaChannel);
  tRange('transmission', trans, 0, 1);
  tRange('ior', ior, 1);
  tRange('thickness', thick, 0);
  tRange('dispersion', o.dispersion, 0);
  tRange('attenuationDistance', o.attenuationDistance, Number.MIN_VALUE);
  if (attCol.length !== 3 || attCol.some((v) => !Number.isFinite(v) || v < 0 || v > 1))
    throw new MaterialTransmissionContractError('attenuationColor', 'shape', attCol);
}

function populateStdExtraValues(
  values: Record<string, T.MaterialValue>,
  o: DefaultStandardOptions,
): void {
  if (o.flatShading !== undefined) values.flatShading = Number(o.flatShading);
  if (o.twoSidedNormalFlip !== undefined) values.twoSidedNormalFlip = Number(o.twoSidedNormalFlip);
  for (const k of DIRECT_KEYS) if (o[k] !== undefined) values[k] = o[k] as T.MaterialValue;
  for (const k of ['sheenColor', 'diffuseTransmissionColor', 'emissive'] as const)
    if (o[k] !== undefined) values[k] = toLinColor(o[k], 3);
  const emAlias = (o as { readonly emissiveColor?: MaterialColorInput3 }).emissiveColor;
  if (values.emissive === undefined && emAlias !== undefined)
    values.emissive = toLinColor(emAlias, 3);
  if (o.normalScale !== undefined) values.normalScale = [...o.normalScale];
  if (o.normalMapSpace === 'object') values.normalMapSpace = 1;
  if (o.triplanar !== undefined) {
    Object.assign(values, {
      triplanarSpace: o.triplanar.space === 'world' ? 1 : 2,
      triplanarScale: o.triplanar.scale ?? 1,
      triplanarSharpness: o.triplanar.sharpness ?? 1,
    });
  }
  applyAlpha(values, o);
  if (o.directMultiscattering === 'lut') values.directMultiscatteringLut = 1;
  if (o.planarReflection === true) values.planarReflection = 1;
}

function buildBaseStdValues(
  o: DefaultStandardOptions,
  shape: readonly number[],
  mask: number,
  occ: number,
  trans: number,
  ior: number,
  thick: number,
  attCol: readonly number[],
): Record<string, T.MaterialValue> {
  return {
    profileShapeMm: [...shape],
    scatterMask: mask,
    baseColor: o.baseColor === undefined ? [1, 1, 1, 1] : toLinColor(o.baseColor, 4),
    metallic: o.metallic ?? 0,
    roughness: o.roughness ?? 1,
    occlusionStrength: occ,
    displacementScale: o.displacementScale ?? 1,
    displacementBias: o.displacementBias ?? 0,
    displacementMode: T.STANDARD_DISPLACEMENT_MODES[o.displacementMode ?? 'vertex'],
    specular: o.specular ?? 1,
    specularColor: o.specularColor === undefined ? [1, 1, 1] : toLinColor(o.specularColor, 3),
    transmission: trans,
    ior,
    thickness: thick,
    dispersion: o.dispersion ?? 0,
    attenuationColor: [...attCol],
  };
}
interface StandardDefinition {
  readonly parameters: WeakRef<readonly T.MaterialParameter[]>;
  readonly declaredNames: ReadonlySet<string>;
  readonly layerPlan: ReturnType<typeof T.deriveStandardLayerPlan>;
  readonly passes: (T.MaterialPassList | undefined)[];
}

// A flat asset holds its parameter array directly. Let that array own the
// definition lifetime without retaining any instance, texture or device.
const standardDefinitions = new Map<string, StandardDefinition>();
const retiredDefinitions = new FinalizationRegistry<string>((key) => {
  // An older generation can retire after a new one was issued for this key.
  if (standardDefinitions.get(key)?.parameters.deref() === undefined)
    standardDefinitions.delete(key);
});

function standardInstance(
  opts: DefaultStandardOptions,
  values: Record<string, T.MaterialValue>,
  transmissive: boolean,
): T.MaterialRootAsset {
  const declarations = standardDeclarations(opts);
  const switches = opts.staticSwitches;
  const fields = [...declarations].join(',');
  const key = switches === undefined ? fields : `${fields}|${T.canonicalJson(switches)}`;
  let definition = standardDefinitions.get(key);
  let parameters = definition?.parameters.deref();
  if (definition === undefined || parameters === undefined) {
    // Defaults may be borrowed arrays from the shared engine schema.
    parameters = T.freezeJson(
      T.standardSurfaceParameters(stdParams('linear', declarations)).map((field) =>
        Array.isArray(field.default) ? { ...field, default: [...field.default] } : field,
      ),
    );
    definition = {
      parameters: new WeakRef(parameters),
      declaredNames: new Set(parameters.map((parameter) => parameter.name)),
      layerPlan: T.deriveStandardLayerPlan(
        parameters,
        undefined,
        T.standardMaterialStaticSwitches(switches),
      ),
      passes: [],
    };
    standardDefinitions.set(key, definition);
    retiredDefinitions.register(parameters, key);
  }
  for (const name of Object.keys(values)) {
    if (!definition.declaredNames.has(name)) delete values[name];
  }

  // Only four built-in combinations. Arbitrary raster overrides stay on
  // their instance and never enter the shared definition or its key.
  const variant = (opts.skinned === true ? 1 : 0) | (transmissive ? 2 : 0);
  let passes = definition.passes[variant];
  if (passes === undefined) {
    passes = projectPasses({
      surfaceModule: DEFAULT_STANDARD_SURFACE_MODULE,
      renderState: transmissive ? { depthWriteEnabled: true } : undefined,
      queue: transmissive ? 3002 : undefined,
      skinned: opts.skinned,
      // Transmission reads opaque color in the post-backdrop transparent pass (queue 3002).
      forwardOnly: transmissive,
      layerPlan: definition.layerPlan,
    });
    definition.passes[variant] = T.freezeJson(passes);
  }
  if (opts.renderState !== undefined || opts.queue !== undefined) {
    const state = transmissive
      ? { depthWriteEnabled: true, ...opts.renderState }
      : opts.renderState;
    const effectiveQueue = opts.queue ?? (transmissive ? 3002 : undefined);
    const result: T.MaterialPass[] = [];
    for (const pass of passes) {
      if (pass.name === 'deferred' && state?.blend !== undefined) continue;
      result.push({
        ...pass,
        renderState: passState(pass.name as PassName, {
          surfaceModule: DEFAULT_STANDARD_SURFACE_MODULE,
          renderState: state,
          queue: effectiveQueue,
        }),
      });
    }
    passes = result as [T.MaterialPass, ...T.MaterialPass[]];
  }
  return {
    kind: 'material',
    domain: 'surface',
    colorSpace: 'linear',
    ...(switches === undefined ? {} : { staticSwitches: switches }),
    passes,
    parameters,
    values,
  };
}

function stdDefault(o: DefaultStandardOptions): T.MaterialRootAsset {
  if (
    o.directMultiscattering !== undefined &&
    o.directMultiscattering !== 'fit' &&
    o.directMultiscattering !== 'lut'
  )
    aErr('directMultiscattering', 'range', o.directMultiscattering);
  const shape = o.profileShapeMm ?? [0, 0, 0];
  const mask = o.scatterMask ?? 0;
  const occ = o.occlusionStrength ?? 1;
  const trans = o.transmission ?? 0;
  const ior = o.ior ?? 1.5;
  const thick = o.thickness ?? 0;
  const attCol = o.attenuationColor ?? [1, 1, 1];
  chkSubsurface(shape, mask);
  if (occ < 0 || occ > 1) throw new Error('Materials.standard: invalid occlusionStrength');
  validateStdNormalAndDisp(o);
  validateStdTriplanarAndTrans(o, trans, ior, thick, attCol);
  const values = buildBaseStdValues(o, shape, mask, occ, trans, ior, thick, attCol);
  populateStdExtraValues(values, o);
  return standardInstance(o, values, trans > 0);
}
function stdCustom(o: CustomStandardSurfaceOptions): T.MaterialRootAsset {
  if (
    o.alphaClip !== undefined &&
    o.staticSwitches?.alphaClipping !== undefined &&
    o.alphaClip !== o.staticSwitches.alphaClipping
  )
    throw new MaterialAuthoringContractError(
      'alphaClip',
      'conflict',
      'staticSwitches.alphaClipping',
    );
  const surfaceWgsl = o.surfaceWgsl;
  if (
    surfaceWgsl !== undefined &&
    (typeof surfaceWgsl !== 'string' || surfaceWgsl.trim().length === 0)
  ) {
    throw new Error('Materials.standard: surfaceWgsl must be a non-empty WGSL string');
  }
  const surfaceModule =
    o.surfaceModule ??
    (surfaceWgsl !== undefined ? `inline::surface_${hashInlineSurfaceWgsl(surfaceWgsl)}` : '');
  if (surfaceModule.length === 0) {
    throw new Error('Materials.standard: custom surface requires surfaceModule or surfaceWgsl');
  }
  const authoredParams = o.parameters ?? [];
  const authoredValues = o.values ?? {};
  const sw: T.MaterialStaticSwitches = {
    ...o.staticSwitches,
    alphaClipping: o.alphaClip ?? o.staticSwitches?.alphaClipping ?? false,
    alphaHash: o.staticSwitches?.alphaHash ?? false,
  };
  const layerPlan = T.deriveStandardLayerPlan(
    authoredParams.filter((p) => p.optional !== true),
    undefined,
    T.standardMaterialStaticSwitches(sw),
  );
  const planar = o.planarReflection === true;
  if (planar && authoredParams.some((p) => p.name === 'planarReflection'))
    throw new Error("Materials.standard: 'planarReflection' is engine-owned");
  const passes = projectPasses({
    surfaceModule,
    surfaceWgsl,
    sceneDepth: o.sceneDepth,
    forwardOnly: o.forwardOnly,
    renderState: o.renderState,
    queue: o.queue,
    skinned: o.skinned,
    layerPlan,
  });
  const parameters = T.standardSurfaceParameters(
    planar
      ? [...authoredParams, { name: 'planarReflection', type: 'u32', default: 1, optional: true }]
      : authoredParams,
  );
  return definedProps({
    kind: 'material' as const,
    domain: 'surface' as const,
    staticSwitches: sw,
    colorSpace: o.colorSpace === 'srgb' ? undefined : o.colorSpace,
    passes,
    parameters,
    values: planar ? { ...authoredValues, planarReflection: 1 } : authoredValues,
  });
}
export function standard(options: StandardOptions): T.MaterialRootAsset {
  if (
    options.staticSwitches?.preintegratedSkin ||
    options.staticSwitches?.eye ||
    options.staticSwitches?.hair
  )
    throw new Error('Materials.standard: select specialized model through Materials.surface');
  return hasCustomSurface(options)
    ? stdCustom(options as CustomStandardSurfaceOptions)
    : stdDefault(options as DefaultStandardOptions);
}
type SurfSw = Omit<
  T.MaterialStaticSwitches,
  'clearcoat' | 'twoSidedFoliage' | 'cloth' | 'hair' | 'eye' | 'subsurface' | 'preintegratedSkin'
> &
  Partial<
    Record<
      | 'clearcoat'
      | 'subsurface'
      | 'preintegratedSkin'
      | 'twoSidedFoliage'
      | 'cloth'
      | 'hair'
      | 'eye',
      never
    >
  >;
type NoCoat = Partial<Record<Extract<keyof StandardOpts, `clearcoat${string}`>, never>>;
type LitSurf<
  Own extends keyof T.MaterialStaticSwitches = never,
  AllowCustom extends CustomForbidden = never,
> = (DefaultStandardOptions | StandardCustomInputFor<AllowCustom>) & {
  readonly staticSwitches?: SurfSw & Partial<Record<Own, never>>;
};
type CustPick = Pick<
  CustomStandardSurfaceBase,
  'surfaceModule' | 'surfaceWgsl' | 'parameters' | 'values' | 'forwardOnly'
>;
export type SurfaceMaterialOptions =
  | ({
      readonly shadingModel: 'eye';
      readonly irisRegion?: readonly [number, number, number];
      readonly irisDepth?: number;
    } & (
      | Partial<
          Pick<DefaultStandardOptions, 'baseColor' | 'baseColorTexture' | 'roughness' | 'ior'>
        >
      | CustPick
    ))
  | ({ readonly shadingModel: 'hair'; readonly backlit?: number } & (
      | Partial<
          Pick<
            DefaultStandardOptions,
            | 'baseColor'
            | 'baseColorTexture'
            | 'roughness'
            | 'roughnessTexture'
            | 'alphaCutoff'
            | 'alphaHash'
            | 'normalTexture'
            | 'normalScale'
            | 'renderState'
            | 'queue'
            | 'skinned'
          >
        >
      | CustPick
    ))
  | ({
      readonly shadingModel: 'thin-translucent';
      /**
       * Geometric pane coverage mask in `[0, 1]` (default `1.0`), matching
       * `ThinTranslucent` `SurfaceCoverage`. Keep at `1.0` for solid glass panes so
       * physical Fresnel specular reflections stay at full strength; lowering it fades
       * the entire pane (reflections + transmission) toward empty air.
       */
      readonly surfaceCoverage?: number;
      /**
       * Opaque surface-layer opacity in `[0, 1]` (default `0.0`), matching
       * `ThinTranslucent` `Opacity` (frost, dust, painted film over the glass).
       */
      readonly coatingOpacity?: number;
      /** Linear RGB transmission color through the thin glass slab (default `[0.5, 0.5, 0.5]`). */
      readonly transmittanceColor?: readonly [number, number, number];
      readonly queue?: number;
      readonly renderState?: Pick<T.MaterialRenderState, 'cullMode' | 'fog' | 'depthCompare'>;
    } & (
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
            | 'surfaceWgsl'
          >
        >
      | CustPick
    ))
  | ({ readonly shadingModel: 'unlit'; readonly baseColor: MaterialColorInput4 } & UnlitOpts)
  | ({ readonly shadingModel: 'default-lit' } & LitSurf & NoCoat)
  | ({
      readonly shadingModel: 'clear-coat';
      readonly clearcoat?: number;
      readonly clearcoatRoughness?: number;
    } & LitSurf<never, 'clearcoat' | 'clearcoatRoughness'>)
  | ({
      readonly shadingModel: 'two-sided-foliage';
      readonly diffuseTransmission?: number;
      readonly diffuseTransmissionColor?: MaterialColorInput3;
      readonly renderState?: T.MaterialRenderState & { readonly cullMode?: 'none' };
    } & LitSurf<'diffuseTransmission', 'diffuseTransmission' | 'diffuseTransmissionColor'> &
      NoCoat)
  | (({ readonly [K in 'profileShapeMm' | 'scatterMask']?: never } & {
      readonly shadingModel: 'subsurface';
      readonly subsurfaceColor?: MaterialColorInput3;
      /** Subsurface opacity in `[0, 1]`: `0` = maximum translucency, `1` = opaque (no scattering). Defaults to `0.35`. */
      readonly subsurfaceOpacity?: number;
    }) &
      LitSurf<'subsurfaceDiffusion'>)
  | (({ readonly [K in 'profileShapeMm' | 'scatterMask']?: never } & {
      readonly shadingModel: 'preintegrated-skin';
      readonly subsurfaceColor?: MaterialColorInput3;
      /** Subsurface opacity in `[0, 1]`: `0` = maximum translucency, `1` = opaque (no scattering). Defaults to `0.35`. */
      readonly subsurfaceOpacity?: number;
    }) &
      LitSurf<'subsurfaceDiffusion'> &
      NoCoat)
  | ({
      readonly shadingModel: 'subsurface-profile';
      readonly profile?: string;
      readonly scatterMaskTexture?: T.MaterialValue;
      readonly scatterMask?: number;
      readonly profileShapeMm?: never;
    } & LitSurf<'subsurfaceDiffusion'> &
      NoCoat)
  | ({
      readonly shadingModel: 'cloth';
      readonly clothWeight?: number;
      readonly sheenColor?: MaterialColorInput3;
      readonly sheenRoughness?: number;
    } & LitSurf<'sheen', 'clothWeight' | 'sheenColor' | 'sheenRoughness'> &
      NoCoat);
export type ShadingModel = SurfaceMaterialOptions['shadingModel'];
function modParams(
  auth: readonly T.MaterialParameter[],
  defs: Readonly<Record<string, T.MaterialValue>>,
  model: ShadingModel,
) {
  const out = [...auth];
  for (const [nm, val] of Object.entries(defs)) {
    const tp = typeof val === 'number' ? 'f32' : 'vec3',
      ex = out.find((e) => e.name === nm);
    if (!ex) out.push({ name: nm, type: tp });
    else if (ex.type !== tp || ex.optional === true)
      throw new Error(`Materials.surface: ${nm} must be required ${tp} for ${model}`);
  }
  return out;
}
const withInputs = (
  root: T.MaterialRootAsset,
  inp: Readonly<Record<string, T.MaterialValue>>,
  m: ShadingModel,
): T.MaterialRootAsset => ({
  ...root,
  parameters: modParams(root.parameters ?? [], inp, m),
  values: { ...root.values, ...inp },
});
const hasCustomSurface = (
  o: object & { readonly surfaceModule?: string; readonly surfaceWgsl?: string },
): boolean => o.surfaceModule !== undefined || o.surfaceWgsl !== undefined;
const buildSurf = (
  o: object & { readonly surfaceModule?: string; readonly surfaceWgsl?: string },
  extra: Record<string, unknown>,
  defOvr?: Record<string, unknown>,
  custOvr?: Partial<CustomStandardSurfaceOptions>,
): T.MaterialRootAsset =>
  hasCustomSurface(o)
    ? stdCustom({ ...(o as CustomStandardSurfaceOptions), ...extra, ...custOvr })
    : stdDefault({ ...defOvr, ...(o as DefaultStandardOptions), ...extra });
const PHYS_MODELS = {
  'clear-coat': { layer: 'clearcoat' as const, defs: { clearcoat: 1, clearcoatRoughness: 0.1 } },
  'two-sided-foliage': {
    layer: 'diffuseTransmission' as const,
    defs: { diffuseTransmission: 0.55, diffuseTransmissionColor: [0.45, 0.8, 0.16] },
  },
  cloth: {
    layer: 'sheen' as const,
    defs: { clothWeight: 1, sheenColor: [0.4, 0.4, 0.4], sheenRoughness: 0.65 },
  },
};
function buildThinTranslucentSurface(
  o: Extract<SurfaceMaterialOptions, { readonly shadingModel: 'thin-translucent' }>,
): T.MaterialRootAsset {
  const rs = o.renderState as T.MaterialRenderState | undefined;
  if (rs?.blend !== undefined || rs?.depthWriteEnabled === true)
    throw new Error('Materials.surface: thin-translucent owns blend');
  const inp = {
    transmittanceColor: o.transmittanceColor ?? [0.5, 0.5, 0.5],
    surfaceCoverage: o.surfaceCoverage ?? 1,
    coatingOpacity: o.coatingOpacity ?? 0,
  };
  if (inp.transmittanceColor.length !== 3)
    throw new Error('Materials.surface: invalid transmittanceColor');
  for (const v of [...inp.transmittanceColor, inp.surfaceCoverage, inp.coatingOpacity])
    chkUnit(v, 'Materials.surface: invalid thin-sheet input');
  const q = o.queue ?? 3000;
  if (!Number.isInteger(q) || q < 3000)
    throw new Error('Materials.surface: thin-translucent requires transparent queue');
  const flt: GPUBlendState = {
    color: { operation: 'add', srcFactor: 'zero', dstFactor: 'src' },
    alpha: ADDITIVE_BLEND.alpha,
  };
  const root = buildSurf(
    o,
    {
      queue: q,
      ...(hasCustomSurface(o) ? { staticSwitches: { thinTranslucent: true } } : {}),
      renderState: {
        ...o.renderState,
        depthWriteEnabled: false,
        cullMode: o.renderState?.cullMode ?? 'none',
        blend: flt,
      },
    },
    { baseColor: [1, 1, 1, 1], roughness: 0.14 },
  );
  const fwd = root.passes?.[0];
  if (!fwd) throw new Error('missing forward pass');
  const sp = (st: 'filter' | 'radiance', bl: GPUBlendState): T.MaterialPass => ({
    ...fwd,
    name: `thin-${st}`,
    renderState: {
      ...fwd.renderState,
      blend: bl,
      tags: { ...(fwd.renderState?.tags as Record<string, string>), ThinTranslucent: st },
    },
  });
  return {
    ...withInputs(root, inp, 'thin-translucent'),
    passes: [sp('filter', flt), sp('radiance', ADDITIVE_BLEND)],
  };
}

function buildSubsurfaceProfileSurface(
  o: Extract<SurfaceMaterialOptions, { readonly shadingModel: 'subsurface-profile' }>,
): T.MaterialRootAsset {
  const shape = T.subsurfaceProfileShape(T.DEFAULT_SKIN_PROFILE);
  if (!shape) throw new Error('invalid skin profile');
  const inp = { profileShapeMm: shape, scatterMask: o.scatterMask ?? 1 };
  chkSubsurface(inp.profileShapeMm, inp.scatterMask);
  const root = buildSurf(
    o,
    { staticSwitches: { ...o.staticSwitches, subsurfaceDiffusion: true } },
    { ...inp, metallic: 0 },
    !hasCustomSurface(o)
      ? undefined
      : {
          parameters: modParams(
            (o as CustomStandardSurfaceOptions).parameters ?? [],
            inp,
            'subsurface-profile',
          ),
          values: { ...(o as CustomStandardSurfaceOptions).values, ...inp },
        },
  );
  return {
    ...root,
    ...(o.profile !== undefined && { subsurfaceProfile: o.profile }),
    ...(o.scatterMaskTexture !== undefined && {
      parameters: [
        ...(root.parameters ?? []),
        { name: 'scatterMaskTexture', type: 'texture' as const },
      ],
      values: { ...root.values, scatterMaskTexture: o.scatterMaskTexture },
    }),
  };
}

function buildSubsurfaceFamilySurface(
  o: Extract<
    SurfaceMaterialOptions,
    { readonly shadingModel: 'subsurface' | 'preintegrated-skin' | 'subsurface-profile' }
  >,
): T.MaterialRootAsset {
  if (o.shadingModel === 'subsurface-profile') {
    return buildSubsurfaceProfileSurface(o);
  }
  if (
    o.profileShapeMm !== undefined ||
    o.scatterMask !== undefined ||
    o.staticSwitches?.subsurfaceDiffusion !== undefined
  )
    throw new Error('Materials.surface: owns model payload');
  const inp = {
    subsurfaceColor: toLinColor(o.subsurfaceColor ?? [1, 1, 1], 3),
    subsurfaceOpacity: o.subsurfaceOpacity ?? 0.35,
  };
  chkUnit(inp.subsurfaceOpacity, 'Materials.surface: invalid subsurfaceOpacity');
  const hasClearcoatInput =
    o.shadingModel === 'subsurface' && Object.keys(o).some((k) => k.startsWith('clearcoat'));
  const sw = {
    ...o.staticSwitches,
    subsurfaceDiffusion: false,
    ...(o.shadingModel === 'preintegrated-skin'
      ? { preintegratedSkin: true }
      : { subsurface: true }),
    ...(hasClearcoatInput ? { clearcoat: true } : {}),
  };
  const root = buildSurf(
    o,
    { staticSwitches: sw },
    undefined,
    !hasCustomSurface(o)
      ? undefined
      : {
          parameters: modParams(
            (o as CustomStandardSurfaceOptions).parameters ?? [],
            inp,
            o.shadingModel,
          ),
          values: { ...inp, ...(o as CustomStandardSurfaceOptions).values },
        },
  );
  return !hasCustomSurface(o) ? withInputs(root, inp, o.shadingModel) : root;
}

function customPhysicalLayerValues(
  o: Extract<
    SurfaceMaterialOptions,
    { readonly shadingModel: 'clear-coat' | 'two-sided-foliage' | 'cloth' }
  >,
  defs: Readonly<Record<string, T.MaterialValue>>,
): Record<string, T.MaterialValue> {
  const out: Record<string, T.MaterialValue> = { ...defs };
  if (o.shadingModel === 'clear-coat') {
    if (o.clearcoat !== undefined) out.clearcoat = o.clearcoat;
    if (o.clearcoatRoughness !== undefined) out.clearcoatRoughness = o.clearcoatRoughness;
  } else if (o.shadingModel === 'two-sided-foliage') {
    if (o.diffuseTransmission !== undefined) out.diffuseTransmission = o.diffuseTransmission;
    if (o.diffuseTransmissionColor !== undefined) {
      out.diffuseTransmissionColor = toLinColor(o.diffuseTransmissionColor, 3);
    }
  } else {
    if (o.clothWeight !== undefined) out.clothWeight = o.clothWeight;
    if (o.sheenColor !== undefined) out.sheenColor = toLinColor(o.sheenColor, 3);
    if (o.sheenRoughness !== undefined) out.sheenRoughness = o.sheenRoughness;
  }
  return out;
}

function buildPhysicalLayerSurface(
  o: Extract<
    SurfaceMaterialOptions,
    { readonly shadingModel: 'clear-coat' | 'two-sided-foliage' | 'cloth' }
  >,
): T.MaterialRootAsset {
  const fol = o.shadingModel === 'two-sided-foliage';
  const { layer, defs } = PHYS_MODELS[o.shadingModel];
  if (o.staticSwitches?.[layer] !== undefined)
    throw new Error('Materials.surface: owns static switch');
  if (fol && o.renderState?.cullMode !== undefined && o.renderState.cullMode !== 'none')
    throw new Error('Materials.surface: foliage requires cullMode none');
  const sw = {
    ...o.staticSwitches,
    [layer]: true,
    ...(fol && { twoSidedFoliage: true }),
    ...(o.shadingModel === 'cloth' && { cloth: true }),
  };
  const st = {
    staticSwitches: sw,
    ...(fol
      ? { renderState: { ...o.renderState, cullMode: 'none' as const } }
      : o.renderState && { renderState: o.renderState }),
  };
  if (!hasCustomSurface(o)) {
    const root = stdDefault({ ...defs, ...o, ...st } as DefaultStandardOptions);
    return o.shadingModel === 'cloth'
      ? withInputs(
          root,
          { clothWeight: o.clothWeight ?? PHYS_MODELS.cloth.defs.clothWeight },
          'cloth',
        )
      : root;
  }
  const mergedVals = customPhysicalLayerValues(o, defs);
  const custom = o as unknown as CustomStandardSurfaceOptions;
  return stdCustom({
    ...custom,
    ...st,
    parameters: modParams(custom.parameters ?? [], defs, o.shadingModel),
    values: { ...mergedVals, ...custom.values },
  });
}

function validateSurfaceSwitches(o: SurfaceMaterialOptions): void {
  if ('staticSwitches' in o && o.staticSwitches) {
    for (const k of [
      'preintegratedSkin',
      'eye',
      'hair',
      'subsurface',
      'cloth',
      'twoSidedFoliage',
      'clearcoat',
    ] as const) {
      if (o.staticSwitches[k] !== undefined)
        throw new Error(`Materials.surface: select ${k} through shadingModel`);
    }
  }
  if (
    o.shadingModel !== 'clear-coat' &&
    o.shadingModel !== 'subsurface' &&
    Object.keys(o).some((k) => k.startsWith('clearcoat'))
  )
    throw new Error("Materials.surface: clearcoat inputs require shadingModel 'clear-coat'");
}

function surface(o: SurfaceMaterialOptions): T.MaterialRootAsset {
  validateSurfaceSwitches(o);
  switch (o.shadingModel) {
    case 'unlit':
      return unlit(o.baseColor, o);
    case 'default-lit':
      return standard(o);
    case 'eye': {
      const reg = o.irisRegion ?? [0.5, 0.5, 0.14];
      const dep = o.irisDepth ?? 0.35;
      if (!reg.every(Number.isFinite) || reg[2] <= 0)
        throw new Error('Materials.surface: invalid irisRegion');
      chkUnit(dep, 'Materials.surface: invalid irisDepth');
      return withInputs(
        buildSurf(
          o,
          { staticSwitches: { eye: true } },
          { baseColor: [1, 1, 1, 1], roughness: 0.16, ior: 1.336 },
        ),
        { irisDepth: dep, irisRegion: reg },
        'eye',
      );
    }
    case 'hair': {
      const backlit = o.backlit ?? 1;
      chkUnit(backlit, 'Materials.surface: invalid backlit');
      return withInputs(
        buildSurf(
          o,
          { staticSwitches: { hair: true }, renderState: { cullMode: 'none' as const } },
          { baseColor: [0.12, 0.045, 0.018, 1], roughness: 0.35 },
        ),
        { backlit },
        'hair',
      );
    }
    case 'thin-translucent':
      return buildThinTranslucentSurface(o);
    case 'subsurface':
    case 'preintegrated-skin':
    case 'subsurface-profile':
      return buildSubsurfaceFamilySurface(o);
    case 'clear-coat':
    case 'two-sided-foliage':
    case 'cloth':
      return buildPhysicalLayerSurface(o);
    default:
      throw new Error('Materials.surface: unknown shadingModel');
  }
}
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
  | 'skinned'
>;
const lambert = (o: LambertOptions) => stdDefault({ ...o, metallic: 0, roughness: 1, specular: 0 });
export type DecalOptions = Partial<
  Pick<
    DefaultStandardOptions,
    | 'baseColor'
    | 'baseColorTexture'
    | 'normalTexture'
    | 'normalScale'
    | 'roughness'
    | 'roughnessTexture'
    | 'roughnessChannel'
    | 'alphaCutoff'
  >
>;
function decal(o: DecalOptions): T.MaterialRootAsset {
  const values: Record<string, T.MaterialValue> = {
    ...(o.baseColor !== undefined && { baseColor: toLinColor(o.baseColor, 4) }),
  };
  for (const k of [
    'baseColorTexture',
    'normalTexture',
    'normalScale',
    'roughness',
    'roughnessTexture',
    'roughnessChannel',
    'alphaCutoff',
  ] as const)
    if (o[k] !== undefined) values[k] = o[k];
  for (const k of Object.keys(o))
    if (o[k as keyof DecalOptions] !== undefined && !Object.hasOwn(values, k))
      throw new Error(`Materials.decal: unsupported field ${k}`);
  const mat: T.MaterialRootAsset = {
    kind: 'material',
    domain: 'decal',
    colorSpace: 'linear',
    parameters: stdParams(
      'linear',
      standardDeclarations({ ...o, baseColor: o.baseColor ?? [1, 1, 1, 1] }),
    ).filter((p) => Object.hasOwn(values, p.name)),
    values,
  };
  T.assertMaterialAsset(mat, 'Materials.decal');
  return mat;
}
export interface MaterialInstanceOptions {
  /** Source GUID of the parent MaterialAsset (master root or another derived instance). */
  readonly parent: T.AssetGuid | string;
  /** Parameter value overrides; pass `null` to clear an inherited optional value. */
  readonly values?: Readonly<Record<string, T.MaterialValue | null>>;
  /** Optional static-switch overrides compiled against the parent's shader family. */
  readonly staticSwitches?: T.MaterialStaticSwitches;
  /** Optional subsurface profile GUID override. */
  readonly subsurfaceProfile?: string;
  /** Optional particle input bindings for derived VFX materials. */
  readonly particleInputs?: readonly T.MaterialParticleInput[];
}
function instance(o: MaterialInstanceOptions): T.MaterialChildAsset {
  const raw = o as unknown as Record<string, unknown>;
  const mat: Record<string, unknown> = {
    kind: 'material',
    parent: o.parent,
    ...(o.values !== undefined && { values: o.values }),
    ...(o.staticSwitches !== undefined && { staticSwitches: o.staticSwitches }),
    ...(o.subsurfaceProfile !== undefined && { subsurfaceProfile: o.subsurfaceProfile }),
    ...(o.particleInputs !== undefined && { particleInputs: o.particleInputs }),
  };
  for (const field of T.MATERIAL_CHILD_FORBIDDEN_FIELDS) {
    if (Object.hasOwn(raw, field) && raw[field] !== undefined) mat[field] = raw[field];
  }
  T.assertMaterialAsset(mat, 'Materials.instance');
  return mat as unknown as T.MaterialChildAsset;
}
export const Materials = {
  decal,
  instance,
  lightFunction,
  lightFunctionPreview,
  volume: { cloud, cloudInstance },
  postProcess,
  surface,
  unlit,
  matcap,
  normal,
  lambert,
  standard,
  srgb,
} as const;
