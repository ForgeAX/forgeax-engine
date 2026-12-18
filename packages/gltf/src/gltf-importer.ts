// gltf-importer.ts - the build-time gltfImporter (feat-20260603-asset-import-loader-injection).

import {
  applyMeshMaterialSlotTopology,
  meshMaterialSlotsFromTopology,
  meshMaterialSlotsToTopology,
  packMeshBin,
} from '@forgeax/engine-geometry';
import { cookMeshCollision, deriveDefaultLodScreenSizes } from '@forgeax/engine-import';
import {
  AssetGuid as AssetGuidCodec,
  TEXTURE_CONTENT_SOURCE_KEY_PREFIX,
} from '@forgeax/engine-pack/guid';
import {
  ANIMATION_CLIP_SAMPLES_ARTIFACT,
  encodeAnimationClipSamples,
} from '@forgeax/engine-pack/runtime';
import {
  type AssetHandle,
  type AssetRef,
  createMeshMaterialSlotTable,
  type ImportContext,
  ImportError,
  type ImportedAsset,
  type Importer,
  type ImportResult,
  type ImportSubAsset,
  type MaterialTextureValue,
  type MaterialValue,
  type MeshAsset,
  type MeshMaterialSlotSource,
  type MeshMaterialSlotTopologyEntry,
  readConservativeAnimatedBounds,
  reconcileMeshMaterialSlotTopology,
  type Submesh,
} from '@forgeax/engine-types';
import {
  gltfDocToSceneAsset,
  type MergedMeshLayout,
  mergedMeshLayout,
  meshIrToMeshAsset,
  toMaterialAsset,
  validateMaterialTangentInputs,
  validateMaterialUvSets,
} from './bridge.js';
import { gltfErr } from './errors.js';
import { extractImageBytes } from './extract-image-bytes.js';
import { deriveTextureColorSpace } from './image-color-space.js';
import type { GltfLodGroup } from './lod/parse-lod.js';
import {
  GLTF_MATERIAL_TEXTURE_SLOTS,
  type GltfMaterialTextureSlot,
  materialTextureBinding,
} from './material/parse-material.js';
import { cookGltfMeshCards, cookGltfMeshDistanceField } from './mesh-derived.js';
import { groupMeshPrimitives } from './mesh-primitives.js';
import type { GltfDoc, GltfMaterialIr, GltfParseOptions } from './parse-gltf.js';
import { GLTF_UV_SET_COUNT, gltfMeshUvSet, parseGlb, parseGltf } from './parse-gltf.js';
import { pruneGltfSkinJoints } from './prune-skin-joints';
import { deriveGltfSkeletonGeometry } from './skeleton-geometry';
import { gltfTextureContentIdentity } from './texture-content.js';

type ParseDocResult =
  | { readonly ok: true; readonly value: GltfDoc }
  | { readonly ok: false; readonly error: ImportError };

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function invalidOverridePayload(
  sourceKey: string,
  expected: string,
  reason: string,
  declaredSourceKeys: readonly string[],
): ImportError {
  return new ImportError({
    code: 'invalid-source-override-payload',
    expected,
    detail: { sourceKey, declaredSourceKeys, reason },
  });
}

function throwImageExtractFailed(
  imageIndex: number,
  source: 'bufferView' | 'data-uri' | 'external-uri',
  reason: string,
  includeHint = false,
): never {
  const error = gltfErr('gltf-image-extract-failed', { imageIndex, source, reason });
  const suffix = includeHint ? `; ${error.hint}` : '';
  throw new Error(
    `gltfImporter: ${error.code} on image ${imageIndex} (${source}): ${reason}${suffix}`,
  );
}

function applyImportSettingsBounds(
  doc: GltfDoc,
  importSettings: Readonly<Record<string, unknown>>,
): GltfDoc {
  let changed = false;
  const skeletons = doc.skeletons.map((record, sourceIndex) => {
    const bounds = readConservativeAnimatedBounds(importSettings, sourceIndex);
    if (bounds === undefined || record.bounds !== undefined) return record;
    changed = true;
    return { ...record, bounds };
  });
  return changed ? { ...doc, skeletons } : doc;
}

function previousMaterialSlotTopology(
  ctx: ImportContext,
  meshSourceKey: string | undefined,
): readonly MeshMaterialSlotTopologyEntry[] | undefined {
  if (meshSourceKey === undefined) return undefined;
  const value = ctx.sourceOverrides?.[meshSourceKey]?.materialSlots;
  if (value === undefined) return undefined;
  const declared = ctx.subAssets.flatMap((entry) => entry.sourceKey ?? []);
  if (!Array.isArray(value)) {
    throw invalidOverridePayload(
      meshSourceKey,
      `${meshSourceKey}.materialSlots to be an array`,
      'materialSlots is not an array',
      declared,
    );
  }
  const slots: MeshMaterialSlotTopologyEntry[] = [];
  for (const [index, raw] of value.entries()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalidOverridePayload(
        meshSourceKey,
        `${meshSourceKey}.materialSlots[${index}] to be an object`,
        `materialSlots[${index}] is not an object`,
        declared,
      );
    }
    const slot = raw as Record<string, unknown>;
    if (typeof slot.slotName !== 'string' || slot.slotName.trim().length === 0) {
      throw invalidOverridePayload(
        meshSourceKey,
        `${meshSourceKey}.materialSlots[${index}].slotName to be non-empty`,
        `materialSlots[${index}].slotName is invalid`,
        declared,
      );
    }
    slots.push({
      slotName: slot.slotName,
      ...(typeof slot.sourceKey === 'string' ? { sourceKey: slot.sourceKey } : {}),
      ...(typeof slot.defaultMaterialGuid === 'string'
        ? { defaultMaterialGuid: slot.defaultMaterialGuid }
        : {}),
    });
  }
  return slots;
}

