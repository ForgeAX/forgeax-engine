import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS } from '@forgeax/engine-import';
import { projectScriptablePackSceneComponents } from '@forgeax/engine-pack/source';
import { describe, expect, it } from 'vitest';

function isEcsComponentToken(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as {
    readonly name?: unknown;
    readonly fields?: unknown;
    readonly storage?: unknown;
  };
  return (
    typeof candidate.name === 'string' &&
    candidate.name.length > 0 &&
    !candidate.name.startsWith('__') &&
    candidate.fields !== null &&
    typeof candidate.fields === 'object' &&
    !Array.isArray(candidate.fields) &&
    (candidate.storage === 'table' || candidate.storage === 'sparse')
  );
}

const EXCLUDED_TOOL_PACKAGES = new Set([
  'dawn-node',
  'devkit',
  'engine',
  'mesh-io',
  'rhi-wgpu-native',
  'shader-compiler',
  'vfx-compiler',
  'vite-plugin-pack',
  'vite-plugin-rhi-debug',
  'vite-plugin-shader',
]);

const SKIPPED_SUBPATH_FRAGMENTS = ['*', 'worker', 'native', 'cli'];

interface PackageManifestShape {
  readonly name?: string;
  readonly main?: string;
  readonly exports?: Readonly<Record<string, unknown>>;
}

function shouldScanExportSubpath(subpath: string): boolean {
  if (subpath === './package.json') return false;
  return !SKIPPED_SUBPATH_FRAGMENTS.some((fragment) => subpath.includes(fragment));
}

function resolveExportTargetPath(target: unknown): string | undefined {
  if (typeof target === 'string') return target;
  if (target === null || typeof target !== 'object') return undefined;
  const record = target as Record<string, unknown>;
  const candidate = record.browser ?? record.import ?? record.default;
  return typeof candidate === 'string' ? candidate : undefined;
}

function listScannableEntryPaths(pkgRoot: string, manifest: PackageManifestShape): string[] {
  if (!manifest.name?.startsWith('@forgeax/engine-')) return [];
  const exportMap = manifest.exports ?? (manifest.main ? { '.': manifest.main } : {});
  const paths: string[] = [];
  for (const [subpath, target] of Object.entries(exportMap)) {
    if (!shouldScanExportSubpath(subpath)) continue;
    const rel = resolveExportTargetPath(target);
    if (rel) paths.push(resolve(pkgRoot, rel));
  }
  return paths;
}

async function readPackageEntries(pkgRoot: string): Promise<string[]> {
  try {
    const raw = await readFile(resolve(pkgRoot, 'package.json'), 'utf8');
    return listScannableEntryPaths(pkgRoot, JSON.parse(raw) as PackageManifestShape);
  } catch {
    return [];
  }
}

async function collectEntryComponents(
  entryPath: string,
  discovered: Map<string, Readonly<Record<string, string>>>,
): Promise<void> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
  } catch {
    return;
  }
  for (const exported of Object.values(mod)) {
    if (!isEcsComponentToken(exported)) continue;
    const [projected] = projectScriptablePackSceneComponents([exported as never]);
    if (projected && !discovered.has(projected.name)) {
      discovered.set(projected.name, projected.fields);
    }
  }
}

describe('BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS parity', () => {
  it('pre-registers every exported built-in Engine ECS component with exact field schemas', {
    timeout: 60_000,
  }, async () => {
    const packagesRoot = resolve(import.meta.dirname, '../../..');
    const dirs = (await readdir(packagesRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !EXCLUDED_TOOL_PACKAGES.has(entry.name))
      .map((entry) => entry.name)
      .sort();

    const discovered = new Map<string, Readonly<Record<string, string>>>();
    for (const dir of dirs) {
      const entries = await readPackageEntries(resolve(packagesRoot, dir));
      for (const entryPath of entries) {
        await collectEntryComponents(entryPath, discovered);
      }
    }

    const registered = new Map(
      BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS.map((entry) => [entry.name, entry.fields]),
    );
    expect(discovered.size).toBeGreaterThanOrEqual(100);
    for (const [name, fields] of discovered) {
      expect(registered.get(name), `missing built-in component ${name}`).toEqual(fields);
    }
  });
});
