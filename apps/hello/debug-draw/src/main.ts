// hello-debug-draw main entry
//
// Two modes, both through createApp and its auto-attached app.debugDraw:
//   ?mode=runtime          - four shapes every frame; camera, viewport and resize controls
//   ?mode=standard-tonemap - the overlay drawn after the Standard pipeline's tone mapping
//
// Canvas: 256x256.

import { defineSystem } from "@forgeax/engine-ecs";
import { Update } from '@forgeax/engine-ecs';
import { mat4, vec3 } from '@forgeax/engine-math';
import { Camera, perspective } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';

const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') ?? 'runtime';
const falsify = params.get('falsify') === '1';

const canvas = document.getElementById('app') as HTMLCanvasElement | null;
if (!canvas) throw new Error('Canvas #app not found');

// ---------------------------------------------------------------------------
// runtime mode: createApp + app.debugDraw.* auto-attach (w32 / AC-05)
// ---------------------------------------------------------------------------

async function runRuntime(): Promise<void> {
  // Use the canvas-form createApp which auto-creates debug-draw via
  // createDebugDrawOnReady and attaches it to app.debugDraw.
  const { createApp } = await import('@forgeax/engine-app/browser');
  const appResult = await createApp(canvas!, {}, forgeaxBundlerAdapter());
  if (!appResult.ok) throw appResult.error;
  const app = appResult.value;

  if (!app.debugDraw) throw new Error('app.debugDraw missing — debug-draw auto-attach failed');

  const cameraEntity = app.world
    .spawn(
      { component: Transform, data: { pos: [0, 2, 5] } },
      { component: Camera, data: perspective({ fov: Math.PI / 4, aspect: canvas!.width / canvas!.height }) },
    )
    .unwrap();

  const cameraPositions = {
    base: [0, 2, 5],
    pan: [1.25, 2, 5],
  } as const;
  let cameraPan = false;
  let viewportMode: 'base' | 'wide' = 'base';
  let zoomMode: 'base' | 'zoom' = 'base';
  let clipMode: 'base' | 'near' | 'far' = 'base';
  let rollMode: 'base' | 'roll' = 'base';
  const updateHud = (): void => {
    document.getElementById('debug-draw-hud')!.textContent =
      `debug-draw: mode=runtime state=ready (createApp + app.debugDraw) camera=${cameraPan ? 'pan' : 'base'} viewport=${viewportMode} zoom=${zoomMode} clip=${clipMode} roll=${rollMode}`;
  };
  const setCameraPan = (pan: boolean): void => {
    const result = app.world.set(cameraEntity, Transform, { pos: [...(pan ? cameraPositions.pan : cameraPositions.base)] });
    if (!result.ok) {
      console.error(`[debug-draw] camera ${pan ? 'pan' : 'reset'} failed: ${result.error.code}`);
      return;
    }
    cameraPan = pan;
    updateHud();
  };
  const setCameraViewport = (mode: 'base' | 'wide'): void => {
    const result = app.world.set(cameraEntity, Camera, mode === 'wide'
      ? { aspect: 4 / 3, autoAspect: false }
      : { aspect: canvas!.width / canvas!.height, autoAspect: true });
    if (!result.ok) {
      console.error(`[debug-draw] camera viewport ${mode} failed: ${result.error.code}`);
      return;
    }
    viewportMode = mode;
    updateHud();
  };
  const setCameraZoom = (mode: 'base' | 'zoom'): void => {
    const result = app.world.set(cameraEntity, Camera, { fov: mode === 'zoom' ? Math.PI / 8 : Math.PI / 4 });
    if (!result.ok) {
      console.error(`[debug-draw] camera zoom ${mode} failed: ${result.error.code}`);
      return;
    }
    zoomMode = mode;
    updateHud();
  };
  const setCameraClip = (mode: 'base' | 'near' | 'far'): void => {
    const result = app.world.set(cameraEntity, Camera, mode === 'near'
      ? { near: 4.75, far: 100 }
      : mode === 'far'
        ? { near: 0.1, far: 4.75 }
        : { near: 0.1, far: 100 });
    if (!result.ok) {
      console.error(`[debug-draw] camera clip ${mode} failed: ${result.error.code}`);
      return;
    }
    clipMode = mode;
    updateHud();
  };
  const setCameraRoll = (mode: 'base' | 'roll'): void => {
    const halfTurn = Math.PI / 24;
    const result = app.world.set(cameraEntity, Transform, {
      quat: mode === 'roll' ? [0, 0, Math.sin(halfTurn), Math.cos(halfTurn)] : [0, 0, 0, 1],
    });
    if (!result.ok) {
      console.error(`[debug-draw] camera roll ${mode} failed: ${result.error.code}`);
      return;
    }
    rollMode = mode;
    updateHud();
  };
  Object.assign(globalThis as Record<string, unknown>, {
    __forgeax_debug_draw__: { setCameraPan, setCameraViewport, setCameraZoom, setCameraClip, setCameraRoll },
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'p' || event.key === 'P') setCameraPan(true);
    if (event.key === 'r' || event.key === 'R') setCameraPan(false);
  });

  // Register an update callback that draws the four shapes every frame.
  // DebugDraw is immediate-mode: the auto-attached debug-overlay pass flushes
  // the current staging buffer and clears it at the end of each frame.
  const ddRuntime = app.debugDraw;
  const systemToken1 = defineSystem({
      name: 'debug-draw-runtime-shapes',
      queries: [],
      fn: () => {
        if (falsify) return;
        ddRuntime.line(vec3.create(-1.5, -0.7, 0), vec3.create(1.5, -0.7, 0), [1, 0, 0, 1]);
        ddRuntime.sphere(vec3.create(0, 0.5, 0), 0.6, [0, 1, 0, 1]);
        ddRuntime.aabb(vec3.create(-0.4, -0.4, -0.4), vec3.create(0.4, 0.4, 0.4), [0, 0, 1, 1]);
        const up = vec3.create(0, 1, 0);
        const fcamPos = vec3.create(0, 1, 2);
        const fcamTarget = vec3.create(0, 0, 0);
        const fcamView = mat4.lookAt(mat4.create(), fcamPos, fcamTarget, up);
        const fcamProj = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 3, 1, 0.5, 3);
        const fcamViewProj = mat4.multiply(mat4.create(), fcamProj, fcamView);
        ddRuntime.frustum(fcamViewProj, [1, 1, 0, 1]);
      },
    });
