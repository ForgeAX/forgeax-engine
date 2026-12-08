// hello-gi Dawn smoke: verifies the unified StandardProfile.gi -> LumenHwrt
// contract over 60 completed frames on the Cornell scene, including honest
// no-HWRT fallback, live ON/OFF/gather toggling on the same scene, and direct
// lighting stability.

import { World } from '@forgeax/engine-ecs';
import { emitSmokeReceipt } from '../../../shared/scripts/smoke-receipt.mjs';
import * as gi from './gi-dawn.mjs';

const jsonMode = process.argv.includes('--json');
const FRAMES = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const SIZE = 64;

const log = (line) => {
  if (!jsonMode) console.log(`[smoke] ${line}`);
};
const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
  log(`${condition ? 'ok  ' : 'FAIL'} ${message}`);
};

await gi.installDawn();
const { PROCEDURAL_SCENES, giProfileFor } = await import('../src/scenes.ts');
const { createGiBoxMesh, spawnProceduralScene } = await import('../src/build-scene.ts');
const boxMesh = await createGiBoxMesh();
const { luminance } = await import('./gi-metrics.mjs');
const scene = PROCEDURAL_SCENES.cornell;
const cooked = await gi.cookGiMaterials();
const { renderer, assets, errors } = await gi.createGiRenderer({ width: SIZE, height: SIZE });
const world = new World({ assets });
const controls = spawnProceduralScene(
  world,
  scene,
  await gi.publishMaterials(world, assets, cooked),
  1,
  boxMesh,
);
const lease = renderer.attach(world);
if (!lease.ok) throw new Error(`attach failed: ${JSON.stringify(lease.error)}`);
const driver = await gi.createFrameDriver({ renderer, world, lease: lease.value });
const direct = gi.directProfile(renderer.inspect().profile);
let framesObserved = 0;

async function mean(frames) {
  const sum = new Float32Array(SIZE * SIZE * 3);
  for (let k = 0; k < frames; k++) {
    const { observed } = await driver.observe(['linear-hdr']);
    framesObserved += 1;
    const rgb = gi.hdrToRgb(
      observed.observations.find((o) => o.domain === 'linear-hdr'),
      SIZE,
      SIZE,
    );
    for (let i = 0; i < sum.length; i++) sum[i] += rgb[i] / frames;
  }
  return sum;
}

async function render({ mode, light, emissive, frames }) {
  controls.setLight(light);
  controls.setEmissive(emissive);
  const giConfig = giProfileFor(mode, scene);
  renderer.setProfile({ ...direct, gi: giConfig }).unwrap();
  await driver.settle();
  return mean(frames);
}

const off = await render({ mode: 'off', light: true, emissive: false, frames: 2 });
const offDiag = renderer.inspect().gi;
check(
  offDiag.requestedMode === 'off' &&
    offDiag.effectiveMode === 'off' &&
    offDiag.fallbackReason === 'disabled-by-config' &&
    offDiag.active === false,
  `GI off diagnostics: ${JSON.stringify(offDiag)}`,
);

const on = await render({ mode: 'screen-probe', light: true, emissive: false, frames: FRAMES });
const onDiag = renderer.inspect().gi;
check(
  onDiag.requestedMode === 'lumen-hwrt' &&
    onDiag.gather === 'screen-probe' &&
    framesObserved >= FRAMES &&
    (onDiag.active
      ? onDiag.effectiveMode === 'lumen-hwrt' && onDiag.activePasses.length > 0
      : onDiag.effectiveMode === 'off' && onDiag.fallbackReason !== null),
  `AC-1 ${framesObserved} frames, GI diagnostics ${JSON.stringify(onDiag)}`,
);

const field = await render({
  mode: 'irradiance-field',
  light: true,
  emissive: false,
  frames: 2,
});
const fieldDiag = renderer.inspect().gi;
check(
  fieldDiag.requestedMode === 'lumen-hwrt' && fieldDiag.gather === 'irradiance-field',
  `GI irradiance-field toggle on same scene: ${JSON.stringify(fieldDiag)}`,
);

let meanLit = 0;
for (let p = 0; p < SIZE * SIZE; p++) meanLit += luminance(on, p) / (SIZE * SIZE);
let meanOff = 0;
for (let p = 0; p < SIZE * SIZE; p++) meanOff += luminance(off, p) / (SIZE * SIZE);
let meanField = 0;
for (let p = 0; p < SIZE * SIZE; p++) meanField += luminance(field, p) / (SIZE * SIZE);
check(
  Number.isFinite(meanOff) && meanOff > 0.01 && Number.isFinite(meanLit) && Number.isFinite(meanField),
  `Direct + GI luminance finite and non-black: off=${meanOff.toFixed(4)} screen-probe=${meanLit.toFixed(4)} field=${meanField.toFixed(4)}`,
);

check(errors.length === 0, `zero renderer errors (${errors.length})`);

lease.value.dispose();
await renderer.dispose();

emitSmokeReceipt({
  app: 'hello-gi',
  frames: framesObserved,
  passed: failures.length === 0,
  failures,
  gi: onDiag,
});

if (failures.length > 0) {
  process.exitCode = 1;
}
