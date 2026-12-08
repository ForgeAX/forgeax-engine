// bridge.ts - public gltfDocToSceneAsset / toMaterialAsset / meshIrToMeshAsset SSOT.

import {
  computeTangentVec4,
  meshMaterialSlotsFromTopology,
  packInterleavedVertexAttributes,
  skinWeightDenominator,
  writeNormalPlaneTangent,
} from '@forgeax/engine-geometry';
import type { Mat4, Vec3 } from '@forgeax/engine-math';
import { box3, mat4, quat, vec3 } from '@forgeax/engine-math';
import type {
  AssetGuid,
  AssetHandle,
  MaterialAsset,
  MaterialError,
  MaterialPass,
  MaterialStaticSwitches,
  MaterialTextureValue,
  MeshAsset,
  MorphTarget,
  RenderQueue,
  Result,
  SceneAsset,
  Submesh,
  VertexAttributeMap,
} from '@forgeax/engine-types';
import {
  createMeshMaterialSlotTable,
  type MeshMaterialSlotSource,
  STANDARD_LAYER_PARAMETER_GROUPS,
  STANDARD_SURFACE_PARAM_SCHEMA,
  STANDARD_TRANSMISSION_PARAMETER_NAMES,
  standardMaterialParameters,
  unlitMaterialParameters,
} from '@forgeax/engine-types';
import { createMaterialError, err, type GltfError, gltfFailure, ok } from './errors.js';
import {
  GLTF_MATERIAL_TEXTURE_SLOTS,
  type GltfMaterialTextureSlot,
  materialTextureBinding,
} from './material/parse-material.js';
import type {
  GltfDoc,
  GltfMaterialIr,
  GltfMeshIr,
  GltfNodeIr,
  GltfPunctualLightIr,
  GltfSkinWeights,
  GltfTextureInfoIr,
} from './parse-gltf.js';
import { GLTF_UV_SET_COUNT, gltfMeshUvSet } from './parse-gltf.js';

function copyVertexStream(
  target: Float32Array | Uint16Array,
  source: Float32Array | Uint16Array,
  offset: number,
  count: number,
): void {
  for (let i = 0; i < count; i++) target[offset + i] = source[i] as number;
}

/** Convert parsed `GltfMeshIr` primitives sharing a meshIndex into one `MeshAsset` POD. */
export function meshIrToMeshAsset(
  prims: readonly GltfMeshIr[],
  materials: MeshMaterialSlotSource = {},
): Result<MeshAsset, GltfError> {
  if (prims.length === 0) {
    return gltfFailure('gltf-mesh-bridge-invalid', { reason: 'empty-input', primitiveCount: 0 });
  }
  const shape = measureMergedMesh(prims);
  if (!shape.ok) return shape;
  const streams = allocateMergedStreams(prims, shape.value);
  const submeshes: Submesh[] = [];
  const materialTable = createMeshMaterialSlotTable('gltf', materials);

  let vertexCursor = 0;
  let indexCursor = 0;
  for (let primitiveIndex = 0; primitiveIndex < prims.length; primitiveIndex++) {
    const mesh = prims[primitiveIndex] as GltfMeshIr;
    const materialSlot = materialTable.slotFor(mesh.materialIndex);
    const primVertexCount = mesh.positions.length / 3;
    const tangents = resolvePrimitiveTangents(mesh, primitiveIndex, primVertexCount);
    if (!tangents.ok) return tangents;
    if (mesh.colors0 !== undefined && mesh.colors0.length !== primVertexCount * 4) {
      return gltfFailure('gltf-mesh-bridge-invalid', {
        meshIndex: mesh.meshIndex,
        primitiveIndex,
        reason: 'color-cardinality',
        semantic: 'COLOR_0',
        vertexCount: primVertexCount,
        expectedLength: primVertexCount * 4,
        actualLength: mesh.colors0.length,
      });
    }
    copyPrimitiveSurfaceStreams(streams, mesh, tangents.value, vertexCursor, primVertexCount);
    copyPrimitiveOptionalStreams(streams, mesh, vertexCursor, primVertexCount);
    copyPrimitiveMorphTargets(streams.morphTargets, mesh, vertexCursor, primVertexCount);
    const submesh = appendPrimitiveIndices(
      streams.indices,
      mesh,
      indexCursor,
      vertexCursor,
      materialSlot,
    );
    submeshes.push(submesh);
    indexCursor += submesh.indexCount;
    vertexCursor += primVertexCount;
  }

  const attributes: VertexAttributeMap = {
    position: streams.positions,
    normal: streams.normals,
    uv: streams.uvs,
    tangent: streams.tangents,
    ...(streams.colors === undefined ? {} : { color: streams.colors }),
    ...(streams.skinIndices === undefined ? {} : { skinIndex: streams.skinIndices }),
    ...(streams.skinWeights === undefined ? {} : { skinWeight: streams.skinWeights }),
    ...Object.fromEntries(streams.uvSets.map((cat, idx) => [`uv${idx + 1}`, cat])),
  };
  const packed = packInterleavedVertexAttributes(attributes, shape.value.vertexCount);
  if (!packed.ok) {
    return gltfFailure('gltf-mesh-bridge-invalid', {
      meshIndex: prims[0]?.meshIndex ?? -1,
      reason: 'layout-invalid',
      cause: packed.error.detail,
    });
  }

  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(streams.indices === undefined ? {} : { indices: streams.indices }),
    submeshes,
    materialSlots: meshMaterialSlotsFromTopology(materialTable.slots),
    aabb: box3.fromPositions(box3.create(), streams.positions),
    attributes,
    ...(shape.value.morphTargetCount === 0 ? {} : { morphTargets: streams.morphTargets }),
    ...(prims[0]?.morphWeights === undefined
      ? {}
      : { morphWeights: new Float32Array(prims[0].morphWeights) }),
  });
}

