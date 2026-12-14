// Minimal explicit static-retention contract for Three.js Object3D subtrees and Materials.
// All metadata is stored in module-private WeakMaps (never `userData`) so shallow userData copies
// cannot leak static flags and GC/scene removal reclaims entries automatically.

import type { Material, Object3D } from 'three/src/Three.Core.js';

export type StaticAuditMode = 'off' | 'sample' | 'strict';

export interface StaticObjectMeta {
  isStatic: boolean;
  dirty: boolean;
  version: number;
}

export interface StaticMaterialMeta {
  isStatic: boolean;
  dirty: boolean;
  version: number;
  auditSnapshot?: StaticMaterialAuditSnapshot | undefined;
}

export interface StaticMaterialAuditSnapshot {
  readonly opacity: number;
  readonly visible: boolean;
  readonly transparent: boolean;
  readonly side: number;
  readonly alphaTest: number;
  readonly depthWrite: boolean;
  readonly depthTest: boolean;
  readonly map: unknown;
  readonly mapVersion: number;
  readonly colorHex: number;
  readonly emissiveHex: number;
  readonly roughness: number;
  readonly metalness: number;
}

const staticObjectMap = new WeakMap<Object3D, StaticObjectMeta>();
const staticMaterialMap = new WeakMap<Material, StaticMaterialMeta>();

const STATIC_OBJ_BITSET_CAP = 262_144;
const STATIC_MAT_BITSET_CAP = 131_072;
const staticObjectIdBits = new Uint8Array(STATIC_OBJ_BITSET_CAP >>> 3);
const staticMaterialIdBits = new Uint8Array(STATIC_MAT_BITSET_CAP >>> 3);

let auditMode: StaticAuditMode = 'off';
let auditSampleBudget = 32;
let auditViolationHandler: ((detail: string) => void) | undefined;
let anyStaticObject = false;
let anyStaticMaterial = false;
let hasOverflowStaticObject = false;
let hasOverflowStaticMaterial = false;

function markStaticObjectBit(id: number): void {
  if (typeof id === 'number' && id >= 0 && id < STATIC_OBJ_BITSET_CAP) {
    staticObjectIdBits[id >>> 3] = (staticObjectIdBits[id >>> 3] as number) | (1 << (id & 7));
  } else {
    hasOverflowStaticObject = true;
  }
}

function markStaticMaterialBit(id: number): void {
  if (typeof id === 'number' && id >= 0 && id < STATIC_MAT_BITSET_CAP) {
    staticMaterialIdBits[id >>> 3] = (staticMaterialIdBits[id >>> 3] as number) | (1 << (id & 7));
  } else {
    hasOverflowStaticMaterial = true;
  }
}

function isAutoTrackedDynamicTexture(tex: unknown): boolean {
  if (tex == null || typeof tex !== 'object') return false;
  const t = tex as {
    readonly isDataTexture?: boolean;
    readonly isDataArrayTexture?: boolean;
    readonly isData3DTexture?: boolean;
    readonly isCanvasTexture?: boolean;
    readonly isVideoTexture?: boolean;
    readonly isRenderTargetTexture?: boolean;
    readonly isFramebufferTexture?: boolean;
    readonly isDepthTexture?: boolean;
  };
  return (
    t.isDataTexture === true ||
    t.isDataArrayTexture === true ||
    t.isData3DTexture === true ||
    t.isCanvasTexture === true ||
    t.isVideoTexture === true ||
    t.isRenderTargetTexture === true ||
    t.isFramebufferTexture === true ||
    t.isDepthTexture === true
  );
}

function isMaterialTarget(target: Object3D | Material): target is Material {
  return (target as { readonly isMaterial?: boolean }).isMaterial === true;
}

/**
 * Declares an `Object3D` subtree (including `Group` / `Mesh` / `InstancedMesh`) or a `Material`
 * as static for the renderer.
 *
 * - `Object3D`: renderer retains the subtree as one group and skips per-frame child recursion,
 *   while still observing `root.visible` in O(1), performing group-level frustum culling, and
 *   auto-tracking dynamic TSL uniforms / dynamic textures / escape nodes (`SkinnedMesh`, `Light`,
 *   `Camera`, `Reflector`).
 * - `Material`: renderer skips per-frame property polling on steady frames while keeping dynamic
 *   TSL uniform readers and dynamic textures (`DataTexture` / `CanvasTexture` / `VideoTexture`)
 *   live.
 * - Pass `isStatic = false` to unfreeze back to standard Three.js per-frame sync.
 */
