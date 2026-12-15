import { createGamepadFeedback, GAMEPAD_FEEDBACK_CAPACITY, type GamepadFeedbackTarget } from '@forgeax/engine/input';
import type { GameHost } from '@forgeax/engine/app';
import { mountUi, type UiInstance } from '@forgeax/engine/ui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SoulsCameraSolver } from '../camera/camera-solver.ts';
import { classifyGamepadBrand, GamepadInputAdapter } from '../core/gamepad-adapter.ts';
import { GamepadHapticsDriver } from '../core/gamepad-haptics.ts';
import { SOULS_HUD_STATE_CHANNEL } from '../contracts/combat-contract.ts';
import {
  createDefaultPlayerHudSnapshot, createSoulsHudRuntime, isPlayerHudStateMessage,
  SOULS_HUD_CONTROL_HINT_PS5, SOULS_HUD_CONTROL_HINT_TEXT, SOULS_HUD_CONTROL_HINT_XBOX,
} from '../hud/index.ts';
import { inputFrame, padSlot } from './gamepad-fixture.ts';

vi.mock('@forgeax/engine/ui', async (original) => ({
  ...await original<typeof import('@forgeax/engine/ui')>(), mountUi: vi.fn(),
}));

describe('standard gamepad input', () => {
  const axes = (lx: number, ly: number, rx = 0, ry = 0) =>
    inputFrame([padSlot(0, { axes: [lx, ly, rx, ry] })]);

  it('rejects drift radially and preserves direction independently of walk/jog speed', () => {
    const gp = new GamepadInputAdapter();
    for (const [x, y] of [[0, 0], [0.09, 0.11], [0.15, 0]]) {
      expect(gp.sample(axes(x, y), false)).toMatchObject({
        moveRight: 0, moveForward: 0, walkIntent: false, hasAnyActivity: false,
      });
    }
    const threshold = 0.15 + 0.44 * (0.96 - 0.15);
    for (const len of [0.15001, 0.2, threshold, threshold + 0.00001, 0.96, 1]) {
      gp.sample(axes(len, 0), false);
      expect(gp.moveRight).toBeCloseTo(1);
      expect(gp.walkIntent).toBe(len <= threshold);
      expect(gp.hasAnyActivity).toBe(true);
    }
    for (const angle of [0.32, 2.39, 3.63, 5.47]) {
      for (const len of [0.25, 0.8]) {
        gp.sample(axes(Math.cos(angle) * len, -Math.sin(angle) * len), false);
        expect(gp.moveRight).toBeCloseTo(Math.cos(angle), 12);
        expect(gp.moveForward).toBeCloseTo(Math.sin(angle), 12);
      }
    }
    expect(gp.sample(axes(0, -1), false).moveForward).toBe(1);
  });

  it('applies a radial square curve and saturates yaw and pitch in mouse-look directions', () => {
    const gp = new GamepadInputAdapter();
    expect(gp.sample(axes(0, 0, 0.14), false).hasAnyActivity).toBe(false);
    expect(gp.sample(axes(0, 0, 0.08, 0.1), false)).toMatchObject({
      stickYawRateRadPerSec: 0, stickPitchRateRadPerSec: 0,
    });
    const half = 0.14 + (0.96 - 0.14) * 0.5;
    gp.sample(axes(0, 0, half * 0.6, half * 0.8), false);
    expect(gp.stickYawRateRadPerSec).toBeCloseTo(-0.6 * 0.25 * 3, 12);
    expect(gp.stickPitchRateRadPerSec).toBeCloseTo(0.8 * 0.25 * 2.1, 12);
    for (const edge of [0.96, 1]) {
      expect(gp.sample(axes(0, 0, edge), false).stickYawRateRadPerSec).toBeCloseTo(-3);
      expect(gp.sample(axes(0, 0, 0, -edge), false).stickPitchRateRadPerSec).toBeCloseTo(-2.1);
    }
  });

  it('emits exactly one switch per flick and rearms on center, unlock or disconnect', () => {
    const gp = new GamepadInputAdapter();
    const flick = (rx: number, locked = true) => gp.sample(axes(0, 0, rx), locked).lockSwitchPulse;
    expect([0.64, 0.65, 1, 0.29, -1, -0.28, -0.65, -1].map((rx) => flick(rx)))
      .toEqual([0, 1, 0, 0, 0, 0, -1, 0]);
    expect(flick(1, false)).toBe(0);
    expect(flick(1)).toBe(1);
    gp.sample(inputFrame(), true);
    expect(flick(-1)).toBe(-1);
  });

  it('presses RT at 0.35, releases at 0.20, and supports digital-only triggers', () => {
    const gp = new GamepadInputAdapter();
    const held = (rt: number, digital = false) => gp.sample(inputFrame([
      padSlot(0, { rt, held: digital ? [7] : [] }),
    ]), false).heavyAttackHeld;
    expect([0.34, 0.35, 0.32, 0.201, 0.20, 0.30].map((rt) => held(rt)))
      .toEqual([false, true, true, true, false, false]);
    expect(held(0, true)).toBe(true);
    expect(held(0)).toBe(false);
  });

  it('latches by activity across four slots and clears latches for a new attachment', () => {
    const gp = new GamepadInputAdapter();
    const idle = padSlot(0);
    const moving = padSlot(1, { axes: [0, -1, 0.9, 0], rt: 0.5 });
    const blocked = padSlot(2, { standard: false, held: [5], edges: [5] });
    const outside = padSlot(4, { edges: [5] });
    expect(gp.sample(inputFrame([outside, blocked, idle, padSlot(1)]), true).activeSlot).toBe(0);
    expect(gp.sample(inputFrame([idle, moving]), true)).toMatchObject({
      activeSlot: 1, moveForward: 1, lockSwitchPulse: 1, heavyAttackHeld: true,
      feedbackTarget: { index: 1, generation: 1 }, dualRumble: true,
    });
    gp.sample(inputFrame([idle, padSlot(1, { generation: 2, axes: [0, 0, 0.9, 0], rt: 0.25 })]), true);
    expect(gp).toMatchObject({ activeSlot: 1, lockSwitchPulse: 1, heavyAttackHeld: false });
    expect(gp.sample(inputFrame([idle, padSlot(1)]), true).activeSlot).toBe(1);
    expect(gp.sample(inputFrame([padSlot(3, { edges: [0] }), moving]), true).activeSlot).toBe(3);
    expect(gp.sample(inputFrame([idle, blocked, outside]), true).activeSlot).toBe(0);
    expect(gp.sample(inputFrame([blocked, outside]), true)).toMatchObject({
      connected: false, activeSlot: -1, feedbackTarget: undefined, dualRumble: false, hasAnyActivity: false,
      moveForward: 0, lockTogglePulse: false, lockSwitchPulse: 0, heavyAttackHeld: false,
    });
  });

  it('maps only combat buttons, and keeps lock and audio edges separate from holds', () => {
    const gp = new GamepadInputAdapter();
    for (let b = 0; b <= 16; b++) {
      const snap = inputFrame([padSlot(1, { held: [b], edges: [b] })]);
      expect(gp.sample(snap, false)).toBe(gp);
      expect(gp).toMatchObject({
        rollSprintHeld: b === 1, estusHeld: b === 2, guardHeld: b === 4, lightAttackHeld: b === 5,
        heavyAttackHeld: b === 7, lockTogglePulse: b === 11, lockSwitchPulse: 0, walkIntent: false,
        moveRight: 0, moveForward: 0, anyButtonJustPressed: true,
        hasAnyActivity: [1, 2, 4, 5, 7, 11].includes(b),
      });
      const held = gp.sample(inputFrame([padSlot(1, { held: [b] })]), false);
      expect(held.lockTogglePulse).toBe(false);
      expect(held.anyButtonJustPressed).toBe(false);
    }
  });

  it.each([
    ['DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)', 'playstation'],
    ['Wireless Controller', 'playstation'],
    ['Sony DualShock 4', 'playstation'],
    ['Vendor: 054C Product: 09cc', 'playstation'],
    ['Xbox Wireless Controller', 'xbox'],
    ['Xbox 360 Controller (XInput STANDARD GAMEPAD)', 'xbox'],
    ['Generic USB Joystick', 'xbox'],
  ])('classifies %s as %s', (id, style) => expect(classifyGamepadBrand(id)).toBe(style));

  it('integrates camera rates per second, adds mouse deltas, honors invert Y and cancels recenter', () => {
    const gp = new GamepadInputAdapter().sample(axes(0, 0, 0.6, 0.8), false);
    const yawRate = gp.stickYawRateRadPerSec;
    const pitchRate = gp.stickPitchRateRadPerSec;
    for (const invertY of [false, true]) {
      for (const fps of [30, 60, 120]) {
        const cam = new SoulsCameraSolver({ invertY }, [0, 0, 0], Math.PI);
        const initialPitch = cam.state.pitchRad;
        cam.triggerRecenter(0);
        for (let i = 0; i < fps / 3; i++) {
          cam.step({ dt: 1 / fps, playerPos: [0, 0, 0], mouseDeltaX: i === 0 ? 5 : 0,
            mouseDeltaY: i === 0 ? 4 : 0, stickYawRateRadPerSec: yawRate, stickPitchRateRadPerSec: pitchRate });
        }
        const cfg = cam.config;
        expect(cam.state.yawRad).toBeCloseTo(yawRate / 3 - 5 * cfg.mouseSensYaw * cfg.mouseSensitivityScale, 10);
        expect(cam.state.pitchRad).toBeCloseTo(initialPitch + (invertY ? -1 : 1)
          * (pitchRate / 3 + 4 * cfg.mouseSensPitch * cfg.mouseSensitivityScale), 10);
        expect(cam.state.recentering).toBe(false);
        expect(cam.manualOverrideTimer).toBe(cfg.manualOverrideCooldownSec);
        cam.step({ dt: 0.1, playerPos: [0, 0, 0], stickYawRateRadPerSec: 1e-5 });
        expect(cam.manualOverrideTimer).toBeCloseTo(cfg.manualOverrideCooldownSec - 0.1);
      }
    }
  });
});