export interface MergedMeshLayout {
  readonly hasColor: boolean;
  readonly hasSkin: boolean;
  readonly extraUvSetCount: number;
  readonly hasIndices: boolean;
  readonly wideIndices: boolean;
}

export function mergedMeshLayout(
  prims: readonly GltfMeshIr[],
): Result<MergedMeshLayout, GltfError> {
  const shape = measureMergedMesh(prims);
  if (!shape.ok) return shape;
  const { hasColor, hasSkin, extraUvSetCount, hasIndices, vertexCount } = shape.value;
  return ok({ hasColor, hasSkin, extraUvSetCount, hasIndices, wideIndices: vertexCount > 0xffff });
}

interface MergedMeshShape {
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly hasSkin: boolean;
  readonly hasColor: boolean;
  readonly hasIndices: boolean;
  readonly extraUvSetCount: number;
  readonly morphTargetCount: number;
}

function measureMergedMesh(prims: readonly GltfMeshIr[]): Result<MergedMeshShape, GltfError> {
  let vertexCount = 0;
  let indexCount = 0;
  let hasSkin = false;
  let hasIndices = false;
  let extraUvSetCount = 0;
  const hasColor = prims.some((p) => p.colors0 !== undefined);
  const morphTargetCount = prims[0]?.morphTargets?.length ?? 0;
  for (let i = 0; i < prims.length; i++) {
    const p = prims[i] as GltfMeshIr;
    const primVc = p.positions.length / 3;
    vertexCount += primVc;
    if (p.indices !== undefined) {
      indexCount += p.indices.length;
      hasIndices = true;
    } else {
      indexCount += primVc;
    }
    if (p.joints0 !== undefined && p.weights0 !== undefined) hasSkin = true;
    if ((p.morphTargets?.length ?? 0) !== morphTargetCount) {
      return gltfFailure('gltf-mesh-bridge-invalid', {
        meshIndex: p.meshIndex,
        primitiveIndex: i,
        reason: 'morph-count-mismatch',
        expectedTargetCount: morphTargetCount,
        actualTargetCount: p.morphTargets?.length ?? 0,
      });
    }
    for (let k = GLTF_UV_SET_COUNT - 1; k >= 1; k--) {
      if (gltfMeshUvSet(p, k) !== undefined) {
        extraUvSetCount = Math.max(extraUvSetCount, k);
        break;
      }
    }
  }
  return ok({
    vertexCount,
    indexCount,
    hasSkin,
    hasColor,
    hasIndices,
    extraUvSetCount,
    morphTargetCount,
  });
}

interface MergedMeshStreams {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly tangents: Float32Array;
  readonly colors: Float32Array | undefined;
  readonly skinIndices: Uint16Array | undefined;
  readonly skinWeights: GltfSkinWeights | undefined;
  readonly uvSets: readonly Float32Array[];
  readonly morphTargets: MorphTarget[];
  readonly indices: Uint16Array | Uint32Array | undefined;
}

function allocateMergedWeights(prims: readonly GltfMeshIr[], length: number): GltfSkinWeights {
  let uint16 = false;
  for (const { weights0 } of prims) {
    if (weights0 instanceof Float32Array) return new Float32Array(length);
    if (weights0 instanceof Uint16Array) uint16 = true;
  }
  return uint16 ? new Uint16Array(length) : new Uint8Array(length);
}

function allocateMergedStreams(
  prims: readonly GltfMeshIr[],
  shape: MergedMeshShape,
): MergedMeshStreams {
  const vc = shape.vertexCount;
  return {
    positions: new Float32Array(vc * 3),
    normals: new Float32Array(vc * 3),
    uvs: new Float32Array(vc * 2),
    tangents: new Float32Array(vc * 4),
    colors: shape.hasColor ? new Float32Array(vc * 4) : undefined,
    skinIndices: shape.hasSkin ? new Uint16Array(vc * 4) : undefined,
    skinWeights: shape.hasSkin ? allocateMergedWeights(prims, vc * 4) : undefined,
    uvSets: Array.from({ length: shape.extraUvSetCount }, () => new Float32Array(vc * 2)),
    morphTargets: Array.from({ length: shape.morphTargetCount }, (_, targetIndex) => {
      const source = prims[0]?.morphTargets?.[targetIndex];
      return {
        ...(source?.position === undefined ? {} : { position: new Float32Array(vc * 3) }),
        ...(source?.normal === undefined ? {} : { normal: new Float32Array(vc * 3) }),
        ...(source?.tangent === undefined ? {} : { tangent: new Float32Array(vc * 4) }),
      };
    }),
    indices: !shape.hasIndices
      ? undefined
      : vc > 0xffff
        ? new Uint32Array(shape.indexCount)
        : new Uint16Array(shape.indexCount),
  };
}

