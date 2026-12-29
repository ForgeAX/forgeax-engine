import { err, ok, type Result } from '@forgeax/engine-types';
import {
  createRustEditMesh,
  KERNEL_CORNER_CHANNELS,
  type KernelError,
  type RustEditMesh,
  rustMeshDecodeFxem,
} from '@forgeax/modeling-kernel/poly';
import { type ModelingError, type ModelingErrorCode, modelingError } from './errors';
import { encodeDenseSnapshotWithMaps } from './fxem';
import { debugValidate, InvariantError, invariantChecksEnabled } from './invariants';
import { type CornerChannelName, EditMesh, NONE, nextPatchId, takeMeshState } from './mesh';
import type { Domain, Selector } from './selectors';

/** Opaque handle to a point-in-time mesh snapshot owned by an EditMeshStore. */
export interface MeshSnapshotToken {
  readonly id: number;
}

/** Zero-copy view of one per-corner attribute channel (uv0..uv7 / color). */
export interface CornerChannelView {
  readonly dim: number;
  readonly values: Float32Array;
  readonly set: Uint8Array;
}

/**
 * Zero-copy SoA views over the editable half-edge mesh.
 *
 * Views stay valid until a topology mutator triggers backing reallocation
 * (signaled by `memoryGeneration` advancing). Pure geometry loops may hoist
 * `pos` once; topology loops must re-read `store.views()` after growth.
 */
export interface EditMeshSoaViews {
  readonly memoryGeneration: number;
  readonly vertexHighWater: number;
  readonly halfHighWater: number;
  readonly faceHighWater: number;
  readonly tagWords: number;
  readonly pos: Float64Array;
  readonly vGen: Uint32Array;
  readonly hVert: Int32Array;
  readonly hNext: Int32Array;
  readonly hPrev: Int32Array;
  readonly hFace: Int32Array;
  readonly eFlags: Uint8Array;
  readonly fHalf: Int32Array;
  readonly fLen: Int32Array;
  readonly fGen: Uint32Array;
  readonly fMaterial: Int32Array;
  readonly fLabel: Int32Array;
  readonly fRole: Int32Array;
  readonly fFlags: Uint8Array;
  readonly fTags: Uint32Array;
}

/**
 * Unified storage abstraction for editable half-edge meshes.
 *
 * Both `TsEditMeshStore` (pure TS) and `RustEditMeshStore` (WASM/Native linear
 * memory) implement this contract so retained TS operators can execute
 * zero-copy directly against either backing without FXEM round-trips.
 */
export interface EditMeshStore {
  readonly backend: 'rust' | 'ts';
  readonly topologyStamp: number;
  readonly shapeStamp: number;
  readonly vertexCount: number;
  readonly faceCount: number;
  readonly edgeCount: number;

  views(): EditMeshSoaViews;
  channelViews(name: CornerChannelName): CornerChannelView | undefined;
  bumpShapeStamp(): void;

  addVertex(x: number, y: number, z: number): number;
  removeVertex(v: number): void;
  setPosition(v: number, x: number, y: number, z: number): void;
  addFace(loop: readonly number[], material?: number): Result<number, ModelingError>;
  removeFace(f: number): void;
  findHalf(a: number, b: number): number;
  ensureChannel(name: CornerChannelName): void;
  deleteChannel(name: CornerChannelName): void;
  setCorner(name: CornerChannelName, h: number, value: ArrayLike<number>): void;

  internTag(name: string, create: boolean): number;
  internLabel(name: string): number;
  internRole(name: string): number;
  internMaterial(name: string): number;

  takeSnapshot(): MeshSnapshotToken;
  restoreSnapshot(token: MeshSnapshotToken): void;
  releaseSnapshot(token: MeshSnapshotToken): void;
  dispose(): void;
}

const ALIVE = 0x80000000;

