import { AudioListener, AudioSource, AudioSpatialModelValue } from '@forgeax/engine-audio';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { type Mat4, mat4 } from '@forgeax/engine-math';
import {
  Collider,
  ColliderShapeValue,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import { asymmetricPerspectiveReverseZ, XR_MOBILE_FORWARD_PROFILE } from '@forgeax/engine-render';
import { ChildOf, GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  computeIso9241Throughput,
  createXrPlugin,
  createXrStereoCameraPair,
  type FittsLawTrial,
  type Fxr1FrameState,
  type Iso9241Summary,
  stepXrGrabInteraction,
  stepXrHandPinchGrab,
  stepXrUiPointerRouting,
  syncXrStereoCameras,
  XR_FRAME_RESOURCE_KEY,
  XR_SESSION_RESOURCE_KEY,
  XrController,
  XrGrabbable,
  XrGrabTracker,
  XrHandPinchTracker,
  XrHandValue,
  XrHead,
  XrOrigin,
  XrPoseSpaceValue,
  type XrSessionResource,
  XrSpatialMesh,
  XrSpatialSurfaceKindValue,
  type XrStereoCameraPairMutable,
  type XrTransport,
  XrUiPaintScheduler,
  XrUiPanel,
  XrUiPanelModeValue,
  type XrUiPointerEvent,
  XrUiPointerTracker,
} from '@forgeax/engine-xr';

export type XrLabSceneId =
  | 'calibration-room'
  | 'virtual-pit'
  | 'fitts-law-ui'
  | 'workbench-3dui'
  | 'hand-hrtf-multiview'
  | 'mr-passthrough-table';

export interface XrLabRig {
  readonly world: World;
  readonly renderProfile: typeof XR_MOBILE_FORWARD_PROFILE;
  readonly origin: EntityHandle;
  readonly head: EntityHandle;
  readonly leftController: EntityHandle;
  readonly rightController: EntityHandle;
  readonly grabTracker: XrGrabTracker;
  readonly handGrabTracker: XrGrabTracker;
  readonly handPinchTracker: XrHandPinchTracker;
  readonly uiPointerTracker: XrUiPointerTracker;
  readonly uiPaintScheduler: XrUiPaintScheduler;
  readonly stereoCameras: XrStereoCameraPairMutable;
}

export interface HandHrtfMultiviewEntities {
  readonly pinchBlock: EntityHandle;
  readonly orbitingAudioOrb: EntityHandle;
  readonly hudPanel: EntityHandle;
}

export interface MrPassthroughTableEntities {
  readonly realWorldTableSurface: EntityHandle;
  readonly virtualDropBlock: EntityHandle;
}

export interface VirtualPitEntities {
  readonly upperLedge: EntityHandle;
  readonly woodenPlank: EntityHandle;
  readonly pitFloor: EntityHandle;
  readonly edgeDropSphere: EntityHandle;
  readonly plankBlock: EntityHandle;
}

export interface FittsLawUiEntities {
  readonly quadAcuityPanel: EntityHandle;
  readonly worldMeshAcuityPanel: EntityHandle;
  readonly ringTargets: readonly EntityHandle[];
  readonly targetPositions: readonly (readonly [number, number, number])[];
  readonly targetDiameterMeters: number;
}

export interface Workbench3duiEntities {
  readonly table: EntityHandle;
  readonly grabbableBlocks: readonly EntityHandle[];
  readonly controlPanel: EntityHandle;
}

/**
 * Creates a vendor-neutral ForgeaX XR ECS world configured with `XR_MOBILE_FORWARD_PROFILE`,
 * `createXrPlugin`, physics components, and the canonical `XrOrigin -> ChildOf -> (XrHead, XrController[2])`
 * tracking rig.
 */
export function createXrLabRig(transport: XrTransport): XrLabRig {
  const world = new World();
  world.components.register(Transform).unwrap();
  world.components.register(GlobalTransform).unwrap();
  world.components.register(ChildOf).unwrap();
  world.components.register(XrOrigin).unwrap();
  world.components.register(XrHead).unwrap();
  world.components.register(XrController).unwrap();
  world.components.register(XrUiPanel).unwrap();
  world.components.register(XrGrabbable).unwrap();
  world.components.register(XrSpatialMesh).unwrap();
  world.components.register(AudioSource).unwrap();
  world.components.register(AudioListener).unwrap();
  registerPhysicsComponents(world);

  createXrPlugin(transport).install(world);

  const origin = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: GlobalTransform, data: {} },
      { component: XrOrigin, data: { trackingScale: 1.0 } },
    )
    .unwrap();

  const head = world
    .spawn(
      { component: Transform, data: { pos: [0, 1.6, 0] } },
      { component: GlobalTransform, data: {} },
      { component: ChildOf, data: { parent: origin } },
      { component: XrHead, data: { active: true } },
      { component: AudioListener, data: {} },
    )
    .unwrap();

  const leftController = world
    .spawn(
      { component: Transform, data: { pos: [-0.25, 1.2, -0.35] } },
      { component: GlobalTransform, data: {} },
      { component: ChildOf, data: { parent: origin } },
      {
        component: XrController,
        data: { hand: XrHandValue.left, poseSpace: XrPoseSpaceValue.grip },
      },
    )
    .unwrap();

  const rightController = world
    .spawn(
      { component: Transform, data: { pos: [0.25, 1.2, -0.35] } },
      { component: GlobalTransform, data: {} },
      { component: ChildOf, data: { parent: origin } },
      {
        component: XrController,
        data: { hand: XrHandValue.right, poseSpace: XrPoseSpaceValue.aim },
      },
    )
    .unwrap();

  return {
    world,
    renderProfile: XR_MOBILE_FORWARD_PROFILE,
    origin,
    head,
    leftController,
    rightController,
    grabTracker: new XrGrabTracker(),
    handGrabTracker: new XrGrabTracker(),
    handPinchTracker: new XrHandPinchTracker(),
    uiPointerTracker: new XrUiPointerTracker(),
    uiPaintScheduler: new XrUiPaintScheduler(),
    stereoCameras: createXrStereoCameraPair(),
  };
}

