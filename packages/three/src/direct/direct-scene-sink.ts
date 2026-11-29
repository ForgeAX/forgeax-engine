// Direct O(dirty) Three.js scene walker writing binary FXK1 SceneDelta straight into RenderKernel.
// Zero ECS World, zero intermediate entity mirror, automatic GPU instancing for THREE.InstancedMesh,
// GPU skinning for THREE.SkinnedMesh, and WebGL2 uniform fallback support.

import {
  DELTA_FLAG_BASELINE,
  type KernelError,
  type KernelPrimitiveTopology,
  type KernelStandardLightInput,
  type KernelStandardSceneRenderer,
  type KernelUniformFallbackDraw,
  LIGHT_KIND_DIRECTIONAL,
  LIGHT_KIND_POINT,
  LIGHT_KIND_SPOT,
  type LightId,
  type LightInput,
  type MaterialId,
  type MeshId,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_RECEIVE_SHADOW,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  ok,
  type RenderKernelExecutionTarget,
  type RenderObjectId,
  type Result,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  AdditiveBlending,
  type BufferGeometry,
  CustomBlending,
  type InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  MeshDepthMaterial,
  MeshNormalMaterial,
  MultiplyBlending,
  type Object3D,
  Scene,
  type SkinnedMesh,
  type Sprite,
  SubtractiveBlending,
} from 'three/src/Three.Core.js';
import { isGlslMaterial } from '../glsl-materials';
import type {
  DirectMaterialEntry,
  DirectMeshEntry,
  ThreeDirectAssetCache,
} from './direct-asset-cache';
import {
  type CollectedThreeLights,
  classifyThreeLight,
  createCollectedThreeLights,
  extractDirectLighting,
  resetCollectedThreeLights,
} from './direct-camera-env';
import { DirectTransformCache } from './direct-transform-cache';

interface FastObject3D extends Object3D {
  isMesh?: boolean;
  isInstancedMesh?: boolean;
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

export interface DirectGlslDrawCandidate {
  readonly mesh: Object3D;
  readonly geometry: BufferGeometry;
  readonly material: Material;
  readonly meshEntry: DirectMeshEntry;
  readonly submeshIndex: number;
  readonly worldMatrix: ArrayLike<number>;
  readonly transparent: boolean;
}

const MAX_DENSE_OBJECT_ID = 262_144;

interface TrackedRow {
  readonly objectId: RenderObjectId;
  readonly matSlot: number;
  meshId: MeshId;
  submeshIndex: number;
  materialId: MaterialId;
  layerMask: number;
  flags: number;
  queue: number;
  skinSlot: number;
}

interface TrackedMeshState {
  readonly threeId: number;
  lastEpoch: number;
  inLiveList: boolean;
  rows: TrackedRow[];
  instanceMatrixVersion: number;
  instanceColorVersion: number;
  instMeshId: number;
  instMatId: number;
  instLayerMask: number;
  instFlags: number;
  instQueue: number;
  lastGeometry: BufferGeometry | undefined;
  lastMeshEntry: DirectMeshEntry | undefined;
  lastMaterial: unknown;
  lastMatEntry: DirectMaterialEntry | undefined;
  readonly parentMatrix: Float64Array;
}

export interface DirectSceneSyncOutput {
  readonly hasTransparent: boolean;
  readonly skinnedObjectCount: number;
  readonly shadowCastersRevision: number;
  readonly skipScene4BglDraw: boolean;
  readonly overrideMode?: 'normal' | 'depth' | undefined;
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  readonly customGlslDraws: readonly DirectGlslDrawCandidate[];
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight: ReturnType<typeof extractDirectLighting>['skylight'];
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

function matsDiffer16At(buf: Float64Array, off: number, b: ArrayLike<number>): boolean {
  return (
    buf[off + 12] !== b[12] ||
    buf[off + 13] !== b[13] ||
    buf[off + 14] !== b[14] ||
    buf[off] !== b[0] ||
    buf[off + 5] !== b[5] ||
    buf[off + 10] !== b[10] ||
    buf[off + 1] !== b[1] ||
    buf[off + 2] !== b[2] ||
    buf[off + 3] !== b[3] ||
    buf[off + 4] !== b[4] ||
    buf[off + 6] !== b[6] ||
    buf[off + 7] !== b[7] ||
    buf[off + 8] !== b[8] ||
    buf[off + 9] !== b[9] ||
    buf[off + 11] !== b[11] ||
    buf[off + 15] !== b[15]
  );
}

function copyMat16At(buf: Float64Array, off: number, src: ArrayLike<number>): void {
  buf[off] = src[0] as number;
  buf[off + 1] = src[1] as number;
  buf[off + 2] = src[2] as number;
  buf[off + 3] = src[3] as number;
  buf[off + 4] = src[4] as number;
  buf[off + 5] = src[5] as number;
  buf[off + 6] = src[6] as number;
  buf[off + 7] = src[7] as number;
  buf[off + 8] = src[8] as number;
  buf[off + 9] = src[9] as number;
  buf[off + 10] = src[10] as number;
  buf[off + 11] = src[11] as number;
  buf[off + 12] = src[12] as number;
  buf[off + 13] = src[13] as number;
  buf[off + 14] = src[14] as number;
  buf[off + 15] = src[15] as number;
}

function matsDiffer16(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  return (
    a[12] !== b[12] ||
    a[13] !== b[13] ||
    a[14] !== b[14] ||
    a[0] !== b[0] ||
    a[5] !== b[5] ||
    a[10] !== b[10] ||
    a[1] !== b[1] ||
    a[2] !== b[2] ||
    a[3] !== b[3] ||
    a[4] !== b[4] ||
    a[6] !== b[6] ||
    a[7] !== b[7] ||
    a[8] !== b[8] ||
    a[9] !== b[9] ||
    a[11] !== b[11] ||
    a[15] !== b[15]
  );
}

function copyMat16(dst: Float64Array | Float32Array, src: ArrayLike<number>): void {
  dst[0] = src[0] as number;
  dst[1] = src[1] as number;
  dst[2] = src[2] as number;
  dst[3] = src[3] as number;
  dst[4] = src[4] as number;
  dst[5] = src[5] as number;
  dst[6] = src[6] as number;
  dst[7] = src[7] as number;
  dst[8] = src[8] as number;
  dst[9] = src[9] as number;
  dst[10] = src[10] as number;
  dst[11] = src[11] as number;
  dst[12] = src[12] as number;
  dst[13] = src[13] as number;
  dst[14] = src[14] as number;
  dst[15] = src[15] as number;
}

function multiplyMat4Into(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  bOffset: number,
  out: Float64Array | Float32Array,
): void {
  const a11 = a[0] as number;
  const a12 = a[4] as number;
  const a13 = a[8] as number;
  const a14 = a[12] as number;
  const a21 = a[1] as number;
  const a22 = a[5] as number;
  const a23 = a[9] as number;
  const a24 = a[13] as number;
  const a31 = a[2] as number;
  const a32 = a[6] as number;
  const a33 = a[10] as number;
  const a34 = a[14] as number;
  const a41 = a[3] as number;
  const a42 = a[7] as number;
  const a43 = a[11] as number;
  const a44 = a[15] as number;

  const b11 = b[bOffset] as number;
  const b12 = b[bOffset + 4] as number;
  const b13 = b[bOffset + 8] as number;
  const b14 = b[bOffset + 12] as number;
  const b21 = b[bOffset + 1] as number;
  const b22 = b[bOffset + 5] as number;
  const b23 = b[bOffset + 9] as number;
  const b24 = b[bOffset + 13] as number;
  const b31 = b[bOffset + 2] as number;
  const b32 = b[bOffset + 6] as number;
  const b33 = b[bOffset + 10] as number;
  const b34 = b[bOffset + 14] as number;
  const b41 = b[bOffset + 3] as number;
  const b42 = b[bOffset + 7] as number;
  const b43 = b[bOffset + 11] as number;
  const b44 = b[bOffset + 15] as number;

  out[0] = a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41;
  out[4] = a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42;
  out[8] = a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43;
  out[12] = a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44;

  out[1] = a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41;
  out[5] = a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42;
  out[9] = a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43;
  out[13] = a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44;

  out[2] = a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41;
  out[6] = a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42;
  out[10] = a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43;
  out[14] = a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44;

  out[3] = a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41;
  out[7] = a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42;
  out[11] = a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43;
  out[15] = a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44;
}

function encodeLightsForDeltaInto(
  lights: readonly KernelStandardLightInput[],
  out: LightInput[],
): LightInput[] {
  out.length = lights.length;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i] as KernelStandardLightInput;
    out[i] = {
      lightId: l.id as LightId,
      kind:
        l.kind === 'directional'
          ? LIGHT_KIND_DIRECTIONAL
          : l.kind === 'point'
            ? LIGHT_KIND_POINT
            : LIGHT_KIND_SPOT,
      position: l.position ?? [0, 0, 0],
      direction: l.direction ?? [0, -1, 0],
      color: l.color,
      intensity: l.intensity,
      range: l.range ?? 1e9,
      outerConeCos: l.outerConeCos ?? 0.5,
      castShadow: l.castShadow === true,
      cascadeCount: l.cascadeCount ?? 1,
      layerMask: 0xffff_ffff,
    };
  }
  return out;
}

