import { quat } from '@forgeax/engine/math';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import {
  CharacterController,
  CharacterMotor,
  Collider,
  ColliderShapeValue,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import {
  ANTIALIAS_TSR,
  BLOOM_ENABLED,
  DirectionalShadowFilterValue,
  Instances,
  Atmosphere,
  Camera,
  DirectionalLight,
  Fog,
  LightShafts,
  MeshFilter,
  MeshRenderer,
  perspective,
  PlanarReflection,
  PointLight,
  ScreenSpaceReflection,
  SpotLight,
  ShadowParticipation,
  Skylight,
  SkyboxBackground,
  TONEMAP_ACES_FILMIC,
  VolumetricCloudLayer,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '@forgeax/engine/render';
import { ChildOf, Name, Transform } from '@forgeax/engine/scene';
import { Skin } from '@forgeax/engine/geometry/skinning';
import type { AssetGuid, SceneAsset, SceneEntity } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { assetGuid, guidText, PACKAGE_IDS } from './shared/asset-refs.ts';
import { HELD_SHOT } from './shared/shot.ts';
import { LIGHTING, TIME_OF_DAY } from './shared/time-of-day.ts';
import { PLAYER_COLLIDER, PLAYER_RIG } from './shared/player-rig.ts';
import { Terrain } from '@forgeax/engine/terrain';
import { TERRAIN_ORIGIN } from './env/terrain-field.ts';
import { LAKE_SIZE, PROPS_PACKAGE, ROCK_VARIANTS } from './env/props.pack.ts';
import { rangeMesh } from './env/range.pack.ts';
import { DAM, DAM_ARCH, outletLanding, outletMouth, RIVER } from './env/dam-layout.ts';
import { ParticleEffectPlayer } from '@forgeax/engine/vfx';
import { outletSprayEffect } from './vfx/outlet-spray.pack.ts';
import { forestEntities } from './env/forest.ts';
import { MIST_BANKS, mistBanksTexture, VALLEY_FOG, valleyFogTexture } from './env/mist.pack.ts';
import { AHEAD_PLAN, fromCamera, LAKE_FAR_PLANE, LAKE_PLANE, ROVER, STATION, trackTangent } from './env/approach-layout.ts';
import { roverMesh } from './rover/rover.pack.ts';
import { APPROACH_ORIGIN } from './env/approach-parts.ts';
import { APPROACH_VARIANTS, approachAsset } from './env/approach.pack.ts';
import { scatterBoulders, scatterCliffs, scatterRiverStones, scatterShot2RiverRocks, scatterFireweed, scatterPosies, scatterShrubs, scatterTrackStones, scatterTufts as scatterApproachTufts, spotAt } from './env/approach-scatter.ts';
import { damAsset, WATER_SIZE } from './env/dam.pack.ts';
import { LAKE_CENTRE, scatterGrass, scatterRocks } from './env/scatter.ts';
import { TERRAIN_PACKAGE } from './env/terrain.pack.ts';
import { RAIL, railAt, siteToWorld, THRESHOLD } from './env/threshold-layout.ts';
import { DOOR_HINGE, HALLWAY, LAMP, SITE_ORIGIN } from './env/threshold-parts.ts';
import { scatterLeaves, scatterStalks, scatterTufts } from './env/threshold-scatter.ts';
import { thresholdAsset, TUFT_VARIANTS } from './env/threshold.pack.ts';
import { doorMesh } from './env/threshold-door.pack.ts';
import { CLOUD_MATERIAL } from './sky/cloud.pack.ts';
import { DAWN_SKY } from './sky/dawn-sky.pack.ts';
import { orbitPosition } from '@forgeax/engine/scene';
import { CAMERA_DISTANCE, CAMERA_TARGET_HEIGHT, INITIAL_CAMERA_PITCH } from './shared/third-person.ts';

// The outlet spray particles stall the renderer beside the lake's single-layer medium (the
// morning: frames stop at about 12, host frame p95 near 5 s; docs/feedback.md). Only the
// plain-water dawn carries them.
const SPRAY_PARTICLES = LIGHTING.plainWater;

/**
 * Round 43: shade over the lake's far shore (concept: a dark forested shore under the range,
 * the low sun behind it). The shore trees stand 1 to 1.5 km out on the range's foot, past the
 * last cascade at 900 m, so they were fully sunlit cream cards. Shadows now reach 1600 m, and
 * these layer-2 knolls (no camera draws them) stand 1300 m out behind the fringe, from 150 m
 * to 1 km right of the view axis, 78 to 96 m above the water: the 5.4 degree sun still
 * passes over them onto the headland at 600 m (the range itself as caster shaded it too).
 */
function farShoreShade(): (readonly [string, SceneEntity])[] {
  const theta = Math.atan2(AHEAD_PLAN[0], AHEAD_PLAN[1]);
  const quat: [number, number, number, number] = [0, Math.sin(theta / 2), 0, Math.cos(theta / 2)];
  // [ahead, left, half length, top above the water]. Tops stay under the ray from the
  // headland (600 m ahead, 100 to 300 m left), which crosses 1300 m at 75 m and 70 to -130 m left.
  const knolls: readonly (readonly [number, number, number, number])[] = [
    [1290, -200, 90, 78],
    [1320, -380, 110, 92],
    [1300, -580, 120, 86],
    [1330, -790, 120, 96],
    [1300, -980, 110, 84],
  ];
  // Rock meshes 0 and 1 reach 0.98 and 0.80 of their scale above their origin, 1.1 to 1.2 along X.
  const reach = [0.98, 0.8] as const;
  return knolls.map(([ahead, left, half, top], i) => {
    const [x, z] = fromCamera(ahead, left);
    return meshEntity(`shore-shade/${i}`, `Shore Shade ${i}`, assetGuid(PROPS_PACKAGE, `mesh/rock/${i % 2}`), [x, -4.5, z], [half / 1.1, top / reach[i % 2], 18], quat, {
      MeshRenderer: { materials: [], renderLayers: 2 },
    });
  });
}
const PAINTED_SKY = LIGHTING.sky === 'painted';
const TERRAIN_GUID = guidText(assetGuid(TERRAIN_PACKAGE, 'terrain'));

function meshEntity(
  key: string,
  name: string,
  mesh: AssetGuid,
  position: readonly [number, number, number],
  scale: readonly [number, number, number] = [1, 1, 1],
  rotation: readonly [number, number, number, number] = [0, 0, 0, 1],
  extra: Record<string, Record<string, unknown>> = {},
): readonly [string, SceneEntity] {
  return [key, {
    components: {
      Name: { value: name },
      Transform: { pos: position, scale, quat: rotation },
      MeshFilter: { assetHandle: guidText(mesh) },
      MeshRenderer: { materials: [] },
      ...extra,
    },
  }];
}

function namedTransform(
  key: string,
  name: string,
  position: readonly [number, number, number],
  parent: string,
): readonly [string, SceneEntity] {
  return [key, {
    components: {
      Name: { value: name },
      Transform: { pos: position },
      ChildOf: { parent },
    },
  }];
}

function keyed(key: string, entity: SceneEntity): readonly [string, SceneEntity] {
  return [key, entity];
}

function staticCuboid(halfExtents: readonly [number, number, number]) {
  return {
    RigidBody: { type: RigidBodyTypeValue.static },
    Collider: {
      shape: ColliderShapeValue.cuboid,
      halfExtents,
      friction: 0.86,
      restitution: 0,
    },
  };
}

function instanced(
  key: string,
  name: string,
  mesh: string,
  transforms: Float32Array,
  castShadow = true,
  shadowOnly = false,
  receiveShadow = true,
): readonly [string, SceneEntity] {
  return [key, {
    components: {
      Name: { value: name },
      Transform: { pos: [0, 0, 0] },
      MeshFilter: { assetHandle: guidText(assetGuid(PROPS_PACKAGE, mesh)) },
      // Layer 2 is in no camera's mask; shadow maps draw every layer.
      MeshRenderer: shadowOnly ? { materials: [], renderLayers: 2 } : { materials: [] },
      Instances: { transforms },
      // Ground cover stays out of the shadow maps; contact shadows ground it instead.
      ...(castShadow ? {} : { ShadowParticipation: { cast: false, receive: receiveShadow } }),
    },
  }];
}

/** From the lamp over the door down to the slab about a metre out in front of it (site frame). */
const POOL_DIRECTION = (() => {
  const d = [-1.0, -2.8, 0.15] as const;
  const l = Math.hypot(d[0], d[1], d[2]);
  return [d[0] / l, d[1] / l, d[2] / l] as const;
})();

/** The service portal of shot 2: structure, door, fixtures, lights and ground cover. */
function thresholdEntities(): (readonly [string, SceneEntity])[] {
  const T = THRESHOLD;
  const site = (p: readonly [number, number, number]) => siteToWorld(SITE_ORIGIN[0] + p[0], SITE_ORIGIN[1] + p[1], SITE_ORIGIN[2] + p[2]);
  const part = (key: string, at: readonly [number, number, number] = [0, 0, 0], rotation: readonly [number, number, number, number] = [0, 0, 0, 1]) =>
    meshEntity(`threshold/${key}`, `Threshold ${key}`, thresholdAsset(`mesh/${key}`), site(at), [1, 1, 1], rotation);
  const open = (-T.door.openDeg * Math.PI) / 360;
  const lamp = [-LAMP.reach, LAMP.y, LAMP.z] as const;
  // All hang on the sight line from the shot through the gap the leaf leaves (frame x 1430
  // to 1527). Round 37: nearer the hall's middle (laterals were 0.5, 0.45, 0.4: the first
  // stood behind the leaf and the next two side by side at its edge) and a fourth near the
  // end, so the lamps recede one behind another down the hall (frame x 1480, 1496, 1500 and
  // 1510 at y 345, 387, 415 and 428; scratchpad r37/hall.mts).
  // Round 39: 0.4 (was 0.15): its globe was cut by the leaf's edge.
  // Round 41: the hall is 20 m long on the gap's sight line; four pendants 5 m apart recede
  // down the gap (frame x 1460, 1480, 1500, 1510 at y 292, 323, 342, 353; r41/hall.mts).
  const pendant = HALLWAY.at(3.2, T.corridor.height - 0.42, -0.15);
  const pendantMid = HALLWAY.at(8, T.corridor.height - 0.42, -0.1);
  const pendantFar = HALLWAY.at(13, T.corridor.height - 0.42, -0.05);
  const pendantEnd = HALLWAY.at(18, T.corridor.height - 0.42, 0);
  const spillFrom = HALLWAY.at(2.4, 2.25);
  const spillTo = [-3.4, 0, 0.9] as const;
  const spillLength = Math.hypot(spillTo[0] - spillFrom[0], spillTo[1] - spillFrom[1], spillTo[2] - spillFrom[2]);
  const k = LIGHTING.lampLight;
  const cover = (key: string, mesh: string, transforms: Float32Array): readonly [string, SceneEntity] => [key, {
    components: {
      Name: { value: key },
      Transform: { pos: [0, 0, 0] },
      MeshFilter: { assetHandle: guidText(thresholdAsset(mesh)) },
      MeshRenderer: { materials: [] },
      Instances: { transforms },
      ShadowParticipation: { cast: false, receive: true },
    },
  }];
  const light = (key: string, at: readonly [number, number, number], components: Record<string, Record<string, unknown>>): readonly [string, SceneEntity] =>
    [`threshold/${key}`, { components: { Name: { value: `Threshold ${key}` }, Transform: { pos: site(at) }, ...components } }];
  // Colliders: the slab under the feet and the block either side of the doorway.
  const mid = railAt((RAIL.t0 + RAIL.t1) / 2 + 0.4, (RAIL.width - RAIL.margin) / 2);
  const yaw = Math.atan2(-RAIL.dir[1], RAIL.dir[0]) / 2;
  const blockZ = (z0: number, z1: number): readonly [string, SceneEntity] => [`threshold/collider/${z0}`, {
    components: {
      Name: { value: 'Threshold Block Collider' },
      Transform: { pos: siteToWorld(T.wallX + T.depth / 2, T.floorY + 2, (z0 + z1) / 2) },
      ...staticCuboid([T.depth / 2, 6, (z1 - z0) / 2]),
    },
  }];
  return [
    part('wall'),
    part('block'),
    part('hall-fittings'),
    part('conduits'),
    meshEntity('threshold/door-frame', 'Threshold door frame', doorMesh('frame'), site([0, 0, 0])),
    part('slab'),
    part('rail'),
    part('lamp', lamp),
    part('pendant', pendant),
    part('door', DOOR_HINGE, [0, Math.sin(open), 0, Math.cos(open)]),
    meshEntity('threshold/door-leaf', 'Threshold door leaf', doorMesh('leaf'), site(DOOR_HINGE), [1, 1, 1], [0, Math.sin(open), 0, Math.cos(open)]),
    meshEntity('threshold/pendant-mid', 'Threshold pendant mid', thresholdAsset('mesh/pendant'), site(pendantMid)),
    meshEntity('threshold/pendant-far', 'Threshold pendant far', thresholdAsset('mesh/pendant'), site(pendantFar)),
    meshEntity('threshold/pendant-end', 'Threshold pendant end', thresholdAsset('mesh/pendant'), site(pendantEnd)),
    // Round 36: 9 (was 6.5) over 8 m: the lamp's pool reaches the wet slab in front of the door.
    // Round 37: the lamp as a tight pool (concept: a warm glow round the fitting, light falling
    // off down the door onto the slab). The point light 0.26 m off the wall at 9 over 8 m burnt
    // an overexposed blob into the concrete; it is now a weak halo, and a cone aimed down and
    // out from the fitting lays the pool on the door and the slab in front of it.
    // Round 40: 3.2 over 5 m (was 2.2 over 3.5): the warm key falls off round the lantern over the wall (concept).
    light('lamp-light', [lamp[0] - 0.02, lamp[1] - 0.06, lamp[2]], { PointLight: { color: [1, 0.5, 0.19], intensity: 3.2 * k, range: 5, sourceRadius: 0.12 } }),
    light('lamp-pool', [lamp[0] - 0.05, lamp[1] - 0.12, lamp[2]], {
      SpotLight: {
        direction: POOL_DIRECTION,
        color: [1, 0.48, 0.16],
        // Round 38: 34 (was 20): a warm amber pool on the door and the wet slab below it.
        intensity: 34 * k,
        range: 7,
        // Round 39: the globe's size in the wet slab (engine e6c4f94d9c): a long glint, not a dot.
        sourceRadius: 0.12,
        // Round 45: 28 degrees (46 before): the cone laid amber over the whole slab (rgb 65 / 46 / 38
        // left of the door, concept a grey 59 / 55 / 53); the pool stays on the door and before it.
        innerConeDeg: 10,
        outerConeDeg: 28,
        castShadow: false,
      },
    }),
    light('spill', spillFrom, {
      SpotLight: {
        direction: [(spillTo[0] - spillFrom[0]) / spillLength, (spillTo[1] - spillFrom[1]) / spillLength, (spillTo[2] - spillFrom[2]) / spillLength],
        color: [1, 0.52, 0.2],
        // Unshadowed with a wide soft edge: the door leaf and frame shadows cut it into a hard
        // wedge on the slab (round 29); the doorway still bounds it to the walkway in front.
        // Round 38: 50 (was 30): the doorway spills amber over the wet slab (concept x 1200 to 1450).
        intensity: 50 * k,
        range: 16,
        // Round 39: the lit doorway as a source, so the wet slab streaks it out toward the eye.
        sourceRadius: 0.5,
        sourceLength: 1.6,
        innerConeDeg: 8,
        outerConeDeg: 58,
        castShadow: false,
      },
    }),
    // The hall is lit along its length so it reads deep: a warm pool under each pendant.
    light('hall-light', [pendant[0], pendant[1] - 0.1, pendant[2]], { PointLight: { color: [1, 0.52, 0.2], intensity: 9 * k, range: 7, sourceRadius: 0.15 } }),
    // Each pool weaker deeper in: the corridor falls off into the dark (round 30: an evenly lit box).
    // Round 40: about twice as strong (4.5 / 1.1 / 0.6 before): the concept's corridor glows
    // amber in layers down its length, ours read dim (both round 39 reviews).
    // Round 41: pools 5 m apart down the longer hall, dark wall between them.
    light('hall-mid', [pendantMid[0], pendantMid[1] - 0.1, pendantMid[2]], { PointLight: { color: [1, 0.52, 0.2], intensity: 8 * k, range: 5, sourceRadius: 0.15 } }),
    light('hall-far', [pendantFar[0], pendantFar[1] - 0.1, pendantFar[2]], { PointLight: { color: [1, 0.54, 0.22], intensity: 7 * k, range: 5, sourceRadius: 0.15 } }),
    light('hall-end', [pendantEnd[0], pendantEnd[1] - 0.1, pendantEnd[2]], { PointLight: { color: [1, 0.56, 0.24], intensity: 6 * k, range: 5, sourceRadius: 0.15 } }),
    ...scatterTufts(TUFT_VARIANTS).map((set, i) => cover(`threshold/tufts/${i}`, `mesh/tuft/${i}`, set.transforms)),
    cover('threshold/stalks', 'mesh/stalk', scatterStalks().transforms),
    cover('threshold/leaves', 'mesh/leaf', scatterLeaves().transforms),
    ['threshold/collider/slab', {
      components: {
        Name: { value: 'Threshold Slab Collider' },
        Transform: { pos: siteToWorld(mid[0], T.floorY - 0.25, mid[1]), quat: [0, Math.sin(yaw), 0, Math.cos(yaw)] },
        ...staticCuboid([(RAIL.t1 - RAIL.t0) / 2 + 0.4, 0.25, (RAIL.width + RAIL.margin) / 2]),
      },
    }],
    blockZ(T.z0, T.doorZ - T.door.width / 2),
    blockZ(T.doorZ + T.door.width / 2, T.z1),
  ];
}

/** Shot 1: the track, the fence, the station and what grows along them. */
function approachEntities(): (readonly [string, SceneEntity])[] {
  const part = (key: string, at: readonly [number, number, number], rotation: readonly [number, number, number, number] = [0, 0, 0, 1], extra: Record<string, Record<string, unknown>> = {}) =>
    meshEntity(`approach/${key}`, `Approach ${key}`, approachAsset(`mesh/${key}`), at, [1, 1, 1], rotation, extra);
  const cover = (key: string, mesh: string, transforms: Float32Array, cast: boolean): readonly [string, SceneEntity] => [`approach/${key}`, {
    components: {
      Name: { value: `Approach ${key}` },
      Transform: { pos: [0, 0, 0] },
      MeshFilter: { assetHandle: guidText(approachAsset(mesh)) },
      MeshRenderer: { materials: [] },
      Instances: { transforms },
      ...(cast ? {} : { ShadowParticipation: { cast: false, receive: true } }),
    },
  }];
  const site: readonly [number, number, number] = [STATION.centre[0], STATION.floorY, STATION.centre[1]];
  const turn: readonly [number, number, number, number] = [0, Math.sin(STATION.yaw / 2), 0, Math.cos(STATION.yaw / 2)];
  const sets = (name: string, count: number, scattered: { transforms: Float32Array }[], cast: boolean) =>
    scattered.slice(0, count).map((set, i) => cover(`${name}/${i}`, `mesh/${name}/${i}`, set.transforms, cast));
  // The rover stands in the ruts, a little off the track's line as if it had just stopped.
  const [tx, tz] = trackTangent(ROVER.s);
  const heading = Math.atan2(tx, tz) + ROVER.turn;
  const stand = spotAt(ROVER.s, ROVER.side);
  return [
    meshEntity('approach/rover', 'Survey Rover', roverMesh(), [stand.x, stand.y - 0.012 * ROVER.scale, stand.z], [ROVER.scale, ROVER.scale, ROVER.scale], [0, Math.sin(heading / 2), 0, Math.cos(heading / 2)]),
    part('ground', APPROACH_ORIGIN),
    part('puddles', APPROACH_ORIGIN, [0, 0, 0, 1], { ShadowParticipation: { cast: false, receive: true } }),
    part('fence', APPROACH_ORIGIN),
    part('gorge-wall', APPROACH_ORIGIN),
    part('rapids', APPROACH_ORIGIN, [0, 0, 0, 1], { ShadowParticipation: { cast: false, receive: true } }),
    part('wakes', APPROACH_ORIGIN, [0, 0, 0, 1], { ShadowParticipation: { cast: false, receive: true } }),
    ...sets('cliff', APPROACH_VARIANTS.boulder, scatterCliffs(APPROACH_VARIANTS.boulder), true),
    ...sets('stone-wet', APPROACH_VARIANTS.boulder, scatterRiverStones(APPROACH_VARIANTS.boulder), true),
    // Round 43, dawn: boulders in the river under shot 2 (approach-scatter.ts `scatterShot2RiverRocks`).
    // Round 45: dropped; from the walkway the rocks read as black blobs (both round 44 reviews).
    // Their wakes stay as foam over the rapids.
    ...(false && TIME_OF_DAY === 'dawn' ? scatterShot2RiverRocks(APPROACH_VARIANTS.boulder).map((set, i) => cover(`river-rock/${i}`, `mesh/stone-wet/${i}`, set.transforms, true)) : []),
    part('station', site, turn),
    part('station-ivy', site, turn),
    ...sets('boulder', APPROACH_VARIANTS.boulder, scatterBoulders(APPROACH_VARIANTS.boulder), true),
    // Loose stones on the track: their own varied pale meshes; contact shadows ground them.
    ...sets('pebble', APPROACH_VARIANTS.pebble, scatterTrackStones(APPROACH_VARIANTS.pebble), false),
    ...sets('shrub', APPROACH_VARIANTS.shrub, scatterShrubs(APPROACH_VARIANTS.shrub), true),
    ...sets('tuft', APPROACH_VARIANTS.tuft, scatterApproachTufts(APPROACH_VARIANTS.tuft), false),
    ...sets('fireweed', APPROACH_VARIANTS.fireweed, scatterFireweed(APPROACH_VARIANTS.fireweed), false),
    ...sets('posy', APPROACH_VARIANTS.posy, scatterPosies(APPROACH_VARIANTS.posy), false),
  ];
}

// Both water planes are the same size, so one transform serves either mesh.
const WATER_MESH = LIGHTING.plainWater && WATER_SIZE === LAKE_SIZE ? damAsset('mesh/water') : assetGuid(PROPS_PACKAGE, 'mesh/lake');

// Spray over the stilling basin as stacked slabs, thinner with height: a volume has one
// density, and a single box ends in a ruled line where it stops.
const MIST_LAYERS: readonly (readonly [number, number, number])[] =
  LIGHTING.mist > 0
    ? ([[-2, 7, 0.02], [7, 14, 0.011], [14, 21, 0.006], [21, 29, 0.003], [29, 38, 0.0014]] as const)
        .filter(([, b]) => b <= LIGHTING.mistTop)
        // Round 44, morning: the thinner chute sheets need the spray at their foot (concept: mist
        // rising off the plunge), so the two low slabs are denser.
        .map(([a, b, d]) => [a, b, d * LIGHTING.mist * (TIME_OF_DAY === 'morning' && b <= 14 ? 1.45 : 1)] as const)
    : [];


/** Sun, sky/clouds, mist volumes and height fog for the active time of day. */
function skyAndFogEntities(): (readonly [string, SceneEntity])[] {
  return [
    keyed('sun', {
      components: {
        Name: { value: 'Sun' },
        DirectionalLight: {
          direction: LIGHTING.sunDirection,
          // Bare lights default off; this game explicitly requests sun shadows.
          color: LIGHTING.sunColor,
          intensity: LIGHTING.sunIntensity,
          castShadow: true,
          // Four cascades out to the far shore: beyond the last one a crown has no self-shadow
          // and reads as a cream cut-out against the dark forest the concept shows.
          cascadeCount: 4,
          mapSize: 4096,
          shadowDistance: 1600,
          splitLambda: 0.93,
          staggerCascades: true,
          shadowFilter: DirectionalShadowFilterValue.pcssMedium,
          contactShadowLength: 0.3,
        },
      },
    }),
    keyed('skylight', {
      components: {
        Name: { value: 'Skylight' },
        Skylight: PAINTED_SKY ? { intensity: LIGHTING.skylight, color: LIGHTING.skylightColor, equirect: DAWN_SKY } : { intensity: LIGHTING.skylight, color: LIGHTING.skylightColor },
      },
    }),
    ...(PAINTED_SKY
      ? [keyed('sky', { components: { Name: { value: 'Dawn Sky' }, SkyboxBackground: { equirect: DAWN_SKY } } })]
      : [
        keyed('atmosphere', {
          components: {
            Name: { value: 'Analytic Sky' },
            // Half the aerial perspective on surfaces: the far range (env/range.ts) stands 4 to
            // 6 km out and kept no contrast against the low sun at the physical distance.
            // Round 37: 1.1 (was 0.6): each range back is paler than the one before it.
            Atmosphere: { mieScattering: 0.5e-6, mieAbsorption: 0.06e-6, aerialPerspectiveDistanceScale: 1.1, rayleighScattering: [2.901e-6, 6.779e-6, 16.55e-6] },
          },
        }),
        keyed('clouds', {
          components: {
            Name: { value: 'Cumulus' },
            VolumetricCloudLayer: {
              material: CLOUD_MATERIAL,
              // Low and not too deep: the cells stand 11 to 18 km out (sky/cloud.wgsl), where
              // a 3.8 km top leaves the top of the frame and the haze still lets them read.
              bottomMeters: 800,
              thicknessMeters: 3000,
              shadowMode: 1,
              castCloudShadows: false,
              // The Beer shadow map spans 40 km; at the default 128 texels its 300 m cells
              // print as dark boxes inside the far cumulus.
              shadowResolution: 1024,
              // More samples along the long grazing rays to the far cells: at 1 their
              // edges break into stepped streaks.
              viewSampleCountScale: 2.5,
              // Brighter bodies and a stronger forward lobe: lit heads and silver edges
              // toward the low sun rather than grey slabs.
              // Round 32: more multiple scattering and a weaker forward lobe. The cells stand
              // between the eye and the low sun, so at 0.8 / 0.45 their bodies went grey-brown
              // with hard silver rims; the concept has bright heads and soft grey bases.
              msContribution: 1.0,
              phaseG: 0.3,
              phaseBlend: 0.5,
            },
          },
        }),
      ]),
    // Spray standing over the stilling basin, lit by the sky: its own light is the emission.
    ...MIST_LAYERS.map(([y0, y1, density], i) =>
      keyed(`toe-mist/${i}`, {
        components: {
          Name: { value: `Toe Mist ${i}` },
          VolumetricFog: {
            light: 'sun',
            boundsMin: [DAM.x + DAM_ARCH - 44 - i * 6, DAM.toeY + y0, DAM.z - 30 - i * 4],
            boundsMax: [DAM.x + DAM_ARCH - 16, DAM.toeY + y1, DAM.z + 30 + i * 4],
            extinction: [density, density, density],
            // Round 43, dawn: no sun scatter (see the outlet mist).
            albedo: TIME_OF_DAY === 'dawn' ? [0, 0, 0] : [0.9, 0.92, 0.95],
            emission: [density * LIGHTING.mistGlow[0], density * LIGHTING.mistGlow[1], density * LIGHTING.mistGlow[2]],
            anisotropy: 0.3,
            maxDistance: 400,
            sampling: VolumetricFogSamplingValue.uniform,
          },
        },
      }),
    ),
    // Spray rising off the outlet jet's landing, thinning upward: half the round 31 density,
    // which stood as a white blob over the basin in shot 1.
    // Volumes are few (eleven render): two at the toe, three here, three on the lake.
    // Round 40, dawn: the outlet is shot 2's big waterfall (dam-layout.ts `OUTLET`); its
    // plunge raises a taller, wider cloud (concept: the fall vanishing into mist).
    // Round 41, dawn: a denser base (0.032 / 0.013 before): the concept's fall vanishes into a
    // white cloud that fills the gorge under it.
    // Round 44, dawn: heavier (0.065 / 0.028 / 0.009 before): the concept gorge is filled with mist.
    ...(TIME_OF_DAY === 'dawn' ? ([[0, 6, 0.095], [6, 15, 0.042], [15, 30, 0.014]] as const) : ([] as const)).map(([y0, y1, d], i) => {
      const land = outletLanding().at;
      return keyed(`outlet-mist/${i}`, {
        components: {
          Name: { value: `Outlet Mist ${i}` },
          VolumetricFog: {
            light: 'sun',
            boundsMin: [land[0] - 16 - i * 3, RIVER.waterY + y0, land[2] - 9 - i * 2],
            boundsMax: [land[0] + 9, RIVER.waterY + y1, land[2] + 9 + i * 2],
            extinction: [d * LIGHTING.mist * 0.9, d * LIGHTING.mist * 0.9, d * LIGHTING.mist * 0.9],
            // Round 43, dawn: no sun scatter (the rose sun behind the dam cut shadow shafts through
            // the spray: the diagonal streaks over the far face); the sky light is the emission.
            albedo: TIME_OF_DAY === 'dawn' ? [0, 0, 0] : [0.92, 0.94, 0.97],
            emission: [d * LIGHTING.mist * 1.45 * LIGHTING.mistGlow[0], d * LIGHTING.mist * 1.45 * LIGHTING.mistGlow[1], d * LIGHTING.mist * 1.45 * LIGHTING.mistGlow[2]],
            anisotropy: 0.3,
            maxDistance: 400,
            sampling: VolumetricFogSamplingValue.uniform,
          },
        },
      });
    }),
    // Mist rising off the white water in the channel below the basin (concept: a veil over
    // the rapids under the cliff), thinning upward. Two volumes: eleven is the renderer's cap.
    // Round 39: at dawn only over the far reach under the fall: over the whole valley it laid a
    // pink veil from the toe to the frame's foot.
    ...(LIGHTING.mist > 0 ? (TIME_OF_DAY === 'dawn' ? ([[0, 5, 0.022], [5, 14, 0.008]] as const) : ([[0, 5, 0.022], [5, 13, 0.007]] as const)) : []).map(([y0, y1, d], i) =>
      keyed(`river-mist/${i}`, {
        components: {
          Name: { value: `River Mist ${i}` },
          VolumetricFog: {
            light: 'sun',
            // Round 39: at dawn over the valley under shot 2's walkway, where its river runs
            // (threshold-layout.ts `DAWN_RIVER`; concept: a misty canyon below the walkway).
            ...(TIME_OF_DAY === 'dawn'
              ? { boundsMin: [-28 - i * 6, RIVER.waterY + y0, -95], boundsMax: [42, RIVER.waterY + y1, 30 + i * 8] }
              : { boundsMin: [-18 - i * 4, RIVER.waterY + y0, -114 - i * 4], boundsMax: [34, RIVER.waterY + y1, -46 + i * 3] }),
            extinction: [d * LIGHTING.mist, d * LIGHTING.mist, d * LIGHTING.mist],
            // Round 43, dawn: no sun scatter (the rose sun behind the dam cut shadow shafts through
            // the spray: the diagonal streaks over the far face); the sky light is the emission.
            albedo: TIME_OF_DAY === 'dawn' ? [0, 0, 0] : [0.92, 0.94, 0.97],
            emission: [d * LIGHTING.mist * LIGHTING.mistGlow[0], d * LIGHTING.mist * LIGHTING.mistGlow[1], d * LIGHTING.mist * LIGHTING.mistGlow[2]],
            anisotropy: 0.3,
            maxDistance: 400,
            sampling: VolumetricFogSamplingValue.uniform,
          },
        },
      }),
    ),
    // Morning mist banks lying on the reservoir and its far shore (env/mist.pack.ts): one
    // density volume shaped by a baked field, clear over the near water so it mirrors. The
    // three flat boxes it replaces ended in ruled top edges.
    ...(LIGHTING.lakeMist > 0 ? [keyed('lake-mist', {
      components: {
        Name: { value: 'Lake Mist Banks' },
        VolumetricFog: {
          light: 'sun',
          density: guidText(mistBanksTexture()),
          sampling: VolumetricFogSamplingValue.density,
          boundsMin: MIST_BANKS.min,
          boundsMax: MIST_BANKS.max,
          extinction: [0.006 * LIGHTING.lakeMist, 0.006 * LIGHTING.lakeMist, 0.006 * LIGHTING.lakeMist],
          albedo: [0.92, 0.93, 0.95],
          emission: [0.006 * LIGHTING.mistGlow[0] * 2.5, 0.006 * LIGHTING.mistGlow[1] * 2.5, 0.006 * LIGHTING.mistGlow[2] * 2.5],
          anisotropy: 0.3,
          maxDistance: 1300,
        },
      },
    })] : []),
    // Round 44: valley fog in the hollows of the far range beyond the lake (env/mist.pack.ts
    // `VALLEY_FOG`): the mid ridges stand out of it in layers (concept), not one hazy band.
    ...(LIGHTING.lakeMist > 0 ? [keyed('valley-fog', {
      components: {
        Name: { value: 'Valley Fog' },
        VolumetricFog: {
          light: 'sun',
          density: guidText(valleyFogTexture()),
          sampling: VolumetricFogSamplingValue.density,
          boundsMin: VALLEY_FOG.min,
          boundsMax: VALLEY_FOG.max,
          extinction: [0.0012, 0.0012, 0.0012],
          albedo: [0.92, 0.93, 0.95],
          emission: [0.0012 * LIGHTING.mistGlow[0] * 2.5, 0.0012 * LIGHTING.mistGlow[1] * 2.5, 0.0012 * LIGHTING.mistGlow[2] * 2.5],
          anisotropy: 0.3,
          maxDistance: 4600,
        },
      },
    })] : []),
    keyed('height-fog', {
      components: {
        Name: { value: 'Height Fog' },
        Fog: { density: LIGHTING.fogDensity, heightFalloff: LIGHTING.fogHeightFalloff, color: LIGHTING.fogColor, skyOpacity: LIGHTING.fogSkyOpacity },
      },
    }),
  ];
}

/** Main camera with presentation, shafts and reflection settings. */
function cameraEntity(
  cameraPosition: readonly [number, number, number],
  cameraRotation: ArrayLike<number>,
): readonly [string, SceneEntity] {
  return keyed('camera', {
    components: {
      Name: { value: 'Main Camera' },
      Transform: {
        pos: cameraPosition,
        quat: [
          cameraRotation[0] ?? 0,
          cameraRotation[1] ?? 0,
          cameraRotation[2] ?? 0,
          cameraRotation[3] ?? 1,
        ],
      },
      Camera: {
        ...perspective({
          fov: HELD_SHOT?.fov ?? Math.PI / 4,
          aspect: 16 / 9,
        }),
        // Explicit presentation style; generic Camera defaults remain neutral.
        tonemap: TONEMAP_ACES_FILMIC,
        exposure: LIGHTING.exposure,
        // TSR resolves the needle cards' alpha-tested edges that TAA left as moiré.
        antialias: ANTIALIAS_TSR,
        // Layer 2 holds shadow stand-ins that no camera should draw.
        cullMask: 1,
        bloom: BLOOM_ENABLED,
        bloomThreshold: 1,
        bloomIntensity: LIGHTING.bloom,
        far: 12000,
        clearColor: [0.08, 0.12, 0.2, 1],
      },
      // Screen-space sun shafts from the low sun past cloud edges and crowns (time-of-day.ts).
      ...(LIGHTING.shafts !== undefined ? { LightShafts: LIGHTING.shafts } : {}),
      ...(LIGHTING.reflections ? { ScreenSpaceReflection: { maxDistance: LIGHTING.reflectionDistance, thickness: 0.35, maxRoughness: 0.45 } } : {}),
      // Round 38: the lake mirrors through the camera's planar capture of its plane (y = LAKE_CENTRE[1]),
      // the standard approach for large flat water: the far shore, forest and mountains reflect
      // whole, where SSR missed off screen and fell back to the bright sky (round 37's white strip).
      // The single-layer medium samples it under its own Fresnel split; the wave normals warp the
      // lookup by `distortion` metres. Half resolution: the far water is calm and soft.
      ...(LIGHTING.lakePlanar ? { PlanarReflection: { normal: [0, 1, 0], distance: -LAKE_CENTRE[1], generateMipmaps: true, distortion: 3, clipBias: 0.02, resolutionScale: 0.5 } } : {}),
    },
  });
}

function showcaseScene(): SceneAsset {
  const rocks = scatterRocks(ROCK_VARIANTS);
  const grass = scatterGrass();
  // The player starts on the walkway behind the shot-2 camera, facing the portal.
  const start = railAt(-4, 1.7);
  const playerPosition = siteToWorld(start[0], THRESHOLD.floorY + PLAYER_COLLIDER.radius + PLAYER_COLLIDER.halfHeight + 0.05, start[1]);
  const target = [playerPosition[0], playerPosition[1] + CAMERA_TARGET_HEIGHT, playerPosition[2]] as const;
  const cameraPosition = orbitPosition(target, 0, INITIAL_CAMERA_PITCH, CAMERA_DISTANCE);
  const cameraRotation = quat.fromLookAt(quat.create(), cameraPosition, target, [0, 1, 0]);
  return {
    kind: 'scene',
    skinGuids: [guidText(assetGuid(PACKAGE_IDS.character, 'rig/player-skin'))],
    entities: Object.fromEntries([
      keyed('terrain', {
        components: {
          Name: { value: 'Terrain' },
          Transform: { pos: [TERRAIN_ORIGIN, 0, TERRAIN_ORIGIN] },
          Terrain: { asset: TERRAIN_GUID, lod0Diameter: 0.35 },
          RigidBody: { type: RigidBodyTypeValue.static },
        },
      }),
      // Every conifer of both shots (env/forest.ts, conifer set from conifer-lab).
      ...forestEntities(),
      ...rocks.map((set, i) => instanced(`rocks/${i}`, `Boulders ${i}`, `mesh/rock/${i}`, set.transforms)),
      instanced('grass', 'Grass', 'mesh/grass', grass.transforms, false),
      // One plane from the dam's upstream face over the basin and the wide reach shot 1 frames (approach-layout.ts `LAKE_PLANE`).
      meshEntity(
        'lake',
        'Lake',
        WATER_MESH,
        [(LAKE_PLANE.x[0] + LAKE_PLANE.x[1]) / 2, LAKE_CENTRE[1], (LAKE_PLANE.z[0] + LAKE_PLANE.z[1]) / 2],
        [(LAKE_PLANE.x[1] - LAKE_PLANE.x[0]) / LAKE_SIZE, (LAKE_PLANE.z[1] - LAKE_PLANE.z[0]) / LAKE_SIZE, 1],
        [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
      ),
      // Round 42, morning: the reach past the terrain's far edge to the far range's foot.
      ...(TIME_OF_DAY === 'morning'
        ? [meshEntity(
          'lake-far',
          'Lake Far Reach',
          WATER_MESH,
          [(LAKE_FAR_PLANE.x[0] + LAKE_FAR_PLANE.x[1]) / 2, LAKE_CENTRE[1], (LAKE_FAR_PLANE.z[0] + LAKE_FAR_PLANE.z[1]) / 2],
          [(LAKE_FAR_PLANE.x[1] - LAKE_FAR_PLANE.x[0]) / LAKE_SIZE, (LAKE_FAR_PLANE.z[1] - LAKE_FAR_PLANE.z[0]) / LAKE_SIZE, 1],
          [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
        )]
        : []),
      // The far range beyond the terrain, kilometres out in the view of shot 1 (env/range.ts).
      // Shadow of the forested bank above the gorge on the higher-Z side (concept: the gorge
      // lies in shade under its cliff). The bank itself is kept low where shot 2 looks over it,
      // so the low morning sun came through and lit the white water ochre. Layer 2: no camera
      // draws it; morning only (the dawn sun of shot 2 comes from elsewhere).
      ...(TIME_OF_DAY === 'morning'
        ? [meshEntity('gorge-shade', 'Gorge Shade', assetGuid(PROPS_PACKAGE, 'mesh/rock/0'), [30, -30, 22], [48, 26, 7], [0, 0, 0, 1], {
          MeshRenderer: { materials: [], renderLayers: 2 },
        }), meshEntity('gorge-shade-high', 'Gorge Shade High', assetGuid(PROPS_PACKAGE, 'mesh/rock/1'), [32, 0, 46], [17, 22, 5], [0, 0, 0, 1], {
          MeshRenderer: { materials: [], renderLayers: 2 },
        }), ...farShoreShade()]
        : []),
      meshEntity('range', 'Far Range', rangeMesh(), [0, 0, 0], [1, 1, 1], [0, 0, 0, 1], { ShadowParticipation: { cast: false, receive: true } }),
      ...thresholdEntities(),
      ...approachEntities(),
      meshEntity('tail-foam', 'Tail Foam', damAsset('mesh/foam'), [DAM.x + DAM_ARCH - DAM.crestWidth / 2 - (DAM.crestY - DAM.toeY + 4) * DAM.batter + 1, DAM.toeY + 1.45, DAM.z]),
      meshEntity('dam', 'Dam', damAsset('mesh/dam'), [DAM.x, 0, DAM.z]),
      // The bottom outlet at the toe: its house, the jet, the boil, and the spray over it.
      // Round 42: morning has no bottom outlet (shot 1 concept: only the spillway sheets fall);
      // the dawn cook keeps it as shot 2's big fall.
      ...(TIME_OF_DAY === 'dawn' ? [
      meshEntity('outlet', 'Outlet', damAsset('mesh/outlet'), outletMouth()),
      meshEntity('outlet-jet', 'Outlet Jet', damAsset('mesh/outlet-jet'), outletMouth(), [1, 1, 1], [0, 0, 0, 1], { ShadowParticipation: { cast: false, receive: true } }),
      meshEntity('outlet-boil', 'Outlet Boil', damAsset('mesh/outlet-boil'), outletMouth(), [1, 1, 1], [0, 0, 0, 1], { ShadowParticipation: { cast: false, receive: true } }),
      ] : []),
      ...(SPRAY_PARTICLES ? [
      keyed('outlet-spray', {
        components: {
          Name: { value: 'Outlet Spray' },
          Transform: { pos: [0, 0, 0] },
          ParticleEffectPlayer: { effect: guidText(outletSprayEffect()), playing: true, seed: 11 },
        },
      }),
      ] : []),
      meshEntity('dam-fittings', 'Dam Fittings', damAsset('mesh/dam-fittings'), [DAM.x, 0, DAM.z]),
      // The river below the dam: the same water, a long strip the gorge walls crop.
      // Round 36: 6 m further upstream, so it reaches the toe of the wing over the stilling basin.
      // Round 39: at dawn it also covers the valley under shot 2's walkway (terrain-field.ts `dawnValley`).
      TIME_OF_DAY === 'dawn'
        ? meshEntity('river', 'River', damAsset('mesh/river'), [-60, RIVER.waterY, 0], [0.8, 1.1, 1], [-Math.SQRT1_2, 0, 0, Math.SQRT1_2])
        : meshEntity('river', 'River', damAsset('mesh/river'), [DAM.x - 18 - LAKE_SIZE * 0.45, RIVER.waterY, DAM.z - 28], [0.9, 0.44, 1], [-Math.SQRT1_2, 0, 0, Math.SQRT1_2]),
      ...skyAndFogEntities(),
      cameraEntity(cameraPosition, cameraRotation),
      keyed('player', {
        components: {
          Name: { value: 'Player' },
          Transform: { pos: playerPosition },
          RigidBody: { type: RigidBodyTypeValue.kinematic },
          Collider: {
            shape: ColliderShapeValue.capsule,
            ...PLAYER_COLLIDER,
            friction: 0.7,
            restitution: 0,
          },
          CharacterController: {
            offset: 0.01,
            maxSlopeClimbDeg: 48,
            minSlopeSlideDeg: 55,
            autoStepMaxHeight: 0.32,
            autoStepMinWidth: 0.15,
            snapToGroundDist: 0.24,
          },
          CharacterMotor: { gravity: 17, jumpSpeed: 6.25 },
        },
      }),
      meshEntity('player-body', 'Player Body', assetGuid(PACKAGE_IDS.character, 'mesh/player'), [0, 0, 0], [1, 1, 1], [0, 0, 0, 1], {
        ChildOf: { parent: 'player' },
        Skin: { skeleton: guidText(assetGuid(PACKAGE_IDS.character, 'rig/player-skeleton')), joints: [] },
      }),
      ...PLAYER_RIG.map((joint, index) =>
        namedTransform(
          `player/joint/${joint.name}`,
          joint.name,
          joint.local,
          joint.parent < 0 ? 'player' : `player/joint/${PLAYER_RIG.at(joint.parent)?.name ?? 'root'}`,
        ),
      ),
    ]),
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-3400-7000-8000-000000000000'),
  name: 'Game 3D / Scene',
  sceneComponents: [
    Atmosphere,
    Camera,
    CharacterController,
    CharacterMotor,
    ChildOf,
    Collider,
    DirectionalLight,
    Fog,
    Instances,
    LightShafts,
    MeshFilter,
    ShadowParticipation,
    MeshRenderer,
    Name,
    ParticleEffectPlayer,
    PlanarReflection,
    PointLight,
    RigidBody,
    ScreenSpaceReflection,
    SpotLight,
    Skin,
    Skylight,
    SkyboxBackground,
    Terrain,
    Transform,
    VolumetricCloudLayer,
    VolumetricFog,
  ],
  build: () => ok({ 'scene/showcase': showcaseScene() }),
});
