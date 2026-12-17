import { defineResource } from '@forgeax/engine-ecs';
import type { MeshAsset } from '@forgeax/engine-types';

/** Byte layout and content hashes of one draw's packed WaterMesh instance records. */
export type WaterMeshLayoutRow = Readonly<{
  schemaVersion: number;
  strideBytes: number;
  offsets: Readonly<Record<string, number>>;
  byteLength: number;
  coverageByteLength: number;
  layoutHash: string;
  dataHash: string;
  coverageDataHash: string;
}>;

/** One material bucket of a zone whose tiles and indirect arguments are produced on the GPU. */
export type WaterGpuMeshDraw = Readonly<{
  zoneKey: string;
  materialBucket: number;
  viewIndex: number;
  viewCount: number;
  materialCount: number;
  tileCapacity: number;
  sourceBodies: readonly Readonly<{ guid: string; generation: number }>[];
}>;

export type WaterTargetFormat = 'rgba16float' | 'rgba32float';

/** Generation-qualified body and zone a water row belongs to. */
export type WaterBodyOwner = Readonly<{
  guid: string;
  generation: number;
  worldIdentity: string;
  zoneGeneration: number;
  zoneGuid?: string;
  targetFormat?: WaterTargetFormat;
}>;

/** A display view the WaterMesh is selected for. */
export type WaterMeshSelectionView = Readonly<{
  viewIdentity: string;
  position: ArrayLike<number>;
  frustumPlanes:
    | readonly Readonly<{ normal: readonly [number, number, number]; distance: number }>[]
    | undefined;
}>;

/** One WaterMesh draw of an owner in a view, before the renderer resolves its material. */
export type WaterMeshDrawSelection = Readonly<{
  materialGuid: string;
  /** Stable within its owner and view. */
  drawKey: string | readonly [zoneKey: string, materialBucket: number];
  mesh: MeshAsset;
  localAabb: Float32Array;
  instanceCount: number;
  bytes: Uint8Array;
  coverageBytes: Uint8Array;
  layout: WaterMeshLayoutRow;
  transitionTargets: readonly Readonly<{
    instanceIndex: number;
    bodyGuid: string;
    bodyGeneration: number;
  }>[];
  gpu?: WaterGpuMeshDraw;
}>;

/** A body the WaterMesh draws in at least one view. */
export interface WaterMeshOwnerSelection {
  /** The Scene entity the body names. */
  readonly entity: number;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly zoneGuid: string;
  readonly zoneGeneration: number;
  readonly targetFormat: WaterTargetFormat;
  /** Views the owner was selected in, sorted. */
  readonly viewIdentities: readonly string[];
  draws(viewIdentity: string): readonly WaterMeshDrawSelection[];
}

export type WaterMeshSelection = Readonly<{
  owners: readonly WaterMeshOwnerSelection[];
  /** Preparation failures in the order they were found. */
  failures: readonly Readonly<{ tag: string; expected: string; actual?: string }>[];
}>;

/** The water-side facts one WaterMesh extraction starts from. */
export interface WaterMeshInput {
  /** A body contributes to the WaterMesh. */
  readonly bodiesPresent: boolean;
  /** The Scene entity each accepted body names, in body order. */
  readonly bodyEntities: readonly (number | undefined)[];
  /** Material GUIDs the bodies and zones name, sorted. */
  readonly materialGuids: readonly string[];
  /** Every water-side fact a selection depends on. */
  readonly key: string;
  /** Entities of bound bodies that contribute to the WaterMesh. */
  meshEntities(): readonly number[];
  /** Builds each view's zone publications and groups their draws by owner. */
  select(
    worldIdentity: string,
    views: readonly WaterMeshSelectionView[],
    visibleMeshEntities: ReadonlySet<number>,
  ): WaterMeshSelection;
  /** The bound body and zone of an entity, for an owner that selected no draw. */
  boundOwner(
    entity: number,
    worldIdentity: string,
  ):
    | (WaterBodyOwner & { readonly zoneGuid: string; readonly targetFormat: WaterTargetFormat })
    | undefined;
}

/**
 * Engine-owned: what a renderer asks the water install of a World. The water Scene install
 * provides it beside its water system; extraction, publication and material admission read it.
 */
export interface WaterRenderSource {
  /** Advances with every accepted change to the water scene. */
  readonly sceneGeneration: number;
  /** Visits each accepted body with the entity it names and its bound zone. */
  forEachBody(
    visit: (
      entity: number | undefined,
      generation: number,
      zoneGuid: string | undefined,
      zoneGeneration: number,
    ) => void,
  ): void;
  /** GUIDs of the assets the accepted bodies resolved themselves. */
  dependencyGuids(): readonly string[];
  /** The owner a mesh row binds its water material to; none for a body drawn by the WaterMesh. */
  materialOwner(entity: number, worldIdentity: string): WaterBodyOwner | undefined;
  /** Bodies whose surface uses the material. */
  materialSourceBodies(
    materialGuid: string,
  ): readonly Readonly<{ guid: string; generation: number }>[];
  /** The body has a Baked source of its current generation. */
  hasBakedQueryGrid(bodyGuid: string, bodyGeneration: number): boolean;
  /** A body still waits for the material it names. */
  materialDependencyPending(
    bodyGuid: string,
    bodyGeneration: number,
    materialGuid: string,
  ): boolean;
  /** Reads the facts for the listed display views; view state of other views can be retired. */
  meshInput(viewIdentities: readonly string[], retireOtherViews: boolean): WaterMeshInput;
}

export const WaterRenderSource = defineResource<WaterRenderSource>('WaterRenderSource');
