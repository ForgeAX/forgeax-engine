import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import { ANTIALIAS_MSAA, VisibilityStateValue, perspective } from '@forgeax/engine/render';
import type { AssetGuid, MeshAsset, SceneAsset, SceneEntity } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import {
  DEFAULT_SANCTUARY_FOG_CONFIG,
  GOD_RAY_SHAFT_PLACEMENTS,
  SANCTUARY_ATMOSPHERE_ENTITY_NAMES,
  buildWindowGodRayCardMesh,
} from './lighting/atmosphere.pack.ts';
import {
  PRIMARY_ROSE_WINDOW_SPOT_CONFIG,
  SIDE_LANCET_SPOT_CONFIGS,
} from './lighting/light-function.pack.ts';
import { DEFAULT_SANCTUARY_POST_FX_CONFIG } from './lighting/post-process.pack.ts';
import {
  FULL_MOON_DISC_PLACEMENT,
  SANCTUARY_SKYBOX_CONFIG,
  SANCTUARY_SKYLIGHT_CONFIG,
} from './lighting/sky-overcast.pack.ts';
import archPack from './meshes/architecture.pack.ts';
import focalPack from './meshes/focal-landmarks.pack.ts';
import propsPack from './meshes/props.pack.ts';
import {
  ATMOSPHERE_GUIDS,
  CUTAWAY_EAST_UPPER_TAG,
  CUTAWAY_ROOF_TAG,
  MATERIAL_GUIDS,
  MESH_GUIDS,
  PACKAGE_IDS,
  PLANAR_DECOR_LAYER_BIT,
  WATER_GUIDS,
  WATER_LAYER_BIT,
  assetGuid,
  guidText,
} from './shared/asset-refs.ts';
import { REFERENCE_CAMERAS } from './shared/cameras.ts';
import {
  CLOCKWORK_CENTER,
  CLOCKWORK_GEARS,
  CLOCKWORK_Z_LAYERS,
  solveClockworkState,
} from './shared/clockwork-contract.ts';
import {
  ALTAR_DAIS,
  BANNER_PLACEMENTS,
  BAY_LAYOUTS,
  BAY_SPAN_Z,
  BOSS_CHAIR_PLACEMENT,
  CANDELABRA_PLACEMENTS,
  CANDLE_LIGHT_GROUPS,
  COLUMN_AXIS_X,
  COLUMN_PLACEMENTS,
  ENTRANCE_PORTAL,
  FLOOR_Y,
  HALL_MAX_Z,
  HALL_MIN_Z,
  OUTER_WALL_X,
  PEW_PLACEMENTS,
  PILASTER_PLACEMENTS,
  ROSE_WINDOW_LAYOUT,
  RUBBLE_PLACEMENTS,
  type PropPlacement,
  type Vec3,
  degToRad,
} from './shared/hall-layout.ts';
import {
  type StaticMeshBatchInstance,
  mergeStaticMeshBatch,
} from './shared/static-mesh-batcher.ts';
import { DEFAULT_LOOKDEV_STATE } from './shared/lookdev-contract.ts';
import { CLOCKWORK_ENTITY_KEYS } from './viewer/clockwork-anim.ts';
import { buildSanctuaryColliderSceneEntities } from './viewer/colliders.ts';
import { SANCTUARY_SCENE_KEYS, SANCTUARY_SCENE_SOURCE_KEY } from './viewer/viewer.pack.ts';
import {
  SHALLOW_WATER_ENTITY_NAME,
  SHALLOW_WATER_PLANAR_REFLECTION_CONFIG,
  createShallowWaterPlanarReflectionData,
} from './water/shallow-water.pack.ts';

type QuatTuple = readonly [number, number, number, number];
type EntityEntry = readonly [string, SceneEntity];

const IDENTITY_QUAT: QuatTuple = [0, 0, 0, 1];
const UNIT_SCALE: Vec3 = [1, 1, 1];
const SHADOW_CAST_RECEIVE = { cast: true, receive: true } as const;
const SHADOW_RECEIVE_ONLY = { cast: false, receive: true } as const;
const SHADOW_NONE = { cast: false, receive: false } as const;

const STATIC_BATCH_SOURCE_KEYS = Object.freeze({
  coreShadow: 'mesh/batch-core-shadow',
  coreShell: 'mesh/batch-core-shell',
  coreDecor: 'mesh/batch-core-decor',
  roofShadow: 'mesh/batch-roof-shadow',
  roofShell: 'mesh/batch-roof-shell',
  eastShadow: 'mesh/batch-east-shadow',
  eastShell: 'mesh/batch-east-shell',
  godRays: 'mesh/batch-god-rays',
} as const);

type StaticBatchKey = keyof typeof STATIC_BATCH_SOURCE_KEYS;

const STATIC_BATCH_GUIDS: Readonly<Record<StaticBatchKey, AssetGuid>> = Object.freeze({
  coreShadow: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.coreShadow),
  coreShell: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.coreShell),
  coreDecor: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.coreDecor),
  roofShadow: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.roofShadow),
  roofShell: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.roofShell),
  eastShadow: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.eastShadow),
  eastShell: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.eastShell),
  godRays: assetGuid(PACKAGE_IDS.scene, STATIC_BATCH_SOURCE_KEYS.godRays),
});

interface BatchPlacementRecord {
  readonly batch: StaticBatchKey;
  readonly meshGuid: AssetGuid;
  readonly pos: Vec3;
  readonly scale?: Vec3;
  readonly quat?: QuatTuple;
}

