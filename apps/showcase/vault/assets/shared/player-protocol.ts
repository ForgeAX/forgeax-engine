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

/** UI -> World: what the HUD can ask for. */
export type PlayerHudCommand = { readonly kind: 'save-checkpoint' };

/** The one channel between the player plugin (World) and the guide UI (presentation). */
export const PlayerHud = defineGameChannel<PlayerHudState, PlayerHudCommand>('game-3d/hud', {
  command: (value): value is PlayerHudCommand =>
    typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'save-checkpoint',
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