/**
 * Computes both per-eye asymmetric Reverse-Z projection matrices directly from the
 * active `FXR1` stereo eye frustum tangents.
 */
export function computeEyeProjectionMatrices(
  frame: Fxr1FrameState,
  near = 0.05,
  far = 100.0,
): [Mat4, Mat4] {
  const left = mat4.create();
  const right = mat4.create();
  asymmetricPerspectiveReverseZ(left, frame.views[0], near, far);
  asymmetricPerspectiveReverseZ(right, frame.views[1], near, far);
  return [left, right];
}

/**
 * Scene 1: UNC Virtual Pit (Meehan et al., SIGGRAPH 2002).
 * 1:1 physical-scale 10m pit shaft (`y = -10m`), upper ledge (`y = 0m`),
 * narrow wooden plank (`0.30m x 3.2m`), and dynamic test objects for Rapier3D drop verification.
 */
export function spawnVirtualPitScene(world: World): VirtualPitEntities {
  const upperLedge = world
    .spawn(
      { component: Transform, data: { pos: [0, -0.25, 1.2] } },
      { component: GlobalTransform, data: {} },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [2.2, 0.25, 1.2] },
      },
    )
    .unwrap();

  const woodenPlank = world
    .spawn(
      { component: Transform, data: { pos: [0, -0.04, -1.6] } },
      { component: GlobalTransform, data: {} },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.15, 0.04, 1.6] },
      },
    )
    .unwrap();

  const pitFloor = world
    .spawn(
      { component: Transform, data: { pos: [0, -10.5, -2.0] } },
      { component: GlobalTransform, data: {} },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      {
        component: Collider,
        data: {
          shape: ColliderShapeValue.cuboid,
          halfExtents: [4.0, 0.5, 4.0],
          restitution: 0.35,
        },
      },
    )
    .unwrap();

  // Dynamic calibration sphere positioned just past the plank edge (x=0.35m) to fall into the 10m pit.
  const edgeDropSphere = world
    .spawn(
      { component: Transform, data: { pos: [0.35, 0.4, -2.2] } },
      { component: GlobalTransform, data: {} },
      { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1.0 } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.sphere, radius: 0.12, restitution: 0.35 },
      },
      { component: XrGrabbable, data: { grabRadius: 0.22, throwVelocityScale: 1.2 } },
    )
    .unwrap();

  // Grabbable block resting on the wooden plank (y=0.10m).
  const plankBlock = world
    .spawn(
      { component: Transform, data: { pos: [0, 0.1, -1.0] } },
      { component: GlobalTransform, data: {} },
      { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 0.6 } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.08, 0.08, 0.08] },
      },
      { component: XrGrabbable, data: { grabRadius: 0.22, throwVelocityScale: 1.2 } },
    )
    .unwrap();

  return { upperLedge, woodenPlank, pitFloor, edgeDropSphere, plankBlock };
}

/**
 * Scene 2: ISO 9241-9 3D Fitts' Law 9-target ring + side-by-side spatial UI
 * visual acuity comparison (`compositor-quad` vs `world-mesh`).
 */