/** A kernel cardinality failure named by the selector expression, as the reference names it. */
function selectorError<D extends Domain>(
  selector: Selector<D>,
  error: ModelingError,
): ModelingError {
  if (error.code === 'model-selection-empty') {
    return modelingError(
      error.code,
      `selector ${selector.description} matches at least one ${selector.domain}`,
      { selector: selector.description },
    );
  }
  if (error.code === 'model-selection-cardinality') {
    return modelingError(error.code, `selector ${selector.description}: ${error.expected}`, {
      ...error.detail,
      selector: selector.description,
    });
  }
  return error;
}

export function kernelErrorToModelingError(error: KernelError): ModelingError {
  const codeMap: Readonly<Record<string, ModelingErrorCode>> = {
    'kernel-invalid-argument': 'model-invalid-argument',
    'kernel-invalid-value': 'model-invalid-argument',
    'kernel-invalid-handle': 'model-internal',
    'kernel-precondition': 'model-precondition',
    'kernel-degenerate': 'model-degenerate',
    'kernel-selection-empty': 'model-selection-empty',
    'kernel-selection-cardinality': 'model-selection-cardinality',
    'kernel-work-budget': 'model-work-budget',
    'kernel-cancelled': 'model-cancelled',
    'kernel-capability-unavailable': 'model-capability-unavailable',
    'kernel-internal': 'model-internal',
    'kernel-op-no-effect': 'model-op-no-effect',
  };
  const code = codeMap[error.code] ?? 'model-internal';
  const hint =
    code === 'model-capability-unavailable' && error.field === 'wasm'
      ? 'call await loadModelingKernel() (full modeling ops including bevel, shell, loft, UV unwrap/auto, bake) or await loadModelingKernelPoly() (lightweight polyhedral/boolean ops) before running modeling operations in browser or Worker code'
      : code === 'model-capability-unavailable' &&
          error.field === 'method' &&
          error.reason.includes('loadModelingKernel()')
        ? 'switch initialization from loadModelingKernelPoly() to await loadModelingKernel() before starting modeling sessions that use bevel, shell, loft, NURBS, UV unwrap/auto, or bake'
        : undefined;
  return modelingError(
    code,
    error.reason,
    {
      field: error.field,
      kernelCode: error.code,
      ...error.detail,
    },
    hint,
  );
}

/**
 * Rust/WASM-backed `EditMeshStore` implementing the unified storage contract
 * with zero-copy SoA views directly into WASM linear memory.
 */
export class RustEditMeshStore implements EditMeshStore {
  readonly backend = 'rust' as const;
  private nextSnapshotId = 1;
  private readonly snapshots = new Map<number, RustEditMesh>();
  readonly tagNames: string[] = [];
  readonly labelNames: string[] = [''];
  readonly roleNames: string[] = [''];
  readonly materialNames: string[] = ['Default'];
  private readonly tagIndexMap = new Map<string, number>();
  private readonly labelIndexMap = new Map<string, number>([['', 0]]);
  private readonly roleIndexMap = new Map<string, number>([['', 0]]);
  private readonly materialIndexMap = new Map<string, number>([['Default', 0]]);

  readonly rustMesh: RustEditMesh;

  constructor(rustMesh: RustEditMesh) {
    this.rustMesh = rustMesh;
  }

  get topologyStamp(): number {
    return this.rustMesh.counts().topologyStamp;
  }

  get shapeStamp(): number {
    return this.rustMesh.counts().shapeStamp;
  }

  get vertexCount(): number {
    return this.rustMesh.counts().vertexCount;
  }

  get faceCount(): number {
    return this.rustMesh.counts().faceCount;
  }

  get edgeCount(): number {
    return this.rustMesh.counts().edgeCount;
  }

  views(): EditMeshSoaViews {
    return this.rustMesh.views();
  }

  channelViews(name: CornerChannelName): CornerChannelView | undefined {
    return this.rustMesh.channelViews(name);
  }

  bumpShapeStamp(): void {
    // Rust mutators automatically bump shapeStamp; explicit no-op for direct pos writes
    // until a dedicated FFI stamp bump is needed.
  }