function round6(v: number): number {
  return Math.round(v * 1_000_000) / 1_000_000;
}

function eulerQuat(yawRad: number, pitchRad = 0, rollRad = 0): QuatTuple {
  const q = quat.fromEuler(quat.create(), pitchRad, yawRad, rollRad, 'YXZ');
  return [round6(q[0] ?? 0), round6(q[1] ?? 0), round6(q[2] ?? 0), round6(q[3] ?? 1)];
}

function zRotQuat(angleRad: number): QuatTuple {
  const half = angleRad * 0.5;
  return [0, 0, round6(Math.sin(half)), round6(Math.cos(half))];
}

function lookAtQuat(eye: Vec3, target: Vec3): QuatTuple {
  const q = quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]);
  return [round6(q[0] ?? 0), round6(q[1] ?? 0), round6(q[2] ?? 0), round6(q[3] ?? 1)];
}

function keyed(key: string, entity: SceneEntity): EntityEntry {
  return [key, entity];
}

interface MeshEntityOptions {
  readonly key: string;
  readonly name: string;
  readonly mesh: AssetGuid;
  readonly pos: Vec3;
  readonly scale?: Vec3;
  readonly quat?: QuatTuple;
  readonly parent?: string;
  readonly shadow?: { readonly cast: boolean; readonly receive: boolean };
  readonly materials?: readonly string[];
  readonly renderLayers?: number;
  readonly visible?: boolean;
}

function meshEntity(opts: MeshEntityOptions): EntityEntry {
  const meshRenderer: Record<string, unknown> = {
    materials: opts.materials ? [...opts.materials] : [],
  };
  if (opts.renderLayers !== undefined) {
    meshRenderer.renderLayers = opts.renderLayers;
  }

  const components: Record<string, Record<string, unknown>> = {
    Name: { value: opts.name },
    Transform: {
      pos: [...opts.pos],
      scale: [...(opts.scale ?? UNIT_SCALE)],
      quat: [...(opts.quat ?? IDENTITY_QUAT)],
    },
    MeshFilter: { assetHandle: guidText(opts.mesh) },
    MeshRenderer: meshRenderer,
    ShadowParticipation: opts.shadow ?? SHADOW_RECEIVE_ONLY,
  };

  if (opts.parent !== undefined) {
    components.ChildOf = { parent: opts.parent };
  }
  if (opts.visible !== undefined) {
    components.Visibility = {
      state: opts.visible ? VisibilityStateValue.visible : VisibilityStateValue.hidden,
    };
  }

  return keyed(opts.key, { components });
}

function pushBalustradeRunBatch(
  records: BatchPlacementRecord[],
  from: Vec3,
  to: Vec3,
  segments: number,
): void {
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  const totalLen = Math.hypot(dx, dz);
  if (totalLen <= 1e-4 || segments <= 0) return;

  const segLen = totalLen / segments;
  const scaleX = round6(segLen / 2.0);
  const yawRad = Math.atan2(-dz, dx);
  const rotation = eulerQuat(yawRad);

  for (let i = 0; i < segments; i += 1) {
    const t = (i + 0.5) / segments;
    const pos: Vec3 = [
      round6(from[0] + dx * t),
      from[1],
      round6(from[2] + dz * t),
    ];
    records.push({
      batch: 'coreDecor',
      meshGuid: MESH_GUIDS.altarBalustradeSeg,
      pos,
      scale: [scaleX, 1, 1],
      quat: rotation,
    });
  }
}

interface ExtraCandlePlacement {
  readonly id: string;
  readonly meshKey: 'candleSingle' | 'candleCluster';
  readonly pos: Vec3;
  readonly yawDeg: number;
  readonly scale: number;
}

const EXTRA_CANDLE_PLACEMENTS: readonly ExtraCandlePlacement[] = Object.freeze([
  { id: 'candle-cluster-altar-w0', meshKey: 'candleCluster', pos: [-3.4, ALTAR_DAIS.deckY, -16.65], yawDeg: 22, scale: 1.0 },
  { id: 'candle-cluster-altar-e0', meshKey: 'candleCluster', pos: [3.4, ALTAR_DAIS.deckY, -16.65], yawDeg: -22, scale: 1.0 },
  { id: 'candle-single-altar-w1', meshKey: 'candleSingle', pos: [-4.35, ALTAR_DAIS.deckY, -13.6], yawDeg: 14, scale: 0.95 },
  { id: 'candle-single-altar-e1', meshKey: 'candleSingle', pos: [4.35, ALTAR_DAIS.deckY, -13.6], yawDeg: -14, scale: 0.95 },
  { id: 'candle-cluster-aisle-w0', meshKey: 'candleCluster', pos: [-10.15, FLOOR_Y, 6.45], yawDeg: 40, scale: 1.05 },
  { id: 'candle-cluster-aisle-e0', meshKey: 'candleCluster', pos: [10.15, FLOOR_Y, 6.45], yawDeg: -40, scale: 1.05 },
  { id: 'candle-cluster-aisle-w1', meshKey: 'candleCluster', pos: [-10.15, FLOOR_Y, -4.85], yawDeg: 115, scale: 1.0 },
  { id: 'candle-cluster-aisle-e1', meshKey: 'candleCluster', pos: [10.15, FLOOR_Y, -4.85], yawDeg: -115, scale: 1.0 },
  { id: 'candle-single-aisle-w2', meshKey: 'candleSingle', pos: [-9.35, FLOOR_Y, 13.8], yawDeg: 30, scale: 0.92 },
  { id: 'candle-single-aisle-e2', meshKey: 'candleSingle', pos: [9.35, FLOOR_Y, 13.8], yawDeg: -30, scale: 0.92 },
]);

