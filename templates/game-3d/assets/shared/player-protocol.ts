import { defineGameChannel } from '@forgeax/engine/app';
import type { EntityHandle } from '@forgeax/engine/ecs';

/** World -> UI: what the HUD shows. Posted only when a field changes. */
export interface PlayerHudState {
  readonly height: number;
  readonly speed: number;
  readonly grounded: boolean;
  readonly running: boolean;
  /** Checkpoint status line; empty until there is something to report. */
  readonly checkpoint: string;
}

/** UI -> World: checkpoint save and touch-overlay inputs. */
export type PlayerHudCommand =
  | { readonly kind: 'save-checkpoint' }
  | {
      readonly kind: 'touch-axis';
      readonly name: 'move' | 'look';
      readonly x: number;
      readonly y: number;
      readonly delta?: boolean;
    }
  | {
      readonly kind: 'touch-button';
      readonly name: 'jump' | 'run' | 'transform';
      readonly pressed: boolean;
    }
  | { readonly kind: 'touch-reset' };

function isPlayerHudCommand(value: unknown): value is PlayerHudCommand {
  if (typeof value !== 'object' || value === null) return false;
  const cmd = value as Record<string, unknown>;
  if (cmd.kind === 'save-checkpoint' || cmd.kind === 'touch-reset') return true;
  if (cmd.kind === 'touch-axis') {
    return (
      (cmd.name === 'move' || cmd.name === 'look') &&
      typeof cmd.x === 'number' &&
      typeof cmd.y === 'number'
    );
  }
  if (cmd.kind === 'touch-button') {
    return (
      (cmd.name === 'jump' || cmd.name === 'run' || cmd.name === 'transform') &&
      typeof cmd.pressed === 'boolean'
    );
  }
  return false;
}

/** The one channel between the player plugin (World) and the guide UI (presentation). */
export const PlayerHud = defineGameChannel<PlayerHudState, PlayerHudCommand>('game-3d/hud', {
  command: isPlayerHudCommand,
});

/** One frame of combined keyboard, mouse, gamepad and touch intent. */
export interface PlayerInput {
  readonly horizontal: number;
  readonly vertical: number;
  readonly lookX: number;
  readonly lookY: number;
  readonly run: boolean;
}

/** Camera orbit angles. The camera writes them; movement reads yaw to make WASD camera-relative. */
export interface PlayerLook {
  readonly yaw: number;
  readonly pitch: number;
}

/** Service the player plugin provides; the camera plugin consumes it by name. */
export interface Game3dPlayerService {
  readonly entity: EntityHandle;
  readonly readInput: () => PlayerInput;
  readonly readLook: () => PlayerLook;
  readonly setLook: (look: PlayerLook) => void;
  /** Move the player without sweeping (respawn, checkpoint); followers snap instead of easing. */
  readonly teleport: (position: readonly [number, number, number]) => void;
  /** Called after every teleport. Returns the unsubscribe function. */
  readonly onTeleport: (listener: () => void) => () => void;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    game3dPlayer: Game3dPlayerService;
  }
}