export function spawnFittsLawUiScene(world: World): FittsLawUiEntities {
  // Left board: OpenXR XrCompositionLayerQuad crisp spatial UI surface (1280x800)
  const quadAcuityPanel = world
    .spawn(
      { component: Transform, data: { pos: [-0.75, 1.45, -1.8] } },
      { component: GlobalTransform, data: {} },
      {
        component: XrUiPanel,
        data: {
          widthMeters: 1.2,
          heightMeters: 0.75,
          pixelWidth: 1280,
          pixelHeight: 800,
          mode: XrUiPanelModeValue['compositor-quad'],
          interactive: true,
          visible: true,
          layerHandle: 1,
        },
      },
    )
    .unwrap();

  // Right board: World-space textured mesh baseline for side-by-side readability inspection
  const worldMeshAcuityPanel = world
    .spawn(
      { component: Transform, data: { pos: [0.75, 1.45, -1.8] } },
      { component: GlobalTransform, data: {} },
      {
        component: XrUiPanel,
        data: {
          widthMeters: 1.2,
          heightMeters: 0.75,
          pixelWidth: 1280,
          pixelHeight: 800,
          mode: XrUiPanelModeValue['world-mesh'],
          interactive: true,
          visible: true,
          layerHandle: 0,
        },
      },
    )
    .unwrap();

  const targetCount = 9;
  const ringRadius = 0.45;
  const targetDiameterMeters = 0.1;
  const ringTargets: EntityHandle[] = [];
  const targetPositions: [number, number, number][] = [];
  for (let i = 0; i < targetCount; i++) {
    const angle = (i / targetCount) * Math.PI * 2;
    const pos: [number, number, number] = [
      Math.cos(angle) * ringRadius,
      1.45 + Math.sin(angle) * ringRadius,
      -1.5,
    ];
    targetPositions.push(pos);
    const target = world
      .spawn({ component: Transform, data: { pos } }, { component: GlobalTransform, data: {} })
      .unwrap();
    ringTargets.push(target);
  }

  return {
    quadAcuityPanel,
    worldMeshAcuityPanel,
    ringTargets,
    targetPositions,
    targetDiameterMeters,
  };
}

/**
 * Scene 3: Bowman 3DUI / First Steps physics workbench (table, grabbable blocks,
 * and floating spatial control panel).
 */
export function spawnWorkbench3duiScene(world: World): Workbench3duiEntities {
  const table = world
    .spawn(
      { component: Transform, data: { pos: [0, 0.8, -0.75] } },
      { component: GlobalTransform, data: {} },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.7, 0.05, 0.4] },
      },
    )
    .unwrap();

  const blockPositions: readonly (readonly [number, number, number])[] = [
    [-0.25, 0.92, -0.65],
    [0.0, 0.92, -0.65],
    [0.25, 0.92, -0.65],
  ];
  const grabbableBlocks: EntityHandle[] = [];
  for (const pos of blockPositions) {
    grabbableBlocks.push(
      world
        .spawn(
          { component: Transform, data: { pos: [pos[0], pos[1], pos[2]] } },
          { component: GlobalTransform, data: {} },
          { component: XrGrabbable, data: { grabRadius: 0.2, throwVelocityScale: 1.2 } },
        )
        .unwrap(),
    );
  }

  const controlPanel = world
    .spawn(
      { component: Transform, data: { pos: [0, 1.5, -1.6] } },
      { component: GlobalTransform, data: {} },
      {
        component: XrUiPanel,
        data: {
          widthMeters: 1.0,
          heightMeters: 0.6,
          pixelWidth: 1000,
          pixelHeight: 600,
          mode: XrUiPanelModeValue['compositor-quad'],
          interactive: true,
          visible: true,
          layerHandle: 2,
        },
      },
    )
    .unwrap();

  return { table, grabbableBlocks, controlPanel };
}

/**
 * Scene 4 (Phase 2): 26-joint Hand Pinch Grab + Orbiting HRTF Spatial Audio Orb
 * + Compositor Quad HUD with dirty-only zero-reraster budget.
 */
