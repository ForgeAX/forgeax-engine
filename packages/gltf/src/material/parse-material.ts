import {
  err,
  type GltfError,
  type GltfMaterialPhysicalInvalidDetail,
  type GltfMaterialTransmissionInvalidDetail,
  gltfErr,
  ok,
  type Result,
} from '../errors.js';

export interface GltfTextureIr {
  readonly sampler?: number;
  readonly source: number;
  readonly name?: string;
}

export interface GltfSamplerIr {
  readonly magFilter?: number;
  readonly minFilter?: number;
  readonly wrapS: number;
  readonly wrapT: number;
  readonly name?: string;
}

export interface GltfTextureTransformIr {
  readonly offset?: readonly [number, number];
  readonly rotation?: number;
  readonly scale?: readonly [number, number];
}

export interface GltfTextureInfoIr {
  readonly texture: number;
  readonly sampler?: number;
  readonly texCoord?: number;
  readonly transform?: GltfTextureTransformIr;
}

export interface GltfNormalTextureInfoIr extends GltfTextureInfoIr {
  readonly scale?: number;
}

export interface GltfOcclusionTextureInfoIr extends GltfTextureInfoIr {
  readonly strength?: number;
}

export interface TextureTransformJson {
  readonly offset?: readonly number[];
  readonly rotation?: number;
  readonly scale?: readonly number[];
  readonly texCoord?: number;
}

export interface TextureInfoJson {
  readonly index: number;
  readonly texCoord?: number;
  readonly extensions?: { readonly KHR_texture_transform?: TextureTransformJson };
}

export interface NormalTextureInfoJson extends TextureInfoJson {
  readonly scale?: number;
}

export interface OcclusionTextureInfoJson extends TextureInfoJson {
  readonly strength?: number;
}

export interface GltfMaterialJson {
  readonly name?: string;
  readonly pbrMetallicRoughness?: {
    readonly baseColorFactor?: readonly number[];
    readonly baseColorTexture?: TextureInfoJson;
    readonly metallicFactor?: number;
    readonly roughnessFactor?: number;
    readonly metallicRoughnessTexture?: TextureInfoJson;
  };
  readonly normalTexture?: NormalTextureInfoJson;
  readonly emissiveFactor?: readonly number[];
  readonly emissiveTexture?: TextureInfoJson;
  readonly occlusionTexture?: OcclusionTextureInfoJson;
  readonly alphaMode?: string;
  readonly alphaCutoff?: number;
  readonly doubleSided?: boolean;
  readonly extensions?: {
    readonly KHR_materials_unlit?: Record<string, never>;
    readonly KHR_materials_emissive_strength?: { readonly emissiveStrength?: number };
    readonly KHR_materials_transmission?: {
      readonly transmissionFactor?: number;
      readonly transmissionTexture?: TextureInfoJson;
    };
    readonly KHR_materials_ior?: { readonly ior?: number };
    readonly KHR_materials_volume?: {
      readonly thicknessFactor?: number;
      readonly thicknessTexture?: TextureInfoJson;
      readonly attenuationColor?: readonly number[];
      readonly attenuationDistance?: number;
    };
    readonly KHR_materials_dispersion?: {
      readonly dispersion?: number;
    };
    readonly KHR_materials_clearcoat?: {
      readonly clearcoatFactor?: number;
      readonly clearcoatTexture?: TextureInfoJson;
      readonly clearcoatRoughnessFactor?: number;
      readonly clearcoatRoughnessTexture?: TextureInfoJson;
      readonly clearcoatNormalTexture?: NormalTextureInfoJson;
    };
    readonly KHR_materials_anisotropy?: {
      readonly anisotropyStrength?: number;
      readonly anisotropyRotation?: number;
      readonly anisotropyTexture?: TextureInfoJson;
    };
    readonly KHR_materials_sheen?: {
      readonly sheenColorFactor?: readonly number[];
      readonly sheenColorTexture?: TextureInfoJson;
      readonly sheenRoughnessFactor?: number;
      readonly sheenRoughnessTexture?: TextureInfoJson;
    };
    readonly KHR_materials_iridescence?: {
      readonly iridescenceFactor?: number;
      readonly iridescenceIor?: number;
      readonly iridescenceThicknessMinimum?: number;
      readonly iridescenceThicknessMaximum?: number;
      readonly iridescenceTexture?: TextureInfoJson;
      readonly iridescenceThicknessTexture?: TextureInfoJson;
    };
    readonly KHR_materials_specular?: {
      readonly specularFactor?: number;
      readonly specularTexture?: TextureInfoJson;
      readonly specularColorFactor?: readonly number[];
      readonly specularColorTexture?: TextureInfoJson;
    };
    readonly KHR_materials_diffuse_transmission?: {
      readonly diffuseTransmissionFactor?: number;
      readonly diffuseTransmissionTexture?: TextureInfoJson;
      readonly diffuseTransmissionColorFactor?: readonly number[];
      readonly diffuseTransmissionColorTexture?: TextureInfoJson;
    };
  };
}

