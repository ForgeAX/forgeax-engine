import type {
  KernelSceneMatrixSlot,
  KernelStandardLightInput,
  KernelTransformSlabSlot,
  KernelUniformFallbackDraw,
  MaterialId,
  MeshId,
  SceneInstanceParams,
} from '@forgeax/engine-render-kernel';
import type {
  BufferGeometry,
  InstancedMesh,
  Material,
  Mesh,
  Object3D,
  Texture,
} from 'three/src/Three.Core.js';
import type { DirectMaterialEntry, DirectMeshEntry } from './direct-asset-cache';
import type { DirectShadowLightLike, extractDirectLighting } from './direct-camera-env';
import type { DirectReflectorBaseLike } from './direct-node-surface';
import type { StaticObjectMeta, StaticSubtreeAuditFingerprint } from './direct-static-contract';

export interface TrackedRow extends Omit<KernelSceneMatrixSlot<Float64Array>, 'world'> {
  world: Float32Array | Float64Array;
  slabSlot?: KernelTransformSlabSlot | undefined;
  slabOwner?: Object3D | undefined;
  meshId: MeshId;
  submeshStart: number;
  materialId: MaterialId;
  layerMask: number;
  objFlags: number;
  queue: number;
  skinSlot: number;
  doubleSidePass?: 0 | 1 | 2 | undefined;
  transmissionBack?: boolean | undefined;
  isTransmission?: boolean | undefined;
  readonly entityOrder: number;
  localBoundsMin: readonly [number, number, number];
  localBoundsMax: readonly [number, number, number];
}

export interface TrackedMeshState {
  readonly threeId: number;
  sourceObject: Object3D;
  lastEpoch: number;
  hiddenFrames: number;
  rows: TrackedRow[];
  params?: SceneInstanceParams;
  paramsEpoch?: number;
  instances?: {
    readonly parentMatrix: Float64Array;
    matrix: InstancedMesh['instanceMatrix'];
    color: InstancedMesh['instanceColor'];
    matrixVersion: number;
    colorVersion: number;
  };
  instancedBatchCount?: number | undefined;
  instancedBatchFlags?: number | undefined;
  lastGeometry: BufferGeometry | undefined;
  lastMeshEntry: DirectMeshEntry | undefined;
  velocityMeshRec?: DirectMeshEntry['record'] | undefined;
  lastUvChannel?: number | undefined;
  lastSkinned?: boolean | undefined;
  lastMaterial: unknown;
  lastMatEntry: DirectMaterialEntry | undefined;
  lastMirrored?: boolean | undefined;
  lastMixedParity?: boolean | undefined;
  lastInstanceParityMatrix?: InstancedMesh['instanceMatrix'] | undefined;
  lastInstanceParityVersion?: number | undefined;
  lastInstanceParityCount?: number | undefined;
  lastInstanceParity?: 0 | 1 | 2 | undefined;
  lastSyncedWorldVer?: number | undefined;
  lastReceiveShadow?: boolean | undefined;
  lastParamZ?: number | undefined;
  lastObjectRefVal?: number | undefined;
  renderOrder?: number | undefined;
  groupOrder?: number | undefined;
  lastTransparentEpoch?: number | undefined;
  staticGroup?: StaticGroupState | undefined;
}

export interface StaticGroupDynamicMatRef {
  readonly state: TrackedMeshState;
  readonly material: Material;
  readonly geometry: BufferGeometry | undefined;
  readonly skinned: boolean;
  readonly mirrored: boolean;
  readonly cullOverride: 'back' | 'front' | undefined;
  readonly tier: 1 | 2 | 3;
  matEntry: DirectMaterialEntry;
}

export interface StaticGroupMonitoredTexRef {
  readonly tex: Texture;
  version: number;
  gpuGen: number;
  readonly dm: StaticGroupDynamicMatRef;
}

export interface StaticGroupAuditObjectRef {
  readonly obj: Object3D;
  readonly prop: string;
  readonly value: number | undefined;
}

export interface StaticGroupRowVisibilitySnapshot {
  readonly row: TrackedRow;
  readonly objFlags: number;
  readonly layerMask: number;
  readonly isBulkBatch: boolean;
}

export interface StaticGroupFoldedChildMeta {
  readonly meta: StaticObjectMeta;
  readonly capturedVersion: number;
}