function rowMetadataMatches(
  row: TrackedRow,
  meshId: MeshId,
  submeshIndex: number,
  materialId: MaterialId,
  layerMask: number,
  flags: number,
  queue: number,
  skinSlot: number,
): boolean {
  return (
    row.meshId === meshId &&
    row.submeshIndex === submeshIndex &&
    row.materialId === materialId &&
    row.layerMask === layerMask &&
    row.flags === flags &&
    row.queue === queue &&
    row.skinSlot === skinSlot
  );
}

function instancedMetaMatches(
  state: TrackedMeshState,
  count: number,
  meshId: MeshId,
  matId: MaterialId,
  layerMask: number,
  flags: number,
  queue: number,
): boolean {
  return (
    state.rows.length === count &&
    state.instMeshId === meshId &&
    state.instMatId === matId &&
    state.instLayerMask === layerMask &&
    state.instFlags === flags &&
    state.instQueue === queue
  );
}

function computeMeshFlags(obj: Object3D, mat: DirectMaterialEntry): number {
  return (
    OBJ_FLAG_VISIBLE |
    (obj.castShadow ? OBJ_FLAG_CAST_SHADOW : 0) |
    (obj.receiveShadow ? OBJ_FLAG_RECEIVE_SHADOW : 0) |
    (obj.frustumCulled ? OBJ_FLAG_FRUSTUM_CULLED : 0) |
    (mat.transparent ? OBJ_FLAG_TRANSPARENT : 0) |
    (mat.masked ? OBJ_FLAG_MASKED : 0)
  );
}

const LIGHT_SNAPSHOT_STRIDE = 14;

function lightKindCode(kind: KernelStandardLightInput['kind']): number {
  if (kind === 'directional') return 0;
  if (kind === 'point') return 1;
  return 2;
}

function writeLightSnapshot(lights: readonly KernelStandardLightInput[], buf: Float64Array): void {
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i] as KernelStandardLightInput;
    const o = i * LIGHT_SNAPSHOT_STRIDE;
    buf[o] = l.id;
    buf[o + 1] = lightKindCode(l.kind);
    buf[o + 2] = l.color[0];
    buf[o + 3] = l.color[1];
    buf[o + 4] = l.color[2];
    buf[o + 5] = l.intensity;
    buf[o + 6] = l.castShadow === true ? 1 : 0;
    buf[o + 7] = l.range ?? 0;
    buf[o + 8] = l.outerConeCos ?? 0;
    buf[o + 9] = l.position?.[0] ?? 0;
    buf[o + 10] = l.position?.[1] ?? 0;
    buf[o + 11] = l.position?.[2] ?? 0;
    buf[o + 12] = l.direction?.[0] ?? 0;
    buf[o + 13] = (l.direction?.[1] ?? 0) * 1024 + (l.direction?.[2] ?? 0);
  }
}

function singleLightPoseMatches(
  l: KernelStandardLightInput,
  buf: Float64Array,
  o: number,
): boolean {
  const p = l.position;
  const d = l.direction;
  return (
    buf[o + 7] === (l.range ?? 0) &&
    buf[o + 8] === (l.outerConeCos ?? 0) &&
    buf[o + 9] === (p !== undefined ? p[0] : 0) &&
    buf[o + 10] === (p !== undefined ? p[1] : 0) &&
    buf[o + 11] === (p !== undefined ? p[2] : 0) &&
    buf[o + 12] === (d !== undefined ? d[0] : 0) &&
    buf[o + 13] === (d !== undefined ? d[1] * 1024 + d[2] : 0)
  );
}

function singleLightMatchesSnapshot(
  l: KernelStandardLightInput,
  buf: Float64Array,
  o: number,
): boolean {
  if (
    buf[o] !== l.id ||
    buf[o + 1] !== lightKindCode(l.kind) ||
    buf[o + 2] !== l.color[0] ||
    buf[o + 3] !== l.color[1] ||
    buf[o + 4] !== l.color[2] ||
    buf[o + 5] !== l.intensity ||
    buf[o + 6] !== (l.castShadow === true ? 1 : 0)
  ) {
    return false;
  }
  return singleLightPoseMatches(l, buf, o);
}

function lightsMatchSnapshot(
  lights: readonly KernelStandardLightInput[],
  prevCount: number,
  buf: Float64Array,
): boolean {
  if (lights.length !== prevCount) return false;
  for (let i = 0; i < lights.length; i++) {
    if (
      !singleLightMatchesSnapshot(
        lights[i] as KernelStandardLightInput,
        buf,
        i * LIGHT_SNAPSHOT_STRIDE,
      )
    ) {
      return false;
    }
  }
  return true;
}

