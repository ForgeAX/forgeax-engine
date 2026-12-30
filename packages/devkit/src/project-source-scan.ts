import { resolve } from 'node:path';
import type { PackError } from '@forgeax/engine-pack/errors';
import { STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS, scanInventory } from '@forgeax/engine-pack/scanner';
import type { ScriptablePackSourceSnapshot } from '@forgeax/engine-pack/source-node';
import { owningAssetLibrary } from './asset-libraries.js';
import { isPluginAssetSourceIgnoredPath } from './build/plugin-assets.js';
import { selectDemandedRenderPlugins } from './build/render-plugin-selection.js';
import { projectEngineSourceOptions } from './engine-binding.js';
import { filesystemPathRelative } from './filesystem-path.js';
import type { CommandError, ProjectFacts } from './types.js';

const EXPLICIT_WATER_CONTENT_LIBRARIES = new Set([
  '@forgeax/engine/content/full',
  '@forgeax/engine-water/content',
  '@forgeax/engine/water/content',
]);

/**
 * True when `path` belongs to `@forgeax/engine/content`'s optional `water/*`
 * domain packs and the project neither uses water nor explicitly mounts a water
 * content library (`@forgeax/engine/content/full` / `@forgeax/engine-water/content`).
 */
export function isExcludedOptionalEngineContentPath(
  facts: Pick<ProjectFacts, 'assetLibraries'>,
  path: string,
  includeOptionalWater: boolean,
): boolean {
  if (includeOptionalWater) return false;
  const library = owningAssetLibrary(facts.assetLibraries, path);
  if (library?.specifier !== '@forgeax/engine/content') return false;
  if (facts.assetLibraries.some((entry) => EXPLICIT_WATER_CONTENT_LIBRARIES.has(entry.specifier))) {
    return false;
  }
  const rel = filesystemPathRelative(library.root, path, false)?.replaceAll('\\', '/');
  return rel !== undefined && (rel === 'water' || rel.startsWith('water/'));
}

/** True when project sources demand optional Water content assets. */
export function projectDemandsOptionalWaterContent(
  facts: Pick<ProjectFacts, 'root' | 'assetLibraries'>,
): boolean {
  if (facts.assetLibraries.some((entry) => EXPLICIT_WATER_CONTENT_LIBRARIES.has(entry.specifier))) {
    return true;
  }
  const selected = selectDemandedRenderPlugins(facts.root);
  return selected.usesWater || selected.plugins.includes('water-slw');
}

/** Project asset roots followed by the read-only roots of mounted asset libraries. */
export function projectSourceRoots(facts: ProjectFacts): string[] {
  return [
    ...facts.assetRoots.map((root) => resolve(facts.root, root)),
    ...facts.assetLibraries.map((library) => library.root),
  ];
}

/**
 * The one authored-source scan shared by Play, builds and `project check`, so a
 * Pack the live generation contract rejects fails the same way everywhere.
 */
export async function scanProjectSources(
  facts: ProjectFacts,
  roots: readonly string[],
  options: {
    readonly sourceSnapshot?: ScriptablePackSourceSnapshot;
    readonly onSourceFailure?: (path: string, error: PackError) => void;
    readonly includeOptionalWater?: boolean;
  } = {},
) {
  const engineOptions = await projectEngineSourceOptions(facts.root);
  const includeOptionalWater =
    options.includeOptionalWater ?? projectDemandsOptionalWaterContent(facts);
  return scanInventory(roots, {
    ignorePath: (path) =>
      isExcludedOptionalEngineContentPath(facts, path, includeOptionalWater) ||
      isPluginAssetSourceIgnoredPath(
        owningAssetLibrary(facts.assetLibraries, path)?.root ?? facts.root,
        path,
      ),
    scriptablePack: {
      ...STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS,
      metadataOnly: true,
      ...engineOptions,
      ...(options.sourceSnapshot === undefined ? {} : { sourceSnapshot: options.sourceSnapshot }),
    },
    ...(options.onSourceFailure === undefined ? {} : { onSourceFailure: options.onSourceFailure }),
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reports the innermost authored-source diagnostic of a failed scan. When the
 * scanner wraps a Pack source failure in an outer code, preserve the innermost
 * authoring code and retain the outer code in `detail.via`.
 */
export function projectSourceFailure(cause: unknown): CommandError {
  const outer = record(cause);
  const inner = record(outer?.cause);
  const owner =
    typeof inner?.code === 'string' &&
    typeof inner.expected === 'string' &&
    typeof inner.hint === 'string'
      ? inner
      : outer;
  const code = typeof owner?.code === 'string' ? owner.code : 'project-source-invalid';
  const detail = record(owner?.detail) ?? {};
  const outerDetail = record(outer?.detail);
  const path =
    typeof detail.path === 'string'
      ? detail.path
      : typeof outerDetail?.path === 'string'
        ? outerDetail.path
        : typeof detail.sourcePath === 'string'
          ? detail.sourcePath
          : undefined;
  return {
    code,
    expected:
      typeof owner?.expected === 'string' ? owner.expected : 'every authored Pack source to load',
    hint:
      typeof owner?.hint === 'string'
        ? owner.hint
        : 'Repair the reported Pack source and run project check again.',
    detail: {
      ...detail,
      ...(owner !== outer && typeof outer?.code === 'string' && outer.code !== code
        ? { via: outer.code }
        : {}),
      ...(path === undefined ? {} : { path }),
    },
  };
}
