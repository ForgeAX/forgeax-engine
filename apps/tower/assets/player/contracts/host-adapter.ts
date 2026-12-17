import type { EntityHandle, World } from '@forgeax/engine/ecs';
import type {
  DamageRequest,
  DamageResult,
  PlayerAudioEvent,
  PlayerVfxEvent,
} from './combat-contract.ts';
import { COLLISION_GROUPS } from './combat-contract.ts';
import type { Vec3 } from './package-guids.ts';

export type SurfaceEventKind = 'walk' | 'jog' | 'sprint' | 'roll_land' | 'heavy_slam';

export interface SurfaceFeedbackEvent {
  readonly kind: SurfaceEventKind;
  readonly worldPos: Vec3;
  readonly radiusM: number;
  readonly strength: number;
}

export interface SoulsPlayerModeGate {
  /** Returns true when the protagonist module owns the camera, Pointer Lock, and combat bindings. */
  readonly isPlayModeActive: () => boolean;
  /** Optional callback invoked when the user presses `Tab` to toggle mode. */
  readonly onRequestToggleMode?: () => void;
  /** Optional predicate returning true while a host debug drawer/menu is open (releases Pointer Lock). */
  readonly isOverlayOpen?: () => boolean;
}

export interface SoulsPlayerStatsOverride {
  readonly maxHp?: number;
  readonly maxStamina?: number;
  readonly staminaRegenPerSec?: number;
  readonly weaponAr?: number;
  readonly hyperArmorPoise?: number;
  readonly guardPhysicalBlock?: number;
  readonly guardStability?: number;
  readonly estusMax?: number;
  readonly estusHealAmount?: number;
}

export interface SoulsPlayerAppearancePreset {
  readonly armorColorLinear: Vec3;
  readonly trimColorLinear: Vec3;
  readonly cloakColorLinear: Vec3;
  readonly bladeColorLinear: Vec3;
}

export const DEFAULT_APPEARANCE_PRESET: SoulsPlayerAppearancePreset = Object.freeze({
  armorColorLinear: [0.16, 0.18, 0.21] as const,
  trimColorLinear: [0.46, 0.36, 0.22] as const,
  cloakColorLinear: [0.26, 0.07, 0.09] as const,
  bladeColorLinear: [0.68, 0.71, 0.75] as const,
});

export interface SoulsPlayerPracticeDummyConfig {
  readonly initialEnabled: boolean;
  readonly initialAttacking?: boolean;
  readonly spawnPos: Vec3;
  readonly secondarySpawnPos?: Vec3;
}

export interface SoulsPlayerCollisionMasks {
  readonly envStaticMask: number;
  readonly playerBodyMask: number;
  readonly enemyBodyMask: number;
}

/** World-space limits for the camera position. */
export interface ArenaCameraBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

/**
 * Host-game adapter contract injected into `createSoulsPlayerPlugin(adapter)`.
 * Keeps the player systems independent of any specific game scene.
 */
export interface SoulsPlayerHostAdapter {
  readonly spawn: {
    readonly pos: Vec3;
    readonly yawRad: number;
  };
  readonly resolveCameraEntity?: (world: World) => EntityHandle | undefined;
  readonly modeGate?: SoulsPlayerModeGate;
  readonly collisionMasks?: Partial<SoulsPlayerCollisionMasks>;
  readonly arenaCameraBounds?: ArenaCameraBounds;
  readonly onSurfaceEvent?: (event: SurfaceFeedbackEvent) => void;
  readonly onDamageDealt?: (request: DamageRequest, result: DamageResult) => void;
  readonly onPlayerDamaged?: (request: DamageRequest, result: DamageResult) => void;
  readonly onAudioEvent?: (event: PlayerAudioEvent) => void;
  readonly onVfxEvent?: (event: PlayerVfxEvent) => void;
  readonly stats?: SoulsPlayerStatsOverride;
  readonly appearance?: Partial<SoulsPlayerAppearancePreset>;
  readonly practiceDummy?: SoulsPlayerPracticeDummyConfig;
  readonly enableWebAudioFallback?: boolean;
  readonly projectionKey?: string;
}

