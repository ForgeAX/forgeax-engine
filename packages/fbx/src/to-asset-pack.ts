// to-asset-pack.ts — aggregate parsed sub-assets into ImportedAsset[] (t31).

import { deriveAnimationTargetId } from '@forgeax/engine-animation/target-id';
import {
  applyMeshMaterialSlotTopology,
  meshMaterialSlotsFromTopology,
  meshMaterialSlotsToTopology,
  packInterleavedVertexAttributes,
  packMeshBin,
} from '@forgeax/engine-geometry';
import { cookMeshCollision, reconcileMeshLodMeta } from '@forgeax/engine-import';
import { box3 } from '@forgeax/engine-math';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  ANIMATION_CLIP_SAMPLES_ARTIFACT,
  encodeAnimationClipSamples,
} from '@forgeax/engine-pack/runtime';
import type {
  AnimationClipPod,
  AssetGuid as AssetGuidType,
  AssetRef,
  ImportedAsset,
  ImportSubAsset,
  MaterialAsset,
  MaterialPod,
  MeshAsset,
  MeshLodLevel,
  MeshMaterialSlotTopologyEntry,
  MeshPod,
  SceneAsset,
  ScenePod,
  SkeletonPod,
  SkinPod,
  SourceOverrideMap,
  TexturePod,
} from '@forgeax/engine-types';
import {
  createMeshMaterialSlotTable,
  ImportError,
  type MeshMaterialSlotSource,
  reconcileMeshMaterialSlotTopology,
  standardMaterialParameters,
  standardSurfaceParameters,
} from '@forgeax/engine-types';
import type { FbxLodGroupPod } from './lod/parse-lod-group.js';
import {
  FBX_MATERIAL_FACTS_ARTIFACT,
  type FbxParsedMaterial,
  isFbxParsedMaterial,
} from './parse-material.js';
import { buildFbxNodePaths, buildFbxParentMap } from './parse-scene.js';

type SubAssetIndex = ReadonlyMap<string, ImportSubAsset>;

function meshSourceGuid(reference: AssetGuidType | number): string {
  if (typeof reference === 'number')
    throw new TypeError('Pack Mesh references require source GUIDs');
  return AssetGuid.format(reference);
}

