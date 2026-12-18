#!/usr/bin/env node
// Code-driven animation playback headless numerical smoke (D13).
//
// Validates ordinary clip/blend/player and bindRig playback without AnimationGraph
// or defineAnimationStates DSLs:
//   1. Multi-slot clip blending (Walk/Run equal blend -> real Transform position)
//   2. Locomotion + additive rig layer (Survey/Walk/Run base + additive overlay@0.3)
//   3. Code-driven state transitions (idle -> walk -> jump -> idle), triggers,
//      interruptions, priority rejection, layer release, and real joint movement
//   4. Save/recovery of player clocks, weights, and game state
//
// Output literals:
//   [smoke] case=<name> ... PASS
//   [smoke] PASS - 4/4 cases green

import process from 'node:process';

const { AssetRegistry } = await import('@forgeax/engine-assets-runtime');
const { createWorldContext, World } = await import('@forgeax/engine-ecs');
const { ChildOf, scenePlugin, Transform } = await import('@forgeax/engine-scene');
const {
  animationPlugin,
  AnimationPlayer,
  AnimationTargetId,
  bindAnimationTargets,
  bindRig,
  deriveAnimationTargetId,
} = await import('@forgeax/engine-animation');

const EPS = 1e-4;

function assertClose(label, actual, expected, tolerance = EPS) {
  const diff = Math.abs(actual - expected);
  if (diff > tolerance) {
    process.stderr.write(
      `[smoke] FAIL - ${label}: got ${actual.toFixed(6)}, expected ${expected.toFixed(6)}, diff=${diff.toFixed(6)} > tol=${tolerance}\n`,
    );
    process.exit(1);
  }
}

function assertEqual(label, actual, expected) {
  if (actual !== expected) {
    process.stderr.write(`[smoke] FAIL - ${label}: got ${String(actual)}, expected ${String(expected)}\n`);
    process.exit(1);
  }
}

async function makeRigWorld(jointCount = 3) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  await createWorldContext(world, [scenePlugin(), animationPlugin()]);
  const player = world
    .spawn({ component: Transform, data: {} }, { component: AnimationPlayer, data: {} })
    .unwrap();
  const joints = [];
  const ids = [];
  let parent = player;
  for (let i = 0; i < jointCount; i++) {
    const id = deriveAnimationTargetId(['Rig', `Joint${i}`]);
    const joint = world
      .spawn(
        { component: Transform, data: {} },
        { component: ChildOf, data: { parent } },
        { component: AnimationTargetId, data: { value: id } },
      )
      .unwrap();
    joints.push(joint);
    ids.push(id);
    parent = joint;
  }
  bindAnimationTargets(world, player, joints).unwrap();
  return { world, assets, player, joints, ids };
}

function translationClip(assets, targetId, startX, endX, duration = 1) {
  return assets
    .create({
      kind: 'animation-clip',
      duration,
      channels: [
        {
          targetId,
          property: 'translation',
          sampler: {
            input: new Float32Array([0, duration]),
            output: new Float32Array([startX, 0, 0, endX, 0, 0]),
            interpolation: 'LINEAR',
          },
        },
      ],
    })
    .unwrap();
}

function computeLocomotionWeights(locomotion, walkRunRatio, overlayOn) {
  const loco = Math.min(1, Math.max(0, locomotion));
  const ratio = Math.min(1, Math.max(0, walkRunRatio));
  return new Float32Array([1 - loco, loco * (1 - ratio), loco * ratio, overlayOn ? 0.3 : 0]);
}

// --- Case 1: Direct equal blend of Walk and Run moves joint to exact midpoint ---
{
  const { world, assets, player, joints, ids } = await makeRigWorld(2);
  const walk = translationClip(assets, ids[0], 0, 4, 2);
  const run = translationClip(assets, ids[0], 0, 12, 2);
  world
    .set(player, AnimationPlayer, {
      clips: [walk, run],
      times: [0, 0],
      weights: [0.5, 0.5],
      speeds: [1, 1],
    })
    .unwrap();
  for (let i = 0; i < 10; i++) world.update(0.1).unwrap();
  const posX = world.get(joints[0], Transform).unwrap().pos[0];
  // At t=1 (half duration): walk=2, run=6 -> 0.5*2 + 0.5*6 = 4
  assertClose('direct-blend-posX', posX, 4.0, 1e-4);
  process.stdout.write(`[smoke] case=direct-blend posX=${posX.toFixed(4)} PASS\n`);
}

