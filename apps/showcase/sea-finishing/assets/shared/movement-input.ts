import { GameConfig } from './game-config.ts';

const movementConfig = GameConfig.fp;
const directionCodes = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'] as const;
type DirectionCode = typeof directionCodes[number];

const keyAliases: Readonly<Record<string, DirectionCode>> = {
  w: 'KeyW', a: 'KeyA', s: 'KeyS', d: 'KeyD',
  arrowup: 'ArrowUp', arrowleft: 'ArrowLeft', arrowdown: 'ArrowDown', arrowright: 'ArrowRight',
};

export type MovementAxes = { forward: number; right: number; sprint: boolean };
export type MovementFrame = MovementAxes & { active: boolean; sentAtMs: number };
export const idleMovement: MovementAxes = { forward: 0, right: 0, sprint: false };

function directionCode(code: string, key: string): DirectionCode | undefined {
  if (directionCodes.includes(code as DirectionCode)) return code as DirectionCode;
  return !code || code === 'Unidentified' ? keyAliases[key.toLowerCase()] : undefined;
}

function axes(held: (code: DirectionCode) => boolean, sprint: boolean): MovementAxes {
  return {
    forward: Number(held('KeyW') || held('ArrowUp')) - Number(held('KeyS') || held('ArrowDown')),
    right: Number(held('KeyD') || held('ArrowRight')) - Number(held('KeyA') || held('ArrowLeft')),
    sprint,
  };
}

/** Owns held directions in the presentation realm. Focus or control loss explicitly clears the keys. */
export class MovementKeys {
  private readonly held = new Set<DirectionCode>();
  private active = false;
  private sprint = false;

  setActive(active: boolean): void {
    if (active !== this.active) this.reset();
    this.active = active;
  }

  reset(): void {
    this.held.clear();
    this.sprint = false;
  }

  keyDown(event: Pick<KeyboardEvent, 'code' | 'key' | 'repeat' | 'shiftKey'>): void {
    if (!this.active) return;
    this.sprint = event.shiftKey;
    const code = directionCode(event.code, event.key);
    if (!code) return;
    // A key held across a focus/lock reset must be released and pressed again.
    if (event.repeat && !this.held.has(code)) return;
    // Modifier changes can interrupt native auto-repeat. Held keys remain held until keyup or a reset.
    this.held.add(code);
  }

  keyUp(event: Pick<KeyboardEvent, 'code' | 'key' | 'shiftKey'>): void {
    this.sprint = this.active && event.shiftKey;
    const code = directionCode(event.code, event.key);
    if (!code) return;
    this.held.delete(code);
  }

  frame(now: number): MovementFrame {
    return { ...(this.active ? axes(code => this.held.has(code), this.sprint) : idleMovement), active: this.active, sentAtMs: now };
  }
}

/** A missing or delayed presentation message always resolves to zero movement. */
export class MovementInbox {
  private latest: MovementFrame | undefined;
  private resetAt = -Infinity;
  source: 'waiting' | 'browser' | 'engine';

  constructor(hasPort: boolean) {
    this.source = hasPort ? 'waiting' : 'engine';
  }

  receive(frame: MovementFrame, now: number): void {
    this.source = 'browser';
    if (frame.sentAtMs < this.resetAt || (this.latest && frame.sentAtMs < this.latest.sentAtMs)) return;
    if (now - frame.sentAtMs > movementConfig.movement_message_timeout_ms) return;
    this.latest = frame;
  }

  reset(now: number): void {
    this.latest = undefined;
    this.resetAt = now;
  }

  read(now: number): MovementAxes {
    const frame = this.latest;
    if (!frame?.active || now - frame.sentAtMs > movementConfig.movement_message_timeout_ms) return idleMovement;
    return frame;
  }
}

type KeyboardState = Pick<import('@forgeax/engine/input').InputSnapshot['keyboard'], 'downCode' | 'down' | 'justPressedCode' | 'justPressed'>;

/** Native snapshots may keep a held bit after a reset, so require a fresh press edge. */
export class NativeMovementKeys {
  private readonly held = new Set<DirectionCode>();

  reset(): void { this.held.clear(); }

  read(keyboard: KeyboardState): MovementAxes {
    for (const code of directionCodes) {
      const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code;
      if (!keyboard.downCode(code) && !keyboard.down(key) && !keyboard.down(key.toUpperCase())) this.held.delete(code);
      else if (keyboard.justPressedCode(code) || keyboard.justPressed(key) || keyboard.justPressed(key.toUpperCase())) this.held.add(code);
    }
    return axes(code => this.held.has(code), keyboard.downCode('ShiftLeft') || keyboard.downCode('ShiftRight'));
  }
}