export function setStatic(target: Object3D | Material, isStatic = true): void {
  if (target === null || target === undefined || typeof target !== 'object') return;
  if (isMaterialTarget(target)) {
    const existing = staticMaterialMap.get(target);
    if (existing !== undefined) {
      if (existing.isStatic !== isStatic) {
        existing.isStatic = isStatic;
        existing.dirty = true;
        existing.version += 1;
        existing.auditSnapshot = undefined;
      } else if (isStatic) {
        existing.dirty = true;
        existing.version += 1;
      }
      return;
    }
    if (!isStatic) return;
    anyStaticMaterial = true;
    markStaticMaterialBit(target.id);
    staticMaterialMap.set(target, { isStatic: true, dirty: true, version: 1 });
    return;
  }
  const existing = staticObjectMap.get(target);
  if (existing !== undefined) {
    if (existing.isStatic !== isStatic) {
      existing.isStatic = isStatic;
      existing.dirty = true;
      existing.version += 1;
    } else if (isStatic) {
      existing.dirty = true;
      existing.version += 1;
    }
    return;
  }
  if (!isStatic) return;
  anyStaticObject = true;
  markStaticObjectBit(target.id);
  staticObjectMap.set(target, { isStatic: true, dirty: true, version: 1 });
}

/**
 * Marks a previously frozen static `Object3D` subtree or `Material` dirty so the next frame
 * resyncs it once and automatically re-enters static retained state.
 */
export function markStaticDirty(target: Object3D | Material): void {
  if (target === null || target === undefined || typeof target !== 'object') return;
  if (isMaterialTarget(target)) {
    const meta = getStaticMaterialMeta(target);
    if (meta !== undefined) {
      meta.dirty = true;
      meta.version += 1;
      meta.auditSnapshot = undefined;
    }
    return;
  }
  const meta = getStaticObjectMeta(target);
  if (meta !== undefined) {
    meta.dirty = true;
    meta.version += 1;
  }
}

/**
 * Configures dev/QA audit verification for static contracts (`'off'` by default = zero overhead).
 * - `'sample'`: checks a rotating slice of static targets per frame and warns on silent mutations.
 * - `'strict'`: checks all active static targets every frame and throws on silent mutations.
 */
export function setStaticAuditMode(mode: StaticAuditMode): void {
  auditMode = mode;
}

/** @internal */
export function configureStaticAuditTestHooks(options?: {
  readonly sampleBudget?: number | undefined;
  readonly onViolation?: ((detail: string) => void) | undefined;
}): void {
  auditSampleBudget = Math.max(1, options?.sampleBudget ?? 32);
  auditViolationHandler = options?.onViolation;
}

/** @internal */
export function getStaticAuditMode(): StaticAuditMode {
  return auditMode;
}

/** @internal */
export function getStaticAuditSampleBudget(): number {
  return auditSampleBudget;
}

/** @internal */
export function hasAnyStaticObjects(): boolean {
  return anyStaticObject;
}

/** @internal */
export function hasAnyStaticMaterials(): boolean {
  return anyStaticMaterial;
}

/** @internal */
export function getStaticObjectMeta(obj: Object3D): StaticObjectMeta | undefined {
  if (!anyStaticObject) return undefined;
  const id = obj.id;
  if (id >= 0 && id < STATIC_OBJ_BITSET_CAP) {
    if (((staticObjectIdBits[id >>> 3] as number) & (1 << (id & 7))) === 0) return undefined;
  } else if (!hasOverflowStaticObject) {
    return undefined;
  }
  return staticObjectMap.get(obj);
}

/** @internal */
export function getStaticMaterialMeta(mat: Material): StaticMaterialMeta | undefined {
  if (!anyStaticMaterial) return undefined;
  const id = mat.id;
  if (id >= 0 && id < STATIC_MAT_BITSET_CAP) {
    if (((staticMaterialIdBits[id >>> 3] as number) & (1 << (id & 7))) === 0) return undefined;
  } else if (!hasOverflowStaticMaterial) {
    return undefined;
  }
  return staticMaterialMap.get(mat);
}

/** @internal */
export function reportStaticAuditViolation(detail: string): void {
  const msg = `[three-static-audit] ${detail}`;
  if (auditViolationHandler !== undefined) {
    auditViolationHandler(msg);
  }
  if (auditMode === 'strict') {
    throw new Error(msg);
  }
  console.warn(msg);
}

