import type {} from '@forgeax/engine/app';
import type { GameHost, GameProjectionValue } from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import {
  defineResource,
  defineSystem,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  type Query,
  type ScheduleToken,
  type System,
  type SystemOrderReference,
  Time,
  Update,
  type World,
} from '@forgeax/engine/ecs';
import {
  GAMEPAD_FEEDBACK_KEY,
  INPUT_SNAPSHOT_RESOURCE_KEY,
  InputFrameStartScan,
  type InputSnapshot,
} from '@forgeax/engine/input';
import { vec3 } from '@forgeax/engine/math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  PhysicsSimulation,
  PhysicsSync,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  Camera,
} from '@forgeax/engine/render';
import { Name, PropagateTransforms, setTransformLookAt, Transform } from '@forgeax/engine/scene';
import { Skin } from '@forgeax/engine/geometry/skinning';
import {HunterVisual} from './hunter-visual.ts';
import {retargetHunter, type HunterPose} from '../rig/hunter-pose.ts';
import {
  type CameraEnvRaycastFn,
  type LockOnCandidate,
  type LockOnLosFn,
  type LockOnStepInput,
  type LockToggleResult,
  projectWorldToNdcInto,
  SoulsCameraSolver,
  type SoulsCameraStepInput,
  SoulsLockOnSolver,
} from '../camera/index.ts';
import type { LockCycleResult } from '../camera/lockon-solver.ts';
import {
  type ActiveInputDevice,
  type DamageRequest,
  type DamageResult,
  type HurtboxCapsuleData,
  type LockableTargetData,
  type PlayerAudioEvent,
  type PlayerHudSnapshot,
  type PlayerHudStateMessage,
  type PlayerTelemetrySnapshot,
  type PlayerVfxEvent,
  SOULS_HUD_STATE_CHANNEL,
} from '../contracts/combat-contract.ts';
import {
  type ResolvedHostAdapter,
  resolveHostAdapterDefaults,
  type SoulsPlayerHostAdapter,
} from '../contracts/host-adapter.ts';
import { degToRad, type Vec3 } from '../contracts/package-guids.ts';
import { PLAYER_CAPSULE_CONTRACT } from '../contracts/rig-contract.ts';
import {
  BladeHitboxSweeper,
  FIXED_DT,
  type FsmStepContext,
  GamepadHapticsDriver,
  type GamepadHapticKind,
  GamepadInputAdapter,
  PAD_ACTION,
  PlayerCombatFsm,
  type RawPlayerInput,
  shortestAngleDeltaRad,
} from '../core/index.ts';
import {
  type AnimBlenderUpdateInput,
  type EvaluatedSkeletonPose,
  PLAYER_ACTION_CLIPS,
  SoulsAnimBlender,
} from '../rig/index.ts';
import {
  createWebAudioSoulsSynth,
  type WebAudioSoulsSynth,
} from '../vfx/index.ts';
import { PracticeDummyController } from './practice-dummy.ts';
import type { BladeHitResult } from '../core/blade-hitbox.ts';
import type { ActiveAttackStats } from '../core/state-machine.ts';
import { createDefaultPlayerHudSnapshot } from '../hud/hud-state.ts';

/** EngineContextServices key provided by `createSoulsPlayerPlugin`. */
export const SOULS_PLAYER_SERVICE_KEY = 'soulsPlayer' as const;

/** World resource exposing the live `SoulsPlayerRuntimeController`. */
export const SoulsPlayerControllerResource = defineResource<SoulsPlayerRuntimeController>(
  'souls-greatsword-player/controller',
);

/** Cross-bundle symbol matching the optional combat VFX service plugin. */
const VFX_SERVICE_GLOBAL_SYMBOL = Symbol.for('souls-greatsword-player/vfx-service');

/** Structural bridge to the optional `soulsPlayerVfx` Cordis service (zero cross-root imports). */
export interface SoulsPlayerVfxBridge {
  beginSlash(charged?: boolean): void;
  endSlash(): void;
  pushRibbonSample(bladeBase: Vec3, bladeTip: Vec3, charged?: boolean): void;
  emitVfxEvent(event: PlayerVfxEvent): number;
  enqueueAudioEvent(event: PlayerAudioEvent): boolean;
  unlockWebAudio(): boolean;
}

/** Optional external hurtbox damage handler registered alongside `HurtboxCapsuleData`. */
export type DamageReceiverFn = (req: DamageRequest) => DamageResult;

/** Deterministic synthetic input override for headless verification or scripted playthroughs. */
export interface SyntheticPlayerInput extends Partial<RawPlayerInput> {
  readonly mouseDeltaX?: number;
  readonly mouseDeltaY?: number;
  readonly wheelDelta?: number;
  readonly pointerLocked?: boolean;
  readonly lockTogglePulse?: boolean;
  readonly lockCyclePulse?: boolean;
  readonly dummyTogglePulse?: boolean;
  readonly dummyAttackTogglePulse?: boolean;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    soulsPlayer: SoulsPlayerRuntimeController;
  }
}

const GRAVITY_MPS2 = 18.0;
const GROUNDED_STICK_VEL_Y = -0.5;
const TERMINAL_FALL_VEL_Y = -28.0;
const PLAYER_HIDE_OPACITY_THRESHOLD = 0.25;
const KBM_BUTTON = {
  forward: 1,
  backward: 1 << 1,
  left: 1 << 2,
  right: 1 << 3,
  walk: 1 << 4,
  roll: 1 << 5,
  shift: 1 << 6,
  heavy: 1 << 7,
  estus: 1 << 8,
  primary: 1 << 9,
  guard: 1 << 10,
} as const;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type CandidateBuffer = Mutable<LockOnCandidate> & { worldPos: [number, number, number] };
type HudBuffer = Mutable<Omit<PlayerHudSnapshot, 'lockOn' | 'dummy'>> & {
  lockOn: Mutable<PlayerHudSnapshot['lockOn']>;
  dummy: Mutable<PlayerHudSnapshot['dummy']>;
};

function packCollisionGroups(membership: number, filter: number): number {
  return (((membership & 0xffff) << 16) | (filter & 0xffff)) >>> 0;
}

function keyDown(snap: InputSnapshot, code: string, keyLower: string, keyUpper: string): boolean {
  return (
    snap.keyboard.downCode(code) ||
    snap.keyboard.down(keyLower) ||
    snap.keyboard.down(keyUpper)
  );
}

function keyJustPressed(snap: InputSnapshot, code: string, keyLower: string, keyUpper: string): boolean {
  return (
    snap.keyboard.justPressedCode(code) ||
    snap.keyboard.justPressed(keyLower) ||
    snap.keyboard.justPressed(keyUpper)
  );
}

function addOrderedSystem(
  world: World,
  schedule: ScheduleToken,
  config: {
    readonly name: string;
    readonly requiredAfter?: readonly SystemOrderReference[];
    readonly requiredBefore?: readonly SystemOrderReference[];
    readonly optionalAfter?: readonly SystemOrderReference[];
    readonly optionalBefore?: readonly SystemOrderReference[];
    readonly fn: (w: World) => void;
  },
): System<readonly []> {
  const fullAfter = [...(config.requiredAfter ?? []), ...(config.optionalAfter ?? [])];
  const fullBefore = [...(config.requiredBefore ?? []), ...(config.optionalBefore ?? [])];

  const fullSys = defineSystem({
    name: config.name,
    queries: [],
    ...(fullAfter.length > 0 ? { after: fullAfter } : {}),
    ...(fullBefore.length > 0 ? { before: fullBefore } : {}),
    fn: config.fn,
  });

  const firstTry = world.addSystem(schedule, fullSys);
  if (firstTry.ok) {
    return fullSys;
  }

  // Fallback for headless worlds where optional engine system sets (e.g. PhysicsSync) are absent.
  const fallbackSys = defineSystem({
    name: config.name,
    queries: [],
    ...(config.requiredAfter && config.requiredAfter.length > 0
      ? { after: [...config.requiredAfter] }
      : {}),
    ...(config.requiredBefore && config.requiredBefore.length > 0
      ? { before: [...config.requiredBefore] }
      : {}),
    fn: config.fn,
  });
  world.addSystem(schedule, fallbackSys).unwrap();
  return fallbackSys;
}

function resolveVfxBridge(ctxVfx?: unknown): SoulsPlayerVfxBridge | undefined {
  if (ctxVfx && typeof ctxVfx === 'object' && 'pushRibbonSample' in ctxVfx) {
    return ctxVfx as SoulsPlayerVfxBridge;
  }
  const fromGlobal = (globalThis as Record<symbol, unknown>)[VFX_SERVICE_GLOBAL_SYMBOL];
  if (fromGlobal && typeof fromGlobal === 'object' && 'pushRibbonSample' in fromGlobal) {
    return fromGlobal as SoulsPlayerVfxBridge;
  }
  return undefined;
}

function toProjectionValue(telemetry: PlayerTelemetrySnapshot): GameProjectionValue {
  return {
    active: telemetry.active,
    pos: [telemetry.pos[0], telemetry.pos[1], telemetry.pos[2]],
    yawRad: telemetry.yawRad,
    grounded: telemetry.grounded,
    actionState: telemetry.actionState,
    stateFrame: telemetry.stateFrame,
    iFramesActive: telemetry.iFramesActive,
    hyperArmorActive: telemetry.hyperArmorActive,
    hitstopRemainingSec: telemetry.hitstopRemainingSec,
    hp: telemetry.hp,
    maxHp: telemetry.maxHp,
    stamina: telemetry.stamina,
    maxStamina: telemetry.maxStamina,
    exhausted: telemetry.exhausted,
    estusCount: telemetry.estusCount,
    hunter: { ...telemetry.hunter },
    camera: {
      pos: [telemetry.camera.pos[0], telemetry.camera.pos[1], telemetry.camera.pos[2]],
      target: [telemetry.camera.target[0], telemetry.camera.target[1], telemetry.camera.target[2]],
      yawRad: telemetry.camera.yawRad,
      pitchRad: telemetry.camera.pitchRad,
      armLength: telemetry.camera.armLength,
      occluded: telemetry.camera.occluded,
      recentering: telemetry.camera.recentering,
      playerOpacity: telemetry.camera.playerOpacity,
    },
    lockOn: {
      active: telemetry.lockOn.active,
      targetId: telemetry.lockOn.targetId,
      socketId: telemetry.lockOn.socketId,
      distanceM: telemetry.lockOn.distanceM,
      losBlockedSec: telemetry.lockOn.losBlockedSec,
    },
    dummy: {
      enabled: telemetry.dummy.enabled,
      attacking: telemetry.dummy.attacking,
      hp: telemetry.dummy.hp,
      maxHp: telemetry.dummy.maxHp,
    },
  };
}