export function buildMeshAsset(
  pod: MeshPod,
  guid: string,
  influences?: readonly { jointIndices: Uint16Array; jointWeights: Float32Array }[],
  materialContext: MeshMaterialSlotSource & {
    readonly previousMaterialSlots?: readonly MeshMaterialSlotTopologyEntry[];
    readonly materialSlotDefaultOverrides?: Readonly<Record<string, string | null>>;
    readonly meshSourceKey?: string;
    readonly lods?: readonly MeshLodLevel[];
    readonly meshCollision?: unknown;
  } = {},
): ImportedAsset<unknown> {
  const vc = pod.vertices.length / 3;
  let uvSetCount = 1;
  const extraUvAttrs: Record<string, Float32Array> = {};
  for (const [key, raw] of Object.entries(pod.attributes)) {
    if (!key.startsWith('TEXCOORD_')) continue;
    const n = Number(key.slice(9));
    if (!Number.isFinite(n) || n < 0 || n > 7) continue;
    uvSetCount = Math.max(uvSetCount, n + 1);
    if (n >= 1 && raw !== undefined) {
      const src = raw as Float32Array;
      const copy = new Float32Array(vc * 2);
      copy.set(src.subarray(0, Math.min(src.length, vc * 2)));
      extraUvAttrs[`uv${n}`] = copy;
    }
  }

  let skinAttrs: { skinIndex?: Uint16Array; skinWeight?: Float32Array } = {};
  if (influences !== undefined && influences.length === vc && vc > 0) {
    const skinIndex = new Uint16Array(vc * 4);
    const skinWeight = new Float32Array(vc * 4);
    for (let i = 0; i < vc; i++) {
      const inf = influences[i];
      for (let lane = 0; lane < 4; lane++) {
        skinIndex[i * 4 + lane] = inf?.jointIndices[lane] ?? 0;
        skinWeight[i * 4 + lane] = inf?.jointWeights[lane] ?? 0;
      }
    }
    skinAttrs = { skinIndex, skinWeight };
  }

  const tangent = new Float32Array(vc * 4);
  for (let i = 0; i < tangent.length; i += 4) {
    tangent[i] = 1;
    tangent[i + 3] = 1;
  }

  const attributes: MeshAsset['attributes'] = {
    position: pod.vertices,
    normal: (pod.attributes.NORMAL as Float32Array | undefined) ?? new Float32Array(vc * 3),
    uv: (pod.attributes.TEXCOORD_0 as Float32Array | undefined) ?? new Float32Array(vc * 2),
    tangent,
    ...skinAttrs,
    ...extraUvAttrs,
  };

  const wireAttributes = { ...attributes } as Record<string, Float32Array | Uint16Array>;
  for (let k = 1; k < uvSetCount; k++) wireAttributes[`uv${k}`] ??= new Float32Array(vc * 2);
  const packed = packInterleavedVertexAttributes(wireAttributes, vc);
  if (!packed.ok) throw packed.error;

  const materialTable = createMeshMaterialSlotTable('fbx', materialContext);
  const currentMesh: MeshAsset = {
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(pod.indices ? { indices: pod.indices } : {}),
    aabb: vc === 0 ? new Float32Array(6) : box3.fromPositions(box3.create(), pod.vertices),
    attributes,
    ...(pod.morphTargets === undefined
      ? {}
      : {
          morphTargets: pod.morphTargets.map((t) => ({
            ...(t.position === undefined ? {} : { position: new Float32Array(t.position) }),
            ...(t.normal === undefined ? {} : { normal: new Float32Array(t.normal) }),
            ...(t.tangent === undefined ? {} : { tangent: new Float32Array(t.tangent) }),
          })),
        }),
    ...(pod.morphWeights === undefined ? {} : { morphWeights: new Float32Array(pod.morphWeights) }),
    submeshes: pod.submeshes.map((sm) => ({
      indexOffset: sm.indexOffset,
      indexCount: sm.indexCount,
      vertexCount: vc,
      topology: sm.topology,
      materialSlot: materialTable.slotFor(sm.materialIndex),
    })),
    materialSlots: meshMaterialSlotsFromTopology(materialTable.slots),
    ...(materialContext.lods === undefined ? {} : { lods: materialContext.lods }),
  };

  const reconciled = reconcileMeshMaterialSlotTopology(
    meshMaterialSlotsToTopology(currentMesh.materialSlots),
    materialContext.previousMaterialSlots,
  );
  if (!reconciled.ok) {
    throw new ImportError({
      code: 'mesh-material-slot-topology-change',
      expected: `unambiguous material slot identity for mesh ${guid}`,
      detail: {
        meshGuid: guid,
        ...(materialContext.meshSourceKey === undefined
          ? {}
          : { meshSourceKey: materialContext.meshSourceKey }),
        previousIndices: reconciled.error.previousIndices,
        nextIndices: reconciled.error.nextIndices,
      },
    });
  }
  const mesh = cookMeshCollision(
    applyMeshMaterialSlotTopology(
      currentMesh,
      reconciled,
      materialContext.materialSlotDefaultOverrides,
    ),
    materialContext.meshCollision,
  ).unwrap();

  const refs: AssetRef[] = [];
  const seenRefs = new Set<string>();
  const pushRef = (refGuid: string, fieldName: string, arrayIndex: number) => {
    const lower = refGuid.toLowerCase();
    if (!seenRefs.has(lower)) {
      seenRefs.add(lower);
      refs.push({ guid: refGuid, sourceField: { fieldName, arrayIndex } });
    }
  };
  for (let i = 0; i < mesh.materialSlots.length; i++) {
    const def = mesh.materialSlots[i]?.defaultMaterial;
    if (def !== undefined) pushRef(meshSourceGuid(def), 'materialSlots', i);
  }
  for (const [i, level] of (mesh.lods ?? []).entries())
    pushRef(meshSourceGuid(level.mesh), 'lods', i);

  const packedBin = packMeshBin(
    { ...mesh, attributes: wireAttributes } as never,
    materialContext.meshSourceKey ?? 'fbx://mesh',
    refs.map((ref) => ref.guid),
  );
  if (!packedBin.ok) {
    throw ImportError.internal(
      'mesh-bin v5 producer to accept the canonical FBX mesh projection',
      { reason: `${packedBin.error.code}: ${packedBin.error.actual}` },
      're-cook the FBX source with its Meta sidecar after fixing the mesh payload',
    );
  }

  return {
    guid,
    kind: 'mesh',
    ...(pod.name !== undefined ? { name: pod.name } : {}),
    payload: { kind: 'mesh' },
    refs,
    artifacts: {
      body: {
        mediaType: 'application/x-forgeax-mesh',
        assetCodec: { name: 'mesh-binary', version: '5' },
        bytes: packedBin.value,
      },
    },
  };
}

