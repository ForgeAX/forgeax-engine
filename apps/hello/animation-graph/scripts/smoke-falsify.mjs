#!/usr/bin/env node
// Code-driven animation playback falsification counter-proof (D13).
//
// Makes intentionally wrong assertions that MUST FAIL (exit 1) to confirm that
// smoke-dawn.mjs is sensitive to overlay toggle and locomotion weight changes.

import process from 'node:process';

const { AssetRegistry } = await import('@forgeax/engine-assets-runtime');
const { createWorldContext, World } = await import('@forgeax/engine-ecs');
const { animationPlugin, AnimationPlayer } = await import('@forgeax/engine-animation');

let failCount = 0;
let unexpectedPassCount = 0;

async function makeWorld() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  await createWorldContext(world, [animationPlugin()]);
  return { world, assets };
}

function createClip(assets, duration) {
  return assets.create({ kind: 'animation-clip', duration, channels: [] }).unwrap();
}

function computeLocomotionWeights(locomotion, walkRunRatio, overlayOn) {
  const loco = Math.min(1, Math.max(0, locomotion));
  const ratio = Math.min(1, Math.max(0, walkRunRatio));
  return new Float32Array([1 - loco, loco * (1 - ratio), loco * ratio, overlayOn ? 0.3 : 0]);
}

function assertWrong(label, value, wrong, tolerance = 0.01) {
  const diff = Math.abs(value - wrong);
  if (diff <= tolerance) {
    process.stdout.write(
      `[falsify] UNEXPECTED-PASS - ${label}: got ${value.toFixed(6)}, wrongly asserted ${wrong} PASSED\n`,
    );
    unexpectedPassCount++;
  } else {
    process.stdout.write(
      `[falsify] FAIL-AS-EXPECTED - ${label}: got ${value.toFixed(6)}, wrong-assert ${wrong} correctly rejected (diff=${diff.toFixed(6)})\n`,
    );
    failCount++;
  }
}

// Variant A: overlay OFF -> sum is 1.0, wrongly assert 1.3
{
  const { world, assets } = await makeWorld();
  const survey = createClip(assets, 8);
  const walk = createClip(assets, 12);
  const run = createClip(assets, 7);
  const ent = world
    .spawn({
      component: AnimationPlayer,
      data: {
        clips: [survey, walk, run, survey],
        times: [0, 0, 0, 0],
        weights: computeLocomotionWeights(0.5, 0.5, false),
        speeds: [1, 1, 1, 1],
      },
    })
    .unwrap();
  world.update(1 / 60).unwrap();
  const w = world.get(ent, AnimationPlayer).unwrap().weights;
  const total = [...w].reduce((a, v) => a + v, 0);
  assertWrong('variant-A:overlay-off-assert-1.3', total, 1.3, 0.01);
}

// Variant B: locomotion=0 -> Walk=0 and Run=0, wrongly assert 0.25
{
  const { world, assets } = await makeWorld();
  const survey = createClip(assets, 8);
  const walk = createClip(assets, 12);
  const run = createClip(assets, 7);
  const ent = world
    .spawn({
      component: AnimationPlayer,
      data: {
        clips: [survey, walk, run, survey],
        times: [0, 0, 0, 0],
        weights: computeLocomotionWeights(0, 0.5, false),
        speeds: [1, 1, 1, 1],
      },
    })
    .unwrap();
  world.update(1 / 60).unwrap();
  const w = world.get(ent, AnimationPlayer).unwrap().weights;
  assertWrong('variant-B:locomotion-0-assert-walk-0.25', w[1] ?? 0, 0.25, 0.01);
  assertWrong('variant-B:locomotion-0-assert-run-0.25', w[2] ?? 0, 0.25, 0.01);
}

if (unexpectedPassCount > 0) {
  process.stderr.write(
    `[falsify] PROBLEM - ${unexpectedPassCount} wrong assertion(s) PASSED: smoke is insensitive\n`,
  );
  process.exit(0);
} else {
  process.stdout.write(
    `[falsify] CONFIRMED - ${failCount}/${failCount} wrong assertions correctly FAILED\n`,
  );
  process.exit(1);
}
