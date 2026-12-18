import type { Asset } from '../asset-union-contracts.js';
import { err, ok, type Result } from '../result.js';
import { type SubsurfaceProfileAsset, subsurfaceProfileShape } from '../subsurface-profile.js';
import {
  lightFunctionContractViolation,
  type MaterialAsset,
  type MaterialParameter,
  type MaterialValue,
} from './asset.js';
import type { MaterialError } from './errors.js';
import { createMaterialError, MATERIAL_PARALLAX_HINTS } from './errors.js';
import { STANDARD_DISPLACEMENT_MODES } from './standard-schema.js';

const DISPLACEMENT_MODE_VALUES: readonly unknown[] = /* @__PURE__ */ Object.values(
  STANDARD_DISPLACEMENT_MODES,
);

export type MaterialTable = Readonly<Record<string, MaterialAsset | SubsurfaceProfileAsset>>;

type MaterialSource = MaterialTable | ((id: string) => Asset | undefined);

export interface ResolvedMaterial {
  readonly leaf: string;
  readonly chain: readonly string[];
  readonly asset: MaterialAsset;
}

function assetGuidBytesToDashForm(value: Uint8Array): string {
  const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex
    .slice(6, 8)
    .join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export function materialGuidText(value: string | Uint8Array): string {
  // Pack producers and Catalog rows use RFC 4122 dashed GUID text. Keep the
  // same canonical spelling when a typed AssetGuid crosses into the shared
  // resolver; otherwise a child parent reference cannot address its root row.
  return typeof value === 'string' ? value : assetGuidBytesToDashForm(value);
}

function valueType(value: MaterialValue): string {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  if (Array.isArray(value)) return `vec${value.length}`;
  return 'texture';
}

function finiteVector(value: unknown): value is number[] {
  if (!Array.isArray(value)) return false;
  for (const part of value)
    if (typeof part !== 'number' || !Number.isFinite(Math.fround(part))) return false;
  return true;
}

function parameterTypeMatches(parameter: MaterialParameter, value: MaterialValue): boolean {
  switch (parameter.type) {
    case 'bool':
      return typeof value === 'boolean';
    case 'f32':
      return typeof value === 'number' && Number.isFinite(Math.fround(value));
    case 'i32':
      return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= -0x8000_0000 &&
        value <= 0x7fff_ffff
      );
    case 'u32':
      return (
        typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
      );
    case 'vec2':
      return Array.isArray(value) && value.length === 2 && finiteVector(value);
    case 'vec3':
      return Array.isArray(value) && value.length === 3 && finiteVector(value);
    case 'vec4':
    case 'color':
      return Array.isArray(value) && value.length === 4 && finiteVector(value);
    case 'texture':
    case 'texture_2d_array':
    case 'texture_3d':
    case 'texture_cube':
    case 'texture_external':
      // Runtime asset handles are branded numbers at the type level. The
      // brand is erased before a material reaches the resolver, so numeric
      // handles must remain valid texture values alongside structured
      // texture descriptors.
      return (
        typeof value === 'string' ||
        (typeof value === 'number' && Number.isInteger(value) && value >= 0) ||
        (typeof value === 'object' && !Array.isArray(value))
      );
  }
}

function valueTypeMismatch(
  material: string,
  parameter: string,
  expectedType: string,
  actualType: string,
): Result<never, MaterialError> {
  return err(
    createMaterialError('material-value-type-mismatch', {
      code: 'material-value-type-mismatch',
      material,
      parameter,
      expectedType,
      actualType,
    }),
  );
}

function effectiveMaterialValues(
  parameters: readonly MaterialParameter[] | undefined,
  values: Readonly<Record<string, MaterialValue | null>> | undefined,
): Record<string, MaterialValue | null> {
  const defaults = Object.fromEntries(
    (parameters ?? []).flatMap((parameter) =>
      parameter.default === undefined ? [] : [[parameter.name, parameter.default]],
    ),
  );
  return { ...defaults, ...values };
}

/** Validate only the supplied values against a prepared parameter index. */
export function validateMaterialValues(
  material: string,
  values: Readonly<Record<string, MaterialValue | null>>,
  declarations: ReadonlyMap<string, MaterialParameter> | undefined,
): Result<true, MaterialError> {
  for (const [name, value] of Object.entries(values)) {
    if (
      (typeof value === 'number' && !Number.isFinite(Math.fround(value))) ||
      (Array.isArray(value) && !finiteVector(value))
    )
      return valueTypeMismatch(
        material,
        name,
        'finite GPU numeric values',
        'invalid numeric value',
      );
  }
  if (declarations === undefined) return ok(true);
  for (const [name, value] of Object.entries(values)) {
    const parameter = declarations.get(name);
    if (parameter === undefined) {
      return err(
        createMaterialError('material-value-unknown', {
          code: 'material-value-unknown',
          material,
          parameter: name,
        }),
      );
    }
    if (value === null) {
      if (!parameter.optional) return valueTypeMismatch(material, name, parameter.type, 'null');
      continue;
    }
    if (!parameterTypeMatches(parameter, value))
      return valueTypeMismatch(material, name, parameter.type, valueType(value));
    if (name === 'displacementMode' && !DISPLACEMENT_MODE_VALUES.includes(value))
      return valueTypeMismatch(material, name, 'u32 0 (vertex) | 1 (parallax)', String(value));
  }
  return ok(true);
}

