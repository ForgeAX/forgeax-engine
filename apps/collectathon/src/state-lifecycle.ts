import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { createWorldScope, defineSystem, type System, Update } from '@forgeax/engine-ecs';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  DirectionalLight,
  SKYBOX_MODE_CUBEMAP,
  SkyboxBackground,
  Skylight,
} from '@forgeax/engine-render';
import type { AssetHandle } from '@forgeax/engine-types';
import { installGamePhases } from './game-phase';
import { hideHUD, showHUD } from './hud';
import { createGameProgress, GAME_PROGRESS_KEY, resetProgress } from './resources';
import { CORE_POSITIONS, spawnCore } from './spawn/spawn-core';
import { GUARDIAN_SPAWNS, spawnGuardian } from './spawn/spawn-guardian';
import { LEVEL_HALF, spawnLevel } from './spawn/spawn-level';
import { spawnPlayer } from './spawn/spawn-player';
import { spawnPortal } from './spawn/spawn-portal';
import { type AudioCueEntities, createAudioCueSystem } from './systems/audio-cue';
import { createCollectSystem } from './systems/core-collect';
import { createSpinSystem } from './systems/core-spin';
import { createDebugOverlaySystem } from './systems/debug-overlay';
import { createGuardianAISystem, guardianWaypoints } from './systems/guardian-ai';
import { createGuardianHitSystem } from './systems/guardian-hit';
import { createHudSyncSystem, createTimerSystem } from './systems/hud-sync';
import { createPickupTextSystem } from './systems/pickup-text';
import { createAnimSystem } from './systems/player-anim';
import { createMoveSystem, createPlayerMoveSignal } from './systems/player-move';
import { createPortalSystem } from './systems/portal-activate';
import { createArbiterSystem } from './systems/win-lose-arbiter';

const SKY_HDR_GUID = '81eec382-392f-5a93-8998-0ecf11ef7990';

