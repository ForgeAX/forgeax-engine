import {
  defineComponent,
  type EntityHandle,
  type SchemaOf,
  type ShapeOf,
  type World,
} from '@forgeax/engine-ecs';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { XrSessionResource } from './components.js';
import { ok, type Result, type XrError, xrErr } from './errors.js';

export type XrEnvironmentBlendMode = 'opaque' | 'alpha-blend';
export type XrSpatialSurfaceKind = 'unknown' | 'floor' | 'ceiling' | 'wall' | 'table';

export const XrSpatialSurfaceKindValue = Object.freeze({
  unknown: 0,
  floor: 1,
  ceiling: 2,
  wall: 3,
  table: 4,
} as const);

/** Marks a world entity representing a reconstructed real-world MR spatial surface. */
export const XrSpatialMesh = defineComponent('XrSpatialMesh', {
  surfaceKind: {
    type: 'enum',
    default: XrSpatialSurfaceKindValue.unknown,
    labels: XrSpatialSurfaceKindValue,
  },
  meshVersion: { type: 'u32', default: 1 },
});
export type XrSpatialMeshData = ShapeOf<SchemaOf<typeof XrSpatialMesh>>;

export interface XrSpatialPlaneDesc {
  readonly id: string;
  readonly kind: XrSpatialSurfaceKind;
  readonly center: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
}

/**
 * Capability-gated MR Passthrough blend mode helper (`XR_ENVIRONMENT_BLEND_MODE_ALPHA_BLEND`).
 * Fails closed with `'xr-feature-not-enabled'` when the active OpenXR runtime does not
 * advertise passthrough capability.
 */
export function setXrEnvironmentBlendMode(
  session: XrSessionResource,
  mode: XrEnvironmentBlendMode,
): Result<XrEnvironmentBlendMode, XrError> {
  const wantPassthrough = mode === 'alpha-blend';
  const res = session.setPassthrough(wantPassthrough);
  if (!res.ok) {
    return res;
  }
  return ok(mode);
}

/**
 * Spawns an ECS `XrSpatialMesh` entity representing a reconstructed real-world
 * surface (e.g. a physical desk plane from `XR_FB_scene` / Spatial Mesh) ready to
 * receive a static Rapier3D collider.
 */
export function spawnXrSpatialSurfaceEntity(world: World, desc: XrSpatialPlaneDesc): EntityHandle {
  return world
    .spawn(
      {
        component: Transform,
        data: { pos: new Float32Array([desc.center[0], desc.center[1], desc.center[2]]) },
      },
      { component: GlobalTransform, data: {} },
      {
        component: XrSpatialMesh,
        data: { surfaceKind: XrSpatialSurfaceKindValue[desc.kind], meshVersion: 1 },
      },
    )
    .unwrap();
}

export interface XrSpatialAnchorRecord {
  readonly uuid: string;
  readonly label: string;
  readonly position: readonly [number, number, number];
  readonly quaternion: readonly [number, number, number, number];
  readonly createdAtMs: number;
}

/**
 * Capability-gated persistent Spatial Anchor store (Tier 1 deterministic persistence
 * and OpenXR `XR_FB_spatial_entity_storage` / `XR_EXT_spatial_anchor` contract).
 */
export class XrSpatialAnchorStore {
  private readonly anchors = new Map<string, XrSpatialAnchorRecord>();
  private nextSeq = 1;

  constructor(private readonly supported: boolean) {}

  createAnchor(
    label: string,
    position: readonly [number, number, number],
    quaternion: readonly [number, number, number, number] = [0, 0, 0, 1],
    nowMs = Date.now(),
  ): Result<XrSpatialAnchorRecord, XrError> {
    if (!this.supported) {
      return xrErr(
        'xr-feature-not-enabled',
        'spatial anchor capability enabled on OpenXR runtime',
        'Check session capabilities before creating persistent spatial anchors',
      );
    }
    const uuid = `xr-anchor-${String(this.nextSeq++).padStart(6, '0')}`;
    const record: XrSpatialAnchorRecord = Object.freeze({
      uuid,
      label,
      position: Object.freeze([position[0], position[1], position[2]] as const),
      quaternion: Object.freeze([
        quaternion[0],
        quaternion[1],
        quaternion[2],
        quaternion[3],
      ] as const),
      createdAtMs: nowMs,
    });
    this.anchors.set(uuid, record);
    return ok(record);
  }

  getAnchor(uuid: string): XrSpatialAnchorRecord | undefined {
    return this.anchors.get(uuid);
  }

  listAnchors(): readonly XrSpatialAnchorRecord[] {
    return [...this.anchors.values()];
  }

  deleteAnchor(uuid: string): boolean {
    return this.anchors.delete(uuid);
  }

  serializeJson(): string {
    return JSON.stringify([...this.anchors.values()]);
  }

  loadFromJson(json: string): Result<number, XrError> {
    if (!this.supported) {
      return xrErr(
        'xr-feature-not-enabled',
        'spatial anchor capability enabled on OpenXR runtime',
        'Check session capabilities before loading persistent spatial anchors',
      );
    }
    try {
      const parsed = JSON.parse(json) as unknown;
      if (!Array.isArray(parsed)) {
        return xrErr(
          'xr-abi-version-mismatch',
          'JSON array of XrSpatialAnchorRecord',
          'Serialized spatial anchor payload is not an array',
        );
      }
      this.anchors.clear();
      for (const item of parsed) {
        if (
          typeof item !== 'object' ||
          item === null ||
          typeof (item as XrSpatialAnchorRecord).uuid !== 'string'
        ) {
          continue;
        }
        const rec = item as XrSpatialAnchorRecord;
        this.anchors.set(rec.uuid, Object.freeze({ ...rec }));
      }
      return ok(this.anchors.size);
    } catch (thrown) {
      return xrErr(
        'xr-abi-version-mismatch',
        'valid JSON spatial anchor snapshot',
        thrown instanceof Error ? thrown.message : String(thrown),
      );
    }
  }
}