function buildSpriteBillboardMatrix(
  spriteWorld: ArrayLike<number>,
  cameraWorld: ArrayLike<number> | undefined,
  rotation: number,
  centerX: number,
  centerY: number,
  out: Float64Array,
): void {
  const sx = Math.hypot(
    spriteWorld[0] as number,
    spriteWorld[1] as number,
    spriteWorld[2] as number,
  );
  const sy = Math.hypot(
    spriteWorld[4] as number,
    spriteWorld[5] as number,
    spriteWorld[6] as number,
  );
  const rx0 = cameraWorld !== undefined ? (cameraWorld[0] as number) : 1;
  const rx1 = cameraWorld !== undefined ? (cameraWorld[1] as number) : 0;
  const rx2 = cameraWorld !== undefined ? (cameraWorld[2] as number) : 0;
  const rLen = Math.hypot(rx0, rx1, rx2) || 1;
  const ux0 = cameraWorld !== undefined ? (cameraWorld[4] as number) : 0;
  const ux1 = cameraWorld !== undefined ? (cameraWorld[5] as number) : 1;
  const ux2 = cameraWorld !== undefined ? (cameraWorld[6] as number) : 0;
  const uLen = Math.hypot(ux0, ux1, ux2) || 1;
  const fx0 = cameraWorld !== undefined ? (cameraWorld[8] as number) : 0;
  const fx1 = cameraWorld !== undefined ? (cameraWorld[9] as number) : 0;
  const fx2 = cameraWorld !== undefined ? (cameraWorld[10] as number) : 1;
  const fLen = Math.hypot(fx0, fx1, fx2) || 1;

  const rnx = rx0 / rLen;
  const rny = rx1 / rLen;
  const rnz = rx2 / rLen;
  const unx = ux0 / uLen;
  const uny = ux1 / uLen;
  const unz = ux2 / uLen;
  const cos = rotation === 0 ? 1 : Math.cos(rotation);
  const sin = rotation === 0 ? 0 : Math.sin(rotation);

  const ax = (rnx * cos + unx * sin) * sx;
  const ay = (rny * cos + uny * sin) * sx;
  const az = (rnz * cos + unz * sin) * sx;
  const bx = (-rnx * sin + unx * cos) * sy;
  const by = (-rny * sin + uny * cos) * sy;
  const bz = (-rnz * sin + unz * cos) * sy;
  const ox = (0.5 - centerX) * ax + (0.5 - centerY) * bx;
  const oy = (0.5 - centerX) * ay + (0.5 - centerY) * by;
  const oz = (0.5 - centerX) * az + (0.5 - centerY) * bz;

  out[0] = ax;
  out[1] = ay;
  out[2] = az;
  out[3] = 0;
  out[4] = bx;
  out[5] = by;
  out[6] = bz;
  out[7] = 0;
  out[8] = fx0 / fLen;
  out[9] = fx1 / fLen;
  out[10] = fx2 / fLen;
  out[11] = 0;
  out[12] = (spriteWorld[12] as number) + ox;
  out[13] = (spriteWorld[13] as number) + oy;
  out[14] = (spriteWorld[14] as number) + oz;
  out[15] = 1;
}

const tempBindMat = new Matrix4();

export class ThreeDirectSceneSink {
  private readonly kernel: RenderKernelExecutionTarget;
  private readonly renderer: KernelStandardSceneRenderer;
  private readonly assets: ThreeDirectAssetCache;
  private readonly transformCache = new DirectTransformCache();
  private readonly stateById: (TrackedMeshState | undefined)[] = [];
  private readonly overflowStates = new Map<number, TrackedMeshState>();
  private readonly liveStates: TrackedMeshState[] = [];
  private readonly deferredSkinnedMeshes: Mesh[] = [];
  private readonly customGlslDraws: DirectGlslDrawCandidate[] = [];
  private readonly lightInputsScratch: LightInput[] = [];
  private readonly collectedLights: CollectedThreeLights = createCollectedThreeLights();
  private lastLightsCount = -1;
  private lastLightsSnapshot = new Float64Array(16 * LIGHT_SNAPSHOT_STRIDE);

  // Contiguous flat row matrix pool (eliminates 15k scattered Float64Array heap allocations & cache misses)
  private rowMatrices = new Float64Array(1024 * 16);
  private rowMatrixCapacity = 1024;
  private nextMatSlot = 0;
  private readonly freeMatSlots: number[] = [];

  // Persistent reusable scratch arrays (zero per-frame heap churn in steady state)
  private readonly upserts: UpsertObjectInput[] = [];
  private readonly removed: RenderObjectId[] = [];
  private readonly fallbackDraws: KernelUniformFallbackDraw[] = [];
  private dirtyTransformIds = new Uint32Array(256);
  private dirtyTransformMats = new Float32Array(256 * 16);
  private dirtyTransformCount = 0;
  private dirtyParamIds = new Uint32Array(256);
  private dirtyParamFloats = new Float32Array(256 * 8);
  private dirtyParamCount = 0;
  private readonly instanceMatScratch = new Float64Array(16);
  private readonly spriteMatScratch = new Float64Array(16);
  private frameSkinJoints = new Float32Array(256 * 16);

  private nextObjectId = 1;
  private frameEpoch = 0;
  private sceneRevision = 0;
  private shadowCastersRevision = 0;
  private activeCameraMatrixWorld: ArrayLike<number> | undefined;
  private activeOverrideMaterial: Material | null = null;
  private activeOverrideMode: 'normal' | 'depth' | undefined;
  private activeClippingPlane: readonly [number, number, number, number] | undefined;
  private baselineCommitted = false;
  private hasTransparent = false;
  private skinnedObjectCount = 0;
  private nextSkinSlotOffset = 0;
  private liveObjectCount = 0;
  private liveTriangleCount = 0;
  private live4BglCount = 0;
  private retainedSceneRoot: Object3D | undefined;

  constructor(
    kernel: RenderKernelExecutionTarget,
    renderer: KernelStandardSceneRenderer,
    assets: ThreeDirectAssetCache,
  ) {
    this.kernel = kernel;
    this.renderer = renderer;
    this.assets = assets;
  }

  private allocMatSlot(): number {
    if (this.freeMatSlots.length > 0) {
      return this.freeMatSlots.pop() as number;
    }
    const slot = this.nextMatSlot++;
    if (slot >= this.rowMatrixCapacity) {
      const nextCap = this.rowMatrixCapacity * 2;
      const nextBuf = new Float64Array(nextCap * 16);
      nextBuf.set(this.rowMatrices);
      this.rowMatrices = nextBuf;
      this.rowMatrixCapacity = nextCap;
    }
    return slot;
  }

  private freeRow(row: TrackedRow): void {
    if ((row.flags & OBJ_FLAG_CAST_SHADOW) !== 0) {
      this.shadowCastersRevision += 1;
    }
    this.removed.push(row.objectId);
    this.freeMatSlots.push(row.matSlot);
  }

