import { AudioSource, AudioSpatialModelValue } from '@forgeax/engine-audio';
import { createRapier3DPhysicsWorld, loadRapier3D } from '@forgeax/engine-physics-rapier3d';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  applySnapTurnToXrOrigin,
  applyTeleportToXrOrigin,
  MockXrTransport,
  sampleParabolicTeleportArc,
  setFxr1HandJoint,
  setXrEnvironmentBlendMode,
  XrGrabbable,
  XrHandJointIndex,
  XrSpatialAnchorStore,
} from '@forgeax/engine-xr';
import { describe, expect, it } from 'vitest';
import {
  computeEyeProjectionMatrices,
  createXrLabRig,
  evaluateFittsLawRingTrials,
  spawnFittsLawUiScene,
  spawnHandHrtfMultiviewScene,
  spawnMrPassthroughTableScene,
  spawnVirtualPitScene,
  spawnWorkbench3duiScene,
  stepXrLabFrame,
} from '../index.js';

describe('ForgeaX XR Lab — Phase 1 Tier 1 ECS, Physics & Interaction Suite', () => {
  it('Scene 0: configures XR_MOBILE_FORWARD_PROFILE and distinct asymmetric Reverse-Z stereo matrices', () => {
    const transport = new MockXrTransport();
    const rig = createXrLabRig(transport);
    expect(rig.renderProfile.renderPath).toBe('forward');
    expect(rig.renderProfile.forwardPrepass).toBe(false);
    expect(rig.renderProfile.directOutput).toBe(true);
    expect(rig.renderProfile.ambientOcclusion.enabled).toBe(false);

    const { frame } = stepXrLabFrame(rig);
    const [leftProj, rightProj] = computeEyeProjectionMatrices(frame, 0.05, 100.0);
    // Asymmetric canted frusta produce opposite horizontal principal-point shifts (m[8]).
    expect(leftProj[8]).toBeLessThan(0);
    expect(rightProj[8]).toBeGreaterThan(0);
    expect(leftProj[8]).toBeCloseTo(-(rightProj[8] ?? 0), 5);
    // Reverse-Z (near=0.05 -> ndc_z=1.0, far=100 -> ndc_z=0.0):
    // m[10] = +near/(far-near) > 0, m[14] = +near*far/(far-near) > 0
    expect(leftProj[10]).toBeGreaterThan(0);
    expect(leftProj[14]).toBeGreaterThan(0);
    const nearNdcZ = ((leftProj[10] ?? 0) * -0.05 + (leftProj[14] ?? 0)) / 0.05;
    const farNdcZ = ((leftProj[10] ?? 0) * -100.0 + (leftProj[14] ?? 0)) / 100.0;
    expect(nearNdcZ).toBeCloseTo(1.0, 5);
    expect(farNdcZ).toBeCloseTo(0.0, 5);
  });

  it('Scene 1 (UNC Virtual Pit): Rapier3D dynamic sphere drops off the 1:1 wooden plank to the -10m pit floor', async () => {
    const R = await loadRapier3D();
    if ('code' in R) throw R;

    const transport = new MockXrTransport();
    const rig = createXrLabRig(transport);
    const pit = spawnVirtualPitScene(rig.world);
    propagateTransforms(rig.world);

    const physics = createRapier3DPhysicsWorld(R);
    try {
      physics._syncFromEcs(rig.world, Transform, GlobalTransform);

      const startY = physics.getBodyMotion(pit.edgeDropSphere).unwrap().position[1];
      const plankBlockStartY = physics.getBodyMotion(pit.plankBlock).unwrap().position[1];
      expect(startY).toBeCloseTo(0.4, 3);

      // Step 2.2 seconds at 90 Hz (198 fixed ticks): sphere at x=0.35m (past plank halfWidth=0.15m)
      // free-falls ~10.4m under gravity (~1.45s fall time) and bounces off the -10m pit floor,
      // while the block resting on the plank remains supported near y=0.08m.
      let minSphereY = startY;
      for (let i = 0; i < 198; i++) {
        physics.step(1 / 90);
        const curY = physics.getBodyMotion(pit.edgeDropSphere).unwrap().position[1];
        if (curY < minSphereY) minSphereY = curY;
      }

      const endSphereY = physics.getBodyMotion(pit.edgeDropSphere).unwrap().position[1];
      const endPlankBlockY = physics.getBodyMotion(pit.plankBlock).unwrap().position[1];

      // Sphere fell into the 10m shaft and was caught by the pit floor (y = -10.0m top surface + 0.12m radius)
      expect(minSphereY).toBeLessThan(-9.0);
      expect(minSphereY).toBeGreaterThan(-10.2);
      expect(endSphereY).toBeLessThan(-7.5);
      // Block resting on the 0.30m-wide wooden plank stayed on the plank!
      expect(endPlankBlockY).toBeGreaterThan(-0.1);
      expect(endPlankBlockY).toBeLessThan(0.25);
      expect(plankBlockStartY).toBeCloseTo(0.1, 3);
    } finally {
      physics.dispose();
    }
  });

  it('Scene 2 (ISO 9241-9 3D Fitts Law + XrUiPanel): routes aim rays to logical pixels and computes throughput', () => {
    const transport = new MockXrTransport();
    const rig = createXrLabRig(transport);
    const fitts = spawnFittsLawUiScene(rig.world);

    // Aim right controller straight along -Z toward the center of the left Quad Layer Snellen board (-0.75, 1.45, -1.8)
    transport.nextFrame.controllers[1].aim.pos.set([-0.75, 1.45, -0.3]);
    transport.nextFrame.controllers[1].aim.quat.set([0, 0, 0, 1]);
    transport.nextFrame.controllers[1].trigger = 0.0;

    const f1 = stepXrLabFrame(rig);
    const hoverEv = f1.uiEvents.find(
      (e) => e.hand === 'right' && e.kind === 'hover' && e.panelEntity === fitts.quadAcuityPanel,
    );
    expect(hoverEv).toBeDefined();
    expect(hoverEv?.logicalX).toBeCloseTo(640, 2);
    expect(hoverEv?.logicalY).toBeCloseTo(400, 2);
    expect(hoverEv?.distance).toBeCloseTo(1.5, 3);

    // Pull trigger -> emits 'down'
    transport.nextFrame.controllers[1].trigger = 0.9;
    const f2 = stepXrLabFrame(rig);
    expect(f2.uiEvents.some((e) => e.hand === 'right' && e.kind === 'down')).toBe(true);

    // Release trigger -> emits 'up'
    transport.nextFrame.controllers[1].trigger = 0.1;
    const f3 = stepXrLabFrame(rig);
    expect(f3.uiEvents.some((e) => e.hand === 'right' && e.kind === 'up')).toBe(true);

    // Aim away -> emits 'leave' on the quad panel
    transport.nextFrame.controllers[1].aim.pos.set([3.0, 1.45, -0.3]);
    const f4 = stepXrLabFrame(rig);
    expect(
      f4.uiEvents.some(
        (e) => e.hand === 'right' && e.kind === 'leave' && e.panelEntity === fitts.quadAcuityPanel,
      ),
    ).toBe(true);

    // Verify ISO 9241-9 Fitts' Law throughput computation on the 9-target ring
    const summary = evaluateFittsLawRingTrials(fitts, [0.48, 0.52, 0.45, 0.5, 0.47]);
    expect(summary.trialCount).toBe(5);
    expect(summary.hitRate).toBe(1.0);
    // D = 2 * 0.45 * sin(4*pi/9) ≈ 0.886m, W = 0.10m -> ID = log2(9.86) ≈ 3.30 bits
    expect(summary.meanIndexOfDifficultyBits).toBeGreaterThan(3.2);
    expect(summary.meanIndexOfDifficultyBits).toBeLessThan(3.4);
    expect(summary.throughputBitsPerSecond).toBeGreaterThan(6.0);
  });

  it('Scene 3 (Bowman 3DUI Workbench): parabolic teleport, head-pivot snap-turn, grip grab/throw & haptics', () => {
    const transport = new MockXrTransport();
    const rig = createXrLabRig(transport);
    const bench = spawnWorkbench3duiScene(rig.world);

    // 1) Parabolic teleport arc hits floor cleanly with reused Float32Array scratch
    const arcScratch = new Float32Array(32 * 3);
    const arcHit = sampleParabolicTeleportArc(
      [0, 1.2, 0],
      [0, 0.25, -0.97],
      { speed: 6.0, gravity: 9.81, floorY: 0, maxSteps: 32, stepDt: 0.05 },
      arcScratch,
    );
    expect(arcHit.hit).toBe(true);
    expect(arcHit.point[1]).toBeCloseTo(0, 5);
    expect(arcHit.point[2]).toBeLessThan(-2.5);

    // 2) Teleport XrOrigin while head is physically offset (+0.4m X, -0.3m Z) in tracking room
    transport.nextFrame.head.pos.set([0.4, 1.6, -0.3]);
    expect(applyTeleportToXrOrigin(rig.world, rig.origin, [0.4, 1.6, -0.3], [2.0, 0.0, -3.0])).toBe(
      true,
    );
    stepXrLabFrame(rig);
    const headAfterTeleport = rig.world.get(rig.head, GlobalTransform).unwrap().world;
    expect(headAfterTeleport[12]).toBeCloseTo(2.0, 4);
    expect(headAfterTeleport[14]).toBeCloseTo(-3.0, 4);

    // 3) Comfort snap-turn (+45 deg) pivots around the user's HEAD XZ — head stays pinned at (2.0, -3.0)!
    expect(applySnapTurnToXrOrigin(rig.world, rig.origin, [0.4, 1.6, -0.3], Math.PI / 4)).toBe(
      true,
    );
    stepXrLabFrame(rig);
    const headAfterTurn = rig.world.get(rig.head, GlobalTransform).unwrap().world;
    expect(headAfterTurn[12]).toBeCloseTo(2.0, 4);
    expect(headAfterTurn[14]).toBeCloseTo(-3.0, 4);

    // 4) Reset origin to (0,0,0) and perform direct grip grab -> swing -> release throw on block 0
    const block0 = bench.grabbableBlocks[0];
    if (block0 === undefined) throw new Error('expected grabbable block 0');
    rig.world.set(rig.origin, Transform, { pos: [0, 0, 0], quat: [0, 0, 0, 1] });
    transport.nextFrame.head.pos.set([0, 1.6, 0]);
    transport.nextFrame.controllers[0].grip.pos.set([-0.25, 0.92, -0.65]);
    transport.nextFrame.controllers[0].squeeze = 0.9;
    const g1 = stepXrLabFrame(rig, 1 / 90);
    expect(g1.grabEvents.grabbed.length).toBe(1);
    expect(g1.grabEvents.grabbed[0]?.entity).toBe(block0);
    expect(transport.hapticsLog.length).toBe(1);
    expect(rig.world.get(block0, XrGrabbable).unwrap().grabbedByHand).toBe(0);

    // Swing left hand forward along -Z over 3 frames
    for (let i = 1; i <= 3; i++) {
      transport.nextFrame.controllers[0].grip.pos.set([-0.25, 0.92 + i * 0.03, -0.65 - i * 0.06]);
      stepXrLabFrame(rig, 1 / 90);
    }

    // Release grip -> block detaches with positive forward throw velocity along -Z and +Y
    transport.nextFrame.controllers[0].squeeze = 0.0;
    const gRelease = stepXrLabFrame(rig, 1 / 90);
    expect(gRelease.grabEvents.released.length).toBe(1);
    const vel = gRelease.grabEvents.released[0]?.linearVelocity ?? [0, 0, 0];
    expect(vel[1]).toBeGreaterThan(1.5);
    expect(vel[2]).toBeLessThan(-3.0);
    expect(rig.world.get(block0, XrGrabbable).unwrap().grabbedByHand).toBe(-1);
  });

  it('Scene 4 (Phase 2 — 26-Joint Hand Pinch, HRTF AudioSource, Stereo Camera Sync & Static HUD Zero-Reraster)', () => {
    const transport = new MockXrTransport();
    const rig = createXrLabRig(transport);
    const p2 = spawnHandHrtfMultiviewScene(rig.world);

    // 1) Verify HRTF AudioSource schema on orbiting orb
    const audioComp = rig.world.get(p2.orbitingAudioOrb, AudioSource).unwrap();
    expect(audioComp.spatialModel).toBe(AudioSpatialModelValue.hrtf);
    expect(audioComp.spatialBlend).toBeCloseTo(1.0, 5);

    // 2) Verify stereo camera sync composes XrOrigin x eyeLocalPose (IPD = 64mm)
    stepXrLabFrame(rig);
    const ipd =
      (rig.stereoCameras.right.worldPos[0] ?? 0) - (rig.stereoCameras.left.worldPos[0] ?? 0);
    expect(ipd).toBeCloseTo(0.064, 5);

    // 3) Static HUD zero-reraster budget across 30 frames
    let paintCalls = 0;
    expect(
      rig.uiPaintScheduler.stepPaint(rig.world, () => {
        paintCalls += 1;
      }),
    ).toBe(1);
    for (let i = 0; i < 30; i++) {
      expect(
        rig.uiPaintScheduler.stepPaint(rig.world, () => {
          paintCalls += 1;
        }),
      ).toBe(0);
    }
    expect(paintCalls).toBe(1);
    rig.uiPaintScheduler.markDirty(p2.hudPanel);
    expect(
      rig.uiPaintScheduler.stepPaint(rig.world, () => {
        paintCalls += 1;
      }),
    ).toBe(1);
    expect(paintCalls).toBe(2);

    // 4) 26-joint right-hand pinch grabs pinchBlock at (0.15, 1.25, -0.45), lifts it, and releases
    transport.nextFrame.rightHandTracked = true;
    setFxr1HandJoint(
      transport.nextFrame.rightHandJoints,
      XrHandJointIndex.thumbTip,
      [0.145, 1.25, -0.45],
    );
    setFxr1HandJoint(
      transport.nextFrame.rightHandJoints,
      XrHandJointIndex.indexTip,
      [0.155, 1.25, -0.45],
    );
    const pinchStart = stepXrLabFrame(rig, 1 / 90);
    expect(pinchStart.handPinchEvents.grabbed.length).toBe(1);
    expect(pinchStart.handPinchEvents.grabbed[0]?.entity).toBe(p2.pinchBlock);

    // Lift pinched block upward
    setFxr1HandJoint(
      transport.nextFrame.rightHandJoints,
      XrHandJointIndex.thumbTip,
      [0.145, 1.4, -0.45],
    );
    setFxr1HandJoint(
      transport.nextFrame.rightHandJoints,
      XrHandJointIndex.indexTip,
      [0.155, 1.4, -0.45],
    );
    stepXrLabFrame(rig, 1 / 90);
    expect(rig.world.get(p2.pinchBlock, Transform).unwrap().pos[1]).toBeCloseTo(1.4, 3);

    // Open fingers (> 0.036m) -> clean release
    setFxr1HandJoint(
      transport.nextFrame.rightHandJoints,
      XrHandJointIndex.thumbTip,
      [0.11, 1.4, -0.45],
    );
    setFxr1HandJoint(
      transport.nextFrame.rightHandJoints,
      XrHandJointIndex.indexTip,
      [0.19, 1.4, -0.45],
    );
    const pinchRelease = stepXrLabFrame(rig, 1 / 90);
    expect(pinchRelease.handPinchEvents.released.length).toBe(1);
  });

  it('Scene 5 (Phase 3 — MR Passthrough Alpha, Spatial Mesh Table Rapier3D Collision & Spatial Anchors)', async () => {
    const R = await loadRapier3D();
    if ('code' in R) throw R;

    // 1) Passthrough capability gate fails closed on VR-only runtime and succeeds on MR runtime
    const vrRig = createXrLabRig(new MockXrTransport({ capabilities: { passthrough: false } }));
    const vrStep = stepXrLabFrame(vrRig);
    const denied = setXrEnvironmentBlendMode(vrStep.session, 'alpha-blend');
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe('xr-feature-not-enabled');
    }

    const mrRig = createXrLabRig(new MockXrTransport({ capabilities: { passthrough: true } }));
    const mrStep = stepXrLabFrame(mrRig);
    const enabled = setXrEnvironmentBlendMode(mrStep.session, 'alpha-blend');
    expect(enabled.ok).toBe(true);
    expect(mrStep.session.passthroughEnabled).toBe(true);

    // 2) Virtual dynamic cube falls onto reconstructed MR Spatial Mesh table (top surface y = 0.75m)
    const mrScene = spawnMrPassthroughTableScene(mrRig.world);
    propagateTransforms(mrRig.world);
    const physics = createRapier3DPhysicsWorld(R);
    try {
      physics._syncFromEcs(mrRig.world, Transform, GlobalTransform);
      for (let i = 0; i < 120; i++) {
        physics.step(1 / 90);
      }
      const settledY = physics.getBodyMotion(mrScene.virtualDropBlock).unwrap().position[1];
      // Table center y=0.72 + halfY=0.03 = 0.75; block halfY=0.08 -> resting center ~0.83m
      expect(settledY).toBeGreaterThan(0.79);
      expect(settledY).toBeLessThan(0.92);
    } finally {
      physics.dispose();
    }

    // 3) Persistent Spatial Anchors round-trip across simulated session restart
    const disabledStore = new XrSpatialAnchorStore(false);
    expect(disabledStore.createAnchor('desk', [0, 0.75, -0.8]).ok).toBe(false);

    const store = new XrSpatialAnchorStore(true);
    const created = store
      .createAnchor('desk-corner', [0.5, 0.75, -0.8], [0, 0, 0, 1], 1000)
      .unwrap();
    const snapshot = store.serializeJson();

    const reloadedStore = new XrSpatialAnchorStore(true);
    expect(reloadedStore.loadFromJson(snapshot).unwrap()).toBe(1);
    const restored = reloadedStore.getAnchor(created.uuid);
    expect(restored?.label).toBe('desk-corner');
    expect(restored?.position).toEqual([0.5, 0.75, -0.8]);
  });
});
