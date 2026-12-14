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
  ANTIALIAS_TAA,
  BLOOM_ENABLED,
  Camera,
  MeshFilter,
  MeshRenderer,
  perspective,
  PlanarReflection,
  PointLight,
  ReflectionProbe,
  REFLECTION_PROBE_UPDATE_ON_CHANGE,
  ScreenSpaceReflection,
  Skylight,
  SpotLight,
  TONEMAP_ACES_FILMIC,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '@forgeax/engine/render';
import { ChildOf, Name, Transform } from '@forgeax/engine/scene';
import { Skin } from '@forgeax/engine/geometry/skinning';
import { ParticleEffectPlayer } from '@forgeax/engine/vfx';
import type { AssetGuid, SceneAsset, SceneEntity } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { hallMesh } from './hall/hall.pack.ts';
import { motesEffect } from './hall/motes.pack.ts';
import { pumpMesh } from './hall/pump.pack.ts';
import { pierMesh, plinthMesh } from './hall/arch.pack.ts';
import { BAY, bayZ, columnZ, FAR_Z, HALL, LAMPS, lampZ, NEAR_Z, PIER, PLINTH_BLOCKS, WINDOW, WINDOWS, windowOpenings, windowZ } from './hall/layout.ts';
import { aislePierAt, MACHINES, machineAt, SHOT3, wallPierAt } from './hall/placement.ts';
import { VISTA } from './hall/vista.ts';
import { assetGuid, guidText, PACKAGE_IDS } from './shared/asset-refs.ts';
import { PLAYER_COLLIDER, PLAYER_RIG } from './shared/player-rig.ts';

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

const HERO_KEY = 260;
const HERO_KEY_DIR = (() => {
  const d = [4.6, -5.4, -1.0];
  const l = Math.hypot(d[0]!, d[1]!, d[2]!);
  return [d[0]! / l, d[1]! / l, d[2]! / l] as const;
})();

// Round 45: 60 (from 45), from in front of the pier: the aisle piers read pale, as the concept's colonnade does.
const AISLE_PIER_FILL = 60;
const RIGHT_COLUMN_FACE = 22;

/** Degrees each pump set is turned about Y, shaft end toward the entrance. */
const PUMP_TURN_DEG = 22;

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

function hallSolid(
  key: string,
  mesh: string,
  pos: readonly [number, number, number],
  half: readonly [number, number, number],
): readonly [string, SceneEntity] {
  return meshEntity(key, key, hallMesh(mesh), pos, [1, 1, 1], [0, 0, 0, 1], staticCuboid(half));
}

function hallVisual(
  key: string,
  mesh: string,
  pos: readonly [number, number, number],
): readonly [string, SceneEntity] {
  return meshEntity(key, key, hallMesh(mesh), pos);
}