describe('combat rumble', () => {
  const target: GamepadFeedbackTarget = { index: 1, attachment: 1, generation: 1 };
  it.each([
    ['light_hit', 0.28, 0.42, 75], ['heavy_hit', 0.62, 0.55, 130],
    ['charge_release', 0.78, 0.70, 165], ['guard_clang', 0.38, 0.68, 95],
    ['guard_break', 0.85, 0.55, 210], ['player_hurt', 0.55, 0.35, 120],
    ['player_death', 0.90, 0.40, 280], ['estus_drink', 0.12, 0.26, 90],
  ] as const)('sends %s to the sampled attachment', (kind, strongMagnitude, weakMagnitude, durationMs) => {
    const driver = new GamepadHapticsDriver();
    const feedback = createGamepadFeedback();
    driver.beginFrame(feedback, 1 / 60);
    driver.play(kind, 'gamepad', target, true);
    expect(feedback.drainIntents()).toEqual([{
      id: 1, kind: 'play', target, effect: { strongMagnitude, weakMagnitude, durationMs },
    }]);
  });

  it('preempts only with higher priority until cooldown expires, independently of frame and target identity', () => {
    const driver = new GamepadHapticsDriver();
    const feedback = createGamepadFeedback();
    driver.beginFrame(feedback, 0);
    driver.play('light_hit', 'gamepad', target, true);
    driver.play('heavy_hit', 'gamepad', target, true);
    driver.play('guard_clang', 'gamepad', { ...target }, true);
    driver.play('estus_drink', 'gamepad', target, true);
    expect(feedback.drainIntents()).toHaveLength(2);
    driver.beginFrame(feedback, 0.129);
    driver.play('light_hit', 'gamepad', target, true);
    expect(feedback.drainIntents()).toHaveLength(0);
    driver.beginFrame(feedback, 0.001);
    driver.play('light_hit', 'gamepad', target, true);
    driver.play('guard_break', 'gamepad', target, true);
    driver.play('light_hit', 'gamepad', { ...target, index: 0 }, true);
    driver.play('charge_release', 'gamepad', target, true);
    driver.play('estus_drink', 'gamepad', { ...target, generation: 2 }, true);
    expect(feedback.drainIntents()).toHaveLength(4);
  });

  it('suppresses unavailable outputs and releases result capacity on quiet or keyboard frames', () => {
    const driver = new GamepadHapticsDriver();
    const feedback = createGamepadFeedback();
    const poll = vi.spyOn(feedback, 'readResults');
    driver.beginFrame(undefined, 1);
    driver.play('guard_break', 'gamepad', target, true);
    driver.beginFrame(feedback, 1);
    driver.play('light_hit', 'kbm', target, true);
    driver.play('light_hit', 'gamepad', undefined, true);
    driver.play('light_hit', 'gamepad', target, false);
    expect(feedback.drainIntents()).toEqual([]);
    for (let i = 0; i < GAMEPAD_FEEDBACK_CAPACITY * 2; i++) {
      const admission = feedback.play(target, { durationMs: 75, strongMagnitude: 0.28, weakMagnitude: 0.42 });
      expect(admission.ok).toBe(true);
      if (admission.ok) feedback.acceptResults([{ id: admission.id, status: 'complete' }]);
      driver.beginFrame(feedback, 1 / 60);
    }
    expect(poll).toHaveBeenCalledTimes(1 + GAMEPAD_FEEDBACK_CAPACITY * 2);
    expect(feedback.readResults()).toEqual([]);
  });
});