function tangentCrossMag(normals: Float32Array, tangents: Float32Array, i: number): number {
  const nx = normals[i * 3] ?? 0;
  const ny = normals[i * 3 + 1] ?? 0;
  const nz = normals[i * 3 + 2] ?? 0;
  const tx = tangents[i * 4] ?? 0;
  const ty = tangents[i * 4 + 1] ?? 0;
  const tz = tangents[i * 4 + 2] ?? 0;
  return Math.hypot(ny * tz - nz * ty, nz * tx - nx * tz, nx * ty - ny * tx);
}

function degenerateTangentFrames(
  normals: Float32Array,
  tangents: Float32Array,
  vertexCount: number,
): number[] {
  const invalid: number[] = [];
  for (let i = 0; i < vertexCount; i++) {
    const nMag = Math.hypot(normals[i * 3] ?? 0, normals[i * 3 + 1] ?? 0, normals[i * 3 + 2] ?? 0);
    const tMag = Math.hypot(
      tangents[i * 4] ?? 0,
      tangents[i * 4 + 1] ?? 0,
      tangents[i * 4 + 2] ?? 0,
    );
    if (tangentCrossMag(normals, tangents, i) <= nMag * tMag * 1e-8) invalid.push(i);
  }
  return invalid;
}

function repairDegenerateTangents(
  normals: Float32Array,
  sourceTangents: Float32Array,
  invalid: readonly number[],
  meshIndex: number,
  primitiveIndex: number,
): Result<Float32Array, GltfError> {
  const repaired = sourceTangents.slice();
  for (const i of invalid) {
    if (tangentCrossMag(normals, repaired, i) > 1e-8) continue;
    if (
      !writeNormalPlaneTangent(
        repaired,
        i * 4,
        normals[i * 3] ?? 0,
        normals[i * 3 + 1] ?? 0,
        normals[i * 3 + 2] ?? 0,
      )
    ) {
      return gltfFailure('gltf-mesh-bridge-invalid', {
        reason: 'tangent-frame',
        meshIndex,
        primitiveIndex,
      });
    }
  }
  return ok(repaired);
}

function resolvePrimitiveTangents(
  mesh: GltfMeshIr,
  primitiveIndex: number,
  vertexCount: number,
): Result<Float32Array | undefined, GltfError> {
  let sourceTangents = mesh.tangents;
  const invalid =
    sourceTangents !== undefined && mesh.normals !== undefined
      ? degenerateTangentFrames(mesh.normals, sourceTangents, vertexCount)
      : [];
  if (
    (sourceTangents === undefined || invalid.length > 0) &&
    mesh.normals !== undefined &&
    mesh.texcoord0 !== undefined
  ) {
    const generated = computeTangentVec4(
      mesh.positions,
      mesh.normals,
      mesh.texcoord0,
      mesh.indices,
    );
    if (generated.ok) {
      for (let i = 3; i < generated.value.length; i += 4)
        generated.value[i] = -(generated.value[i] ?? 1);
      if (sourceTangents === undefined) {
        sourceTangents = generated.value;
      } else {
        sourceTangents = sourceTangents.slice();
        for (const i of invalid)
          sourceTangents.set(generated.value.subarray(i * 4, i * 4 + 4), i * 4);
      }
    }
  }
  if (invalid.length > 0 && sourceTangents !== undefined && mesh.normals !== undefined) {
    return repairDegenerateTangents(
      mesh.normals,
      sourceTangents,
      invalid,
      mesh.meshIndex,
      primitiveIndex,
    );
  }
  return ok(sourceTangents);
}

function copyPrimitiveSurfaceStreams(
  streams: MergedMeshStreams,
  mesh: GltfMeshIr,
  tangents: Float32Array | undefined,
  vertexCursor: number,
  vertexCount: number,
): void {
  copyVertexStream(streams.positions, mesh.positions, vertexCursor * 3, vertexCount * 3);
  if (mesh.normals !== undefined) {
    copyVertexStream(streams.normals, mesh.normals, vertexCursor * 3, vertexCount * 3);
  } else {
    for (let i = vertexCursor; i < vertexCursor + vertexCount; i++) streams.normals[i * 3 + 1] = 1;
  }
  if (mesh.texcoord0 !== undefined) {
    copyVertexStream(streams.uvs, mesh.texcoord0, vertexCursor * 2, vertexCount * 2);
  }
  if (tangents !== undefined) {
    copyVertexStream(streams.tangents, tangents, vertexCursor * 4, vertexCount * 4);
  } else {
    for (let i = vertexCursor; i < vertexCursor + vertexCount; i++) {
      streams.tangents[i * 4] = 1;
      streams.tangents[i * 4 + 3] = 1;
    }
  }
}

