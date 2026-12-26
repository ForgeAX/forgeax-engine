import { describe, expect, it } from 'vitest';
import { GameConfig } from '../shared/game-config.ts';
import { idleMovement, MovementInbox, MovementKeys, NativeMovementKeys } from '../shared/movement-input.ts';

const timing = GameConfig.fp;
function key(code: string, repeat = false, shiftKey = false) {
  return { code, key: code.startsWith('Key') ? code.slice(3).toLowerCase() : code, repeat, shiftKey };
}

describe('character movement input', () => {
  it('keeps a physically held direction active without requiring operating-system repeats', () => {
    const keys = new MovementKeys();
    keys.setActive(true);
    keys.keyDown(key('KeyD'));
    expect(keys.frame(1).right).toBe(1);
    expect(keys.frame(60000).right).toBe(1);
    keys.keyUp(key('KeyD'));
    expect(keys.frame(60001).right).toBe(0);
    keys.keyDown(key('KeyD', true));
    expect(keys.frame(60002).right).toBe(0);
    keys.keyDown(key('KeyD'));
    expect(keys.frame(60003).right).toBe(1);
  });

  it('keeps sprinting when Shift interrupts the repeat of a held movement key', () => {
    const keys = new MovementKeys();
    keys.setActive(true);
    keys.keyDown(key('KeyW'));
    keys.keyDown(key('ShiftLeft', false, true));
    expect(keys.frame(60000)).toMatchObject({ forward: 1, right: 0, sprint: true });
    keys.setActive(true);
    keys.keyUp(key('ShiftLeft'));
    expect(keys.frame(66000)).toMatchObject({ forward: 1, right: 0, sprint: false });
    keys.keyUp(key('KeyW'));
    expect(keys.frame(66001)).toMatchObject(idleMovement);
    keys.keyDown(key('ShiftRight', false, true));
    keys.keyDown(key('KeyW', false, true));
    expect(keys.frame(120000)).toMatchObject({ forward: 1, right: 0, sprint: true });
    keys.keyUp(key('KeyW', false, true));
    expect(keys.frame(120001)).toMatchObject({ forward: 0, right: 0, sprint: true });
    keys.keyUp(key('ShiftRight'));
    expect(keys.frame(120002)).toMatchObject(idleMovement);
  });

  it('requires a new press after focus loss and pointer lock reacquisition', () => {
    const keys = new MovementKeys();
    keys.setActive(true);
    keys.keyDown(key('ArrowRight'));
    keys.setActive(false);
    expect(keys.frame(10)).toMatchObject({ right: 0, active: false });
    keys.setActive(true);
    keys.keyDown(key('ArrowRight', true));
    expect(keys.frame(12).right).toBe(0);
    keys.keyDown(key('KeyA'));
    expect(keys.frame(14).right).toBe(-1);
  });

  it('supports sustained repeat, diagonal movement, sprint and immediate release', () => {
    const keys = new MovementKeys();
    keys.setActive(true);
    keys.keyDown(key('KeyW', false, true));
    keys.keyDown(key('KeyD', false, true));
    for (let now = 500; now < 6000; now += 500) {
      keys.keyDown(key('KeyD', true, true));
      expect(keys.frame(now)).toMatchObject({ forward: 1, right: 1, sprint: true });
    }
    const releaseAt = 6000;
    keys.keyUp(key('KeyD', false, true));
    expect(keys.frame(releaseAt)).toMatchObject({ forward: 1, right: 0 });
    keys.keyUp(key('KeyW'));
    expect(keys.frame(releaseAt + 1)).toMatchObject(idleMovement);
  });

  it('stops movement in the worker when browser heartbeat stops and rejects pre-reset frames', () => {
    const inbox = new MovementInbox(true);
    expect(inbox.read(0)).toEqual(idleMovement);
    const frame = { active: true, sentAtMs: 10, forward: 0, right: 1, sprint: false };
    inbox.receive(frame, 10);
    expect(inbox.read(11).right).toBe(1);
    expect(inbox.read(11 + timing.movement_message_timeout_ms)).toEqual(idleMovement);
    expect(inbox.source).toBe('browser');
    inbox.reset(1000);
    inbox.receive({ ...frame, sentAtMs: 999 }, 1001);
    expect(inbox.read(1001)).toEqual(idleMovement);
    inbox.receive({ ...frame, active: false, sentAtMs: 1001 }, 1001);
    expect(inbox.read(1001)).toEqual(idleMovement);
  });

  it('does not restore a stale native held bit after a reset', () => {
    let pressed = true;
    let held = true;
    const keyboard = {
      downCode: (code: string) => code === 'KeyD' && held,
      down: () => false,
      justPressedCode: (code: string) => code === 'KeyD' && pressed,
      justPressed: () => false,
    };
    const keys = new NativeMovementKeys();
    expect(keys.read(keyboard).right).toBe(1);
    pressed = false;
    keys.reset();
    expect(keys.read(keyboard).right).toBe(0);
    held = false;
    expect(keys.read(keyboard).right).toBe(0);
    held = pressed = true;
    expect(keys.read(keyboard).right).toBe(1);
  });
});