export interface ResolvedHostAdapter {
  readonly spawn: { readonly pos: Vec3; readonly yawRad: number };
  readonly resolveCameraEntity?: (world: World) => EntityHandle | undefined;
  readonly modeGate: SoulsPlayerModeGate;
  readonly collisionMasks: SoulsPlayerCollisionMasks;
  readonly arenaCameraBounds?: ArenaCameraBounds;
  readonly onSurfaceEvent?: (event: SurfaceFeedbackEvent) => void;
  readonly onDamageDealt?: (request: DamageRequest, result: DamageResult) => void;
  readonly onPlayerDamaged?: (request: DamageRequest, result: DamageResult) => void;
  readonly onAudioEvent?: (event: PlayerAudioEvent) => void;
  readonly onVfxEvent?: (event: PlayerVfxEvent) => void;
  readonly stats: Required<SoulsPlayerStatsOverride>;
  readonly appearance: SoulsPlayerAppearancePreset;
  readonly practiceDummy?: SoulsPlayerPracticeDummyConfig;
  readonly enableWebAudioFallback: boolean;
  readonly projectionKey: string;
}

const ALWAYS_PLAY_MODE_GATE: SoulsPlayerModeGate = Object.freeze({
  isPlayModeActive: () => true,
});

function resolveStatDefaults(
  stats: SoulsPlayerStatsOverride | undefined,
): Required<SoulsPlayerStatsOverride> {
  return {
    maxHp: stats?.maxHp ?? 1000,
    maxStamina: stats?.maxStamina ?? 130,
    staminaRegenPerSec: stats?.staminaRegenPerSec ?? 45,
    weaponAr: stats?.weaponAr ?? 320,
    hyperArmorPoise: stats?.hyperArmorPoise ?? 36,
    guardPhysicalBlock: stats?.guardPhysicalBlock ?? 0.7,
    guardStability: stats?.guardStability ?? 48,
    estusMax: stats?.estusMax ?? 5,
    estusHealAmount: stats?.estusHealAmount ?? 480,
  };
}

export function resolveHostAdapterDefaults(
  adapter: Partial<SoulsPlayerHostAdapter> = {},
): ResolvedHostAdapter {
  return {
    spawn: {
      pos: adapter.spawn?.pos ?? ([0, 0, 0] as const),
      yawRad: adapter.spawn?.yawRad ?? Math.PI,
    },
    resolveCameraEntity: adapter.resolveCameraEntity,
    modeGate: adapter.modeGate ?? ALWAYS_PLAY_MODE_GATE,
    collisionMasks: {
      envStaticMask: adapter.collisionMasks?.envStaticMask ?? COLLISION_GROUPS.ENV_STATIC,
      playerBodyMask: adapter.collisionMasks?.playerBodyMask ?? COLLISION_GROUPS.PLAYER_BODY,
      enemyBodyMask: adapter.collisionMasks?.enemyBodyMask ?? COLLISION_GROUPS.ENEMY_BODY,
    },
    arenaCameraBounds: adapter.arenaCameraBounds,
    onSurfaceEvent: adapter.onSurfaceEvent,
    onDamageDealt: adapter.onDamageDealt,
    onPlayerDamaged: adapter.onPlayerDamaged,
    onAudioEvent: adapter.onAudioEvent,
    onVfxEvent: adapter.onVfxEvent,
    stats: resolveStatDefaults(adapter.stats),
    appearance: {
      armorColorLinear: adapter.appearance?.armorColorLinear ?? DEFAULT_APPEARANCE_PRESET.armorColorLinear,
      trimColorLinear: adapter.appearance?.trimColorLinear ?? DEFAULT_APPEARANCE_PRESET.trimColorLinear,
      cloakColorLinear: adapter.appearance?.cloakColorLinear ?? DEFAULT_APPEARANCE_PRESET.cloakColorLinear,
      bladeColorLinear: adapter.appearance?.bladeColorLinear ?? DEFAULT_APPEARANCE_PRESET.bladeColorLinear,
    },
    practiceDummy: adapter.practiceDummy,
    enableWebAudioFallback: adapter.enableWebAudioFallback ?? true,
    projectionKey: adapter.projectionKey ?? 'souls.player',
  };
}