function hallStructureEntities(): (readonly [string, SceneEntity])[] {
  const { width, height, length, centreZ: c, wall, bays, columnRight, lampX } = HALL;
  const out: (readonly [string, SceneEntity])[] = [
    // Hall meshes are built about the hall's centre; it stands at z = centreZ.
    hallSolid('floor', 'floor', [0, -wall / 2, c], [width / 2, wall / 2, length / 2]),
    hallVisual('ceiling', 'ceiling', [0, height + wall / 2, c]),
    hallVisual('drain-pit', 'drain-pit', [lampX + 3.4, 0.003, c]),
    hallVisual('drain', 'drain', [lampX + 3.4, 0, c]),
    // Overhead: the lamp girder under the cross beams, and the pipe, conduits and cable tray.
    hallVisual('girder', 'girder', [lampX, height - 1.2 - 0.5, c]),
    hallVisual('ceiling-services', 'ceiling-services', [0, 0, c]),
  ];
  for (const side of [-1, 1]) {
    // The left wall has real openings above the gallery; the right one is solid.
    if (side === -1) out.push(meshEntity('wall/-1', 'wall/-1', hallMesh('window-wall'), [-(width / 2 + wall / 2), 0, c], [1, 1, 1], [0, 0, 0, 1], staticCuboid([wall / 2, height / 2, length / 2])));
    else out.push(hallSolid(`wall/${side}`, 'side-wall', [side * (width / 2 + wall / 2), height / 2, c], [wall / 2, height / 2, length / 2]));
    out.push(hallSolid(`end/${side}`, 'end-wall', [0, height / 2, c + side * (length / 2 + wall / 2)], [width / 2, height / 2, wall / 2]));
  }
  for (let i = 0; i <= bays; i++) {
    const z = Math.max(c - length / 2 + 0.75, Math.min(c + length / 2 - 0.75, columnZ(i)));
    out.push(meshEntity(`column/r/${i}`, `column/r/${i}`, pierMesh(), [columnRight, 0, z], [HALL.columnSize / 3.2, height / 11, HALL.columnSize / 3.2], [0, i % 2 === 0 ? 0 : 1, 0, i % 2 === 0 ? 1 : 0]));
    out.push(hallVisual(`beam/${i}`, 'beam', [0, height - 0.6, z]));
  }
  for (let i = 0; i < bays; i++) {
    const z = bayZ(i);
    out.push(
      hallVisual(`gallery/${i}`, 'gallery', [-width / 2, 0, z]),
      // Round 44: wall-mounted on the pilaster's aisle face, 1.1 m up (on the floor they read as black boxes).
      hallVisual(`cabinet/${i}`, 'cabinet', [columnRight - 1.3, 1.1, z + BAY / 2]),
      hallVisual(`wall-run/${i}`, 'wall-run', [width / 2 - 0.12, 0, z]),
      // Bounce off the floor onto the soffit and the right-hand wall: no fog volume reads these.
      keyed(`soffit-fill/${i}`, {
        components: {
          Name: { value: `Soffit Fill ${i}` },
          // Up under the cross beams and the lamp girder: they catch the lamps' warmth, the
          // soffit between them stays dark.
          Transform: { pos: [lampX, 8.8, z] },
          // Low: at 8 the lit girder and duct drew a bright diagonal across the ceiling.
          // Round 39: 3 (from 1.2): the cross beams and coffers catch the lamps as the concept's do.
          // Round 44: 6 (from 3): the cross beams read in the haze as the concept's do.
          PointLight: { color: [1, 0.8, 0.6], intensity: 6, range: 9 },
        },
      }),
      keyed(`wall-fill/${i}`, {
        components: {
          Name: { value: `Wall Fill ${i}` },
          Transform: { pos: [columnRight - 2.2, 4.2, z + BAY / 2 + 3.2] },
          // Bounce is the lamps' warmth carried by grey stone: warm, but paler than the lamps.
          // Round 36: 5 (from 9): deeper blacks between the lamp pools down the far third.
          PointLight: { color: [1, 0.8, 0.6], intensity: 8, range: 8 },
        },
      }),
      // Lamp light thrown back off the wet aisle onto the right wall and its services.
      keyed(`wall-bounce/${i}`, {
        components: {
          Name: { value: `Wall Bounce ${i}` },
          Transform: { pos: [width / 2 - 1.6, 3.2, z - 1.5] },
          PointLight: { color: [1, 0.8, 0.6], intensity: 22, range: 7 },
        },
      }),
    );
  }
  for (let i = 0; i < WINDOWS; i++) {
    const z = windowZ(i);
    for (const [j, oz] of windowOpenings(i).entries())
      out.push(hallVisual(`window/${i}/${j}`, 'gallery-window', [-width / 2 + 0.05, (WINDOW.low + WINDOW.high) / 2, oz]));
    // Daylight from the gallery windows reaches only the gallery and the reveals around the
    // opening: the hall itself is lit by the pendants and the control room.
    out.push(
      keyed(`window-light/${i}`, {
        components: {
          Name: { value: `Window Light ${i}` },
          Transform: { pos: [-width / 2 + 0.9, 8.4, z] },
          PointLight: { color: [0.55, 0.68, 0.9], intensity: 3, range: 3.6 },
        },
      }),
    );
  }
  return out;
}

