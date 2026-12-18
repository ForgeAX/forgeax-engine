// @forgeax/engine-types — explicit public contract barrel.
// Domain definitions live in focused owners; this file only composes the stable
// package surface so consumers keep one import path.

import type { CatalogDiagnostic } from './asset-producer.js';
import type { CatalogEntry } from './catalog.js';
import type { MeshMaterialSlotTopologyEntry } from './mesh-contracts.js';

export * from './animation-contracts.js';
export * from './asset.js';
export * from './asset-error-contracts.js';
export * from './asset-errors.js';
export * from './asset-pods.js';
export type { AssetEnvelope, AssetRef, SceneEntityRef } from './asset-reference.js';
export type * from './asset-runtime.js';
export * from './asset-union-contracts.js';
export * from './audio-contracts.js';
export * from './font-contracts.js';
export * from './handle.js';
export * from './image-pack-contracts.js';
export * from './lighting.js';
export * from './material/index.js';
export * from './material-contracts.js';
export * from './media-contracts.js';
export { type LodScreenSizeInput, lodScreenSize, type MeshLodLevel } from './mesh.js';
export * from './mesh-contracts.js';
export * from './physics-contracts.js';
export * from './result.js';
export * from './scene-contracts.js';
export * from './subsurface-profile.js';
export * from './texture/index.js';
export * from './vfx.js';
export * from './water-contracts.js';

/** Build-only opaque byte store by string key (a host's derived data cache). */
export interface ByteCache {
  get(key: string): Uint8Array | undefined;
  put(key: string, bytes: Uint8Array): void;
}

/** First closed reference cycle in root and sibling order, including its repeated endpoint. */
export function findReferenceCycle<T>(
  roots: Iterable<T>,
  references: (id: T) => readonly T[] | ReadonlySet<T> | undefined,
): T[] | undefined {
  const positions = new Map<T, number>();
  const path: T[] = [];
  const pending = [roots[Symbol.iterator]()];
  while (pending.length > 0) {
    const current = pending[pending.length - 1] as Iterator<T>;
    const next = current.next();
    if (next.done) {
      pending.pop();
      if (path.length > 0) positions.set(path.pop() as T, -1);
      continue;
    }
    const id = next.value;
    const position = positions.get(id);
    if (position === undefined) {
      const children = references(id);
      if (children && ('length' in children ? children.length : children.size)) {
        positions.set(id, path.length);
        path.push(id);
        pending.push(children.values());
      } else positions.set(id, -1);
    } else if (position >= 0) return [...path.slice(position), id];
  }
  return undefined;
}

/** Spring stiffness expressed as natural frequency (Hz) and damping ratio. */
export interface DeformableSpringParams {
  readonly naturalFrequency: number;
  readonly dampingRatio: number;
}

/** Shared particle and contact physics properties for cloth and flesh assets. */
export interface DeformableCommonPhysics {
  readonly particleMass?: number;
  readonly particleRadius?: number;
  readonly linearDamping?: number;
  readonly friction?: number;
  readonly restitution?: number;
  readonly selfContacts?: boolean;
}

/** Named fabrics. Each supplies every cloth value that is not authored explicitly. */
export type ClothPreset = 'silk' | 'cotton' | 'denim' | 'leather' | 'rubber';

/**
 * Physics properties authored on a cloth asset. An empty block, or none, is `cotton`: it hangs
 * at its authored size and settles, at any control-mesh resolution. `preset` and `arealDensity`
 * are the ordinary controls; the per-node fields override what they derive.
 */
export interface ClothPhysics extends DeformableCommonPhysics {
  /** Named fabric. Default `cotton`. */
  readonly preset?: ClothPreset;
  /** Mass per unit area in kg/m². Node mass is derived from the mesh area. */
  readonly arealDensity?: number;
  /** Per-node stretch spring. Overrides the preset's resolution-independent stiffness. */
  readonly stretch?: DeformableSpringParams;
  readonly bend?: DeformableSpringParams;
  /** Optional anisotropic warp/weft/shear weave; replaces uniform stretch when set. */
  readonly anisotropic?: {
    readonly warp: DeformableSpringParams;
    readonly weft: DeformableSpringParams;
    readonly shear: DeformableSpringParams;
  };
  /**
   * Resist stretching only: the sheet folds, drapes and streams freely, like a flag or a net,
   * but may keep moving after it has been disturbed. The default is threads that resist both
   * ways with softer diagonal (shear) springs: stiffer in its own plane, and it comes to rest.
   */
  readonly tensionOnly?: boolean;
  /** Surface collider faces both ways. Default keeps the solver's one-sided flags. */
  readonly oriented?: boolean;
  /** Radius of the per-particle surface ball. Default stays the backend's 0.05. */
  readonly surfaceRadius?: number;
  /** Contact skin on the surface collider. */
  readonly contactSkin?: number;
  /** Extra PGS iterations for this soft body. */
  readonly additionalIterations?: number;
}