/**
 * Runtime controller coordinating the Ashen Hunter skin, KCC physics capsule,
 * 60Hz DS3 combat FSM, 4-substep swept blade hitbox, 9-ray camera solver, multi-socket
 * lock-on solver, Practice Dummy, VFX/Audio forwarding, and ShadowRoot HUD snapshots.
 */
export class SoulsPlayerRuntimeController {
  readonly adapter: ResolvedHostAdapter;
  private readonly world: World;
  private readonly assets?: AssetRegistry;
  private readonly gameHost?: GameHost;
  private readonly injectedVfx?: SoulsPlayerVfxBridge;
  private readonly fallbackWebAudio?: WebAudioSoulsSynth;

  private readonly playerEntity: EntityHandle;
  private readonly hunter: HunterVisual;
  private latestHunterPose: HunterPose | null = null;

  private readonly fsm: PlayerCombatFsm;
  private readonly bladeSweeper: BladeHitboxSweeper;
  private readonly cameraSolver: SoulsCameraSolver;
  private readonly lockOnSolver: SoulsLockOnSolver;
  private readonly gamepadAdapter = new GamepadInputAdapter();
  private readonly haptics = new GamepadHapticsDriver();
  private activeInputDevice: ActiveInputDevice = 'kbm';
  private readonly animBlender: SoulsAnimBlender;
  private readonly practiceDummy: PracticeDummyController;

  private readonly externalTargets = new Map<string, LockableTargetData>();
  private readonly externalHurtboxes = new Map<string, HurtboxCapsuleData>();
  private readonly externalDamageReceivers = new Map<string, DamageReceiverFn>();

  private readonly envRayFilterMask: number;
  private readonly excludePlayerRayOpts: { readonly excludeEntities: readonly number[] };

  // Simulation runtime state
  private disposed = false;
  private playModeActive = false;
  private wasPlayModeActive = false;
  private overlayOpen = false;
  private pointerLocked = false;
  private hudPromptHidden = false;
  private lastPointerLockAllowed: boolean | null = null;
  private grounded = true;
  private verticalVelY = 0;
  private prevYawRad = 0;
  private wasBladeAttackActive = false;
  private activeAttackSwingId = -1;
  private simClockSec = 0;
  private cameraAspect = 16 / 9;
  private lastHudPublishedActive: boolean | null = null;
  private forceHudPublish = true;

  private readonly feetPos: [number, number, number];
  private readonly prevFeetPos: [number, number, number];
  private readonly actualVelXZ: [number, number] = [0, 0];
  private readonly bladeBase: [number, number, number] = [0, 1.0, 0];
  private readonly bladeTip: [number, number, number] = [0, 2.3, 0];
  private latestSkeletonPose: EvaluatedSkeletonPose | null = null;

  // Input accumulation state (Update -> FixedUpdate / PostUpdate)
  private syntheticInput: SyntheticPlayerInput | null = null;
  private pendingMouseDxCamera = 0;
  private pendingMouseDyCamera = 0;
  private pendingWheelDelta = 0;
  private pendingGamepadLockSwitch: -1 | 0 | 1 = 0;
  private previousKbmButtons = 0;
  private mouseHeavyChord = false;
  private pendingPadPresses = 0;
  private padControlsAllowed = false;
  private pendingLockToggle = false;
  private pendingLockCycle = false;
  private readonly rawInput: {
    moveRight: number;
    moveForward: number;
    walkHeld: boolean;
    spaceHeld: boolean;
    lmbHeld: boolean;
    rmbHeld: boolean;
    shiftHeld: boolean;
    r2KeyHeld: boolean;
    estusHeld: boolean;
  } = {
    moveRight: 0,
    moveForward: 0,
    walkHeld: false,
    spaceHeld: false,
    lmbHeld: false,
    rmbHeld: false,
    shiftHeld: false,
    r2KeyHeld: false,
    estusHeld: false,
  };

  // Preallocated scratch collections (zero steady-state allocations in hot loops)
  private readonly tapInput = { ...this.rawInput };
  private readonly scratchCandidates: LockOnCandidate[] = [];
  private readonly candidatePool: CandidateBuffer[] = [];
  private candidateCount = 0;
  private readonly scratchHurtboxes: HurtboxCapsuleData[] = [];
  private hurtboxCount = 0;
  private readonly scratchCameraForwardXZ: [number, number] = [0, -1];
  private readonly scratchCameraRightXZ: [number, number] = [1, 0];
  private readonly scratchLockTargetXZ: [number, number] = [0, 0];
  private readonly scratchDesiredDelta = vec3.create();
  private readonly scratchRayOrigin = vec3.create();
  private readonly scratchRayDir = vec3.create();
  private readonly scratchTeleportPos = vec3.create();
  private readonly scratchPosTuple: [number, number, number] = [0, 0, 0];
  private readonly posWrite = { pos: this.scratchPosTuple };
  private readonly fovWrite = { fov: 0 };
  private readonly cameraQuery: Query<readonly [typeof Camera, typeof Transform]>;
  private fallbackCamera?: EntityHandle;
  private readonly findCamera = (row: { readonly entity: EntityHandle }): void => {
    this.fallbackCamera ??= row.entity;
  };
  private readonly lockInput: Mutable<LockOnStepInput>;
  private readonly cameraInput: Mutable<SoulsCameraStepInput>;
  private readonly combatInput: Mutable<FsmStepContext>;
  private readonly animInput: Mutable<AnimBlenderUpdateInput>;
  private focusTargetId: string | null = null;
  private focusSocketId: string | null = null;
  private readonly hudBuffer: HudBuffer = createDefaultPlayerHudSnapshot();
  private readonly hudMessage: PlayerHudStateMessage = {
    channel: SOULS_HUD_STATE_CHANNEL, kind: 'snapshot', state: this.hudBuffer,
  };
  private readonly onDummyDamage = (req: DamageRequest): void => { this.applyIncomingDamage(req); };
  private readonly addHurtbox = (box: HurtboxCapsuleData): void => { this.scratchHurtboxes[this.hurtboxCount++] = box; };
  private readonly scratchNdc = { ndcX: 0, ndcY: 0, depth: 0, visible: false };
  private readonly scratchHitDirXZ: [number, number, number] = [0, 0, -1];
  private readonly scratchVfxEvent: {
    kind: 'hit_sparks';
    worldPos: [number, number, number];
    normal: [number, number, number];
    intensity: number;
    timeSec: number;
  } = {
    kind: 'hit_sparks',
    worldPos: [0, 0, 0],
    normal: [0, 1, 0],
    intensity: 1,
    timeSec: 0,
  };
  private readonly scratchAudioEvent: {
    kind: 'sword_hit_flesh';
    worldPos: [number, number, number];
    intensity: number;
    timeSec: number;
  } = {
    kind: 'sword_hit_flesh',
    worldPos: [0, 0, 0],
    intensity: 1,
    timeSec: 0,
  };

  private readonly raycastEnvFn: CameraEnvRaycastFn;
  private readonly hasLosFn: LockOnLosFn;
  private readonly registeredSystems: { readonly schedule: ScheduleToken; readonly system: System<readonly []> }[] = [];
  private portCleanup?: () => void;
  private projectionCleanup?: () => void;

