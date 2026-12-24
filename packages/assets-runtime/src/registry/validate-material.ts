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
