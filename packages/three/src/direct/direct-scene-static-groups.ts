import { OBJ_FLAG_TRANSPARENT } from '@forgeax/engine-render-kernel';
import type { Material, Object3D } from 'three/src/Three.Core.js';
import type { DirectMaterialEntry, ThreeDirectAssetCache } from './direct-asset-cache';
import { worldSphereIntersectsFrustum } from './direct-frustum-cull';
import { canBlendReduceOpaqueAlpha } from './direct-material-blend';
import type { DirectReflectorBaseLike } from './direct-node-surface';
import type {
  FastObject3D,
  StaticGroupAuditObjectRef,
  StaticGroupDynamicMatRef,
  StaticGroupState,
  TrackedMeshState,
  TrackedRow,
} from './direct-scene-state';
import {
  checkStaticSubtreeAuditFingerprint,
  computeStaticSubtreeAuditFingerprint,
  getStaticAuditMode,
  getStaticAuditSampleBudget,
  reportStaticAuditViolation,
  type StaticObjectMeta,
} from './direct-static-contract';

export function computeRowWorldSphere(row: TrackedRow, out: Float64Array): boolean {
  const bMin = row.localBoundsMin;
  const bMax = row.localBoundsMax;
  const lx = (bMin[0] + bMax[0]) * 0.5;
  const ly = (bMin[1] + bMax[1]) * 0.5;
  const lz = (bMin[2] + bMax[2]) * 0.5;
  const localR = Math.hypot(bMax[0] - lx, bMax[1] - ly, bMax[2] - lz);
  if (!Number.isFinite(localR) || localR < 0) return false;
  const w = row.world;
  const o = row.offset;
  const m0 = w[o] as number;
  const m1 = w[o + 1] as number;
  const m2 = w[o + 2] as number;
  const m4 = w[o + 4] as number;
  const m5 = w[o + 5] as number;
  const m6 = w[o + 6] as number;
  const m8 = w[o + 8] as number;
  const m9 = w[o + 9] as number;
  const m10 = w[o + 10] as number;
  const maxScale = Math.sqrt(
    Math.max(
      m0 * m0 + m1 * m1 + m2 * m2,
      m4 * m4 + m5 * m5 + m6 * m6,
      m8 * m8 + m9 * m9 + m10 * m10,
    ),
  );
  out[0] = m0 * lx + m4 * ly + m8 * lz + (w[o + 12] as number);
  out[1] = m1 * lx + m5 * ly + m9 * lz + (w[o + 13] as number);
  out[2] = m2 * lx + m6 * ly + m10 * lz + (w[o + 14] as number);
  out[3] = localR * maxScale;
  return true;
}