export interface GltfMaterialIr {
  readonly name?: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly emissiveFactor?: readonly [number, number, number];
  readonly emissiveStrength?: number;
  readonly unlit?: boolean;
  readonly baseColorTexture?: GltfTextureInfoIr | number;
  readonly emissiveTexture?: GltfTextureInfoIr | number;
  readonly metallicFactor: number;
  readonly roughnessFactor: number;
  readonly metallicRoughnessTexture?: GltfTextureInfoIr | number;
  readonly normalTexture?: GltfNormalTextureInfoIr | number;
  readonly occlusionTexture?: GltfOcclusionTextureInfoIr | number;
  readonly transmissionFactor?: number;
  readonly transmissionTexture?: GltfTextureInfoIr | number;
  readonly transmissionChannel?: number;
  readonly ior?: number;
  readonly thicknessFactor?: number;
  readonly thicknessTexture?: GltfTextureInfoIr | number;
  readonly thicknessChannel?: number;
  readonly attenuationColor?: readonly [number, number, number];
  readonly attenuationDistance?: number;
  readonly dispersion?: number;
  readonly clearcoatFactor?: number;
  readonly clearcoatChannel?: number;
  readonly clearcoatTexture?: GltfTextureInfoIr | number;
  readonly clearcoatRoughnessFactor?: number;
  readonly clearcoatRoughnessChannel?: number;
  readonly clearcoatRoughnessTexture?: GltfTextureInfoIr | number;
  readonly clearcoatNormalTexture?: GltfNormalTextureInfoIr | number;
  readonly clearcoatNormalChannel?: readonly [number, number];
  readonly anisotropyStrength?: number;
  readonly anisotropyRotation?: number;
  readonly anisotropyTexture?: GltfTextureInfoIr | number;
  readonly anisotropyChannel?: readonly [number, number, number];
  readonly sheenColorFactor?: readonly [number, number, number];
  readonly sheenColorTexture?: GltfTextureInfoIr | number;
  readonly sheenColorChannel?: readonly [number, number, number];
  readonly sheenRoughnessFactor?: number;
  readonly sheenRoughnessTexture?: GltfTextureInfoIr | number;
  readonly sheenRoughnessChannel?: number;
  readonly iridescenceFactor?: number;
  readonly iridescenceIor?: number;
  readonly iridescenceThicknessMinimum?: number;
  readonly iridescenceThicknessMaximum?: number;
  readonly iridescenceTexture?: GltfTextureInfoIr | number;
  readonly iridescenceChannel?: number;
  readonly iridescenceThicknessTexture?: GltfTextureInfoIr | number;
  readonly iridescenceThicknessChannel?: number;
  readonly specularFactor?: number;
  readonly specularTexture?: GltfTextureInfoIr | number;
  readonly specularChannel?: number;
  readonly specularColorFactor?: readonly [number, number, number];
  readonly specularColorTexture?: GltfTextureInfoIr | number;
  readonly specularColorChannel?: readonly [number, number, number];
  readonly diffuseTransmissionFactor?: number;
  readonly diffuseTransmissionTexture?: GltfTextureInfoIr | number;
  readonly diffuseTransmissionColorFactor?: readonly [number, number, number];
  readonly diffuseTransmissionColorTexture?: GltfTextureInfoIr | number;
  readonly alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
  readonly alphaCutoff?: number;
  readonly doubleSided?: boolean;
  readonly baseColorTexCoord?: number;
}