/** @internal */
export function captureStaticMaterialAuditSnapshot(mat: Material): StaticMaterialAuditSnapshot {
  const m = mat as Material & {
    readonly map?: { readonly version?: number } | null;
    readonly color?: { getHex?: () => number } | null;
    readonly emissive?: { getHex?: () => number } | null;
    readonly roughness?: number;
    readonly metalness?: number;
  };
  return {
    opacity: m.opacity,
    visible: m.visible,
    transparent: m.transparent,
    side: m.side,
    alphaTest: m.alphaTest,
    depthWrite: m.depthWrite,
    depthTest: m.depthTest,
    map: m.map ?? null,
    mapVersion: isAutoTrackedDynamicTexture(m.map) ? 0 : (m.map?.version ?? 0),
    colorHex: typeof m.color?.getHex === 'function' ? m.color.getHex() : -1,
    emissiveHex: typeof m.emissive?.getHex === 'function' ? m.emissive.getHex() : -1,
    roughness: typeof m.roughness === 'number' ? m.roughness : -1,
    metalness: typeof m.metalness === 'number' ? m.metalness : -1,
  };
}

/** @internal */
export function checkStaticMaterialAuditSnapshot(
  mat: Material,
  snap: StaticMaterialAuditSnapshot,
): string | undefined {
  const cur = captureStaticMaterialAuditSnapshot(mat);
  const name = mat.name || `mat#${mat.id}`;
  if (cur.visible !== snap.visible) {
    return `frozen material "${name}" mutated visible (${snap.visible} -> ${cur.visible}) without markStaticDirty()`;
  }
  if (cur.opacity !== snap.opacity) {
    return `frozen material "${name}" mutated opacity (${snap.opacity} -> ${cur.opacity}) without markStaticDirty()`;
  }
  if (cur.transparent !== snap.transparent) {
    return `frozen material "${name}" mutated transparent (${snap.transparent} -> ${cur.transparent}) without markStaticDirty()`;
  }
  if (cur.side !== snap.side) {
    return `frozen material "${name}" mutated side (${snap.side} -> ${cur.side}) without markStaticDirty()`;
  }
  if (cur.alphaTest !== snap.alphaTest) {
    return `frozen material "${name}" mutated alphaTest (${snap.alphaTest} -> ${cur.alphaTest}) without markStaticDirty()`;
  }
  if (cur.depthWrite !== snap.depthWrite || cur.depthTest !== snap.depthTest) {
    return `frozen material "${name}" mutated depth state without markStaticDirty()`;
  }
  if (cur.map !== snap.map || cur.mapVersion !== snap.mapVersion) {
    return `frozen material "${name}" mutated map/map.version without markStaticDirty()`;
  }
  if (cur.colorHex !== snap.colorHex || cur.emissiveHex !== snap.emissiveHex) {
    return `frozen material "${name}" mutated color/emissive without markStaticDirty()`;
  }
  if (cur.roughness !== snap.roughness || cur.metalness !== snap.metalness) {
    return `frozen material "${name}" mutated roughness/metalness without markStaticDirty()`;
  }
  return undefined;
}

export interface StaticSubtreeAuditFingerprint {
  readonly nodeCount: number;
  readonly topoHash: number;
  readonly visHash: number;
  readonly transformHash: number;
  readonly assetHash: number;
  readonly matHash: number;
}

const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;
const F64_SCRATCH = new Float64Array(1);
const U32_SCRATCH = new Uint32Array(F64_SCRATCH.buffer);

function mixU32(hash: number, value: number): number {
  return Math.imul(hash ^ (value | 0), FNV_PRIME) >>> 0;
}

function mixNum(hash: number, value: number): number {
  F64_SCRATCH[0] = value === 0 ? 0 : value;
  const h1 = Math.imul(hash ^ (U32_SCRATCH[0] as number), FNV_PRIME) >>> 0;
  return Math.imul(h1 ^ (U32_SCRATCH[1] as number), FNV_PRIME) >>> 0;
}

interface AuditObject3D extends Object3D {
  readonly isMesh?: boolean;
  readonly isInstancedMesh?: boolean;
  readonly isSkinnedMesh?: boolean;
  readonly isLight?: boolean;
  readonly isCamera?: boolean;
  readonly isClippingGroup?: boolean;
  readonly geometry?: { readonly id?: number } | undefined;
  readonly material?: Material | readonly Material[] | undefined;
  readonly count?: number;
  readonly instanceMatrix?: { readonly version?: number } | undefined;
  readonly instanceColor?: { readonly version?: number } | null | undefined;
}