function pushPropBatch(
  records: BatchPlacementRecord[],
  prop: PropPlacement,
  decorOnly = false,
): void {
  const isEastCutaway = prop.cutawayTag === CUTAWAY_EAST_UPPER_TAG;
  const batch: StaticBatchKey = isEastCutaway
    ? 'eastShell'
    : decorOnly
      ? 'coreDecor'
      : 'coreShell';
  records.push({
    batch,
    meshGuid: MESH_GUIDS[prop.meshKey],
    pos: prop.pos,
    scale: prop.scale,
    quat: eulerQuat(prop.yawRad, prop.pitchRad ?? 0, prop.rollRad ?? 0),
  });
}

/**
 * Collects all 182 static repeated architecture, altar balustrade, and prop placements into
 * 7 deterministic draw-call batches partitioned strictly by cutaway group (`arch-core`,
 * `cutaway-roof`, `cutaway-east-upper`), shadow casting, and planar reflection inclusion.
 */
function collectStaticBatchPlacements(): readonly BatchPlacementRecord[] {
  const records: BatchPlacementRecord[] = [];

  // Core end walls & entrance portal
  records.push(
    { batch: 'coreShadow', meshGuid: MESH_GUIDS.endWallRose, pos: [0, FLOOR_Y, HALL_MIN_Z] },
    { batch: 'coreDecor', meshGuid: MESH_GUIDS.endWallEntrance, pos: [0, FLOOR_Y, HALL_MAX_Z] },
    { batch: 'coreDecor', meshGuid: MESH_GUIDS.entrancePortal, pos: ENTRANCE_PORTAL.center },
    { batch: 'coreDecor', meshGuid: MESH_GUIDS.entranceDoorLeft, pos: ENTRANCE_PORTAL.leftHingePos },
    { batch: 'coreDecor', meshGuid: MESH_GUIDS.entranceDoorRight, pos: ENTRANCE_PORTAL.rightHingePos },
  );

  // 14 Clustered Gothic Columns (all cast shadows; east columns belong to `cutaway-east-upper`)
  for (const col of COLUMN_PLACEMENTS) {
    const isEastCutaway = col.cutawayTag === CUTAWAY_EAST_UPPER_TAG;
    records.push({
      batch: isEastCutaway ? 'eastShadow' : 'coreShadow',
      meshGuid: MESH_GUIDS[col.meshKey],
      pos: col.pos,
      quat: eulerQuat(col.yawRad),
    });
  }

  // 14 Outer-Wall Pilasters
  for (const pilaster of PILASTER_PLACEMENTS) {
    const isEastCutaway = pilaster.cutawayTag === CUTAWAY_EAST_UPPER_TAG;
    records.push({
      batch: isEastCutaway ? 'eastShell' : 'coreShell',
      meshGuid: MESH_GUIDS[pilaster.meshKey],
      pos: pilaster.pos,
      quat: eulerQuat(pilaster.yawRad),
    });
  }

  // 6 Standard Colonnade Bays + 2 Full-Enclosure End Bays
  const westYawQuat = eulerQuat(degToRad(90));
  const eastYawQuat = eulerQuat(degToRad(-90));
  const allBaySpans = [
    { id: 'bay-north-end', zCenter: -17.4, zScale: 1.0, includeAisleBalustrade: false },
    ...BAY_LAYOUTS.map((bay) => ({
      id: bay.id,
      zCenter: bay.zCenter,
      zScale: 1.0,
      includeAisleBalustrade: true,
    })),
    { id: 'bay-south-end', zCenter: 18.2, zScale: round6(3.6 / BAY_SPAN_Z), includeAisleBalustrade: false },
  ];

  for (const bay of allBaySpans) {
    const wallScale: Vec3 = [bay.zScale, 1, 1];
    const vaultScale: Vec3 = [1, 1, bay.zScale];
    const castsNorthRoseShadow =
      bay.id === 'bay-north-end' || bay.id === 'bay-0' || bay.id === 'bay-1';

    records.push({
      batch: castsNorthRoseShadow ? 'roofShadow' : 'roofShell',
      meshGuid: MESH_GUIDS.ribbedVaultBay,
      pos: [0, FLOOR_Y, bay.zCenter],
      scale: vaultScale,
    });

    // West side (`arch-core`)
    records.push(
      {
        batch: castsNorthRoseShadow ? 'coreShadow' : 'coreShell',
        meshGuid: MESH_GUIDS.arcadeBayArch,
        pos: [-COLUMN_AXIS_X, FLOOR_Y, bay.zCenter],
        scale: wallScale,
        quat: westYawQuat,
      },
      {
        batch: castsNorthRoseShadow ? 'coreShadow' : 'coreShell',
        meshGuid: MESH_GUIDS.clerestoryWall,
        pos: [-COLUMN_AXIS_X, FLOOR_Y, bay.zCenter],
        scale: wallScale,
        quat: westYawQuat,
      },
      {
        batch: 'coreShell',
        meshGuid: MESH_GUIDS.aisleWallLancet,
        pos: [-OUTER_WALL_X, FLOOR_Y, bay.zCenter],
        scale: wallScale,
        quat: westYawQuat,
      },
    );

    // East side upper shell (`cutaway-east-upper`)
    records.push(
      {
        batch: castsNorthRoseShadow ? 'eastShadow' : 'eastShell',
        meshGuid: MESH_GUIDS.arcadeBayArch,
        pos: [COLUMN_AXIS_X, FLOOR_Y, bay.zCenter],
        scale: wallScale,
        quat: eastYawQuat,
      },
      {
        batch: castsNorthRoseShadow ? 'eastShadow' : 'eastShell',
        meshGuid: MESH_GUIDS.clerestoryWall,
        pos: [COLUMN_AXIS_X, FLOOR_Y, bay.zCenter],
        scale: wallScale,
        quat: eastYawQuat,
      },
      {
        batch: 'eastShell',
        meshGuid: MESH_GUIDS.aisleWallLancet,
        pos: [OUTER_WALL_X, FLOOR_Y, bay.zCenter],
        scale: wallScale,
        quat: eastYawQuat,
      },
    );

    if (bay.includeAisleBalustrade) {
      records.push(
        {
          batch: 'coreDecor',
          meshGuid: MESH_GUIDS.aisleBalustrade,
          pos: [-COLUMN_AXIS_X, FLOOR_Y, bay.zCenter],
          quat: westYawQuat,
        },
        {
          batch: 'coreDecor',
          meshGuid: MESH_GUIDS.aisleBalustrade,
          pos: [COLUMN_AXIS_X, FLOOR_Y, bay.zCenter],
          quat: eastYawQuat,
        },
      );
    }
  }

  // Altar dais, balustrades, finial posts, and Boss chair
  records.push({
    batch: 'coreShell',
    meshGuid: MESH_GUIDS.altarDais,
    pos: ALTAR_DAIS.center,
  });

  const deckY = ALTAR_DAIS.deckY;
  const pStairW: Vec3 = [-4.45, deckY, -11.55];
  const pChamferFrontW: Vec3 = [-5.72, deckY, -11.55];
  const pChamferSideW: Vec3 = [-7.05, deckY, -12.8];
  const pRearW: Vec3 = [-7.05, deckY, -17.45];
  const pRearE: Vec3 = [7.05, deckY, -17.45];
  const pChamferSideE: Vec3 = [7.05, deckY, -12.8];
  const pChamferFrontE: Vec3 = [5.72, deckY, -11.55];
  const pStairE: Vec3 = [4.45, deckY, -11.55];

  pushBalustradeRunBatch(records, pStairW, pChamferFrontW, 1);
  pushBalustradeRunBatch(records, pChamferFrontW, pChamferSideW, 1);
  pushBalustradeRunBatch(records, pChamferSideW, pRearW, 2);
  pushBalustradeRunBatch(records, pRearW, pRearE, 7);
  pushBalustradeRunBatch(records, pRearE, pChamferSideE, 2);
  pushBalustradeRunBatch(records, pChamferSideE, pChamferFrontE, 1);
  pushBalustradeRunBatch(records, pChamferFrontE, pStairE, 1);

  const finialPosts: readonly Vec3[] = [
    ...ALTAR_DAIS.balustrade.finialPosts,
    pChamferFrontW,
    pChamferFrontE,
    [-2.35, deckY, -17.45],
    [2.35, deckY, -17.45],
  ];
  for (const pos of finialPosts) {
    records.push({ batch: 'coreDecor', meshGuid: MESH_GUIDS.altarFinialPost, pos });
  }

  records.push({
    batch: 'coreShadow',
    meshGuid: MESH_GUIDS.bossChair,
    pos: BOSS_CHAIR_PLACEMENT.pos,
    quat: eulerQuat(BOSS_CHAIR_PLACEMENT.yawRad),
  });

  // Props: Candelabras, Pedestals, Candles, Banners, Broken Pews & Rubble
  for (const cand of CANDELABRA_PLACEMENTS) {
    pushPropBatch(records, cand, false);
  }
  for (const extra of EXTRA_CANDLE_PLACEMENTS) {
    records.push({
      batch: 'coreDecor',
      meshGuid: MESH_GUIDS[extra.meshKey],
      pos: extra.pos,
      scale: [extra.scale, extra.scale, extra.scale],
      quat: eulerQuat(degToRad(extra.yawDeg)),
    });
  }
  for (const banner of BANNER_PLACEMENTS) {
    pushPropBatch(records, banner, false);
  }
  for (const pew of PEW_PLACEMENTS) {
    pushPropBatch(records, pew, true);
  }
  for (const rubble of RUBBLE_PLACEMENTS) {
    pushPropBatch(records, rubble, true);
  }

  return records;
}