/**
 * Every texture-bearing slot of {@link GltfMaterialIr}, in the order material
 * values, pack refs and their ref-index rewrite share.
 */
export const GLTF_MATERIAL_TEXTURE_SLOTS = [
  { slot: 'baseColorTexture', colorSpace: 'srgb' },
  { slot: 'metallicRoughnessTexture', colorSpace: 'linear' },
  { slot: 'normalTexture', colorSpace: 'linear' },
  { slot: 'occlusionTexture', colorSpace: 'linear' },
  { slot: 'emissiveTexture', colorSpace: 'srgb' },
  { slot: 'transmissionTexture', colorSpace: 'linear' },
  { slot: 'thicknessTexture', colorSpace: 'linear' },
  { slot: 'clearcoatTexture', colorSpace: 'linear' },
  { slot: 'clearcoatRoughnessTexture', colorSpace: 'linear' },
  { slot: 'clearcoatNormalTexture', colorSpace: 'linear' },
  { slot: 'anisotropyTexture', colorSpace: 'linear' },
  { slot: 'sheenColorTexture', colorSpace: 'srgb' },
  { slot: 'sheenRoughnessTexture', colorSpace: 'linear' },
  { slot: 'iridescenceTexture', colorSpace: 'linear' },
  { slot: 'iridescenceThicknessTexture', colorSpace: 'linear' },
  { slot: 'specularTexture', colorSpace: 'linear' },
  { slot: 'specularColorTexture', colorSpace: 'srgb' },
  { slot: 'diffuseTransmissionTexture', colorSpace: 'linear' },
  { slot: 'diffuseTransmissionColorTexture', colorSpace: 'srgb' },
] as const satisfies readonly {
  readonly slot: keyof GltfMaterialIr;
  readonly colorSpace: 'srgb' | 'linear';
}[];

export type GltfMaterialTextureSlot = (typeof GLTF_MATERIAL_TEXTURE_SLOTS)[number]['slot'];

/** Normalize a slot binding; the bare-number form names only the texture. */
export function materialTextureBinding(
  info: GltfTextureInfoIr | number | undefined,
): GltfTextureInfoIr | undefined {
  return info === undefined ? undefined : typeof info === 'number' ? { texture: info } : info;
}

const tuple2 = (v: readonly number[] | undefined): readonly [number, number] | undefined =>
  v !== undefined && v.length >= 2 ? [v[0] ?? 0, v[1] ?? 0] : undefined;

const tuple3 = (v: readonly number[] | undefined): readonly [number, number, number] | undefined =>
  v !== undefined && v.length >= 3 ? [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0] : undefined;

function parseTextureInfo(
  info: TextureInfoJson,
  textures: readonly GltfTextureIr[],
): GltfTextureInfoIr {
  const xform = info.extensions?.KHR_texture_transform;
  const offset = tuple2(xform?.offset);
  const scale = tuple2(xform?.scale);
  const transform =
    offset === undefined && xform?.rotation === undefined && scale === undefined
      ? undefined
      : {
          ...(offset === undefined ? {} : { offset }),
          ...(xform?.rotation === undefined ? {} : { rotation: xform.rotation }),
          ...(scale === undefined ? {} : { scale }),
        };
  const sampler = textures[info.index]?.sampler;
  const texCoord = xform?.texCoord ?? info.texCoord;
  return {
    texture: info.index,
    ...(sampler === undefined ? {} : { sampler }),
    ...(texCoord === undefined ? {} : { texCoord }),
    ...(transform === undefined ? {} : { transform }),
  };
}

function optTex(
  key: GltfMaterialTextureSlot,
  info: TextureInfoJson | undefined,
  textures: readonly GltfTextureIr[],
): Partial<GltfMaterialIr> {
  return info === undefined ? {} : { [key]: parseTextureInfo(info, textures) };
}

