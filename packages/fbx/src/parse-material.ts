// parse-material.ts — Truthful FBX source material facts and explicit replacement (D20).
//
// The engine does not infer or fit DCC shading models (Phong shininess, legacy
// Lambert, vendor graphs) into PBR look-dev. Callers inspect truthful source
// facts + loss diagnostics and supply explicit project material replacements.

import type {
  MaterialAsset,
  MaterialPod,
  MaterialTextureBindingPod,
  MaterialTextureSlot,
  TexturePod,
} from '@forgeax/engine-types';

/** Local artifact key carrying serialized FbxMaterialFacts on imported FBX materials. */
export const FBX_MATERIAL_FACTS_ARTIFACT = 'fbx-material-facts';

/** Explicit neutral placeholders used only when a PBR channel is absent from source facts. */
export const FBX_NEUTRAL_BASE_COLOR = [0.5, 0.5, 0.5, 1] as const;
export const FBX_NEUTRAL_METALLIC = 0;
export const FBX_NEUTRAL_ROUGHNESS = 1;

/** Raw texture binding reported on an FBX material node. */
export interface FbxRawMaterialTextureRef {
  readonly channel: string;
  readonly textureIndex?: number;
  readonly filePath?: string;
  readonly uvSet?: number;
  readonly uvSetName?: string;
}

/** JSON shape emitted by bridge.c write_materials (plus optional extended source facts). */
export interface FbxRawMaterial {
  readonly name?: string;
  readonly sourceIndex?: number;
  readonly kind: 'stingray-pbs' | 'phong' | 'lambert' | 'fallback';
  readonly shadingModel?: string;
  readonly baseColor?: readonly [number, number, number];
  readonly diffuse?: readonly [number, number, number];
  readonly shininess?: number;
  readonly specular?: readonly [number, number, number];
  readonly emissive?: readonly [number, number, number];
  readonly stingrayProps?: {
    readonly baseColor?: readonly [number, number, number];
    readonly metallic?: number;
    readonly roughness?: number;
    readonly emissive?: readonly [number, number, number];
  };
  readonly textures?: readonly FbxRawMaterialTextureRef[];
  readonly uvSets?: readonly number[];
  readonly properties?: Readonly<Record<string, unknown>>;
}

/** Closed union of material translation loss/unmapped diagnostics. */
export type FbxMaterialLossCode =
  | 'fbx-material-shading-model-unmapped'
  | 'fbx-material-property-unmapped'
  | 'fbx-material-pbr-channel-missing'
  | 'fbx-material-texture-unmapped'
  | 'fbx-material-fallback-placeholder';

/** Structured loss or unmapped-property diagnostic for one FBX material slot. */
export interface FbxMaterialDiagnostic {
  readonly code: FbxMaterialLossCode;
  readonly slotIndex: number;
  readonly materialName?: string;
  readonly property?: string;
  readonly detail: string;
}

/** Truthful source texture reference extracted from an FBX material. */
export interface FbxMaterialTextureRef {
  readonly channel: string;
  readonly textureIndex?: number;
  readonly filePath?: string;
  readonly uvSet: number;
  readonly uvSetName?: string;
}