function isEscapeAuditNode(node: AuditObject3D): boolean {
  return (
    node.isSkinnedMesh === true ||
    node.isLight === true ||
    node.isCamera === true ||
    node.isClippingGroup === true
  );
}

function mixStaticMaterialProps(hash: number, mat: Material): number {
  const s = captureStaticMaterialAuditSnapshot(mat);
  let h = mixU32(hash, mat.id);
  h = mixU32(h, s.visible ? 1 : 0);
  h = mixU32(h, s.transparent ? 1 : 0);
  h = mixU32(h, s.side);
  h = mixU32(h, s.depthWrite ? 1 : 0);
  h = mixU32(h, s.depthTest ? 1 : 0);
  h = mixU32(h, s.mapVersion);
  h = mixU32(h, s.colorHex);
  h = mixU32(h, s.emissiveHex);
  h = mixNum(h, s.opacity);
  h = mixNum(h, s.alphaTest);
  h = mixNum(h, s.roughness);
  h = mixNum(h, s.metalness);
  return h;
}

function mixStaticObjectTransform(hash: number, node: AuditObject3D): number {
  const pos = node.position;
  const scl = node.scale;
  const quat = node.quaternion;
  hash = mixNum(hash, pos.x);
  hash = mixNum(hash, pos.y);
  hash = mixNum(hash, pos.z);
  hash = mixNum(hash, scl.x);
  hash = mixNum(hash, scl.y);
  hash = mixNum(hash, scl.z);
  hash = mixNum(hash, quat.x);
  hash = mixNum(hash, quat.y);
  hash = mixNum(hash, quat.z);
  hash = mixNum(hash, quat.w);
  const me = node.matrix.elements;
  for (let i = 0; i < 16; i++) {
    hash = mixNum(hash, me[i] as number);
  }
  return hash;
}

function mixStaticMeshAssets(hash: number, node: AuditObject3D): number {
  hash = mixU32(hash, node.geometry?.id ?? 0);
  hash = mixU32(hash, node.renderOrder);
  hash = mixU32(hash, node.layers.mask);
  hash = mixU32(hash, node.castShadow ? 1 : 0);
  hash = mixU32(hash, node.receiveShadow ? 1 : 0);
  if (node.isInstancedMesh === true) {
    hash = mixU32(hash, node.count ?? 0);
    hash = mixU32(hash, node.instanceMatrix?.version ?? 0);
    hash = mixU32(hash, node.instanceColor?.version ?? 0);
  }
  return hash;
}

/** @internal */
export function computeStaticSubtreeAuditFingerprint(
  root: Object3D,
  isDynamicMaterial?: (mat: Material) => boolean,
): StaticSubtreeAuditFingerprint {
  let nodeCount = 0;
  let topoHash = FNV_OFFSET;
  let visHash = FNV_OFFSET;
  let transformHash = FNV_OFFSET;
  let assetHash = FNV_OFFSET;
  let matHash = FNV_OFFSET;

  const stack: Object3D[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as AuditObject3D;
    if (node !== root && isEscapeAuditNode(node)) continue;
    nodeCount += 1;
    topoHash = mixU32(topoHash, node.id);
    topoHash = mixU32(topoHash, node.children.length);
    if (node !== root) {
      visHash = mixU32(visHash, node.visible ? 1 : 0);
    }
    transformHash = mixStaticObjectTransform(transformHash, node);
    if (node.isMesh === true) {
      assetHash = mixStaticMeshAssets(assetHash, node);
      const rawMat = node.material;
      if (Array.isArray(rawMat)) {
        assetHash = mixU32(assetHash, rawMat.length);
        for (let i = 0; i < rawMat.length; i++) {
          const m = rawMat[i] as Material | undefined;
          if (m !== undefined) {
            assetHash = mixU32(assetHash, m.id);
            if (isDynamicMaterial === undefined || !isDynamicMaterial(m)) {
              matHash = mixStaticMaterialProps(matHash, m);
            }
          }
        }
      } else if (rawMat !== undefined) {
        const singleMat = rawMat as Material;
        assetHash = mixU32(assetHash, singleMat.id);
        if (isDynamicMaterial === undefined || !isDynamicMaterial(singleMat)) {
          matHash = mixStaticMaterialProps(matHash, singleMat);
        }
      }
    }
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i] as Object3D);
    }
  }
  return { nodeCount, topoHash, visHash, transformHash, assetHash, matHash };
}

