import { getAdmittedParamSchemaInterface, type ParamSchemaEntry } from '@forgeax/engine-types';

/** The real u32 material parameter owns the optional shader/resource contract. */
export function materialUsesDirectDfgLut(
  schema: readonly { readonly name: string; readonly type: string }[] | undefined,
): boolean {
  if (schema === undefined) return false;
  const admitted = getAdmittedParamSchemaInterface(schema as readonly ParamSchemaEntry[]);
  if (admitted !== undefined)
    return admitted.parameterTypes.get('directMultiscatteringLut') === 'u32';
  return schema.some((entry) => entry.name === 'directMultiscatteringLut' && entry.type === 'u32');
}
