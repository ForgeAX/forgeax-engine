#!/usr/bin/env node
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
let smokeAssets;
import { createSmokeRenderer, drawSmokeFrame, rendererBackend, subscribeSmokeErrors } from "../../scripts/renderer-smoke.mjs";
import { openDawnCanvas } from '../../scripts/dawn-readback.mjs';
// bevy-timers headless dawn smoke — structural-only.
// Verifies webgpu backend, no RHI errors, and timer state after simulation.

import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SMOKE_MIN_FRAMES = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const WIDTH = 160;
const HEIGHT = 120;

const dawn = await openDawnCanvas(WIDTH, HEIGHT);

const { World } = await import('@forgeax/engine-ecs');
const { Camera } = await import('@forgeax/engine-render');
const { createRenderer } = await import('@forgeax/engine-runtime');
const { perspective } = await import('@forgeax/engine-render');
const { Transform } = await import('@forgeax/engine-scene');

const here = fileURLToPath(new URL('.', import.meta.url));

let renderer;
try {
  const hostResult = await createKernelCompatRenderer(dawn.canvas);
if (!hostResult.ok) throw hostResult.error;
({ renderer, assets: smokeAssets } = hostResult.value);
} catch (err) {
  console.error(`[smoke] FAIL - createRenderer: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const errors = [];
subscribeSmokeErrors(renderer, (err) => errors.push({ code: err.code, hint: err.hint }));


const { buildTimersWorld } = await import(resolve(here, '..', 'src', 'timers.ts'));
const { quat } = await import('@forgeax/engine-math');

const world = new World({ assets: smokeAssets });
const worldAttachment1 = renderer.attach(world);
if (!worldAttachment1.ok) throw worldAttachment1.error;
const { getState } = buildTimersWorld(world);

const eye = [-2, 2.5, 5];
world.spawn(
  { component: Transform, data: { pos: eye, quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]), scale: [1, 1, 1] } },
  { component: Camera, data: perspective({ fov: Math.PI / 4, aspect: 16 / 9 }) },
);

for (let i = 0; i < SMOKE_MIN_FRAMES; i++) {
  world.update(0.016);
  await drawSmokeFrame(renderer, world);
}
await delay(50);

const state = getState();
const checks = [
  ['backend=webgpu', rendererBackend(renderer) === 'webgpu'],
  ['rhi-error-count=0', errors.length === 0],
  ['countdown-fired', state.countdownFired > 0],
  ['entity-timer-fired', state.entityTimerFired],
  ['percent-tracked', state.countdownPercent.length > 0],
];

let allPass = true;
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`);
  if (!ok) allPass = false;
}
if (!allPass) {
  console.error(`[smoke] FAIL - ${checks.filter(([, ok]) => !ok).map(([n]) => n).join(', ')}`);
  process.exit(1);
}
console.log(`[smoke] PASS - ${SMOKE_MIN_FRAMES} frames, backend=${rendererBackend(renderer)}, countdownFired=${state.countdownFired}, entityTimerFired=${state.entityTimerFired}`);
process.exit(0);