describe('HUD control glyphs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('paints both labels when the device, active slot or connected pad changes', () => {
    const item = () => ({ style: {} as Record<string, string>, textContent: '', setAttribute: vi.fn(), removeAttribute: vi.fn() });
    const badge = item(), hint = item(), bar = item();
    const parts = new Map([
      ['[data-ui-part="souls-hud-root"]', item()], ['[data-ui-part="control-hint"]', bar],
      ['[data-ui-part="estus-key-badge"]', badge], ['[data-ui-slot="control-hint-text"]', hint],
    ]);
    const root = { style: {}, shadowRoot: { querySelector: (key: string) => parts.get(key) ?? null } };
    const life = new AbortController();
    vi.mocked(mountUi).mockReturnValue({ ok: true, value: {
      host: root, signal: life.signal, dispose: () => life.abort(),
    } as unknown as UiInstance });
    const events = new EventTarget();
    const xbox = { index: 0, connected: true, id: 'Xbox Wireless Controller' };
    const sony = { index: 1, connected: true, id: 'DualSense Wireless Controller' };
    const pads = [xbox, sony];
    vi.stubGlobal('window', events);
    const getGamepads = vi.fn(() => pads);
    vi.stubGlobal('navigator', { getGamepads });
    const active = { ...createDefaultPlayerHudSnapshot(), active: true };
    const hud = createSoulsHudRuntime({ uiRoot: root } as unknown as GameHost, { initialSnapshot: active, autoAnimate: false });
    const labels = () => [badge.textContent, hint.textContent];
    expect(labels()).toEqual(['[R]', SOULS_HUD_CONTROL_HINT_TEXT]);
    hud.setGamepadGlyphStyle('playstation');
    expect(labels()).toEqual(['[R]', SOULS_HUD_CONTROL_HINT_TEXT]);
    hud.applySnapshot({ ...active, pointerLocked: true, inputDevice: 'gamepad', activeGamepadSlot: 1 });
    expect(labels()).toEqual(['[□]', SOULS_HUD_CONTROL_HINT_PS5]);
    expect(Number(bar.style.opacity)).toBeGreaterThan(0.5);
    hud.applySnapshot({ ...active, inputDevice: 'gamepad', activeGamepadSlot: 0 });
    expect(labels()).toEqual(['[X]', SOULS_HUD_CONTROL_HINT_XBOX]);
    hud.setGamepadGlyphStyle('playstation');
    expect(labels()).toEqual(['[□]', SOULS_HUD_CONTROL_HINT_PS5]);
    pads.shift();
    events.dispatchEvent(new Event('gamepaddisconnected'));
    pads.unshift({ ...sony, index: 0 });
    events.dispatchEvent(new Event('gamepadconnected'));
    expect(labels()).toEqual(['[□]', SOULS_HUD_CONTROL_HINT_PS5]);
    hud.applySnapshot(active);
    expect(labels()).toEqual(['[R]', SOULS_HUD_CONTROL_HINT_TEXT]);
    hud.dispose();
    getGamepads.mockClear();
    events.dispatchEvent(new Event('gamepadconnected'));
    expect(getGamepads).not.toHaveBeenCalled();
  });

  it('accepts legacy keyboard snapshots and rejects unknown device values', () => {
    const state = createDefaultPlayerHudSnapshot();
    expect(state.inputDevice).toBe('kbm');
    const message = (inputDevice: unknown) => ({
      channel: SOULS_HUD_STATE_CHANNEL, kind: 'snapshot', state: { ...state, inputDevice },
    });
    expect(isPlayerHudStateMessage(message(undefined))).toBe(true);
    expect(isPlayerHudStateMessage(message('gamepad'))).toBe(true);
    expect(isPlayerHudStateMessage(message('invalid'))).toBe(false);
  });
});
