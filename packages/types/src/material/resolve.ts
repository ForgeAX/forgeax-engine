import type { Asset } from '../asset-union-contracts.js';
import { err, ok, type Result } from '../result.js';
import { type SubsurfaceProfileAsset, subsurfaceProfileShape } from '../subsurface-profile.js';
import {
  lightFunctionContractViolation,
  type MaterialAsset,
  type MaterialParameter,
  type MaterialValue,
  materialChildForbiddenFields,
} from './asset.js';
import type { MaterialError } from './errors.js';
import { createMaterialError, MATERIAL_PARALLAX_HINTS } from './errors.js';
import { materialPhysicalContractResult } from './standard-layer-plan.js';
import { STANDARD_DISPLACEMENT_MODES } from './standard-schema.js';

const DISPLACEMENT_MODE_VALUES: readonly unknown[] = Object.values(STANDARD_DISPLACEMENT_MODES);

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

function mergeMaterialValues(
  parent: MaterialAsset,
  child: MaterialAsset,
): Record<string, MaterialValue> {
  const values = new Map<string, MaterialValue>();
  for (const [name, value] of Object.entries(parent.values ?? {})) {
    if (value !== null) values.set(name, value);
  }
  for (const [name, value] of Object.entries(child.values ?? {})) {
    if (value === null) values.delete(name);
    else values.set(name, value);
  }
  return Object.fromEntries(values);
}

function mergeMaterial(parent: MaterialAsset, child: MaterialAsset): MaterialAsset {
  const values = mergeMaterialValues(parent, child);
  const particleInputs = parent.particleInputs ?? child.particleInputs;
  const staticSwitches = { ...parent.staticSwitches, ...child.staticSwitches };
  return {
    kind: 'material',
    ...((child.subsurfaceProfile ?? parent.subsurfaceProfile) === undefined
      ? {}
      : { subsurfaceProfile: child.subsurfaceProfile ?? parent.subsurfaceProfile }),
    ...(parent.colorSpace !== undefined ? { colorSpace: parent.colorSpace } : {}),
    ...(parent.passes !== undefined && parent.passes.length > 0 ? { passes: parent.passes } : {}),
    ...(parent.parameters !== undefined ? { parameters: parent.parameters } : {}),
    ...(Object.keys(staticSwitches).length === 0 ? {} : { staticSwitches }),
    ...(particleInputs === undefined ? {} : { particleInputs }),
    ...(parent.domain === undefined ? {} : { domain: parent.domain }),
    ...(parent.surface === undefined ? {} : { surface: parent.surface }),
    ...(parent.lightFunction === undefined ? {} : { lightFunction: parent.lightFunction }),
    ...(Object.keys(values).length > 0 ? { values } : {}),
  };
}

function validateChildParameters(
  material: string,
  parent: readonly MaterialParameter[] | undefined,
  child: readonly MaterialParameter[] | undefined,
): Result<true, MaterialError> {
  if (child === undefined) return ok(true);
  const parentByName = new Map((parent ?? []).map((parameter) => [parameter.name, parameter]));
  const extras = child.filter((parameter) => !parentByName.has(parameter.name)).map((p) => p.name);
  const conflicts = child
    .filter((parameter) => parentByName.get(parameter.name)?.type !== parameter.type)
    .map((parameter) => parameter.name);
  if (extras.length === 0 && conflicts.length === 0) return ok(true);
  return err(
    materialPhysicalContractResult({
      material,
      layer: 'root',
      ...(extras.length === 0 ? {} : { missing: extras }),
      ...(conflicts.length === 0 ? {} : { conflicting: conflicts }),
      reason: 'child-parameter',
    }),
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

function resolveChain(
  id: string,
  leaf: string,
  table: MaterialSource,
  stack: readonly string[],
): Result<ResolvedMaterial, MaterialError> {
  if (stack.includes(id)) {
    return err(
      createMaterialError('material-circular-inheritance', {
        code: 'material-circular-inheritance',
        leaf,
        chain: [...stack, id],
      }),
    );
  }
  const current = materialAt(table, id);
  if (current === undefined) {
    return err(
      createMaterialError('material-parent-not-found', {
        code: 'material-parent-not-found',
        leaf,
        missingParent: id,
        chain: [...stack, id],
      }),
    );
  }
  const parent = current.parent === undefined ? undefined : materialGuidText(current.parent);
  if (parent === undefined) {
    const lightFunctionContract = validateLightFunctionRoot(id, current);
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
    const valid = validateValues(id, effective, current.parameters);
    if (!valid.ok) return valid;
    const parallax = validateParallaxNormal(id, effective);
    if (!parallax.ok) return parallax;
    return ok({ leaf, chain: [id], asset: { ...current, values } });
  }

  const forbidden = materialChildForbiddenFields(current);
  if (forbidden.length > 0) {
    return err(
      createMaterialError('material-child-contract-invalid', {
        code: 'material-child-contract-invalid',
        material: id,
        parent,
        forbidden,
        action: 'remove-forbidden-fields',
      }),
    );
  }

  const parentResult = resolveChain(parent, leaf, table, [...stack, id]);
  if (!parentResult.ok) return parentResult;
  const parameterContract = validateChildParameters(
    id,
    parentResult.value.asset.parameters,
    current.parameters,
  );
  if (!parameterContract.ok) return parameterContract;
  const valid = validateValues(id, current.values ?? {}, parentResult.value.asset.parameters);
  if (!valid.ok) return valid;
  const merged = mergeMaterial(parentResult.value.asset, current);
  const mergedLightFunctionContract = validateLightFunctionRoot(id, merged);
  if (!mergedLightFunctionContract.ok) return mergedLightFunctionContract;
  const parallax = validateParallaxNormal(
    id,
    effectiveMaterialValues(merged.parameters, merged.values),
  );
  if (!parallax.ok) return parallax;
  if (missingMaterialPass(merged)) {
    return err(
      createMaterialError('material-no-effective-pass', {
        code: 'material-no-effective-pass',
        material: leaf,
      }),
    );
  }
  return ok({ leaf, chain: [...parentResult.value.chain, id], asset: merged });
}

export function resolveMaterialAsset(
  leaf: string,
  table: MaterialSource,
): Result<ResolvedMaterial, MaterialError> {
  const result = resolveChain(leaf, leaf, table, []);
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
