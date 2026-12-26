import { isNonEmptyString, isRecord } from '../_guards.js';

/** Closed set of GPU formats supported by the Light Function Atlas. */
export const LIGHT_FUNCTION_ATLAS_FORMATS = ['rgba8unorm', 'r8unorm', 'rgba16float'] as const;
export type LightFunctionAtlasFormat = (typeof LIGHT_FUNCTION_ATLAS_FORMATS)[number];

export function isLightFunctionAtlasFormat(value: unknown): value is LightFunctionAtlasFormat {
  return (LIGHT_FUNCTION_ATLAS_FORMATS as readonly unknown[]).includes(value);
}

/** Prefix for cooked Light Function Atlas bake pass names (`light-function-bake:<format>`). */
export const LIGHT_FUNCTION_BAKE_PASS_PREFIX = 'light-function-bake:' as const;

/** Canonical cooked MaterialPass name for full-resolution screen-space Deferred Light Function evaluation (UE Path A). */
export const LIGHT_FUNCTION_SCREEN_PASS_NAME = 'light-function-screen' as const;

/** Canonical cooked MaterialPass name for one Light Function Atlas format variant. */
export function lightFunctionBakePassName(
  format: LightFunctionAtlasFormat,
): `${typeof LIGHT_FUNCTION_BAKE_PASS_PREFIX}${LightFunctionAtlasFormat}` {
  return `${LIGHT_FUNCTION_BAKE_PASS_PREFIX}${format}`;
}

/** Closed set of UV addressing modes supported by Light Function projection. */
export const LIGHT_FUNCTION_UV_MODES = ['repeat', 'clamp'] as const;
export type LightFunctionUvMode = (typeof LIGHT_FUNCTION_UV_MODES)[number];

export function isLightFunctionUvMode(value: unknown): value is LightFunctionUvMode {
  return (LIGHT_FUNCTION_UV_MODES as readonly unknown[]).includes(value);
}

/**
 * Root-owned Light Function material declaration. Mutually exclusive with
 * `surface`; child materials inherit this contract and may only override values.
 */
export interface MaterialLightFunctionDeclaration {
  readonly module: string;
  /**
   * When `false`, routes Deferred lights using this material to full-resolution
   * screen-space evaluation (`light-function-screen`) instead of the 2D Atlas
   * (UE `bIsLightFunctionAtlasCompatible == false`). Defaults to `true`.
   */
  readonly atlasCompatible?: boolean | undefined;
}

/** Runtime shape guard used by pack, asset, and catalog boundaries. */
export function isMaterialLightFunctionDeclaration(
  value: unknown,
): value is MaterialLightFunctionDeclaration {
  if (!isRecord(value)) return false;
  if (!Object.keys(value).every((key) => key === 'module' || key === 'atlasCompatible')) {
    return false;
  }
  if (!isNonEmptyString(value.module)) return false;
  return value.atlasCompatible === undefined || typeof value.atlasCompatible === 'boolean';
}
