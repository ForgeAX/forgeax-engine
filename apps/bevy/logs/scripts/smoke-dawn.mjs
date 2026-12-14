#!/usr/bin/env node
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
let smokeAssets;
import { createSmokeRenderer, drawSmokeFrame, rendererBackend, subscribeSmokeErrors } from "../../scripts/renderer-smoke.mjs";
import { openDawnCanvas } from '../../scripts/dawn-readback.mjs';
// bevy-logs headless dawn smoke — structural-only.
// Verifies webgpu backend, no RHI errors, and log output intercepted.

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

// Intercept log functions to verify output
const logCalls = [];
const _origLog = console.log;
const _origWarn = console.warn;
const _origErr = console.error;
console.log = (...args) => logCalls.push({ level: 'log', msg: args.join(' ') });
console.warn = (...args) => logCalls.push({ level: 'warn', msg: args.join(' ') });
console.error = (...args) => logCalls.push({ level: 'error', msg: args.join(' ') });

let renderer;
try {
  const hostResult = await createKernelCompatRenderer(dawn.canvas);
if (!hostResult.ok) throw hostResult.error;
({ renderer, assets: smokeAssets } = hostResult.value);
} catch (err) {
  console.error = _origErr;
  console.error(`[smoke] FAIL - createRenderer: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const errors = [];
subscribeSmokeErrors(renderer, (err) => errors.push({ code: err.code, hint: err.hint }));


const { buildLogsWorld } = await import(resolve(here, '..', 'src', 'logs.ts'));
const { quat } = await import('@forgeax/engine-math');

const world = new World({ assets: smokeAssets });
const worldAttachment1 = renderer.attach(world);
if (!worldAttachment1.ok) throw worldAttachment1.error;
buildLogsWorld(world);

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

// Restore console before printing results
console.log = _origLog;
console.warn = _origWarn;
console.error = _origErr;

const infoCalls = logCalls.filter(c => c.level === 'log');
const warnCalls = logCalls.filter(c => c.level === 'warn');
const errorCalls = logCalls.filter(c => c.level === 'error');
const onceCalls = infoCalls.filter(c => c.msg.includes('[once]'));

const checks = [
  ['backend=webgpu', rendererBackend(renderer) === 'webgpu'],
  ['rhi-error-count=0', errors.length === 0],
  ['info-per-frame', infoCalls.length >= SMOKE_MIN_FRAMES],
  ['warn-per-frame', warnCalls.length >= SMOKE_MIN_FRAMES],
  ['error-per-frame', errorCalls.length >= SMOKE_MIN_FRAMES],
  ['once-message-count=1', onceCalls.length === 1],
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
console.log(`[smoke] PASS - ${SMOKE_MIN_FRAMES} frames, backend=${rendererBackend(renderer)}`);
process.exit(0);