function hallLampEntities(): (readonly [string, SceneEntity])[] {
  const { width, lampX, lampY } = HALL;
  const out: (readonly [string, SceneEntity])[] = [];
  for (let j = 0; j < LAMPS; j++) {
    const z = lampZ(j);
    out.push(
      hallVisual(`pendant/${j}`, 'pendant', [lampX, lampY, z]),
      keyed(`lamp-light/${j}`, {
        components: {
          Name: { value: `Lamp ${j}` },
          // Under the well glass and its guard: from inside the shade they print a spider on the floor.
          Transform: { pos: [lampX, lampY - 0.42, z] },
          SpotLight: {
            direction: [0, -1, 0],
            // Sodium-warm tungsten: the concept's pools and cones are golden (round 32's paler
            // lamp and 8100 K white balance turned the hall stark white).
            color: [1, 0.7, 0.4],
            // Hung at 7 m (was 6.3): the same pool on the floor needs a fifth more. Round 34: more
            // again, now that the thinner dust no longer paints the pools.
            intensity: 240,
            range: 17,
            innerConeDeg: 16,
            outerConeDeg: 46,
            // Shadows where the camera dwells: the bays nearest the entrance.
            castShadow: j >= LAMPS - 2,
            mapSize: 2048,
            // Light falling straight down grazes every wall: without bias they stripe.
            normalBias: 0.25,
            depthBias: 0.0006,
            nearPlane: 0.3,
            farPlane: 16,
          },
        },
      }),
      // The cone in dusty air. A volume pairs a point light with the spot. Ten lamps have one
      // (the renderer draws at most eleven volumes; the far haze is the eleventh), so the cones
      // keep reading down the hall (round 33 lost them past the third lamp); the last two sit
      // deep in the far haze.
      ...(j >= LAMPS - 10
        ? [
          keyed(`lamp-haze-source/${j}`, {
            components: {
              Name: { value: `Lamp Haze Source ${j}` },
              Transform: { pos: [lampX, lampY - 0.05, z] },
              // Faint: this point source scatters through the whole box, a warm veil over the
              // ceiling; the spot carries the cone.
              PointLight: { color: [1, 0.7, 0.4], intensity: 0.08, range: 8 },
            },
          }),
          keyed(`lamp-haze/${j}`, {
            components: {
              Name: { value: `Lamp Haze ${j}` },
              VolumetricFog: {
                light: `lamp-haze-source/${j}`,
                spotLight: `lamp-light/${j}`,
                // Only around the cone: a hall-wide volume veils everything behind it.
                // Round 41: the dust starts 2.6 m up (was the floor): the shot looks through the
                // lower boxes at eye height, and their lit dust laid a warm veil over the whole
                // right half; the cones still fall most of the way to the floor.
                boundsMin: [lampX - 2.4, 2.6, z - 2.4],
                boundsMax: [lampX + 2.4, lampY, z + 2.4],
                // Denser dust down the hall: past the third lamp a cone still reads.
                // Inside the far haze (j < 6) the cones stack along the view into one glare over
                // the control room: thin dust there.
                // The volumes reach the floor, so their in-scatter also veils the whole frame:
                // round 33's 0.0009 lifted the frame mean from 24 to 47 (concept 38).
                extinction: j >= LAMPS - 3 ? [0.00034, 0.00034, 0.00034] : j >= 6 ? [0.0004, 0.0004, 0.0004] : [0.00006, 0.00006, 0.00006],
                // Warm dust: the concept's cones are golden, not white.
                albedo: [0.95, 0.8, 0.6],
                emission: [0, 0, 0],
                anisotropy: 0.4,
                maxDistance: 80,
                sampling: VolumetricFogSamplingValue.uniform,
              },
            },
          }),
          ]
        : []),
    );
  }
  // Round 39: cool daylight from the spillway window on the hero casing only: a narrow, unshadowed cone from the opening onto
  // the scroll's crown and cover.
  out.push(
    keyed('window-key-hero', {
      components: {
        Name: { value: 'Window Key Hero' },
        Transform: { pos: [-width / 2 + 0.8, 9.2, 21.5] },
        SpotLight: {
          direction: HERO_KEY_DIR,
          color: [0.6, 0.75, 1.0],
          intensity: HERO_KEY,
          range: 16,
          innerConeDeg: 14,
          outerConeDeg: 30,
          castShadow: false,
        },
      },
    }),
    // Dust and moisture in every lamp's cone: one world-space effect places its motes by lamp.
    keyed('lamp-motes', {
      components: {
        Name: { value: 'Lamp Motes' },
        Transform: { pos: [0, 0, 0] },
        ParticleEffectPlayer: { effect: guidText(motesEffect()), playing: true, seed: 7 },
      },
    }),
  );
  return out;
}

