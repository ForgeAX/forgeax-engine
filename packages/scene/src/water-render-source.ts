import { defineResource } from '@forgeax/engine-ecs';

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
}

export const WaterRenderSource = defineResource<WaterRenderSource>('WaterRenderSource');