/** @internal */
export function checkStaticSubtreeAuditFingerprint(
  root: Object3D,
  prev: StaticSubtreeAuditFingerprint,
  isDynamicMaterial?: (mat: Material) => boolean,
): string | undefined {
  const cur = computeStaticSubtreeAuditFingerprint(root, isDynamicMaterial);
  const name = root.name || `obj#${root.id}`;
  if (cur.nodeCount !== prev.nodeCount || cur.topoHash !== prev.topoHash) {
    return `frozen subtree "${name}" mutated hierarchy (nodes ${prev.nodeCount} -> ${cur.nodeCount}) without markStaticDirty()`;
  }
  if (cur.visHash !== prev.visHash) {
    return `frozen subtree "${name}" mutated descendant visibility without markStaticDirty()`;
  }
  if (cur.transformHash !== prev.transformHash) {
    return `frozen subtree "${name}" mutated transform without markStaticDirty()`;
  }
  if (cur.assetHash !== prev.assetHash) {
    return `frozen subtree "${name}" mutated mesh geometry/material/instances without markStaticDirty()`;
  }
  if (cur.matHash !== prev.matHash) {
    return `frozen subtree "${name}" mutated static material properties without markStaticDirty()`;
  }
  return undefined;
}

export type MaterialContractAuditMode = 'off' | 'strict';

let materialContractAuditMode: MaterialContractAuditMode | undefined;
let materialContractAuditViolationHandler: ((detail: string) => void) | undefined;
let materialContractAuditThrowOnViolation = false;
const reportedMaterialContractViolations = new Set<string>();

function parseContractAuditFlagFromList(
  args: readonly string[] | undefined,
): MaterialContractAuditMode | undefined {
  if (args === undefined) return undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--contract-audit=strict') return 'strict';
    if (token === '--contract-audit=off') return 'off';
    if (token === '--contract-audit' && i + 1 < args.length) {
      const next = args[i + 1];
      if (next === 'strict') return 'strict';
      if (next === 'off') return 'off';
    }
  }
  return undefined;
}

function detectInitialMaterialContractAuditMode(): MaterialContractAuditMode {
  const g = globalThis as {
    readonly __forgeaxHost?: { readonly args?: readonly string[] };
    readonly process?: {
      readonly argv?: readonly string[];
    };
    readonly location?: { readonly search?: string };
  };
  const hostMode = parseContractAuditFlagFromList(g.__forgeaxHost?.args);
  if (hostMode !== undefined) return hostMode;
  const argvMode = parseContractAuditFlagFromList(g.process?.argv);
  if (argvMode !== undefined) return argvMode;
  const search = g.location?.search;
  if (typeof search === 'string' && search.includes('contractAudit=strict')) return 'strict';
  return 'off';
}

/** @internal */
export function getMaterialContractAuditMode(): MaterialContractAuditMode {
  if (materialContractAuditMode === undefined) {
    materialContractAuditMode = detectInitialMaterialContractAuditMode();
  }
  return materialContractAuditMode;
}

/** @internal */
export function isMaterialContractAuditStrict(): boolean {
  return getMaterialContractAuditMode() === 'strict';
}

/** @internal */
export function setMaterialContractAuditMode(mode: MaterialContractAuditMode): void {
  materialContractAuditMode = mode;
  if (mode === 'off') {
    reportedMaterialContractViolations.clear();
  }
}

/** @internal */
export function configureMaterialContractAuditTestHooks(options?: {
  readonly onViolation?: ((detail: string) => void) | undefined;
  readonly throwOnViolation?: boolean | undefined;
}): void {
  materialContractAuditViolationHandler = options?.onViolation;
  materialContractAuditThrowOnViolation = options?.throwOnViolation === true;
  reportedMaterialContractViolations.clear();
}

/** @internal */
export function reportMaterialContractAuditViolation(dedupeKey: string, detail: string): void {
  if (reportedMaterialContractViolations.has(dedupeKey)) return;
  reportedMaterialContractViolations.add(dedupeKey);
  const msg = `[three-contract-audit] ${detail}`;
  if (materialContractAuditViolationHandler !== undefined) {
    materialContractAuditViolationHandler(msg);
  }
  if (materialContractAuditThrowOnViolation) {
    throw new Error(msg);
  }
  console.error(msg);
}