/** Constitutive physics properties authored on a tetrahedral flesh asset. */
export interface FleshPhysics extends DeformableCommonPhysics {
  readonly solver?: 'constraints' | 'fem';
  readonly cellModel?: 'volume' | 'corotational' | 'neohookean';
  readonly stretch?: DeformableSpringParams;
  readonly volumeSoftness?: DeformableSpringParams;
  readonly shapeMatchingSoftness?: DeformableSpringParams;
  readonly youngModulus?: number;
  readonly poissonRatio?: number;
  readonly elasticDampingRatio?: number;
  readonly deformationDamping?: number;
  readonly volumePreservation?: boolean;
  readonly volumeFactor?: number;
  readonly plasticYield?: number;
  readonly plasticCreep?: number;
  readonly plasticMax?: number;
}

/** Control-node annotations authored alongside rest topology (indices in 0..N-1). */
export interface DeformableTopologyAnnotations {
  readonly pinnedNodes?: readonly number[];
  readonly anchors?: Readonly<Record<string, readonly number[]>>;
}

/** Single-layer triangular surface, baked in the display mesh's local space. */
export interface ClothAsset extends DeformableTopologyAnnotations {
  readonly kind: 'cloth';
  readonly version: 1;
  readonly meshGuid: string;
  readonly meshSignature: string;
  readonly rest: readonly number[];
  readonly triangles: readonly number[];
  /** Structural edges (pairs). Omit to let the solver derive them from triangles. */
  readonly edges?: readonly number[];
  /** Bend edges (pairs). Omit to derive skip-one edges from the triangles. */
  readonly bendEdges?: readonly number[];
  readonly bindings: readonly number[];
  /**
   * Number of control-triangle influences per display vertex (1..5, UE `ClothNumInfluencesPerVertex`).
   * Omit (or 1) for single-influence bindings (10 floats per vertex).
   * When > 1, `bindings` stores `influencesPerVertex` packed 10-float entries per vertex weighted by `bindingWeights`.
   */
  readonly influencesPerVertex?: number;
  /** Normalized per-influence weights (length = bindings.length / 10); present when `influencesPerVertex > 1`. */
  readonly bindingWeights?: readonly number[];
  readonly physics?: ClothPhysics;
}

/** Embedded LOD0 display surface in a positively oriented tetrahedral control volume. */
export interface FleshAsset extends DeformableTopologyAnnotations {
  readonly kind: 'flesh';
  readonly version: 1;
  readonly meshGuid: string;
  readonly meshSignature: string;
  readonly rest: readonly number[];
  readonly tetrahedra: readonly number[];
  readonly bindings: readonly number[];
  readonly physics?: FleshPhysics;
}

/** Non-cryptographic FNV-1a recurrence over numeric words (bytes are one case). */
export function fnv1a32(values: Iterable<number>): number {
  let hash = 0x811c9dc5;
  for (const value of values) hash = Math.imul(hash ^ value, 0x01000193);
  return hash >>> 0;
}

/** FNV-1a over JavaScript UTF-16 code units, not UTF-8 bytes or code points. */
export function fnv1aUtf16(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++)
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193);
  return hash >>> 0;
}

/** The response operations consumed by Catalog, Pack and binary asset readers. */
export interface PackageResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly bodyUsed?: boolean;
  readonly body?: { cancel(): Promise<void> } | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  json(): Promise<unknown>;
  text(): Promise<string>;
  readonly headers: { get(name: string): string | null };
}

/** Resource options shared by DOM and native hosts. */
export interface PackageRequest {
  readonly method?: string;
  readonly signal?: AbortSignal | null;
  readonly cache?: 'default' | 'reload' | 'no-store';
  readonly headers?: Readonly<Record<string, string>>;
}

/** Browser fetch satisfies this contract; native hosts need no DOM Request/Response objects. */
export type PackageFetcher = (url: string, init?: PackageRequest) => Promise<PackageResponse>;