function buildMaterialAsset(
  pod: MaterialPod | FbxParsedMaterial,
  guid: string,
  subIndex: SubAssetIndex,
  skinned = false,
): ImportedAsset<unknown> {
  const parsed = isFbxParsedMaterial(pod) ? pod : undefined;
  const factsArtifacts =
    parsed === undefined
      ? {}
      : {
          [FBX_MATERIAL_FACTS_ARTIFACT]: {
            mediaType: 'application/json',
            bytes: new TextEncoder().encode(JSON.stringify(parsed.facts)),
          },
        };
  if (parsed?.replacement?.materialAsset !== undefined) {
    return {
      guid,
      kind: 'material',
      ...(pod.name !== undefined ? { name: pod.name } : {}),
      payload: parsed.replacement.materialAsset,
      refs: [],
      artifacts: factsArtifacts,
    };
  }
  const refs: AssetRef[] = [];
  const values: Record<string, unknown> = {
    baseColor: pod.baseColorFactor as readonly [number, number, number, number],
    metallic: pod.metallicFactor,
    roughness: pod.roughnessFactor,
  };
  for (const binding of pod.textureBindings ?? []) {
    const texSub = subIndex.get(`texture:${binding.textureIndex}`);
    if (texSub === undefined) continue;
    values[binding.slot] = {
      texture: refs.length,
      ...(binding.texCoord === undefined ? {} : { coordinates: { set: binding.texCoord } }),
    };
    refs.push({ guid: texSub.guid, sourceField: { fieldName: binding.slot } });
  }
  const payload: MaterialAsset = {
    kind: 'material',
    colorSpace: 'linear',
    parameters: standardSurfaceParameters(standardMaterialParameters(new Set(Object.keys(values)))),
    passes: [
      {
        name: 'Forward',
        program: { module: skinned ? 'forgeax::pbr-skin' : 'forgeax::default-standard-pbr' },
        renderState: { tags: { LightMode: 'Forward' }, queue: 2000 },
      },
    ],
    values: values as NonNullable<MaterialAsset['values']>,
  };
  return {
    guid,
    kind: 'material',
    ...(pod.name !== undefined ? { name: pod.name } : {}),
    payload,
    refs,
    artifacts: factsArtifacts,
  };
}

interface SceneBuildContext {
  readonly meshHandleByIndex: ReadonlyMap<number, number>;
  readonly skinnedMeshIndex: number | null;
  readonly skeletonHandle: number | undefined;
  readonly refs: readonly string[];
  readonly skinGuids: readonly string[];
  readonly animationTargetIds: ReadonlySet<string>;
  readonly morphWeightsByMeshIndex: ReadonlyMap<
    number,
    { readonly targetCount: number; readonly weights?: Float32Array }
  >;
}