function hallMachineEntities(): (readonly [string, SceneEntity])[] {
  const { height } = HALL;
  const out: (readonly [string, SceneEntity])[] = [];
  // Machines alternate with the left columns: pump, column, pump. Each casing is turned
  // toward the entrance so the shot sees its face, not its edge: far enough that each
  // volute's scroll clears the machine in front of it.
  // Each set was levelled by hand: a degree or two either way, so the row is not a stamp.
  // Round 41: wider (was up to 2.5 degrees): the far sets no longer read as clones.
  const TURN_JITTER = [0, 3, -4, 5, -3, 4, -1];
  for (let k = 0; k < MACHINES; k++) {
    const deg = PUMP_TURN_DEG + (TURN_JITTER[k] ?? 0);
    const PUMP_TURN = [0, -Math.sin((deg * Math.PI) / 360), 0, Math.cos((deg * Math.PI) / 360)] as const;
    const at = machineAt(k);
    const grow = at.scale / 1.5;
    out.push(
      meshEntity(`pump/${k}`, `pump/${k}`, pumpMesh(), [at.x, 0, at.z], [at.scale, at.scale, at.scale], PUMP_TURN, staticCuboid([3.9 * grow, 0.43 * grow, 4 * grow])),
      // The key on each machine: a warm spot from the aisle side, as the concept lights them.
      keyed(`pump-key/${k}`, {
        components: {
          Name: { value: `Pump Key ${k}` },
          Transform: { pos: [at.x + 7.5, 6.4, at.z + 5] },
          SpotLight: {
            direction: [-0.78, -0.42, -0.46],
            // Round 43: a near-neutral key (was [1, 0.8, 0.56]): the warm key turned the blue enamel
            // grey-brown; the concept's volutes read blue under the amber lamps. The far sets get more
            // (260 -> 340) so their volutes read down the hall.
            color: [0.92, 0.9, 0.88],
            // The hero is nearest its key: a little less, or its enamel glares.
            intensity: k === 0 ? 210 : k === 1 ? 260 : 340,
            range: 18,
            innerConeDeg: 20,
            outerConeDeg: 48,
            castShadow: false,
            mapSize: 2048,
            normalBias: 0.25,
            depthBias: 0.0006,
            nearPlane: 0.3,
            farPlane: 18,
          },
        },
      }),
      keyed(`pump-fill/${k}`, {
        components: {
          Name: { value: `Pump Fill ${k}` },
          Transform: { pos: [at.x + 5.2, 4.6, at.z + 5.5] },
          PointLight: { color: [1, 0.82, 0.64], intensity: 7, range: 12 },
        },
      }),
    );
    // The board-formed plinth shell over the pump's main block, a hair larger so it covers it
    // (the shell is modelled 5.2 x 5.6; it is fitted to the block's footprint). The small rear
    // block under the riser keeps the pump's own plain concrete: a separate pour.
    {
      const [x0, x1, z0, z1] = PLINTH_BLOCKS[0]!;
      const cx = ((x0 + x1) / 2) * at.scale;
      const cz = ((z0 + z1) / 2) * at.scale;
      const a = (deg * Math.PI) / 180;
      const pos = [at.x + cx * Math.cos(a) - cz * Math.sin(a), 0, at.z + cx * Math.sin(a) + cz * Math.cos(a)] as const;
      const fit = 1.02 * at.scale;
      out.push(meshEntity(`plinth/${k}`, `plinth/${k}`, plinthMesh(), pos, [fit * ((x1 - x0) / 5.2), 1.515 * grow, fit * ((z1 - z0) / 5.6)], PUMP_TURN));
    }
    // A wall pier behind each set's riser, and an aisle pier on the floor before the next set.
    const wp = wallPierAt(k);
    out.push(
      meshEntity(`column/w/${k}`, `column/w/${k}`, pierMesh(), [wp.x, 0, wp.z], [PIER.wallSize / 3.2, height / 11, PIER.wallSize / 3.2], [0, 0, 0, 1]),
      keyed(`pier-fill/w/${k}`, {
        components: {
          Name: { value: `Wall Pier Fill ${k}` },
          Transform: { pos: [wp.x + PIER.wallSize / 2 + 1.4, 4.6, wp.z + PIER.wallSize / 2 + 1.6] },
          // The piers are pale now (round 34): less fill, and bounce-coloured. Round 45: 24 (from 15).
          PointLight: { color: [1, 0.8, 0.62], intensity: 24, range: 7 },
        },
      }),
    );
    // Round 43 dropped the aisle pier between the hero and the second set (it stood in front of
    // the second volute). Round 44: the row behind the hero stands further back, so the pier is back
    // between them and the second volute reads beside it, as in the concept.
    if (k === MACHINES - 1) continue;
    const ap = aislePierAt(k);
    // Round 41: the aisle piers catch the lamps on their aisle faces, as the concept pillars do
    // (with the dust lifted off eye height they had fallen to the frame's blacks).
    out.push(
      keyed(`pier-fill/a/${k}`, {
        components: {
          Name: { value: `Aisle Pier Fill ${k}` },
          // Round 45: in front of the pier (was beside it at +2.2, z + 1.2): its face toward the
          // entrance reads pale, not only the aisle side.
          Transform: { pos: [ap.x + PIER.aisleSize / 2 + 1.6, 5.6, ap.z + PIER.aisleSize / 2 + 3.2] },
          PointLight: { color: [1, 0.78, 0.55], intensity: AISLE_PIER_FILL, range: 8 },
        },
      }),
      meshEntity(`column/a/${k}`, `column/a/${k}`, pierMesh(), [ap.x, 0, ap.z], [PIER.aisleSize / 3.2, height / 11, PIER.aisleSize / 3.2], [0, k % 2 === 0 ? 0 : 1, 0, k % 2 === 0 ? 1 : 0]),
    );
  }
  return out;
}