/** Source material facts shared by mesh and sidecar producers. */
export interface MeshMaterialSlotSource {
  readonly guidByIndex?: ReadonlyMap<number, string>;
  readonly nameByIndex?: ReadonlyMap<number, string>;
  readonly sourceKeyByIndex?: ReadonlyMap<number, string>;
}

/** Assign one stable slot per source material, in first-use order. */
export function createMeshMaterialSlotTable(prefix: string, source: MeshMaterialSlotSource = {}) {
  const slots: MeshMaterialSlotTopologyEntry[] = [];
  const slotByMaterial = new Map<number | null, number>();
  const usedNames = new Set<string>();
  return {
    slots,
    slotFor(materialIndex: number | null): number {
      const existing = slotByMaterial.get(materialIndex);
      if (existing !== undefined) return existing;
      const rawName =
        materialIndex === null
          ? 'Default'
          : (source.nameByIndex?.get(materialIndex) ?? `Material_${materialIndex}`);
      const base = rawName.trim() || 'Material';
      let slotName = base;
      let suffix = 2;
      while (usedNames.has(slotName)) slotName = `${base}_${suffix++}`;
      usedNames.add(slotName);
      const defaultMaterialGuid =
        materialIndex === null ? undefined : source.guidByIndex?.get(materialIndex);
      const slot = slots.length;
      slots.push({
        slotName,
        sourceKey:
          materialIndex === null
            ? `${prefix}:default`
            : (source.sourceKeyByIndex?.get(materialIndex) ??
              `${prefix}:material:${materialIndex}`),
        ...(defaultMaterialGuid === undefined ? {} : { defaultMaterialGuid }),
      });
      slotByMaterial.set(materialIndex, slot);
      return slot;
    },
  };
}

/** Versioned wire shape shared by the asset producer and browser consumers. */
export const RUNTIME_ASSET_BINDING_SCHEMA = 'runtime-asset-binding-v1' as const;
export const RUNTIME_CATALOG_SNAPSHOT_SCHEMA = 'runtime-catalog-snapshot-v1' as const;

export type RuntimeScopeStatus = 'unbound' | 'transitioning' | 'ready' | 'degraded' | 'unavailable';

export interface RuntimeCatalogRoot {
  readonly root: string;
  readonly catalogPrefix: string;
}

export interface RuntimeAssetBinding {
  readonly schemaVersion: typeof RUNTIME_ASSET_BINDING_SCHEMA;
  readonly gameId: string;
  readonly scopeId: string;
  readonly generation: number;
  readonly status: RuntimeScopeStatus;
  readonly catalogUrl: string;
  readonly importUrlBase: string;
  readonly packageUrlBase: string;
  readonly catalogRoots?: readonly RuntimeCatalogRoot[];
  readonly authority?: 'authoritative' | 'degraded';
  readonly diagnostics?: readonly CatalogDiagnostic[];
}

export interface RuntimeCatalogSnapshot {
  readonly schemaVersion: typeof RUNTIME_CATALOG_SNAPSHOT_SCHEMA;
  readonly scopeId: string;
  readonly generation: number;
  readonly authority: 'authoritative' | 'degraded';
  readonly entries: readonly CatalogEntry[];
  readonly diagnostics: readonly CatalogDiagnostic[];
}

export function runtimeScopePath(
  binding: Pick<RuntimeAssetBinding, 'scopeId' | 'generation'>,
  suffix = '',
): string {
  const normalized = suffix.length === 0 ? '' : `/${suffix.replace(/^\/+/, '')}`;
  return `/__pack/scopes/${encodeURIComponent(binding.scopeId)}/${binding.generation}${normalized}`;
}

export function createStandaloneRuntimeAssetBinding(
  gameId: string,
  scopeId = gameId,
  basePath = '',
): RuntimeAssetBinding {
  const normalizedBase = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
  const identity = { scopeId, generation: 1 } as const;
  const scopedPath = runtimeScopePath(identity);
  const prefix =
    normalizedBase.length === 0
      ? ''
      : normalizedBase.startsWith('/')
        ? normalizedBase
        : `/${normalizedBase}`;
  return {
    schemaVersion: RUNTIME_ASSET_BINDING_SCHEMA,
    gameId,
    scopeId,
    generation: identity.generation,
    status: 'ready',
    catalogUrl: `${prefix}${scopedPath}/catalog.json`,
    importUrlBase: `${prefix}${scopedPath}/import`,
    packageUrlBase: prefix,
  };
}