app.world
    .addSystem(Update, systemToken1)
    .unwrap();

  app.start();
  setCameraPan(false);
  setCameraViewport('base');
  setCameraZoom('base');
  setCameraClip('base');
  setCameraRoll('base');
  // Keep the canvas loop alive: the browser front door observes the live
  // overlay, and the page owns teardown when it is closed.
}

// ---------------------------------------------------------------------------
// standard-tonemap mode: the overlay is drawn after tone mapping
// ---------------------------------------------------------------------------

async function runStandardTonemap(): Promise<void> {
  const { createApp } = await import('@forgeax/engine-app/browser');

  const appResult = await createApp(canvas!);
  if (!appResult.ok) throw appResult.error;
  const app = appResult.value;

  if (!app.debugDraw) throw new Error('app.debugDraw missing');

  // Draw 4 shapes via app.debugDraw. The overlay renders
  // after tonemap, so the red channel of red-colored primitives should be
  // >= 0.85 (AC-07).
  const debugDraw = app.debugDraw;
  let drawn = false;
  const systemToken2 = defineSystem({
      name: 'debug-draw-standard-shapes',
      queries: [],
      fn: () => {
        if (drawn) return;
        drawn = true;
        debugDraw.line(vec3.create(-1.5, -0.7, 0), vec3.create(1.5, -0.7, 0), [1, 0, 0, 1]);
        debugDraw.sphere(vec3.create(0, 0.5, 0), 0.6, [0, 1, 0, 1]);
        debugDraw.aabb(vec3.create(-0.4, -0.4, -0.4), vec3.create(0.4, 0.4, 0.4), [0, 0, 1, 1]);
        const upH = vec3.create(0, 1, 0);
        const fcamPosH = vec3.create(0, 1, 2);
        const fcamTargetH = vec3.create(0, 0, 0);
        const fcamViewH = mat4.lookAt(mat4.create(), fcamPosH, fcamTargetH, upH);
        const fcamProjH = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 3, 1, 0.5, 3);
        const fcamViewProjH = mat4.multiply(mat4.create(), fcamProjH, fcamViewH);
        debugDraw.frustum(fcamViewProjH, [1, 1, 0, 1]);
      },
    });
app.world
    .addSystem(Update, systemToken2)
    .unwrap();

  app.start();
  await new Promise((resolve) => setTimeout(resolve, 100));
  app.stop();
}

// ---------------------------------------------------------------------------
// Main dispatch
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  switch (mode) {
    case 'runtime':
      document.getElementById('debug-draw-hud')!.textContent =
        'debug-draw: mode=runtime state=initializing (createApp + app.debugDraw)';
      await runRuntime();
      break;
    case 'standard-tonemap':
      document.getElementById('debug-draw-hud')!.textContent = 'debug-draw: standard-tonemap (overlay after tonemap)';
      await runStandardTonemap();
      break;
    default:
      document.getElementById('debug-draw-hud')!.textContent = `unknown mode: ${mode}`;
  }
}

main().catch((err: unknown) => {
  const hud = document.getElementById('debug-draw-hud');
  if (hud) hud.textContent = `error: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