function copyPrimitiveOptionalStreams(
  streams: MergedMeshStreams,
  mesh: GltfMeshIr,
  vertexCursor: number,
  vertexCount: number,
): void {
  if (streams.colors !== undefined) {
    if (mesh.colors0 === undefined) {
      streams.colors.fill(1, vertexCursor * 4, (vertexCursor + vertexCount) * 4);
    } else {
      copyVertexStream(streams.colors, mesh.colors0, vertexCursor * 4, vertexCount * 4);
    }
  }
  if (
    streams.skinIndices !== undefined &&
    streams.skinWeights !== undefined &&
    mesh.joints0 !== undefined &&
    mesh.weights0 !== undefined
  ) {
    const offset = vertexCursor * 4;
    const count = vertexCount * 4;
    copyVertexStream(streams.skinIndices, mesh.joints0, offset, count);
    const scale = skinWeightDenominator(streams.skinWeights) / skinWeightDenominator(mesh.weights0);
    for (let i = 0; i < count; i++) {
      streams.skinWeights[offset + i] = (mesh.weights0[i] as number) * scale;
    }
  }
  for (let k = 1; k <= streams.uvSets.length; k++) {
    const source = gltfMeshUvSet(mesh, k);
    const target = streams.uvSets[k - 1];
    if (source !== undefined && target !== undefined) {
      copyVertexStream(target, source, vertexCursor * 2, vertexCount * 2);
    }
  }
}

function copyPrimitiveMorphTargets(
  morphTargets: readonly MorphTarget[],
  mesh: GltfMeshIr,
  vertexCursor: number,
  vertexCount: number,
): void {
  for (let i = 0; i < morphTargets.length; i++) {
    const source = mesh.morphTargets?.[i];
    const target = morphTargets[i] as MorphTarget;
    if (source?.position && target.position) {
      target.position.set(source.position.subarray(0, vertexCount * 3), vertexCursor * 3);
    }
    if (source?.normal && target.normal) {
      target.normal.set(source.normal.subarray(0, vertexCount * 3), vertexCursor * 3);
    }
    if (source?.tangent && target.tangent) {
      target.tangent.set(source.tangent.subarray(0, vertexCount * 4), vertexCursor * 4);
    }
  }
}

function appendPrimitiveIndices(
  indices: Uint16Array | Uint32Array | undefined,
  mesh: GltfMeshIr,
  indexCursor: number,
  vertexCursor: number,
  materialSlot: number,
): Submesh {
  const vertexCount = mesh.positions.length / 3;
  if (indices === undefined) {
    return { indexOffset: 0, indexCount: 0, vertexCount, topology: 'triangle-list', materialSlot };
  }
  const indexCount = mesh.indices === undefined ? vertexCount : mesh.indices.length;
  if (mesh.indices !== undefined) {
    for (let i = 0; i < indexCount; i++) {
      indices[indexCursor + i] = (mesh.indices[i] as number) + vertexCursor;
    }
  } else {
    for (let i = 0; i < indexCount; i++) indices[indexCursor + i] = vertexCursor + i;
  }
  return {
    indexOffset: indexCursor,
    indexCount,
    vertexCount,
    topology: 'triangle-list',
    materialSlot,
  };
}

export interface GltfBridgeContext {
  readonly meshHandles: ReadonlyMap<number, AssetHandle<'mesh'>>;
  readonly materialHandles: ReadonlyMap<number, AssetHandle<'material'>>;
  readonly skeletonGuidBySkinIndex?: ReadonlyMap<number, string>;
}

const LIGHT_COMPONENTS = {
  directional: 'DirectionalLight',
  point: 'PointLight',
  spot: 'SpotLight',
} as const;

function lightComponent(
  light: GltfPunctualLightIr,
  currentWorld: Mat4,
  fwdScratch: Vec3,
): Record<string, unknown> {
  const range = light.range ?? Number.POSITIVE_INFINITY;
  if (light.type === 'point') return { color: light.color, intensity: light.intensity, range };
  mat4.getForward(fwdScratch, currentWorld);
  const direction: readonly [number, number, number] = [
    fwdScratch[0] ?? 0,
    fwdScratch[1] ?? 0,
    fwdScratch[2] ?? -1,
  ];
  if (light.type === 'directional') {
    return { direction, color: light.color, intensity: light.intensity };
  }
  return {
    direction,
    color: light.color,
    intensity: light.intensity,
    range,
    innerConeDeg: ((light.spot?.innerConeAngle ?? 0) * 180) / Math.PI,
    outerConeDeg: ((light.spot?.outerConeAngle ?? Math.PI / 4) * 180) / Math.PI,
    castShadow: false,
  };
}