function buildDefaultPackAssets<T extends { readonly parameters?: readonly { readonly name: string; readonly default: unknown }[]; readonly build: (ctx: { readonly values: Record<string, unknown> }) => { readonly ok: boolean; readonly value?: Record<string, unknown>; unwrap(): Record<string, unknown> } }>(
  pack: T,
  packageId: Parameters<typeof assetGuid>[0],
  targetMap: Map<string, MeshAsset>,
): void {
  const values = Object.fromEntries((pack.parameters ?? []).map((p) => [p.name, p.default]));
  const built = pack.build({ values }).unwrap();
  for (const [sourceKey, asset] of Object.entries(built)) {
    if (asset && typeof asset === 'object' && (asset as { kind?: string }).kind === 'mesh') {
      targetMap.set(guidText(assetGuid(packageId, sourceKey)), asset as MeshAsset);
    }
  }
}

function buildStaticBatchMeshes(): Record<string, MeshAsset> {
  const catalog = new Map<string, MeshAsset>();
  buildDefaultPackAssets(archPack as never, PACKAGE_IDS.meshArch, catalog);
  buildDefaultPackAssets(propsPack as never, PACKAGE_IDS.meshProps, catalog);
  buildDefaultPackAssets(focalPack as never, PACKAGE_IDS.meshFocal, catalog);

  const grouped: Record<StaticBatchKey, StaticMeshBatchInstance[]> = {
    coreShadow: [],
    coreShell: [],
    coreDecor: [],
    roofShadow: [],
    roofShell: [],
    eastShadow: [],
    eastShell: [],
    godRays: [],
  };

  for (const rec of collectStaticBatchPlacements()) {
    const mesh = catalog.get(guidText(rec.meshGuid));
    if (!mesh) {
      throw new Error(`Missing static batch source mesh GUID: ${guidText(rec.meshGuid)}`);
    }
    grouped[rec.batch].push({
      mesh,
      pos: rec.pos,
      scale: rec.scale,
      quat: rec.quat,
    });
  }

  const godRayCardMesh = buildWindowGodRayCardMesh();
  for (const shaft of GOD_RAY_SHAFT_PLACEMENTS) {
    grouped.godRays.push({
      mesh: godRayCardMesh,
      pos: shaft.pos,
      scale: shaft.scale,
      quat: shaft.quat,
      materialOverride: ATMOSPHERE_GUIDS.godRayMaterial,
    });
  }

  return {
    [STATIC_BATCH_SOURCE_KEYS.coreShadow]: mergeStaticMeshBatch(grouped.coreShadow),
    [STATIC_BATCH_SOURCE_KEYS.coreShell]: mergeStaticMeshBatch(grouped.coreShell),
    [STATIC_BATCH_SOURCE_KEYS.coreDecor]: mergeStaticMeshBatch(grouped.coreDecor),
    [STATIC_BATCH_SOURCE_KEYS.roofShadow]: mergeStaticMeshBatch(grouped.roofShadow),
    [STATIC_BATCH_SOURCE_KEYS.roofShell]: mergeStaticMeshBatch(grouped.roofShell),
    [STATIC_BATCH_SOURCE_KEYS.eastShadow]: mergeStaticMeshBatch(grouped.eastShadow),
    [STATIC_BATCH_SOURCE_KEYS.eastShell]: mergeStaticMeshBatch(grouped.eastShell),
    [STATIC_BATCH_SOURCE_KEYS.godRays]: mergeStaticMeshBatch(grouped.godRays),
  };
}