  private pushDirtyTransformFromSlot(objectId: RenderObjectId, matSlot: number): void {
    if (this.dirtyTransformCount >= this.dirtyTransformIds.length) {
      const cap = this.dirtyTransformIds.length * 2;
      const nextIds = new Uint32Array(cap);
      nextIds.set(this.dirtyTransformIds);
      this.dirtyTransformIds = nextIds;
      const nextMats = new Float32Array(cap * 16);
      nextMats.set(this.dirtyTransformMats);
      this.dirtyTransformMats = nextMats;
    }
    const idx = this.dirtyTransformCount++;
    this.dirtyTransformIds[idx] = objectId;
    const base = idx * 16;
    const srcOff = matSlot * 16;
    const src = this.rowMatrices;
    const dst = this.dirtyTransformMats;
    dst[base] = src[srcOff] as number;
    dst[base + 1] = src[srcOff + 1] as number;
    dst[base + 2] = src[srcOff + 2] as number;
    dst[base + 3] = src[srcOff + 3] as number;
    dst[base + 4] = src[srcOff + 4] as number;
    dst[base + 5] = src[srcOff + 5] as number;
    dst[base + 6] = src[srcOff + 6] as number;
    dst[base + 7] = src[srcOff + 7] as number;
    dst[base + 8] = src[srcOff + 8] as number;
    dst[base + 9] = src[srcOff + 9] as number;
    dst[base + 10] = src[srcOff + 10] as number;
    dst[base + 11] = src[srcOff + 11] as number;
    dst[base + 12] = src[srcOff + 12] as number;
    dst[base + 13] = src[srcOff + 13] as number;
    dst[base + 14] = src[srcOff + 14] as number;
    dst[base + 15] = src[srcOff + 15] as number;
  }

  private pushDirtyDrawParams(
    objectId: RenderObjectId,
    r: number,
    g: number,
    b: number,
    a: number,
    skinInLocalSpace: number,
    skinSlot: number,
  ): void {
    if (this.dirtyParamCount >= this.dirtyParamIds.length) {
      const cap = this.dirtyParamIds.length * 2;
      const nextIds = new Uint32Array(cap);
      nextIds.set(this.dirtyParamIds);
      this.dirtyParamIds = nextIds;
      const nextFloats = new Float32Array(cap * 8);
      nextFloats.set(this.dirtyParamFloats);
      this.dirtyParamFloats = nextFloats;
    }
    const idx = this.dirtyParamCount++;
    this.dirtyParamIds[idx] = objectId;
    const base = idx * 8;
    const dst = this.dirtyParamFloats;
    dst[base] = r;
    dst[base + 1] = g;
    dst[base + 2] = b;
    dst[base + 3] = a;
    dst[base + 4] = 0;
    dst[base + 5] = 0;
    dst[base + 6] = skinInLocalSpace;
    dst[base + 7] = skinSlot;
  }

  syncScene(
    scene: Object3D,
    options: {
      readonly shadowMapEnabled: boolean;
      readonly updateMatrices: boolean;
      readonly cameraMatrixWorld?: ArrayLike<number> | undefined;
    },
  ): Result<DirectSceneSyncOutput, KernelError> {
    const fuseMatrices =
      options.updateMatrices && (scene as FastObject3D).matrixWorldAutoUpdate !== false;

    this.frameEpoch += 1;
    this.assets.beginFrameEpoch();
    this.upserts.length = 0;
    this.removed.length = 0;
    this.fallbackDraws.length = 0;
    this.deferredSkinnedMeshes.length = 0;
    this.customGlslDraws.length = 0;
    this.dirtyTransformCount = 0;
    this.dirtyParamCount = 0;
    this.hasTransparent = false;
    this.skinnedObjectCount = 0;
    this.nextSkinSlotOffset = 0;
    this.liveObjectCount = 0;
    this.liveTriangleCount = 0;
    this.live4BglCount = 0;
    this.activeCameraMatrixWorld = options.cameraMatrixWorld;
    this.activeClippingPlane = undefined;

    const rawOverride = scene instanceof Scene ? scene.overrideMaterial : null;
    const overrideMode: 'normal' | 'depth' | undefined =
      rawOverride instanceof MeshNormalMaterial
        ? 'normal'
        : rawOverride instanceof MeshDepthMaterial
          ? 'depth'
          : undefined;
    this.activeOverrideMode = overrideMode;
    this.activeOverrideMaterial = overrideMode === undefined ? rawOverride : null;

    resetCollectedThreeLights(this.collectedLights);

    const supports4Bgl = this.renderer.supportsScene4Bgl;
    if (fuseMatrices) {
      this.walkObjectFused(scene, null, 0, supports4Bgl, this.assets.currentEpoch);
    } else {
      this.walkObject(scene, supports4Bgl, this.assets.currentEpoch);
    }

    // Sync deferred SkinnedMeshes AFTER the full scene walk so all sibling/descendant
    // bone world matrices are guaranteed up-to-date before skeleton.update().
    for (let i = 0; i < this.deferredSkinnedMeshes.length; i++) {
      this.syncMesh(this.deferredSkinnedMeshes[i] as Mesh, true);
    }

    // Auxiliary custom-GLSL-only scenes (such as EffectComposer's FullScreenQuad) produce
    // zero 4-BGL rows; skip despawning & committing so the main scene's retained GPU rows,
    // transform cache, and shadow cache survive intact across post-processing passes.
    const preserveRetainedScene =
      supports4Bgl &&
      this.live4BglCount === 0 &&
      this.retainedSceneRoot !== undefined &&
      scene !== this.retainedSceneRoot;

    if (fuseMatrices && !preserveRetainedScene) {
      this.transformCache.sweepUnvisited(this.frameEpoch);
    }

    const lighting = extractDirectLighting(this.collectedLights, options.shadowMapEnabled, scene);
    if (!preserveRetainedScene) {
      this.retainedSceneRoot = scene;
      this.despawnUnvisitedStates();
      if (supports4Bgl) {
        const commitErr = this.commitDeltaIfNeeded(lighting.lights);
        if (commitErr !== undefined) return commitErr;
      }
    }

    return ok({
      hasTransparent: this.hasTransparent,
      skinnedObjectCount: this.skinnedObjectCount,
      shadowCastersRevision: this.shadowCastersRevision,
      skipScene4BglDraw: preserveRetainedScene,
      ...(overrideMode === undefined ? {} : { overrideMode }),
      ...(this.activeClippingPlane === undefined
        ? {}
        : { clippingPlane: this.activeClippingPlane }),
      customGlslDraws: this.customGlslDraws,
      lights: lighting.lights,
      skylight: lighting.skylight,
      fallbackDraws: this.fallbackDraws,
      stats: {
        objectCount: this.liveObjectCount,
        triangleCount: this.liveTriangleCount,
        upserts: this.upserts.length,
        dirtyTransforms: this.dirtyTransformCount,
        removed: this.removed.length,
        sceneRevision: this.sceneRevision,
      },
    });
  }

  private hasPendingSceneDelta(lightsChanged: boolean): boolean {
    return (
      !this.baselineCommitted ||
      this.removed.length > 0 ||
      this.upserts.length > 0 ||
      this.dirtyTransformCount > 0 ||
      this.dirtyParamCount > 0 ||
      this.nextSkinSlotOffset > 0 ||
      lightsChanged
    );
  }

  private recordCommittedLights(lights: readonly KernelStandardLightInput[]): void {
    const needed = lights.length * LIGHT_SNAPSHOT_STRIDE;
    if (this.lastLightsSnapshot.length < needed) {
      this.lastLightsSnapshot = new Float64Array(
        Math.max(needed, this.lastLightsSnapshot.length * 2),
      );
    }
    writeLightSnapshot(lights, this.lastLightsSnapshot);
    this.lastLightsCount = lights.length;
  }