  addVertex(x: number, y: number, z: number): number {
    const res = this.rustMesh.addVertex(x, y, z);
    if (!res.ok) throw new RangeError(res.error.reason);
    return res.value;
  }

  removeVertex(v: number): void {
    this.rustMesh.removeVertex(v);
  }

  setPosition(v: number, x: number, y: number, z: number): void {
    this.rustMesh.setPosition(v, x, y, z);
  }

  addFace(loop: readonly number[], material = 0): Result<number, ModelingError> {
    const res = this.rustMesh.addFace(loop, material);
    return res.ok ? ok(res.value) : err(kernelErrorToModelingError(res.error));
  }

  removeFace(f: number): void {
    this.rustMesh.removeFace(f);
  }

  findHalf(a: number, b: number): number {
    return this.rustMesh.findHalf(a, b);
  }

  ensureChannel(_name: CornerChannelName): void {
    // Channels allocate lazily on first setCorner in Rust EditMesh.
  }

  deleteChannel(name: CornerChannelName): void {
    this.rustMesh.deleteChannel(name);
  }

  setCorner(name: CornerChannelName, h: number, value: ArrayLike<number>): void {
    this.rustMesh.setCorner(name, h, value);
  }

  internTag(name: string, create: boolean): number {
    const existing = this.tagIndexMap.get(name);
    if (existing !== undefined) return existing;
    if (!create) return -1;
    const idx = this.rustMesh.internTag(name, true);
    if (idx >= 0) {
      if (idx >= this.tagNames.length) this.tagNames[idx] = name;
      this.tagIndexMap.set(name, idx);
    }
    return idx;
  }

  internLabel(name: string): number {
    const existing = this.labelIndexMap.get(name);
    if (existing !== undefined) return existing;
    const idx = this.rustMesh.internLabel(name);
    if (idx >= 0) {
      if (idx >= this.labelNames.length) this.labelNames[idx] = name;
      this.labelIndexMap.set(name, idx);
    }
    return idx;
  }

  internRole(name: string): number {
    const existing = this.roleIndexMap.get(name);
    if (existing !== undefined) return existing;
    const idx = this.rustMesh.internRole(name);
    if (idx >= 0) {
      if (idx >= this.roleNames.length) this.roleNames[idx] = name;
      this.roleIndexMap.set(name, idx);
    }
    return idx;
  }

  internMaterial(name: string): number {
    const existing = this.materialIndexMap.get(name);
    if (existing !== undefined) return existing;
    const idx = this.rustMesh.internMaterial(name);
    if (idx >= 0) {
      if (idx >= this.materialNames.length) this.materialNames[idx] = name;
      this.materialIndexMap.set(name, idx);
    }
    return idx;
  }

  /** Register names already interned in Rust `EditMesh` so JS mirror tables stay 1:1. */
  registerRustNames(names: RustNameTableSnapshot): void {
    if (names.tags !== undefined) {
      for (const name of names.tags) this.internTag(name, true);
    }
    if (names.labels !== undefined) {
      for (const name of names.labels) this.internLabel(name);
    }
    if (names.roles !== undefined) {
      for (const name of names.roles) this.internRole(name);
    }
    if (names.materials !== undefined) {
      for (const name of names.materials) this.internMaterial(name);
    }
  }

  /**
   * Synchronize JS name-table mirrors directly from Rust's canonical name tables without
   * issuing per-name FFI calls. Used after handle-returning or in-place Rust ops.
   */
  syncNamesFromRust(names: RustNameTableSnapshot): void {
    if (names.tags !== undefined) {
      replaceNameTable(this.tagNames, this.tagIndexMap, names.tags, undefined);
    }
    if (names.labels !== undefined) {
      replaceNameTable(this.labelNames, this.labelIndexMap, names.labels, '');
    }
    if (names.roles !== undefined) {
      replaceNameTable(this.roleNames, this.roleIndexMap, names.roles, '');
    }
    if (names.materials !== undefined) {
      replaceNameTable(this.materialNames, this.materialIndexMap, names.materials, 'Default');
    }
  }