/** Unmodified DCC source properties preserved for caller/project material mapping. */
export interface FbxMaterialSourceProperties {
  readonly baseColor?: readonly [number, number, number];
  readonly diffuse?: readonly [number, number, number];
  readonly specular?: readonly [number, number, number];
  readonly shininess?: number;
  readonly metallic?: number;
  readonly roughness?: number;
  readonly emissive?: readonly [number, number, number];
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Complete truthful source facts for one FBX material slot. */
export interface FbxMaterialFacts {
  readonly slotIndex: number;
  readonly name?: string;
  readonly sourceKind: FbxRawMaterial['kind'];
  readonly shadingModel: string;
  readonly properties: FbxMaterialSourceProperties;
  readonly textures: readonly FbxMaterialTextureRef[];
  readonly uvSets: readonly number[];
  readonly diagnostics: readonly FbxMaterialDiagnostic[];
  readonly replaced: boolean;
}

/** Explicit caller/project replacement for an FBX material slot. */
export interface FbxMaterialReplacement {
  readonly name?: string;
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly metallicFactor?: number;
  readonly roughnessFactor?: number;
  readonly textureBindings?: readonly MaterialTextureBindingPod[];
  /** Optional complete engine MaterialAsset payload replacing the default material output. */
  readonly materialAsset?: MaterialAsset;
  /** Optional project-owned MaterialAsset GUID bound to mesh slots referencing this material. */
  readonly materialGuid?: string;
}

export type FbxMaterialReplacementResolver = (
  facts: FbxMaterialFacts,
) => FbxMaterialReplacement | undefined;

export type FbxMaterialReplacements =
  | Readonly<Record<string, FbxMaterialReplacement>>
  | FbxMaterialReplacementResolver;

export interface ParseFbxMaterialOptions {
  readonly slotIndex?: number;
  readonly textures?: readonly TexturePod[];
  readonly materialReplacements?: FbxMaterialReplacements;
}

/** MaterialPod augmented with truthful FBX source facts, diagnostics, and explicit replacement. */
export interface FbxParsedMaterial extends MaterialPod {
  readonly facts: FbxMaterialFacts;
  readonly diagnostics: readonly FbxMaterialDiagnostic[];
  readonly replacement?: FbxMaterialReplacement;
}

const DIRECT_TEXTURE_CHANNELS: Readonly<Record<string, MaterialTextureSlot>> = {
  basecolor: 'baseColorTexture',
  base_color: 'baseColorTexture',
  albedo: 'baseColorTexture',
  diffuse: 'baseColorTexture',
  diffusecolor: 'baseColorTexture',
  normal: 'normalTexture',
  normalmap: 'normalTexture',
  metallicroughness: 'metallicRoughnessTexture',
  metallic: 'metallicTexture',
  metalness: 'metallicTexture',
  roughness: 'roughnessTexture',
  emissive: 'emissiveTexture',
  emissivecolor: 'emissiveTexture',
  occlusion: 'occlusionTexture',
  ambientocclusion: 'occlusionTexture',
  alpha: 'alphaTexture',
  opacity: 'alphaTexture',
};

function finiteRgb(
  rgb: readonly [number, number, number] | undefined,
): readonly [number, number, number] | undefined {
  if (
    rgb === undefined ||
    rgb.length !== 3 ||
    !Number.isFinite(rgb[0]) ||
    !Number.isFinite(rgb[1]) ||
    !Number.isFinite(rgb[2])
  ) {
    return undefined;
  }
  return [rgb[0], rgb[1], rgb[2]];
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeSlotIndex(raw: FbxRawMaterial, optionSlotIndex?: number): number {
  if (
    typeof optionSlotIndex === 'number' &&
    Number.isInteger(optionSlotIndex) &&
    optionSlotIndex >= 0
  ) {
    return optionSlotIndex;
  }
  if (
    typeof raw.sourceIndex === 'number' &&
    Number.isInteger(raw.sourceIndex) &&
    raw.sourceIndex >= 0
  ) {
    return raw.sourceIndex;
  }
  return 0;
}

function makeDiagnostic(
  slotIndex: number,
  materialName: string | undefined,
  code: FbxMaterialLossCode,
  detail: string,
  property?: string,
): FbxMaterialDiagnostic {
  return {
    code,
    slotIndex,
    ...(materialName === undefined ? {} : { materialName }),
    ...(property === undefined ? {} : { property }),
    detail,
  };
}

function normalizeTextureChannel(channel: string): string {
  return channel
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '');
}

function extractSourceProperties(raw: FbxRawMaterial): FbxMaterialSourceProperties {
  const baseColor = finiteRgb(raw.stingrayProps?.baseColor ?? raw.baseColor);
  const diffuse = finiteRgb(raw.diffuse);
  const specular = finiteRgb(raw.specular);
  const shininess = finiteNumber(raw.shininess);
  const metallic = finiteNumber(raw.stingrayProps?.metallic);
  const roughness = finiteNumber(raw.stingrayProps?.roughness);
  const emissive = finiteRgb(raw.stingrayProps?.emissive ?? raw.emissive);
  const extraEntries = raw.properties !== undefined ? Object.entries(raw.properties) : [];
  const extra = extraEntries.length > 0 ? Object.fromEntries(extraEntries) : undefined;
  return {
    ...(baseColor === undefined ? {} : { baseColor }),
    ...(diffuse === undefined ? {} : { diffuse }),
    ...(specular === undefined ? {} : { specular }),
    ...(shininess === undefined ? {} : { shininess }),
    ...(metallic === undefined ? {} : { metallic }),
    ...(roughness === undefined ? {} : { roughness }),
    ...(emissive === undefined ? {} : { emissive }),
    ...(extra === undefined ? {} : { extra }),
  };
}

function extractTextureFacts(
  raw: FbxRawMaterial,
  slotIndex: number,
  docTextures: readonly TexturePod[] | undefined,
  diagnostics: FbxMaterialDiagnostic[],
): {
  readonly textures: readonly FbxMaterialTextureRef[];
  readonly uvSets: readonly number[];
  readonly directBindings: readonly MaterialTextureBindingPod[];
} {
  const uvSetSet = new Set<number>();
  for (const uv of raw.uvSets ?? []) {
    if (Number.isInteger(uv) && uv >= 0) uvSetSet.add(uv);
  }
  const textures: FbxMaterialTextureRef[] = [];
  const directBindings: MaterialTextureBindingPod[] = [];
  const seenSlots = new Set<MaterialTextureSlot>();

  for (const ref of raw.textures ?? []) {
    const uvSet =
      typeof ref.uvSet === 'number' && Number.isInteger(ref.uvSet) && ref.uvSet >= 0
        ? ref.uvSet
        : 0;
    uvSetSet.add(uvSet);
    const textureIndex =
      typeof ref.textureIndex === 'number' &&
      Number.isInteger(ref.textureIndex) &&
      ref.textureIndex >= 0
        ? ref.textureIndex
        : undefined;
    const resolvedDocTex = textureIndex !== undefined ? docTextures?.[textureIndex] : undefined;
    const filePath = ref.filePath ?? resolvedDocTex?.filePath;
    textures.push({
      channel: ref.channel,
      ...(textureIndex === undefined ? {} : { textureIndex }),
      ...(filePath === undefined ? {} : { filePath }),
      uvSet,
      ...(ref.uvSetName === undefined ? {} : { uvSetName: ref.uvSetName }),
    });

    const mappedSlot = DIRECT_TEXTURE_CHANNELS[normalizeTextureChannel(ref.channel)];
    if (mappedSlot === undefined) {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-texture-unmapped',
          `FBX texture channel "${ref.channel}" has no direct engine material slot; bind explicitly via materialReplacements`,
          ref.channel,
        ),
      );
      continue;
    }
    if (textureIndex === undefined) {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-texture-unmapped',
          `FBX texture channel "${ref.channel}" has no resolved textureIndex; bind explicitly via materialReplacements`,
          ref.channel,
        ),
      );
      continue;
    }
    if (seenSlots.has(mappedSlot)) {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-texture-unmapped',
          `duplicate FBX texture channel "${ref.channel}" targeting slot "${mappedSlot}" was preserved in facts only`,
          ref.channel,
        ),
      );
      continue;
    }
    seenSlots.add(mappedSlot);
    directBindings.push({
      slot: mappedSlot,
      textureIndex,
      ...(uvSet === 0 ? {} : { texCoord: uvSet }),
    });
  }

  return {
    textures,
    uvSets: [...uvSetSet].sort((a, b) => a - b),
    directBindings,
  };
}