function attachMeshComponents(
  doc: GltfDoc,
  ctx: GltfBridgeContext,
  ir: GltfNodeIr,
  components: Record<string, Record<string, unknown>>,
): void {
  if (ir.meshIndex === null) return;
  const meshHandle = ctx.meshHandles.get(ir.meshIndex);
  if (meshHandle !== undefined) components.MeshFilter = { assetHandle: meshHandle };
  const meshMorph = doc.meshes.find((mesh) => mesh.meshIndex === ir.meshIndex);
  const morphCount = meshMorph?.morphTargets?.length ?? 0;
  if (morphCount > 0) {
    const weights = ir.morphWeights ?? meshMorph?.morphWeights ?? new Float32Array(morphCount);
    if (weights.length !== morphCount)
      throw new Error('gltfDocToSceneAsset: MorphWeights length does not match morph targets');
    components.MorphWeights = { weights: new Float32Array(weights) };
  }
  if (ir.skinIndex !== null) {
    const skeletonGuid = ctx.skeletonGuidBySkinIndex?.get(ir.skinIndex);
    if (skeletonGuid !== undefined) components.Skin = { skeleton: skeletonGuid };
  }
  components.MeshRenderer = { materials: [] };
}

function attachNodeComponents(
  doc: GltfDoc,
  ctx: GltfBridgeContext,
  ir: GltfNodeIr,
  gltfNodeIdx: number,
  parentLocalIdx: number | null,
  currentWorld: Mat4,
  fwdScratch: Vec3,
  importedLights: readonly GltfPunctualLightIr[],
  animationTargetIds: ReadonlyMap<number, string>,
): Record<string, Record<string, unknown>> {
  const { translation, rotation, scale } = ir.transform;
  const components: Record<string, Record<string, unknown>> = {
    Transform: {
      pos: [translation[0] ?? 0, translation[1] ?? 0, translation[2] ?? 0],
      quat: [rotation[0] ?? 0, rotation[1] ?? 0, rotation[2] ?? 0, rotation[3] ?? 1],
      scale: [scale[0] ?? 1, scale[1] ?? 1, scale[2] ?? 1],
    },
  };
  const importedLight = importedLights[ir.lightIndex ?? -1];
  if (importedLight !== undefined) {
    components[LIGHT_COMPONENTS[importedLight.type]] = lightComponent(
      importedLight,
      currentWorld,
      fwdScratch,
    );
  }
  if (ir.name) components.Name = { value: ir.name };
  const targetId = animationTargetIds.get(gltfNodeIdx);
  if (targetId !== undefined) components.AnimationTargetId = { value: targetId };
  attachMeshComponents(doc, ctx, ir, components);
  if (ir.instancing !== undefined) components.Instances = { transforms: ir.instancing.transforms };
  if (ir.camera !== null) components.Camera = { ...ir.camera };
  if (parentLocalIdx !== null) components.ChildOf = { parent: `node-${parentLocalIdx}` };
  return components;
}

/** Convert a parsed GltfDoc into a SceneAsset POD. */
export function gltfDocToSceneAsset(doc: GltfDoc, ctx: GltfBridgeContext): SceneAsset {
  const sceneIr = doc.scenes[doc.defaultSceneIndex];
  if (sceneIr === undefined) return { kind: 'scene', entities: {} } as unknown as SceneAsset;
  const importedLights = doc.lights ?? doc.extensions?.KHR_lights_punctual?.lights ?? [];
  const animationTargetIds = new Map<number, string>();
  for (const clip of doc.animationClips) {
    for (const channel of clip.channels) {
      animationTargetIds.set(channel.targetNodeIndex, channel.targetId);
    }
  }

  const parentWorld = mat4.identity(mat4.create());
  const currentWorld = mat4.create();
  const localMat = mat4.create();
  const tScratch = vec3.create();
  const rScratch = quat.create();
  const sScratch = vec3.create(1, 1, 1);
  const fwdScratch = vec3.create();
  const entities: Record<string, { readonly components: Record<string, Record<string, unknown>> }> =
    {};
  let nextLocalIdx = 0;

  const visit = (gltfNodeIdx: number, parentLocalIdx: number | null): void => {
    const ir = doc.nodes[gltfNodeIdx];
    if (ir === undefined) return;
    const { translation, rotation, scale } = ir.transform;
    tScratch[0] = translation[0] ?? 0;
    tScratch[1] = translation[1] ?? 0;
    tScratch[2] = translation[2] ?? 0;
    rScratch[0] = rotation[0] ?? 0;
    rScratch[1] = rotation[1] ?? 0;
    rScratch[2] = rotation[2] ?? 0;
    rScratch[3] = rotation[3] ?? 1;
    sScratch[0] = scale[0] ?? 1;
    sScratch[1] = scale[1] ?? 1;
    sScratch[2] = scale[2] ?? 1;
    mat4.compose(localMat, tScratch, rScratch, sScratch);
    if (parentLocalIdx === null) currentWorld.set(localMat);
    else mat4.multiply(currentWorld, parentWorld, localMat);

    const localIdx = nextLocalIdx++;
    entities[`node-${localIdx}`] = {
      components: attachNodeComponents(
        doc,
        ctx,
        ir,
        gltfNodeIdx,
        parentLocalIdx,
        currentWorld,
        fwdScratch,
        importedLights,
        animationTargetIds,
      ),
    };

    if (ir.children.length === 0) return;
    const savedParent = mat4.clone(parentWorld);
    parentWorld.set(currentWorld);
    for (const childIdx of ir.children) visit(childIdx, localIdx);
    parentWorld.set(savedParent);
  };

  for (const rootIdx of sceneIr.nodes) visit(rootIdx, null);
  const lightFacts = importedLights.map((light) => ({
    kind: light.type,
    intensity: light.intensity,
    ...(light.range === undefined ? {} : { range: light.range }),
    ...(light.spot === undefined ? {} : { spot: light.spot }),
  }));
  return {
    kind: 'scene',
    entities,
    ...(lightFacts.length === 0 ? {} : { lights: lightFacts }),
  } as unknown as SceneAsset;
}

