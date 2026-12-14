#!/usr/bin/env node
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
let smokeAssets;
import { createSmokeRenderer, drawSmokeFrame, rendererBackend, subscribeSmokeErrors } from "../../scripts/renderer-smoke.mjs";
import { openDawnCanvas } from '../../scripts/dawn-readback.mjs';
// bevy-fixed-timestep headless dawn smoke — structural-only.
// Verifies webgpu backend, no RHI errors, and FixedUpdate runs alongside Update.

import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SMOKE_MIN_FRAMES = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const WIDTH = 160;
const HEIGHT = 120;

const dawn = await openDawnCanvas(WIDTH, HEIGHT);

const { World } = await import('@forgeax/engine-ecs');
const { createRenderer } = await import('@forgeax/engine-runtime');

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


const { buildFixedTimestepWorld } = await import(resolve(here, '..', 'src', 'fixed-timestep.ts'));
const world = new World({
  assets: smokeAssets, time: { fixedDeltaSeconds: 0.5, maxStepsPerUpdate: 4, maxDeltaSeconds: 2.5 },
});
const worldAttachment1 = renderer.attach(world);
if (!worldAttachment1.ok) throw worldAttachment1.error;
const { getState } = buildFixedTimestepWorld(world);

for (let i = 0; i < SMOKE_MIN_FRAMES; i++) {
  world.update(0.016);
  await drawSmokeFrame(renderer, world);
}
await delay(50);

const state = getState();
const checks = [
  ['backend=webgpu', rendererBackend(renderer) === 'webgpu'],
  ['rhi-error-count=0', errors.length === 0],
  ['update-frames>0', state.updateFrames > 0],
  ['fixed-update-frames>0', state.fixedUpdateFrames > 0],
  ['fixed-delta=0.5', Math.abs(state.fixedDelta - 0.5) < 1e-9],
  ['overstep-visible', state.overstep >= 0 && state.overstep < state.fixedDelta],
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
console.log(`[smoke] PASS - ${SMOKE_MIN_FRAMES} frames, backend=${rendererBackend(renderer)}, update=${state.updateFrames}, fixed=${state.fixedUpdateFrames}, overstep=${state.overstep}`);
process.exit(0);