/** The pump hall of concept shot 3: machines left, aisle right, one line of pendants. */
function hallEntities(): (readonly [string, SceneEntity])[] {
  const { width, height, length, centreZ: c, bays, columnRight, lampX } = HALL;
  const out: (readonly [string, SceneEntity])[] = [
    ...hallStructureEntities(),
    ...hallLampEntities(),
    ...hallMachineEntities(),
  ];
  // The nearest right-hand column, at the frame's right edge: its rusted risers and isolator
  // catch lamp light thrown back off the wet aisle, as the concept's right pillar does.
  out.push(
    keyed('right-column-fill', {
      components: {
        Name: { value: 'Right Column Fill' },
        Transform: { pos: [columnRight - 1.8, 3.4, columnZ(bays - 2) + 3.6] },
        PointLight: { color: [1, 0.8, 0.6], intensity: 30, range: 8 },
      },
    }),
  );
  // Round 42: every right-hand column catches the lamps on its aisle face, as the concept's do:
  // the right side reads as a lit colonnade receding into the haze, dark between the columns.
  for (let i = 1; i <= bays - 2; i++)
    out.push(
      keyed(`right-column-face/${i}`, {
        components: {
          Name: { value: `Right Column Face ${i}` },
          Transform: { pos: [columnRight - 2.4, 3.6, columnZ(i) + 0.6] },
          PointLight: { color: [1, 0.78, 0.55], intensity: RIGHT_COLUMN_FACE, range: 5.5 },
        },
      }),
    );
  // The control room at the far end: the one cold note in the frame.
  const far = FAR_Z;
  // A booth standing 2.6 m into the hall: glazing frame in front, desks and screens inside.
  // Built 10 x 3.7 m; scaled up so from the entrance it reads as a room with its consoles.
  // Its back wall stands 0.4 m clear of the end wall (at far + 3 it sat inside the end wall, so
  // the room read dark through its glazing).
  // Round 36: wide and low as the concept's booth (frame x 1400 to 1610, y 600 to 710); at
  // 1.6 high it rose above the lamp line's vanishing point.
  // Round 40: taller (1.35 -> 1.75): the concept booth spans y 600 to 710 with a tall lit glazing.
  // Round 43: narrower (1.8 -> 1.2 wide): at 18 m it spanned most of the end wall as a band of
  // screens; the concept booth is a glazed room with dark end wall either side.
  const BOOTH_SCALE = [1.2, 1.75, 1.3] as const;
  out.push(meshEntity('console-room', 'console-room', hallMesh('console-room'), [lampX + 0.3, 0, far + 3.8], BOOTH_SCALE));
  out.push(meshEntity('console-interior', 'console-interior', hallMesh('console-interior'), [lampX + 0.3, 0, far + 3.8], BOOTH_SCALE));
  for (let i = 0; i <= bays; i++) out.push(hallVisual(`column-run/${i}`, `column-run-${(i * 2 + (i >> 1)) % 3}`, [columnRight - HALL.columnSize / 2, 0, Math.max(far + 0.75, Math.min(NEAR_Z - 0.75, columnZ(i)))]));
  // The view through the windows carries its own daylight (emissive water and sky): no light
  // outside the wall reaches into the hall.
  // Round 44: a painted matte (hall/vista.ts) instead of the modelled dam.
  out.push(meshEntity('vista', 'vista', hallMesh('vista-card'), VISTA.position, [VISTA.width, VISTA.height, 1], VISTA.quat));
  // Behind the hero, nearer the entrance than its volute.
  out.push(hallVisual('ladder', 'ladder', [-width / 2 + 2.9, 0, 21.6]));
  // The far half of the hall stands in damp haze lit by the control room: the machine row
  // and the lamp line fade into it instead of ending at a lit wall.
  out.push(
    keyed('far-haze', {
      components: {
        Name: { value: 'Far Haze' },
        VolumetricFog: {
          light: 'console-glow',
          // Round 37: the haze stops in front of the booth glazing (far + 3.8): lit by the console
          // glow inside the room it filled the glazing with one flat cyan band.
          boundsMin: [-width / 2, 0, far + 4.2],
          boundsMax: [width / 2, height, -14],
          // Round 32 read milky: thinner and darker so the far third keeps its blacks.
          // Thinner again (0.017): the control room must read crisp at the vanishing point.
          // Round 36: 0.009 so the booth reads as glazing with frames and consoles, not a cyan blur,
          // and the far third keeps deeper blacks between the lamp pools.
          extinction: [0.009, 0.0085, 0.008],
          albedo: [0.22, 0.3, 0.34],
          emission: [0.0002, 0.0003, 0.0004],
          anisotropy: 0.3,
          maxDistance: 120,
          sampling: VolumetricFogSamplingValue.uniform,
        },
      },
    }),
  );
  out.push(
    keyed('console-glow', {
      components: {
        Name: { value: 'Console Glow' },
        // Up under the booth ceiling, behind the transom: it lights the room and the aisle
        // without a bare glare point hanging in the haze.
        Transform: { pos: [lampX + 0.3, 4.0, far + 2.0] },
        // Round 36: short range (it casts no shadow, so at 22 m it lit the end wall above the
        // booth into a cyan slab and veiled the glazing).
        // Round 37: 10 (from 22): the lit haze inside the booth filled its glazing with flat cyan.
        // Round 42: less saturated and a little dimmer (the booth and its reflection read CG cyan).
        PointLight: { color: [0.22, 0.62, 0.72], intensity: 8, range: 10 },
      },
    }),
    // No sky. An asset-less Skylight is a white environment at full strength: zero it and
    // keep only a faint constant fill so unlit corners stay above black.
    keyed('ambient', {
      components: {
        Name: { value: 'Ambient' },
        // Cool: what the lamps do not reach falls to blue-grey shadow, not sepia.
        Skylight: { intensity: 0, ambientIrradiance: [0.002, 0.0036, 0.0075] },
      },
    }),
    keyed('hall-reflection', {
      components: {
        Name: { value: 'Hall Reflection' },
        Transform: { pos: [0, height / 2, c] },
        ReflectionProbe: {
          halfExtents: [width / 2, height / 2, length / 2],
          resolution: 256,
          boxProjection: true,
          updateIntent: REFLECTION_PROBE_UPDATE_ON_CHANGE,
        },
      },
    }),
  );
  return out;
}

