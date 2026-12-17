import {
  type GameActionDef,
  type GameHost,
  type GameReadDef,
  gameHostPlugin,
} from '@forgeax/engine/app';
import { createWorldContext, World } from '@forgeax/engine/ecs';
import { createGamepadFeedback, GAMEPAD_FEEDBACK_KEY, INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { validatePackDefinition } from '@forgeax/engine/pack/source';
import {
  CharacterController,
  Collider,
  PhysicsWorldResource,
  RigidBody,
} from '@forgeax/engine/physics';
import type { Context } from '@forgeax/engine/plugin';
import { Camera, Visibility, VisibilityStateValue } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inputFrame, padSlot } from './gamepad-fixture.ts';
import runtimePack from '../runtime/player-controller.pack.ts';
import {
  FIXED_DT,
  KIT_PACKAGE_IDS,
  KIT_PLUGIN_GUIDS,
  PLAYER_CAPSULE_CONTRACT,
  PRACTICE_DUMMY_CONTRACT,
  SOULS_HUD_STATE_CHANNEL,
  SOULS_PLAYER_SERVICE_KEY,
  SoulsPlayerControllerResource,
  createSoulsPlayerPlugin,
  guidText,
  isPlayerHudStateMessage,
  kitAssetGuid,
  resolveHostAdapterDefaults,
  type DamageRequest,
  type DamageResult,
  type PlayerAudioEvent,
  type PlayerHudStateMessage,
  type PlayerTelemetrySnapshot,
  type PlayerVfxEvent,
  type SoulsPlayerHostAdapter,
  SoulsPlayerRuntimeController,
} from '../index.ts';

interface MountedHarness {
  readonly ctx: Context;
  readonly world: World;
  readonly controller: SoulsPlayerRuntimeController;
  readonly cameraEntity: ReturnType<World['spawn']> extends { value?: infer E } ? E : never;
  readonly reads: Map<string, GameReadDef>;
  readonly actions: Map<string, GameActionDef>;
  readonly hudMessages: PlayerHudStateMessage[];
  readonly pointerLockHistory: boolean[];
  readonly audioEvents: PlayerAudioEvent[];
  readonly vfxEvents: PlayerVfxEvent[];
  readonly dealtLog: { req: DamageRequest; res: DamageResult }[];
  readonly takenLog: { req: DamageRequest; res: DamageResult }[];
  readonly setPlayMode: (active: boolean) => void;
  readonly requestHudSnapshot: () => void;
  readonly stepFrames: (count: number, dtSec?: number) => void;
  readonly dispose: () => Promise<void>;
}

const activeHarnesses: MountedHarness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    await h.dispose();
  }
});