export function readObjectRefScalar(obj: Object3D, prop: string | undefined): number | undefined {
  if (prop === undefined) return undefined;
  const val = (obj as unknown as Record<string, unknown>)[prop];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

export function createStaticGroupState(
  root: Object3D,
  meta: StaticObjectMeta,
  preserveOpaqueAlpha: boolean,
): StaticGroupState {
  return {
    root,
    meta,
    built: false,
    lastEpoch: 0,
    lastVisible: true,
    capturedVersion: 0,
    capturedParentWorldVer: 0,
    capturedSyncLayerMask: 0,
    memberStates: [],
    memberRowSnapshots: [],
    dynamicMaterials: [],
    monitoredTextures: [],
    dynamicNodes: [],
    transparentMemberStates: [],
    foldedChildMetas: [],
    auditObjectRefs: [],
    worldSphereX: 0,
    worldSphereY: 0,
    worldSphereZ: 0,
    worldSphereR: -1,
    hasBounds: false,
    allFrustumCulled: true,
    castsShadow: false,
    hasTransparent: false,
    hasUnfoggedOpaque: false,
    hasCustomBlend: false,
    hasAlphaReducingBlend: false,
    preserveOpaqueAlpha,
    frameStencilRef: undefined,
    reflectors: [],
    objectCount: 0,
    live4BglCount: 0,
    triangleCount: 0,
    auditFingerprint: undefined,
  };
}

interface StaticGroupCaptureContext {
  readonly frameEpoch: number;
  readonly activePreserveOpaqueAlpha: boolean;
  readonly activeSyncLayerMask: number;
  readonly sphereScratch: Float64Array;
  readonly liveObjectCount: number;
  readonly live4BglCount: number;
  readonly liveTriangleCount: number;
  readonly assets: ThreeDirectAssetCache;
  readonly lookupTrackedStateFast: (id: number) => TrackedMeshState | undefined;
  readonly detachRowFromDynamicSlab: (row: TrackedRow) => void;
}

export function finalizeStaticGroupCapture(
  group: StaticGroupState,
  objBefore: number,
  bglBefore: number,
  triBefore: number,
  parentWorldVer: number,
  context: StaticGroupCaptureContext,
): void {
  group.memberStates.length = 0;
  group.memberRowSnapshots.length = 0;
  group.dynamicMaterials.length = 0;
  group.monitoredTextures.length = 0;
  group.dynamicNodes.length = 0;
  group.transparentMemberStates.length = 0;
  group.auditObjectRefs.length = 0;
  group.reflectors.length = 0;
  group.worldSphereX = 0;
  group.worldSphereY = 0;
  group.worldSphereZ = 0;
  group.worldSphereR = -1;
  group.hasBounds = true;
  group.allFrustumCulled = true;
  group.castsShadow = false;
  group.hasTransparent = false;
  group.hasUnfoggedOpaque = false;
  group.hasCustomBlend = false;
  group.hasAlphaReducingBlend = false;
  group.preserveOpaqueAlpha = context.activePreserveOpaqueAlpha;
  group.frameStencilRef = undefined;

  const seenDynMats = new Set<DirectMaterialEntry>();
  const seenMonitoredMats = new Set<DirectMaterialEntry>();
  const seenReflectors = new Set<DirectReflectorBaseLike>();
  const epoch = context.frameEpoch;
  const auditActive = getStaticAuditMode() !== 'off';

  const captureBounds = (state: TrackedMeshState): void => {
    if (group.hasBounds) {
      const firstRow = state.rows[0];
      if (firstRow !== undefined && computeRowWorldSphere(firstRow, context.sphereScratch)) {
        const sx = context.sphereScratch[0] as number;
        const sy = context.sphereScratch[1] as number;
        const sz = context.sphereScratch[2] as number;
        const sr = context.sphereScratch[3] as number;
        if (group.worldSphereR < 0) {
          group.worldSphereX = sx;
          group.worldSphereY = sy;
          group.worldSphereZ = sz;
          group.worldSphereR = sr;
        } else {
          const dx = sx - group.worldSphereX;
          const dy = sy - group.worldSphereY;
          const dz = sz - group.worldSphereZ;
          const dist = Math.hypot(dx, dy, dz);
          if (dist + group.worldSphereR <= sr) {
            group.worldSphereX = sx;
            group.worldSphereY = sy;
            group.worldSphereZ = sz;
            group.worldSphereR = sr;
          } else if (dist + sr > group.worldSphereR) {
            const newR = (dist + group.worldSphereR + sr) * 0.5;
            const t = dist > 1e-8 ? (newR - group.worldSphereR) / dist : 0;
            group.worldSphereX += dx * t;
            group.worldSphereY += dy * t;
            group.worldSphereZ += dz * t;
            group.worldSphereR = newR;
          }
        }
      } else {
        group.hasBounds = false;
      }
    }
  };

  const collectReflectors = (state: TrackedMeshState, matEntry: DirectMaterialEntry): void => {
    if (
      matEntry.tslPlan !== undefined &&
      matEntry.tslPlan.reflectors.length > 0 &&
      typeof state.lastMaterial === 'object' &&
      state.lastMaterial !== null &&
      !Array.isArray(state.lastMaterial)
    ) {
      const matObj = state.lastMaterial as Material;
      const refls = matEntry.tslPlan.reflectors;
      for (let ri = 0; ri < refls.length; ri++) {
        const r = refls[ri] as DirectReflectorBaseLike;
        if (!seenReflectors.has(r)) {
          seenReflectors.add(r);
          group.reflectors.push({ reflector: r, material: matObj });
        }
      }
    }
  };

  const collectMonitoredTextures = (
    state: TrackedMeshState,
    matObj: Material,
    matEntry: DirectMaterialEntry,
  ): void => {
    seenMonitoredMats.add(matEntry);
    const dm: StaticGroupDynamicMatRef = {
      state,
      material: matObj,
      geometry: state.lastGeometry,
      skinned: state.lastSkinned === true,
      mirrored: state.lastMirrored === true,
      cullOverride: matEntry.cullOverride,
      tier: 1,
      matEntry,
    };
    const monList = matEntry.staticMonitoredTextures ?? [];
    for (let mi = 0; mi < monList.length; mi++) {
      const mt = monList[mi];
      if (mt !== undefined) {
        group.monitoredTextures.push({
          tex: mt.tex,
          version: mt.tex.version,
          gpuGen: mt.gpuGen,
          dm,
        });
      }
    }
  };

  const collectMaterial = (
    state: TrackedMeshState,
    matEntry: DirectMaterialEntry,
    isMultiMat: boolean,
  ): void => {
    if (matEntry.transparent) group.hasTransparent = true;
    else if (!matEntry.fog) group.hasUnfoggedOpaque = true;
    if (matEntry.blendState !== undefined) {
      group.hasCustomBlend = true;
      if (
        canBlendReduceOpaqueAlpha(matEntry.blendState) ||
        matEntry.blendKey.endsWith(':opaque-a')
      ) {
        group.hasAlphaReducingBlend = true;
      }
    }
    if (matEntry.stencilWrite) group.frameStencilRef = matEntry.stencilRef;
    collectReflectors(state, matEntry);
    if (
      !isMultiMat &&
      typeof state.lastMaterial === 'object' &&
      state.lastMaterial !== null &&
      !Array.isArray(state.lastMaterial)
    ) {
      const matObj = state.lastMaterial as Material;
      const tier = context.assets.classifyStaticMaterial(matEntry, matObj);
      if (tier !== 1) {
        if (!seenDynMats.has(matEntry)) {
          seenDynMats.add(matEntry);
          group.dynamicMaterials.push({
            state,
            material: matObj,
            geometry: state.lastGeometry,
            skinned: state.lastSkinned === true,
            mirrored: state.lastMirrored === true,
            cullOverride: matEntry.cullOverride,
            tier,
            matEntry,
          });
        }
      } else if (
        matEntry.staticMonitoredTextures !== undefined &&
        matEntry.staticMonitoredTextures.length > 0 &&
        !seenMonitoredMats.has(matEntry)
      ) {
        collectMonitoredTextures(state, matObj, matEntry);
      }
    }
  };

  const captureRows = (node: Object3D, state: TrackedMeshState): void => {
    state.staticGroup = group;
    group.memberStates.push(state);
    const isBulkBatch = state.instancedBatchCount !== undefined;
    let stateHasTransparentRow = false;
    for (let r = 0; r < state.rows.length; r++) {
      const row = state.rows[r] as TrackedRow;
      if (row.slabSlot !== undefined) {
        context.detachRowFromDynamicSlab(row);
      }
      group.memberRowSnapshots.push({
        row,
        objFlags: row.objFlags,
        layerMask: row.layerMask,
        isBulkBatch,
      });
      if ((row.objFlags & OBJ_FLAG_TRANSPARENT) !== 0) stateHasTransparentRow = true;
    }
    if (stateHasTransparentRow || state.lastTransparentEpoch === epoch) {
      group.transparentMemberStates.push(state);
    }
    if (node.frustumCulled === false) group.allFrustumCulled = false;
    if (node.castShadow === true) group.castsShadow = true;
  };

  const hasDynamicGroupMaterial = (rawMat: readonly Material[], fast: FastObject3D): boolean => {
    for (let i = 0; i < rawMat.length; i++) {
      const subMat = rawMat[i] as Material | undefined;
      if (subMat === undefined || subMat.visible === false) continue;
      const subEntry = context.assets.ensureMaterial(subMat, false, 'triangle-list', fast.geometry);
      if (
        subEntry !== undefined &&
        (context.assets.isDynamicMaterialEntry(subEntry, subMat) ||
          (subEntry.staticMonitoredTextures?.length ?? 0) > 0)
      ) {
        return true;
      }
    }
    return false;
  };

  const collectNode = (node: Object3D): void => {
    if (!node.visible) return;
    const fast = node as FastObject3D & {
      readonly isCamera?: boolean;
      readonly morphTargetInfluences?: readonly number[] | undefined;
    };
    if (
      node !== group.root &&
      (fast.isSkinnedMesh === true ||
        fast.isLight === true ||
        fast.isCamera === true ||
        fast.isClippingGroup === true)
    ) {
      group.dynamicNodes.push(node);
      return;
    }
    const state = context.lookupTrackedStateFast(node.id);
    if (state !== undefined && state.lastEpoch === epoch && state.rows.length > 0) {
      const rawMat = fast.material;
      const isMultiMat = Array.isArray(rawMat);
      const promoteToDynamicNode =
        fast.morphTargetInfluences !== undefined ||
        (isMultiMat && hasDynamicGroupMaterial(rawMat, fast));
      if (promoteToDynamicNode && node !== group.root) {
        group.dynamicNodes.push(node);
        return;
      }
      if (auditActive && state.lastMatEntry?.tslPlan?.objectRefProp !== undefined) {
        const prop = state.lastMatEntry.tslPlan.objectRefProp;
        group.auditObjectRefs.push({
          obj: node,
          prop,
          value: readObjectRefScalar(node, prop),
        });
      }

      captureRows(node, state);

      captureBounds(state);

      const matEntry = state.lastMatEntry;
      if (matEntry !== undefined) collectMaterial(state, matEntry, isMultiMat);
    }
    const children = node.children;
    for (let i = 0; i < children.length; i++) {
      collectNode(children[i] as Object3D);
    }
  };
  collectNode(group.root);

  if (group.worldSphereR < 0) group.hasBounds = false;
  if (group.dynamicNodes.length === 0) {
    group.objectCount = Math.max(0, context.liveObjectCount - objBefore);
    group.live4BglCount = Math.max(0, context.live4BglCount - bglBefore);
    group.triangleCount = Math.max(0, context.liveTriangleCount - triBefore);
  } else {
    let objCount = 0;
    let bglCount = 0;
    for (let i = 0; i < group.memberStates.length; i++) {
      const ms = group.memberStates[i] as TrackedMeshState;
      bglCount += ms.rows.length;
      objCount += ms.instancedBatchCount ?? ms.rows.length;
    }
    group.objectCount = objCount;
    group.live4BglCount = bglCount;
    group.triangleCount = 0;
  }
  group.built = true;
  group.lastEpoch = epoch;
  group.lastVisible = true;
  group.capturedVersion = group.meta.version;
  group.capturedParentWorldVer = parentWorldVer;
  group.capturedSyncLayerMask = context.activeSyncLayerMask;
  group.meta.dirty = false;
  group.auditFingerprint =
    getStaticAuditMode() !== 'off'
      ? computeStaticSubtreeAuditFingerprint(
          group.root,
          group.dynamicMaterials.length > 0
            ? (mat: Material): boolean => {
                const dyn = group.dynamicMaterials;
                for (let i = 0; i < dyn.length; i++) {
                  if (dyn[i]?.material === mat) return true;
                }
                return false;
              }
            : undefined,
        )
      : undefined;
}

export interface StaticAuditProgress {
  cursor: number;
  checked: number;
  seen: number;
}

export function auditStaticGroupIfNeeded(
  group: StaticGroupState,
  progress: StaticAuditProgress,
): void {
  const mode = getStaticAuditMode();
  if (mode === 'off') return;
  const isDynamicMat =
    group.dynamicMaterials.length > 0
      ? (mat: Material): boolean => {
          const dyn = group.dynamicMaterials;
          for (let i = 0; i < dyn.length; i++) {
            if (dyn[i]?.material === mat) return true;
          }
          return false;
        }
      : undefined;
  if (group.auditFingerprint === undefined) {
    group.auditFingerprint = computeStaticSubtreeAuditFingerprint(group.root, isDynamicMat);
    return;
  }
  if (mode === 'sample') {
    const idx = progress.seen++;
    if (idx < progress.cursor || progress.checked >= getStaticAuditSampleBudget()) {
      return;
    }
    progress.checked += 1;
  }
  const detail = checkStaticSubtreeAuditFingerprint(
    group.root,
    group.auditFingerprint,
    isDynamicMat,
  );
  if (detail !== undefined) {
    reportStaticAuditViolation(detail);
    return;
  }
  const objRefs = group.auditObjectRefs;
  for (let i = 0; i < objRefs.length; i++) {
    const ref = objRefs[i] as StaticGroupAuditObjectRef;
    const cur = readObjectRefScalar(ref.obj, ref.prop);
    if (cur !== ref.value) {
      const name = group.root.name || `obj#${group.root.id}`;
      reportStaticAuditViolation(
        `frozen subtree "${name}" mutated objectRef "${ref.prop}" (${ref.value} -> ${cur}) without markStaticDirty()`,
      );
      return;
    }
  }
}

function hasCurrentFoldedStaticChildren(group: StaticGroupState): boolean {
  return group.foldedChildMetas.every(
    ({ meta, capturedVersion }) => meta.version === capturedVersion,
  );
}

export function canReuseStaticSubtree(
  group: StaticGroupState,
  parentWorldVer: number,
  fused: boolean,
  activeSyncLayerMask: number,
  preserveOpaqueAlpha: boolean,
): boolean {
  return (
    group.built &&
    !group.meta.dirty &&
    group.capturedVersion === group.meta.version &&
    (!fused || group.capturedParentWorldVer === parentWorldVer) &&
    (!group.hasAlphaReducingBlend || group.preserveOpaqueAlpha === preserveOpaqueAlpha) &&
    (activeSyncLayerMask & ~group.capturedSyncLayerMask) === 0 &&
    hasCurrentFoldedStaticChildren(group)
  );
}

export function isStaticGroupOutsideView(
  group: StaticGroupState,
  shadowEnabled: boolean,
  planes: Float64Array,
): boolean {
  return (
    group.allFrustumCulled &&
    group.hasBounds &&
    group.dynamicNodes.length === 0 &&
    (!group.castsShadow || !shadowEnabled) &&
    !worldSphereIntersectsFrustum(
      group.worldSphereX,
      group.worldSphereY,
      group.worldSphereZ,
      group.worldSphereR,
      planes,
    )
  );
}

function revalidateStaticGroupMaterial(
  assets: ThreeDirectAssetCache,
  ref: StaticGroupDynamicMatRef,
): boolean {
  const nextEntry = assets.validateCachedMaterialEntry(
    ref.matEntry,
    ref.material,
    ref.skinned,
    'triangle-list',
    ref.geometry,
    ref.mirrored,
    ref.cullOverride,
    ref.state.lastMeshEntry,
  );
  if (nextEntry === undefined || nextEntry.materialId !== ref.matEntry.materialId) return false;
  ref.matEntry = nextEntry;
  return true;
}

export function refreshStaticGroupMaterials(
  group: StaticGroupState,
  assets: ThreeDirectAssetCache,
  epoch: number,
): boolean {
  if (!refreshStaticGroupTextures(group, assets, epoch)) return false;
  const externalVersion = assets.externalTextureVersion;
  for (const ref of group.dynamicMaterials) {
    if (
      ref.matEntry.lastCheckedEpoch === epoch &&
      ref.matEntry.lastExternalTexVer === externalVersion
    )
      continue;
    if (ref.tier === 2 && assets.refreshUniformOnlyStaticMaterial(ref.matEntry, ref.material))
      continue;
    if (!revalidateStaticGroupMaterial(assets, ref)) return false;
  }
  return true;
}

function refreshStaticGroupTextures(
  group: StaticGroupState,
  assets: ThreeDirectAssetCache,
  epoch: number,
): boolean {
  const externalVersion = assets.externalTextureVersion;
  for (const monitored of group.monitoredTextures) {
    const version = monitored.tex.version;
    if (version === monitored.version) continue;
    const upload = assets.ensureTexture(monitored.tex);
    if (
      upload !== undefined &&
      upload.version === version &&
      upload.gpuGeneration === monitored.gpuGen
    ) {
      monitored.version = version;
      continue;
    }
    const ref = monitored.dm;
    if (
      ref.matEntry.lastCheckedEpoch !== epoch ||
      ref.matEntry.lastExternalTexVer !== externalVersion
    ) {
      if (!revalidateStaticGroupMaterial(assets, ref)) return false;
    }
    if (upload?.version === version) {
      monitored.version = version;
      monitored.gpuGen = upload.gpuGeneration;
    }
  }
  return true;
}