  private commitDeltaIfNeeded(
    lights: readonly KernelStandardLightInput[],
  ): Result<DirectSceneSyncOutput, KernelError> | undefined {
    if (!this.kernel.beginSceneDelta || !this.kernel.commitSceneDelta) return undefined;
    const lightsChanged =
      !this.baselineCommitted ||
      !lightsMatchSnapshot(lights, this.lastLightsCount, this.lastLightsSnapshot);
    if (!this.hasPendingSceneDelta(lightsChanged)) return undefined;

    const writer = this.kernel.beginSceneDelta();
    const prevRev = this.sceneRevision;
    this.sceneRevision += 1;
    writer.reset(
      1,
      this.sceneRevision,
      this.baselineCommitted ? prevRev : 0,
      this.baselineCommitted ? 0 : DELTA_FLAG_BASELINE,
    );
    if (this.removed.length > 0) writer.removeObjects(this.removed);
    if (this.upserts.length > 0) writer.upsertObjects(this.upserts);
    if (this.dirtyTransformCount > 0) {
      writer.setTransforms(
        this.dirtyTransformIds,
        this.dirtyTransformMats,
        this.dirtyTransformCount,
      );
    }
    if (this.dirtyParamCount > 0) {
      writer.setDrawParams(this.dirtyParamIds, this.dirtyParamFloats, this.dirtyParamCount);
    }
    if (this.nextSkinSlotOffset > 0) {
      writer.setSkinJoints(0, this.frameSkinJoints, this.nextSkinSlotOffset);
    }
    if (lightsChanged) {
      writer.setLights(encodeLightsForDeltaInto(lights, this.lightInputsScratch));
      this.recordCommittedLights(lights);
    }
    const commitRes = this.kernel.commitSceneDelta(writer);
    if (!commitRes.ok) return commitRes;
    this.baselineCommitted = true;
    return undefined;
  }

  private despawnUnvisitedStates(): void {
    const live = this.liveStates;
    const epoch = this.frameEpoch;
    let i = live.length;
    while (i > 0) {
      i -= 1;
      const state = live[i] as TrackedMeshState;
      if (state.lastEpoch !== epoch) {
        const rows = state.rows;
        for (let r = 0; r < rows.length; r++) {
          this.freeRow(rows[r] as TrackedRow);
        }
        rows.length = 0;
        state.inLiveList = false;
        const id = state.threeId;
        if (id >= 0 && id < MAX_DENSE_OBJECT_ID) {
          this.stateById[id] = undefined;
        } else {
          this.overflowStates.delete(id);
        }
        const lastIdx = live.length - 1;
        if (i !== lastIdx) {
          live[i] = live[lastIdx] as TrackedMeshState;
        }
        live.length = lastIdx;
      }
    }
  }

  private dispatchSceneObject(
    obj: Object3D,
    rec: FastObject3D,
    supports4Bgl: boolean,
    assetEpoch: number,
    skipMatrixCompare: boolean,
  ): void {
    if (rec.isMesh === true) {
      if (rec.isInstancedMesh === true) {
        this.syncInstancedMesh(obj as InstancedMesh);
      } else if (rec.isSkinnedMesh === true) {
        this.deferredSkinnedMeshes.push(obj as Mesh);
      } else if (supports4Bgl && !Array.isArray((obj as Mesh).material)) {
        this.syncSingleMaterialMeshFast(obj as Mesh, assetEpoch, skipMatrixCompare);
      } else {
        this.syncMesh(obj as Mesh, false);
      }
      return;
    }
    if (rec.isLight === true) {
      classifyThreeLight(obj, this.collectedLights);
      return;
    }
    if (rec.isPoints === true) {
      this.syncPrimitiveObject(rec, 'point-list', false);
      return;
    }
    if (rec.isLine === true) {
      if (rec.isLineSegments === true) {
        this.syncPrimitiveObject(rec, 'line-list', false);
      } else if (rec.isLineLoop === true) {
        this.syncPrimitiveObject(rec, 'line-list', true);
      } else {
        this.syncPrimitiveObject(rec, 'line-strip', false);
      }
      return;
    }
    if (rec.isSprite === true) {
      this.syncSprite(obj as Sprite);
      return;
    }
    if (
      this.activeClippingPlane === undefined &&
      rec.isClippingGroup === true &&
      rec.enabled !== false &&
      rec.clippingPlanes !== undefined &&
      rec.clippingPlanes.length > 0
    ) {
      const p = rec.clippingPlanes[0];
      if (p !== undefined) {
        this.activeClippingPlane = [p.normal.x, p.normal.y, p.normal.z, p.constant];
      }
    }
  }

  private walkObjectFused(
    obj: Object3D,
    parent: Object3D | null,
    parentWorldVer: number,
    supports4Bgl: boolean,
    assetEpoch: number,
  ): void {
    if (!obj.visible) return;
    const worldChanged = this.transformCache.syncNode(obj, parent, parentWorldVer, this.frameEpoch);
    const myWorldVer = this.transformCache.lastWorldVer;
    const skipMatrixCompare = !worldChanged && obj.matrixAutoUpdate;
    this.dispatchSceneObject(obj, obj as FastObject3D, supports4Bgl, assetEpoch, skipMatrixCompare);

    const children = obj.children;
    const childCount = children.length;
    for (let i = 0; i < childCount; i++) {
      this.walkObjectFused(children[i] as Object3D, obj, myWorldVer, supports4Bgl, assetEpoch);
    }
  }

  private walkObject(obj: Object3D, supports4Bgl: boolean, assetEpoch: number): void {
    if (!obj.visible) return;
    this.dispatchSceneObject(obj, obj as FastObject3D, supports4Bgl, assetEpoch, false);

    const children = obj.children;
    const childCount = children.length;
    for (let i = 0; i < childCount; i++) {
      this.walkObject(children[i] as Object3D, supports4Bgl, assetEpoch);
    }
  }