export interface StaticGroupState {
  readonly root: Object3D;
  readonly meta: StaticObjectMeta;
  built: boolean;
  lastEpoch: number;
  lastVisible: boolean;
  capturedVersion: number;
  capturedParentWorldVer: number;
  capturedSyncLayerMask: number;
  memberStates: TrackedMeshState[];
  memberRowSnapshots: StaticGroupRowVisibilitySnapshot[];
  dynamicMaterials: StaticGroupDynamicMatRef[];
  monitoredTextures: StaticGroupMonitoredTexRef[];
  dynamicNodes: Object3D[];
  transparentMemberStates: TrackedMeshState[];
  foldedChildMetas: StaticGroupFoldedChildMeta[];
  auditObjectRefs: StaticGroupAuditObjectRef[];
  worldSphereX: number;
  worldSphereY: number;
  worldSphereZ: number;
  worldSphereR: number;
  hasBounds: boolean;
  allFrustumCulled: boolean;
  castsShadow: boolean;
  hasTransparent: boolean;
  hasUnfoggedOpaque: boolean;
  hasCustomBlend: boolean;
  hasAlphaReducingBlend: boolean;
  preserveOpaqueAlpha: boolean;
  frameStencilRef: number | undefined;
  reflectors: { readonly reflector: DirectReflectorBaseLike; readonly material: Material }[];
  objectCount: number;
  live4BglCount: number;
  triangleCount: number;
  auditFingerprint: StaticSubtreeAuditFingerprint | undefined;
}

export interface BatchedMeshInternal extends Mesh {
  /** @internal */
  readonly _geometryInfo?: readonly {
    readonly active?: boolean;
    readonly start: number;
    readonly count: number;
  }[];
  /** @internal */
  readonly _instanceInfo?: readonly {
    readonly active: boolean;
    readonly visible: boolean;
    readonly geometryIndex: number;
  }[];
  /** @internal */
  readonly _matricesTexture?: { readonly image?: { readonly data?: ArrayLike<number> } } | null;
  /** @internal */
  readonly _colorsTexture?: { readonly image?: { readonly data?: ArrayLike<number> } } | null;
}

export interface DirectSceneSyncOutput {
  readonly hasTransparent: boolean;
  readonly hasUnfoggedOpaque: boolean;
  readonly hasCustomBlend?: boolean | undefined;
  readonly hasAlphaReducingBlend?: boolean | undefined;
  readonly transparentQueueCount?: number | undefined;
  readonly hasTransmission?: boolean | undefined;
  readonly transmissionPreEnd?: number | undefined;
  readonly transmissionBackEnd?: number | undefined;
  readonly skinnedObjectCount: number;
  readonly shadowCastersRevision: number;
  readonly skipShadowRender: boolean;
  readonly pendingShadowLights: readonly DirectShadowLightLike[];
  readonly skipScene4BglDraw: boolean;
  readonly overrideMode?: 'normal' | 'depth' | undefined;
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  readonly clippingPlane1?: readonly [number, number, number, number] | undefined;
  readonly clipIntersection?: boolean | undefined;
  readonly stencilRef?: number | undefined;
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight: ReturnType<typeof extractDirectLighting>['skylight'];
  readonly primaryShadowLight?: ReturnType<typeof extractDirectLighting>['primaryShadowLight'];
  readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
  readonly stats: {
    readonly objectCount: number;
    readonly triangleCount: number;
    readonly upserts: number;
    readonly dirtyTransforms: number;
    readonly removed: number;
    readonly sceneRevision: number;
  };
}
export interface FastObject3D extends Object3D {
  isScene?: boolean;
  isMesh?: boolean;
  isInstancedMesh?: boolean;
  isBatchedMesh?: boolean;
  isSkinnedMesh?: boolean;
  isPoints?: boolean;
  isLine?: boolean;
  isLineSegments?: boolean;
  isLineLoop?: boolean;
  isSprite?: boolean;
  isLight?: boolean;
  isClippingGroup?: boolean;
  enabled?: boolean;
  clippingPlanes?: readonly {
    readonly normal: { readonly x: number; readonly y: number; readonly z: number };
    readonly constant: number;
  }[];
  geometry?: BufferGeometry;
  material?: Material | Material[];
}