function optNormalTex(
  key: 'normalTexture' | 'clearcoatNormalTexture',
  info: NormalTextureInfoJson | undefined,
  textures: readonly GltfTextureIr[],
): Partial<GltfMaterialIr> {
  return info === undefined
    ? {}
    : {
        [key]: {
          ...parseTextureInfo(info, textures),
          ...(info.scale === undefined ? {} : { scale: info.scale }),
        },
      };
}

type TransmissionExtension = GltfMaterialTransmissionInvalidDetail['extension'];
type PhysicalExtension = GltfMaterialPhysicalInvalidDetail['extension'];
type MaterialExtensionsJson = NonNullable<GltfMaterialJson['extensions']>;
type AlphaMode = NonNullable<GltfMaterialIr['alphaMode']>;

const transmissionErr = (
  extension: TransmissionExtension,
  field: string,
  reason: GltfMaterialTransmissionInvalidDetail['reason'],
  actual?: unknown,
): GltfError =>
  gltfErr('gltf-material-transmission-invalid', {
    extension,
    field,
    reason,
    ...(actual === undefined ? {} : { actual }),
  });

const physicalErr = (
  extension: PhysicalExtension,
  field: string,
  reason: GltfMaterialPhysicalInvalidDetail['reason'],
  actual?: unknown,
): GltfError =>
  gltfErr('gltf-material-physical-invalid', {
    extension,
    field,
    reason,
    ...(actual === undefined ? {} : { actual }),
  });

function checkScalar<E extends string>(
  mkErr: (ext: E, field: string, reason: 'non-finite' | 'range', actual: unknown) => GltfError,
  ext: E,
  field: string,
  val: number | undefined,
  min?: number,
  max?: number,
  nonFinite: 'non-finite' | 'range' = 'non-finite',
): GltfError | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val)) return mkErr(ext, field, nonFinite, val);
  if ((min !== undefined && val < min) || (max !== undefined && val > max)) {
    return mkErr(ext, field, 'range', val);
  }
  return undefined;
}

function checkRgb<E extends string, R extends string>(
  mkErr: (ext: E, field: string, reason: R, actual: unknown) => GltfError,
  ext: E,
  field: string,
  val: readonly number[] | undefined,
  typeReason: R,
  rangeReason: R,
): GltfError | undefined {
  if (val === undefined) return undefined;
  if (val.length < 3 || val.slice(0, 3).some((c) => typeof c !== 'number' || !Number.isFinite(c))) {
    return mkErr(ext, field, typeReason, val);
  }
  return val.slice(0, 3).some((c) => c < 0 || c > 1)
    ? mkErr(ext, field, rangeReason, val)
    : undefined;
}

type PhysicalCheck =
  | readonly [
      's',
      PhysicalExtension,
      string,
      number | undefined,
      (number | undefined)?,
      (number | undefined)?,
      ('non-finite' | 'range')?,
    ]
  | readonly ['c', PhysicalExtension, string, readonly number[] | undefined];

function runPhysicalChecks(checks: readonly PhysicalCheck[]): GltfError | undefined {
  for (const c of checks) {
    const e =
      c[0] === 's'
        ? checkScalar(physicalErr, c[1], c[2], c[3], c[4], c[5], c[6])
        : checkRgb(physicalErr, c[1], c[2], c[3], 'type', 'range');
    if (e !== undefined) return e;
  }
  return undefined;
}

function validateTransmissionGroup(
  ext: MaterialExtensionsJson,
  alphaMode: AlphaMode | undefined,
): GltfError | undefined {
  const tr = ext.KHR_materials_transmission;
  const vol = ext.KHR_materials_volume;
  const dist = vol?.attenuationDistance;
  const distErr =
    dist === undefined
      ? undefined
      : !Number.isFinite(dist) && dist !== Number.POSITIVE_INFINITY
        ? transmissionErr('KHR_materials_volume', 'attenuationDistance', 'non-finite', dist)
        : Number.isFinite(dist) && dist <= 0
          ? transmissionErr('KHR_materials_volume', 'attenuationDistance', 'range', dist)
          : undefined;
  return (
    checkScalar(
      transmissionErr,
      'KHR_materials_transmission',
      'transmissionFactor',
      tr?.transmissionFactor,
      0,
      1,
    ) ??
    checkScalar(transmissionErr, 'KHR_materials_ior', 'ior', ext.KHR_materials_ior?.ior, 1) ??
    checkScalar(
      transmissionErr,
      'KHR_materials_volume',
      'thicknessFactor',
      vol?.thicknessFactor,
      0,
    ) ??
    checkScalar(
      transmissionErr,
      'KHR_materials_dispersion',
      'dispersion',
      ext.KHR_materials_dispersion?.dispersion,
      0,
    ) ??
    checkRgb(
      transmissionErr,
      'KHR_materials_volume',
      'attenuationColor',
      vol?.attenuationColor,
      'range',
      'range',
    ) ??
    distErr ??
    (alphaMode === 'BLEND' && (tr?.transmissionFactor ?? 0) > 0
      ? transmissionErr('KHR_materials_transmission', 'alphaMode', 'blend', alphaMode)
      : undefined)
  );
}