function stabilizeMeshMaterialSlots(
  mesh: MeshAsset,
  ctx: ImportContext,
  meshGuid: string,
  meshSourceKey: string | undefined,
): MeshAsset {
  const reconciled = reconcileMeshMaterialSlotTopology(
    meshMaterialSlotsToTopology(mesh.materialSlots),
    previousMaterialSlotTopology(ctx, meshSourceKey),
  );
  if (!reconciled.ok) {
    throw new ImportError({
      code: 'mesh-material-slot-topology-change',
      expected: `unambiguous material slot identity for mesh ${meshGuid}`,
      detail: {
        meshGuid,
        ...(meshSourceKey === undefined ? {} : { meshSourceKey }),
        previousIndices: reconciled.error.previousIndices,
        nextIndices: reconciled.error.nextIndices,
      },
    });
  }
  const authoredDefaults =
    meshSourceKey === undefined
      ? undefined
      : ctx.sourceOverrides?.[meshSourceKey]?.materialSlotDefaultOverrides;
  if (
    authoredDefaults !== undefined &&
    (authoredDefaults === null ||
      typeof authoredDefaults !== 'object' ||
      Array.isArray(authoredDefaults))
  ) {
    throw invalidOverridePayload(
      meshSourceKey as string,
      `${meshSourceKey}.materialSlotDefaultOverrides to be an object`,
      'materialSlotDefaultOverrides is invalid',
      [],
    );
  }
  return applyMeshMaterialSlotTopology(
    mesh,
    reconciled,
    authoredDefaults as Readonly<Record<string, unknown>> | undefined,
  );
}

