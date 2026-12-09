import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import {
  ANTIALIAS_FXAA,
  BLOOM_ENABLED,
  Camera,
  DirectionalLight,
  Fog,
  FogModeValue,
  LIGHT_FUNCTION_UV_MODE_VALUE,
  LightFunction,
  MeshFilter,
  MeshRenderer,
  perspective,
  PointLight,
  PointLightShadow,
  RectAreaLight,
  ScreenSpaceReflection,
  ShadowParticipation,
  Skylight,
  SpotLight,
  TONEMAP_ACES_FILMIC,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { ChildOf, Name, Transform } from '@forgeax/engine/scene';
import type { AssetGuid, SceneAsset, SceneEntity } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import {
  guidText,
  LF_MATERIAL_REFS,
  LF_TEXTURE_REFS,
  MESH_REFS,
  MOON_OUTGOING_DIRECTION,
  PACKAGE_IDS,
  SCENE_KEYS,
} from './shared/asset-refs.ts';
import {
  DEFAULT_CAMERA_ID,
  FIXTURE_MOUNTS,
  getCameraPreset,
  LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
  ZONE_A,
  ZONE_B,
  ZONE_C,
  ZONE_D,
  ZONE_E,
  type FixtureMount,
  type Vec3,
} from './shared/scene-layout.ts';
import {
  SCENE_ENTITY_KEYS,
  fixtureAccentKey,
  fixtureRootKey,
  fixtureShellKey,
} from './systems/scene-refs.ts';

type QuatTuple = readonly [number, number, number, number];
const IDENTITY_QUAT: QuatTuple = [0, 0, 0, 1];
const DEG_TO_RAD = Math.PI / 180;

function toQuatTuple(q: ArrayLike<number>): QuatTuple {
  return [q[0] ?? 0, q[1] ?? 0, q[2] ?? 0, q[3] ?? 1];
}

function yawQuat(radians: number): QuatTuple {
  return toQuatTuple(quat.eulerY(radians));
}

function eulerQuat(x: number, y: number, z: number): QuatTuple {
  return toQuatTuple(quat.fromEuler(quat.create(), x, y, z, 'YXZ'));
}

function lookAtQuat(from: Vec3, to: Vec3): QuatTuple {
  return toQuatTuple(quat.fromLookAt(quat.create(), from, to, [0, 1, 0]));
}

function normalizeDir(from: Vec3, to: Vec3): Vec3 {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const len = Math.max(1e-5, Math.hypot(dx, dy, dz));
  return [dx / len, dy / len, dz / len];
}

function keyed(key: string, entity: SceneEntity): readonly [string, SceneEntity] {
  return [key, entity];
}

function meshEntity(
  key: string,
  name: string,
  mesh: AssetGuid,
  position: Vec3,
  options: {
    readonly scale?: Vec3;
    readonly rotation?: QuatTuple;
    readonly parent?: string;
    readonly castShadow?: boolean;
    readonly receiveShadow?: boolean;
    readonly visibility?: number;
  } = {},
): readonly [string, SceneEntity] {
  const components: Record<string, Record<string, unknown>> = {
    Name: { value: name },
    Transform: {
      pos: position,
      scale: options.scale ?? [1, 1, 1],
      quat: options.rotation ?? IDENTITY_QUAT,
    },
    MeshFilter: { assetHandle: guidText(mesh) },
    MeshRenderer: { materials: [] },
  };
  if (options.parent !== undefined) {
    components.ChildOf = { parent: options.parent };
  }
  if (options.castShadow !== undefined || options.receiveShadow !== undefined) {
    components.ShadowParticipation = {
      cast: options.castShadow ?? true,
      receive: options.receiveShadow ?? true,
    };
  }
  if (options.visibility !== undefined) {
    components.Visibility = { state: options.visibility };
  }
  return [key, { components }];
}

function buildFixtureEntities(mount: FixtureMount): (readonly [string, SceneEntity])[] {
  const rootKey = fixtureRootKey(mount.id);
  const shellKey = fixtureShellKey(mount.id);
  const accentKey = fixtureAccentKey(mount.id);

  // Keep the east window frame flush and vertical inside ZONE_C.eastWindowCenter;
  // spotlights point along -Z from mount.position to mount.target.
  const position: Vec3 =
    mount.kind === 'rect' ? ZONE_C.eastWindowCenter : mount.position;
  const rotation: QuatTuple =
    mount.kind === 'point'
      ? IDENTITY_QUAT
      : mount.kind === 'rect'
        ? lookAtQuat(ZONE_C.eastWindowCenter, [
            ZONE_C.eastWindowCenter[0] - 2.0,
            ZONE_C.eastWindowCenter[1],
            ZONE_C.eastWindowCenter[2],
          ])
        : lookAtQuat(mount.position, mount.target);

  const entries: (readonly [string, SceneEntity])[] = [
    keyed(rootKey, {
      components: {
        Name: { value: `Fixture ${mount.id} (${mount.label})` },
        Transform: { pos: position, scale: [1, 1, 1], quat: rotation },
        ChildOf: { parent: SCENE_ENTITY_KEYS.fixturesRoot },
        Visibility: { state: VisibilityStateValue.visible },
      },
    }),
  ];

  if (mount.kind === 'spot') {
    entries.push(
      meshEntity(shellKey, `Fixture ${mount.id} Housing`, MESH_REFS.spotFixtureShell, [0, 0, 0], {
        parent: rootKey,
        castShadow: false,
        visibility: VisibilityStateValue.visible,
      }),
      meshEntity(
        accentKey,
        `Fixture ${mount.id} Pointer`,
        MESH_REFS.spotFixturePointer,
        [0, 0, 0],
        {
          parent: rootKey,
          castShadow: false,
          receiveShadow: false,
          visibility: VisibilityStateValue.visible,
        },
      ),
    );
  } else if (mount.kind === 'point') {
    entries.push(
      meshEntity(shellKey, `Fixture ${mount.id} Housing`, MESH_REFS.pointFixtureShell, [0, 0, 0], {
        parent: rootKey,
        castShadow: false,
        visibility: VisibilityStateValue.visible,
      }),
    );
  } else {
    entries.push(
      meshEntity(shellKey, `Fixture ${mount.id} Frame`, MESH_REFS.rectFixtureFrame, [0, 0, 0], {
        parent: rootKey,
        castShadow: false,
        visibility: VisibilityStateValue.visible,
      }),
      meshEntity(
        accentKey,
        `Fixture ${mount.id} Diffuser`,
        MESH_REFS.rectFixtureDiffuser,
        [0, 0, 0],
        {
          parent: rootKey,
          castShadow: false,
          receiveShadow: false,
          visibility: VisibilityStateValue.visible,
        },
      ),
    );
  }

  return entries;
}

function buildCourtyardScene(): SceneAsset {
  const heroCam = getCameraPreset(DEFAULT_CAMERA_ID);
  const heroCamQuat = lookAtQuat(heroCam.position, heroCam.target);

  const calibSphereMeshes = [
    MESH_REFS.calibSphere01,
    MESH_REFS.calibSphere03,
    MESH_REFS.calibSphere05,
    MESH_REFS.calibSphere07,
    MESH_REFS.calibSphere09,
  ] as const;

  const rockYaws = [0.0, 1.72] as const;
  const shrubYaws = [0.38, 2.15] as const;

  const findMount = (id: FixtureMount['id']): FixtureMount => {
    const found = FIXTURE_MOUNTS.find((m) => m.id === id);
    if (!found) throw new Error(`Missing fixture mount: ${id}`);
    return found;
  };

  const mA1 = findMount('L_A1');
  const mA2 = findMount('L_A2');
  const mA3 = findMount('L_A3');
  const mB1 = findMount('L_B1');
  const mC1 = findMount('L_C1');
  const mC2 = findMount('L_C2');
  const mC3 = findMount('L_C3');
  const mE7 = findMount('L_E7');

  const corridorSconceLights = ZONE_E.columnPositions.map((_colPos, index) => {
    const mountId = `L_E${index + 1}` as FixtureMount['id'];
    const mount = findMount(mountId);
    return keyed(`light/${mountId}`, {
      components: {
        Name: { value: `Corridor Sconce Light ${index + 1}` },
        Transform: { pos: mount.position },
        SpotLight: {
          direction: normalizeDir(mount.position, mount.target),
          color: [1.0, 0.92, 0.78],
          intensity: 58,
          range: 6.0,
          innerConeDeg: 16,
          outerConeDeg: 30,
        },
        // All 6 corridor sconces share ONE MaterialChildAsset -> 1 Atlas slot (deduplicatedCount = 5)!
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.corridorFlickerMic),
          scale: [0.85, 0.85, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.3,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    });
  });

  const rulerPillarEntities = ZONE_D.rulerPillars.map((pillar, index) =>
    meshEntity(
      `zone-d/ruler-pillar-${index}`,
      `North Ruler Pillar Z=${pillar.z} X=${pillar.x}`,
      pillar.tall ? MESH_REFS.rulerPillarTall : MESH_REFS.rulerPillarShort,
      pillar.position,
      { scale: [1, pillar.scaleY, 1] },
    ),
  );

  // RectAreaLight emits along its local +Z axis; reversing from/to in fromLookAt aligns +Z toward target.
  const rectLightPos: Vec3 = [10.98, 2.15, 6.25];
  const rectLightQuat = lookAtQuat(mC1.target, rectLightPos);

  const entities = Object.fromEntries([
    // -----------------------------------------------------------------------
    // Camera & Atmospheric Environment (Nighttime Courtyard Mood)
    // -----------------------------------------------------------------------
    keyed(SCENE_ENTITY_KEYS.camera, {
      components: {
        Name: { value: 'Main Camera' },
        Transform: {
          pos: heroCam.position,
          quat: heroCamQuat,
        },
        Camera: {
          ...perspective({
            fov: heroCam.fovDeg * DEG_TO_RAD,
            aspect: 16 / 9,
            near: 0.15,
            far: 260,
          }),
          tonemap: TONEMAP_ACES_FILMIC,
          antialias: ANTIALIAS_FXAA,
          exposure: 1.28,
          bloom: BLOOM_ENABLED,
          bloomThreshold: 1.15,
          bloomIntensity: 0.16,
          bloomRadius: 0.42,
          clearColor: [0.012, 0.022, 0.048, 1],
        },
        ScreenSpaceReflection: {
          maxDistance: 20,
          thickness: 0.28,
          maxRoughness: 0.48,
        },
      },
    }),

    keyed('env/skylight', {
      components: {
        Name: { value: 'Night Sky Hemisphere IBL' },
        Skylight: {
          color: [0.16, 0.26, 0.46],
          groundColor: [0.055, 0.075, 0.12],
          intensity: 0.26,
        },
      },
    }),

    keyed('env/height-fog', {
      components: {
        Name: { value: 'Courtyard Night Mist' },
        Fog: {
          mode: FogModeValue.exp,
          color: [0.014, 0.026, 0.056],
          density: 0.0075,
          heightFalloff: 0.18,
          maxOpacity: 0.62,
        },
      },
    }),

    // -----------------------------------------------------------------------
    // Courtyard Light Function Lighting
    // 5 SpotLight shadow tiles (L_A1, L_A2, L_A3, L_C2, L_E7) + 1 Directional CSM (L_D1) + 2 Point Shadows (L_B1, L_C3)
    // -----------------------------------------------------------------------
    keyed('light/L_D1', {
      components: {
        Name: { value: 'L_D1 Moonlight Directional' },
        DirectionalLight: {
          direction: MOON_OUTGOING_DIRECTION,
          color: [0.58, 0.74, 1.0],
          intensity: 0.85,
          castShadow: true,
          shadowDistance: 58,
          mapSize: 2048,
          cascadeCount: 3,
          shadowIntensity: 0.92,
          sourceAngle: 0.65,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.moonClouds),
          scale: [22, 22, 22],
          anchor: [0, 0, 0],
          fadeDistance: 32,
          disabledBrightness: 0.45,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    keyed('light/L_A1', {
      components: {
        Name: { value: 'L_A1 Pool Spotlight' },
        Transform: { pos: mA1.position },
        SpotLight: {
          direction: normalizeDir(mA1.position, mA1.target),
          color: [0.58, 0.92, 1.0],
          intensity: 210,
          range: 8.5,
          innerConeDeg: 20,
          outerConeDeg: 35,
          castShadow: true,
          mapSize: 1024,
          shadowIntensity: 1.0,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.radialFan),
          scale: [0.68, 0.68, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.25,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    keyed('light/L_A2', {
      components: {
        Name: { value: 'L_A2 Brick Wall Spotlight' },
        Transform: { pos: mA2.position },
        SpotLight: {
          direction: normalizeDir(mA2.position, mA2.target),
          color: [1.0, 0.99, 0.97],
          intensity: 260,
          range: 8.5,
          innerConeDeg: 24,
          outerConeDeg: 34,
          castShadow: true,
          mapSize: 1024,
          shadowIntensity: 1.0,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.videoWall),
          scale: [0.5, 0.35, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.25,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    keyed('light/L_A3', {
      components: {
        Name: { value: 'L_A3 Wood Deck Spotlight' },
        Transform: { pos: mA3.position },
        SpotLight: {
          direction: normalizeDir(mA3.position, mA3.target),
          color: [1.0, 0.98, 0.96],
          intensity: 220,
          range: 8.5,
          innerConeDeg: 26,
          outerConeDeg: 40,
          castShadow: true,
          mapSize: 1024,
          shadowIntensity: 1.0,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.sanhuLogo),
          scale: [0.58, 0.58, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.25,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    keyed('light/L_B1', {
      components: {
        Name: { value: 'L_B1 Pavilion Lantern PointLight' },
        Transform: { pos: mB1.position },
        PointLight: {
          color: [1.0, 0.94, 0.86],
          intensity: 64,
          range: 5.4,
        },
        PointLightShadow: {
          mapSize: 512,
          nearPlane: 0.3,
          farPlane: 5.5,
          shadowIntensity: 1.0,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.cubeLantern),
          scale: [1.0, 1.0, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.25,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    keyed('light/L_C1', {
      components: {
        Name: { value: 'L_C1 East Window RectAreaLight' },
        Transform: {
          pos: rectLightPos,
          quat: rectLightQuat,
        },
        RectAreaLight: {
          color: [0.95, 0.98, 1.0],
          intensity: 11.5,
          width: 2.2,
          height: 1.4,
          range: 6.2,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.rectBlinds),
          scale: [3.2, 2.2, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.25,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    keyed('light/L_C2', {
      components: {
        Name: { value: 'L_C2 Gallery Curved Wall Spotlight' },
        Transform: { pos: mC2.position },
        SpotLight: {
          direction: normalizeDir(mC2.position, mC2.target),
          color: [0.92, 0.97, 1.0],
          intensity: 82,
          range: 5.2,
          innerConeDeg: 24,
          outerConeDeg: 36,
          castShadow: true,
          mapSize: 1024,
          shadowIntensity: 1.0,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.rt2dRipple),
          scale: [0.62, 0.62, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.25,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    keyed('light/L_C3', {
      components: {
        Name: { value: 'L_C3 Alcove Crystal PointLight' },
        Transform: { pos: mC3.position },
        PointLight: {
          color: [0.92, 0.98, 1.0],
          intensity: 6.5,
          range: 5.0,
        },
        PointLightShadow: {
          mapSize: 512,
          nearPlane: 0.22,
          farPlane: 5.5,
          shadowIntensity: 1.0,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.volumeNoise3d),
          scale: [1.0, 1.0, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.25,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    ...corridorSconceLights,

    keyed('light/L_E7', {
      components: {
        Name: { value: 'L_E7 Orthogonal Pedestal Spotlight' },
        Transform: { pos: mE7.position },
        SpotLight: {
          direction: normalizeDir(mE7.position, mE7.target),
          color: [1.0, 0.96, 0.88],
          intensity: 165,
          range: 4.8,
          innerConeDeg: 18,
          outerConeDeg: 32,
          iesProfile: guidText(LF_TEXTURE_REFS.iesPedestal),
          cookie: guidText(LF_TEXTURE_REFS.cookieVignette),
          castShadow: true,
          mapSize: 1024,
          shadowIntensity: 1.0,
        },
        LightFunction: {
          material: guidText(LF_MATERIAL_REFS.orthogonalGrid),
          scale: [0.68, 0.68, 1.0],
          fadeDistance: LOCAL_LIGHT_FUNCTION_FADE_DISTANCE,
          disabledBrightness: 0.3,
          uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp,
          rollDeg: 0,
          rectConeAngleDeg: 0,
        },
      },
    }),

    // -----------------------------------------------------------------------
    // Zone A — Hero Stage (Pool + Brick Wall + Slatted Wood Deck)
    // -----------------------------------------------------------------------
    meshEntity('zone-a/pool-basin', 'Pool Tiled Basin', MESH_REFS.poolBasin, ZONE_A.pool.center),
    meshEntity('zone-a/pool-coping', 'Pool Stone Coping', MESH_REFS.poolCoping, ZONE_A.pool.center),
    meshEntity(
      'zone-a/pool-water-surface',
      'Pool Water Surface',
      MESH_REFS.poolWaterSurface,
      [ZONE_A.pool.center[0], ZONE_A.pool.waterY, ZONE_A.pool.center[2]],
      { castShadow: false },
    ),
    meshEntity(
      'zone-a/pool-pedestal',
      'Pool Semi-Submerged Pedestal',
      MESH_REFS.poolPedestal,
      ZONE_A.pool.pedestalPos,
    ),
    meshEntity(
      'zone-a/pool-tilted-ring',
      'Pool Tilted Metallic Ring',
      MESH_REFS.poolTiltedRing,
      ZONE_A.pool.tiltedRingPos,
      {
        rotation: eulerQuat(
          ZONE_A.pool.tiltedRingTiltRad[0],
          ZONE_A.pool.tiltedRingTiltRad[1],
          ZONE_A.pool.tiltedRingTiltRad[2],
        ),
      },
    ),
    meshEntity(
      'zone-a/brick-wall-body',
      'Central Relief Red Brick Wall',
      MESH_REFS.brickWallBody,
      ZONE_A.brickWall.position,
    ),
    meshEntity(
      'zone-a/brick-wall-frame',
      'Central Brick Wall Stone Frame',
      MESH_REFS.brickWallFrame,
      ZONE_A.brickWall.position,
    ),
    meshEntity('zone-a/wood-deck', 'Raised Slatted Wood Deck', MESH_REFS.woodDeck, ZONE_A.woodDeck.position),
    meshEntity(
      'zone-a/wood-torus',
      'Brushed Gold Torus',
      MESH_REFS.woodTorus,
      ZONE_A.woodDeck.props.goldTorusPos,
      { rotation: yawQuat(-0.48) },
    ),
    meshEntity(
      'zone-a/ceramic-vase',
      'Matte Ceramic Vase',
      MESH_REFS.ceramicVase,
      ZONE_A.woodDeck.props.ceramicVasePos,
    ),
    meshEntity(
      'zone-a/obsidian-sphere',
      'Glossy Obsidian Sphere',
      MESH_REFS.obsidianSphere,
      ZONE_A.woodDeck.props.obsidianSpherePos,
    ),

    // -----------------------------------------------------------------------
    // Zone B — West Lantern Pavilion & Dynamic Sculptures
    // -----------------------------------------------------------------------
    meshEntity(
      'zone-b/pavilion-structure',
      'West 4-Pillar Stone Pavilion',
      MESH_REFS.pavilionStructure,
      ZONE_B.center,
    ),
    meshEntity('zone-b/lantern-frame', 'Hanging Openwork Lantern', MESH_REFS.lanternFrame, ZONE_B.lanternPos, {
      castShadow: false,
    }),
    meshEntity(
      'zone-b/twisted-column',
      'Twisted Metallic Column',
      MESH_REFS.twistedColumn,
      ZONE_B.sculptures.twistedColumnPos,
    ),
    meshEntity(
      'zone-b/marble-arch',
      'Matte Marble Arch',
      MESH_REFS.marbleArch,
      ZONE_B.sculptures.marbleArchPos,
      { rotation: yawQuat(ZONE_B.sculptures.marbleArchYawRad) },
    ),
    meshEntity(
      'zone-b/gyro-pedestal',
      'Gyro Sculpture Pedestal',
      MESH_REFS.gyroPedestal,
      ZONE_B.sculptures.gyroPedestalPos,
    ),
    meshEntity(
      SCENE_ENTITY_KEYS.gyroOuterRing,
      'Gyro Outer Brass Ring',
      MESH_REFS.gyroOuterRing,
      ZONE_B.sculptures.gyroPivotPos,
    ),
    meshEntity(
      SCENE_ENTITY_KEYS.gyroInnerRing,
      'Gyro Inner Titanium Ring',
      MESH_REFS.gyroInnerRing,
      ZONE_B.sculptures.gyroPivotPos,
    ),
    meshEntity(
      SCENE_ENTITY_KEYS.gyroCoreHub,
      'Gyro Core Hub',
      MESH_REFS.gyroCoreHub,
      ZONE_B.sculptures.gyroPivotPos,
    ),
    ...ZONE_B.sculptures.rockClusterPositions.map((pos, index) =>
      meshEntity(`zone-b/rock-cluster-${index}`, `Garden Rock Cluster ${index + 1}`, MESH_REFS.rockCluster, pos, {
        rotation: yawQuat(rockYaws[index] ?? 0),
      }),
    ),
    ...ZONE_B.sculptures.shrubClusterPositions.map((pos, index) =>
      meshEntity(
        `zone-b/shrub-cluster-${index}`,
        `Geometric Shrub Cluster ${index + 1}`,
        MESH_REFS.shrubCluster,
        pos,
        { rotation: yawQuat(shrubYaws[index] ?? 0) },
      ),
    ),

    // -----------------------------------------------------------------------
    // Zone C — East Semi-Open Exhibition Gallery & Optical Showcase
    // -----------------------------------------------------------------------
    meshEntity('zone-c/gallery-shell', 'East Exhibition Gallery Shell', MESH_REFS.galleryShell, ZONE_C.center),
    meshEntity(
      'zone-c/gallery-curved-wall',
      'Gallery Curved Matte Wall',
      MESH_REFS.galleryCurvedWall,
      ZONE_C.curvedWallPos,
    ),
    meshEntity(
      'zone-c/gallery-dome-alcove',
      'Gallery Domed Alcove',
      MESH_REFS.galleryDomeAlcove,
      ZONE_C.domeAlcovePos,
    ),
    meshEntity(
      'zone-c/frosted-screen-frame',
      'Frosted Glass Screen Frame',
      MESH_REFS.glassScreenFrame,
      ZONE_C.props.frostedScreenPos,
      { rotation: yawQuat(ZONE_C.props.frostedScreenYawRad) },
    ),
    meshEntity(
      'zone-c/frosted-glass-pane',
      'Frosted Translucent Glass Pane',
      MESH_REFS.frostedGlassPane,
      ZONE_C.props.frostedScreenPos,
      { rotation: yawQuat(ZONE_C.props.frostedScreenYawRad), castShadow: false },
    ),
    meshEntity(
      'zone-c/tinted-screen-frame',
      'Tinted Glass Screen Frame',
      MESH_REFS.glassScreenFrame,
      ZONE_C.props.tintedScreenPos,
      { rotation: yawQuat(ZONE_C.props.tintedScreenYawRad) },
    ),
    meshEntity(
      'zone-c/tinted-glass-pane',
      'Tinted Translucent Glass Pane',
      MESH_REFS.tintedGlassPane,
      ZONE_C.props.tintedScreenPos,
      { rotation: yawQuat(ZONE_C.props.tintedScreenYawRad), castShadow: false },
    ),
    meshEntity('zone-c/jade-stand', 'Jade Medium Stand', MESH_REFS.jadeStand, ZONE_C.props.jadeStandPos),
    meshEntity(
      'zone-c/jade-medium-block',
      'Thick Jade SingleLayerMedium Block',
      MESH_REFS.jadeMediumBlock,
      ZONE_C.props.jadeBlockPos,
      { castShadow: false },
    ),
    meshEntity(
      'zone-c/calib-bench',
      'Roughness Calibration Stepped Bench',
      MESH_REFS.calibBench,
      ZONE_C.props.calibBenchPos,
    ),
    ...ZONE_C.props.calibSpheres.map((spec, index) =>
      meshEntity(
        `zone-c/calib-sphere-${index}`,
        `Calibration Metal Sphere (R=${spec.roughness})`,
        calibSphereMeshes[index]!,
        spec.position,
      ),
    ),
    meshEntity(
      'zone-c/crystal-pedestal',
      'Crystal Alcove Pedestal',
      MESH_REFS.crystalPedestal,
      ZONE_C.props.crystalPedestalPos,
    ),
    meshEntity(
      'zone-c/poly-crystal',
      'Multifaceted Optical Crystal',
      MESH_REFS.polyCrystal,
      ZONE_C.props.crystalPos,
      { castShadow: false },
    ),

    // -----------------------------------------------------------------------
    // Zone D — Courtyard Paving, Horizon Apron, Perimeter Walls & 40m Ruler Array
    // -----------------------------------------------------------------------
    meshEntity('zone-d/courtyard-ground', 'Courtyard Slate Paving', MESH_REFS.courtyardGround, [0, 0, 0]),
    meshEntity('zone-d/horizon-apron', 'Courtyard Horizon Ground', MESH_REFS.horizonApron, [0, 0, 0]),
    meshEntity('zone-d/perimeter-walls', 'Courtyard Perimeter Garden Walls', MESH_REFS.perimeterWalls, [0, 0, 0]),
    ...rulerPillarEntities,

    // -----------------------------------------------------------------------
    // Zone E — South 6-Pillar Granite Corridor & Orthogonal Pedestal
    // -----------------------------------------------------------------------
    meshEntity('zone-e/corridor-walkway', 'South Corridor Stone Walkway', MESH_REFS.corridorWalkway, ZONE_E.walkwayCenter),
    meshEntity('zone-e/corridor-canopy', 'South Corridor Canopy', MESH_REFS.corridorCanopy, ZONE_E.canopyCenter),
    ...ZONE_E.columnPositions.map((pos, index) =>
      meshEntity(`zone-e/corridor-column-${index}`, `Granite Corridor Column ${index + 1}`, MESH_REFS.corridorColumn, pos),
    ),
    ...ZONE_E.planterPositions.map((pos, index) =>
      meshEntity(`zone-e/bronze-planter-${index}`, `Bronze Planter ${index + 1}`, MESH_REFS.bronzePlanter, pos),
    ),
    meshEntity(
      'zone-e/orthogonal-pedestal',
      'Orthogonal Stone Pedestal',
      MESH_REFS.orthogonalPedestal,
      ZONE_E.orthogonalPedestal.position,
    ),
    meshEntity(
      'zone-e/copper-tray',
      'Orthogonal Copper Tray',
      MESH_REFS.copperTray,
      ZONE_E.orthogonalPedestal.copperTrayPos,
    ),
    meshEntity(
      'zone-e/hyperbolic-pillar',
      'Hyperbolic Marble Sculpture Pillar',
      MESH_REFS.hyperbolicPillar,
      ZONE_E.orthogonalPedestal.hyperbolicPillarPos,
    ),

    // -----------------------------------------------------------------------
    // Architectural Light Fixture Shells (14 local light mounts, toggleable)
    // -----------------------------------------------------------------------
    keyed(SCENE_ENTITY_KEYS.fixturesRoot, {
      components: {
        Name: { value: 'Light Fixture Shells' },
        Transform: { pos: [0, 0, 0], scale: [1, 1, 1], quat: IDENTITY_QUAT },
        Visibility: { state: VisibilityStateValue.visible },
      },
    }),
    ...FIXTURE_MOUNTS.flatMap(buildFixtureEntities),
  ]);

  return {
    kind: 'scene',
    entities,
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.scene,
  name: 'Light Function Courtyard / Scene',
  sceneComponents: [
    Camera,
    ChildOf,
    DirectionalLight,
    Fog,
    LightFunction,
    MeshFilter,
    MeshRenderer,
    Name,
    PointLight,
    PointLightShadow,
    RectAreaLight,
    ScreenSpaceReflection,
    ShadowParticipation,
    Skylight,
    SpotLight,
    Transform,
    Visibility,
  ],
  build: () => ok({ [SCENE_KEYS.courtyard]: buildCourtyardScene() }),
});
