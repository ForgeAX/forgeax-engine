import type {
  CookedMaterialRecord,
  MaterialCookArtifactIdentity,
  MaterialCookProgram,
  MaterialCookProgramContext,
  MaterialCookRasterContext,
  MaterialRasterSourcePublication,
} from '@forgeax/engine-pack/material-cook';
import {
  isStandardRootModule,
  type MaterialRasterSourceSelection,
  sha256Bytes,
} from '@forgeax/engine-types';

function compareCanonicalStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJsonValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return [...value];
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => compareCanonicalStrings(a, b))
        .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
    );
  }
  return value;
}

/** Lightweight runtime helper avoiding a static import of `@forgeax/engine-pack/material-cook`. */
export function createMaterialArtifactDigest(bytes: Uint8Array): string {
  return `sha256:${sha256Bytes(bytes)}`;
}

/** Lightweight runtime helper avoiding a static import of `@forgeax/engine-pack/material-cook`. */
export function isStandardMaterialRecord(record: Pick<CookedMaterialRecord, 'resolved'>): boolean {
  return record.resolved.passes.some((pass) => isStandardRootModule(pass.program.module));
}

/** Canonical context key matching publication validation without pulling the Cook validator. */
export function materialProgramContextKey(context: MaterialCookProgramContext): string {
  return JSON.stringify(canonicalJsonValue(context));
}

/** One pass-domain projection matching the cooker without pulling the full Cook validator. */
export function materialProgramContextForPass(
  context: MaterialCookRasterContext,
  lightMode: string,
): MaterialCookRasterContext {
  const pass = /shadow/i.test(lightMode)
    ? 'shadow'
    : /depth/i.test(lightMode)
      ? 'depth'
      : 'forward';
  const { visibleSurface, inlineReflection, ...base } = context;
  const pipeline = /deferred|gbuffer/i.test(lightMode) ? 'deferred' : context.pipeline;
  const visible = pass === 'forward' && visibleSurface === true;
  return {
    ...base,
    pipeline,
    pass,
    ...(visible ? { visibleSurface: true } : {}),
    ...(inlineReflection === true && pass === 'forward' && pipeline === 'forward' && !visible
      ? { inlineReflection: true }
      : {}),
  };
}

/** Project one verified raster source selection without pulling the full Cook validator. */
export function materialRasterSourceSelection(
  material: string,
  publication: MaterialRasterSourcePublication,
  program: MaterialCookProgram<MaterialCookArtifactIdentity>,
): MaterialRasterSourceSelection | undefined {
  const selected = program.selections[0];
  if (
    selected?.context.pipeline === 'ray' ||
    selected?.address === undefined ||
    selected.abi === undefined
  ) {
    return undefined;
  }
  const overrides = publication.vertexColorOverrides;
  const key = program.specializationKey;
  const vertexColorAvailable = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
  return {
    material,
    pass: selected.pass,
    context: selected.context,
    address: selected.address,
    artifactDigest: program.artifact.digest,
    ...(vertexColorAvailable === undefined ? {} : { vertexColorAvailable }),
  };
}
