import { runtimeMaterialShaderId } from '@forgeax/engine-assets-runtime';
import {
  type LightFunctionAtlasFormat,
  lightFunctionBakePassName,
  type MaterialAsset,
  type MaterialTextureCoordinates,
  type MaterialTextureValue,
  type MaterialValue,
  type ParamSchemaEntry,
  projectMaterialParameterSchema,
} from '@forgeax/engine-types';

export const LIGHT_FUNCTION_ATLAS_BAKE_LABEL = 'light-function-atlas-bake';
export const LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL = 'light-function-atlas-debug-pip';

/** Typed views over one material uniform block's bytes. */
interface MaterialUboViews {
  readonly floats: Float32Array;
  readonly ints: Int32Array;
  readonly uints: Uint32Array;
}

const EMPTY_PARAM_DEFAULTS: ReadonlyMap<string, MaterialValue | undefined> = new Map();
const PARAM_DEFAULTS_CACHE = new WeakMap<
  NonNullable<MaterialAsset['parameters']>,
  ReadonlyMap<string, MaterialValue | undefined>
>();

export function getParamDefaults(
  parameters: MaterialAsset['parameters'],
): ReadonlyMap<string, MaterialValue | undefined> {
  if (parameters === undefined || parameters.length === 0) return EMPTY_PARAM_DEFAULTS;
  let cached = PARAM_DEFAULTS_CACHE.get(parameters);
  if (cached === undefined) {
    const map = new Map<string, MaterialValue | undefined>();
    for (let i = 0; i < parameters.length; i += 1) {
      const param = parameters[i];
      if (param !== undefined) map.set(param.name, param.default);
    }
    PARAM_DEFAULTS_CACHE.set(parameters, map);
    cached = map;
  }
  return cached;
}

export function isTextureValueRecord(value: unknown): value is MaterialTextureValue {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    ('texture' in value || 'source' in value)
  );
}

function writeNumericVector(
  floats: Float32Array,
  index: number,
  width: 2 | 3 | 4,
  value: unknown,
  defaultComponent: 0 | 1,
): void {
  const arr =
    Array.isArray(value) || ArrayBuffer.isView(value) ? (value as ArrayLike<number>) : undefined;
  floats[index] = arr?.[0] ?? defaultComponent;
  floats[index + 1] = arr?.[1] ?? defaultComponent;
  if (width >= 3) floats[index + 2] = arr?.[2] ?? defaultComponent;
  if (width === 4) floats[index + 3] = arr?.[3] ?? 1;
}

export function writeNumericValue(
  ubo: MaterialUboViews,
  offsetBytes: number,
  type: string,
  value: unknown,
): void {
  const index = offsetBytes >>> 2;
  switch (type) {
    case 'f32':
      ubo.floats[index] = typeof value === 'number' && Number.isFinite(value) ? value : 0;
      break;
    case 'i32':
      ubo.ints[index] = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
      break;
    case 'u32':
      ubo.uints[index] =
        typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) >>> 0 : 0;
      break;
    case 'vec2':
      writeNumericVector(ubo.floats, index, 2, value, 0);
      break;
    case 'vec3':
      writeNumericVector(ubo.floats, index, 3, value, 0);
      break;
    case 'vec4':
      writeNumericVector(ubo.floats, index, 4, value, 0);
      break;
    case 'color':
      writeNumericVector(ubo.floats, index, 4, value, 1);
      break;
  }
}

export function writeMaterialTextureCoordinateRecord(
  target: Float32Array,
  offset: number,
  source: MaterialTextureCoordinates | undefined,
  physicalScale?: readonly [number, number],
): void {
  const transform = source?.transform;
  const physical = physicalScale ?? source?.physicalUvScale;
  const rotation = transform?.rotation ?? 0;
  target[offset] = transform?.offset?.[0] ?? 0;
  target[offset + 1] = transform?.offset?.[1] ?? 0;
  target[offset + 2] = transform?.scale?.[0] ?? 1;
  target[offset + 3] = transform?.scale?.[1] ?? 1;
  target[offset + 4] = source?.set ?? 0;
  target[offset + 5] = rotation;
  target[offset + 6] = physical?.[0] ?? 1;
  target[offset + 7] = physical?.[1] ?? 1;
  // Match the f32 angle historically consumed by WGSL before evaluating trig.
  const angle = Math.fround(rotation);
  target[offset + 8] = Math.cos(angle);
  target[offset + 9] = Math.sin(angle);
  // The rotation row's tail carries the scroll velocity (UV per second).
  target[offset + 10] = transform?.scroll?.[0] ?? 0;
  target[offset + 11] = transform?.scroll?.[1] ?? 0;
}

export function resolveBakeShaderKey(
  material: MaterialAsset,
  format: LightFunctionAtlasFormat,
  explicitKey: string | undefined,
): string | undefined {
  if (explicitKey !== undefined) return explicitKey;
  const passName = lightFunctionBakePassName(format);
  const pass = material.passes?.find((p) => p.name === passName);
  if (pass !== undefined) {
    return runtimeMaterialShaderId(pass.program.module, pass.name);
  }
  return undefined;
}

export function bakeParameterSchema(
  material: MaterialAsset,
  schema: readonly ParamSchemaEntry[] | undefined,
  shaderKey: string,
): readonly ParamSchemaEntry[] {
  if (schema !== undefined && schema.length > 0) return schema;
  const parameters = material.parameters;
  if (parameters === undefined || parameters.length === 0) return [];
  const projected = projectMaterialParameterSchema(
    parameters,
    shaderKey,
    'runtime',
    material.staticSwitches,
  );
  return projected.ok ? projected.value : [];
}

/** Whether `light-function-atlas-bake` should execute on this frame/view. */