function buildSceneAsset(
  pod: ScenePod,
  guid: string,
  ctx: SceneBuildContext,
): ImportedAsset<unknown> {
  const parentOf = buildFbxParentMap(pod.entities);
  const targetIdByEntity = new Map<number, string>();
  const nodePaths = buildFbxNodePaths(pod.entities);
  for (let i = 0; i < nodePaths.length; i++) {
    const path = nodePaths[i];
    if (path?.ok) {
      const targetId = deriveAnimationTargetId(path.value);
      if (ctx.animationTargetIds.has(targetId)) targetIdByEntity.set(i, targetId);
    }
  }

  const entities: Record<string, { readonly components: Record<string, Record<string, unknown>> }> =
    {};
  for (let idx = 0; idx < pod.entities.length; idx++) {
    const e = pod.entities[idx];
    if (!e) continue;
    const components: Record<string, Record<string, unknown>> = {
      Transform: {
        pos: [...e.transform.translation],
        quat: [...e.transform.rotation],
        scale: [...e.transform.scale],
      },
    };
    if (e.name) components.Name = { value: e.name };
    const targetId = targetIdByEntity.get(idx);
    if (targetId !== undefined) components.AnimationTargetId = { value: targetId };
    const parent = parentOf.get(idx);
    if (parent !== undefined) components.ChildOf = { parent: `node-${parent}` };

    if (e.meshIndex !== null) {
      const meshHandle = ctx.meshHandleByIndex.get(e.meshIndex);
      if (meshHandle !== undefined) components.MeshFilter = { assetHandle: meshHandle };
      components.MeshRenderer = { materials: [] };
      const morph = ctx.morphWeightsByMeshIndex.get(e.meshIndex);
      if (morph !== undefined && morph.targetCount > 0) {
        const weights = morph.weights ?? new Float32Array(morph.targetCount);
        if (weights.length !== morph.targetCount) {
          throw new Error('fbxScene: MorphWeights length does not match morph targets');
        }
        components.MorphWeights = { weights: Array.from(weights) };
      }
      if (ctx.skinnedMeshIndex === e.meshIndex && ctx.skeletonHandle !== undefined) {
        components.Skin = { skeleton: ctx.skeletonHandle };
      }
    }
    entities[`node-${idx}`] = { components };
  }

  return {
    guid,
    kind: 'scene',
    ...(pod.name !== undefined ? { name: pod.name } : {}),
    payload: {
      kind: 'scene',
      entities,
      ...(ctx.skinGuids.length > 0 ? { skinGuids: ctx.skinGuids } : {}),
    } as SceneAsset,
    refs: ctx.refs.map((refGuid) => ({ guid: refGuid })),
    artifacts: {},
  };
}

interface FbxAssetPackInput {
  readonly meshes: readonly MeshPod[];
  readonly meshCollision?: unknown;
  readonly scene: ScenePod;
  readonly materials: readonly (MaterialPod | FbxParsedMaterial)[];
  readonly textures: readonly TexturePod[];
  readonly skeleton: SkeletonPod;
  readonly skin: SkinPod;
  readonly animationClips: readonly AnimationClipPod[];
  readonly subAssets: readonly ImportSubAsset[];
  /** Meta-owned canonical Standard root for imported material inheritance. */
  readonly standardMaterialGuid?: string;
  readonly sourceOverrides?: SourceOverrideMap;
  readonly lodGroups?: readonly FbxLodGroupPod[];
}

function meshLodsByRoot(
  params: FbxAssetPackInput,
  subIndex: SubAssetIndex,
): ReadonlyMap<number, readonly MeshLodLevel[]> {
  const lodsByRootMesh = new Map<number, readonly MeshLodLevel[]>();
  for (const group of params.lodGroups ?? []) {
    const [rootMeshIndex, ...lowerMeshIndices] = group.childMeshIndices;
    if (rootMeshIndex === undefined || lowerMeshIndices.length === 0) continue;
    const rootDecl = subIndex.get(`mesh:${rootMeshIndex}`);
    if (rootDecl?.sourceKey === undefined) continue;
    const levels = lowerMeshIndices.flatMap((idx) => {
      const decl = subIndex.get(`mesh:${idx}`);
      return decl?.guid && decl.sourceKey
        ? [{ sourceKey: decl.sourceKey, meshGuid: decl.guid }]
        : [];
    });
    if (levels.length !== lowerMeshIndices.length) continue;
    const projected = reconcileMeshLodMeta(
      params.sourceOverrides?.[rootDecl.sourceKey]?.lods,
      levels,
    );
    if (!projected.ok) {
      throw new ImportError({
        code: 'mesh-lod-contract-invalid',
        expected: 'FBX LODGroup child meshes to form a valid decreasing coverage sequence',
        detail: { reason: projected.error.reason },
      });
    }
    lodsByRootMesh.set(
      rootMeshIndex,
      projected.value.lods.flatMap((level) => {
        const guid = AssetGuid.parse(level.meshGuid);
        return guid.ok && Number.isFinite(level.screenSize)
          ? [{ mesh: guid.value, screenSize: level.screenSize }]
          : [];
      }),
    );
  }
  return lodsByRootMesh;
}

