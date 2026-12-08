import {
  AssetError,
  type AssetErrorDetail,
  isMaterialTextureParameterType,
  type MaterialAsset,
  type MaterialParameter,
  validateMaterialValues,
} from '@forgeax/engine-types';
import type { AssetRegistry } from '../asset-registry';

function invalidMaterialValue(
  expected: string,
  hint: string,
  detail?: AssetErrorDetail,
): AssetError {
  return new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint,
    ...(detail === undefined ? {} : { detail }),
  });
}

/** Validate the asset-owned parameter schema and pass module identifiers. */
export function validateMaterialPasses(asset: MaterialAsset): AssetError | null {
  const passes = asset.passes;
  if (passes === undefined) return null;
  if (passes.length === 0)
    return invalidMaterialValue(
      'MaterialAsset with at least one pass',
      'add at least one pass descriptor to passes[] before register',
      { passCount: 0 },
    );
  for (let i = 0; i < passes.length; i++)
    if (passes[i]?.program.module.length === 0)
      return invalidMaterialValue(
        'pass.program.module to be a non-empty module identifier',
        `pass[${i}] has an empty program.module`,
      );
  const values: Record<string, unknown> = (asset.values as Record<string, unknown>) ?? {};
  const missingParams: string[] = [];
  const declarations = new Map<string, MaterialParameter>();
  for (const entry of asset.parameters ?? []) {
    if (declarations.has(entry.name)) continue;
    declarations.set(entry.name, entry);
    if (
      values[entry.name] === undefined &&
      entry.default === undefined &&
      !entry.optional &&
      !isMaterialTextureParameterType(entry.type)
    )
      missingParams.push(entry.name);
  }
  const supplied = validateMaterialValues(
    '<material>',
    asset.values ?? {},
    asset.parameters === undefined ? undefined : declarations,
  );
  if (!supplied.ok) {
    const error = supplied.error;
    return invalidMaterialValue(
      error.expected,
      error.hint,
      error.code === 'material-value-type-mismatch'
        ? {
            paramName: error.detail.parameter,
            expectedType: error.detail.expectedType,
            got: typeof values[error.detail.parameter],
          }
        : undefined,
    );
  }
  return missingParams.length > 0
    ? invalidMaterialValue(
        `values to contain keys: ${missingParams.join(', ')}`,
        `missing required params: ${missingParams.join(', ')}`,
        { missingParams },
      )
    : null;
}

const SLICE_EXPECTED =
  'values.slices: [number, number, number, number] with 0 ≤ left + right < region.zw[0] and 0 ≤ top + bottom < region.zw[1]';

function sliceValueError(slices: readonly unknown[]): AssetError | null {
  const fail = (hint: string, got: unknown) =>
    invalidMaterialValue(SLICE_EXPECTED, hint, { paramName: 'slices', got });
  for (let i = 0; i < 4; i++)
    if (typeof slices[i] !== 'number')
      return fail(
        `values.slices[${i}] is not a number (got ${typeof slices[i]})`,
        typeof slices[i],
      );
  for (let i = 0; i < 4; i++)
    if (Number.isNaN(slices[i] as number))
      return fail(
        `values.slices[${i}] is NaN; all four components must be finite non-negative numbers`,
        'NaN',
      );
  for (let i = 0; i < 4; i++)
    if (!Number.isFinite(slices[i] as number))
      return fail(
        `values.slices[${i}] is Infinity; all four components must be finite non-negative numbers`,
        'Infinity',
      );
  for (let i = 0; i < 4; i++)
    if ((slices[i] as number) < 0)
      return fail(
        `values.slices[${i}] = ${slices[i]}; all four components must be non-negative`,
        slices[i] as number,
      );
  return null;
}

/** Sprite 9-slice values fail-fast validation. */
export function validateSpriteSlices(asset: MaterialAsset): AssetError | null {
  if (asset.passes?.[0]?.program.module !== 'forgeax_material::sprite') return null;
  const pv = (asset.values ?? {}) as Record<string, unknown>;
  const slicesRaw = pv.slices;
  if (slicesRaw === undefined) return null;
  const fail = (hint: string, got: unknown) =>
    invalidMaterialValue(SLICE_EXPECTED, hint, { paramName: 'slices', got });
  if (!Array.isArray(slicesRaw))
    return fail(
      `values.slices is not an array (got ${typeof slicesRaw}); must be a 4-tuple [left, top, right, bottom]`,
      typeof slicesRaw,
    );
  if (slicesRaw.length !== 4)
    return fail(
      `values.slices length is ${slicesRaw.length}; must be 4 ([left, top, right, bottom])`,
      slicesRaw.length,
    );
  const compErr = sliceValueError(slicesRaw);
  if (compErr !== null) return compErr;
  const [left, top, right, bottom] = slicesRaw as [number, number, number, number];
  const reg = Array.isArray(pv.region) && pv.region.length >= 4 ? pv.region : undefined;
  const regionZ = typeof reg?.[2] === 'number' ? reg[2] : 1;
  const regionW = typeof reg?.[3] === 'number' ? reg[3] : 1;
  if (left + right >= regionZ)
    return fail(
      `received slices=[${left}, ${top}, ${right}, ${bottom}]; left + right = ${left + right} ≥ ${regionZ} (region.z)`,
      left + right,
    );
  if (top + bottom >= regionW)
    return fail(
      `received slices=[${left}, ${top}, ${right}, ${bottom}]; top + bottom = ${top + bottom} ≥ ${regionW} (region.w)`,
      top + bottom,
    );
  return null;
}

/**
 * feat-20260613-material-paramschema-driven-binding M4 / w23 (D-5 graceful):
 * Return the texture-field name set for the given material-shader id,
 * derived from the registered shader's paramSchema via `derive(paramSchema)
 * .textureFieldNames`. Returns `undefined` when the shader is not yet
 * registered (cross-worktree shader-late-register, plan R-4).
 *
 * Used by `extractFrame` to know which values fields the shader
 * declares as texture handles; the extract layer validates handle-vs-
 * scalar typing and drops misclassified slots so the record stage's
 * MISSING_TEXTURE_HANDLE fallback can take over (white default texture)
 * rather than letting a stray handle reach `device.createBindGroup`.
 */
export function materialShaderTextureFieldNames(
  registry: AssetRegistry,
  shaderId: string,
): ReadonlySet<string> | undefined {
  // A miss is an expected per-material answer here; the optional lookup does
  // not build the not-found diagnostic that lists every registered identifier.
  return registry.shaderRegistry.materialParamSchemaProjection(shaderId)?.derivedInterface
    .textureFieldNames;
}