function showcaseScene(): SceneAsset {
  const playerPosition = [5.5, PLAYER_COLLIDER.radius + PLAYER_COLLIDER.halfHeight + 0.02, 28.6] as const;
  // The game opens on shot 3; the camera plugin holds it until the player first moves or looks.
  const cameraPosition = SHOT3.position;
  const cameraRotation = quat.fromLookAt(quat.create(), [...SHOT3.position], [...SHOT3.target], [0, 1, 0]);
  return {
    kind: 'scene',
    skinGuids: [guidText(assetGuid(PACKAGE_IDS.character, 'rig/player-skin'))],
    entities: Object.fromEntries([
      ...hallEntities(),
      keyed('camera', {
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
              fov: SHOT3.fov,
              aspect: 16 / 9,
            }),
            // Explicit presentation style; generic Camera defaults remain neutral.
            tonemap: TONEMAP_ACES_FILMIC,
            // One small step cooler than neutral so the enamel keeps its slate blue under the
            // tungsten pendants (8000 K overshot: violet enamel, lifted shadows; 7000 to 7300 in
            // round 31 took the frame mean from 51/38/26 to 47/36/26, concept 42/38/31).
            temperature: 7200,
            antialias: ANTIALIAS_TAA,
            bloom: BLOOM_ENABLED,
            bloomThreshold: 1.6,
            bloomIntensity: 0.1,
            clearColor: [0, 0, 0, 1],
          },
          // The wet floor mirrors the lamps: probe reflections alone cannot place them.
          ScreenSpaceReflection: { maxDistance: 60, thickness: 0.1, maxRoughness: 0.3 },
          // The wet floor's mirror: the floor plane (y = 0) captured from the mirrored camera,
          // mip-blurred by the floor's roughness; its joints and tilt warp the lookup a little.
          PlanarReflection: { generateMipmaps: true, distortion: 6, clipBias: 0.002 },
        },
      }),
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
    Camera,
    CharacterController,
    CharacterMotor,
    ChildOf,
    Collider,
    MeshFilter,
    MeshRenderer,
    Name,
    ParticleEffectPlayer,
    PlanarReflection,
    PointLight,
    ReflectionProbe,
    RigidBody,
    ScreenSpaceReflection,
    Skin,
    Skylight,
    SpotLight,
    Transform,
    VolumetricFog,
  ],
  build: () => ok({ 'scene/showcase': showcaseScene() }),
});