function resolveReplacement(
  facts: FbxMaterialFacts,
  replacements: FbxMaterialReplacements | undefined,
): FbxMaterialReplacement | undefined {
  if (replacements === undefined) return undefined;
  if (typeof replacements === 'function') return replacements(facts);
  const name = facts.name?.trim();
  if (name !== undefined && name.length > 0) {
    const bySourceKey = replacements[`fbx:material:${name}`];
    if (bySourceKey !== undefined) return bySourceKey;
    const byName = replacements[name];
    if (byName !== undefined) return byName;
  }
  return replacements[`slot:${facts.slotIndex}`] ?? replacements[String(facts.slotIndex)];
}

/**
 * Extract truthful FBX source material facts and loss diagnostics without
 * inferring or fitting DCC appearance parameters into PBR values.
 */
export function extractFbxMaterialFacts(
  raw: FbxRawMaterial,
  options: Omit<ParseFbxMaterialOptions, 'materialReplacements'> = {},
): FbxMaterialFacts {
  return buildMaterialAnalysis(raw, options).facts;
}

function buildMaterialAnalysis(
  raw: FbxRawMaterial,
  options: Omit<ParseFbxMaterialOptions, 'materialReplacements'>,
): {
  readonly facts: FbxMaterialFacts;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly metallicFactor: number;
  readonly roughnessFactor: number;
  readonly directBindings: readonly MaterialTextureBindingPod[];
} {
  const slotIndex = normalizeSlotIndex(raw, options.slotIndex);
  const shadingModel = raw.shadingModel?.trim() || raw.kind;
  const properties = extractSourceProperties(raw);
  const diagnostics: FbxMaterialDiagnostic[] = [];
  const { textures, uvSets, directBindings } = extractTextureFacts(
    raw,
    slotIndex,
    options.textures,
    diagnostics,
  );

  let baseColorFactor: readonly [number, number, number, number] = FBX_NEUTRAL_BASE_COLOR;
  let metallicFactor = FBX_NEUTRAL_METALLIC;
  let roughnessFactor = FBX_NEUTRAL_ROUGHNESS;

  if (raw.kind === 'stingray-pbs') {
    if (properties.baseColor !== undefined) {
      baseColorFactor = [
        properties.baseColor[0],
        properties.baseColor[1],
        properties.baseColor[2],
        1,
      ];
    } else {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-pbr-channel-missing',
          'StingrayPBS material omitted baseColor; using explicit neutral placeholder',
          'baseColor',
        ),
      );
    }
    if (properties.metallic !== undefined) {
      metallicFactor = properties.metallic;
    } else {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-pbr-channel-missing',
          'StingrayPBS material omitted metallic; using explicit neutral dielectric placeholder (0)',
          'metallic',
        ),
      );
    }
    if (properties.roughness !== undefined) {
      roughnessFactor = properties.roughness;
    } else {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-pbr-channel-missing',
          'StingrayPBS material omitted roughness; using explicit neutral matte placeholder (1)',
          'roughness',
        ),
      );
    }
  } else if (raw.kind === 'phong' || raw.kind === 'lambert') {
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-shading-model-unmapped',
        `FBX shading model "${shadingModel}" is not heuristically fitted to PBR; supply an explicit materialReplacement for look-dev`,
        'shadingModel',
      ),
    );
    const directColor = properties.diffuse ?? properties.baseColor;
    if (directColor !== undefined) {
      baseColorFactor = [directColor[0], directColor[1], directColor[2], 1];
    } else {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-pbr-channel-missing',
          `FBX "${shadingModel}" material omitted diffuse/baseColor; using explicit neutral placeholder`,
          'baseColor',
        ),
      );
    }
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-pbr-channel-missing',
        `FBX "${shadingModel}" does not author PBR metallic; using neutral placeholder (0)`,
        'metallic',
      ),
    );
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-pbr-channel-missing',
        `FBX "${shadingModel}" does not author PBR roughness; using neutral matte placeholder (1) without DCC shininess fitting`,
        'roughness',
      ),
    );
  } else {
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-fallback-placeholder',
        `FBX material "${shadingModel}" has no recognized source shading definition; using explicit neutral placeholder`,
        'shadingModel',
      ),
    );
    const directColor = properties.diffuse ?? properties.baseColor;
    if (directColor !== undefined) {
      baseColorFactor = [directColor[0], directColor[1], directColor[2], 1];
    } else {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-pbr-channel-missing',
          'FBX fallback material omitted baseColor; using explicit neutral placeholder',
          'baseColor',
        ),
      );
    }
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-pbr-channel-missing',
        'FBX fallback material omitted metallic; using explicit neutral placeholder (0)',
        'metallic',
      ),
    );
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-pbr-channel-missing',
        'FBX fallback material omitted roughness; using explicit neutral matte placeholder (1)',
        'roughness',
      ),
    );
  }

  if (properties.shininess !== undefined) {
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-property-unmapped',
        `FBX property "shininess" (${properties.shininess}) is preserved in source facts and not fitted to PBR roughness`,
        'shininess',
      ),
    );
  }
  if (properties.specular !== undefined) {
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-property-unmapped',
        'FBX property "specular" is preserved in source facts and not fitted to PBR scalars',
        'specular',
      ),
    );
  }
  if (properties.emissive !== undefined) {
    diagnostics.push(
      makeDiagnostic(
        slotIndex,
        raw.name,
        'fbx-material-property-unmapped',
        'FBX property "emissive" is preserved in source facts; apply via explicit materialReplacement if required',
        'emissive',
      ),
    );
  }
  if (properties.extra !== undefined) {
    for (const key of Object.keys(properties.extra)) {
      diagnostics.push(
        makeDiagnostic(
          slotIndex,
          raw.name,
          'fbx-material-property-unmapped',
          `FBX DCC property "${key}" is preserved in source facts and not mapped automatically`,
          key,
        ),
      );
    }
  }

  return {
    facts: {
      slotIndex,
      ...(raw.name === undefined ? {} : { name: raw.name }),
      sourceKind: raw.kind,
      shadingModel,
      properties,
      textures,
      uvSets,
      diagnostics,
      replaced: false,
    },
    baseColorFactor,
    metallicFactor,
    roughnessFactor,
    directBindings,
  };
}