  private syncPrimitiveObject(
    obj: FastObject3D,
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
  ): void {
    const geometry = obj.geometry;
    const rawMat =
      this.activeOverrideMaterial ?? (Array.isArray(obj.material) ? obj.material[0] : obj.material);
    if (geometry === undefined || rawMat === undefined) return;
    const meshEntry = this.assets.ensureMesh(geometry, false, false, topology, closeLineLoop);
    if (meshEntry === undefined) return;
    const matEntry = this.assets.ensureMaterial(rawMat, false, topology);
    if (matEntry === undefined) return;
    if (matEntry.transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.live4BglCount += 1;

    if (!this.renderer.supportsScene4Bgl) {
      this.pushFallbackDraw(meshEntry, 0, matEntry, obj.matrixWorld.elements);
      return;
    }
    const state = this.getOrCreateState(obj);
    this.trimTrackedRows(state, 1);
    const layerMask = obj.layers.mask >>> 0;
    const flags = computeMeshFlags(obj, matEntry) & ~OBJ_FLAG_CAST_SHADOW;
    this.syncTrackedRow(
      state,
      0,
      obj,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      obj.matrixWorld.elements,
      false,
      0,
      0,
      0,
      0,
    );
  }

  private syncSprite(sprite: Sprite): void {
    const rawMat = this.activeOverrideMaterial ?? sprite.material;
    if (rawMat === undefined) return;
    const meshEntry = this.assets.ensureSpriteQuadMesh();
    if (meshEntry === undefined) return;
    const matEntry = this.assets.ensureMaterial(rawMat, false, 'triangle-list');
    if (matEntry === undefined) return;
    if (matEntry.transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.live4BglCount += 1;

    const rot = (rawMat as { rotation?: number }).rotation ?? 0;
    buildSpriteBillboardMatrix(
      sprite.matrixWorld.elements,
      this.activeCameraMatrixWorld,
      rot,
      sprite.center?.x ?? 0.5,
      sprite.center?.y ?? 0.5,
      this.spriteMatScratch,
    );

    if (!this.renderer.supportsScene4Bgl) {
      this.pushFallbackDraw(meshEntry, 0, matEntry, this.spriteMatScratch);
      return;
    }
    const state = this.getOrCreateState(sprite);
    this.trimTrackedRows(state, 1);
    const layerMask = sprite.layers.mask >>> 0;
    const flags = computeMeshFlags(sprite, matEntry) & ~OBJ_FLAG_CAST_SHADOW;
    this.syncTrackedRow(
      state,
      0,
      sprite,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      this.spriteMatScratch,
      false,
      0,
      0,
      0,
      0,
    );
  }

  private getOrCreateState(obj: Object3D): TrackedMeshState {
    const threeId = obj.id;
    const useDense = threeId >= 0 && threeId < MAX_DENSE_OBJECT_ID;
    let state = useDense ? this.stateById[threeId] : this.overflowStates.get(threeId);
    if (state === undefined) {
      state = {
        threeId,
        lastEpoch: this.frameEpoch,
        inLiveList: true,
        rows: [],
        instanceMatrixVersion: -1,
        instanceColorVersion: -1,
        instMeshId: 0,
        instMatId: 0,
        instLayerMask: 0,
        instFlags: 0,
        instQueue: 0,
        lastGeometry: undefined,
        lastMeshEntry: undefined,
        lastMaterial: undefined,
        lastMatEntry: undefined,
        parentMatrix: new Float64Array(16),
      };
      if (useDense) {
        this.stateById[threeId] = state;
      } else {
        this.overflowStates.set(threeId, state);
      }
      this.liveStates.push(state);
      return state;
    }
    state.lastEpoch = this.frameEpoch;
    return state;
  }

  private resolveCachedSingleMesh(
    state: TrackedMeshState,
    geometry: BufferGeometry,
    assetEpoch: number,
  ): DirectMeshEntry | undefined {
    const cached = state.lastMeshEntry;
    if (state.lastGeometry === geometry && cached !== undefined) {
      if (cached.lastCheckedEpoch === assetEpoch) return cached;
      const validated = this.assets.validateCachedMeshFast(cached, geometry);
      if (validated !== undefined) state.lastMeshEntry = validated;
      return validated;
    }
    const entry = this.assets.ensureMesh(geometry, false, false);
    if (entry !== undefined) {
      state.lastGeometry = geometry;
      state.lastMeshEntry = entry;
    }
    return entry;
  }

  private resolveCachedSingleMaterial(
    state: TrackedMeshState,
    threeMat: Exclude<Mesh['material'], unknown[]>,
    assetEpoch: number,
  ): DirectMaterialEntry | undefined {
    const cached = state.lastMatEntry;
    if (state.lastMaterial === threeMat && cached !== undefined) {
      if (cached.lastCheckedEpoch === assetEpoch) return cached;
      const validated = this.assets.validateCachedMaterialFast(cached, threeMat);
      if (validated !== undefined) state.lastMatEntry = validated;
      return validated;
    }
    const entry = this.assets.ensureMaterial(threeMat, false);
    if (entry !== undefined) {
      state.lastMaterial = threeMat;
      state.lastMatEntry = entry;
    }
    return entry;
  }

  private meshHasMorphTargets(mesh: Mesh, geometry: BufferGeometry): boolean {
    return (
      mesh.morphTargetInfluences !== undefined &&
      mesh.morphTargetInfluences.length > 0 &&
      geometry.morphAttributes?.position !== undefined &&
      geometry.morphAttributes.position.length > 0
    );
  }

  private pushCustomGlslDraw(
    mesh: Mesh,
    geometry: BufferGeometry,
    threeMat: Material,
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    worldMatrix: readonly number[],
  ): void {
    const transparent =
      threeMat.transparent === true ||
      threeMat.blending === AdditiveBlending ||
      threeMat.blending === MultiplyBlending ||
      threeMat.blending === SubtractiveBlending ||
      threeMat.blending === CustomBlending;
    if (transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.customGlslDraws.push({
      mesh,
      geometry,
      material: threeMat,
      meshEntry,
      submeshIndex,
      worldMatrix,
      transparent,
    });
  }

  private addSubmeshTriangles(meshEntry: DirectMeshEntry, submeshIndex: number): void {
    const sub = meshEntry.submeshes[submeshIndex];
    const indexCount = sub?.indexCount ?? meshEntry.indexCount;
    const count = indexCount > 0 ? indexCount : (sub?.vertexCount ?? meshEntry.vertexCount);
    this.liveTriangleCount += Math.floor(count / 3);
  }

  private syncSingleMaterialMeshFast(
    mesh: Mesh,
    assetEpoch: number,
    skipMatrixCompare: boolean,
  ): void {
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const rawMat = mesh.material;
    if (geometry === undefined || rawMat === undefined || Array.isArray(rawMat)) return;
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    const hasMorph = this.meshHasMorphTargets(mesh, geometry);

    if (this.activeOverrideMode === undefined && isGlslMaterial(threeMat)) {
      const meshEntry = hasMorph
        ? this.assets.ensureMorphTargetMesh(mesh, geometry, false, false)
        : this.assets.ensureMesh(geometry, false, false);
      if (meshEntry !== undefined) {
        this.pushCustomGlslDraw(mesh, geometry, threeMat, meshEntry, 0, mesh.matrixWorld.elements);
      }
      return;
    }

    const state = this.getOrCreateState(mesh);
    const meshEntry = hasMorph
      ? this.assets.ensureMorphTargetMesh(mesh, geometry, false, false)
      : this.resolveCachedSingleMesh(state, geometry, assetEpoch);
    if (meshEntry === undefined) return;
    const matEntry = this.resolveCachedSingleMaterial(state, threeMat, assetEpoch);
    if (matEntry === undefined) return;

    if (matEntry.transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.addSubmeshTriangles(meshEntry, 0);

    const rows = state.rows;
    if (rows.length > 1) {
      this.trimTrackedRows(state, 1);
    }

    const layerMask = mesh.layers.mask >>> 0;
    const flags = computeMeshFlags(mesh, matEntry);
    const queue = matEntry.queue;
    const prev = rows[0];
    if (
      prev !== undefined &&
      rowMetadataMatches(prev, meshEntry.meshId, 0, matEntry.materialId, layerMask, flags, queue, 0)
    ) {
      if (skipMatrixCompare) return;
      const worldElems = mesh.matrixWorld.elements;
      const off = prev.matSlot * 16;
      if (matsDiffer16At(this.rowMatrices, off, worldElems)) {
        copyMat16At(this.rowMatrices, off, worldElems);
        this.pushDirtyTransformFromSlot(prev.objectId, prev.matSlot);
        if ((prev.flags & OBJ_FLAG_CAST_SHADOW) !== 0) {
          this.shadowCastersRevision += 1;
        }
      }
      return;
    }

    this.upsertTrackedRow(
      state,
      0,
      mesh,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      queue,
      0,
      mesh.matrixWorld.elements,
      false,
      0,
      0,
      0,
      0,
    );
  }

  private uploadSkinnedJoints(mesh: SkinnedMesh): number {
    const skeleton = mesh.skeleton;
    if (skeleton === undefined || skeleton.bones.length === 0) return 0;
    skeleton.update();
    const boneCount = skeleton.bones.length;
    const boneMats = skeleton.boneMatrices;
    if (boneMats === null) return 0;
    const slotOffset = this.nextSkinSlotOffset;
    const baseFloat = slotOffset * 16;
    const needed = baseFloat + boneCount * 16;
    if (this.frameSkinJoints.length < needed) {
      let nextLen = Math.max(256 * 16, this.frameSkinJoints.length);
      while (nextLen < needed) nextLen *= 2;
      const nextBuf = new Float32Array(nextLen);
      nextBuf.set(this.frameSkinJoints.subarray(0, baseFloat), 0);
      this.frameSkinJoints = nextBuf;
    }
    const bindElems = mesh.bindMatrix.elements;
    const isIdentityBind =
      bindElems[0] === 1 &&
      bindElems[5] === 1 &&
      bindElems[10] === 1 &&
      bindElems[15] === 1 &&
      bindElems[12] === 0 &&
      bindElems[13] === 0 &&
      bindElems[14] === 0;
    if (isIdentityBind) {
      this.frameSkinJoints.set(boneMats.subarray(0, boneCount * 16), baseFloat);
    } else {
      for (let b = 0; b < boneCount; b++) {
        tempBindMat.fromArray(boneMats, b * 16).multiply(mesh.bindMatrix);
        this.frameSkinJoints.set(tempBindMat.elements, baseFloat + b * 16);
      }
    }
    this.nextSkinSlotOffset += boneCount;
    this.renderer.setSkinJoints(slotOffset, this.frameSkinJoints.subarray(baseFloat, needed));
    this.skinnedObjectCount += 1;
    if (mesh.castShadow) {
      this.shadowCastersRevision += 1;
    }
    return slotOffset + 1;
  }

  private syncMesh(mesh: Mesh, isSkinned: boolean): void {
    const geometry = mesh.geometry as BufferGeometry | undefined;
    if (geometry === undefined) return;
    const isMultiMat = Array.isArray(mesh.material);
    const meshEntry = this.meshHasMorphTargets(mesh, geometry)
      ? this.assets.ensureMorphTargetMesh(mesh, geometry, isSkinned, isMultiMat)
      : this.assets.ensureMesh(geometry, isSkinned, isMultiMat);
    if (meshEntry === undefined) return;

    const skinSlot = isSkinned ? this.uploadSkinnedJoints(mesh as SkinnedMesh) : 0;
    const mats = isMultiMat ? (mesh.material as Material[]) : [mesh.material as Material];
    const subCount = Math.max(1, meshEntry.submeshes.length);
    const state = this.getOrCreateState(mesh);
    if (state.rows.length > subCount) {
      this.trimTrackedRows(state, subCount);
    }

    const worldElems = mesh.matrixWorld.elements;
    for (let s = 0; s < subCount; s++) {
      const matIdx = geometry.groups[s]?.materialIndex ?? 0;
      const threeMat = this.activeOverrideMaterial ?? mats[matIdx] ?? mats[0];
      if (threeMat === undefined) continue;
      if (!isSkinned && this.activeOverrideMode === undefined && isGlslMaterial(threeMat)) {
        this.pushCustomGlslDraw(mesh, geometry, threeMat, meshEntry, s, worldElems);
        continue;
      }
      const matEntry = this.assets.ensureMaterial(threeMat, isSkinned);
      if (matEntry === undefined) continue;
      if (matEntry.transparent) this.hasTransparent = true;
      this.liveObjectCount += 1;
      this.live4BglCount += 1;
      this.addSubmeshTriangles(meshEntry, s);

      if (!this.renderer.supportsScene4Bgl) {
        this.pushFallbackDraw(meshEntry, s, matEntry, worldElems);
        continue;
      }

      const layerMask = mesh.layers.mask >>> 0;
      const flags = computeMeshFlags(mesh, matEntry);
      const queue = isSkinned ? Math.max(2451, Math.min(2490, matEntry.queue)) : matEntry.queue;
      this.syncTrackedRow(
        state,
        s,
        mesh,
        meshEntry,
        matEntry,
        s,
        layerMask,
        flags,
        queue,
        skinSlot,
        worldElems,
        false,
        0,
        0,
        0,
        0,
      );
    }
  }

  private trimTrackedRows(state: TrackedMeshState, count: number): void {
    if (state.rows.length <= count) return;
    for (let i = count; i < state.rows.length; i++) {
      this.freeRow(state.rows[i] as TrackedRow);
    }
    state.rows.length = count;
  }

  private syncInstancedRow(
    state: TrackedMeshState,
    i: number,
    mesh: InstancedMesh,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    parentElems: ArrayLike<number>,
    instArr: ArrayLike<number>,
    colArr: ArrayLike<number> | undefined,
    matricesDirty: boolean,
    colorsDirty: boolean,
    layerMask: number,
    flags: number,
  ): void {
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    const prevRow = state.rows[i];
    if (!this.renderer.supportsScene4Bgl) {
      const matCopy = new Float32Array(16);
      multiplyMat4Into(parentElems, instArr, i * 16, matCopy);
      this.pushFallbackDraw(meshEntry, 0, matEntry, matCopy);
      return;
    }

    const needsMat = prevRow === undefined || matricesDirty;
    if (needsMat) {
      multiplyMat4Into(parentElems, instArr, i * 16, this.instanceMatScratch);
    }
    const hasTint = colArr !== undefined && (prevRow === undefined || colorsDirty);
    const tr = hasTint ? (colArr[i * 3] as number) : 0;
    const tg = hasTint ? (colArr[i * 3 + 1] as number) : 0;
    const tb = hasTint ? (colArr[i * 3 + 2] as number) : 0;

    this.syncTrackedRow(
      state,
      i,
      mesh,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      needsMat ? this.instanceMatScratch : undefined,
      hasTint,
      tr,
      tg,
      tb,
      hasTint ? 1 : 0,
    );
  }

  private syncInstancedMesh(mesh: InstancedMesh): void {
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const count = Math.max(0, mesh.count | 0);
    if (geometry === undefined || count === 0) return;
    const rawMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    if (threeMat === undefined) return;
    const meshEntry = this.assets.ensureMesh(geometry, false);
    const matEntry = this.assets.ensureMaterial(threeMat, false);
    if (meshEntry === undefined || matEntry === undefined) return;
    if (matEntry.transparent) this.hasTransparent = true;

    const state = this.getOrCreateState(mesh);
    this.trimTrackedRows(state, count);

    const parentElems = mesh.matrixWorld.elements;
    const parentChanged = matsDiffer16(state.parentMatrix, parentElems);
    const instMatVer = mesh.instanceMatrix.version;
    const instColVer = mesh.instanceColor?.version ?? -1;
    const matricesDirty =
      parentChanged || state.instanceMatrixVersion !== instMatVer || state.rows.length !== count;
    const colorsDirty = state.instanceColorVersion !== instColVer || state.rows.length !== count;
    const layerMask = mesh.layers.mask >>> 0;
    const flags = computeMeshFlags(mesh, matEntry);
    const queue = matEntry.queue;

    // O(1) clean fast-path: skip per-instance iteration when transforms, colors, count, and metadata are unchanged
    if (
      this.renderer.supportsScene4Bgl &&
      !matricesDirty &&
      !colorsDirty &&
      instancedMetaMatches(
        state,
        count,
        meshEntry.meshId,
        matEntry.materialId,
        layerMask,
        flags,
        queue,
      )
    ) {
      this.liveObjectCount += count;
      this.live4BglCount += count;
      return;
    }

    if (parentChanged) copyMat16(state.parentMatrix, parentElems);
    const instArr = mesh.instanceMatrix.array;
    const colArr = mesh.instanceColor?.array;

    for (let i = 0; i < count; i++) {
      this.syncInstancedRow(
        state,
        i,
        mesh,
        meshEntry,
        matEntry,
        parentElems,
        instArr,
        colArr,
        matricesDirty,
        colorsDirty,
        layerMask,
        flags,
      );
    }

    state.instanceMatrixVersion = instMatVer;
    state.instanceColorVersion = instColVer;
    state.instMeshId = meshEntry.meshId;
    state.instMatId = matEntry.materialId;
    state.instLayerMask = layerMask;
    state.instFlags = flags;
    state.instQueue = queue;
  }

  private upsertTrackedRow(
    state: TrackedMeshState,
    rowIdx: number,
    obj: Object3D,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    submeshIndex: number,
    layerMask: number,
    flags: number,
    queue: number,
    skinSlot: number,
    worldMat: ArrayLike<number> | undefined,
    hasTint: boolean,
    tr: number,
    tg: number,
    tb: number,
    ta: number,
  ): void {
    const prev = state.rows[rowIdx];
    const objectId = prev?.objectId ?? (this.nextObjectId++ as RenderObjectId);
    const matSlot = prev?.matSlot ?? this.allocMatSlot();
    if (
      (flags & OBJ_FLAG_CAST_SHADOW) !== 0 ||
      (prev !== undefined && (prev.flags & OBJ_FLAG_CAST_SHADOW) !== 0)
    ) {
      this.shadowCastersRevision += 1;
    }
    if (worldMat !== undefined) {
      copyMat16At(this.rowMatrices, matSlot * 16, worldMat);
    }
    state.rows[rowIdx] = {
      objectId,
      matSlot,
      meshId: meshEntry.meshId,
      submeshIndex,
      materialId: matEntry.materialId,
      layerMask,
      flags,
      queue,
      skinSlot,
    };
    this.upserts.push({
      objectId,
      meshId: meshEntry.meshId,
      submeshStart: submeshIndex,
      submeshCount: 1,
      materialId: matEntry.materialId,
      layerMask,
      objFlags: flags,
      queue,
      entityOrder: (obj.id + rowIdx) & 0xffff,
      localBoundsMin: meshEntry.boundsMin,
      localBoundsMax: meshEntry.boundsMax,
      skinSlot,
    });
    this.pushDirtyTransformFromSlot(objectId, matSlot);
    this.pushDirtyDrawParams(
      objectId,
      hasTint ? tr : 0,
      hasTint ? tg : 0,
      hasTint ? tb : 0,
      hasTint ? ta : 0,
      0,
      skinSlot,
    );
  }

  private syncTrackedRow(
    state: TrackedMeshState,
    rowIdx: number,
    obj: Object3D,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    submeshIndex: number,
    layerMask: number,
    flags: number,
    queue: number,
    skinSlot: number,
    worldMat: ArrayLike<number> | undefined,
    hasTint: boolean,
    tr: number,
    tg: number,
    tb: number,
    ta: number,
  ): void {
    const prev = state.rows[rowIdx];
    const needsUpsert =
      prev === undefined ||
      prev.meshId !== meshEntry.meshId ||
      prev.submeshIndex !== submeshIndex ||
      prev.materialId !== matEntry.materialId ||
      prev.layerMask !== layerMask ||
      prev.flags !== flags ||
      prev.queue !== queue ||
      prev.skinSlot !== skinSlot;

    if (needsUpsert) {
      this.upsertTrackedRow(
        state,
        rowIdx,
        obj,
        meshEntry,
        matEntry,
        submeshIndex,
        layerMask,
        flags,
        queue,
        skinSlot,
        worldMat,
        hasTint,
        tr,
        tg,
        tb,
        ta,
      );
      return;
    }

    if (worldMat !== undefined) {
      const off = prev.matSlot * 16;
      if (matsDiffer16At(this.rowMatrices, off, worldMat)) {
        copyMat16At(this.rowMatrices, off, worldMat);
        this.pushDirtyTransformFromSlot(prev.objectId, prev.matSlot);
        if ((prev.flags & OBJ_FLAG_CAST_SHADOW) !== 0) {
          this.shadowCastersRevision += 1;
        }
      }
    }
    if (hasTint) {
      this.pushDirtyDrawParams(prev.objectId, tr, tg, tb, ta, 0, skinSlot);
    }
  }

  private pushFallbackDraw(
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    matEntry: DirectMaterialEntry,
    worldElems: ArrayLike<number>,
  ): void {
    const sub = meshEntry.submeshes[submeshIndex] ?? meshEntry.submeshes[0];
    if (sub === undefined) return;
    const matCopy = new Float32Array(16);
    copyMat16(matCopy, worldElems);
    this.fallbackDraws.push({
      meshId: meshEntry.meshId,
      indexCount: sub.indexCount,
      vertexCount: sub.vertexCount,
      isUint32Index: meshEntry.isUint32Index,
      firstIndex: sub.firstIndex,
      baseVertex: sub.baseVertex,
      firstVertex: sub.firstVertex,
      transparent: matEntry.transparent,
      unlit: matEntry.unlit,
      baseColor: matEntry.baseColor,
      emissive: matEntry.emissive,
      roughness: matEntry.roughness,
      metallic: matEntry.metallic,
      worldMatrix: matCopy,
      baseColorTexId: matEntry.baseColorTexId,
    });
  }

  dispose(): void {
    this.transformCache.dispose();
    this.stateById.length = 0;
    this.overflowStates.clear();
    this.liveStates.length = 0;
    this.deferredSkinnedMeshes.length = 0;
    this.customGlslDraws.length = 0;
    this.freeMatSlots.length = 0;
    this.nextMatSlot = 0;
    this.lightInputsScratch.length = 0;
    this.upserts.length = 0;
    this.removed.length = 0;
    this.fallbackDraws.length = 0;
    this.lastLightsCount = -1;
    this.activeCameraMatrixWorld = undefined;
    this.activeOverrideMaterial = null;
  }
}