/**
 * Builds the complete unified `40 x 24 x 22 m` Astral Clocktower sanctuary `SceneAsset`.
 *
 * Static repeated architecture & decor (`182` placements) are merged at build time into `7`
 * cutaway/shadow/reflection-partitioned static batches (`~28` total render entities instead of
 * `207`) while preserving exact 4x MSAA full-RGB `LightFunction` projection, dynamic 3D
 * clockwork shadows, puddle `PlanarReflection`, and all `8` cutaway verification cameras.
 */
export function buildSanctuaryScene(): SceneAsset {
  const entries: EntityEntry[] = [];
  const masterCamera = REFERENCE_CAMERAS[0]!;
  const initialClock = solveClockworkState(0);

  // -------------------------------------------------------------------------
  // 1. Cutaway & FX Visibility Group Roots (identity transform)
  // -------------------------------------------------------------------------
  entries.push(
    keyed(SANCTUARY_SCENE_KEYS.cutawayRoof, {
      components: {
        Name: { value: CUTAWAY_ROOF_TAG },
        Transform: { pos: [0, 0, 0], scale: [1, 1, 1], quat: [...IDENTITY_QUAT] },
        Visibility: { state: VisibilityStateValue.visible },
      },
    }),
    keyed(SANCTUARY_SCENE_KEYS.cutawayEastUpper, {
      components: {
        Name: { value: CUTAWAY_EAST_UPPER_TAG },
        Transform: { pos: [0, 0, 0], scale: [1, 1, 1], quat: [...IDENTITY_QUAT] },
        Visibility: { state: VisibilityStateValue.visible },
      },
    }),
    keyed(SANCTUARY_SCENE_KEYS.godRaysRoot, {
      components: {
        Name: { value: SANCTUARY_SCENE_KEYS.godRaysRoot },
        Transform: { pos: [0, 0, 0], scale: [1, 1, 1], quat: [...IDENTITY_QUAT] },
        Visibility: { state: VisibilityStateValue.visible },
      },
    }),
  );

  // -------------------------------------------------------------------------
  // 2. Core Floor Slab + 7 Build-Time Batched Static Architecture/Decor Meshes
  // -------------------------------------------------------------------------
  entries.push(
    // Explicit `materials` is required on any entity whose material is live-edited via
    // `assets.update(...)` so `ecs-scene-source.ts` `republishReplacedAssets()` re-binds it.
    meshEntity({
      key: 'hall-floor-slab',
      name: 'Sanctuary Stone Floor Slab',
      mesh: MESH_GUIDS.hallFloorSlab,
      materials: [guidText(MATERIAL_GUIDS.stoneFloor)],
      pos: [0, FLOOR_Y, 0],
      shadow: SHADOW_RECEIVE_ONLY,
    }),
    meshEntity({
      key: 'static-batch-core-shadow',
      name: 'Sanctuary Static Architecture (Core Shadow Casters)',
      mesh: STATIC_BATCH_GUIDS.coreShadow,
      pos: [0, 0, 0],
      shadow: SHADOW_CAST_RECEIVE,
    }),
    meshEntity({
      key: 'static-batch-core-shell',
      name: 'Sanctuary Static Architecture (Core Shell & Candelabras)',
      mesh: STATIC_BATCH_GUIDS.coreShell,
      pos: [0, 0, 0],
      shadow: SHADOW_RECEIVE_ONLY,
    }),
    meshEntity({
      key: 'static-batch-core-decor',
      name: 'Sanctuary Static Decor (Balustrades, Pews, Rubble, South Portal)',
      mesh: STATIC_BATCH_GUIDS.coreDecor,
      pos: [0, 0, 0],
      shadow: SHADOW_RECEIVE_ONLY,
      renderLayers: PLANAR_DECOR_LAYER_BIT,
    }),
    meshEntity({
      key: 'static-batch-roof-shadow',
      name: `${CUTAWAY_ROOF_TAG}/static-batch-roof-shadow`,
      mesh: STATIC_BATCH_GUIDS.roofShadow,
      pos: [0, 0, 0],
      parent: SANCTUARY_SCENE_KEYS.cutawayRoof,
      visible: true,
      shadow: SHADOW_CAST_RECEIVE,
    }),
    meshEntity({
      key: 'static-batch-roof-shell',
      name: `${CUTAWAY_ROOF_TAG}/static-batch-roof-shell`,
      mesh: STATIC_BATCH_GUIDS.roofShell,
      pos: [0, 0, 0],
      parent: SANCTUARY_SCENE_KEYS.cutawayRoof,
      visible: true,
      shadow: SHADOW_RECEIVE_ONLY,
    }),
    meshEntity({
      key: 'static-batch-east-shadow',
      name: `${CUTAWAY_EAST_UPPER_TAG}/static-batch-east-shadow`,
      mesh: STATIC_BATCH_GUIDS.eastShadow,
      pos: [0, 0, 0],
      parent: SANCTUARY_SCENE_KEYS.cutawayEastUpper,
      visible: true,
      shadow: SHADOW_CAST_RECEIVE,
    }),
    meshEntity({
      key: 'static-batch-east-shell',
      name: `${CUTAWAY_EAST_UPPER_TAG}/static-batch-east-shell`,
      mesh: STATIC_BATCH_GUIDS.eastShell,
      pos: [0, 0, 0],
      parent: SANCTUARY_SCENE_KEYS.cutawayEastUpper,
      visible: true,
      shadow: SHADOW_RECEIVE_ONLY,
    }),
  );

  // -------------------------------------------------------------------------
  // 3. Focal Landmarks: 06 Kaleidoscope Rose Window & 05 Mechanical Clockwork
  // -------------------------------------------------------------------------
  entries.push(
    meshEntity({
      key: 'rose-window-tracery',
      name: 'Shattered Rose Window Stone Tracery',
      mesh: MESH_GUIDS.roseWindowTracery,
      pos: ROSE_WINDOW_LAYOUT.center,
      shadow: SHADOW_CAST_RECEIVE,
    }),
    meshEntity({
      key: 'rose-window-glass-kaleidoscope',
      name: 'Rose Window Kaleidoscope Stained Glass',
      mesh: MESH_GUIDS.roseWindowGlassKaleidoscope,
      materials: [guidText(MATERIAL_GUIDS.roseKaleidoscopeGlass)],
      pos: ROSE_WINDOW_LAYOUT.center,
      shadow: SHADOW_NONE,
    }),
  );

  // 05 Coaxial Mechanical Clockwork (static frame + 7 animated parts casting real SpotShadow;
  // uses zero-light-cost cool-moonlit clockwork bronze/iron materials instead of an extra PointLight)
  const [cwX, cwY] = CLOCKWORK_CENTER;
  const bronzeMaterial = guidText(MATERIAL_GUIDS.clockworkBronze);
  const clockworkMaterials = [bronzeMaterial, guidText(MATERIAL_GUIDS.clockworkIron)];
  entries.push(
    meshEntity({
      key: 'clock-frame',
      name: 'Clockwork Outer Frame',
      mesh: MESH_GUIDS.clockFrame,
      materials: [bronzeMaterial],
      pos: [cwX, cwY, CLOCKWORK_Z_LAYERS.frame.zCenter],
      shadow: SHADOW_CAST_RECEIVE,
    }),
    meshEntity({
      key: CLOCKWORK_ENTITY_KEYS.innerRing,
      name: CLOCKWORK_ENTITY_KEYS.innerRing,
      mesh: MESH_GUIDS.clockInnerRing,
      materials: clockworkMaterials,
      pos: [cwX, cwY, CLOCKWORK_Z_LAYERS.innerRing.zCenter],
      quat: zRotQuat(initialClock.innerRingAngleRad),
      shadow: SHADOW_CAST_RECEIVE,
    }),
    meshEntity({
      key: CLOCKWORK_ENTITY_KEYS.hourHand,
      name: CLOCKWORK_ENTITY_KEYS.hourHand,
      mesh: MESH_GUIDS.clockHourHand,
      materials: clockworkMaterials,
      pos: [cwX, cwY, CLOCKWORK_Z_LAYERS.hourHand.zCenter],
      quat: zRotQuat(initialClock.hourAngleRad),
      shadow: SHADOW_CAST_RECEIVE,
    }),
    meshEntity({
      key: CLOCKWORK_ENTITY_KEYS.minuteHand,
      name: CLOCKWORK_ENTITY_KEYS.minuteHand,
      mesh: MESH_GUIDS.clockMinuteHand,
      materials: clockworkMaterials,
      pos: [cwX, cwY, CLOCKWORK_Z_LAYERS.minuteHand.zCenter],
      quat: zRotQuat(initialClock.minuteAngleRad),
      shadow: SHADOW_CAST_RECEIVE,
    }),
  );

  for (let i = 0; i < CLOCKWORK_GEARS.length; i += 1) {
    const gear = CLOCKWORK_GEARS[i]!;
    entries.push(
      meshEntity({
        key: gear.id,
        name: gear.id,
        mesh: MESH_GUIDS[gear.meshKey],
        materials: clockworkMaterials,
        pos: gear.worldCenter,
        scale: [gear.meshScale, gear.meshScale, 1],
        quat: zRotQuat(initialClock.gearAnglesRad[i]!),
        shadow: SHADOW_CAST_RECEIVE,
      }),
    );
  }

  // -------------------------------------------------------------------------
  // 4. 2 cm Shallow Water Sheet (`Y = 0.02 m`, exclusive `WATER_LAYER_BIT`)
  // -------------------------------------------------------------------------
  entries.push(
    meshEntity({
      key: SANCTUARY_SCENE_KEYS.shallowWater,
      name: SHALLOW_WATER_ENTITY_NAME,
      mesh: WATER_GUIDS.sheetMesh,
      pos: [0, 0, 0],
      materials: [guidText(WATER_GUIDS.material)],
      renderLayers: WATER_LAYER_BIT,
      shadow: SHADOW_RECEIVE_ONLY,
      visible: true,
    }),
  );

  // -------------------------------------------------------------------------
  // 5. Full-Moon Night Sky, Skylight, Fog, Lights (10 consolidated), and God-Rays
  // -------------------------------------------------------------------------
  const moonDisc = FULL_MOON_DISC_PLACEMENT.components;
  entries.push(
    keyed('skybox', {
      components: {
        Name: { value: 'Sanctuary Full Moon Night Skybox' },
        SkyboxBackground: {
          equirect: SANCTUARY_SKYBOX_CONFIG.equirect,
          mode: SANCTUARY_SKYBOX_CONFIG.mode,
          rotation: [...SANCTUARY_SKYBOX_CONFIG.rotation],
        },
      },
    }),
    keyed('skylight', {
      components: {
        Name: { value: 'Sanctuary Full Moon Night Skylight' },
        Skylight: {
          equirect: SANCTUARY_SKYLIGHT_CONFIG.equirect,
          color: [...SANCTUARY_SKYLIGHT_CONFIG.color],
          groundColor: [...SANCTUARY_SKYLIGHT_CONFIG.groundColor],
          intensity: SANCTUARY_SKYLIGHT_CONFIG.intensity,
          ambientIrradiance: [...SANCTUARY_SKYLIGHT_CONFIG.ambientIrradiance],
          rotation: [...SANCTUARY_SKYLIGHT_CONFIG.rotation],
        },
      },
    }),
    keyed('full-moon-disc', {
      components: {
        Name: { ...moonDisc.Name },
        Transform: {
          pos: [...moonDisc.Transform.pos],
          quat: [...moonDisc.Transform.quat],
          scale: [...moonDisc.Transform.scale],
        },
        MeshFilter: { ...moonDisc.MeshFilter },
        MeshRenderer: {
          materials: [...moonDisc.MeshRenderer.materials],
          frustumCulled: moonDisc.MeshRenderer.frustumCulled,
        },
        ShadowParticipation: { ...moonDisc.ShadowParticipation },
        Visibility: { ...moonDisc.Visibility },
      },
    }),
    keyed(SANCTUARY_SCENE_KEYS.fog, {
      components: {
        Name: { value: SANCTUARY_ATMOSPHERE_ENTITY_NAMES.fog },
        Fog: {
          ...DEFAULT_SANCTUARY_FOG_CONFIG,
          color: [...DEFAULT_SANCTUARY_FOG_CONFIG.color],
        },
      },
    }),
    keyed(SANCTUARY_SCENE_KEYS.roseWindowLight, {
      components: {
        Name: { value: PRIMARY_ROSE_WINDOW_SPOT_CONFIG.entityName },
        Transform: {
          pos: [...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.components.Transform.pos],
          quat: [...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.components.Transform.quat],
          scale: [...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.components.Transform.scale],
        },
        SpotLight: {
          ...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.components.SpotLight,
          direction: [...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.direction],
          color: [...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.color],
        },
        LightFunction: {
          ...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.components.LightFunction,
          scale: [...PRIMARY_ROSE_WINDOW_SPOT_CONFIG.components.LightFunction.scale],
        },
      },
    }),
    // Consolidated single hall moonlight bounce placed behind south spawn (`z = 16.2`) so it lights
    // both the player's back near the entrance portal and the nave vault (`9` total lights, 60 FPS).
    keyed('nave-vault-moon-bounce-center', {
      components: {
        Name: { value: 'Nave Vault Moonlight Bounce (Center)' },
        Transform: { pos: [0.0, 9.5, 16.2], scale: [1, 1, 1], quat: [...IDENTITY_QUAT] },
        PointLight: {
          color: [0.58, 0.72, 0.96],
          intensity: DEFAULT_LOOKDEV_STATE.vaultBounceIntensity,
          range: 30.0,
          decay: 1.2,
        },
      },
    }),
  );

  // Three east-side lancet spotlights share one LightFunction atlas slot.
  for (const lancet of SIDE_LANCET_SPOT_CONFIGS) {
    entries.push(
      keyed(`light-${lancet.id}`, {
        components: {
          Name: { value: lancet.entityName },
          Transform: {
            pos: [...lancet.components.Transform.pos],
            quat: [...lancet.components.Transform.quat],
            scale: [...lancet.components.Transform.scale],
          },
          SpotLight: {
            ...lancet.components.SpotLight,
            direction: [...lancet.direction],
            color: [...lancet.color],
          },
          LightFunction: {
            ...lancet.components.LightFunction,
            scale: [...lancet.components.LightFunction.scale],
          },
        },
      }),
    );
  }

  // 4 Consolidated Warm Non-Shadow Candle PointLights (scaled by `candleIntensityScale = 2.0`).
  const consolidatedCandleLights: Readonly<
    Record<
      string,
      { readonly intensity: number; readonly range: number; readonly decay: number; readonly pos?: Vec3 }
    >
  > = {
    'candle-light-mid-west': { intensity: 12.0, range: 11.5, decay: 1.95, pos: [-8.6, 2.35, 3.8] },
    'candle-light-mid-east': { intensity: 12.0, range: 11.5, decay: 1.95, pos: [8.6, 2.35, 3.8] },
    'candle-light-altar-west': { intensity: 24.0, range: 12.0, decay: 1.85 },
    'candle-light-altar-east': { intensity: 24.0, range: 12.0, decay: 1.85 },
  };
  for (const candle of CANDLE_LIGHT_GROUPS) {
    const tuned = consolidatedCandleLights[candle.id];
    if (!tuned) continue;
    entries.push(
      keyed(candle.id, {
        components: {
          Name: { value: `candle-light-group-${candle.id}` },
          Transform: {
            pos: [...(tuned.pos ?? candle.pos)],
            scale: [1, 1, 1],
            quat: [...IDENTITY_QUAT],
          },
          PointLight: {
            color: [...candle.colorLinear],
            intensity: tuned.intensity,
            range: tuned.range,
            decay: tuned.decay,
          },
        },
      }),
    );
  }

  // Batched unlit shattered-gap god-ray shafts (1 draw call, excluded from planar capture; zero dust motes)
  entries.push(
    keyed('god-ray-batched-shafts', {
      components: {
        Name: { value: `${SANCTUARY_ATMOSPHERE_ENTITY_NAMES.godRayPrefix}batched-shafts` },
        ChildOf: { parent: SANCTUARY_SCENE_KEYS.godRaysRoot },
        Transform: { pos: [0, 0, 0], quat: [...IDENTITY_QUAT], scale: [1, 1, 1] },
        MeshFilter: { assetHandle: guidText(STATIC_BATCH_GUIDS.godRays) },
        MeshRenderer: {
          materials: [guidText(ATMOSPHERE_GUIDS.godRayMaterial)],
          renderLayers: PLANAR_DECOR_LAYER_BIT,
          frustumCulled: false,
        },
        ShadowParticipation: { ...SHADOW_NONE },
        Visibility: { state: VisibilityStateValue.visible },
      },
    }),
  );

  // -------------------------------------------------------------------------
  // 6. Display Camera (`01_master` + MSAA for full RGB LF + PlanarReflection + Lean PostFX)
  // -------------------------------------------------------------------------
  const planarData = createShallowWaterPlanarReflectionData();

  entries.push(
    keyed(SANCTUARY_SCENE_KEYS.camera, {
      components: {
        Name: { value: 'Sanctuary Main Camera' },
        Transform: {
          pos: [...masterCamera.pos],
          scale: [1, 1, 1],
          quat: [...lookAtQuat(masterCamera.pos, masterCamera.target)],
        },
        Camera: {
          ...perspective({
            fov: (masterCamera.fovDeg * Math.PI) / 180,
            aspect: 16 / 9,
            near: 0.15,
            far: 300,
          }),
          ...DEFAULT_SANCTUARY_POST_FX_CONFIG.camera,
          antialias: ANTIALIAS_MSAA,
          clearColor: [0.024, 0.03, 0.044, 1],
        },
        PlanarReflection: {
          ...planarData,
          normal: [...SHALLOW_WATER_PLANAR_REFLECTION_CONFIG.normal],
        },
        // Explicit `enabled: false` overrides the engine standard profile's default SSAO,
        // eliminating both `standard-scene-surface-center` (54 draws) and `ssao-calc` (full-res).
        AmbientOcclusion: {
          ...DEFAULT_SANCTUARY_POST_FX_CONFIG.ambientOcclusion,
          enabled: false,
        },
        LensEffects: {
          ...DEFAULT_SANCTUARY_POST_FX_CONFIG.lensEffects,
          vignetteColor: [...DEFAULT_SANCTUARY_POST_FX_CONFIG.lensEffects.vignetteColor],
        },
      },
    }),
  );

  // -------------------------------------------------------------------------
  // 7. 49 Simplified Static Physics Colliders (`assets/viewer/colliders.ts`)
  // -------------------------------------------------------------------------
  entries.push(...buildSanctuaryColliderSceneEntities());

  return {
    kind: 'scene',
    entities: Object.fromEntries(entries),
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.scene,
  name: 'Astral Clocktower / Sanctuary Scene',
  build: () =>
    ok({
      ...buildStaticBatchMeshes(),
      [SANCTUARY_SCENE_SOURCE_KEY]: buildSanctuaryScene(),
    }),
});