// Parallax fades to plain normal mapping, so it needs a normal map; its
// fragment height is hosted in the metallic pair, so no independent metallic map.
function validateParallaxNormal(
  material: string,
  values: Readonly<Record<string, MaterialValue | null>>,
): Result<true, MaterialError> {
  if (values.displacementMode !== STANDARD_DISPLACEMENT_MODES.parallax) return ok(true);
  const present = (name: string) => values[name] !== undefined && values[name] !== null;
  if (present('normalTexture') && !present('metallicTexture')) return ok(true);
  const field = present('normalTexture') ? 'metallicTexture' : 'normalTexture';
  const error = createMaterialError('material-parallax-contract-invalid', {
    code: 'material-parallax-contract-invalid',
    material,
    parameter: 'displacementMode',
    field,
    action: field === 'normalTexture' ? 'provide-normal-texture' : 'use-packed-metallic-roughness',
  });
  return err({ ...error, hint: MATERIAL_PARALLAX_HINTS[field] });
}

function validateValues(
  material: string,
  values: Readonly<Record<string, MaterialValue | null>>,
  parameters: readonly MaterialParameter[] | undefined,
): Result<true, MaterialError> {
  return validateMaterialValues(
    material,
    values,
    parameters === undefined
      ? undefined
      : new Map(parameters.map((parameter) => [parameter.name, parameter])),
  );
}

function materialAt(table: MaterialSource, id: string): MaterialAsset | undefined {
  const asset = typeof table === 'function' ? table(id) : table[id];
  return asset?.kind === 'material' ? asset : undefined;
}

function missingMaterialPass(material: MaterialAsset): boolean {
  return (
    material.domain !== 'decal' && material.domain !== 'light-function' && !material.passes?.length
  );
}

function validateLightFunctionRoot(
  material: string,
  asset: MaterialAsset,
): Result<true, MaterialError> {
  const reason = lightFunctionContractViolation(asset as unknown as Record<string, unknown>);
  if (reason === undefined) return ok(true);
  return err(
    createMaterialError('material-light-function-contract-invalid', {
      code: 'material-light-function-contract-invalid',
      material,
      reason,
      action: 'repair-light-function-contract',
    }),
  );
}

function rootMaterialValues(values: MaterialAsset['values']): Record<string, MaterialValue> {
  const valueMap = new Map<string, MaterialValue>();
  for (const [name, value] of Object.entries(values ?? {})) {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    if (value !== null) valueMap.set(name, value);
  }
  return Object.fromEntries(valueMap);
}

function resolveFlatMaterial(
  leaf: string,
  table: MaterialSource,
): Result<ResolvedMaterial, MaterialError> {
  const current = materialAt(table, leaf);
  if (current === undefined) {
    return err(
      createMaterialError('material-not-found', {
        code: 'material-not-found',
        material: leaf,
      }),
    );
  }
  const legacyParent = (current as { readonly parent?: unknown }).parent;
  if (legacyParent !== undefined) {
    return err(
      createMaterialError('material-parent-unsupported', {
        code: 'material-parent-unsupported',
        material: leaf,
        parent:
          typeof legacyParent === 'string' || legacyParent instanceof Uint8Array
            ? materialGuidText(legacyParent)
            : String(legacyParent),
        action: 'inline-material',
      }),
    );
  }

  const lightFunctionContract = validateLightFunctionRoot(leaf, current);
  if (!lightFunctionContract.ok) return lightFunctionContract;
  if (missingMaterialPass(current)) {
    return err(
      createMaterialError('material-no-effective-pass', {
        code: 'material-no-effective-pass',
        material: leaf,
      }),
    );
  }
  const values = rootMaterialValues(current.values);
  const effective = effectiveMaterialValues(current.parameters, values);
  const valid = validateValues(leaf, effective, current.parameters);
  if (!valid.ok) return valid;
  const parallax = validateParallaxNormal(leaf, effective);
  if (!parallax.ok) return parallax;
  return ok({ leaf, chain: [leaf], asset: { ...current, values } });
}

export function resolveMaterialAsset(
  leaf: string,
  table: MaterialSource,
): Result<ResolvedMaterial, MaterialError> {
  const result = resolveFlatMaterial(leaf, table);
  if (!result.ok) return result;
  const asset = result.value.asset;
  if (asset.subsurfaceProfile === undefined) return result;
  const profile =
    typeof table === 'function' ? table(asset.subsurfaceProfile) : table[asset.subsurfaceProfile];
  const shape =
    profile?.kind === 'subsurface-profile' ? subsurfaceProfileShape(profile) : undefined;
  if (!shape || asset.staticSwitches?.subsurfaceDiffusion !== true)
    return valueTypeMismatch(
      leaf,
      'subsurfaceProfile',
      'valid subsurface-profile asset on a Subsurface Profile material',
      profile?.kind ?? 'missing',
    );
  // A resolved shader input must be usable without the author's asset table.
  const { subsurfaceProfile: _source, ...material } = asset;
  return ok({
    ...result.value,
    asset: { ...material, values: { ...asset.values, profileShapeMm: shape } },
  });
}
