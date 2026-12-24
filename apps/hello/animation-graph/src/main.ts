// Code-driven multi-slot animation blending + additive rig layer demo (D13).
//
// Computes N-slot AnimationPlayer weights directly in ordinary TypeScript:
//   slot 0: Survey (base layer 0)          -> 1 - locomotion
//   slot 1: Walk   (base layer 0)          -> locomotion * (1 - walkRunRatio)
//   slot 2: Run    (base layer 0)          -> locomotion * walkRunRatio
//   slot 3: Survey (additive layer 1)      -> overlayOn ? 0.3 : 0
//
// Keyboard:
//   [A]/[D]:  decrease/increase locomotion (Survey <-> Walk/Run blend ratio)
//   [W]/[S]:  decrease/increase walkRunRatio (Walk <-> Run ratio)
//   [O]:      toggle additive overlay (0.3 or 0)
//   [Space]:  toggle paused

import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import {
  AnimationPlayer,
  AnimationTargetId,
  bindAnimationTargets,
  bindRig,
} from '@forgeax/engine-animation';
import { createApp } from '@forgeax/engine-app/browser';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { defineSystem, ENTITY_NULL_RAW, Update } from '@forgeax/engine-ecs';
import { Skin, skinningPlugin } from '@forgeax/engine-geometry/skinning';
import { INPUT_SNAPSHOT_RESOURCE_KEY, InputFrameStartScan } from '@forgeax/engine-input';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { Camera, DirectionalLight, perspective, SceneInstance } from '@forgeax/engine-render';
import { EngineEnvironmentError } from '@forgeax/engine-runtime';
import { ChildOf, Transform } from '@forgeax/engine-scene';
import type { AssetHandle } from '@forgeax/engine-types';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { refreshHud } from './hud';

// Fox.glb sub-asset GUIDs (same as hello-skin; sourced from Fox.glb.meta.json).
const FOX_SCENE_GUID = '019eb2ce-6232-74a0-8da7-00be6d2f8774';
const CLIPS = [
  { name: 'Survey', guid: '019eb2ce-6232-74a0-8da7-00c2414d45c4' },
  { name: 'Walk', guid: '019eb2ce-6233-74f3-a877-ebea0a513ea9' },
  { name: 'Run', guid: '019eb2ce-6233-74f3-a877-ebeb96c4f15d' },
] as const;

const OVERLAY_WEIGHT = 0.3;

const canvas = document.querySelector<HTMLCanvasElement>('#app');
if (!canvas) throw new Error('[animation-graph] missing <canvas id="app">');

resizeCanvasToDisplaySize(canvas);
window.addEventListener('resize', () => resizeCanvasToDisplaySize(canvas));

bootstrap(canvas).catch((err: unknown) => {
  if (err instanceof EngineEnvironmentError) console.error('[animation-graph] env:', err);
  else console.error('[animation-graph] error:', err);
});

export function computeLocomotionWeights(
  locomotion: number,
  walkRunRatio: number,
  overlayOn: boolean,
): Float32Array {
  const clampedLoco = Math.min(1, Math.max(0, locomotion));
  const clampedRatio = Math.min(1, Math.max(0, walkRunRatio));
  return new Float32Array([
    1 - clampedLoco,
    clampedLoco * (1 - clampedRatio),
    clampedLoco * clampedRatio,
    overlayOn ? OVERLAY_WEIGHT : 0,
  ]);
}