  /** Pre-intern all name-table entries from `source` so Rust-side merges stay 1:1 with JS tables. */
  syncNameTablesFrom(source: RustEditMeshStore): void {
    for (const name of source.tagNames) this.internTag(name, true);
    for (let i = 1; i < source.labelNames.length; i++) {
      const name = source.labelNames[i];
      if (name !== undefined && name.length > 0) this.internLabel(name);
    }
    for (let i = 1; i < source.roleNames.length; i++) {
      const name = source.roleNames[i];
      if (name !== undefined && name.length > 0) this.internRole(name);
    }
    for (let i = 1; i < source.materialNames.length; i++) {
      const name = source.materialNames[i];
      if (name !== undefined && name.length > 0) this.internMaterial(name);
    }
  }

  /** Evaluate a pure-data `Selector` directly on the Rust FXSL v1 VM. */
  resolveSelector<D extends Domain>(selector: Selector<D>): Result<number[], ModelingError> {
    const encoded = selector.encode();
    if (!encoded.ok) return encoded;
    const res = this.rustMesh.evalFxsl(encoded.value, true);
    if (!res.ok) return err(selectorError(selector, kernelErrorToModelingError(res.error)));
    return ok(Array.from(res.value));
  }

  /** Evaluate a pure-data `Selector` without cardinality errors (used by `Model.count`). */
  evaluateSelector<D extends Domain>(selector: Selector<D>): Result<number[], ModelingError> {
    const encoded = selector.encode();
    if (!encoded.ok) return encoded;
    const res = this.rustMesh.evalFxsl(encoded.value, false);
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    return ok(Array.from(res.value));
  }

  takeSnapshot(): MeshSnapshotToken {
    const cloned = this.rustMesh.clone();
    if (!cloned.ok) throw new Error(cloned.error.reason);
    const id = this.nextSnapshotId++;
    this.snapshots.set(id, cloned.value);
    return { id };
  }

  restoreSnapshot(token: MeshSnapshotToken): void {
    const saved = this.snapshots.get(token.id);
    if (saved === undefined) return;
    const res = this.rustMesh.assignFrom(saved);
    if (!res.ok) throw new Error(res.error.reason);
  }

  releaseSnapshot(token: MeshSnapshotToken): void {
    const saved = this.snapshots.get(token.id);
    if (saved === undefined) return;
    saved.dispose();
    this.snapshots.delete(token.id);
  }

  dispose(): void {
    for (const snap of this.snapshots.values()) snap.dispose();
    this.snapshots.clear();
    this.rustMesh.dispose();
  }
}

export interface RustNameTableSnapshot {
  readonly tags?: readonly string[];
  readonly labels?: readonly string[];
  readonly roles?: readonly string[];
  readonly materials?: readonly string[];
}

function replaceNameTable(
  target: string[],
  indexMap: Map<string, number>,
  incoming: readonly string[],
  defaultZero: string | undefined,
): void {
  target.length = 0;
  indexMap.clear();
  if (incoming.length === 0 && defaultZero !== undefined) {
    target.push(defaultZero);
    indexMap.set(defaultZero, 0);
    return;
  }
  for (let i = 0; i < incoming.length; i++) {
    const name = incoming[i] ?? '';
    target.push(name);
    if (!indexMap.has(name)) indexMap.set(name, i);
  }
}

/**
 * Adopt an already-populated `RustEditMesh` handle directly into a `RustEditMeshStore`,
 * populating JS mirror name tables with zero vertex/face/corner iteration and zero per-name FFI.
 */
export function adoptRustMesh(
  rustMesh: RustEditMesh,
  names?: RustNameTableSnapshot,
): RustEditMeshStore {
  const store = new RustEditMeshStore(rustMesh);
  if (names !== undefined) store.syncNamesFromRust(names);
  return store;
}

