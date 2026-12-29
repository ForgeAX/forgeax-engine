import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface EngineAuthoringPackage {
  readonly role: 'runtime' | 'tool';
  readonly name: string;
  readonly version: string;
  readonly root: string;
  readonly fileCount: number;
  readonly byteCount: number;
}

interface EngineAuthoringTemplate {
  readonly id: string;
  readonly root: string;
}

export interface EngineSkill {
  readonly id: string;
  readonly root: string;
  readonly fileCount: number;
  readonly byteCount: number;
}

export interface EngineAuthoringManifest {
  readonly engineVersion: string;
  readonly engineCommit: string;
  readonly requirements: {
    readonly node: string;
    readonly pnpm: string;
    readonly pnpmStoreFormat: string;
  };
  readonly packages: readonly EngineAuthoringPackage[];
  readonly templates: readonly EngineAuthoringTemplate[];
  readonly skills: readonly EngineSkill[];
  readonly assetLibraries?: Readonly<Record<string, string>>;
  readonly artifacts: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

const RETIRED_TEMPLATES = new Set(['game-2d']);
const RETIRED_SKILLS = new Set(['forgeax-engine-3a']);

export interface EngineAuthoringContext {
  readonly root: string;
  readonly manifest: EngineAuthoringManifest;
  readonly templates: ReadonlyMap<string, string>;
}

const ENGINE_BUILD_CACHE_SEED = 'build-cache';
const PROJECT_BUILD_CACHE_REFERENCE = '.forgeax/engine-build-cache.json';

export async function configureEngineBuildCache(
  authoringRoot: string,
  projectRoot: string,
): Promise<void> {
  const seed = resolve(authoringRoot, ENGINE_BUILD_CACHE_SEED);
  if (!(await readable(seed))) return;
  const reference = resolve(projectRoot, PROJECT_BUILD_CACHE_REFERENCE);
  await mkdir(dirname(reference), { recursive: true });
  await writeFile(reference, JSON.stringify(await realpath(seed)));
}

export async function readEngineBuildCache(projectRoot: string): Promise<string | undefined> {
  try {
    const seed: unknown = JSON.parse(
      await readFile(resolve(projectRoot, PROJECT_BUILD_CACHE_REFERENCE), 'utf8'),
    );
    if (typeof seed === 'string' && isAbsolute(seed) && (await readable(seed))) return seed;
  } catch {
    // Missing or unreadable project reference; fall back to bundled authoring build-cache.
  }
  return discoverBundledEngineBuildCache(projectRoot);
}

async function readValidatedAuthoringBuildCache(engineRoot: string): Promise<string | undefined> {
  const authoringRoot = resolve(engineRoot, 'authoring');
  const manifestPath = resolve(authoringRoot, 'engine-authoring.json');
  if (!(await readable(manifestPath))) return undefined;
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as EngineAuthoringManifest;
  const installed = JSON.parse(await readFile(resolve(engineRoot, 'package.json'), 'utf8')) as {
    readonly name: string;
    readonly version: string;
  };
  if (installed.name !== '@forgeax/engine' || installed.version !== manifest.engineVersion)
    return undefined;
  const seed = resolve(authoringRoot, ENGINE_BUILD_CACHE_SEED);
  return (await readable(seed)) ? await realpath(seed) : undefined;
}

async function discoverBundledEngineBuildCache(projectRoot: string): Promise<string | undefined> {
  try {
    const context = await findEngineAuthoringContext();
    if (context !== undefined) {
      const seed = resolve(context.root, ENGINE_BUILD_CACHE_SEED);
      if (await readable(seed)) return await realpath(seed);
    }
  } catch {
    // Version mismatch or unreadable authoring context leaves seed unset.
  }
  if (process.env.FORGEAX_ENGINE_AUTHORING_ROOT !== undefined) return undefined;
  try {
    return await readValidatedAuthoringBuildCache(
      resolve(projectRoot, 'node_modules', '@forgeax', 'engine'),
    );
  } catch {
    return undefined;
  }
}

async function readable(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function findEngineAuthoringContext(): Promise<EngineAuthoringContext | undefined> {
  const configured = process.env.FORGEAX_ENGINE_AUTHORING_ROOT;
  let cursor = resolve(configured ?? dirname(fileURLToPath(import.meta.url)));
  for (;;) {
    const authoringRoot = configured !== undefined ? cursor : resolve(cursor, 'authoring');
    const path = resolve(authoringRoot, 'engine-authoring.json');
    if (await readable(path)) {
      const manifest = JSON.parse(await readFile(path, 'utf8')) as EngineAuthoringManifest;
      if (configured === undefined) {
        const installed = JSON.parse(await readFile(resolve(cursor, 'package.json'), 'utf8')) as {
          readonly name: string;
          readonly version: string;
        };
        if (installed.name !== '@forgeax/engine' || installed.version !== manifest.engineVersion)
          throw new Error('engine-authoring-version-mismatch');
      }
      const skills = manifest.skills.filter((skill) => !RETIRED_SKILLS.has(skill.id));
      const templates = manifest.templates.filter(
        (template) => !RETIRED_TEMPLATES.has(template.id),
      );
      return {
        root: authoringRoot,
        manifest: { ...manifest, skills, templates },
        templates: new Map(
          templates.map((template) => [template.id, resolve(authoringRoot, template.root)]),
        ),
      };
    }
    if (configured !== undefined) return undefined;
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

async function findMonorepoViewHost(): Promise<string | undefined> {
  let cursor = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const hostPack = resolve(cursor, 'tools/view/host.pack.json');
    const viewPkg = resolve(cursor, 'tools/view/package.json');
    const workspaceFile = resolve(cursor, 'pnpm-workspace.yaml');
    if (
      (await readable(workspaceFile)) &&
      (await readable(hostPack)) &&
      (await readable(viewPkg))
    ) {
      return hostPack;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

export async function findBundledViewHost(): Promise<string | undefined> {
  const context = await findEngineAuthoringContext();
  if (context !== undefined) {
    const path = resolve(context.root, 'tools/view/host.pack.json');
    if (await readable(path)) return path;
  }
  if (process.env.FORGEAX_ENGINE_AUTHORING_ROOT !== undefined) return undefined;
  return findMonorepoViewHost();
}