  constructor(options: {
    readonly world: World;
    readonly adapter: ResolvedHostAdapter;
    readonly assets?: AssetRegistry;
    readonly gameHost?: GameHost;
    readonly vfxService?: SoulsPlayerVfxBridge;
  }) {
    this.world = options.world;
    this.cameraQuery = this.world.query({ read: [Camera, Transform] }).unwrap();
    this.adapter = options.adapter;
    this.assets = options.assets;
    this.gameHost = options.gameHost;
    this.injectedVfx = options.vfxService;

    if (this.adapter.enableWebAudioFallback && !this.injectedVfx) {
      this.fallbackWebAudio = createWebAudioSoulsSynth();
    }

    const spawnPos = this.adapter.spawn.pos;
    const spawnYaw = this.adapter.spawn.yawRad;
    this.feetPos = [spawnPos[0], spawnPos[1], spawnPos[2]];
    this.prevFeetPos = [spawnPos[0], spawnPos[1], spawnPos[2]];
    this.prevYawRad = spawnYaw;

    this.envRayFilterMask = packCollisionGroups(0xffff, this.adapter.collisionMasks.envStaticMask);

    // 1. Spawn Kinematic KCC capsule root entity (`groundY + 0.92m` rest center).
    const playerCollisionGroups = packCollisionGroups(
      this.adapter.collisionMasks.playerBodyMask,
      this.adapter.collisionMasks.envStaticMask | this.adapter.collisionMasks.enemyBodyMask,
    );
    this.playerEntity = this.world
      .spawn(
        { component: Name, data: { value: 'souls-player/root' } },
        {
          component: Transform,
          data: {
            pos: [
              spawnPos[0],
              spawnPos[1] + PLAYER_CAPSULE_CONTRACT.restCenterOffsetYM,
              spawnPos[2],
            ],
            quat: [0, 0, 0, 1],
            scale: [1, 1, 1],
          },
        },
        {
          component: RigidBody,
          data: {
            type: RigidBodyTypeValue.kinematic,
            lockRotation: true,
          },
        },
        {
          component: Collider,
          data: {
            shape: ColliderShapeValue.capsule,
            radius: PLAYER_CAPSULE_CONTRACT.radiusM,
            halfHeight: PLAYER_CAPSULE_CONTRACT.halfHeightM,
            collisionGroups: playerCollisionGroups,
          },
        },
        {
          component: CharacterController,
          data: {
            offset: PLAYER_CAPSULE_CONTRACT.kccOffsetM,
            maxSlopeClimbDeg: PLAYER_CAPSULE_CONTRACT.maxSlopeClimbAngleDeg,
            minSlopeSlideDeg: 35,
            autoStepMaxHeight: PLAYER_CAPSULE_CONTRACT.autostepMaxHeightM,
            autoStepMinWidth: 0.2,
            snapToGroundDist: PLAYER_CAPSULE_CONTRACT.snapToGroundM,
          },
        },
      )
      .unwrap();

    this.excludePlayerRayOpts = { excludeEntities: [this.playerEntity as number] };

    // The four deforming surfaces share the real palette; the rigid sword is attached to the main hand.
    this.hunter = new HunterVisual(this.world, this.assets);

    // 3. Instantiate deterministic pure solvers.
    this.fsm = new PlayerCombatFsm({
      stats: this.adapter.stats,
      initialYawRad: spawnYaw,
      initialWorldPos: spawnPos,
    });
    this.bladeSweeper = new BladeHitboxSweeper();
    this.cameraSolver = new SoulsCameraSolver(
      this.adapter.arenaCameraBounds ? { arenaBounds: this.adapter.arenaCameraBounds } : {},
      spawnPos,
      spawnYaw,
    );
    this.lockOnSolver = new SoulsLockOnSolver();
    this.animBlender = new SoulsAnimBlender();

    // 4. Spawn built-in Practice Dummy controller.
    this.practiceDummy = new PracticeDummyController({
      world: this.world,
      assets: this.assets,
      config: this.adapter.practiceDummy,
      playerSpawnPos: spawnPos,
      enemyBodyMask: this.adapter.collisionMasks.enemyBodyMask,
      envStaticMask: this.adapter.collisionMasks.envStaticMask,
      playerBodyMask: this.adapter.collisionMasks.playerBodyMask,
    });

    // 5. Bind zero-alloc raycast callbacks for camera spring-arm and lock-on LOS.
    this.raycastEnvFn = (origin, dir, maxDist) => {
      if (!this.world.hasResource(PhysicsWorldResource)) return null;
      const pw = this.world.getResource(PhysicsWorldResource);
      this.scratchRayOrigin[0] = origin[0];
      this.scratchRayOrigin[1] = origin[1];
      this.scratchRayOrigin[2] = origin[2];
      this.scratchRayDir[0] = dir[0];
      this.scratchRayDir[1] = dir[1];
      this.scratchRayDir[2] = dir[2];
      const hit = pw.raycast(
        this.scratchRayOrigin,
        this.scratchRayDir,
        maxDist,
        this.envRayFilterMask,
        this.excludePlayerRayOpts,
      );
      return hit ? hit.timeOfImpact : null;
    };

    this.hasLosFn = (camPos, socketPos) => {
      if (!this.world.hasResource(PhysicsWorldResource)) return true;
      const dx = socketPos[0] - camPos[0];
      const dy = socketPos[1] - camPos[1];
      const dz = socketPos[2] - camPos[2];
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist <= 0.25) return true;
      this.scratchRayOrigin[0] = camPos[0];
      this.scratchRayOrigin[1] = camPos[1];
      this.scratchRayOrigin[2] = camPos[2];
      this.scratchRayDir[0] = dx / dist;
      this.scratchRayDir[1] = dy / dist;
      this.scratchRayDir[2] = dz / dist;
      const pw = this.world.getResource(PhysicsWorldResource);
      const hit = pw.raycast(
        this.scratchRayOrigin,
        this.scratchRayDir,
        dist - 0.15,
        this.envRayFilterMask,
        this.excludePlayerRayOpts,
      );
      return hit === undefined;
    };

    const cam = this.cameraSolver.state;
    this.lockInput = { dt: 0, camPos: cam.pos, camTarget: cam.target, fovDeg: cam.fovDeg,
      aspect: this.cameraAspect, playerPos: this.feetPos, hasLineOfSight: this.hasLosFn };
    this.cameraInput = { dt: 0, playerPos: this.feetPos, playerVelXZ: this.actualVelXZ, raycastEnv: this.raycastEnvFn };
    this.combatInput = { worldPos: this.feetPos, cameraForwardXZ: this.scratchCameraForwardXZ,
      cameraRightXZ: this.scratchCameraRightXZ, lockTargetPosXZ: this.scratchLockTargetXZ, lockOnActive: false };
    this.animInput = {
      rootPos: this.feetPos, actionState: 'idle', dtSec: 0, speedMps: 0, localVelX: 0, localVelZ: 0,
      yawRateRadPerSec: 0, rootYawRad: spawnYaw,
    };

    // 6. Evaluate initial rest pose so blade/joint transforms are valid on frame 0.
    this.playModeActive = this.adapter.modeGate.isPlayModeActive();
    this.wasPlayModeActive = this.playModeActive;
    this.setPlayerVisualVisibility(this.playModeActive);
    this.practiceDummy.setRenderSuppressed(!this.playModeActive);
    this.resetSkeletonPose();