/** Decode FXEM v1 bytes directly into a fresh `RustEditMeshStore` without JS `EditMesh` decoding. */
export function decodeFxemToRustStore(bytes: Uint8Array): Result<RustEditMeshStore, ModelingError> {
  const created = createRustEditMesh();
  if (!created.ok) return err(kernelErrorToModelingError(created.error));
  const decoded = rustMeshDecodeFxem(created.value, bytes);
  if (!decoded.ok) {
    created.value.dispose();
    return err(kernelErrorToModelingError(decoded.error));
  }
  if (!decoded.value.ok) {
    created.value.dispose();
    const e = decoded.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.message, e.detail, e.hint ?? undefined),
    );
  }
  return ok(adoptRustMesh(created.value, decoded.value.names));
}

function tryBulkSyncTsToRust(source: EditMesh): RustEditMeshStore | undefined {
  const { freeVertices, freeEdges, freeFaces } = source._bookkeeping();
  if (freeVertices.length > 0 || freeEdges.length > 0 || freeFaces.length > 0) return undefined;
  const { bytes } = encodeDenseSnapshotWithMaps(source);
  const decoded = decodeFxemToRustStore(bytes);
  return decoded.ok ? decoded.value : undefined;
}

/** Create a Rust-backed `EditMeshStore`. */
export function createEditMeshStore(): Result<EditMeshStore, ModelingError> {
  const mesh = createRustEditMesh();
  if (!mesh.ok) return err(kernelErrorToModelingError(mesh.error));
  return ok(new RustEditMeshStore(mesh.value));
}

export interface MeshSelectionMapping {
  readonly domain: 'face' | 'edge' | 'vert';
  readonly ids: number[];
}