export function wireStates(
  app: import('@forgeax/engine-app').App,
  assets: import('@forgeax/engine-assets-runtime').AssetRegistry,
  sceneHandle: AssetHandle<'scene'>,
  runClip: AssetHandle<'animation-clip'>,
  debugEnabled: boolean,
  hud: import('./hud').HudHandles,
  cues: AudioCueEntities,
  fontHandle: AssetHandle<'font'> | undefined,
  camera: EntityHandle,
): void {
  const w = app.world;
  installGamePhases(
    w,
    () => resetProgress(w, CORE_POSITIONS.length),
    () => {
      // One owner for the run: everything it adds to the World leaves with it.
      const run = createWorldScope(w);
      showHUD(hud);
      run.defer(() => hideHUD(hud)).unwrap();
      const light = spawnLight(w);
      // Environment lighting (F-05 / AC-08): spawn a Skylight now (frame-1 white
      // ambient via the engine fallback cube), then load the sky.hdr equirect and
      // attach its handle + the visible SkyboxBackground once available. The engine
      // record arm projects the equirect->cubemap + IBL lazily (caps-gated, white
      // fallback while pending) -- no manual upload call, no WebKit UA guard.
      const skylight = spawnSkylight(w);
      // The camera is app-lifetime (spawned once in bootstrap, passed in) so it
      // survives Title<->Play replays without a camera-less draw frame. player-move
      // re-aims it at the fresh player each run via followCamera.
      void attachSkyEquirect(w, assets, skylight).then((skybox) => {
        // The equirect load may resolve after a fast Play->Title; a closed run
        // despawns the late skybox instead of keeping it.
        if (skybox !== undefined) void run.adopt(skybox);
      });
      const levelEntities = spawnLevel(w);

      // Cores: one per CORE_POSITIONS entry. CORE_POSITIONS.length is the SSOT for
      // the level Core count, so GameProgress.total derives from it (no second
      // hand-kept count). The collect system reads/writes the score on this SSOT.
      const cores = CORE_POSITIONS.map((p) => spawnCore(w, p));
      w.insertResource(GAME_PROGRESS_KEY, createGameProgress(cores.length));

      // Portal at the far end of the level (-Z edge, inside the boundary wall).
      const portal = spawnPortal(w, { x: 0, z: -13 });

      const playerRes = spawnPlayer(w, assets, sceneHandle, runClip);
      if (!playerRes.ok) {
        throw new Error(
          `collectathon: spawnPlayer failed: ${playerRes.error.code} - ${playerRes.error.hint}`,
        );
      }
      const player = playerRes.value;
      // Collision-group membership + the CollidingEntities receiver component are
      // set in spawnPlayer (SSOT); the Core/Portal/Guardian sensors filter to
      // PLAYER only and register the player there (R-D1).

      // Guardians (1-3): a KCC body + an armed-on-attack sensor child each. Spawned
      // clear of the Core cluster and off the player->Portal corridor (M4 fail path).
      const guardians = GUARDIAN_SPAWNS.map((p) => spawnGuardian(w, p));

      // State-scoped despawn for every Play entity (AC-11). The Core list, level
      // pieces, and Guardian body + sensor pairs flatten into the scoped set.
      const guardianEntities = guardians.flatMap((g) => [g.body, g.attackSensor]);
      for (const e of [
        light,
        skylight,
        portal,
        player.parent,
        player.sceneRoot,
        ...levelEntities,
        ...cores,
        ...guardianEntities,
      ]) {
        run.adopt(e).unwrap();
      }

      // Register the per-frame gameplay systems once, gated to Play. The move
      // signal flows player-move -> player-anim (one-way producer).
      const signal = createPlayerMoveSignal();
      const install = (descriptor: System<readonly []>) =>
        run.addSystem(Update, defineSystem({ ...descriptor, runIf: () => run.active })).unwrap();
      install(createMoveSystem(player.parent, camera, signal));
      install(createAnimSystem(app, player.animationPlayer, signal));
      install(createSpinSystem(cores));
      install(createCollectSystem(player.parent));
      install(createPortalSystem(portal));

      // M4 fail-path systems: guardian-ai (per-entity sub-machine) -> guardian-hit
      // (Health--) -> win-lose-arbiter (single Win/Lose verdict), plus the debug
      // overlay. The arbiter runs after portal-activate + guardian-hit so its
      // verdict reads the freshest score/health (same-frame mutual exclusion).
      const guardianRuntime = guardians.map((g, i) => ({
        ...g,
        waypoints: guardianWaypoints(GUARDIAN_SPAWNS[i] ?? { x: 0, z: 0 }),
      }));
      install(createGuardianAISystem(app, guardianRuntime, player.parent));
      install(createGuardianHitSystem(player.parent));
      install(createArbiterSystem(player.parent, portal));
      install(
        createDebugOverlaySystem(
          app,
          {
            player: player.parent,
            cores,
            guardianBodies: guardians.map((g) => g.body),
            levelHalf: LEVEL_HALF,
          },
          debugEnabled,
        ),
      );

      // M5 presentation systems: hud-timer accumulates elapsed into GameProgress
      // (sole elapsed writer); hud-sync renders the SSOT into the DOM (one-way,
      // AC-18); pickup-text spawns floating "+1" MSDF GlyphText on Core pickup
      // (AC-12, after core-collect); audio-cue drives the 3D spatial cue playing
      // edges off the move signal + score/health deltas (F-07 / AC-10).
      install(createTimerSystem());
      install(createHudSyncSystem(hud));
      if (fontHandle !== undefined) {
        install(createPickupTextSystem(fontHandle, run));
      }
      install(createAudioCueSystem(cues, signal));

      return () => run.close().unwrap();
    },
  );
}

function spawnLight(world: World): EntityHandle {
  // D-7 / F-04: a DirectionalLight (default castShadow:true, real CSM) must
  // exist before any standard-material entity or the scene renders black.
  return world
    .spawn({
      component: DirectionalLight,
      data: { castShadow: true, direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 1 },
    })
    .unwrap();
}

function spawnSkylight(world: World): EntityHandle {
  return world
    .spawn({
      component: Skylight,
      data: { color: [0.9, 0.95, 1.0], intensity: 0.35 },
    })
    .unwrap();
}

async function attachSkyEquirect(
  world: World,
  assets: import('@forgeax/engine-assets-runtime').AssetRegistry,
  skylight: EntityHandle,
): Promise<EntityHandle | undefined> {
  const sceneAssets = world.assets;
  if (!(sceneAssets instanceof AssetRegistry) || sceneAssets !== assets)
    throw new Error('Scene requires its runtime asset owner');

  const guidRes = AssetGuid.parse(SKY_HDR_GUID);
  if (!guidRes.ok) return undefined;
  const podRes = await assets.load(guidRes.value, 'equirect');
  if (!podRes.ok) return undefined;
  const equirect = podRes.value;

  // Attach the equirect to the Skylight for image-based lighting (neutral tint
  // lets the HDR drive the color); the same handle feeds the visible
  // SkyboxBackground (F-05). Projection happens lazily inside the renderer.
  if (!world.get(skylight, Skylight).ok) return undefined;
  world.set(skylight, Skylight, {
    equirect,
    color: [1, 1, 1],
    intensity: 0.25,
  });
  return world
    .spawn({
      component: SkyboxBackground,
      data: { equirect, mode: SKYBOX_MODE_CUBEMAP },
    })
    .unwrap();
}