    // 7. Wire HUD MessagePort listener (`request-snapshot`), `gameProjection`, and ECS systems.
    this.bindHudPort();
    this.registerGameProjection();
    this.registerSystems();
  }

  private bindHudPort(): void {
    const port = this.gameHost?.port;
    if (!port) return;
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { channel?: unknown; kind?: unknown } | null | undefined;
      if (data && data.channel === SOULS_HUD_STATE_CHANNEL && data.kind === 'request-snapshot') {
        this.publishHudSnapshot(true);
      }
    };
    port.addEventListener('message', onMessage);
    port.start();
    this.portCleanup = () => {
      port.removeEventListener('message', onMessage);
    };
  }

  private registerGameProjection(): void {
    const gp = this.gameHost?.gameProjection;
    if (!gp) return;

    const key = this.adapter.projectionKey;
    const unregRead = gp.registerRead({
      id: key,
      title: 'Souls Protagonist Telemetry',
      description:
        'Read-only Dark Souls III protagonist locomotion, combat FSM, camera, lock-on, and practice dummy telemetry.',
      read: () => toProjectionValue(this.getTelemetry()),
      workspace: {
        entity: () => this.playerEntity,
        read: () => toProjectionValue(this.getTelemetry()),
      },
    });
    const unregToggleDummy = gp.registerAction({
      id: `${key}.toggleDummy`,
      title: 'Toggle Practice Dummy',
      run: () => ({ enabled: this.toggleDummy() }),
    });
    const unregToggleAttack = gp.registerAction({
      id: `${key}.toggleDummyAttack`,
      title: 'Toggle Practice Dummy Timed Swing',
      run: () => ({ attacking: this.toggleDummyAttack() }),
    });
    const unregReset = gp.registerAction({
      id: `${key}.reset`,
      title: 'Reset Protagonist & Practice Dummy',
      run: () => {
        this.reset();
        return { ok: true };
      },
    });

    this.projectionCleanup = () => {
      unregReset();
      unregToggleAttack();
      unregToggleDummy();
      unregRead();
    };
  }

  private registerSystems(): void {
    // ── Update (pre-FixedUpdate: mode gate & input sampling) ───────────────
    const modeGateSys = addOrderedSystem(this.world, Update, {
      name: 'souls-player/mode-gate',
      optionalAfter: [InputFrameStartScan],
      requiredBefore: [FixedUpdate],
      fn: () => this.stepModeGate(),
    });
    this.registeredSystems.push({ schedule: Update, system: modeGateSys });

    const inputSampleSys = addOrderedSystem(this.world, Update, {
      name: 'souls-player/input-sample',
      requiredAfter: [modeGateSys],
      requiredBefore: [FixedUpdate],
      fn: () => this.stepInputSample(),
    });
    this.registeredSystems.push({ schedule: Update, system: inputSampleSys });

    // ── FixedUpdate (60 Hz deterministic) ──────────────────────────────────
    const lockOnSys = addOrderedSystem(this.world, FixedUpdate, {
      name: 'souls-player/lock-on',
      optionalBefore: [PhysicsSync],
      fn: (w) => this.stepLockOn(this.readFixedDt(w)),
    });
    this.registeredSystems.push({ schedule: FixedUpdate, system: lockOnSys });

    const combatFsmSys = addOrderedSystem(this.world, FixedUpdate, {
      name: 'souls-player/combat-fsm',
      requiredAfter: [lockOnSys],
      optionalBefore: [PhysicsSync],
      fn: (w) => this.stepCombatFsm(this.readFixedDt(w)),
    });
    this.registeredSystems.push({ schedule: FixedUpdate, system: combatFsmSys });

    const locomotionKccSys = addOrderedSystem(this.world, FixedUpdate, {
      name: 'souls-player/locomotion-kcc',
      requiredAfter: [combatFsmSys],
      optionalAfter: [PhysicsSync],
      optionalBefore: [PhysicsSimulation],
      fn: (w) => this.stepLocomotionKcc(this.readFixedDt(w)),
    });
    this.registeredSystems.push({ schedule: FixedUpdate, system: locomotionKccSys });

    const animAndIkSys = addOrderedSystem(this.world, FixedUpdate, {
      name: 'souls-player/anim-and-ik',
      requiredAfter: [locomotionKccSys],
      optionalAfter: [PhysicsSimulation],
      fn: (w) => this.stepAnimAndIk(this.readFixedDt(w)),
    });
    this.registeredSystems.push({ schedule: FixedUpdate, system: animAndIkSys });

    const bladeHitboxSys = addOrderedSystem(this.world, FixedUpdate, {
      name: 'souls-player/blade-hitbox',
      requiredAfter: [animAndIkSys],
      fn: () => this.stepBladeHitbox(),
    });
    this.registeredSystems.push({ schedule: FixedUpdate, system: bladeHitboxSys });

    const practiceDummySys = addOrderedSystem(this.world, FixedUpdate, {
      name: 'souls-player/practice-dummy',
      requiredAfter: [bladeHitboxSys],
      fn: (w) => this.stepPracticeDummy(this.readFixedDt(w)),
    });
    this.registeredSystems.push({ schedule: FixedUpdate, system: practiceDummySys });

    // ── Post-FixedUpdate (camera solve + transform propagation + HUD sync) ─
    const cameraSys = addOrderedSystem(this.world, Update, {
      name: 'souls-player/camera',
      requiredAfter: [FixedUpdate],
      optionalBefore: [PropagateTransforms],
      fn: (w) => this.stepCamera(this.readFrameDt(w)),
    });
    this.registeredSystems.push({ schedule: Update, system: cameraSys });

    const hudSyncSys = addOrderedSystem(this.world, Update, {
      name: 'souls-player/hud-sync',
      requiredAfter: [cameraSys],
      optionalAfter: [PropagateTransforms],
      fn: () => this.publishHudSnapshot(false),
    });
    this.registeredSystems.push({ schedule: Update, system: hudSyncSys });
  }

  private readFixedDt(w: World): number {
    if (w.hasResource(FixedTime)) {
      const dt = w.getResource(FixedTime).delta;
      if (dt > 0) return dt;
    }
    return FIXED_DT;
  }

  private readFrameDt(w: World): number {
    if (w.hasResource(Time)) {
      const dt = w.getResource(Time).delta;
      if (dt > 0) return dt;
    }
    return FIXED_DT;
  }

  private getVfxBridge(): SoulsPlayerVfxBridge | undefined {
    return resolveVfxBridge(this.injectedVfx);
  }

  // -------------------------------------------------------------------------
  // Update Phase Systems
  // -------------------------------------------------------------------------

  private stepModeGate(): void {
    const snap = this.world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)
      ? this.world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)
      : undefined;

    if (snap && (snap.keyboard.justPressedCode('Tab') || snap.keyboard.justPressed('Tab'))) {
      this.adapter.modeGate.onRequestToggleMode?.();
    }

    this.playModeActive = this.adapter.modeGate.isPlayModeActive();
    this.overlayOpen = this.adapter.modeGate.isOverlayOpen?.() ?? false;

    const allowPointerLock = this.playModeActive && !this.overlayOpen;
    if (this.lastPointerLockAllowed !== allowPointerLock) {
      this.lastPointerLockAllowed = allowPointerLock;
      this.gameHost?.setPointerLockAllowed?.(allowPointerLock);
    }

    if (this.playModeActive !== this.wasPlayModeActive) {
      this.wasPlayModeActive = this.playModeActive;
      this.forceHudPublish = true;
      this.practiceDummy.setRenderSuppressed(!this.playModeActive);
      if (this.playModeActive) {
        this.cameraSolver.snapBehindPlayer(this.feetPos, this.fsm.getYawRad());
        this.setPlayerVisualVisibility(true);
      } else {
        this.clearInputState();
        this.setPlayerVisualVisibility(false);
        this.publishHudSnapshot(true);
      }
    }
  }

  private stepInputSample(): void {
    this.haptics.beginFrame(
      this.world.hasResource(GAMEPAD_FEEDBACK_KEY) ? this.world.getResource(GAMEPAD_FEEDBACK_KEY) : undefined,
      this.readFrameDt(this.world),
    );
    if (!this.playModeActive) {
      this.clearInputState();
      return;
    }

    if (this.syntheticInput !== null) {
      this.sampleSyntheticInput(this.syntheticInput);
      return;
    }

    if (!this.world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)) {
      this.clearInputState();
      return;
    }

    const snap = this.world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
    if (snap.focusReset) {
      this.clearInputState();
      return;
    }

    this.pointerLocked = snap.mouse.pointerLocked && !this.overlayOpen;
    if (this.pointerLocked) {
      this.hudPromptHidden = true;
    }

    const gp = this.gamepadAdapter;
    const wasRollHeld = gp.rollSprintHeld;
    const wasHeavyHeld = gp.heavyAttackHeld;
    gp.sample(snap, this.lockOnSolver.state.active);
    const buttons = this.readKeyboardMouseButtons(snap);
    const lock = keyJustPressed(snap, 'KeyQ', 'q', 'Q') || snap.mouse.justPressed(1);
    const dummy = keyJustPressed(snap, 'KeyT', 't', 'T');
    const dummyAttack = keyJustPressed(snap, 'KeyG', 'g', 'G');
    const mouseDelta = snap.mouse.movementDelta;
    const mousePress = snap.mouse.justPressed(0) || snap.mouse.justPressed(2);
    this.selectInputDevice(snap, buttons, mouseDelta, mousePress, lock, dummy, dummyAttack);
    this.classifyMouseChord(buttons);
    const allowPad = this.updatePadPermission(wasRollHeld, wasHeavyHeld, buttons);
    this.sampleMovement(buttons, allowPad);
    this.sampleHeldCombatButtons(buttons, allowPad);
    this.sampleCameraAndFeedback(snap, mouseDelta, mousePress, lock);

    if (dummy) this.practiceDummy.toggleEnabled();
    if (dummyAttack) this.practiceDummy.toggleAttacking();
  }

  private sampleSyntheticInput(syn: SyntheticPlayerInput): void {
    this.rawInput.moveRight = syn.moveRight ?? 0;
    this.rawInput.moveForward = syn.moveForward ?? 0;
    this.rawInput.walkHeld = syn.walkHeld ?? false;
    this.rawInput.spaceHeld = syn.spaceHeld ?? false;
    this.rawInput.lmbHeld = syn.lmbHeld ?? false;
    this.rawInput.rmbHeld = syn.rmbHeld ?? false;
    this.rawInput.shiftHeld = syn.shiftHeld ?? false;
    this.rawInput.r2KeyHeld = syn.r2KeyHeld ?? false;
    this.rawInput.estusHeld = syn.estusHeld ?? false;
    this.pointerLocked = syn.pointerLocked ?? true;
    if (this.pointerLocked) this.hudPromptHidden = true;

    const dx = syn.mouseDeltaX ?? 0;
    const dy = syn.mouseDeltaY ?? 0;
    this.pendingMouseDxCamera += dx;
    this.pendingMouseDyCamera += dy;
    this.pendingWheelDelta += syn.wheelDelta ?? 0;
    if (syn.lockTogglePulse) this.pendingLockToggle = true;
    if (syn.lockCyclePulse) this.pendingLockCycle = true;
    if (syn.dummyTogglePulse) this.practiceDummy.toggleEnabled();
    if (syn.dummyAttackTogglePulse) this.practiceDummy.toggleAttacking();
  }

  private readKeyboardMouseButtons(snap: InputSnapshot): number {
    const w = keyDown(snap, 'KeyW', 'w', 'W');
    const s = keyDown(snap, 'KeyS', 's', 'S');
    const a = keyDown(snap, 'KeyA', 'a', 'A');
    const d = keyDown(snap, 'KeyD', 'd', 'D');
    const walk = snap.keyboard.downCode('AltLeft') || snap.keyboard.down('Alt');
    const space = snap.keyboard.downCode('Space') || snap.keyboard.down(' ');
    const shift = snap.keyboard.downCode('ShiftLeft') ||
      snap.keyboard.downCode('ShiftRight') || snap.keyboard.down('Shift');
    const heavy = keyDown(snap, 'KeyF', 'f', 'F');
    const estus = keyDown(snap, 'KeyR', 'r', 'R');
    const primary = !this.overlayOpen && snap.mouse.button(0);
    const guard = !this.overlayOpen && snap.mouse.button(2);
    return Number(w) * KBM_BUTTON.forward | Number(s) * KBM_BUTTON.backward |
      Number(a) * KBM_BUTTON.left | Number(d) * KBM_BUTTON.right |
      Number(walk) * KBM_BUTTON.walk | Number(space) * KBM_BUTTON.roll |
      Number(shift) * KBM_BUTTON.shift | Number(heavy) * KBM_BUTTON.heavy |
      Number(estus) * KBM_BUTTON.estus | Number(primary) * KBM_BUTTON.primary |
      Number(guard) * KBM_BUTTON.guard;
  }

  private selectInputDevice(
    snap: InputSnapshot,
    buttons: number,
    mouseDelta: InputSnapshot['mouse']['movementDelta'],
    mousePress: boolean,
    lock: boolean,
    dummy: boolean,
    dummyAttack: boolean,
  ): void {
    const gp = this.gamepadAdapter;
    const kbmPulse = mousePress || mouseDelta.x !== 0 || mouseDelta.y !== 0 || snap.mouse.wheelDelta !== 0
      || lock || dummy || dummyAttack || keyJustPressed(snap, 'KeyH', 'h', 'H') || snap.keyboard.justPressedCode('Tab');
    const kbmActive = buttons !== 0 || kbmPulse;
    const kbmFresh = (buttons & ~this.previousKbmButtons) !== 0 || kbmPulse;
    const gpActive = !this.overlayOpen && gp.hasAnyActivity;
    if (!gp.connected || (kbmActive && (!gpActive || kbmFresh))) this.setInputDevice('kbm');
    else if (gpActive && (!kbmActive || gp.hasNewMappedActivity)) this.setInputDevice('gamepad');
  }

  private classifyMouseChord(buttons: number): void {
    // Classify the physical press once, without converting a pad R1 into an R2.
    if (!(buttons & KBM_BUTTON.primary)) this.mouseHeavyChord = false;
    else if (!(this.previousKbmButtons & KBM_BUTTON.primary)) {
      this.mouseHeavyChord = Boolean(buttons & KBM_BUTTON.shift);
    }
    this.previousKbmButtons = buttons;
  }

  private updatePadPermission(wasRollHeld: boolean, wasHeavyHeld: boolean, buttons: number): boolean {
    const gp = this.gamepadAdapter;
    const allowPad = !this.overlayOpen;
    if (gp.attachmentChanged || (this.padControlsAllowed && !allowPad)) {
      this.pendingPadPresses = 0;
      this.pendingGamepadLockSwitch = 0;
      if (this.padControlsAllowed && (wasRollHeld || wasHeavyHeld)) {
        this.fsm.cancelHeldGestures(
          wasRollHeld && !(buttons & KBM_BUTTON.roll),
          wasHeavyHeld && !(buttons & KBM_BUTTON.heavy) && !this.mouseHeavyChord,
        );
      }
    }
    this.padControlsAllowed = allowPad;
    if (allowPad) this.pendingPadPresses |= gp.actionPresses;
    return allowPad;
  }

  private sampleMovement(buttons: number, allowPad: boolean): void {
    const gp = this.gamepadAdapter;
    const forward = Number(Boolean(buttons & KBM_BUTTON.forward)) - Number(Boolean(buttons & KBM_BUTTON.backward));
    const right = Number(Boolean(buttons & KBM_BUTTON.right)) - Number(Boolean(buttons & KBM_BUTTON.left));
    const keyboardMove = forward !== 0 || right !== 0;
    this.rawInput.moveForward = keyboardMove ? forward : allowPad ? gp.moveForward : 0;
    this.rawInput.moveRight = keyboardMove ? right : allowPad ? gp.moveRight : 0;
    this.rawInput.walkHeld = keyboardMove ? Boolean(buttons & KBM_BUTTON.walk) : allowPad && gp.walkIntent;
  }

  private sampleHeldCombatButtons(buttons: number, allowPad: boolean): void {
    const gp = this.gamepadAdapter;
    this.rawInput.spaceHeld = Boolean(buttons & KBM_BUTTON.roll) || (allowPad && gp.rollSprintHeld);
    this.rawInput.shiftHeld = false; // The mouse chord is already included in the heavy action.
    this.rawInput.lmbHeld = (Boolean(buttons & KBM_BUTTON.primary) && !this.mouseHeavyChord) ||
      (allowPad && gp.lightAttackHeld);
    this.rawInput.r2KeyHeld = Boolean(buttons & KBM_BUTTON.heavy) || this.mouseHeavyChord ||
      (allowPad && gp.heavyAttackHeld);
    this.rawInput.rmbHeld = Boolean(buttons & KBM_BUTTON.guard) || (allowPad && gp.guardHeld);
    this.rawInput.estusHeld = Boolean(buttons & KBM_BUTTON.estus) || (allowPad && gp.estusHeld);
  }

  private sampleCameraAndFeedback(
    snap: InputSnapshot,
    mouseDelta: InputSnapshot['mouse']['movementDelta'],
    mousePress: boolean,
    lock: boolean,
  ): void {
    if (this.overlayOpen) {
      this.pendingGamepadLockSwitch = 0;
      return;
    }
    const gp = this.gamepadAdapter;
    if (this.pointerLocked) {
      this.pendingMouseDxCamera += mouseDelta.x;
      this.pendingMouseDyCamera += mouseDelta.y;
    }
    if (snap.mouse.wheelDelta !== 0) this.pendingWheelDelta += snap.mouse.wheelDelta;
    if (gp.lockSwitchPulse !== 0) this.pendingGamepadLockSwitch = gp.lockSwitchPulse;
    if (lock || gp.lockTogglePulse) this.pendingLockToggle = true;
    if (gp.anyButtonJustPressed || mousePress || snap.keyboard.justPressedCode('Space')) {
      this.getVfxBridge()?.unlockWebAudio();
      this.fallbackWebAudio?.unlock();
    }
  }

  private setInputDevice(device: ActiveInputDevice): void {
    if (device !== this.activeInputDevice) {
      this.activeInputDevice = device;
      this.forceHudPublish = true;
    }
  }

  private playHaptic(kind: GamepadHapticKind): void {
    const gp = this.gamepadAdapter;
    this.haptics.play(kind, this.activeInputDevice, gp.feedbackTarget, gp.dualRumble);
  }

  private clearInputState(): void {
    if (this.padControlsAllowed && (this.gamepadAdapter.rollSprintHeld || this.gamepadAdapter.heavyAttackHeld)) {
      this.fsm.cancelHeldGestures(this.gamepadAdapter.rollSprintHeld, this.gamepadAdapter.heavyAttackHeld);
    }
    this.padControlsAllowed = false;
    this.pendingPadPresses = 0;
    this.setInputDevice('kbm');
    this.gamepadAdapter.reset();
    this.pendingGamepadLockSwitch = 0;
    this.previousKbmButtons = 0;
    this.mouseHeavyChord = false;
    this.rawInput.moveRight = 0;
    this.rawInput.moveForward = 0;
    this.rawInput.walkHeld = false;
    this.rawInput.spaceHeld = false;
    this.rawInput.lmbHeld = false;
    this.rawInput.rmbHeld = false;
    this.rawInput.shiftHeld = false;
    this.rawInput.r2KeyHeld = false;
    this.rawInput.estusHeld = false;
    this.pendingMouseDxCamera = 0;
    this.pendingMouseDyCamera = 0;
    this.pendingWheelDelta = 0;
    this.pendingLockToggle = false;
    this.pendingLockCycle = false;
  }

  // -------------------------------------------------------------------------
  // FixedUpdate Phase Systems (60 Hz)
  // -------------------------------------------------------------------------

  private readonly collectTarget = (target: LockableTargetData): void => {
    if (!target.enabled || !this.world.hasComponent(target.entity, Transform)) return;
    const tfRes = this.world.get(target.entity, Transform);
    if (!tfRes.ok) return;
    const rootPos = tfRes.value.pos;
    const hpRatio = target.getHpRatio?.() ?? null;
    for (let i = 0; i < target.sockets.length; i++) {
      const sock = target.sockets[i]!;
      if (!sock.enabled) continue;
      const n = this.candidateCount++;
      const c = this.candidatePool[n] ??= {
        targetId: '', socketId: '', worldPos: [0, 0, 0], priorityBias: 0, maxAcquireRangeM: 0, maxMaintainRangeM: 0,
      };
      c.targetId = target.targetId;
      c.socketId = sock.socketId;
      c.worldPos[0] = rootPos[0] + sock.localOffset[0];
      c.worldPos[1] = rootPos[1] + sock.localOffset[1];
      c.worldPos[2] = rootPos[2] + sock.localOffset[2];
      c.priorityBias = target.priorityBias;
      c.maxAcquireRangeM = target.maxAcquireRangeM;
      c.maxMaintainRangeM = target.maxMaintainRangeM;
      c.hpRatio = hpRatio;
      this.scratchCandidates[n] = c;
    }
  };

  private buildLockOnCandidates(): readonly LockOnCandidate[] {
    this.candidateCount = 0;
    const dummyTargets = this.practiceDummy.getLockableTargets();
    for (let i = 0; i < dummyTargets.length; i += 1) {
      this.collectTarget(dummyTargets[i]!);
    }
    this.externalTargets.forEach(this.collectTarget);
    this.scratchCandidates.length = this.candidateCount;

    return this.scratchCandidates;
  }

  private buildLockOnCameraContext(): Mutable<LockOnStepInput> {
    this.lockInput.fovDeg = this.cameraSolver.state.fovDeg;
    this.lockInput.aspect = this.cameraAspect;
    return this.lockInput;
  }

  private stepLockOn(dtSec: number): void {
    if (!this.playModeActive) return;

    const candidates = this.buildLockOnCandidates();
    const camCtx = this.buildLockOnCameraContext();

    if (this.pendingLockToggle) {
      this.pendingLockToggle = false;
      const res = this.lockOnSolver.toggleLock(candidates, camCtx);
      if (res.action === 'recenter') {
        this.cameraSolver.triggerRecenter(this.fsm.getYawRad());
      }
    }

    if (this.pendingLockCycle) {
      this.pendingLockCycle = false;
      const res = this.lockOnSolver.acquireOrCycle(candidates, camCtx);
      if (res.action === 'recenter') {
        this.cameraSolver.triggerRecenter(this.fsm.getYawRad());
      }
    }

    camCtx.dt = dtSec;
    camCtx.wheelDelta = this.pendingWheelDelta;
    camCtx.switchDirection = this.pendingGamepadLockSwitch;
    this.pendingWheelDelta = 0;
    this.pendingGamepadLockSwitch = 0;
    this.lockOnSolver.step(candidates, camCtx);
  }

  private stepCombatFsm(dtSec: number): void {
    if (!this.playModeActive) return;
    this.simClockSec += dtSec;

    const cam = this.cameraSolver.state;
    this.scratchCameraForwardXZ[0] = cam.forwardXZ[0];
    this.scratchCameraForwardXZ[1] = cam.forwardXZ[2];
    this.scratchCameraRightXZ[0] = cam.rightXZ[0];
    this.scratchCameraRightXZ[1] = cam.rightXZ[2];

    const lockState = this.lockOnSolver.state;
    if (lockState.active) {
      this.scratchLockTargetXZ[0] = lockState.worldPos[0];
      this.scratchLockTargetXZ[1] = lockState.worldPos[2];
    }

    const prevState = this.fsm.getState();
    this.combatInput.lockOnActive = lockState.active;
    this.combatInput.grounded = this.grounded;
    // A display update can see a press and a release before the next fixed tick.
    // Deliver the press once; the following tick still sees the actual released state.
    const presses = this.pendingPadPresses;
    this.pendingPadPresses = 0;
    let raw = this.rawInput;
    if (presses !== 0) {
      raw = Object.assign(this.tapInput, raw);
      raw.spaceHeld ||= (presses & PAD_ACTION.rollSprint) !== 0;
      raw.lmbHeld ||= (presses & PAD_ACTION.light) !== 0;
      raw.r2KeyHeld ||= (presses & PAD_ACTION.heavy) !== 0;
      raw.rmbHeld ||= (presses & PAD_ACTION.guard) !== 0;
      raw.estusHeld ||= (presses & PAD_ACTION.estus) !== 0;
    }
    const out = this.fsm.step(raw, this.combatInput, dtSec);
    this.lastFsmDesiredDelta = out.desiredDeltaXZ;
    this.lastFsmNormalizedTime = out.stateNormalizedTime;

    if (out.state !== prevState) {
      if (out.state === 'guard_break') {
        this.cameraSolver.addTrauma(0.65);
      } else if (out.state === 'guard_impact') {
        this.cameraSolver.addTrauma(0.28);
      } else if (out.state === 'stagger_heavy') {
        this.cameraSolver.addTrauma(0.45);
      }
    }

    this.forwardFsmEvents();
  }

  private forwardFsmEvents(surfaceStart = 0, vfxStart = 0, audioStart = 0): void {
    const vfxBridge = this.getVfxBridge();

    const surfaceEvents = this.fsm.surfaceEvents;
    if (this.adapter.onSurfaceEvent) {
      for (let i = surfaceStart; i < surfaceEvents.length; i += 1) {
        this.adapter.onSurfaceEvent(surfaceEvents[i]!);
      }
    }

    const vfxEvents = this.fsm.vfxEvents;
    for (let i = vfxStart; i < vfxEvents.length; i += 1) {
      const ev = vfxEvents[i]!;
      if (ev.kind === 'charge_flash') this.playHaptic('charge_release');
      vfxBridge?.emitVfxEvent(ev);
      this.adapter.onVfxEvent?.(ev);
    }

    const audioEvents = this.fsm.audioEvents;
    for (let i = audioStart; i < audioEvents.length; i += 1) {
      const ev = audioEvents[i]!;
      if (ev.kind === 'estus_drink') this.playHaptic('estus_drink');
      if (vfxBridge) {
        vfxBridge.enqueueAudioEvent(ev);
      } else if (this.fallbackWebAudio) {
        this.fallbackWebAudio.play(ev);
      }
      this.adapter.onAudioEvent?.(ev);
    }
  }

  private stepLocomotionKcc(dtSec: number): void {
    if (!this.playModeActive) return;

    this.prevFeetPos[0] = this.feetPos[0];
    this.prevFeetPos[1] = this.feetPos[1];
    this.prevFeetPos[2] = this.feetPos[2];

    const dx = this.lastFsmDesiredDelta ? this.lastFsmDesiredDelta[0] : 0;
    const dz = this.lastFsmDesiredDelta ? this.lastFsmDesiredDelta[1] : 0;

    if (this.world.hasResource(PhysicsWorldResource)) {
      const pw = this.world.getResource(PhysicsWorldResource);
      if (pw.hasBody(this.playerEntity as number)) {
        if (this.grounded) {
          this.verticalVelY = GROUNDED_STICK_VEL_Y;
        } else {
          this.verticalVelY = Math.max(TERMINAL_FALL_VEL_Y, this.verticalVelY - GRAVITY_MPS2 * dtSec);
        }
        this.scratchDesiredDelta[0] = dx;
        this.scratchDesiredDelta[1] = this.verticalVelY * dtSec;
        this.scratchDesiredDelta[2] = dz;

        pw.moveAndSlide(this.playerEntity as number, this.scratchDesiredDelta);

        const tfRes = this.world.get(this.playerEntity, Transform);
        if (tfRes.ok) {
          this.feetPos[0] = tfRes.value.pos[0] ?? this.feetPos[0];
          this.feetPos[1] =
            (tfRes.value.pos[1] ?? PLAYER_CAPSULE_CONTRACT.restCenterOffsetYM) -
            PLAYER_CAPSULE_CONTRACT.restCenterOffsetYM;
          this.feetPos[2] = tfRes.value.pos[2] ?? this.feetPos[2];
        }
        const ccRes = this.world.get(this.playerEntity, CharacterController);
        if (ccRes.ok) {
          this.grounded = Boolean(ccRes.value.grounded);
        }
      } else {
        // Physics body not yet synced on frame 0 — integrate deterministically until ready.
        this.integrateHeadlessPosition(dx, dz);
      }
    } else {
      // Headless ECS world without Rapier WASM.
      this.integrateHeadlessPosition(dx, dz);
    }

    const invDt = dtSec > 1e-6 ? 1 / dtSec : 0;
    this.actualVelXZ[0] = (this.feetPos[0] - this.prevFeetPos[0]) * invDt;
    this.actualVelXZ[1] = (this.feetPos[2] - this.prevFeetPos[2]) * invDt;
  }

  private lastFsmDesiredDelta: readonly [number, number] | null = null;

  private integrateHeadlessPosition(dx: number, dz: number): void {
    this.feetPos[0] += dx;
    this.feetPos[2] += dz;
    this.grounded = true;
    this.verticalVelY = 0;

    if (this.world.hasComponent(this.playerEntity, Transform)) {
      this.scratchPosTuple[0] = this.feetPos[0];
      this.scratchPosTuple[1] = this.feetPos[1] + PLAYER_CAPSULE_CONTRACT.restCenterOffsetYM;
      this.scratchPosTuple[2] = this.feetPos[2];
      this.world.set(this.playerEntity, Transform, this.posWrite).unwrap();
    }
  }

  private stepAnimAndIk(dtSec: number): void {
    if (!this.playModeActive) return;

    const yaw = this.fsm.getYawRad();
    const yawRate = dtSec > 1e-6 ? shortestAngleDeltaRad(this.prevYawRad, yaw) / dtSec : 0;
    this.prevYawRad = yaw;

    const vx = this.actualVelXZ[0];
    const vz = this.actualVelXZ[1];
    const speedMps = Math.sqrt(vx * vx + vz * vz);

    // Project world XZ velocity onto character local frame (+Z forward, +X left).
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);
    const localVelZ = vx * sinY + vz * cosY;
    const localVelX = vx * cosY - vz * sinY;

    const anim = this.animInput;
    anim.dtSec = dtSec;
    anim.speedMps = speedMps;
    anim.localVelX = localVelX;
    anim.localVelZ = localVelZ;
    anim.yawRateRadPerSec = yawRate;
    this.updateSkeletonAndVisuals();
  }

  private resetSkeletonPose(): void {
    const anim = this.animInput;
    anim.dtSec = anim.speedMps = anim.localVelX = anim.localVelZ = anim.yawRateRadPerSec = 0;
    this.updateSkeletonAndVisuals();
  }

  private updateSkeletonAndVisuals(): void {
    const state = this.fsm.getState();
    const actionPhase01 = this.lastFsmNormalizedTime;
    const anim = this.animInput;
    anim.actionState = state;
    // Locomotion runs on the blender clock; attacks use the controller's combat frame.
    anim.actionPhase01 = PLAYER_ACTION_CLIPS[state].loop
      ? undefined
      : this.fsm.getStateFrame() > 0 ? actionPhase01 : 0;
    anim.rootYawRad = this.fsm.getYawRad();
    const evaluated = this.animBlender.update(anim);
    this.latestSkeletonPose = evaluated;

    const hunter = retargetHunter(evaluated, state, actionPhase01);
    this.latestHunterPose = hunter;
    this.hunter.write(hunter);
    // Hit detection and the ribbon follow the same blade drawn by the hunter rig.
    for (let i = 0; i < 3; i++) {
      this.bladeBase[i] = hunter.bladeBase[i];
      this.bladeTip[i] = hunter.bladeTip[i];
    }
  }

  private lastFsmNormalizedTime = 0;

  private stepBladeHitbox(): void {
    if (!this.playModeActive) return;

    const vfxBridge = this.getVfxBridge();
    const activeAttack = this.fsm.getActiveAttackStats();

    if (activeAttack !== null) {
      if (!this.wasBladeAttackActive || this.activeAttackSwingId !== activeAttack.swingId) {
        this.wasBladeAttackActive = true;
        this.activeAttackSwingId = activeAttack.swingId;
        this.bladeSweeper.beginSwing(activeAttack.swingId);
        vfxBridge?.beginSlash(activeAttack.isFullCharge);
      }

      vfxBridge?.pushRibbonSample(this.bladeBase, this.bladeTip, activeAttack.isFullCharge);

      // Gather active hurtboxes (built-in Practice Dummy + external host enemies/bosses).
      this.hurtboxCount = 0;
      const dummyBoxes = this.practiceDummy.getHurtboxes();
      for (let i = 0; i < dummyBoxes.length; i += 1) {
        this.addHurtbox(dummyBoxes[i]!);
      }
      this.externalHurtboxes.forEach(this.addHurtbox);
      this.scratchHurtboxes.length = this.hurtboxCount;

      const hits = this.bladeSweeper.sweep(
        activeAttack.swingId,
        this.bladeBase,
        this.bladeTip,
        this.scratchHurtboxes,
      );

      for (let i = 0; i < hits.length; i += 1) {
        this.applyBladeHit(hits[i]!, activeAttack, vfxBridge);
      }
    } else if (this.wasBladeAttackActive) {
      this.wasBladeAttackActive = false;
      this.bladeSweeper.endSwing();
      vfxBridge?.endSlash();
    }
  }

  private applyBladeHit(
    hit: BladeHitResult,
    activeAttack: ActiveAttackStats,
    vfxBridge: SoulsPlayerVfxBridge | undefined,
  ): void {
    const dx = hit.hitWorldPos[0] - this.feetPos[0];
    const dz = hit.hitWorldPos[2] - this.feetPos[2];
    const dist = Math.sqrt(dx * dx + dz * dz);
    const dirX = dist > 1e-5 ? dx / dist : Math.sin(this.fsm.getYawRad());
    const dirZ = dist > 1e-5 ? dz / dist : Math.cos(this.fsm.getYawRad());
    this.scratchHitDirXZ[0] = dirX;
    this.scratchHitDirXZ[1] = 0;
    this.scratchHitDirXZ[2] = dirZ;

    const req: DamageRequest = {
      attacker: this.playerEntity,
      target: hit.owner,
      attackId: activeAttack.attackId,
      physicalDamage: activeAttack.physicalDamage,
      poiseDamage: activeAttack.poiseDamage,
      staminaDamage: activeAttack.staminaDamage,
      hitWorldPos: [hit.hitWorldPos[0], hit.hitWorldPos[1], hit.hitWorldPos[2]],
      hitDirXZ: [dirX, 0, dirZ],
      impactTier: activeAttack.impactTier,
    };

    let result: DamageResult | null = null;
    if (this.practiceDummy.hasTarget(hit.targetId)) {
      result = this.practiceDummy.applyDamage(hit.targetId, req);
    } else {
      const receiver = this.externalDamageReceivers.get(hit.targetId);
      if (receiver) {
        result = receiver(req);
      }
    }

    if (result === null) {
      result = {
        outcome: 'staggered',
        hpDamageApplied: req.physicalDamage,
        staminaDamageApplied: 0,
        hitstopSec: activeAttack.hitstopSec,
      };
    }

    const hitstop = Math.max(activeAttack.hitstopSec, result.hitstopSec);
    if (result.outcome !== 'evaded_iframes') {
      const attack = activeAttack.attackId;
      this.playHaptic(attack === 'r2_1_full' ? 'charge_release'
        : attack === 'r2_1_tap' || attack === 'r2_2' || attack === 'r2_3' ? 'heavy_hit' : 'light_hit');
    }
    if (hitstop > 0) {
      this.fsm.triggerHitstop(hitstop);
    }

    const trauma =
      activeAttack.impactTier === 'heavy'
        ? 0.55
        : activeAttack.impactTier === 'medium'
          ? 0.34
          : 0.22;
    this.cameraSolver.addTrauma(trauma);

    // Emit hit sparks & flesh impact audio.
    this.scratchVfxEvent.worldPos[0] = hit.hitWorldPos[0];
    this.scratchVfxEvent.worldPos[1] = hit.hitWorldPos[1];
    this.scratchVfxEvent.worldPos[2] = hit.hitWorldPos[2];
    this.scratchVfxEvent.normal[0] = -dirX;
    this.scratchVfxEvent.normal[1] = 0.25;
    this.scratchVfxEvent.normal[2] = -dirZ;
    this.scratchVfxEvent.intensity = activeAttack.isFullCharge ? 1.35 : 1.0;
    this.scratchVfxEvent.timeSec = this.simClockSec;
    vfxBridge?.emitVfxEvent(this.scratchVfxEvent);
    this.adapter.onVfxEvent?.(this.scratchVfxEvent);

    this.scratchAudioEvent.worldPos[0] = hit.hitWorldPos[0];
    this.scratchAudioEvent.worldPos[1] = hit.hitWorldPos[1];
    this.scratchAudioEvent.worldPos[2] = hit.hitWorldPos[2];
    this.scratchAudioEvent.intensity = activeAttack.isFullCharge ? 1.25 : 1.0;
    this.scratchAudioEvent.timeSec = this.simClockSec;
    if (vfxBridge) {
      vfxBridge.enqueueAudioEvent(this.scratchAudioEvent);
    } else if (this.fallbackWebAudio) {
      this.fallbackWebAudio.play(this.scratchAudioEvent);
    }
    this.adapter.onAudioEvent?.(this.scratchAudioEvent);

    this.adapter.onDamageDealt?.(req, result);
  }

  private stepPracticeDummy(dtSec: number): void {
    if (!this.playModeActive) return;
    this.practiceDummy.step(dtSec, this.feetPos, this.playerEntity, this.onDummyDamage);
  }

  // -------------------------------------------------------------------------
  // PostUpdate Phase Systems
  // -------------------------------------------------------------------------

  private resolveActiveCameraEntity(): EntityHandle | undefined {
    if (this.adapter.resolveCameraEntity) {
      const resolved = this.adapter.resolveCameraEntity(this.world);
      if (resolved !== undefined && this.world.hasComponent(resolved, Transform)) {
        return resolved;
      }
    }
    this.fallbackCamera = undefined;
    this.cameraQuery.forEach(this.findCamera);
    return this.fallbackCamera;
  }

  private stepCamera(dtSec: number): void {
    if (!this.playModeActive) return;

    const camEntity = this.resolveActiveCameraEntity();
    if (camEntity !== undefined) {
      const camRes = this.world.get(camEntity, Camera);
      if (camRes.ok && camRes.value.aspect > 0.05) {
        this.cameraAspect = camRes.value.aspect;
      }
    } else if (this.gameHost?.drawingBufferSize) {
      const sz = this.gameHost.drawingBufferSize();
      if (sz.width > 0 && sz.height > 0) {
        this.cameraAspect = sz.width / sz.height;
      }
    }

    const lockState = this.lockOnSolver.state;
    const locked = lockState.active;
    const dx = this.pendingMouseDxCamera;
    const dy = this.pendingMouseDyCamera;
    this.pendingMouseDxCamera = 0;
    this.pendingMouseDyCamera = 0;

    const input = this.cameraInput;
    input.dt = dtSec;
    input.sprinting = this.fsm.getState() === 'sprint';
    input.mouseDeltaX = locked ? 0 : dx;
    input.mouseDeltaY = dy;
    input.stickYawRateRadPerSec = this.overlayOpen ? 0 : this.gamepadAdapter.stickYawRateRadPerSec;
    input.stickPitchRateRadPerSec = this.overlayOpen ? 0 : this.gamepadAdapter.stickPitchRateRadPerSec;
    input.lockTargetPos = locked ? lockState.worldPos : null;
    if (this.focusTargetId !== lockState.targetId || this.focusSocketId !== lockState.socketId) {
      this.focusTargetId = lockState.targetId;
      this.focusSocketId = lockState.socketId;
      input.lockFocusKey = locked ? `${lockState.targetId}:${lockState.socketId}` : null;
    }
    const camOut = this.cameraSolver.step(input);

    if (camEntity !== undefined && this.world.hasComponent(camEntity, Transform)) {
      setTransformLookAt(this.world, camEntity, camOut.pos, camOut.target);
      if (this.world.hasComponent(camEntity, Camera)) {
        this.fovWrite.fov = degToRad(camOut.fovDeg);
        this.world.set(camEntity, Camera, this.fovWrite).unwrap();
      }
    }

    // Near-camera wall-jam fade protection against helmet/torso clipping.
    const shouldShowPlayer = camOut.playerOpacity > PLAYER_HIDE_OPACITY_THRESHOLD;
    this.setPlayerVisualVisibility(shouldShowPlayer);
  }

  private setPlayerVisualVisibility(visible: boolean): void {
    this.hunter.setVisible(visible);
  }

  private publishHudSnapshot(force: boolean): void {
    const port = this.gameHost?.port;
    if (!port) return;

    if (!force && !this.forceHudPublish && !this.playModeActive && this.lastHudPublishedActive === false) {
      return;
    }

    this.writeHudSnapshot(this.hudBuffer);
    // The port takes its structured clone before returning; reuse the sender's buffer.
    port.postMessage(this.hudMessage);
    this.lastHudPublishedActive = this.hudBuffer.active;
    this.forceHudPublish = false;
  }

  // -------------------------------------------------------------------------
  // Public Service API (`SoulsPlayerRuntimeController`)
  // -------------------------------------------------------------------------

  public registerTarget(target: LockableTargetData): () => void {
    this.externalTargets.set(target.targetId, target);
    return () => {
      if (this.externalTargets.get(target.targetId) === target) {
        this.externalTargets.delete(target.targetId);
      }
    };
  }

  public unregisterTarget(targetId: string): void {
    this.externalTargets.delete(targetId);
  }

  public registerHurtbox(hurtbox: HurtboxCapsuleData, onDamage?: DamageReceiverFn): () => void {
    this.externalHurtboxes.set(hurtbox.targetId, hurtbox);
    if (onDamage) {
      this.externalDamageReceivers.set(hurtbox.targetId, onDamage);
    }
    return () => {
      if (this.externalHurtboxes.get(hurtbox.targetId) === hurtbox) {
        this.externalHurtboxes.delete(hurtbox.targetId);
      }
      if (onDamage && this.externalDamageReceivers.get(hurtbox.targetId) === onDamage) {
        this.externalDamageReceivers.delete(hurtbox.targetId);
      }
    };
  }

  public unregisterHurtbox(targetId: string): void {
    this.externalHurtboxes.delete(targetId);
    this.externalDamageReceivers.delete(targetId);
  }

  /** Applies incoming enemy/boss/dummy damage to the protagonist, forwarding VFX/Audio/callbacks. */
  public applyIncomingDamage(req: DamageRequest): DamageResult {
    const surfaceStart = this.fsm.surfaceEvents.length;
    const vfxStart = this.fsm.vfxEvents.length;
    const audioStart = this.fsm.audioEvents.length;
    const wasDead = this.fsm.getState() === 'death';
    const result = this.fsm.applyIncomingDamage(req);
    this.forwardFsmEvents(surfaceStart, vfxStart, audioStart);

    if (result.outcome === 'guard_broken') {
      this.playHaptic('guard_break');
      this.cameraSolver.addTrauma(0.68);
    } else if (result.outcome === 'guarded') {
      this.playHaptic('guard_clang');
      this.cameraSolver.addTrauma(0.26);
    } else if (result.outcome === 'staggered' || result.outcome === 'killed') {
      if (!wasDead) this.playHaptic(result.outcome === 'killed' ? 'player_death' : 'player_hurt');
      this.cameraSolver.addTrauma(0.42);
    } else if (result.outcome === 'hyper_armored') {
      this.playHaptic('player_hurt');
      this.cameraSolver.addTrauma(0.24);
    }

    this.adapter.onPlayerDamaged?.(req, result);
    return result;
  }

  /** Sets or clears a synthetic input override for deterministic tests / scripted runs. */
  public setSyntheticInput(input: SyntheticPlayerInput | null): void {
    if (this.syntheticInput === null && input !== null) this.clearInputState();
    this.syntheticInput = input;
    if (input === null) {
      this.clearInputState();
    }
  }

  /** Directly triggers lock-on toggle (`Q` / `MMB`) against live targets. */
  public triggerLockToggle(): LockToggleResult {
    const candidates = this.buildLockOnCandidates();
    const camCtx = this.buildLockOnCameraContext();
    const res = this.lockOnSolver.toggleLock(candidates, camCtx);
    if (res.action === 'recenter') {
      this.cameraSolver.triggerRecenter(this.fsm.getYawRad());
    }
    return res;
  }

  /** Directly acquires or cycles lock-on (`MMB`) against live targets. */
  public triggerLockCycle(): LockCycleResult {
    const candidates = this.buildLockOnCandidates();
    const camCtx = this.buildLockOnCameraContext();
    const res = this.lockOnSolver.acquireOrCycle(candidates, camCtx);
    if (res.action === 'recenter') {
      this.cameraSolver.triggerRecenter(this.fsm.getYawRad());
    }
    return res;
  }

  /** Directly switches lock-on target/socket left (`-1`) or right (`+1`). */
  public triggerLockSwitch(direction: -1 | 1, ignoreCooldown = false): boolean {
    const candidates = this.buildLockOnCandidates();
    const camCtx = this.buildLockOnCameraContext();
    return this.lockOnSolver.switchTarget(direction, candidates, camCtx, ignoreCooldown);
  }

  public toggleDummy(): boolean {
    return this.practiceDummy.toggleEnabled();
  }

  public setDummyEnabled(enabled: boolean): void {
    this.practiceDummy.setEnabled(enabled);
  }

  public toggleDummyAttack(): boolean {
    return this.practiceDummy.toggleAttacking();
  }

  public setDummyAttacking(attacking: boolean): void {
    this.practiceDummy.setAttacking(attacking);
  }

  public reset(): void {
    const spawnPos = this.adapter.spawn.pos;
    const spawnYaw = this.adapter.spawn.yawRad;

    this.feetPos[0] = spawnPos[0];
    this.feetPos[1] = spawnPos[1];
    this.feetPos[2] = spawnPos[2];
    this.prevFeetPos[0] = spawnPos[0];
    this.prevFeetPos[1] = spawnPos[1];
    this.prevFeetPos[2] = spawnPos[2];
    this.actualVelXZ[0] = 0;
    this.actualVelXZ[1] = 0;
    this.verticalVelY = 0;
    this.grounded = true;
    this.prevYawRad = spawnYaw;
    this.wasBladeAttackActive = false;
    this.activeAttackSwingId = -1;
    this.lastFsmDesiredDelta = null;
    this.lastFsmNormalizedTime = 0;
    this.clearInputState();

    this.fsm.reset(spawnPos, spawnYaw);
    this.bladeSweeper.reset();
    this.lockOnSolver.reset();
    this.cameraSolver.snapBehindPlayer(spawnPos, spawnYaw);
    this.animBlender.reset('idle');
    this.practiceDummy.reset();

    this.scratchTeleportPos[0] = spawnPos[0];
    this.scratchTeleportPos[1] = spawnPos[1] + PLAYER_CAPSULE_CONTRACT.restCenterOffsetYM;
    this.scratchTeleportPos[2] = spawnPos[2];
    if (this.world.hasResource(PhysicsWorldResource)) {
      const pw = this.world.getResource(PhysicsWorldResource);
      if (pw.hasBody(this.playerEntity as number)) {
        pw.teleport(this.playerEntity as number, this.scratchTeleportPos);
      } else if (this.world.hasComponent(this.playerEntity, Transform)) {
        this.world.set(this.playerEntity, Transform, { pos: this.scratchTeleportPos }).unwrap();
      }
    } else if (this.world.hasComponent(this.playerEntity, Transform)) {
      this.world.set(this.playerEntity, Transform, { pos: this.scratchTeleportPos }).unwrap();
    }

    this.resetSkeletonPose();
    this.forceHudPublish = true;
  }

  public getHudSnapshot(): PlayerHudSnapshot {
    return this.writeHudSnapshot(createDefaultPlayerHudSnapshot());
  }

  private writeHudSnapshot(out: HudBuffer): PlayerHudSnapshot {
    const lock = this.lockOnSolver.state;
    const cam = this.cameraSolver.state;
    let screenNormX = lock.screenNormX;
    let screenNormY = lock.screenNormY;
    if (lock.active) {
      projectWorldToNdcInto(
        lock.worldPos,
        cam.pos,
        cam.target,
        cam.fovDeg,
        this.cameraAspect,
        this.scratchNdc,
      );
      screenNormX = 0.5 + 0.5 * this.scratchNdc.ndcX;
      screenNormY = 0.5 - 0.5 * this.scratchNdc.ndcY;
    }

    out.active = this.playModeActive;
    out.pointerLocked = this.pointerLocked;
    out.hudPromptHidden = this.hudPromptHidden && this.activeInputDevice === 'kbm';
    out.inputDevice = this.activeInputDevice;
    out.activeGamepadSlot = this.activeInputDevice === 'gamepad' ? this.gamepadAdapter.activeSlot : undefined;
    out.hp = this.fsm.getHp();
    out.maxHp = this.fsm.stats.maxHp;
    out.stamina = this.fsm.getStamina();
    out.maxStamina = this.fsm.stats.maxStamina;
    out.exhausted = this.fsm.isExhausted();
    out.estusCount = this.fsm.getEstusCount();
    out.estusMax = this.fsm.stats.estusMax;
    out.actionState = this.fsm.getState();
    out.lockOn.active = lock.active;
    out.lockOn.targetId = lock.targetId;
    out.lockOn.socketId = lock.socketId;
    out.lockOn.screenNormX = screenNormX;
    out.lockOn.screenNormY = screenNormY;
    out.lockOn.switchPulseSeq = lock.switchPulseSeq;
    out.lockOn.targetHpRatio = lock.targetHpRatio;
    out.dummy.enabled = this.practiceDummy.isEnabled();
    out.dummy.attacking = this.practiceDummy.isAttacking();
    return out;
  }

  public getTelemetry(): PlayerTelemetrySnapshot {
    const cam = this.cameraSolver.state;
    const lock = this.lockOnSolver.state;
    const dummy = this.practiceDummy.getTelemetry();

    return {
      active: this.playModeActive,
      pos: [this.feetPos[0], this.feetPos[1], this.feetPos[2]],
      yawRad: this.fsm.getYawRad(),
      grounded: this.grounded,
      actionState: this.fsm.getState(),
      stateFrame: this.fsm.getStateFrame(),
      iFramesActive: this.fsm.isIFramesActive(),
      hyperArmorActive: this.fsm.isHyperArmorActive(),
      hitstopRemainingSec: this.fsm.getHitstopRemainingSec(),
      hp: this.fsm.getHp(),
      maxHp: this.fsm.stats.maxHp,
      stamina: this.fsm.getStamina(),
      maxStamina: this.fsm.stats.maxStamina,
      exhausted: this.fsm.isExhausted(),
      estusCount: this.fsm.getEstusCount(),
      hunter: {
        state: this.hunter.state,
        error: this.hunter.error,
        bones: this.hunter.joints.length,
        meshes: this.hunter.state === 'ready' ? this.hunter.meshes.length : 0,
        mainGripErrorM: this.latestHunterPose?.mainError ?? 0,
        supportGripErrorM: this.latestHunterPose?.supportError ?? 0,
        supportWeight: this.latestHunterPose?.supportWeight ?? 0,
      },
      camera: {
        pos: [cam.pos[0], cam.pos[1], cam.pos[2]],
        target: [cam.target[0], cam.target[1], cam.target[2]],
        yawRad: cam.yawRad,
        pitchRad: cam.pitchRad,
        armLength: cam.armLength,
        occluded: cam.occluded,
        recentering: cam.recentering,
        playerOpacity: cam.playerOpacity,
      },
      lockOn: {
        active: lock.active,
        targetId: lock.targetId,
        socketId: lock.socketId,
        distanceM: lock.distanceM,
        losBlockedSec: lock.losBlockedSec,
      },
      dummy: {
        enabled: dummy.enabled,
        attacking: dummy.attacking,
        hp: dummy.hp,
        maxHp: dummy.maxHp,
      },
    };
  }

  public getPlayerEntity(): EntityHandle {
    return this.playerEntity;
  }

  public getFsm(): PlayerCombatFsm {
    return this.fsm;
  }

  public getCameraSolver(): SoulsCameraSolver {
    return this.cameraSolver;
  }

  public getLockOnSolver(): SoulsLockOnSolver {
    return this.lockOnSolver;
  }

  public getPracticeDummy(): PracticeDummyController {
    return this.practiceDummy;
  }

  public getLatestHunterPose(): HunterPose | null { return this.latestHunterPose; }

  public getLatestSkeletonPose(): EvaluatedSkeletonPose | null {
    return this.latestSkeletonPose;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.projectionCleanup?.();
    this.projectionCleanup = undefined;
    this.portCleanup?.();
    this.portCleanup = undefined;

    for (let i = this.registeredSystems.length - 1; i >= 0; i -= 1) {
      const entry = this.registeredSystems[i]!;
      this.world.removeSystem(entry.schedule, entry.system);
    }
    this.registeredSystems.length = 0;

    this.practiceDummy.dispose();
    this.fallbackWebAudio?.dispose();

    this.hunter.dispose();

    if (this.world.hasComponent(this.playerEntity, Transform)) {
      this.world.despawn(this.playerEntity).unwrap();
    }

    this.externalTargets.clear();
    this.externalHurtboxes.clear();
    this.externalDamageReceivers.clear();
  }
}

