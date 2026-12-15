import type { KernelPrimitiveTopology } from '@forgeax/engine-render-kernel';
import type { Material } from 'three/src/Three.Core.js';
import type { DirectMaterialEntry } from './direct-material-packing';
import {
  type DirectNodeSurfacePlan,
  FLAT_DYN_AUX_READERS,
  FLAT_DYN_AUX_TEX_ONLY,
  findDirectNodeSurfaceTextureRefMismatch,
  hasAuthoredSurfaceNodes,
  pollTrackedUniformNode,
  surfaceRootsMatchSnapshot,
} from './direct-node-surface';

export function tslMaterialRootsMatch(
  existing: DirectMaterialEntry,
  material: Material,
  primitiveTopology: KernelPrimitiveTopology,
): boolean {
  const plan = existing.tslPlan;
  if (plan !== undefined) return surfaceRootsMatchSnapshot(material, plan.rootsSnapshot);
  if (primitiveTopology !== 'triangle-list' || !hasAuthoredSurfaceNodes(material)) return true;
  const snapshot = existing.tslFailedRootsSnapshot;
  return snapshot !== undefined && surfaceRootsMatchSnapshot(material, snapshot);
}

export function collectTslContractChanges(
  existing: DirectMaterialEntry,
  material: Material,
  primitiveTopology: KernelPrimitiveTopology,
  reasons: string[],
): void {
  const plan = existing.tslPlan;
  if (!tslMaterialRootsMatch(existing, material, primitiveTopology)) {
    reasons.push(
      plan === undefined ? 'TSL surface node authored/changed' : 'TSL surface root node changed',
    );
    return;
  }
  if (plan !== undefined && existing.tslTexRefs !== undefined) {
    const texMismatch = findDirectNodeSurfaceTextureRefMismatch(
      plan,
      material,
      existing.tslTexRefs,
    );
    if (texMismatch !== undefined) reasons.push(texMismatch);
  }
}

export function needsTslReuseCheck(
  existing: DirectMaterialEntry,
  tslPlan: DirectNodeSurfacePlan,
): boolean {
  const flat = tslPlan.flatUniformPlan;
  const flatMask = flat?.dynamicKindMask;
  const effectiveMask =
    flatMask === undefined
      ? -1
      : existing.tslAuxTexDefaultOnly === true
        ? flatMask & ~(FLAT_DYN_AUX_READERS | FLAT_DYN_AUX_TEX_ONLY)
        : flatMask;
  return effectiveMask !== 0 || tslPlanNeedsLiveResources(tslPlan);
}

function tslPlanNeedsLiveResources(plan: DirectNodeSurfacePlan): boolean {
  return (
    plan.usesViewportDepth === true ||
    plan.usesViewportColor === true ||
    plan.lightsOverrideExtraSlot !== undefined ||
    plan.reflectors.length > 0 ||
    plan.storageBindings.length > 0 ||
    plan.customInstAttrBinding !== undefined ||
    plan.customVertAttrBinding !== undefined
  );
}

export function classifyStaticTslPlan(plan: DirectNodeSurfacePlan): 1 | 2 | 3 {
  if (tslPlanNeedsLiveResources(plan)) return 3;
  const flat = plan.flatUniformPlan;
  if (flat === undefined || flat.updateNodes.length > 0) return 3;
  if (flat.dynamicReaders !== undefined) return flat.dynamicReaders.length > 0 ? 2 : 1;
  for (const reader of flat.readers) {
    const kind = reader?.source.kind;
    if (
      kind === 'uniform-node' ||
      kind === 'frame-time' ||
      kind === 'camera-matrix' ||
      kind === 'object-ref'
    ) {
      return 2;
    }
  }
  return 1;
}

export function pollMaterialUniformChanges(existing: DirectMaterialEntry, epoch: number): boolean {
  let uniformChanged = false;
  const tracked = existing.trackedUniformNodes;
  if (tracked !== undefined) {
    const syncEpoch = existing.lastTslUniformSyncEpoch ?? -1;
    for (let i = 0; i < tracked.length; i++) {
      const tn = tracked[i];
      if (tn === undefined) continue;
      if (tn.lastPolledEpoch !== epoch) {
        pollTrackedUniformNode(tn, epoch);
      }
      if (tn.lastChangedEpoch > syncEpoch) {
        uniformChanged = true;
      }
    }
  }
  return uniformChanged;
}