export interface MaterialBridgeContext {
  readonly textureHandles?: ReadonlyMap<number, MaterialTextureValue['texture']>;
  readonly samplerHandles?: ReadonlyMap<number, NonNullable<MaterialTextureValue['sampler']>>;
  readonly standardRootGuid?: AssetGuid;
  readonly skinned?: boolean;
}

function textureValue(
  info: GltfTextureInfoIr | number | undefined,
  slot: GltfMaterialTextureSlot,
  ctx: MaterialBridgeContext | undefined,
): MaterialTextureValue | undefined {
  const binding = materialTextureBinding(info);
  if (binding === undefined || ctx?.textureHandles === undefined) return undefined;
  const textureHandle = ctx.textureHandles.get(binding.texture);
  if (textureHandle === undefined) return undefined;
  const samplerHandle =
    binding.sampler === undefined ? undefined : ctx.samplerHandles?.get(binding.sampler);
  const coordinates =
    binding.texCoord === undefined && binding.transform === undefined
      ? undefined
      : {
          ...(binding.texCoord === undefined ? {} : { set: binding.texCoord }),
          ...(binding.transform === undefined ? {} : { transform: binding.transform }),
        };
  const occlusionStrength =
    slot === 'occlusionTexture' && typeof info === 'object'
      ? (info as GltfMaterialIr['occlusionTexture'] & { readonly strength?: number })?.strength
      : undefined;
  return {
    texture: textureHandle,
    ...(samplerHandle === undefined ? {} : { sampler: samplerHandle }),
    ...(coordinates === undefined ? {} : { coordinates }),
    ...(occlusionStrength === undefined ? {} : { occlusionStrength }),
  };
}

const LAYER_FIELDS = {
  clearcoat: [
    'clearcoatFactor',
    'clearcoatRoughnessFactor',
    'clearcoatNormalTexture',
    'clearcoatTexture',
    'clearcoatRoughnessTexture',
  ],
  anisotropy: ['anisotropyStrength', 'anisotropyRotation', 'anisotropyTexture'],
  sheen: ['sheenColorFactor', 'sheenRoughnessFactor', 'sheenColorTexture', 'sheenRoughnessTexture'],
  iridescence: [
    'iridescenceFactor',
    'iridescenceIor',
    'iridescenceThicknessMinimum',
    'iridescenceThicknessMaximum',
    'iridescenceTexture',
    'iridescenceThicknessTexture',
  ],
  diffuseTransmission: [
    'diffuseTransmissionFactor',
    'diffuseTransmissionColorFactor',
    'diffuseTransmissionTexture',
    'diffuseTransmissionColorTexture',
  ],
  transmission: [
    'transmissionFactor',
    'transmissionTexture',
    'ior',
    'thicknessFactor',
    'thicknessTexture',
    'attenuationColor',
    'attenuationDistance',
  ],
} as const satisfies Record<string, readonly (keyof GltfMaterialIr)[]>;

function standardRootParameterNames(mat: GltfMaterialIr): {
  readonly names: ReadonlySet<string>;
  readonly extended: boolean;
  readonly staticSwitches: MaterialStaticSwitches;
} {
  const names = new Set(STANDARD_SURFACE_PARAM_SCHEMA.map((entry) => entry.name));
  const staticSwitches: Record<string, true> = {};
  let hasLayer = false;

  for (const [layer, fields] of Object.entries(LAYER_FIELDS) as [
    keyof typeof LAYER_FIELDS,
    readonly (keyof GltfMaterialIr)[],
  ][]) {
    if (!fields.some((field) => mat[field] !== undefined)) continue;
    staticSwitches[layer] = true;
    hasLayer = true;
    const group =
      layer === 'transmission'
        ? STANDARD_TRANSMISSION_PARAMETER_NAMES
        : STANDARD_LAYER_PARAMETER_GROUPS[layer];
    for (const name of group) names.add(name);
  }
  if (staticSwitches.clearcoat && mat.clearcoatNormalTexture !== undefined) {
    names.add('clearcoatNormalScale');
  }
  for (const { slot } of GLTF_MATERIAL_TEXTURE_SLOTS) {
    if (mat[slot] !== undefined) names.add(slot);
  }
  return {
    names,
    staticSwitches,
    extended:
      hasLayer || mat.specularTexture !== undefined || mat.specularColorTexture !== undefined,
  };
}