/**
 * Factory creating a portable ForgeAX Cordis plugin for the Dark Souls III two-handed
 * greatsword protagonist, parameterized by a host-game adapter.
 */
export function createSoulsPlayerPlugin(
  adapter: Partial<SoulsPlayerHostAdapter> = {},
): Plugin.Object<Partial<SoulsPlayerHostAdapter> | undefined> {
  return {
    name: 'souls-greatsword-player/runtime',
    inject: ['world'],
    provide: [SOULS_PLAYER_SERVICE_KEY],
    apply(ctx, runtimeConfig) {
      const world = ctx.world;
      const gameHost = ctx.get('gameHost', false) as GameHost | undefined;
      const assets =
        (ctx.get('assets', false) as AssetRegistry | undefined) ?? gameHost?.assets;
      const vfxService = resolveVfxBridge(ctx.get('soulsPlayerVfx', false));

      const mergedAdapter: Partial<SoulsPlayerHostAdapter> = {
        ...adapter,
        ...runtimeConfig,
        spawn: runtimeConfig?.spawn ?? adapter.spawn,
        stats: { ...adapter.stats, ...runtimeConfig?.stats },
        appearance: { ...adapter.appearance, ...runtimeConfig?.appearance },
        collisionMasks: { ...adapter.collisionMasks, ...runtimeConfig?.collisionMasks },
        practiceDummy: runtimeConfig?.practiceDummy ?? adapter.practiceDummy,
      };
      const resolved = resolveHostAdapterDefaults(mergedAdapter);

      ctx.effect(function* () {
        const skinLease = world.components.register(Skin).unwrap();
        yield () => skinLease.dispose();
        const controller = new SoulsPlayerRuntimeController({
          world,
          adapter: resolved,
          assets,
          gameHost,
          vfxService,
        });
        yield () => {
          controller.dispose();
        };

        world.insertResource(SoulsPlayerControllerResource, controller);
        yield () => {
          if (world.hasResource(SoulsPlayerControllerResource)) {
            world.removeResource(SoulsPlayerControllerResource);
          }
        };

        yield ctx.provide(SOULS_PLAYER_SERVICE_KEY, controller);
      }, 'souls-greatsword-player/runtime');
    },
  };
}

/** Default runtime controller plugin using `resolveHostAdapterDefaults()`. */
export const soulsPlayerControllerPlugin = createSoulsPlayerPlugin();