function validatePhysicalExtensions(ext: MaterialExtensionsJson): GltfError | undefined {
  const cc = ext.KHR_materials_clearcoat;
  const aniso = ext.KHR_materials_anisotropy;
  const sheen = ext.KHR_materials_sheen;
  const irid = ext.KHR_materials_iridescence;
  const spec = ext.KHR_materials_specular;
  const dt = ext.KHR_materials_diffuse_transmission;
  return runPhysicalChecks([
    ['s', 'KHR_materials_clearcoat', 'clearcoatFactor', cc?.clearcoatFactor, 0, 1],
    [
      's',
      'KHR_materials_clearcoat',
      'clearcoatRoughnessFactor',
      cc?.clearcoatRoughnessFactor,
      0,
      1,
    ],
    [
      's',
      'KHR_materials_clearcoat',
      'clearcoatNormalTexture.scale',
      cc?.clearcoatNormalTexture?.scale,
      0,
      undefined,
      'range',
    ],
    ['s', 'KHR_materials_anisotropy', 'anisotropyStrength', aniso?.anisotropyStrength, 0, 1],
    ['s', 'KHR_materials_anisotropy', 'anisotropyRotation', aniso?.anisotropyRotation],
    ['s', 'KHR_materials_sheen', 'sheenRoughnessFactor', sheen?.sheenRoughnessFactor, 0, 1],
    ['c', 'KHR_materials_sheen', 'sheenColorFactor', sheen?.sheenColorFactor],
    ['s', 'KHR_materials_iridescence', 'iridescenceFactor', irid?.iridescenceFactor, 0, 1],
    ['s', 'KHR_materials_iridescence', 'iridescenceIor', irid?.iridescenceIor, 1],
    [
      's',
      'KHR_materials_iridescence',
      'iridescenceThicknessMinimum',
      irid?.iridescenceThicknessMinimum,
      0,
    ],
    [
      's',
      'KHR_materials_iridescence',
      'iridescenceThicknessMaximum',
      irid?.iridescenceThicknessMaximum,
      0,
    ],
    ['s', 'KHR_materials_specular', 'specularFactor', spec?.specularFactor, 0, 1],
    ['c', 'KHR_materials_specular', 'specularColorFactor', spec?.specularColorFactor],
    [
      's',
      'KHR_materials_diffuse_transmission',
      'diffuseTransmissionFactor',
      dt?.diffuseTransmissionFactor,
      0,
      1,
    ],
    [
      'c',
      'KHR_materials_diffuse_transmission',
      'diffuseTransmissionColorFactor',
      dt?.diffuseTransmissionColorFactor,
    ],
    [
      's',
      'KHR_materials_emissive_strength',
      'emissiveStrength',
      ext.KHR_materials_emissive_strength?.emissiveStrength,
      0,
      undefined,
      'range',
    ],
  ]);
}