function buildAnimationClipAsset(
  clip: AnimationClipPod,
  clipIndex: number,
  guid: string,
): ImportedAsset<unknown> {
  const payload = {
    kind: 'animation-clip',
    name: clip.name ?? `Clip${clipIndex}`,
    duration: clip.duration,
    channels: clip.channels.map((ch) => ({
      targetId: ch.targetId,
      property: ch.property,
      sampler: {
        input: Array.from(ch.sampler.input),
        output: Array.from(ch.sampler.output),
        interpolation: ch.sampler.interpolation,
      },
    })),
  };
  const samples = encodeAnimationClipSamples(payload);
  return {
    guid,
    kind: 'animation-clip',
    payload: (samples?.payload ?? payload) as never,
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

function sceneBuildContext(params: FbxAssetPackInput): SceneBuildContext {
  const byKind = (kind: string) =>
    params.subAssets.filter((s) => s.kind === kind).sort((a, b) => a.sourceIndex - b.sourceIndex);
  const meshSubs = byKind('mesh');
  const meshGuids = meshSubs.map((s) => s.guid);
  const skeletonGuids = byKind('skeleton').map((s) => s.guid);
  const skinGuids = byKind('skin').map((s) => s.guid);

  return {
    meshHandleByIndex: new Map(meshSubs.map((s, i) => [s.sourceIndex, i])),
    skinnedMeshIndex: params.skin.vertexCount > 0 ? (params.meshes[0]?.sourceIndex ?? null) : null,
    skeletonHandle: skeletonGuids.length > 0 ? meshGuids.length : undefined,
    refs: [...meshGuids, ...skeletonGuids, ...skinGuids],
    skinGuids,
    animationTargetIds: new Set(
      params.animationClips.flatMap((clip) => clip.channels.map((ch) => ch.targetId)),
    ),
    morphWeightsByMeshIndex: new Map(
      params.meshes.flatMap((m) =>
        (m.morphTargets?.length ?? 0) > 0
          ? [
              [
                m.sourceIndex,
                {
                  targetCount: m.morphTargets?.length ?? 0,
                  ...(m.morphWeights ? { weights: new Float32Array(m.morphWeights) } : {}),
                },
              ] as const,
            ]
          : [],
      ),
    ),
  };
}

function parseMeshSlotOverrides(override: Readonly<Record<string, unknown>> | undefined) {
  const prevRaw = override?.materialSlots;
  const previousMaterialSlots = Array.isArray(prevRaw)
    ? prevRaw.filter(
        (s): s is MeshMaterialSlotTopologyEntry =>
          s !== null &&
          typeof s === 'object' &&
          !Array.isArray(s) &&
          typeof s.slotName === 'string',
      )
    : undefined;
  const defRaw = override?.materialSlotDefaultOverrides;
  const materialSlotDefaultOverrides =
    defRaw && typeof defRaw === 'object' && !Array.isArray(defRaw)
      ? Object.fromEntries(
          Object.entries(defRaw).filter(
            (e): e is [string, string | null] => typeof e[1] === 'string' || e[1] === null,
          ),
        )
      : undefined;
  return {
    ...(previousMaterialSlots ? { previousMaterialSlots } : {}),
    ...(materialSlotDefaultOverrides ? { materialSlotDefaultOverrides } : {}),
  };
}

function buildSlotSource(
  params: FbxAssetPackInput,
  subIndex: ReadonlyMap<string, ImportSubAsset>,
): MeshMaterialSlotSource {
  const guidByIndex = new Map<number, string>();
  const nameByIndex = new Map<number, string>();
  const sourceKeyByIndex = new Map<number, string>();
  for (let i = 0; i < params.materials.length; i++) {
    const mat = params.materials[i];
    const sub = subIndex.get(`material:${i}`);
    const replacementGuid =
      mat !== undefined && isFbxParsedMaterial(mat) ? mat.replacement?.materialGuid : undefined;
    if (replacementGuid !== undefined) guidByIndex.set(i, replacementGuid);
    else if (sub) guidByIndex.set(i, sub.guid);
    if (sub?.sourceKey) sourceKeyByIndex.set(i, sub.sourceKey);
    const name = mat?.name;
    if (name !== undefined) nameByIndex.set(i, name);
  }
  return { guidByIndex, nameByIndex, sourceKeyByIndex };
}

function appendRigAssets(
  assets: ImportedAsset<unknown>[],
  params: FbxAssetPackInput,
  subIndex: ReadonlyMap<string, ImportSubAsset>,
  hasSkin: boolean,
): void {
  const skeletonGuid = subIndex.get('skeleton:0')?.guid;
  if (params.skeleton.jointCount > 0 && skeletonGuid) {
    const { bounds, shadowCapsules, inverseBindMatrices, jointCount } = params.skeleton;
    assets.push({
      guid: skeletonGuid,
      kind: 'skeleton',
      payload: {
        kind: 'skeleton',
        inverseBindMatrices,
        jointCount,
        ...(bounds ? { bounds } : {}),
        ...(shadowCapsules ? { shadowCapsules } : {}),
      } as never,
      refs: [],
      artifacts: {},
    });
  }
  const skinGuid = subIndex.get('skin:0')?.guid;
  if (hasSkin && skinGuid) {
    assets.push({
      guid: skinGuid,
      kind: 'skin',
      payload: {
        kind: 'skin',
        skeletonGuid: skeletonGuid ?? '',
        jointPaths: params.skin.jointPaths,
      } as never,
      refs: skeletonGuid ? [{ guid: skeletonGuid, sourceField: { fieldName: 'skeleton' } }] : [],
      artifacts: {},
    });
  }
}

function appendPrimaryAssets(
  assets: ImportedAsset<unknown>[],
  params: FbxAssetPackInput,
  subIndex: ReadonlyMap<string, ImportSubAsset>,
  skinnedMeshIdx: number | null,
): void {
  const slotSource = buildSlotSource(params, subIndex);
  const skinnedMaterials = new Set<number>(
    skinnedMeshIdx === null
      ? []
      : (params.meshes.find((m) => m.sourceIndex === skinnedMeshIdx)?.submeshes ?? [])
          .map((sm) => sm.materialIndex)
          .filter((idx): idx is number => idx !== null),
  );
  const lodsByRootMesh = meshLodsByRoot(params, subIndex);

  for (const mesh of params.meshes) {
    const decl = subIndex.get(`mesh:${mesh.sourceIndex}`);
    if (!decl) continue;
    const override = decl.sourceKey ? params.sourceOverrides?.[decl.sourceKey] : undefined;
    const lods = lodsByRootMesh.get(mesh.sourceIndex);
    assets.push(
      buildMeshAsset(
        mesh,
        decl.guid,
        mesh.sourceIndex === skinnedMeshIdx ? params.skin.influences : undefined,
        {
          meshCollision: params.meshCollision,
          ...slotSource,
          ...parseMeshSlotOverrides(override),
          ...(decl.sourceKey ? { meshSourceKey: decl.sourceKey } : {}),
          ...(lods ? { lods } : {}),
        },
      ),
    );
  }
  for (let i = 0; i < params.materials.length; i++) {
    const mat = params.materials[i];
    const guid = subIndex.get(`material:${i}`)?.guid;
    if (mat && guid) assets.push(buildMaterialAsset(mat, guid, subIndex, skinnedMaterials.has(i)));
  }
}

export function toAssetPack(params: FbxAssetPackInput): readonly ImportedAsset<unknown>[] {
  const assets: ImportedAsset<unknown>[] = [];
  const subIndex = new Map<string, ImportSubAsset>();
  for (const sub of params.subAssets) {
    const key = `${sub.kind}:${sub.sourceIndex}`;
    if (!subIndex.has(key)) subIndex.set(key, sub);
  }
  const hasSkin = params.skin.vertexCount > 0;
  const skinnedMeshIdx = hasSkin ? (params.meshes[0]?.sourceIndex ?? null) : null;
  appendPrimaryAssets(assets, params, subIndex, skinnedMeshIdx);
  for (const tex of params.textures) {
    const guid = subIndex.get(`texture:${tex.sourceIndex}`)?.guid;
    if (guid) {
      assets.push({
        guid,
        kind: 'texture',
        ...(tex.name !== undefined ? { name: tex.name } : {}),
        payload: {} as never,
        refs: [],
        artifacts: {},
      });
    }
  }
  appendRigAssets(assets, params, subIndex, hasSkin);
  for (let i = 0; i < params.animationClips.length; i++) {
    const clip = params.animationClips[i];
    const guid = subIndex.get(`animation-clip:${i}`)?.guid;
    if (clip && guid) assets.push(buildAnimationClipAsset(clip, i, guid));
  }
  const sceneGuid = subIndex.get('scene:0')?.guid;
  if (sceneGuid) assets.push(buildSceneAsset(params.scene, sceneGuid, sceneBuildContext(params)));
  if (assets.length === 1 && assets[0] && 'name' in assets[0]) {
    const { name: _dropped, ...rest } = assets[0];
    assets[0] = rest;
  }
  return assets;
}