async function mountPlayerKitHarness(
  adapterOverrides: Partial<SoulsPlayerHostAdapter> = {},
  initialPlayMode = true,
): Promise<MountedHarness> {
  const world = new World();
  const cameraEntity = world
    .spawn(
      { component: Transform, data: { pos: [0, 2, 5], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: Camera, data: { fov: (50 * Math.PI) / 180, aspect: 16 / 9 } },
    )
    .unwrap();

  let playMode = initialPlayMode;
  const reads = new Map<string, GameReadDef>();
  const actions = new Map<string, GameActionDef>();
  const hudMessages: PlayerHudStateMessage[] = [];
  const pointerLockHistory: boolean[] = [];
  const audioEvents: PlayerAudioEvent[] = [];
  const vfxEvents: PlayerVfxEvent[] = [];
  const dealtLog: { req: DamageRequest; res: DamageResult }[] = [];
  const takenLog: { req: DamageRequest; res: DamageResult }[] = [];

  // Create a synchronous in-memory MessagePort pair so HUD protocol is verified deterministically.
  const engineListeners = new Set<(ev: MessageEvent) => void>();
  const frontendListeners = new Set<(ev: MessageEvent) => void>();

  const makePort = (
    ownListeners: Set<(ev: MessageEvent) => void>,
    peerListeners: Set<(ev: MessageEvent) => void>,
  ): MessagePort =>
    ({
      start() {},
      close() {},
      addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
        if (type === 'message' && typeof fn === 'function') {
          ownListeners.add(fn as (ev: MessageEvent) => void);
        }
      },
      removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
        if (type === 'message' && typeof fn === 'function') {
          ownListeners.delete(fn as (ev: MessageEvent) => void);
        }
      },
      postMessage(data: unknown) {
        const ev = { data: structuredClone(data) } as MessageEvent;
        for (const listener of peerListeners) {
          listener(ev);
        }
      },
    }) as unknown as MessagePort;

  const enginePort = makePort(engineListeners, frontendListeners);
  const frontendPort = makePort(frontendListeners, engineListeners);
  frontendPort.addEventListener('message', (ev) => {
    if (isPlayerHudStateMessage(ev.data)) {
      hudMessages.push(ev.data);
    }
  });

  const mockGameHost = {
    port: enginePort,
    presentationPort: frontendPort,
    app: { world },
    drawingBufferSize: () => ({ width: 1280, height: 720 }),
    setPointerLockAllowed: (allowed: boolean) => {
      pointerLockHistory.push(allowed);
    },
    gameProjection: {
      registerRead(def: GameReadDef) {
        reads.set(def.id, def);
        return () => {
          reads.delete(def.id);
        };
      },
      registerAction(def: GameActionDef) {
        actions.set(def.id, def);
        return () => {
          actions.delete(def.id);
        };
      },
    },
  } as unknown as GameHost;

  const plugin = createSoulsPlayerPlugin({
    spawn: { pos: [0, 0, 2.0], yawRad: Math.PI },
    modeGate: {
      isPlayModeActive: () => playMode,
      onRequestToggleMode: () => {
        playMode = !playMode;
      },
    },
    practiceDummy: {
      initialEnabled: true,
      initialAttacking: false,
      spawnPos: [0, 0, 0.3],
      secondarySpawnPos: [-3.2, 0, -0.5],
    },
    onAudioEvent: (ev) => audioEvents.push({ ...ev }),
    onVfxEvent: (ev) => vfxEvents.push({ ...ev }),
    onDamageDealt: (req, res) => dealtLog.push({ req, res }),
    onPlayerDamaged: (req, res) => takenLog.push({ req, res }),
    enableWebAudioFallback: false,
    projectionKey: 'test.souls.player',
    ...adapterOverrides,
  });

  const ctx = await createWorldContext(world, [gameHostPlugin(mockGameHost), plugin]);

  const controller = world.getResource(SoulsPlayerControllerResource);
  const service = ctx.get(SOULS_PLAYER_SERVICE_KEY) as SoulsPlayerRuntimeController;
  expect(service).toBe(controller);

  const harness: MountedHarness = {
    ctx,
    world,
    controller,
    cameraEntity: cameraEntity as never,
    reads,
    actions,
    hudMessages,
    pointerLockHistory,
    audioEvents,
    vfxEvents,
    dealtLog,
    takenLog,
    setPlayMode: (active: boolean) => {
      playMode = active;
    },
    requestHudSnapshot: () => {
      frontendPort.postMessage({
        channel: SOULS_HUD_STATE_CHANNEL,
        kind: 'request-snapshot',
      });
    },
    stepFrames: (count: number, dtSec = FIXED_DT) => {
      for (let i = 0; i < count; i += 1) {
        world.update(dtSec).unwrap();
      }
    },
    dispose: async () => {
      await ctx.fiber.dispose();
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

function sampleFrame(h: MountedHarness, frame: ReturnType<typeof inputFrame>, count = 1): void {
  h.world.insertResource(INPUT_SNAPSHOT_RESOURCE_KEY, frame);
  h.stepFrames(count);
}

describe('standard controllers in the scheduled player runtime', () => {
  it('lets reserved buttons unlock audio without firing gameplay or keyboard debug controls', () => {
    const world = new World();
    const toggleMode = vi.fn();
    const unlock = vi.fn(() => true);
    const c = new SoulsPlayerRuntimeController({
      world, adapter: resolveHostAdapterDefaults({
        modeGate: { isPlayModeActive: () => true, onRequestToggleMode: toggleMode },
        practiceDummy: { initialEnabled: false, initialAttacking: false, spawnPos: [0, 0, -4] },
      }),
      vfxService: { unlockWebAudio: unlock, beginSlash() {}, endSlash() {}, pushRibbonSample() {},
        emitVfxEvent: () => 0, enqueueAudioEvent: () => true },
    });
    try {
      const unused = [0, 3, 6, 8, 9, 10, 12, 13, 14, 15, 16];
      for (const b of unused) {
        world.insertResource(INPUT_SNAPSHOT_RESOURCE_KEY, inputFrame([padSlot(1, { held: [b], edges: [b] })]));
        world.update(FIXED_DT).unwrap();
        expect(c.getHudSnapshot()).toMatchObject({
          active: true, inputDevice: 'kbm', actionState: 'idle', estusCount: 5,
          lockOn: { active: false }, dummy: { enabled: false, attacking: false },
        });
      }
      expect(unlock).toHaveBeenCalledTimes(unused.length);
      expect(toggleMode).not.toHaveBeenCalled();
    } finally {
      c.dispose();
    }
  });

  it('retains taps between fixed ticks and never treats unplugging as a dodge or heavy release', async () => {
    const h = await mountPlayerKitHarness();
    const fsm = h.controller.getFsm();
    const idle = inputFrame([padSlot(1)]);
    h.world.insertResource(INPUT_SNAPSHOT_RESOURCE_KEY, inputFrame([padSlot(1, { held: [1], edges: [1] })]));
    h.stepFrames(1, FIXED_DT / 4);
    h.world.insertResource(INPUT_SNAPSHOT_RESOURCE_KEY, idle);
    h.stepFrames(1, FIXED_DT);
    h.stepFrames(1, FIXED_DT);
    expect(fsm.getState()).toBe('backstep');

    h.controller.reset();
    sampleFrame(h, inputFrame([padSlot(1, { held: [1] })]), 3);
    sampleFrame(h, inputFrame());
    expect(fsm.getState()).toBe('idle');
    sampleFrame(h, inputFrame([padSlot(1, { rt: 0.5 })]), 20);
    expect(fsm.getState()).toBe('r2_charge');
    sampleFrame(h, inputFrame([padSlot(2)]));
    expect(fsm.getState()).toBe('idle');
  });

  it('preserves a real Shift+mouse charge and releases it independently of RB', async () => {
    const h = await mountPlayerKitHarness();
    const idle = [padSlot(1)];
    sampleFrame(h, inputFrame(idle, { buttons: [true, false, false], downCodes: new Set(['ShiftLeft']) }), 4);
    sampleFrame(h, inputFrame(idle, { buttons: [true, false, false] }), 13);
    const fsm = h.controller.getFsm();
    expect(fsm.getState()).toBe('r2_charge');
    sampleFrame(h, inputFrame([padSlot(1, { held: [5], edges: [5] })]));
    expect(fsm.inputBuffer.getResolved()).toMatchObject({ r2Held: false, r2ReleaseEvent: 'partial' });
    expect(fsm.getState()).toBe('r2_1_full');
  });

  it('orbits without pointer lock, respects the overlay, and publishes the active device', async () => {
    let overlay = false;
    const h = await mountPlayerKitHarness({ modeGate: {
      isPlayModeActive: () => true, isOverlayOpen: () => overlay,
    } });
    const cam = h.controller.getCameraSolver();
    const yaw = cam.state.yawRad;
    sampleFrame(h, inputFrame([], { movementX: 60 }));
    expect(cam.state.yawRad).toBe(yaw);
    const orbit = inputFrame([padSlot(1, { axes: [0, 0, 1, 0] })]);
    sampleFrame(h, orbit);
    expect(cam.state.yawRad).toBeCloseTo(yaw - 3 * FIXED_DT);
    const padMessage = h.hudMessages.at(-1)!.state;
    expect(padMessage).toMatchObject({ inputDevice: 'gamepad', activeGamepadSlot: 1, pointerLocked: false });
    overlay = true;
    sampleFrame(h, inputFrame([padSlot(1, { axes: [1, 0, 1, 0], held: [5, 11], edges: [5, 11] })]));
    expect(cam.state.yawRad).toBeCloseTo(yaw - 3 * FIXED_DT);
    expect(h.controller.getFsm().getState()).toBe('idle');
    expect(h.controller.getLockOnSolver().state.active).toBe(false);
    overlay = false;
    sampleFrame(h, inputFrame([padSlot(1)], { pointerLocked: true, movementX: 8 }));
    expect(h.controller.getHudSnapshot()).toMatchObject({ inputDevice: 'kbm', hudPromptHidden: true });
    sampleFrame(h, orbit);
    expect(h.controller.getHudSnapshot()).toMatchObject({ inputDevice: 'gamepad', hudPromptHidden: false });
    sampleFrame(h, inputFrame());
    expect(h.hudMessages.at(-1)!.state.inputDevice).toBe('kbm');
    expect(padMessage.inputDevice).toBe('gamepad');
  });

  it('walks, jogs, rolls, backsteps and sprints through the same fixed-step gestures as the keyboard', async () => {
    const h = await mountPlayerKitHarness();
    const fsm = h.controller.getFsm();
    const move = (axes: [number, number, number, number], b = false) =>
      inputFrame([padSlot(1, { axes, held: b ? [1] : [] })]);
    sampleFrame(h, move([0.25, 0, 0, 0]));
    expect(fsm.getState()).toBe('walk');
    sampleFrame(h, inputFrame([padSlot(1, { axes: [0.25, 0, 0, 0] })], { downCodes: new Set(['KeyW']) }));
    expect(fsm.getState()).toBe('jog');
    expect(fsm.inputBuffer.getResolved()).toMatchObject({ moveForward: 1, moveRight: 0, walkHeld: false });
    sampleFrame(h, move([0, -1, 0, 0], true), 10);
    sampleFrame(h, move([0, -1, 0, 0]));
    expect(fsm.getState()).toBe('roll');
    h.controller.reset();
    sampleFrame(h, move([0, 0, 0, 0], true), 2);
    sampleFrame(h, move([0, 0, 0, 0]));
    expect(fsm.getState()).toBe('backstep');
    h.controller.reset();
    sampleFrame(h, move([0, -1, 0, 0], true), 11);
    expect(fsm.getState()).toBe('sprint');
    sampleFrame(h, inputFrame([padSlot(1, { axes: [0, -1, 0, 0], held: [1, 5] })]));
    expect(fsm.getState()).toBe('run_r1');
  });

  it('toggles with R3 and switches targets only once per stick flick', async () => {
    const h = await mountPlayerKitHarness({
      spawn: { pos: [0, 0, 5], yawRad: Math.PI },
      practiceDummy: { initialEnabled: true, spawnPos: [0, 0, 0], secondarySpawnPos: [-3.5, 0, 0] },
    });
    const toggle = inputFrame([padSlot(1, { held: [11], edges: [11] })]);
    const stick = (rx: number) => inputFrame([padSlot(1, { axes: [0, 0, rx, 0] })]);
    const lock = h.controller.getLockOnSolver().state;
    sampleFrame(h, toggle);
    const firstTarget = lock.targetId;
    expect(lock.active).toBe(true);
    sampleFrame(h, stick(-1), 30);
    expect(lock.switchPulseSeq).toBe(1);
    expect(lock.targetId).not.toBe(firstTarget);
    sampleFrame(h, stick(0));
    sampleFrame(h, stick(1));
    expect(lock.targetId).toBe(firstTarget);
    expect(lock.switchPulseSeq).toBe(2);
    sampleFrame(h, toggle);
    expect(lock.active).toBe(false);
  });

  it('keeps pad light attack independent of Shift and sends hit, charge and Estus rumble', async () => {
    const h = await mountPlayerKitHarness({
      spawn: { pos: [0, 0, 1.5], yawRad: Math.PI },
      practiceDummy: { initialEnabled: true, spawnPos: [0, 0, 0] },
    });
    const feedback = createGamepadFeedback();
    h.world.insertResource(GAMEPAD_FEEDBACK_KEY, feedback);
    // Cover the different blade arcs so these assertions measure feedback on contact.
    h.controller.registerHurtbox({
      targetId: 'test-strike-volume', owner: h.controller.getPracticeDummy().getPrimaryInstance().rootEntity,
      worldBottom: [0, 0, 0], worldTop: [0, 3, 0], radius: 3, active: true,
    });
    const rumble = () => feedback.drainIntents().map((i) => i.kind === 'play' && [i.target.index, i.effect.durationMs]);
    const fsm = h.controller.getFsm();
    const idle = inputFrame([padSlot(1)]);
    const shift = { downCodes: new Set(['ShiftLeft']) };
    sampleFrame(h, inputFrame([padSlot(1)], shift));
    h.controller.triggerLockToggle();
    sampleFrame(h, inputFrame([padSlot(1, { held: [5], edges: [5] })], shift));
    expect(fsm.getState()).toBe('r1_1');
    expect(h.controller.getHudSnapshot().inputDevice).toBe('gamepad');
    sampleFrame(h, idle, 50);
    expect(rumble()).toContainEqual([1, 75]);

    h.controller.reset();
    h.controller.triggerLockToggle();
    sampleFrame(h, inputFrame([padSlot(1, { rt: 0.35 })]), 4);
    sampleFrame(h, inputFrame([padSlot(1, { rt: 0.2 })]));
    expect(fsm.getState()).toBe('r2_1_tap');
    sampleFrame(h, idle, 70);
    expect(rumble()).toContainEqual([1, 130]);

    h.controller.reset();
    h.controller.triggerLockToggle();
    const trigger = inputFrame([padSlot(1, { rt: 0.6 })]);
    sampleFrame(h, trigger, 20);
    expect(fsm.getState()).toBe('r2_charge');
    sampleFrame(h, trigger, 23);
    expect(fsm.getState()).toBe('r2_1_full');
    expect(rumble()).toEqual([[1, 165]]);
    sampleFrame(h, idle, 80);
    expect(rumble()).toContainEqual([1, 165]);

    h.controller.reset();
    fsm.setHp(300);
    sampleFrame(h, inputFrame([padSlot(1, { held: [2], edges: [2] })]));
    expect(fsm.getState()).toBe('estus_drink');
    sampleFrame(h, idle, 70);
    expect(fsm.getEstusCount()).toBe(4);
    expect(rumble()).toEqual([[1, 90]]);
  });

  it('drains results once per update even outside play, and rumbles for guard, hurt and death', async () => {
    const h = await mountPlayerKitHarness();
    const feedback = createGamepadFeedback();
    const poll = vi.spyOn(feedback, 'readResults');
    h.world.insertResource(GAMEPAD_FEEDBACK_KEY, feedback);
    h.setPlayMode(false);
    h.stepFrames(4);
    expect(poll).toHaveBeenCalledTimes(4);
    h.setPlayMode(true);
    const guard = inputFrame([padSlot(1, { held: [4] })]);
    sampleFrame(h, guard);
    expect(h.controller.getFsm().getState()).toBe('guard_idle');
    const req: DamageRequest = { attacker: h.controller.getPracticeDummy().getPrimaryInstance().rootEntity,
      target: h.controller.getPlayerEntity(), attackId: 'impact', physicalDamage: 15, poiseDamage: 30,
      staminaDamage: 80, hitWorldPos: [0, 1, 0], hitDirXZ: [0, 0, 1], impactTier: 'light' };
    const impact = (outcome: DamageResult['outcome'], durationMs: number) => {
      expect(h.controller.applyIncomingDamage(req).outcome).toBe(outcome);
      expect(feedback.drainIntents()).toMatchObject([{ target: { index: 1 }, effect: { durationMs } }]);
    };
    impact('guarded', 95);
    sampleFrame(h, guard, 35);
    h.controller.getFsm().setStamina(1);
    impact('guard_broken', 210);
    h.controller.reset();
    sampleFrame(h, inputFrame([padSlot(1, { axes: [0, -0.2, 0, 0] })]), 20);
    impact('staggered', 120);
    h.controller.getFsm().setHp(1);
    impact('killed', 280);
  });
});

describe('player runtime assembly & headless ECS integration', () => {
  it('validates runtime Pack definition & GUID parity with KIT_PLUGIN_GUIDS.playerController', async () => {
    const validation = validatePackDefinition(runtimePack);
    expect(validation.ok).toBe(true);

    const built = await runtimePack.build({
      packageId: KIT_PACKAGE_IDS.runtime,
      readByGuid: () => undefined as never,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const pluginKey = 'plugin/souls-player-controller';
    expect(built.value[pluginKey]).toBeDefined();
    expect(guidText(kitAssetGuid(KIT_PACKAGE_IDS.runtime, pluginKey))).toBe(
      guidText(KIT_PLUGIN_GUIDS.playerController),
    );
  });

  it('mounts cleanly in a ForgeAX World, spawns KCC + 22-joint rig + dual dummies, and registers gameProjection', async () => {
    const h = await mountPlayerKitHarness();

    // Verify KCC root entity has RigidBody + Collider + CharacterController at restCenterOffsetYM.
    const playerEntity = h.controller.getPlayerEntity();
    expect(h.world.hasComponent(playerEntity, RigidBody)).toBe(true);
    expect(h.world.hasComponent(playerEntity, Collider)).toBe(true);
    expect(h.world.hasComponent(playerEntity, CharacterController)).toBe(true);

    const tf = h.world.get(playerEntity, Transform).unwrap();
    expect(tf.pos[0]).toBeCloseTo(0, 4);
    expect(tf.pos[1]).toBeCloseTo(PLAYER_CAPSULE_CONTRACT.restCenterOffsetYM, 4);
    expect(tf.pos[2]).toBeCloseTo(2.0, 4);

    // Verify dual Practice Dummies with single torso (+1.35m) lock-on socket.
    const dummy = h.controller.getPracticeDummy();
    expect(dummy.getInstances().length).toBe(2);
    const primaryTarget = dummy.getLockableTargets()[0]!;
    expect(primaryTarget.sockets.map((s) => s.socketId)).toEqual(['torso']);
    expect(primaryTarget.sockets[0]!.localOffset[1]).toBeCloseTo(1.35, 5);
    const secondaryTargetInit = dummy.getLockableTargets()[1]!;
    expect(secondaryTargetInit.sockets.map((s) => s.socketId)).toEqual(['torso']);
    expect(secondaryTargetInit.sockets[0]!.localOffset[1]).toBeCloseTo(1.35, 5);

    // Verify read-only gameProjection is registered and returns valid telemetry.
    const readDef = h.reads.get('test.souls.player');
    expect(readDef).toBeDefined();
    h.stepFrames(2);
    const projected = (await readDef!.read()) as unknown as PlayerTelemetrySnapshot;
    expect(projected.active).toBe(true);
    expect(projected.hp).toBe(1000);
    expect(projected.stamina).toBe(130);
    expect(projected.estusCount).toBe(5);
    expect(projected.dummy.enabled).toBe(true);
    expect(projected.dummy.hp).toBe(PRACTICE_DUMMY_CONTRACT.maxHp);

    // Verify HUD request-snapshot handshake over MessagePort.
    const countBefore = h.hudMessages.length;
    h.requestHudSnapshot();
    expect(h.hudMessages.length).toBe(countBefore + 1);
    expect(h.hudMessages.at(-1)!.state.active).toBe(true);
  });

  it('respects modeGate zero-conflict isolation when inactive and restores cleanly when active', async () => {
    const h = await mountPlayerKitHarness({}, false);
    const camBefore = h.world.get(h.cameraEntity, Transform).unwrap();
    const initCamPos = [camBefore.pos[0], camBefore.pos[1], camBefore.pos[2]];

    h.stepFrames(5);

    // Inactive mode: camera untouched, pointerLock disallowed, dummy hidden.
    const camAfter = h.world.get(h.cameraEntity, Transform).unwrap();
    expect(camAfter.pos[0]).toBeCloseTo(initCamPos[0]!, 5);
    expect(camAfter.pos[1]).toBeCloseTo(initCamPos[1]!, 5);
    expect(camAfter.pos[2]).toBeCloseTo(initCamPos[2]!, 5);
    expect(h.pointerLockHistory.at(-1)).toBe(false);
    const dummyVis = h.world.get(h.controller.getPracticeDummy().getPrimaryInstance().rootEntity, Visibility).unwrap();
    expect(dummyVis.state).toBe(VisibilityStateValue.hidden);

    // Switch into Play mode: camera snaps behind player, pointerLock allowed, HUD active.
    h.setPlayMode(true);
    h.stepFrames(2);
    expect(h.pointerLockHistory.at(-1)).toBe(true);
    expect(h.hudMessages.at(-1)!.state.active).toBe(true);
    const dummyVisActive = h.world
      .get(h.controller.getPracticeDummy().getPrimaryInstance().rootEntity, Visibility)
      .unwrap();
    expect(dummyVisActive.state).toBe(VisibilityStateValue.visible);

    // Switch back out of Play mode: HUD receives active=false immediately.
    h.setPlayMode(false);
    h.stepFrames(1);
    expect(h.pointerLockHistory.at(-1)).toBe(false);
    expect(h.hudMessages.at(-1)!.state.active).toBe(false);
  });

  it('toggles lock-on via Q/MMB, ignores mouse flick, and switches targets via mouse wheel', async () => {
    const h = await mountPlayerKitHarness({
      spawn: { pos: [0, 0, 5.0], yawRad: Math.PI },
      practiceDummy: {
        initialEnabled: true,
        spawnPos: [0, 0, 0.0],
        secondarySpawnPos: [-3.5, 0, 0.0],
      },
    });
    h.stepFrames(3);

    // 1. Acquire lock-on onto primary dummy (centered ahead at [0, 0, 0]) via Q/MMB toggle.
    const toggle = h.controller.triggerLockToggle();
    expect(toggle.action).toBe('acquired');
    const firstLock = h.controller.getLockOnSolver().state;
    expect(firstLock.active).toBe(true);
    expect(firstLock.targetId).toBe('practice_dummy_primary');
    expect(firstLock.socketId).toBe('torso');

    // 2. Horizontal mouse flick MUST NOT switch locked target.
    h.controller.setSyntheticInput({ mouseDeltaX: 120 });
    h.stepFrames(2);
    h.controller.setSyntheticInput({ mouseDeltaX: -120 });
    h.stepFrames(2);
    h.controller.setSyntheticInput(null);

    const afterFlick = h.controller.getLockOnSolver().state;
    expect(afterFlick.active).toBe(true);
    expect(afterFlick.targetId).toBe('practice_dummy_primary');
    expect(afterFlick.socketId).toBe('torso');
    expect(afterFlick.switchPulseSeq).toBe(0);

    // 3. Mouse wheel switches locked target cleanly to secondary dummy (`torso`).
    h.controller.setSyntheticInput({ wheelDelta: -120 });
    h.stepFrames(1);
    h.controller.setSyntheticInput(null);

    const switchedTarget = h.controller.getLockOnSolver().state;
    expect(switchedTarget.active).toBe(true);
    expect(switchedTarget.targetId).toBe('practice_dummy_secondary');
    expect(switchedTarget.socketId).toBe('torso');
    expect(switchedTarget.switchPulseSeq).toBe(1);

    // 4. Wait past 220ms cooldown, then mouse wheel switches back to primary dummy (`torso`).
    h.stepFrames(16);
    h.controller.setSyntheticInput({ wheelDelta: 120 });
    h.stepFrames(1);
    h.controller.setSyntheticInput(null);

    const switchedBack = h.controller.getLockOnSolver().state;
    expect(switchedBack.active).toBe(true);
    expect(switchedBack.targetId).toBe('practice_dummy_primary');
    expect(switchedBack.socketId).toBe('torso');
    expect(switchedBack.switchPulseSeq).toBe(2);

    // 5. Let locked camera center on primary, then Q/MMB toggle immediately unlocks to free camera and toggles back on.
    h.stepFrames(25);
    h.controller.setSyntheticInput({ lockTogglePulse: true });
    h.stepFrames(1);
    h.controller.setSyntheticInput(null);
    expect(h.controller.getLockOnSolver().state.active).toBe(false);

    h.controller.setSyntheticInput({ lockTogglePulse: true });
    h.stepFrames(1);
    h.controller.setSyntheticInput(null);

    const reacquired = h.controller.getLockOnSolver().state;
    expect(reacquired.active).toBe(true);
    expect(reacquired.targetId).toBe('practice_dummy_primary');
    expect(reacquired.socketId).toBe('torso');
  });

  it('executes R1 combo hitting practice dummy with damage, hitstop, VFX/Audio, and 2.0s auto-respawn on death', async () => {
    const h = await mountPlayerKitHarness({
      spawn: { pos: [0, 0, 1.5], yawRad: Math.PI },
      practiceDummy: {
        initialEnabled: true,
        spawnPos: [0, 0, 0.0],
      },
    });
    h.stepFrames(2);

    // Lock onto dummy and press LMB to swing R1-1.
    h.controller.triggerLockToggle();
    h.controller.setSyntheticInput({ lmbHeld: true });
    h.stepFrames(2);
    h.controller.setSyntheticInput({ lmbHeld: false });

    let sawHitstop = false;
    for (let f = 0; f < 45; f += 1) {
      h.stepFrames(1);
      if (h.controller.getFsm().getHitstopRemainingSec() > 0) {
        sawHitstop = true;
      }
    }

    const dummyPrimary = h.controller.getPracticeDummy().getPrimaryInstance();
    expect(h.dealtLog.length).toBeGreaterThanOrEqual(1);
    expect(dummyPrimary.hp).toBeLessThan(PRACTICE_DUMMY_CONTRACT.maxHp);
    expect(sawHitstop).toBe(true);
    expect(h.vfxEvents.some((e) => e.kind === 'hit_sparks')).toBe(true);
    expect(h.audioEvents.some((e) => e.kind === 'sword_hit_flesh')).toBe(true);

    // Kill dummy directly and verify 2.0s auto-respawn back to full 2000 HP.
    const killRes = h.controller.getPracticeDummy().applyDamage(dummyPrimary.targetId, {
      attacker: h.controller.getPlayerEntity(),
      target: dummyPrimary.rootEntity,
      attackId: 'lethal_test',
      physicalDamage: 5000,
      poiseDamage: 80,
      staminaDamage: 80,
      hitWorldPos: [0, 1.2, 0],
      hitDirXZ: [0, 0, -1],
      impactTier: 'heavy',
    });
    expect(killRes?.outcome).toBe('killed');
    expect(dummyPrimary.dead).toBe(true);
    expect(dummyPrimary.hp).toBe(0);

    // Step 1.5s -> still dead.
    h.stepFrames(90);
    expect(dummyPrimary.dead).toBe(true);

    // Step another 0.6s (total 2.1s >= 2.0s) -> auto-respawned at full 2000 HP!
    h.stepFrames(36);
    expect(dummyPrimary.dead).toBe(false);
    expect(dummyPrimary.hp).toBe(PRACTICE_DUMMY_CONTRACT.maxHp);
  });

  it('verifies dummy timed swing -> 70% greatsword guard, guard-break on low stamina, roll i-frames, and Estus heal', async () => {
    const h = await mountPlayerKitHarness({
      spawn: { pos: [0, 0, 1.6], yawRad: Math.PI },
      practiceDummy: {
        initialEnabled: true,
        initialAttacking: true,
        spawnPos: [0, 0, 0.0],
      },
    });

    // 1. Hold RMB to guard facing the dummy; step through 0.70s telegraph into active swing (~0.75s = 45 frames).
    h.controller.setSyntheticInput({ rmbHeld: true });
    h.stepFrames(50);

    // Expect dummy swing landed and was 70% guarded (`180 * 0.30 = 54` HP damage).
    expect(h.takenLog.length).toBe(1);
    const guardHit = h.takenLog[0]!;
    expect(guardHit.res.outcome).toBe('guarded');
    expect(guardHit.res.hpDamageApplied).toBeCloseTo(54, 1);
    expect(guardHit.res.staminaDamageApplied).toBeGreaterThan(0);
    expect(h.vfxEvents.some((e) => e.kind === 'guard_sparks')).toBe(true);
    expect(h.audioEvents.some((e) => e.kind === 'guard_clang')).toBe(true);

    // 2. Drain player stamina very low and wait for the next 3.0s dummy swing -> guard_break!
    h.controller.setSyntheticInput({ rmbHeld: true });
    // Advance close to next swing (~2.2s = 132 frames), then set stamina low right before active window.
    h.stepFrames(125);
    h.controller.getFsm().setStamina(5);
    h.stepFrames(65);

    expect(h.takenLog.length).toBe(2);
    expect(h.takenLog[1]!.res.outcome).toBe('guard_broken');
    expect(h.vfxEvents.some((e) => e.kind === 'guard_break_ring')).toBe(true);
    expect(h.audioEvents.some((e) => e.kind === 'guard_break')).toBe(true);

    // 3. Roll i-frames evade an incoming dummy attack completely.
    h.controller.setDummyAttacking(false);
    h.controller.setSyntheticInput(null);
    h.stepFrames(90); // Recover cleanly from guard_break + regain stamina.
    const hpBeforeRoll = h.controller.getFsm().getHp();

    // Tap Space (<180ms) with forward direction to enter roll (F1-F13 i-frames).
    h.controller.setSyntheticInput({ moveForward: 1, spaceHeld: true });
    h.stepFrames(2);
    h.controller.setSyntheticInput({ moveForward: 1, spaceHeld: false });
    h.stepFrames(3);
    expect(h.controller.getFsm().isIFramesActive()).toBe(true);

    const rollEvade = h.controller.applyIncomingDamage({
      attacker: h.controller.getPracticeDummy().getPrimaryInstance().rootEntity,
      target: h.controller.getPlayerEntity(),
      attackId: 'iframe_check',
      physicalDamage: 180,
      poiseDamage: 32,
      staminaDamage: 95,
      hitWorldPos: [0, 1.2, 1.6],
      hitDirXZ: [0, 0, 1],
      impactTier: 'medium',
    });
    expect(rollEvade.outcome).toBe('evaded_iframes');
    expect(rollEvade.hpDamageApplied).toBe(0);
    expect(h.controller.getFsm().getHp()).toBeCloseTo(hpBeforeRoll, 4);

    // 4. Estus Flask heal (`R` key) restores HP after F39 drink consumption.
    h.controller.setSyntheticInput(null);
    h.stepFrames(40); // Finish roll cleanly.
    h.controller.getFsm().setHp(350);
    const estusBefore = h.controller.getFsm().getEstusCount();

    h.controller.setSyntheticInput({ estusHeld: true });
    h.stepFrames(2);
    h.controller.setSyntheticInput(null);
    h.stepFrames(95); // Past F39 consumption + 0.55s HoT heal completion.

    expect(h.controller.getFsm().getEstusCount()).toBe(estusBefore - 1);
    expect(h.controller.getFsm().getHp()).toBeGreaterThan(700);
  });

  it('supports external boss/enemy registration, PhysicsWorld 5-ray spring-arm pull-in, and clean teardown', async () => {
    const h = await mountPlayerKitHarness({
      spawn: { pos: [0, 0, 3.0], yawRad: Math.PI },
      practiceDummy: { initialEnabled: false, spawnPos: [0, 0, -5.0] },
    });

    // Inject mock PhysicsWorldResource to verify 5-ray spring-arm camera pull-in.
    h.world.insertResource(PhysicsWorldResource, {
      hasBody: () => false,
      raycast: () => ({
        entity: 999,
        point: [0, 1.5, 4.0],
        normal: [0, 0, -1],
        timeOfImpact: 0.9,
      }),
    } as never);

    // Register an external enemy target + hurtbox cleanly via service API.
    const bossEntity = h.world
      .spawn({ component: Transform, data: { pos: [0, 0, -2.0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } })
      .unwrap();
    const unregTarget = h.controller.registerTarget({
      targetId: 'external_boss',
      entity: bossEntity,
      enabled: true,
      priorityBias: 0.2,
      maxAcquireRangeM: 25,
      maxMaintainRangeM: 32,
      sockets: [{ socketId: 'chest', localOffset: [0, 2.2, 0], enabled: true }],
      getHpRatio: () => 0.75,
    });

    h.stepFrames(3);
    const tel = h.controller.getTelemetry();
    expect(tel.camera.occluded).toBe(true);
    expect(tel.camera.armLength).toBeLessThan(1.0);
    expect(tel.camera.playerOpacity).toBeLessThan(1.0);

    // Clear raycast obstruction -> lock-on acquires external_boss:chest!
    h.world.insertResource(PhysicsWorldResource, {
      hasBody: () => false,
      raycast: () => undefined,
    } as never);
    const acquired = h.controller.triggerLockToggle();
    expect(acquired).toEqual({
      action: 'acquired',
      targetId: 'external_boss',
      socketId: 'chest',
    });

    unregTarget();
    h.stepFrames(1);
    expect(h.controller.getLockOnSolver().state.active).toBe(false);

    // Dispose via ctx.stop() removes projection & controller resource cleanly.
    await h.dispose();
    activeHarnesses.pop();
    expect(h.reads.has('test.souls.player')).toBe(false);
    expect(h.world.hasResource(SoulsPlayerControllerResource)).toBe(false);
  });
});