export function validateMaterialUvSets(
  mat: GltfMaterialIr,
  primitive: string,
  availableSets: readonly number[],
): Result<void, MaterialError> {
  const available = new Set(availableSets);
  for (const { slot } of GLTF_MATERIAL_TEXTURE_SLOTS) {
    const binding = materialTextureBinding(mat[slot]);
    if (binding === undefined) continue;
    const requestedSet = binding.texCoord ?? 0;
    if (!available.has(requestedSet)) {
      return err(
        createMaterialError('gltf-material-uv-set-missing', {
          material: mat.name ?? '<unnamed>',
          primitive,
          slot,
          requestedSet,
          availableSets,
        }),
      );
    }
  }
  return ok(undefined);
}

export function validateMaterialTangentInputs(
  mat: GltfMaterialIr,
  mesh: GltfMeshIr,
  layer = 'clearcoat',
): Result<void, MaterialError> {
  const anisotropyDeclared = LAYER_FIELDS.anisotropy.some((field) => mat[field] !== undefined);
  const tangentSlot = anisotropyDeclared
    ? { layer: 'anisotropy', info: mat.anisotropyTexture }
    : mat.clearcoatNormalTexture !== undefined
      ? { layer: 'clearcoat', info: mat.clearcoatNormalTexture }
      : undefined;
  if (tangentSlot === undefined) return ok(undefined);
  const uvSet = materialTextureBinding(tangentSlot.info)?.texCoord ?? 0;
  const uv = gltfMeshUvSet(mesh, uvSet);
  const fail = (reason: string): Result<void, MaterialError> =>
    err(
      createMaterialError('material-tangent-required', {
        code: 'material-tangent-required',
        material: mat.name ?? '<unnamed>',
        mesh: mesh.name ?? '<unnamed>',
        layer: tangentSlot.layer ?? layer,
        uv: `TEXCOORD_${uvSet}`,
        attributes: ['NORMAL', `TEXCOORD_${uvSet}`, 'TANGENT'],
        reason,
      }),
    );
  if (mesh.tangents !== undefined) {
    return mesh.tangents.length === (mesh.positions.length / 3) * 4 &&
      mesh.tangents.every(Number.isFinite)
      ? ok(undefined)
      : fail('imported TANGENT must be finite vec4 per vertex');
  }
  if (mesh.normals === undefined) return fail('NORMAL is required to generate tangent');
  if (!(uv instanceof Float32Array)) {
    return fail('the selected UV set is required to generate tangent');
  }
  const generated = computeTangentVec4(mesh.positions, mesh.normals, uv, mesh.indices);
  if (!generated.ok) {
    const detail = generated.error.detail;
    return fail(
      detail !== undefined && 'reason' in detail
        ? String(detail.reason)
        : 'tangent producer rejected topology',
    );
  }
  return ok(undefined);
}

type MaterialValues = Record<string, NonNullable<MaterialAsset['values']>[string]>;
type StandardRootContract = ReturnType<typeof standardRootParameterNames>;

function normalScaleOf(
  info: GltfMaterialIr['normalTexture'] | GltfMaterialIr['clearcoatNormalTexture'],
): number | undefined {
  return (
    materialTextureBinding(info) as (GltfTextureInfoIr & { readonly scale?: number }) | undefined
  )?.scale;
}

function writeSurfaceExtensionValues(
  values: MaterialValues,
  mat: GltfMaterialIr,
  names: ReadonlySet<string>,
): void {
  if (names.has('iridescence')) {
    Object.assign(values, {
      iridescence: mat.iridescenceFactor ?? 0,
      iridescenceIor: mat.iridescenceIor ?? 1.3,
      iridescenceThicknessMinimum: mat.iridescenceThicknessMinimum ?? 100,
      iridescenceThicknessMaximum: mat.iridescenceThicknessMaximum ?? 400,
    });
  }
  if (names.has('diffuseTransmission')) {
    values.diffuseTransmission = mat.diffuseTransmissionFactor ?? 0;
    values.diffuseTransmissionColor = mat.diffuseTransmissionColorFactor ?? [1, 1, 1];
  }
  const baseNormalScale = normalScaleOf(mat.normalTexture);
  if (baseNormalScale !== undefined) values.normalScale = [baseNormalScale, baseNormalScale];
  const coatNormalScale = normalScaleOf(mat.clearcoatNormalTexture);
  if (coatNormalScale !== undefined) values.clearcoatNormalScale = coatNormalScale;
  if (mat.specularFactor !== undefined) values.specular = mat.specularFactor;
  if (mat.specularColorFactor !== undefined) values.specularColor = mat.specularColorFactor;
}