async function parseDoc(
  source: string,
  bytes: Uint8Array,
  ctx: ImportContext,
  options: GltfParseOptions = {},
): Promise<ParseDocResult> {
  const isGlb = source.toLowerCase().endsWith('.glb');
  let res: Awaited<ReturnType<typeof parseGlb>>;
  if (isGlb) {
    res = await parseGlb(toArrayBuffer(bytes), source, options);
  } else {
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
      throw new Error(`gltf JSON parse failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const externalLoader = async (uri: string): Promise<ArrayBuffer> => {
      const sib = await ctx.readSibling(uri);
      if (!sib.ok) {
        throw new Error(`gltfImporter: external buffer "${uri}" read failed: ${sib.error.code}`);
      }
      return toArrayBuffer(sib.value);
    };
    res = await parseGltf(json, externalLoader, source, options);
  }
  if (!res.ok) {
    if (res.error instanceof ImportError) return { ok: false, error: res.error };
    const detail =
      res.error.detail === undefined ? '' : ` detail=${JSON.stringify(res.error.detail)}`;
    throw new Error(
      `${isGlb ? 'parseGlb' : 'parseGltf'} failed: ${res.error.code} ${res.error.expected}${detail}`,
    );
  }
  return { ok: true, value: res.value };
}

const refIndex = <K extends string>(index: number): AssetHandle<K> => index as AssetHandle<K>;

interface HandleMaps {
  readonly meshHandles: Map<number, AssetHandle<'mesh'>>;
  readonly materialHandles: Map<number, AssetHandle<'material'>>;
  readonly textureHandles: Map<number, AssetHandle<'texture'>>;
  readonly samplerHandles: Map<number, AssetHandle<'sampler'>>;
  readonly meshGuidByIndex: Map<number, string>;
  readonly materialGuidByIndex: Map<number, string>;
  readonly textureGuidByIndex: Map<number, string>;
  readonly samplerGuidByIndex: Map<number, string>;
}

function buildHandleMaps(subAssets: readonly ImportSubAsset[], doc: GltfDoc): HandleMaps {
  const meshHandles = new Map<number, AssetHandle<'mesh'>>();
  const materialHandles = new Map<number, AssetHandle<'material'>>();
  const textureHandles = new Map<number, AssetHandle<'texture'>>();
  const samplerHandles = new Map<number, AssetHandle<'sampler'>>();
  const meshGuidByIndex = new Map<number, string>();
  const materialGuidByIndex = new Map<number, string>();
  const textureGuidByIndex = new Map<number, string>();
  const samplerGuidByIndex = new Map<number, string>();
  let meshCursor = 0;
  let materialCursor = 0;
  for (const sub of subAssets) {
    if (sub.kind === 'mesh') {
      meshHandles.set(sub.sourceIndex, refIndex<'mesh'>(meshCursor++));
      meshGuidByIndex.set(sub.sourceIndex, sub.guid);
    } else if (sub.kind === 'material') {
      materialHandles.set(sub.sourceIndex, refIndex<'material'>(materialCursor++));
      materialGuidByIndex.set(sub.sourceIndex, sub.guid);
    } else if (sub.kind === 'texture') {
      textureGuidByIndex.set(sub.sourceIndex, sub.guid);
    } else if (sub.kind === 'sampler') {
      samplerGuidByIndex.set(sub.sourceIndex, sub.guid);
    }
  }
  if (meshCursor > 0) {
    for (const [k, v] of materialHandles) {
      materialHandles.set(k, refIndex<'material'>((v as unknown as number) + meshCursor));
    }
  }
  const textures = doc.textures ?? [];
  for (let i = 0; i < textures.length; i++) {
    const tex = textures[i];
    if (tex !== undefined && textureGuidByIndex.has(tex.source)) {
      textureHandles.set(i, refIndex<'texture'>(tex.source));
    }
  }
  for (const [samplerIndex] of samplerGuidByIndex) {
    samplerHandles.set(samplerIndex, refIndex<'sampler'>(samplerIndex));
  }
  return {
    meshHandles,
    materialHandles,
    textureHandles,
    samplerHandles,
    meshGuidByIndex,
    materialGuidByIndex,
    textureGuidByIndex,
    samplerGuidByIndex,
  };
}

function walkMaterialTextureSlots(
  mat: GltfMaterialIr,
  doc: GltfDoc,
  textureGuidByIndex: ReadonlyMap<number, string>,
  samplerGuidByIndex: ReadonlyMap<number, string>,
  visit: (
    slot: GltfMaterialTextureSlot,
    textureGuid: string | undefined,
    samplerGuid: string | undefined,
  ) => void,
): void {
  const textures = doc.textures ?? [];
  for (const { slot } of GLTF_MATERIAL_TEXTURE_SLOTS) {
    const binding = materialTextureBinding(mat[slot]);
    if (binding === undefined) continue;
    const tex = textures[binding.texture];
    const textureGuid = tex === undefined ? undefined : textureGuidByIndex.get(tex.source);
    const samplerGuid =
      binding.sampler === undefined ? undefined : samplerGuidByIndex.get(binding.sampler);
    visit(slot, textureGuid, samplerGuid);
  }
}

/** Collect texture and sampler GUID refs for one material (AC-11 cross-edge). */
export function materialRefsForPack(
  mat: GltfMaterialIr,
  doc: GltfDoc,
  textureGuidByIndex: ReadonlyMap<number, string>,
  samplerGuidByIndex: ReadonlyMap<number, string> = new Map(),
): readonly AssetRef[] {
  const refs: AssetRef[] = [];
  walkMaterialTextureSlots(
    mat,
    doc,
    textureGuidByIndex,
    samplerGuidByIndex,
    (slot, texGuid, sampGuid) => {
      if (texGuid !== undefined) {
        refs.push({ guid: texGuid, sourceField: { componentName: '<material>', fieldName: slot } });
      }
      if (sampGuid !== undefined) {
        refs.push({
          guid: sampGuid,
          sourceField: { componentName: '<material>', fieldName: `${slot}.sampler` },
        });
      }
    },
  );
  return refs;
}

function rewriteMaterialAssetRefs(
  matAsset: ReturnType<typeof toMaterialAsset>,
  mat: GltfMaterialIr,
  doc: GltfDoc,
  maps: HandleMaps,
): ReturnType<typeof toMaterialAsset> {
  const values = { ...(matAsset.values ?? {}) } as Record<string, MaterialValue | null>;
  let cursor = 0;
  walkMaterialTextureSlots(
    mat,
    doc,
    maps.textureGuidByIndex,
    maps.samplerGuidByIndex,
    (slot, textureGuid, samplerGuid) => {
      const value = values[slot];
      if (textureGuid === undefined || typeof value !== 'object' || value === null) {
        delete values[slot];
        return;
      }
      const textureValue = value as MaterialTextureValue;
      if (textureValue.source !== undefined) {
        throw new TypeError('glTF source materials require texture GUID references');
      }
      const textureRef = cursor++ as unknown as NonNullable<MaterialTextureValue['texture']>;
      values[slot] =
        samplerGuid !== undefined
          ? {
              ...textureValue,
              texture: textureRef,
              sampler: cursor++ as unknown as NonNullable<MaterialTextureValue['sampler']>,
            }
          : { ...textureValue, texture: textureRef };
    },
  );
  return { ...matAsset, values };
}

type GltfMeshPrimitive = GltfDoc['meshes'][number];
type ImportStep<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ImportError };

interface MeshLodLevel {
  readonly mesh: NonNullable<MeshAsset['lods']>[number]['mesh'];
  readonly screenSize: number;
  readonly guid: string;
}

interface GltfImportSession {
  readonly ctx: ImportContext;
  readonly doc: GltfDoc;
  readonly maps: HandleMaps;
  readonly isMultiAsset: boolean;
  readonly primitivesByMesh: ReadonlyMap<number, readonly GltfMeshPrimitive[]>;
  readonly imageColorSpaces: ReturnType<typeof deriveTextureColorSpace>;
  readonly extraction: ReturnType<typeof extractImageBytes>;
  readonly decodedImages: Map<string, Awaited<ReturnType<ImportContext['decodeImage']>>>;
  readonly skeletonGuidBySourceIndex: ReadonlyMap<number, string>;
  readonly skinGuidBySourceIndex: ReadonlyMap<number, string>;
}

function subAssetGuidsByKind(
  subAssets: readonly ImportSubAsset[],
  kind: string,
): Map<number, string> {
  return new Map(subAssets.filter((s) => s.kind === kind).map((s) => [s.sourceIndex, s.guid]));
}

function createImportSession(ctx: ImportContext, authored: GltfDoc): GltfImportSession {
  const source = pruneGltfSkinJoints(authored);
  const primitivesByMesh = groupMeshPrimitives(source.meshes);
  const skeletonGuidBySourceIndex = subAssetGuidsByKind(ctx.subAssets, 'skeleton');
  const doc = deriveGltfSkeletonGeometry(source, primitivesByMesh, skeletonGuidBySourceIndex);
  return {
    ctx,
    doc,
    maps: buildHandleMaps(ctx.subAssets, doc),
    isMultiAsset: ctx.subAssets.length > 1,
    primitivesByMesh,
    imageColorSpaces: deriveTextureColorSpace({
      imageCount: (doc.images ?? []).length,
      textures: doc.textures,
      materials: doc.materials,
    }),
    extraction: ctx.subAssets.some((sub) => sub.kind === 'texture')
      ? extractImageBytes(doc.images ?? [])
      : { extracted: new Map(), failures: [] },
    decodedImages: new Map(),
    skeletonGuidBySourceIndex,
    skinGuidBySourceIndex: subAssetGuidsByKind(ctx.subAssets, 'skin'),
  };
}

function displayName(session: GltfImportSession, name: string | undefined): { name?: string } {
  return session.isMultiAsset && name !== undefined ? { name } : {};
}

function meshCookError(
  sourceIndex: number,
  error: { readonly expected: string; readonly hint: string; readonly detail?: unknown },
): ImportError {
  return ImportError.internal(
    error.expected,
    { reason: `mesh ${sourceIndex}: ${JSON.stringify(error.detail)}` },
    error.hint,
  );
}

function meshMaterialSlotSource(session: GltfImportSession): MeshMaterialSlotSource {
  const { doc, ctx } = session;
  const nameByIndex = new Map<number, string>();
  const sourceKeyByIndex = new Map<number, string>();
  for (let i = 0; i < doc.materials.length; i++) {
    const name = doc.materials[i]?.name;
    if (typeof name === 'string') nameByIndex.set(i, name);
  }
  for (const material of ctx.subAssets) {
    if (material.kind === 'material' && material.sourceKey !== undefined) {
      sourceKeyByIndex.set(material.sourceIndex, material.sourceKey);
    }
  }
  return { guidByIndex: session.maps.materialGuidByIndex, nameByIndex, sourceKeyByIndex };
}

function meshLodGroup(doc: GltfDoc, meshIndex: number): GltfLodGroup | undefined {
  const lod = doc.lod;
  if (lod === undefined) return undefined;
  const group = lod.groups?.find((c) => doc.nodes[c.rootNode]?.meshIndex === meshIndex);
  if (group !== undefined) return group;
  return lod.rootNode !== undefined && doc.nodes[lod.rootNode]?.meshIndex === meshIndex
    ? lod
    : undefined;
}

function lodRootMeshIndices(doc: GltfDoc, meshIndex: number): number[] {
  const lod = doc.lod;
  if (lod === undefined) return [];
  const groups = lod.groups.length > 0 ? lod.groups : [lod];
  const roots = new Set<number>();
  for (const group of groups) {
    const rootMeshIndex = doc.nodes[group.rootNode]?.meshIndex;
    if (
      typeof rootMeshIndex === 'number' &&
      rootMeshIndex !== meshIndex &&
      group.lodNodeIds.some((nodeIndex) => doc.nodes[nodeIndex]?.meshIndex === meshIndex)
    ) {
      roots.add(rootMeshIndex);
    }
  }
  return [...roots];
}

function lodSectionError(sub: ImportSubAsset, reason: string): ImportError {
  return new ImportError({
    code: 'mesh-lod-contract-invalid',
    expected: 'every MSFT_lod level to draw through the root mesh material sections',
    detail: { ...(sub.sourceKey === undefined ? {} : { meshLodSourceKey: sub.sourceKey }), reason },
  });
}

function fitsRootLayout(root: MergedMeshLayout, level: MergedMeshLayout): boolean {
  return (
    root.hasColor === level.hasColor &&
    root.hasSkin === level.hasSkin &&
    root.extraUvSetCount === level.extraUvSetCount &&
    root.hasIndices === level.hasIndices &&
    (!level.wideIndices || root.wideIndices)
  );
}

function rootSectionSources(
  rootMaterials: readonly (number | null)[],
  prims: readonly GltfMeshPrimitive[],
): (number | undefined)[] | undefined {
  const sourceOf: (number | undefined)[] = rootMaterials.map((material, k) =>
    prims[k]?.materialIndex === material ? k : undefined,
  );
  const used = new Set(sourceOf.filter((j): j is number => j !== undefined));
  for (const [k, material] of rootMaterials.entries()) {
    if (sourceOf[k] !== undefined) continue;
    const j = prims.findIndex((prim, index) => !used.has(index) && prim.materialIndex === material);
    if (j < 0) continue;
    sourceOf[k] = j;
    used.add(j);
  }
  return used.size === prims.length ? sourceOf : undefined;
}

function conformLowerLodSections(
  session: GltfImportSession,
  sub: ImportSubAsset,
  prims: readonly GltfMeshPrimitive[],
  mesh: MeshAsset,
): ImportStep<MeshAsset | undefined> {
  const { ctx } = session;
  const rootMeshIndices = lodRootMeshIndices(session.doc, sub.sourceIndex);
  const rootMeshIndex = rootMeshIndices[0];
  if (rootMeshIndex === undefined) return { ok: true, value: undefined };
  const rootPrims = session.primitivesByMesh.get(rootMeshIndex) ?? [];
  const rootSub = ctx.subAssets.find((e) => e.kind === 'mesh' && e.sourceIndex === rootMeshIndex);
  if (rootSub === undefined || rootPrims.length === 0) return { ok: true, value: undefined };

  const rootMaterials = rootPrims.map((prim) => prim.materialIndex);
  const allMatch = rootMeshIndices.slice(1).every((index) => {
    const mats = (session.primitivesByMesh.get(index) ?? []).map((p) => p.materialIndex);
    return mats.length === rootMaterials.length && mats.every((m, k) => m === rootMaterials[k]);
  });
  if (!allMatch) {
    return {
      ok: false,
      error: lodSectionError(sub, 'level is shared by LOD roots with different material sections'),
    };
  }
  const rootLayout = mergedMeshLayout(rootPrims);
  const layout = mergedMeshLayout(prims);
  if (!rootLayout.ok || !layout.ok || !fitsRootLayout(rootLayout.value, layout.value)) {
    return {
      ok: false,
      error: lodSectionError(sub, 'level vertex streams or index width differ from the root'),
    };
  }
  const sourceOf = rootSectionSources(rootMaterials, prims);
  if (sourceOf === undefined) {
    return {
      ok: false,
      error: lodSectionError(
        sub,
        'level authors a primitive whose material has no free root section',
      ),
    };
  }

  const table = createMeshMaterialSlotTable('gltf', meshMaterialSlotSource(session));
  const rootSkeleton = stabilizeMeshMaterialSlots(
    {
      ...mesh,
      submeshes: rootMaterials.map((material) => ({
        indexOffset: 0,
        indexCount: 0,
        vertexCount: 0,
        topology: 'triangle-list',
        materialSlot: table.slotFor(material),
      })),
      materialSlots: meshMaterialSlotsFromTopology(table.slots),
    },
    ctx,
    rootSub.guid,
    rootSub.sourceKey,
  );
  const reordered = sourceOf.some((j, k) => j !== k) || prims.length !== rootPrims.length;
  const cooked = reordered
    ? (['meshDistanceField', 'meshCollision'] as const).find(
        (s) => ctx.importSettings[s] !== undefined && ctx.importSettings[s] !== false,
      )
    : undefined;
  if (cooked !== undefined) {
    return {
      ok: false,
      error: lodSectionError(
        sub,
        `${cooked} needs every section authored; give the level one primitive per root section or disable ${cooked}`,
      ),
    };
  }
  const submeshes: Submesh[] = rootSkeleton.submeshes.map((rootSection, k) => {
    const j = sourceOf[k];
    const section = j === undefined ? undefined : mesh.submeshes[j];
    return section === undefined
      ? { ...rootSection, indexOffset: 0, indexCount: 0, vertexCount: 0 }
      : { ...section, materialSlot: rootSection.materialSlot };
  });
  const indices =
    rootLayout.value.wideIndices && mesh.indices instanceof Uint16Array
      ? Uint32Array.from(mesh.indices)
      : mesh.indices;
  return {
    ok: true,
    value: {
      ...mesh,
      ...(indices === undefined ? {} : { indices }),
      submeshes,
      materialSlots: rootSkeleton.materialSlots,
    },
  };
}

/** Sidecars written before `screenSize` retained `screenCoverage`, twice the screen size. */
function authoredLodScreenSize(authored: unknown): unknown {
  if (authored === null || typeof authored !== 'object') return undefined;
  const level = authored as { readonly screenSize?: unknown; readonly screenCoverage?: unknown };
  if (level.screenSize !== undefined || typeof level.screenCoverage !== 'number')
    return level.screenSize;
  return level.screenCoverage / 2;
}

function resolveMeshLodLevels(
  session: GltfImportSession,
  sub: ImportSubAsset,
): ImportStep<MeshLodLevel[]> {
  const { doc, maps, ctx } = session;
  const lodGroup = meshLodGroup(doc, sub.sourceIndex);
  if (lodGroup === undefined) return { ok: true, value: [] };
  const referenced = [
    sub.sourceIndex,
    ...lodGroup.lodNodeIds.map((nodeIndex) => doc.nodes[nodeIndex]?.meshIndex),
  ];
  const missing = referenced.find(
    (c) =>
      typeof c !== 'number' || !Number.isInteger(c) || maps.meshGuidByIndex.get(c) === undefined,
  );
  if (missing !== undefined) {
    return {
      ok: false,
      error: new ImportError({
        code: 'import-internal-error',
        expected: 'every MSFT_lod node to resolve a cooked mesh sub-asset',
        actual: String(missing),
        hint: 'repair the referenced glTF mesh primitives and re-run the importer',
        detail: {
          reason: `MSFT_lod group for mesh ${sub.sourceIndex} references an unprojected mesh`,
        },
      }),
    };
  }
  const authoredLods =
    sub.sourceKey === undefined ? undefined : ctx.sourceOverrides?.[sub.sourceKey]?.lods;
  const lodEntries = Array.isArray(authoredLods) ? authoredLods : [];
  const defaults = deriveDefaultLodScreenSizes(lodGroup.lodNodeIds.length + 1);
  return {
    ok: true,
    value: lodGroup.lodNodeIds.flatMap((nodeIndex, index) => {
      const meshIndex = doc.nodes[nodeIndex]?.meshIndex;
      const guid = typeof meshIndex === 'number' ? maps.meshGuidByIndex.get(meshIndex) : undefined;
      if (guid === undefined) return [];
      const authoredSize = authoredLodScreenSize(lodEntries[index]);
      const screenSize =
        typeof authoredSize === 'number'
          ? authoredSize
          : (lodGroup.screenSizes[index] ?? defaults[index]);
      const parsed = AssetGuidCodec.parse(guid);
      return parsed.ok && screenSize !== undefined
        ? [{ mesh: parsed.value, screenSize, guid }]
        : [];
    }),
  };
}

function pushUniqueRef(
  refs: AssetRef[],
  seen: Set<string>,
  guid: string,
  sourceField: AssetRef['sourceField'],
): void {
  const key = guid.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  refs.push({ guid, ...(sourceField === undefined ? {} : { sourceField }) });
}

function meshAssetRefs(meshPayload: MeshAsset, lodLevels: readonly MeshLodLevel[]): AssetRef[] {
  const refs: AssetRef[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < meshPayload.materialSlots.length; i++) {
    const def = meshPayload.materialSlots[i]?.defaultMaterial;
    if (def === undefined) continue;
    if (typeof def === 'number') throw new Error('imported material defaults require source GUIDs');
    pushUniqueRef(refs, seen, AssetGuidCodec.format(def), {
      fieldName: 'materialSlots',
      arrayIndex: i,
    });
  }
  for (const [i, level] of lodLevels.entries()) {
    pushUniqueRef(refs, seen, level.guid, { fieldName: 'lods', arrayIndex: i });
  }
  return refs;
}

async function importMeshSubAsset(
  session: GltfImportSession,
  sub: ImportSubAsset,
): Promise<ImportStep<ImportedAsset<unknown> | undefined>> {
  const { doc, ctx } = session;
  const prims = session.primitivesByMesh.get(sub.sourceIndex) ?? [];
  if (prims.length === 0) return { ok: true, value: undefined };
  const bridged = meshIrToMeshAsset(prims, meshMaterialSlotSource(session));
  if (!bridged.ok) {
    return {
      ok: false,
      error: new ImportError({
        code: 'import-internal-error',
        expected: 'gltf mesh bridge to produce a canonical MeshAsset',
        actual: bridged.error.code,
        hint: 'repair the source primitive and re-run the glTF importer',
        detail: {
          reason: `gltf mesh bridge rejected mesh ${sub.sourceIndex}; inspect the bridge error detail`,
        },
      }),
    };
  }
  const cards = await cookGltfMeshCards(
    bridged.value,
    prims,
    doc.materials,
    ctx.importSettings.meshCards,
  );
  if (!cards.ok) return { ok: false, error: meshCookError(sub.sourceIndex, cards.error) };
  const lowerLevel = conformLowerLodSections(session, sub, prims, cards.value);
  if (!lowerLevel.ok) return lowerLevel;
  const stabilizedMesh =
    lowerLevel.value ?? stabilizeMeshMaterialSlots(cards.value, ctx, sub.guid, sub.sourceKey);
  const distanceField = await cookGltfMeshDistanceField(
    cards.value,
    sub.guid,
    prims,
    doc.materials,
    ctx.importSettings.meshDistanceField,
  );
  if (!distanceField.ok) {
    return { ok: false, error: meshCookError(sub.sourceIndex, distanceField.error) };
  }
  const lodLevels = resolveMeshLodLevels(session, sub);
  if (!lodLevels.ok) return lodLevels;
  const sourceMeshPayload: MeshAsset =
    lodLevels.value.length === 0
      ? stabilizedMesh
      : {
          ...stabilizedMesh,
          lods: lodLevels.value.map(({ mesh, screenSize }) => ({ mesh, screenSize })),
        };
  const meshPayload = cookMeshCollision(
    sourceMeshPayload,
    ctx.importSettings.meshCollision,
  ).unwrap();
  const materialRefs = meshAssetRefs(meshPayload, lodLevels.value);
  const packed = packMeshBin(
    meshPayload as never,
    sub.sourceKey ?? ctx.source,
    materialRefs.map((ref) => ref.guid),
  );
  if (!packed.ok) {
    throw ImportError.internal(
      'mesh-bin v5 producer to accept the canonical mesh projection',
      { reason: `${packed.error.code}: ${packed.error.actual}` },
      're-cook the source with its Meta sidecar after fixing the mesh payload',
    );
  }
  return {
    ok: true,
    value: {
      guid: sub.guid,
      kind: 'mesh',
      ...displayName(session, prims[0]?.name),
      payload: {
        kind: 'mesh',
        ...(distanceField.value === undefined
          ? {}
          : { distanceField: distanceField.value.payload }),
      },
      refs: materialRefs,
      artifacts: {
        ...distanceField.value?.artifacts,
        body: {
          mediaType: 'application/x-forgeax-mesh',
          assetCodec: { name: 'mesh-binary', version: '5' },
          bytes: packed.value,
        },
      },
    },
  };
}

function validateMaterialPrimitives(
  mat: GltfMaterialIr,
  doc: GltfDoc,
  materialIndex: number,
): void {
  for (let i = 0; i < doc.meshes.length; i++) {
    const meshIr = doc.meshes[i];
    if (meshIr?.materialIndex !== materialIndex) continue;
    const uvSets: number[] = [];
    for (let set = 0; set < GLTF_UV_SET_COUNT; set++) {
      if (gltfMeshUvSet(meshIr, set) !== undefined) uvSets.push(set);
    }
    const uvRes = validateMaterialUvSets(mat, `primitive-${i}`, uvSets);
    if (!uvRes.ok) throw Object.assign(new Error(uvRes.error.message), uvRes.error);
    const tanRes = validateMaterialTangentInputs(mat, meshIr);
    if (!tanRes.ok) throw Object.assign(new Error(tanRes.error.message), tanRes.error);
  }
}

function importMaterialSubAsset(
  session: GltfImportSession,
  sub: ImportSubAsset,
): ImportedAsset<unknown> | undefined {
  const { doc, maps } = session;
  const mat = doc.materials[sub.sourceIndex];
  if (mat === undefined) return undefined;
  const skinned = doc.meshes.some(
    (m) =>
      m.materialIndex === sub.sourceIndex && m.joints0 !== undefined && m.weights0 !== undefined,
  );
  validateMaterialPrimitives(mat, doc, sub.sourceIndex);
  const matAsset = toMaterialAsset(mat, {
    textureHandles: maps.textureHandles,
    samplerHandles: maps.samplerHandles,
    skinned,
  });
  const materialRefs: AssetRef[] = [
    ...materialRefsForPack(mat, doc, maps.textureGuidByIndex, maps.samplerGuidByIndex),
  ];
  return {
    guid: sub.guid,
    kind: 'material',
    ...displayName(session, mat.name),
    payload: rewriteMaterialAssetRefs(matAsset, mat, doc, maps),
    refs: materialRefs,
    artifacts: {},
  };
}

async function importTextureSubAsset(
  session: GltfImportSession,
  sub: ImportSubAsset,
): Promise<ImportedAsset<unknown>> {
  const { ctx } = session;
  const imageIndex = sub.sourceIndex;
  const extracted = session.extraction.extracted.get(imageIndex);
  if (extracted === undefined) {
    const failure = session.extraction.failures.find((f) => f.imageIndex === imageIndex);
    throwImageExtractFailed(
      imageIndex,
      failure?.source ?? 'bufferView',
      failure?.reason ?? 'image row missing from extraction map (no images[] entry?)',
    );
  }
  const colorSpace = session.imageColorSpaces.get(imageIndex) ?? 'linear';
  if (sub.sourceKey?.startsWith(TEXTURE_CONTENT_SOURCE_KEY_PREFIX) === true) {
    const actual = gltfTextureContentIdentity(
      extracted.bytes,
      extracted.mimeType,
      colorSpace,
      ctx.importSettings,
    );
    if (actual.sourceKey !== sub.sourceKey || actual.guid !== sub.guid.toLowerCase()) {
      throwImageExtractFailed(
        imageIndex,
        extracted.source,
        `image content or decode settings changed since the meta was written (declared ${sub.sourceKey}, actual ${actual.sourceKey})`,
        true,
      );
    }
  }
  const decodeSettings = {
    ...ctx.importSettings,
    colorSpace,
    mipmap: ctx.importSettings.mipmap ?? true,
  };
  const decodeCacheKey = gltfTextureContentIdentity(
    extracted.bytes,
    extracted.mimeType,
    colorSpace,
    decodeSettings,
  ).sourceKey;
  let decoded = session.decodedImages.get(decodeCacheKey);
  if (decoded === undefined) {
    decoded = await ctx.decodeImage(extracted.bytes, extracted.mimeType, decodeSettings);
    if (decoded.ok) session.decodedImages.set(decodeCacheKey, decoded);
  }
  if (!decoded.ok) {
    throwImageExtractFailed(
      imageIndex,
      extracted.source,
      `decodeImage failed: ${decoded.error.code}`,
    );
  }
  return {
    guid: sub.guid,
    kind: 'texture',
    ...displayName(session, (session.doc.images ?? [])[imageIndex]?.name),
    payload: decoded.value.texture,
    refs: [],
    artifacts: {
      body: {
        mediaType: decoded.value.mediaType ?? extracted.mimeType,
        assetCodec: decoded.value.assetCodec ?? { name: 'rgba8', version: '1' },
        bytes: decoded.value.bytes,
      },
    },
  };
}

function samplerFilter(value: number | undefined): 'nearest' | 'linear' | undefined {
  if (value === undefined) return undefined;
  return value === 9728 || value === 9984 || value === 9986 || value === 9988
    ? 'nearest'
    : 'linear';
}

function importSamplerSubAsset(
  session: GltfImportSession,
  sub: ImportSubAsset,
): ImportedAsset<unknown> | undefined {
  const sampler = session.doc.samplers?.[sub.sourceIndex];
  if (sampler === undefined) return undefined;
  const magFilter = samplerFilter(sampler.magFilter);
  const minFilter = samplerFilter(sampler.minFilter);
  const mipmapFilter =
    sampler.minFilter === undefined
      ? undefined
      : sampler.minFilter === 9984 || sampler.minFilter === 9985
        ? 'nearest'
        : 'linear';
  const address = (v: number) =>
    v === 33071 ? 'clamp-to-edge' : v === 33648 ? 'mirror-repeat' : 'repeat';
  return {
    guid: sub.guid,
    kind: 'sampler',
    payload: {
      kind: 'sampler' as const,
      ...(magFilter === undefined ? {} : { magFilter }),
      ...(minFilter === undefined ? {} : { minFilter }),
      ...(mipmapFilter === undefined ? {} : { mipmapFilter }),
      addressModeU: address(sampler.wrapS),
      addressModeV: address(sampler.wrapT),
    },
    refs: [],
    artifacts: {},
  };
}

function sceneAssetRefs(
  session: GltfImportSession,
  scene: ReturnType<typeof gltfDocToSceneAsset>,
): AssetRef[] {
  const meshFilterByHandle = new Map<number, string>();
  const skinBySkeletonGuid = new Map<string, string>();
  for (const [sceneEntityKey, entity] of Object.entries(scene.entities)) {
    const comps = entity.components as Record<string, Record<string, unknown>>;
    if (typeof comps.MeshFilter?.assetHandle === 'number') {
      meshFilterByHandle.set(comps.MeshFilter.assetHandle, sceneEntityKey);
    }
    if (typeof comps.Skin?.skeleton === 'string') {
      skinBySkeletonGuid.set(comps.Skin.skeleton, sceneEntityKey);
    }
  }
  const refs: AssetRef[] = [];
  const pushSceneRef = (
    guid: string,
    sceneEntityKey: string | undefined,
    componentName: string,
    fieldName: string,
  ) => {
    refs.push(
      sceneEntityKey !== undefined
        ? { guid, sourceField: { componentName, fieldName }, sceneEntityKey }
        : { guid },
    );
  };
  let handle = 0;
  for (const guid of session.maps.meshGuidByIndex.values()) {
    pushSceneRef(guid, meshFilterByHandle.get(handle++), 'MeshFilter', 'assetHandle');
  }
  for (const guid of session.skeletonGuidBySourceIndex.values()) {
    pushSceneRef(guid, skinBySkeletonGuid.get(guid), 'Skin', 'skeleton');
  }
  for (const guid of session.skinGuidBySourceIndex.values()) refs.push({ guid });
  return refs;
}

function importSceneSubAsset(
  session: GltfImportSession,
  sub: ImportSubAsset,
): ImportedAsset<unknown> {
  const scene = gltfDocToSceneAsset(session.doc, {
    meshHandles: session.maps.meshHandles,
    materialHandles: session.maps.materialHandles,
    skeletonGuidBySkinIndex: session.skeletonGuidBySourceIndex,
  });
  const skinGuidList = [...session.skinGuidBySourceIndex.values()];
  return {
    guid: sub.guid,
    kind: 'scene',
    ...displayName(session, session.doc.scenes[sub.sourceIndex]?.name),
    payload: skinGuidList.length > 0 ? { ...scene, skinGuids: skinGuidList } : scene,
    refs: sceneAssetRefs(session, scene),
    artifacts: {},
  };
}

function importAnimationClipSubAsset(
  session: GltfImportSession,
  sub: ImportSubAsset,
): ImportedAsset<unknown> | undefined {
  const rec = session.doc.animationClips[sub.sourceIndex];
  if (rec === undefined) return undefined;
  const payload = {
    kind: 'animation-clip' as const,
    duration: rec.duration,
    channels: rec.channels.map((ch) => ({
      targetId: ch.targetId,
      property: ch.property,
      sampler: {
        input: ch.sampler.input,
        output: ch.sampler.output,
        interpolation: ch.sampler.interpolation,
      },
    })),
  };
  const samples = encodeAnimationClipSamples(payload);
  return {
    guid: sub.guid,
    kind: 'animation-clip',
    payload: samples?.payload ?? payload,
    refs: [],
    artifacts:
      samples === undefined
        ? {}
        : {
            [ANIMATION_CLIP_SAMPLES_ARTIFACT]: {
              mediaType: 'application/octet-stream',
              bytes: samples.bytes,
            },
          },
  };
}

async function importSubAsset(
  session: GltfImportSession,
  sub: ImportSubAsset,
): Promise<ImportStep<ImportedAsset<unknown> | undefined>> {
  switch (sub.kind) {
    case 'mesh':
      return importMeshSubAsset(session, sub);
    case 'material':
      return { ok: true, value: importMaterialSubAsset(session, sub) };
    case 'texture':
      return { ok: true, value: await importTextureSubAsset(session, sub) };
    case 'sampler':
      return { ok: true, value: importSamplerSubAsset(session, sub) };
    case 'scene':
      return { ok: true, value: importSceneSubAsset(session, sub) };
    case 'skeleton': {
      const rec = session.doc.skeletons[sub.sourceIndex];
      return {
        ok: true,
        value:
          rec === undefined
            ? undefined
            : {
                guid: sub.guid,
                kind: 'skeleton',
                payload: {
                  kind: 'skeleton' as const,
                  inverseBindMatrices: rec.inverseBindMatrices,
                  jointCount: rec.jointCount,
                  ...(rec.bounds === undefined ? {} : { bounds: rec.bounds }),
                  ...(rec.shadowCapsules === undefined
                    ? {}
                    : { shadowCapsules: rec.shadowCapsules }),
                },
                refs: [],
                artifacts: {},
              },
      };
    }
    case 'skin': {
      const rec = session.doc.skeletons[sub.sourceIndex];
      const skeletonGuid = session.skeletonGuidBySourceIndex.get(sub.sourceIndex);
      return {
        ok: true,
        value:
          rec === undefined || skeletonGuid === undefined
            ? undefined
            : {
                guid: sub.guid,
                kind: 'skin',
                payload: { kind: 'skin' as const, skeletonGuid, jointPaths: rec.jointPaths },
                refs: [{ guid: skeletonGuid, sourceField: { fieldName: 'skeleton' } }],
                artifacts: {},
              },
      };
    }
    case 'animation-clip':
      return { ok: true, value: importAnimationClipSubAsset(session, sub) };
    default:
      return { ok: true, value: undefined };
  }
}

async function importGltf(
  ctx: ImportContext,
  options: GltfParseOptions = {},
): Promise<ImportResult<unknown>> {
  const read = await ctx.readSource();
  if (!read.ok) {
    throw new Error(
      `gltfImporter: readSource failed: ${read.error instanceof Error ? read.error.message : String(read.error)}`,
    );
  }
  const parsed = await parseDoc(ctx.source, read.value, ctx, options);
  if (!parsed.ok) return parsed;
  const session = createImportSession(
    ctx,
    applyImportSettingsBounds(parsed.value, ctx.importSettings),
  );
  const out: ImportedAsset<unknown>[] = [];
  for (const sub of ctx.subAssets) {
    const asset = await importSubAsset(session, sub);
    if (!asset.ok) return asset;
    if (asset.value !== undefined) out.push(asset.value);
  }
  return { ok: true, value: { assets: out, sourceDependencies: [] } };
}

/** Build a glTF importer with optional Meshopt/Draco decode capabilities. */
export function createGltfImporter(options: GltfParseOptions = {}): Importer {
  return {
    key: 'gltf',
    import: (ctx) => importGltf(ctx, options),
    capabilities: {
      ...(options.meshopt === undefined && options.draco === undefined
        ? { parallelPreparation: true as const }
        : {}),
      catalog: { publish: (input) => input.importSettings.geometry !== 'procedural' },
    },
  };
}

/** Importer for hosts that provide an optional build-only Meshopt decoder. */
export const gltfImporter: Importer = createGltfImporter();