function opticalExtensionFields(
  ext: MaterialExtensionsJson,
  textures: readonly GltfTextureIr[],
): Partial<GltfMaterialIr> {
  const tr = ext.KHR_materials_transmission;
  const vol = ext.KHR_materials_volume;
  const cc = ext.KHR_materials_clearcoat;
  const aniso = ext.KHR_materials_anisotropy;
  const attenColor = tuple3(vol?.attenuationColor);
  const attenDist = vol?.attenuationDistance;
  return {
    ...(ext.KHR_materials_emissive_strength?.emissiveStrength === undefined
      ? {}
      : { emissiveStrength: ext.KHR_materials_emissive_strength.emissiveStrength }),
    ...(tr && {
      transmissionFactor: tr.transmissionFactor ?? 0,
      transmissionChannel: 0,
      ...optTex('transmissionTexture', tr.transmissionTexture, textures),
    }),
    ...(ext.KHR_materials_ior && { ior: ext.KHR_materials_ior.ior ?? 1.5 }),
    ...(vol && {
      thicknessFactor: vol.thicknessFactor ?? 0,
      thicknessChannel: 1,
      ...optTex('thicknessTexture', vol.thicknessTexture, textures),
      ...(attenColor && { attenuationColor: attenColor }),
      ...(attenDist !== undefined &&
        Number.isFinite(attenDist) && { attenuationDistance: attenDist }),
    }),
    ...(ext.KHR_materials_dispersion && {
      dispersion: ext.KHR_materials_dispersion.dispersion ?? 0,
    }),
    ...(cc && {
      clearcoatFactor: cc.clearcoatFactor ?? 0,
      clearcoatChannel: 0,
      clearcoatRoughnessFactor: cc.clearcoatRoughnessFactor ?? 0,
      clearcoatRoughnessChannel: 1,
      clearcoatNormalChannel: [0, 1] as const,
      ...optTex('clearcoatTexture', cc.clearcoatTexture, textures),
      ...optTex('clearcoatRoughnessTexture', cc.clearcoatRoughnessTexture, textures),
      ...optNormalTex('clearcoatNormalTexture', cc.clearcoatNormalTexture, textures),
    }),
    ...(aniso && {
      anisotropyStrength: aniso.anisotropyStrength ?? 0,
      anisotropyRotation: aniso.anisotropyRotation ?? 0,
      anisotropyChannel: [0, 1, 2] as const,
      ...optTex('anisotropyTexture', aniso.anisotropyTexture, textures),
    }),
  };
}

function surfaceExtensionFields(
  ext: MaterialExtensionsJson,
  textures: readonly GltfTextureIr[],
): Partial<GltfMaterialIr> {
  const sheen = ext.KHR_materials_sheen;
  const irid = ext.KHR_materials_iridescence;
  const spec = ext.KHR_materials_specular;
  const dt = ext.KHR_materials_diffuse_transmission;
  return {
    ...(sheen && {
      sheenColorFactor: tuple3(sheen.sheenColorFactor) ?? [0, 0, 0],
      sheenColorChannel: [0, 1, 2] as const,
      sheenRoughnessFactor: sheen.sheenRoughnessFactor ?? 0,
      sheenRoughnessChannel: 3,
      ...optTex('sheenColorTexture', sheen.sheenColorTexture, textures),
      ...optTex('sheenRoughnessTexture', sheen.sheenRoughnessTexture, textures),
    }),
    ...(irid && {
      iridescenceFactor: irid.iridescenceFactor ?? 0,
      iridescenceIor: irid.iridescenceIor ?? 1.3,
      iridescenceThicknessMinimum: irid.iridescenceThicknessMinimum ?? 100,
      iridescenceThicknessMaximum: irid.iridescenceThicknessMaximum ?? 400,
      iridescenceChannel: 0,
      iridescenceThicknessChannel: 1,
      ...optTex('iridescenceTexture', irid.iridescenceTexture, textures),
      ...optTex('iridescenceThicknessTexture', irid.iridescenceThicknessTexture, textures),
    }),
    ...(spec && {
      specularFactor: spec.specularFactor ?? 1,
      specularChannel: 3,
      specularColorFactor: tuple3(spec.specularColorFactor) ?? [1, 1, 1],
      specularColorChannel: [0, 1, 2] as const,
      ...optTex('specularTexture', spec.specularTexture, textures),
      ...optTex('specularColorTexture', spec.specularColorTexture, textures),
    }),
    ...(dt && {
      diffuseTransmissionFactor: dt.diffuseTransmissionFactor ?? 0,
      diffuseTransmissionColorFactor: tuple3(dt.diffuseTransmissionColorFactor) ?? [1, 1, 1],
      ...optTex('diffuseTransmissionTexture', dt.diffuseTransmissionTexture, textures),
      ...optTex('diffuseTransmissionColorTexture', dt.diffuseTransmissionColorTexture, textures),
    }),
  };
}