function writeExtensionValues(
  values: MaterialValues,
  mat: GltfMaterialIr,
  rootContract: StandardRootContract,
): void {
  const { names, extended } = rootContract;
  if (extended && names.has('transmission')) {
    Object.assign(values, {
      transmission: mat.transmissionFactor ?? 0,
      ior: mat.ior ?? 1.5,
      thickness: mat.thicknessFactor ?? 0,
      attenuationColor: mat.attenuationColor ?? [1, 1, 1],
      ...(mat.attenuationDistance === undefined
        ? {}
        : { attenuationDistance: mat.attenuationDistance }),
    });
  }
  if (names.has('clearcoat')) {
    values.clearcoat = mat.clearcoatFactor ?? 0;
    values.clearcoatRoughness = mat.clearcoatRoughnessFactor ?? 0;
  }
  if (names.has('anisotropyStrength')) {
    values.anisotropyStrength = mat.anisotropyStrength ?? 0;
    values.anisotropyRotation = mat.anisotropyRotation ?? 0;
  }
  if (names.has('sheenColor')) {
    values.sheenColor = mat.sheenColorFactor ?? [0, 0, 0];
    values.sheenRoughness = mat.sheenRoughnessFactor ?? 0;
  }
  writeSurfaceExtensionValues(values, mat, names);
}

function materialValuesFor(
  mat: GltfMaterialIr,
  rootContract: StandardRootContract,
  ctx?: MaterialBridgeContext,
): MaterialValues {
  const values: MaterialValues = {
    baseColor: mat.baseColorFactor,
    metallic: mat.metallicFactor,
    roughness: mat.roughnessFactor,
  };
  if (mat.emissiveFactor !== undefined) {
    values.emissive = mat.emissiveFactor;
    values.emissiveIntensity = mat.emissiveStrength ?? 1;
  }
  for (const { slot } of GLTF_MATERIAL_TEXTURE_SLOTS) {
    const value = textureValue(mat[slot], slot, ctx);
    if (value !== undefined) values[slot] = value;
  }
  if (mat.occlusionTexture !== undefined && values.occlusionStrength === undefined)
    values.occlusionStrength = 1;
  writeExtensionValues(values, mat, rootContract);
  if (mat.alphaMode === 'MASK') values.alphaCutoff = mat.alphaCutoff ?? 0.5;
  if (mat.unlit === true) {
    for (const name of Object.keys(values)) {
      if (name !== 'baseColor' && name !== 'baseColorTexture' && name !== 'alphaCutoff')
        delete values[name];
    }
  }
  return values;
}

/** Convert a parsed GltfMaterialIr into a standard-root derived MaterialAsset. */
export function toMaterialAsset(mat: GltfMaterialIr, ctx?: MaterialBridgeContext): MaterialAsset {
  const rootContract = standardRootParameterNames(mat);
  const values = materialValuesFor(mat, rootContract, ctx);
  const module =
    mat.unlit === true
      ? 'forgeax_material::unlit'
      : ctx?.skinned === true
        ? 'forgeax::pbr-skin'
        : 'forgeax::default-standard-pbr';
  const child = mat.unlit !== true && !rootContract.extended && ctx?.standardRootGuid !== undefined;
  return {
    kind: 'material',
    ...(mat.unlit === true || Object.keys(rootContract.staticSwitches).length === 0
      ? {}
      : { staticSwitches: rootContract.staticSwitches }),
    ...(child
      ? { parent: ctx.standardRootGuid }
      : {
          colorSpace: 'linear' as const,
          passes: materialPasses(mat, module, rootContract.extended),
          parameters:
            mat.unlit === true
              ? unlitMaterialParameters('linear')
              : standardMaterialParameters(rootContract.names),
        }),
    values,
  };
}

const STRAIGHT_ALPHA_BLEND = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
} as const;

/** Forward, optional Deferred and ShadowCaster passes for one imported material. */
function materialPasses(
  mat: GltfMaterialIr,
  module: string,
  extended: boolean,
): [MaterialPass, ...MaterialPass[]] {
  const isMask = mat.alphaMode === 'MASK';
  const isBlend = mat.alphaMode === 'BLEND';
  const pass: MaterialPass = {
    name: 'Forward',
    program: { module },
    renderState: {
      tags: { LightMode: 'Forward' },
      queue: (isBlend ? 3000 : isMask ? 2450 : 2000) as RenderQueue,
      ...(isBlend ? { blend: STRAIGHT_ALPHA_BLEND, depthWriteEnabled: false } : {}),
      ...(mat.doubleSided === true ? { cullMode: 'none' as const } : {}),
    },
  };
  const passes: [MaterialPass, ...MaterialPass[]] = [pass];
  if (mat.unlit !== true && !isBlend && !extended) {
    passes.push({
      ...pass,
      name: 'Deferred',
      program: { module, fragmentEntry: 'fs_gbuffer' },
      renderState: { ...pass.renderState, tags: { LightMode: 'Deferred' } },
    });
  }
  passes.push({
    name: 'ShadowCaster',
    program:
      mat.unlit === true
        ? { module, vertexEntry: 'vs_shadow' }
        : { module: 'forgeax::default-shadow-caster', fragmentEntry: 'fs_shadow' },
    renderState: {
      tags: { LightMode: 'ShadowCaster' },
      ...(mat.doubleSided === true ? { cullMode: 'none' } : {}),
    },
  });
  return passes;
}
