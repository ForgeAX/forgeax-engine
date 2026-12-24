import { World } from '@forgeax/engine-ecs';
import { mat4 } from '@forgeax/engine-math';
import { ChildOf, GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  createFxr1FrameState,
  createNativeXrTransport,
  createXrPlugin,
  createXrStereoCameraPair,
  decodeFxr1Frame,
  encodeFxr1Frame,
  encodeFxs1Submit,
  evaluateHandPinch,
  type ForgeaxNativeXrHost,
  FXR1_TOTAL_BYTES,
  FXS1_HEADER_BYTES,
  FXS1_MAGIC,
  FXS1_UI_LAYER_STRIDE_BYTES,
  intersectRayXrUiPanel,
  MockXrTransport,
  setFxr1HandJoint,
  syncXrStereoCameras,
  XR_FRAME_RESOURCE_KEY,
  XR_HAND_JOINT_COUNT,
  XR_SESSION_RESOURCE_KEY,
  XrController,
  XrHandJointIndex,
  XrHandValue,
  XrHead,
  XrOrigin,
  XrPoseSpaceValue,
} from '../index.js';

describe('@forgeax/engine-xr core contracts', () => {
  it('round-trips FXR1 binary frame packets including asymmetric FOV and 26 hand joints', () => {
    const src = createFxr1FrameState();
    src.frameToken = 42n;
    src.predictedDisplayTimeNs = 466_666_662n;
    src.predictedDisplayPeriodNs = 11_111_111n;
    src.sessionState = 'focused';
    src.shouldRender = true;
    src.viewsValid = true;
    src.leftHandTracked = true;
    src.head.pos.set([0.1, 1.72, -0.25]);
    src.head.quat.set([0, 0.3826834, 0, 0.9238795]);
    src.views[0].tanLeft = -0.95;
    src.views[0].tanRight = 0.72;
    src.views[1].tanLeft = -0.72;
    src.views[1].tanRight = 0.95;
    src.controllers[1].trigger = 0.85;
    src.controllers[1].buttonsPressed = 0b1011;
    // Joint 25 (last joint) radius
    src.leftHandJoints[(XR_HAND_JOINT_COUNT - 1) * 8 + 7] = 0.011;

    const buf = new Uint8Array(FXR1_TOTAL_BYTES);
    const enc = encodeFxr1Frame(src, buf);
    expect(enc.ok).toBe(true);
    expect(enc.unwrap()).toBe(FXR1_TOTAL_BYTES);

    const dst = createFxr1FrameState();
    const dec = decodeFxr1Frame(buf, dst);
    expect(dec.ok).toBe(true);
    expect(dst.frameToken).toBe(42n);
    expect(dst.sessionState).toBe('focused');
    expect(dst.shouldRender).toBe(true);
    expect(dst.leftHandTracked).toBe(true);
    expect(dst.rightHandTracked).toBe(false);
    expect(dst.head.pos[1]).toBeCloseTo(1.72, 5);
    expect(dst.views[0].tanLeft).toBeCloseTo(-0.95, 5);
    expect(dst.views[1].tanRight).toBeCloseTo(0.95, 5);
    expect(dst.controllers[1].trigger).toBeCloseTo(0.85, 5);
    expect(dst.controllers[1].buttonsPressed).toBe(0b1011);
    expect(dst.leftHandJoints[(XR_HAND_JOINT_COUNT - 1) * 8 + 7]).toBeCloseTo(0.011, 5);
  });

  it('rejects malformed FXR1 packets with xr-abi-version-mismatch', () => {
    const bad = new Uint8Array(FXR1_TOTAL_BYTES);
    bad[0] = 0xde;
    const res = decodeFxr1Frame(bad, createFxr1FrameState());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('xr-abi-version-mismatch');
  });

  it('encodes FXS1 submit packets with OpenXR Quad UI layer descriptors', () => {
    const buf = new Uint8Array(FXS1_HEADER_BYTES + FXS1_UI_LAYER_STRIDE_BYTES);
    const res = encodeFxs1Submit(
      {
        frameToken: 7n,
        submitDepth: true,
        alphaBlend: false,
        uiLayers: [
          {
            layerHandle: 101,
            pos: [0, 1.5, -1.8],
            quat: [0, 0, 0, 1],
            widthMeters: 1.2,
            heightMeters: 0.75,
            opacity: 1,
          },
        ],
      },
      buf,
    );
    expect(res.ok).toBe(true);
    const dv = new DataView(buf.buffer);
    expect(dv.getUint32(0, true)).toBe(FXS1_MAGIC);
    expect(dv.getBigUint64(8, true)).toBe(7n);
    expect(dv.getUint32(16, true)).toBe(1);
    expect(dv.getUint32(24, true)).toBe(101);
  });

  it('enforces frameToken fencing, feature gating, and layer limits on MockXrTransport', () => {
    const transport = new MockXrTransport({
      capabilities: { passthrough: false, maxLayerCount: 2 },
    });
    const packet = new Uint8Array(FXR1_TOTAL_BYTES);
    const polled = transport.pollFrame(packet);
    expect(polled.ok).toBe(true);

    // Wrong frameToken must fail closed
    const badToken = transport.submitFrame({
      frameToken: 999n,
      submitDepth: true,
      alphaBlend: false,
      uiLayers: [],
    });
    expect(badToken.ok).toBe(false);
    if (!badToken.ok) expect(badToken.error.code).toBe('xr-frame-token-mismatch');

    // Exceeding maxLayerCount (1 projection + 2 quads = 3 > 2) must fail closed
    const tooManyLayers = transport.submitFrame({
      frameToken: 1n,
      submitDepth: true,
      alphaBlend: false,
      uiLayers: [
        {
          layerHandle: 1,
          pos: [0, 1.5, -1],
          quat: [0, 0, 0, 1],
          widthMeters: 1,
          heightMeters: 0.6,
          opacity: 1,
        },
        {
          layerHandle: 2,
          pos: [1, 1.5, -1],
          quat: [0, 0, 0, 1],
          widthMeters: 1,
          heightMeters: 0.6,
          opacity: 1,
        },
      ],
    });
    expect(tooManyLayers.ok).toBe(false);
    if (!tooManyLayers.ok) expect(tooManyLayers.error.code).toBe('xr-ui-layer-limit-exceeded');

    // Unsupported passthrough must fail closed
    const pt = transport.setPassthrough(true);
    expect(pt.ok).toBe(false);
    if (!pt.ok) expect(pt.error.code).toBe('xr-feature-not-enabled');

    // Valid submit succeeds
    const good = transport.submitFrame({
      frameToken: 1n,
      submitDepth: true,
      alphaBlend: false,
      uiLayers: [],
    });
    expect(good.ok).toBe(true);
  });

  it('syncs XrHead & XrController under XrOrigin so teleportation composes cleanly', () => {
    const transport = new MockXrTransport();
    transport.nextFrame.head.pos.set([0.2, 1.65, -0.1]);
    transport.nextFrame.controllers[1].aim.pos.set([0.3, 1.25, -0.4]);

    const world = new World();
    createXrPlugin(transport).install(world);

    const origin = world
      .spawn(
        { component: XrOrigin, data: { trackingScale: 1 } },
        { component: Transform, data: { pos: new Float32Array([5, 0, -10]) } },
      )
      .unwrap();
    const head = world
      .spawn(
        { component: XrHead, data: { active: true } },
        { component: Transform, data: {} },
        { component: ChildOf, data: { parent: origin } },
      )
      .unwrap();
    const rightAim = world
      .spawn(
        {
          component: XrController,
          data: { hand: XrHandValue.right, poseSpace: XrPoseSpaceValue.aim },
        },
        { component: Transform, data: {} },
        { component: ChildOf, data: { parent: origin } },
      )
      .unwrap();

    world.update(1 / 90).unwrap();
    propagateTransforms(world);

    const frame = world.getResource(XR_FRAME_RESOURCE_KEY);
    const session = world.getResource(XR_SESSION_RESOURCE_KEY);
    expect(frame.frameToken).toBe(1n);
    expect(session.state).toBe('focused');

    const headWorld = world.get(head, GlobalTransform).unwrap().world;
    const aimWorld = world.get(rightAim, GlobalTransform).unwrap().world;
    // Origin (5, 0, -10) + local Head (0.2, 1.65, -0.1) = (5.2, 1.65, -10.1)
    expect(headWorld[12]).toBeCloseTo(5.2, 4);
    expect(headWorld[13]).toBeCloseTo(1.65, 4);
    expect(headWorld[14]).toBeCloseTo(-10.1, 4);
    expect(aimWorld[12]).toBeCloseTo(5.3, 4);
    expect(aimWorld[13]).toBeCloseTo(1.25, 4);
    expect(aimWorld[14]).toBeCloseTo(-10.4, 4);
  });

  it('maps 3D rays onto oriented XrUiPanel logical pixel coordinates and rejects backfaces/misses', () => {
    const panelMatrix = mat4.identity(mat4.create());
    // Place 1.2m x 0.8m panel at (0, 1.5, -2.0) facing +Z
    panelMatrix[12] = 0;
    panelMatrix[13] = 1.5;
    panelMatrix[14] = -2.0;

    // Dead-center ray from (0, 1.5, 0) along -Z
    const centerHit = intersectRayXrUiPanel(
      { origin: [0, 1.5, 0], direction: [0, 0, -1] },
      {
        worldMatrix: panelMatrix,
        widthMeters: 1.2,
        heightMeters: 0.8,
        pixelWidth: 1200,
        pixelHeight: 800,
      },
    );
    expect(centerHit).not.toBeNull();
    expect(centerHit?.distance).toBeCloseTo(2.0, 5);
    expect(centerHit?.logicalX).toBeCloseTo(600, 3);
    expect(centerHit?.logicalY).toBeCloseTo(400, 3);

    // Top-left quadrant ray (+0.3m left -> -0.3x, +0.2m up -> 1.7y) -> u=0.25, v=0.25 -> (300, 200)
    const tlHit = intersectRayXrUiPanel(
      { origin: [-0.3, 1.7, 0], direction: [0, 0, -1] },
      {
        worldMatrix: panelMatrix,
        widthMeters: 1.2,
        heightMeters: 0.8,
        pixelWidth: 1200,
        pixelHeight: 800,
      },
    );
    expect(tlHit?.logicalX).toBeCloseTo(300, 3);
    expect(tlHit?.logicalY).toBeCloseTo(200, 3);

    // Outside panel bounds -> null
    const miss = intersectRayXrUiPanel(
      { origin: [0.8, 1.5, 0], direction: [0, 0, -1] },
      {
        worldMatrix: panelMatrix,
        widthMeters: 1.2,
        heightMeters: 0.8,
        pixelWidth: 1200,
        pixelHeight: 800,
      },
    );
    expect(miss).toBeNull();

    // Backface ray from behind panel (-Z -> +Z) rejected when doubleSided is false
    const backface = intersectRayXrUiPanel(
      { origin: [0, 1.5, -3], direction: [0, 0, 1] },
      {
        worldMatrix: panelMatrix,
        widthMeters: 1.2,
        heightMeters: 0.8,
        pixelWidth: 1200,
        pixelHeight: 800,
      },
    );
    expect(backface).toBeNull();
  });

  it('NativeXrTransport bridges Layer 1 C-ABI polling, FXS1 submit, UI layers, and structured errors', () => {
    const unavailable = createNativeXrTransport({});
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(unavailable.error.code).toBe('xr-runtime-unavailable');
    }

    const backing = new MockXrTransport();
    const scratch = new Uint8Array(FXR1_TOTAL_BYTES);
    let activeSession = 0n;
    let nextLayer = 10n;
    const submittedSizes: number[] = [];

    const stubHost: ForgeaxNativeXrHost = {
      xrProbeCapabilitiesJson: () =>
        JSON.stringify({
          multiview: true,
          foveation: false,
          handTracking: true,
          depthLayer: true,
          passthrough: false,
          bodyTracking: false,
          maxLayerCount: 4,
          supportedReferenceSpaces: ['local', 'local-floor'],
        }),
      xrSessionCreate: (cfg) => {
        if (cfg.includes('"openxr"')) {
          throw new Error('xr-runtime-unavailable: no loader');
        }
        activeSession = 77n;
        return activeSession;
      },
      xrSessionDispose: (s) => {
        expect(s).toBe(77n);
        activeSession = 0n;
      },
      xrWaitAndPollFrameFxr1: () => {
        const res = backing.pollFrame(scratch);
        expect(res.ok).toBe(true);
        return scratch.slice();
      },
      xrSubmitFrameFxs1: (_s, bytes) => {
        submittedSizes.push(bytes.byteLength);
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const token = dv.getBigUint64(8, true);
        if (token !== 1n) {
          throw new Error('xr-frame-token-mismatch: wrong token');
        }
        return 1;
      },
      xrSetReferenceSpace: () => 1,
      xrSetPassthrough: () => {
        throw new Error('xr-feature-not-enabled: passthrough disabled');
      },
      xrTriggerHaptics: () => 1,
      xrUiLayerCreate: () => nextLayer++,
      xrUiLayerDestroy: () => {},
    };

    const openxrAttempt = createNativeXrTransport(stubHost, { mode: 'openxr' });
    expect(openxrAttempt.ok).toBe(false);
    if (!openxrAttempt.ok) {
      expect(openxrAttempt.error.code).toBe('xr-runtime-unavailable');
    }

    const simRes = createNativeXrTransport(stubHost, { mode: 'simulated' });
    expect(simRes.ok).toBe(true);
    if (!simRes.ok) return;
    const transport = simRes.value;
    expect(transport.capabilities.maxLayerCount).toBe(4);

    const frameBuf = new Uint8Array(FXR1_TOTAL_BYTES);
    const polled = transport.pollFrame(frameBuf);
    expect(polled.ok).toBe(true);
    const decoded = createFxr1FrameState();
    expect(decodeFxr1Frame(frameBuf, decoded).ok).toBe(true);
    expect(decoded.frameToken).toBe(1n);

    const layerRes = transport.createUiLayer(1024, 512);
    expect(layerRes.ok).toBe(true);

    const badSubmit = transport.submitFrame({
      frameToken: 99n,
      submitDepth: true,
      alphaBlend: false,
      uiLayers: [],
    });
    expect(badSubmit.ok).toBe(false);
    if (!badSubmit.ok) {
      expect(badSubmit.error.code).toBe('xr-frame-token-mismatch');
    }

    const goodSubmit = transport.submitFrame({
      frameToken: 1n,
      submitDepth: true,
      alphaBlend: false,
      uiLayers: [],
    });
    expect(goodSubmit.ok).toBe(true);
    expect(submittedSizes.length).toBe(2);

    const pt = transport.setPassthrough(true);
    expect(pt.ok).toBe(false);
    if (!pt.ok) {
      expect(pt.error.code).toBe('xr-feature-not-enabled');
    }

    transport.dispose();
    expect(activeSession).toBe(0n);
    const postDispose = transport.pollFrame(frameBuf);
    expect(postDispose.ok).toBe(false);
    if (!postDispose.ok) {
      expect(postDispose.error.code).toBe('xr-session-lost');
    }
  });

  it('refuses to substitute stale or single-eye views when a stereo eye is missing or invalid', () => {
    const world = new World();
    world.components.register(Transform).unwrap();
    world.components.register(GlobalTransform).unwrap();
    world.components.register(XrOrigin).unwrap();
    const origin = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, -2] } },
        { component: GlobalTransform, data: {} },
        { component: XrOrigin, data: { trackingScale: 1 } },
      )
      .unwrap();
    propagateTransforms(world);

    const frame = createFxr1FrameState();
    frame.viewsValid = true;
    frame.viewCount = 2;
    frame.views[0].pose.pos.set([-0.032, 1.6, 0]);
    frame.views[1].pose.pos.set([0.032, 1.6, 0]);

    const pair = createXrStereoCameraPair();
    expect(syncXrStereoCameras(world, origin, frame, pair)).toBe(true);
    expect(pair.left.worldPos[0]).toBeCloseTo(0.968, 4);
    expect(pair.right.worldPos[0]).toBeCloseTo(1.032, 4);

    // Missing second eye (viewCount = 1) must fail cleanly without mutating or duplicating eyes.
    frame.viewCount = 1;
    frame.views[0].pose.pos.set([9, 9, 9]);
    expect(syncXrStereoCameras(world, origin, frame, pair)).toBe(false);
    expect(pair.left.worldPos[0]).toBeCloseTo(0.968, 4);
    expect(pair.right.worldPos[0]).toBeCloseTo(1.032, 4);

    // Invalid frustum on right eye must fail cleanly without substituting left eye.
    frame.viewCount = 2;
    frame.views[1].tanLeft = 0.5;
    frame.views[1].tanRight = -0.5;
    expect(syncXrStereoCameras(world, origin, frame, pair)).toBe(false);
    expect(pair.left.worldPos[0]).toBeCloseTo(0.968, 4);
  });

  it('clears viewsValid on session exit and evaluates raw 26-joint hand tracking without grab policy', () => {
    const transport = new MockXrTransport();
    const world = new World();
    createXrPlugin(transport).install(world);
    world.update(1 / 90).unwrap();

    const frame = world.getResource(XR_FRAME_RESOURCE_KEY);
    expect(frame.viewsValid).toBe(true);
    expect(frame.viewCount).toBe(2);

    transport.nextFrame.sessionState = 'stopping';
    world.update(1 / 90).unwrap();
    expect(frame.shouldRender).toBe(false);
    expect(frame.viewsValid).toBe(false);
    expect(frame.viewCount).toBe(0);

    const joints = new Float32Array(XR_HAND_JOINT_COUNT * 8);
    setFxr1HandJoint(joints, XrHandJointIndex.thumbTip, [0.1, 1.2, -0.4]);
    setFxr1HandJoint(joints, XrHandJointIndex.indexTip, [0.115, 1.2, -0.4]);
    const pinched = evaluateHandPinch(joints, true, false);
    expect(pinched.tracked).toBe(true);
    expect(pinched.pinching).toBe(true);
    expect(pinched.distanceMeters).toBeCloseTo(0.015, 4);

    setFxr1HandJoint(joints, XrHandJointIndex.indexTip, [0.18, 1.2, -0.4]);
    const released = evaluateHandPinch(joints, true, true);
    expect(released.pinching).toBe(false);
  });
});