// --- Case 2: Locomotion blend + additive overlay layer ---
{
  const { world, assets, player, joints, ids } = await makeRigWorld(2);
  const rig = bindRig(world, player, {
    layers: [{ name: 'overlay', mode: 'additive', space: 'local' }],
  }).unwrap();
  const survey = translationClip(assets, ids[0], 0, 0, 2);
  const walk = translationClip(assets, ids[0], 2, 2, 2);
  const run = translationClip(assets, ids[0], 6, 6, 2);
  const overlay = translationClip(assets, ids[0], 0, 10, 2);
  const weights = computeLocomotionWeights(0.5, 0.5, true);
  world
    .set(player, AnimationPlayer, {
      clips: [survey, walk, run, overlay],
      times: [1, 1, 1, 1],
      weights,
      speeds: [0, 0, 0, 0],
      layers: [0, 0, 0, 1],
    })
    .unwrap();
  world.update(0).unwrap();
  const w = world.get(player, AnimationPlayer).unwrap().weights;
  assertClose('locomotion-survey', w[0], 0.5, 1e-5);
  assertClose('locomotion-walk', w[1], 0.25, 1e-5);
  assertClose('locomotion-run', w[2], 0.25, 1e-5);
  assertClose('locomotion-overlay', w[3], 0.3, 1e-5);
  const totalW = w[0] + w[1] + w[2] + w[3];
  assertClose('locomotion-total-weight', totalW, 1.3, 1e-5);
  // Base: 0.5*0 + 0.25*2 + 0.25*6 = 2.0; additive delta at t=1 is (5 - 0)*0.3 = 1.5 => 3.5
  const posX = world.get(joints[0], Transform).unwrap().pos[0];
  assertClose('locomotion-additive-posX', posX, 3.5, 1e-3);
  rig.dispose();
  process.stdout.write(
    `[smoke] case=locomotion-additive weights=${JSON.stringify([...w].map((v) => +v.toFixed(4)))} posX=${posX.toFixed(4)} PASS\n`,
  );
}

// --- Case 3: State transitions, triggers, interruptions, priority rejection, layer release ---
{
  const { world, assets, player, joints, ids } = await makeRigWorld(3);
  const rig = bindRig(world, player, {
    layers: [{ name: 'action', mode: 'override', space: 'local' }],
  }).unwrap();
  const duration = 0.5;
  const idle = translationClip(assets, ids[1], 0, 0, duration);
  const walk = translationClip(assets, ids[1], 2, 2, duration);
  const jump = translationClip(assets, ids[1], 5, 5, duration);
  const parry = translationClip(assets, ids[2], 3, 3, duration);
  const emote = translationClip(assets, ids[2], -3, -3, duration);

  let state = 'idle';
  rig.play('base', idle, { duration: 0 }).unwrap();
  const clock = () => world.get(player, AnimationPlayer).unwrap().times[0];
  const stepState = (speed, jumpTrigger) => {
    let next = state;
    if (state === 'idle' && speed > 0.1) next = 'walk';
    else if (state === 'walk' && speed < 0.1) next = 'idle';
    else if (state !== 'jump' && jumpTrigger) next = 'jump';
    else if (state === 'jump' && duration - clock() <= 0.05) next = 'idle';
    if (next === state) return;
    const opts = next === 'jump' ? { duration: 0.1, loop: false } : { duration: 0.15 };
    if (rig.play('base', { idle, walk, jump }[next], opts).unwrap()) state = next;
  };

  stepState(1, false);
  assertEqual('state-walk', state, 'walk');
  stepState(1, true);
  assertEqual('state-jump', state, 'jump');
  // Upper-layer priority rejection & release
  assertEqual('action-parry-start', rig.play('action', parry, { duration: 0, priority: 2 }).unwrap(), true);
  assertEqual('action-emote-rejected', rig.play('action', emote, { duration: 0, priority: 1 }).unwrap(), false);
  for (let i = 0; i < 12; i++) world.update(1 / 60).unwrap();
  assertClose('action-parry-posX', world.get(joints[2], Transform).unwrap().pos[0], 3.0, 1e-3);
  rig.stop('action', { duration: 0 }).unwrap();
  for (let i = 0; i < 20; i++) world.update(1 / 60).unwrap();
  stepState(1, false);
  assertEqual('state-return-idle', state, 'idle');
  assertEqual('released-slot-count', world.get(player, AnimationPlayer).unwrap().clips.length, 1);
  assertClose('action-released-posX', world.get(joints[2], Transform).unwrap().pos[0], 0.0, 1e-3);
  process.stdout.write('[smoke] case=transitions-layers-priority PASS\n');
}

// --- Case 4: Save & recovery of playback clocks and state ---
{
  const { world, assets, player, joints, ids } = await makeRigWorld(2);
  const clip = translationClip(assets, ids[0], 0, 10, 2);
  world
    .set(player, AnimationPlayer, {
      clips: [clip],
      times: [0],
      weights: [1],
      speeds: [1],
    })
    .unwrap();
  for (let i = 0; i < 30; i++) world.update(1 / 60).unwrap();
  const savedTime = world.get(player, AnimationPlayer).unwrap().times[0];
  const savedPosX = world.get(joints[0], Transform).unwrap().pos[0];

  // Reconstruct a fresh World and restore the saved playback time.
  const restored = await makeRigWorld(2);
  const clip2 = translationClip(restored.assets, restored.ids[0], 0, 10, 2);
  restored.world
    .set(restored.player, AnimationPlayer, {
      clips: [clip2],
      times: [savedTime],
      weights: [1],
      speeds: [1],
    })
    .unwrap();
  restored.world.update(0).unwrap();
  const restoredPosX = restored.world.get(restored.joints[0], Transform).unwrap().pos[0];
  assertClose('save-restore-posX', restoredPosX, savedPosX, 1e-4);
  process.stdout.write(
    `[smoke] case=save-recovery savedTime=${savedTime.toFixed(4)} posX=${restoredPosX.toFixed(4)} PASS\n`,
  );
}

process.stdout.write('[smoke] PASS - 4/4 cases green\n');
process.exit(0);