/** Copy a TS `EditMesh` into a fresh `RustEditMeshStore` (lossless topology, attributes & corners). */
export function syncTsToRust(
  source: EditMesh,
  selection?: MeshSelectionMapping,
): Result<RustEditMeshStore, ModelingError> {
  if (selection === undefined && source.faceCount >= 64) {
    const bulk = tryBulkSyncTsToRust(source);
    if (bulk !== undefined) return ok(bulk);
  }
  const created = createRustEditMesh();
  if (!created.ok) return err(kernelErrorToModelingError(created.error));
  const store = new RustEditMeshStore(created.value);
  const rust = store.rustMesh;

  for (const name of source.tagNames) store.internTag(name, true);
  for (let i = 1; i < source.labelNames.length; i++) store.internLabel(source.labelNames[i] ?? '');
  for (let i = 1; i < source.roleNames.length; i++) store.internRole(source.roleNames[i] ?? '');
  for (let i = 1; i < source.materialNames.length; i++) {
    store.internMaterial(source.materialNames[i] ?? '');
  }

  const vMap = new Int32Array(source.vertexHighWater).fill(NONE);
  for (const v of source.vertices()) {
    const p = source.position(v);
    const rv = rust.addVertex(p[0], p[1], p[2]);
    if (!rv.ok) {
      store.dispose();
      return err(kernelErrorToModelingError(rv.error));
    }
    vMap[v] = rv.value;
    if (selection?.domain === 'vert') selection.ids[v] = rv.value;
  }

  // Pre-allocate edges in source.edges() order so half-edge ordering and polarity stay lossless.
  const srcEdges: number[] = [];
  const edgePairs: number[] = [];
  for (const e of source.edges()) {
    const a = vMap[source.hVert[e * 2] as number] as number;
    const b = vMap[source.hVert[e * 2 + 1] as number] as number;
    if (a === NONE || b === NONE || a === b) continue;
    srcEdges.push(e);
    edgePairs.push(a, b);
  }
  if (edgePairs.length > 0) {
    const reserved = rust.reserveEdges(edgePairs);
    if (!reserved.ok) {
      store.dispose();
      return err(kernelErrorToModelingError(reserved.error));
    }
  }

  const channelNames = [...source.channels.keys()];
  const facePairs: [number, number][] = [];
  for (const f of source.faces()) {
    const srcHalves = source.faceHalves(f);
    const loop = srcHalves.map((h) => vMap[source.hVert[h] as number] as number);
    const mat = source.fMaterial[f] as number;
    const rf = rust.addFace(loop, mat);
    if (!rf.ok) {
      store.dispose();
      return err(kernelErrorToModelingError(rf.error));
    }
    facePairs.push([f, rf.value]);
    if (selection?.domain === 'face') selection.ids[f] = rf.value;
  }

  // Write face metadata directly into WASM linear memory via zero-copy views.
  const views = rust.views();
  const tw = views.tagWords;
  for (const [sf, df] of facePairs) {
    views.fLabel[df] = source.fLabel[sf] as number;
    views.fRole[df] = source.fRole[sf] as number;
    views.fFlags[df] = source.fFlags[sf] as number;
    const copyWords = Math.min(source.tagWords, tw);
    for (let w = 0; w < copyWords; w++) {
      views.fTags[df * tw + w] = source.fTags[sf * source.tagWords + w] as number;
    }
  }

  // Copy edge flags (reserved in 1:1 source.edges() order).
  for (let destEdge = 0; destEdge < srcEdges.length; destEdge++) {
    const e = srcEdges[destEdge] as number;
    const ef = source.eFlags[e] as number;
    if (ef !== 0) views.eFlags[destEdge] = ef;
    if (selection?.domain === 'edge') selection.ids[e] = destEdge;
  }

  // A corner write may grow WASM memory. Resolve the destination loop before writing it.
  if (channelNames.length > 0) {
    const destinations: number[] = [];
    for (const [sf, df] of facePairs) {
      const srcHalves = source.faceHalves(sf);
      const view = rust.views();
      destinations.length = srcHalves.length;
      let h = view.fHalf[df] as number;
      for (let i = 0; i < srcHalves.length; i++) {
        destinations[i] = h;
        h = view.hNext[h] as number;
      }
      for (const [i, sh] of srcHalves.entries()) {
        for (const name of channelNames) {
          const value = source.corner(name, sh);
          if (value !== undefined) rust.setCorner(name, destinations[i] as number, value);
        }
      }
    }
  }

  return ok(store);
}

/**
 * Evaluate an author selector with its ordinary diagnostics and custom callback
 * support. The editable projection has dense IDs. Mutations still use Rust IDs.
 */
export function resolveAuthorSelector(
  source: RustEditMeshStore,
  selector: Selector<'face' | 'edge' | 'vert'>,
): Result<number[], ModelingError> {
  const sourceIds: number[] = [];
  const projected = projectRustMesh(source, { domain: selector.domain, ids: sourceIds });
  if (!projected.ok) return projected;
  const selected = selector.resolve(projected.value);
  if (invariantChecksEnabled()) {
    const violations = debugValidate(projected.value);
    if (violations.length > 0) throw new InvariantError(selector.description, violations);
  }
  return selected.ok ? mapSelectorIds(selector, selected.value, sourceIds) : selected;
}

export function mapSelectorIds(
  selector: Selector<'face' | 'edge' | 'vert'>,
  selected: readonly number[],
  mapping: readonly number[],
): Result<number[], ModelingError> {
  const ids: number[] = [];
  for (const id of selected) {
    const sourceId = mapping[id];
    if (sourceId === undefined) {
      return err(
        modelingError('model-invalid-argument', 'a custom selector returns live mesh IDs', {
          selector: selector.description,
          id,
        }),
      );
    }
    ids.push(sourceId);
  }
  return ok(ids);
}

/** Copy a `RustEditMeshStore`'s live SoA state into an existing TS `EditMesh`. */
export function syncRustToTs(
  source: RustEditMeshStore,
  target: EditMesh,
): Result<void, ModelingError> {
  const projected = projectRustMesh(source);
  if (!projected.ok) return projected;
  takeMeshState(target, projected.value);
  return ok(undefined);
}