function baseColorTuple(
  pbr: GltfMaterialJson['pbrMetallicRoughness'],
): readonly [number, number, number, number] {
  const bc = pbr?.baseColorFactor ?? [1, 1, 1, 1];
  return [bc[0] ?? 1, bc[1] ?? 1, bc[2] ?? 1, bc[3] ?? 1];
}

function parseUnlitMaterial(
  matJson: GltfMaterialJson,
  baseColorFactor: readonly [number, number, number, number],
  alpha: Partial<GltfMaterialIr>,
  textures: readonly GltfTextureIr[],
): GltfMaterialIr {
  return {
    ...(matJson.name === undefined ? {} : { name: matJson.name }),
    unlit: true,
    baseColorFactor,
    metallicFactor: 0,
    roughnessFactor: 1,
    ...optTex('baseColorTexture', matJson.pbrMetallicRoughness?.baseColorTexture, textures),
    ...alpha,
    ...(matJson.doubleSided === undefined ? {} : { doubleSided: matJson.doubleSided }),
  };
}

function parseAlpha(matJson: GltfMaterialJson): {
  readonly alphaMode?: AlphaMode;
  readonly alphaCutoff?: number;
} {
  const alphaMode: AlphaMode | undefined =
    matJson.alphaMode === 'MASK' || matJson.alphaMode === 'BLEND' ? matJson.alphaMode : undefined;
  return {
    ...(alphaMode === undefined ? {} : { alphaMode }),
    ...(alphaMode === 'MASK' ? { alphaCutoff: matJson.alphaCutoff ?? 0.5 } : {}),
  };
}

export function parseMaterial(
  matJson: GltfMaterialJson,
  textures: readonly GltfTextureIr[],
): Result<GltfMaterialIr, GltfError> {
  const pbr = matJson.pbrMetallicRoughness;
  const baseColorFactor = baseColorTuple(pbr);
  const alpha = parseAlpha(matJson);
  const ext = matJson.extensions;
  if (ext?.KHR_materials_unlit !== undefined)
    return ok(parseUnlitMaterial(matJson, baseColorFactor, alpha, textures));
  const invalid =
    ext === undefined
      ? undefined
      : (validateTransmissionGroup(ext, alpha.alphaMode) ?? validatePhysicalExtensions(ext));
  if (invalid !== undefined) return err(invalid);
  const emissiveFactor = tuple3(matJson.emissiveFactor);
  const occ = matJson.occlusionTexture;
  const baseColorTexCoord = pbr?.baseColorTexture?.texCoord;
  return ok({
    ...(matJson.name === undefined ? {} : { name: matJson.name }),
    baseColorFactor,
    ...(emissiveFactor === undefined ? {} : { emissiveFactor }),
    metallicFactor: pbr?.metallicFactor ?? 1.0,
    roughnessFactor: pbr?.roughnessFactor ?? 1.0,
    ...optTex('baseColorTexture', pbr?.baseColorTexture, textures),
    ...optTex('metallicRoughnessTexture', pbr?.metallicRoughnessTexture, textures),
    ...optNormalTex('normalTexture', matJson.normalTexture, textures),
    ...(occ && {
      occlusionTexture: {
        ...parseTextureInfo(occ, textures),
        ...(occ.strength === undefined ? {} : { strength: occ.strength }),
      },
    }),
    ...optTex('emissiveTexture', matJson.emissiveTexture, textures),
    ...(ext === undefined ? {} : opticalExtensionFields(ext, textures)),
    ...(ext === undefined ? {} : surfaceExtensionFields(ext, textures)),
    ...alpha,
    ...(matJson.doubleSided === true ? { doubleSided: true } : {}),
    ...(baseColorTexCoord === undefined || baseColorTexCoord === 0 ? {} : { baseColorTexCoord }),
  });
}
