import {
  assertMaterialAsset,
  err,
  type MaterialRootAsset,
  type MaterialTemplateSources,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { createMaterialArtifactDigest, type MaterialCookRefs } from './evidence/material-cook.js';
import { AssetGuid } from './guid.js';
import { isRecord, isStringArray } from './internal-json.js';

export {
  type CookedMaterialRecord,
  checkMaterialProgramSetDigest,
  collectMaterialCookRefs,
  createMaterialArtifactDigest,
  createMaterialCookIdentity,
  createMaterialProgramSetDigest,
  isStandardMaterialRecord,
  MATERIAL_RASTER_SOURCES_PATH,
  MATERIAL_RASTER_SOURCES_SCHEMA,
  type MaterialCookArtifact,
  type MaterialCookArtifactIdentity,
  type MaterialCookProgram,
  type MaterialCookProgramContext,
  type MaterialCookRasterContext,
  type MaterialCookRasterSourceArtifact,
  type MaterialCookRayContext,
  type MaterialCookReceipt,
  type MaterialCookRecordError,
  type MaterialCookRefs,
  type MaterialCookWasmProvenance,
  type MaterialRasterSourcePublication,
  type MaterialSourcePublication,
  materialLayerPlanIdentity,
  materialProgramContextForPass,
  materialProgramContextKey,
  materialRasterSourceSelection,
  projectCookedMaterialRecord,
  rebindMaterialPublicationGeneration,
  type SourceCookedMaterialRecord,
  serializeCookedMaterialRecord,
  serializeMaterialCookReceipt,
  validateCookedMaterialRecord,
  validateMaterialCookProgramContext,
  validateMaterialRasterSourcePublication,
  validateSourceCookedMaterialRecord,
  validMaterialRasterSourceInputs,
  validMaterialRasterSourceSelection,
  withMaterialPublicationGeneration,
} from './evidence/material-cook.js';

export const MATERIAL_TEMPLATE_SOURCES_MEDIA_TYPE = 'application/vnd.forgeax.material-sources+json';

/** The Pack binds a resolved material to immutable WGSL inputs. It carries no selected programs. */
export interface MaterialTemplatePublication {
  readonly schemaVersion: 'material-template/1';
  readonly guid: string;
  readonly resolved: MaterialRootAsset;
  readonly refs: MaterialCookRefs;
  readonly sourceArtifact: { readonly path: string; readonly digest: string };
}

export type { MaterialTemplateSources } from '@forgeax/engine-types';

/** Validate the durable contract independently of whether a renderer has a compiler. */
export function validateMaterialTemplatePublication(
  input: unknown,
): Result<MaterialTemplatePublication, string> {
  if (
    !isRecord(input) ||
    input.schemaVersion !== 'material-template/1' ||
    typeof input.guid !== 'string' ||
    !AssetGuid.parse(input.guid).ok ||
    !isRecord(input.sourceArtifact) ||
    typeof input.sourceArtifact.path !== 'string' ||
    typeof input.sourceArtifact.digest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(input.sourceArtifact.digest) ||
    input.sourceArtifact.path !== `material-sources/${input.sourceArtifact.digest.slice(7)}.json`
  )
    return err('invalid material template identity or source artifact');
  const refs = input.refs;
  if (
    !isRecord(refs) ||
    !isStringArray(refs.parent) ||
    !isStringArray(refs.textures) ||
    !isStringArray(refs.samplers) ||
    !isStringArray(refs.modules)
  )
    return err('invalid material template references');
  try {
    assertMaterialAsset(input.resolved, input.guid);
    if (input.resolved.parent !== undefined || input.resolved.passes?.length === undefined)
      return err('material template requires the resolved root with its passes');
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
  return ok({
    schemaVersion: input.schemaVersion,
    guid: input.guid,
    resolved: input.resolved,
    refs: {
      parent: refs.parent,
      textures: refs.textures,
      samplers: refs.samplers,
      modules: refs.modules,
    },
    sourceArtifact: { path: input.sourceArtifact.path, digest: input.sourceArtifact.digest },
  });
}

export function readMaterialTemplateSources(
  bytes: Uint8Array,
  expectedDigest: string,
): Result<MaterialTemplateSources, string> {
  if (createMaterialArtifactDigest(bytes) !== expectedDigest)
    return err('material template source artifact digest mismatch');
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const entries = (v: unknown): v is Readonly<Record<string, string>> =>
      isRecord(v) && Object.values(v).every((s) => typeof s === 'string');
    if (!isRecord(parsed) || !entries(parsed.engine) || !entries(parsed.project))
      return err('invalid material template source library');
    return ok({ engine: parsed.engine, project: parsed.project });
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
}