export interface SnapshotReadOptions {
  /** Optional subset of per-corner channels to materialize (defaults to all active channels). */
  readonly attributes?: readonly CornerChannelName[];
}

/**
 * Independent, read-only `EditMesh` projection of a `Model` session at a fixed mutation version.
 * Mutating methods on this snapshot throw `ModelingError('model-precondition')` and never write back
 * to the originating `Model`. Calling `.clone()` produces an independent mutable `EditMesh`.
 */
export type ModelSnapshot = EditMesh & {
  readonly modelId: number;
  readonly version: number;
  readonly requestedAttributes: readonly CornerChannelName[];
};

const SNAPSHOT_MUTATORS = [
  'addVertex',
  'removeVertex',
  'setPosition',
  'addFace',
  'removeFace',
  'addTag',
  'setCorner',
  'assign',
  'ensureChannel',
  'deleteChannel',
] as const;

export function freezeReadOnlySnapshot(
  mesh: EditMesh,
  meta: {
    readonly modelId: number;
    readonly version: number;
    readonly requestedAttributes: readonly CornerChannelName[];
  },
): ModelSnapshot {
  const rejectMutation = (): never => {
    throw modelingError(
      'model-precondition',
      'read-only snapshot cannot mutate the modeling session',
      { modelId: meta.modelId, version: meta.version },
      'use model.editSnapshot(snapshot, fn) or model.importMesh(mesh)',
    );
  };
  Object.defineProperties(mesh, {
    modelId: { value: meta.modelId, enumerable: true, writable: false, configurable: false },
    version: { value: meta.version, enumerable: true, writable: false, configurable: false },
    requestedAttributes: {
      value: Object.freeze([...meta.requestedAttributes]),
      enumerable: true,
      writable: false,
      configurable: false,
    },
  });
  for (const methodName of SNAPSHOT_MUTATORS) {
    Object.defineProperty(mesh, methodName, {
      value: rejectMutation,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  const origTagIndex = EditMesh.prototype.tagIndex;
  Object.defineProperty(mesh, 'tagIndex', {
    value(name: string, create = false): number {
      if (create) return rejectMutation();
      return origTagIndex.call(mesh, name, false);
    },
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(mesh, 'nameIndex', {
    value(table: string[], name: string): number {
      const existing = table.indexOf(name);
      if (existing >= 0) return existing;
      return rejectMutation();
    },
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return mesh as ModelSnapshot;
}

export function projectStoreSnapshot(
  source: RustEditMeshStore | undefined,
  meta: {
    readonly modelId: number;
    readonly version: number;
    readonly attributes?: readonly CornerChannelName[];
  },
): ModelSnapshot {
  const requested =
    meta.attributes !== undefined
      ? [...meta.attributes]
      : source === undefined
        ? []
        : KERNEL_CORNER_CHANNELS.filter((name) => source.channelViews(name) !== undefined);
  if (source === undefined) {
    return freezeReadOnlySnapshot(new EditMesh(), {
      modelId: meta.modelId,
      version: meta.version,
      requestedAttributes: requested,
    });
  }
  const projected = projectRustMesh(source, undefined, meta.attributes);
  if (!projected.ok) throw projected.error;
  return freezeReadOnlySnapshot(projected.value, {
    modelId: meta.modelId,
    version: meta.version,
    requestedAttributes: requested,
  });
}

export function projectMutableMeshFromStore(
  source: RustEditMeshStore,
): Result<EditMesh, ModelingError> {
  return projectRustMesh(source);
}

function projectedChannels(
  source: RustEditMeshStore,
  allowedChannels?: readonly CornerChannelName[],
) {
  const activeChannels: {
    readonly name: CornerChannelName;
    readonly view: CornerChannelView;
  }[] = [];
  const channelFilter = allowedChannels === undefined ? undefined : new Set(allowedChannels);
  for (const name of KERNEL_CORNER_CHANNELS) {
    if (channelFilter !== undefined && !channelFilter.has(name)) continue;
    const chView = source.channelViews(name);
    if (chView !== undefined) activeChannels.push({ name, view: chView });
  }
  return activeChannels;
}

function projectRustMesh(
  source: RustEditMeshStore,
  selection?: MeshSelectionMapping,
  allowedChannels?: readonly CornerChannelName[],
): Result<EditMesh, ModelingError> {
  const next = new EditMesh();
  for (const name of source.tagNames) next.tagIndex(name, true);
  for (let i = 1; i < source.labelNames.length; i++) {
    next.nameIndex(next.labelNames, source.labelNames[i] ?? '');
  }
  for (let i = 1; i < source.roleNames.length; i++) {
    next.nameIndex(next.roleNames, source.roleNames[i] ?? '');
  }
  for (let i = 1; i < source.materialNames.length; i++) {
    next.nameIndex(next.materialNames, source.materialNames[i] ?? '');
  }

  const v = source.views();
  next.patchCount = nextPatchId(source.channelViews('domain'), v.halfHighWater);
  const vMap = new Int32Array(v.vertexHighWater).fill(NONE);
  for (let i = 0; i < v.vertexHighWater; i++) {
    if (((v.vGen[i] ?? 0) & ALIVE) === 0) continue;
    const dv = next.addVertex(v.pos[i * 3] ?? 0, v.pos[i * 3 + 1] ?? 0, v.pos[i * 3 + 2] ?? 0);
    vMap[i] = dv;
    if (selection?.domain === 'vert') selection.ids[dv] = i;
  }

  const activeChannels = projectedChannels(source, allowedChannels);

  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const start = v.fHalf[f] ?? NONE;
    if (start === NONE) continue;
    const srcHalves: number[] = [];
    const loop: number[] = [];
    let h = start;
    do {
      srcHalves.push(h);
      loop.push(vMap[v.hVert[h] ?? 0] ?? NONE);
      h = v.hNext[h] ?? NONE;
    } while (h !== start && h !== NONE);

    const added = next.addFace(loop, v.fMaterial[f] ?? 0);
    if (!added.ok) return added;
    const df = added.value;
    if (selection?.domain === 'face') selection.ids[df] = f;
    next.fLabel[df] = v.fLabel[f] ?? 0;
    next.fRole[df] = v.fRole[f] ?? 0;
    next.fFlags[df] = v.fFlags[f] ?? 0;
    const copyWords = Math.min(v.tagWords, next.tagWords);
    for (let w = 0; w < copyWords; w++) {
      next.fTags[df * next.tagWords + w] = v.fTags[f * v.tagWords + w] ?? 0;
    }
    if (activeChannels.length > 0) {
      const dstHalves = next.faceHalves(df);
      for (let i = 0; i < srcHalves.length; i++) {
        const sh = srcHalves[i] ?? 0;
        const dh = dstHalves[i] ?? 0;
        for (const { name, view } of activeChannels) {
          if ((view.set[sh] ?? 0) !== 0) {
            next.setCorner(name, dh, view.values.subarray(sh * view.dim, (sh + 1) * view.dim));
          }
        }
      }
    }
  }

  // Copy edge flags
  const edgeHW = v.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    const ef = v.eFlags[e] ?? 0;
    if (ef === 0 && selection?.domain !== 'edge') continue;
    const a = v.hVert[e * 2] ?? NONE;
    const b = v.hVert[e * 2 + 1] ?? NONE;
    if (a === NONE || b === NONE) continue;
    const dh = next.findHalf(vMap[a] ?? NONE, vMap[b] ?? NONE);
    if (dh === NONE) continue;
    const destEdge = dh >> 1;
    next.eFlags[destEdge] = ef;
    if (selection?.domain === 'edge') selection.ids[destEdge] = e;
  }

  return ok(next);
}