/** Type guard for FBX parsed materials carrying source facts and diagnostics. */
export function isFbxParsedMaterial(value: MaterialPod): value is FbxParsedMaterial {
  return (
    'facts' in value &&
    typeof (value as Partial<FbxParsedMaterial>).facts === 'object' &&
    (value as Partial<FbxParsedMaterial>).facts !== null
  );
}

/**
 * Project one FBX raw material node into truthful source facts, explicit loss
 * diagnostics, and either direct authored channels or a caller-supplied
 * replacement material.
 */
export function parseMaterial(
  raw: FbxRawMaterial,
  options: ParseFbxMaterialOptions = {},
): FbxParsedMaterial {
  const analysis = buildMaterialAnalysis(raw, options);
  const replacement = resolveReplacement(analysis.facts, options.materialReplacements);
  const facts: FbxMaterialFacts =
    replacement === undefined
      ? analysis.facts
      : {
          ...analysis.facts,
          diagnostics: [],
          replaced: true,
        };
  const name = replacement?.name ?? raw.name;
  const textureBindings = replacement?.textureBindings ?? analysis.directBindings;
  const baseColorTex = textureBindings.find((b) => b.slot === 'baseColorTexture');
  const normalTex = textureBindings.find((b) => b.slot === 'normalTexture');
  const mrTex = textureBindings.find((b) => b.slot === 'metallicRoughnessTexture');
  const occTex = textureBindings.find((b) => b.slot === 'occlusionTexture');
  const emTex = textureBindings.find((b) => b.slot === 'emissiveTexture');
  const specTex = textureBindings.find((b) => b.slot === 'specularTintTexture');

  return {
    ...(name !== undefined ? { name } : {}),
    baseColorFactor: replacement?.baseColorFactor ?? analysis.baseColorFactor,
    metallicFactor: replacement?.metallicFactor ?? analysis.metallicFactor,
    roughnessFactor: replacement?.roughnessFactor ?? analysis.roughnessFactor,
    ...(baseColorTex === undefined ? {} : { baseColorTextureIndex: baseColorTex.textureIndex }),
    ...(mrTex === undefined ? {} : { metallicRoughnessTextureIndex: mrTex.textureIndex }),
    ...(normalTex === undefined ? {} : { normalTextureIndex: normalTex.textureIndex }),
    ...(occTex === undefined ? {} : { occlusionTextureIndex: occTex.textureIndex }),
    ...(emTex === undefined ? {} : { emissiveTextureIndex: emTex.textureIndex }),
    ...(specTex === undefined ? {} : { specularTintTextureIndex: specTex.textureIndex }),
    ...(textureBindings.length === 0 ? {} : { textureBindings }),
    facts,
    diagnostics: facts.diagnostics,
    ...(replacement === undefined ? {} : { replacement }),
  };
}