export function spawnHandHrtfMultiviewScene(world: World): HandHrtfMultiviewEntities {
  const pinchBlock = world
    .spawn(
      { component: Transform, data: { pos: [0.15, 1.25, -0.45] } },
      { component: GlobalTransform, data: {} },
      { component: XrGrabbable, data: { grabRadius: 0.14, throwVelocityScale: 1.1 } },
    )
    .unwrap();

  const orbitingAudioOrb = world
    .spawn(
      { component: Transform, data: { pos: [1.5, 1.6, 0.0] } },
      { component: GlobalTransform, data: {} },
      {
        component: AudioSource,
        data: {
          playing: true,
          loop: true,
          spatialBlend: 1.0,
          spatialModel: AudioSpatialModelValue.hrtf,
          bus: 'sfx',
        },
      },
    )
    .unwrap();

  const hudPanel = world
    .spawn(
      { component: Transform, data: { pos: [0.0, 1.65, -1.8] } },
      { component: GlobalTransform, data: {} },
      {
        component: XrUiPanel,
        data: {
          widthMeters: 0.9,
          heightMeters: 0.45,
          pixelWidth: 960,
          pixelHeight: 480,
          mode: XrUiPanelModeValue['compositor-quad'],
          interactive: true,
          visible: true,
          layerHandle: 3,
        },
      },
    )
    .unwrap();

  return { pinchBlock, orbitingAudioOrb, hudPanel };
}

/**
 * Scene 5 (Phase 3): MR Passthrough Alpha + Reconstructed Real-World Spatial Mesh Table
 * backed by a static Rapier3D collider catching a falling virtual dynamic cube.
 */
export function spawnMrPassthroughTableScene(world: World): MrPassthroughTableEntities {
  const realWorldTableSurface = world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0.0, 0.72, -0.8]) } },
      { component: GlobalTransform, data: {} },
      {
        component: XrSpatialMesh,
        data: { surfaceKind: XrSpatialSurfaceKindValue.table, meshVersion: 1 },
      },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      {
        component: Collider,
        data: {
          shape: ColliderShapeValue.cuboid,
          halfExtents: [0.65, 0.03, 0.4],
          restitution: 0.2,
        },
      },
    )
    .unwrap();

  const virtualDropBlock = world
    .spawn(
      { component: Transform, data: { pos: [0.0, 1.45, -0.8] } },
      { component: GlobalTransform, data: {} },
      { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 0.5 } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.08, 0.08, 0.08] },
      },
      { component: XrGrabbable, data: { grabRadius: 0.2, throwVelocityScale: 1.15 } },
    )
    .unwrap();

  return { realWorldTableSurface, virtualDropBlock };
}

/**
 * Steps one full XR Lab tick: `Update` (XR poll + hierarchy sync) -> `propagateTransforms`
 * -> direct grab/throw & 26-joint hand pinch -> stereo camera sync -> spatial UI ray routing.
 */
export function stepXrLabFrame(
  rig: XrLabRig,
  dtSeconds = 1 / 90,
): {
  readonly frame: Fxr1FrameState;
  readonly session: XrSessionResource;
  readonly uiEvents: readonly XrUiPointerEvent[];
  readonly grabEvents: ReturnType<typeof stepXrGrabInteraction>;
  readonly handPinchEvents: ReturnType<typeof stepXrHandPinchGrab>;
} {
  rig.world.update(dtSeconds).unwrap();
  propagateTransforms(rig.world);
  const frame = rig.world.getResource(XR_FRAME_RESOURCE_KEY);
  const session = rig.world.getResource(XR_SESSION_RESOURCE_KEY);
  const grabEvents = stepXrGrabInteraction(rig.world, frame, rig.grabTracker, dtSeconds, session);
  const handPinchEvents = stepXrHandPinchGrab(
    rig.world,
    rig.origin,
    frame,
    rig.handPinchTracker,
    rig.handGrabTracker,
    dtSeconds,
  );
  propagateTransforms(rig.world);
  syncXrStereoCameras(rig.world, rig.origin, frame, rig.stereoCameras);
  const uiEvents = stepXrUiPointerRouting(rig.world, frame, rig.uiPointerTracker);
  return { frame, session, uiEvents, grabEvents, handPinchEvents };
}

export function evaluateFittsLawRingTrials(
  scene: FittsLawUiEntities,
  movementTimesSeconds: readonly number[],
): Iso9241Summary {
  const count = scene.targetPositions.length;
  const trials: FittsLawTrial[] = [];
  let prevIdx = 0;
  for (let i = 0; i < movementTimesSeconds.length; i++) {
    // ISO 9241-9 opposite-side stepping across the circular target ring
    const nextIdx = (prevIdx + Math.floor(count / 2)) % count;
    const p0 = scene.targetPositions[prevIdx] ?? [0, 0, 0];
    const p1 = scene.targetPositions[nextIdx] ?? [0, 0, 0];
    const dist = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
    trials.push({
      amplitudeMeters: dist,
      targetWidthMeters: scene.targetDiameterMeters,
      movementTimeSeconds: movementTimesSeconds[i] ?? 0.5,
      hit: true,
    });
    prevIdx = nextIdx;
  }
  return computeIso9241Throughput(trials);
}