async function bootstrap(target: HTMLCanvasElement): Promise<void> {
  const appRes = await createApp(
    target,
    { plugins: [skinningPlugin()] },
    {
      ...forgeaxBundlerAdapter(),
      importTransport: createRuntimeAssetImportTransport(runtimeBinding),
    },
  );
  if (!appRes.ok) {
    console.error('[animation-graph] createApp failed:', appRes.error);
    return;
  }
  const app = appRes.value;
  const world: World = app.world;
  console.warn('[animation-graph] Standard pipeline active');

  const assets = app.assets;
  if (assets === undefined) {
    console.error('[animation-graph] asset owner unavailable');
    return;
  }
  if (assets === null) {
    console.error('[animation-graph] AssetRegistry is null');
    return;
  }
  configureRuntimeAssetCatalog(assets, runtimeBinding);

  // Load Fox scene + 3 animation clips from the pack index.
  const sceneGuidRes = AssetGuid.parse(FOX_SCENE_GUID);
  if (!sceneGuidRes.ok) {
    console.error('[animation-graph] AssetGuid.parse(scene) failed');
    return;
  }
  const sceneRes = await assets.load(sceneGuidRes.value, 'scene');
  if (!sceneRes.ok) {
    console.error('[animation-graph] load(scene) failed:', sceneRes.error);
    return;
  }
  const sceneHandle = sceneRes.value;

  const clipHandles = new Map<string, AssetHandle<'animation-clip'>>();
  for (const def of CLIPS) {
    const guidRes = AssetGuid.parse(def.guid);
    if (!guidRes.ok) {
      console.error('[animation-graph] AssetGuid.parse failed for', def.name);
      return;
    }
    const clipRes = await assets.load(guidRes.value, 'animation-clip');
    if (!clipRes.ok) {
      console.error('[animation-graph] load failed for', def.name, clipRes.error);
      return;
    }
    clipHandles.set(def.name, clipRes.value);
  }

  const surveyClip = clipHandles.get('Survey');
  const walkClip = clipHandles.get('Walk');
  const runClip = clipHandles.get('Run');
  if (surveyClip === undefined || walkClip === undefined || runClip === undefined) {
    throw new Error('[animation-graph] required Fox clips failed to load');
  }

  // Instantiate Fox scene + find the Skin-bearing entity.
  const instRes = assets.instantiate(sceneHandle, world);
  if (!instRes.ok) {
    console.error(
      '[animation-graph] instantiate failed:',
      (instRes.error as { code: string }).code,
    );
    return;
  }
  const root = instRes.value;

  const parentRig = world
    .spawn({ component: Transform, data: { pos: [0, 1, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } })
    .unwrap();
  world.addComponent(root, { component: ChildOf, data: { parent: parentRig } });

  const inst = world.get(root, SceneInstance);
  if (!inst.ok) {
    console.error('[animation-graph] root has no SceneInstance');
    return;
  }
  let hasSkin = false;
  const animationTargets: EntityHandle[] = [];
  for (let i = 0; i < inst.value.mapping.length; i++) {
    const entRaw = inst.value.mapping[i];
    if (entRaw === undefined || entRaw === ENTITY_NULL_RAW) continue;
    const ent = entRaw as EntityHandle;
    if (world.get(ent, AnimationTargetId).ok) animationTargets.push(ent);
    if (world.get(ent, Skin).ok) hasSkin = true;
  }
  if (!hasSkin) {
    console.error('[animation-graph] no Skin entity in instantiated scene');
    return;
  }

  // Direct multi-slot AnimationPlayer + additive overlay rig layer.
  let locomotion = 0.5;
  let walkRunRatio = 0.5;
  let overlayOn = false;
  let paused = false;

  world.addComponent(root, {
    component: AnimationPlayer,
    data: {
      clips: [surveyClip, walkClip, runClip, surveyClip],
      times: new Float64Array([0, 0, 0, 0]),
      weights: computeLocomotionWeights(locomotion, walkRunRatio, overlayOn),
      speeds: new Float32Array([1, 1, 1, 1]),
      layers: new Uint8Array([0, 0, 0, 1]),
      looping: true,
    },
  });
  const playerEnt = root as EntityHandle;
  const bound = bindAnimationTargets(world, playerEnt, animationTargets);
  if (!bound.ok) {
    console.error(
      '[animation-graph] bindAnimationTargets failed:',
      bound.error.code,
      bound.error.detail,
    );
    return;
  }
  const rigRes = bindRig(world, playerEnt, {
    layers: [{ name: 'overlay', mode: 'additive', space: 'local' }],
  });
  if (!rigRes.ok) {
    console.error('[animation-graph] bindRig failed:', rigRes.error.code, rigRes.error.detail);
    return;
  }

  // Camera + light matching Fox.glb authored-in-cm proportions.
  world
    .spawn(
      { component: Transform, data: { pos: [0, 35, 280] } },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 4, aspect: 16 / 9, near: 1, far: 500 }),
          clearColor: [0.05, 0.08, 0.12, 1],
        },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: { castShadow: true, direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 1 },
    })
    .unwrap();

  const STEP = 0.05;
  let prevA = false;
  let prevD = false;
  let prevW = false;
  let prevS = false;
  let prevO = false;
  let prevSpace = false;

  const hudEl = document.getElementById('ag-hud');

  const applyParams = (ent: EntityHandle): void => {
    locomotion = Math.min(1, Math.max(0, locomotion));
    walkRunRatio = Math.min(1, Math.max(0, walkRunRatio));
    world.set(ent, AnimationPlayer, {
      paused,
      weights: computeLocomotionWeights(locomotion, walkRunRatio, overlayOn),
    });
  };

  const keyboardSystem = defineSystem({
    name: 'ag-playback-keyboard',
    after: [InputFrameStartScan],
    queries: [],
    fn: () => {
      const snap = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);

      if (snap !== undefined) {
        let changed = false;
        const curA =
          snap.keyboard.down('a') || snap.keyboard.down('A') || snap.keyboard.down('ArrowLeft');
        const curD =
          snap.keyboard.down('d') || snap.keyboard.down('D') || snap.keyboard.down('ArrowRight');
        const curW =
          snap.keyboard.down('w') || snap.keyboard.down('W') || snap.keyboard.down('ArrowUp');
        const curS =
          snap.keyboard.down('s') || snap.keyboard.down('S') || snap.keyboard.down('ArrowDown');
        const curO = snap.keyboard.down('o') || snap.keyboard.down('O');
        const curSpace = snap.keyboard.down(' ');

        if (curA && !prevA) {
          locomotion -= STEP;
          changed = true;
        }
        if (curD && !prevD) {
          locomotion += STEP;
          changed = true;
        }
        if (curW && !prevW) {
          walkRunRatio -= STEP;
          changed = true;
        }
        if (curS && !prevS) {
          walkRunRatio += STEP;
          changed = true;
        }
        if (curO && !prevO) {
          overlayOn = !overlayOn;
          changed = true;
        }
        if (curSpace && !prevSpace) {
          paused = !paused;
          changed = true;
        }

        prevA = curA;
        prevD = curD;
        prevW = curW;
        prevS = curS;
        prevO = curO;
        prevSpace = curSpace;

        if (changed) applyParams(playerEnt);
      }

      refreshHud(hudEl, world, playerEnt, { locomotion, walkRunRatio, overlayOn, paused });
    },
  });
  world.addSystem(Update, keyboardSystem);

  applyParams(playerEnt);

  const startRes = app.start();
  if (!startRes.ok) {
    console.error('[animation-graph] app.start() failed:', startRes.error);
    return;
  }
  console.log(
    '[animation-graph] ready -- keyboard: [A/D] locomotion  [W/S] walkRunRatio  [O] overlay  [Space] pause',
  );
}

function resizeCanvasToDisplaySize(canvas: HTMLCanvasElement): void {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.floor(canvas.clientWidth * dpr);
  const h = Math.floor(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}
