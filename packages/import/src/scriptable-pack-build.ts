import { existsSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CookedMaterialRecord, MaterialCookProgram } from '@forgeax/engine-pack/material-cook';
import {
  type NativeCookDraft,
  type NativeCooker,
  NativeCookerRegistry,
} from '@forgeax/engine-pack/native-cooker';
import type {
  PluginModuleReference,
  ScriptablePackSceneComponent,
} from '@forgeax/engine-pack/source';
import { err, ImportError, ok } from '@forgeax/engine-types';
import { errorMessage, isRecord } from './pack-value.js';
import type { AssetOutputProducer, AssetOutputProducerRegistry } from './scriptable-pack.js';
import {
  type ScriptablePackBuildOptions as ExecutionOptions,
  buildScriptablePack as execute,
  buildScriptablePackWorklist as executeWorklist,
  type ScriptablePackBuildWorklistOptions as WorklistOptions,
} from './scriptable-pack-build-core.js';
import {
  createAssetOutputProducerRegistry,
  producePluginAsset,
} from './scriptable-pack-output-producers.js';

export type {
  ScriptablePackBuildProduct,
  ScriptablePackBuildProductCache,
  ScriptablePackBuildResult,
  ScriptablePackBuildWorkItem,
  ScriptablePackBuildWorklistProduct,
} from './scriptable-pack-build-core.js';
export { waterPackReferenceKindFailure } from './scriptable-pack-build-core.js';

export interface ScriptablePackBuildOptions extends Omit<ExecutionOptions, 'cookers'> {
  readonly cookers?: readonly NativeCooker[];
}
export interface ScriptablePackBuildWorklistOptions extends Omit<WorklistOptions, 'cookers'> {
  readonly cookers?: readonly NativeCooker[];
}

export function createCookerRegistry(cookers?: readonly NativeCooker[]): NativeCookerRegistry {
  const result = new NativeCookerRegistry();
  for (const cooker of cookers ?? []) result.register(cooker);
  return result;
}

function sourceRoot(sourcePath: string): string {
  for (let directory = dirname(sourcePath); ; directory = dirname(directory)) {
    if (
      existsSync(resolve(directory, 'forge.json')) ||
      existsSync(resolve(directory, 'package.json'))
    )
      return directory;
    if (dirname(directory) === directory)
      throw new TypeError('plugin source must belong to a project/package or supply projectRoot');
  }
}

/** Source identity is independent of bytes, config, target and machine location. */
export function resolvePluginProgram(
  sourcePath: string,
  module: PluginModuleReference,
  projectRoot?: string,
): { readonly program: string; readonly module: string; readonly export: string } {
  const exportName = module.export ?? 'default';
  if (!module.specifier.startsWith('.')) {
    return {
      program: `npm:${module.specifier}#${encodeURIComponent(exportName)}`,
      module: module.specifier,
      export: exportName,
    };
  }
  const root = projectRoot ?? (isAbsolute(sourcePath) ? sourceRoot(sourcePath) : process.cwd());
  const path = resolve(dirname(resolve(root, sourcePath)), module.specifier);
  const local = relative(root, path).replaceAll('\\', '/');
  if (local === '..' || local.startsWith('../') || isAbsolute(local))
    throw new TypeError(
      'plugin source closure must stay inside its project; declare external packages as npm dependencies',
    );
  return {
    program: `project:${local}#${encodeURIComponent(exportName)}`,
    module: path,
    export: exportName,
  };
}

export const pluginAssetOutputProducer: AssetOutputProducer = {
  kind: 'plugin',
  version: 'plugin-definition/1',
  produce(input) {
    try {
      return producePluginAsset(input, (module) => {
        if (!input.sourcePath)
          throw new TypeError('plugin producer requires the original declaring sourcePath');
        const resolved = resolvePluginProgram(input.sourcePath, module, input.projectRoot);
        return {
          program: resolved.program,
          sourceDependencies: resolved.program.startsWith('project:') ? [resolved.module] : [],
        };
      });
    } catch (cause) {
      return err(
        ImportError.internal(
          'a portable plugin module location within the declared source closure',
          { reason: errorMessage(cause) },
          'repair the module reference or project root and rebuild',
        ),
      );
    }
  },
};

function createMaterialDraftSharing() {
  const programs = new Map<string, MaterialCookProgram>();
  const shaderBytes = new Map<string, Uint8Array>();
  return <P>(draft: NativeCookDraft<P>): NativeCookDraft<P> => {
    const payload = draft.payload as { kind?: unknown; cooked?: CookedMaterialRecord } | null;
    if (
      !isRecord(payload) ||
      payload.kind !== 'material' ||
      payload.cooked?.schemaVersion !== 'material-cook/5' ||
      !Array.isArray(payload.cooked.programs)
    )
      return draft;
    const artifacts = { ...draft.artifacts };
    const sharedPrograms = payload.cooked.programs.map((program) => {
      const artifact = program?.artifact;
      if (
        typeof program?.specializationKey !== 'string' ||
        artifact?.mediaType !== 'text/wgsl' ||
        typeof artifact.path !== 'string' ||
        !(artifact.bytes instanceof Uint8Array)
      )
        return program;
      const prev = shaderBytes.get(artifact.path);
      const bytes =
        prev !== undefined && isDeepStrictEqual(prev, artifact.bytes) ? prev : artifact.bytes;
      if (prev === undefined) shaderBytes.set(artifact.path, bytes);
      const external = Object.hasOwn(artifacts, artifact.path)
        ? artifacts[artifact.path]
        : undefined;
      if (
        external &&
        external.mediaType === artifact.mediaType &&
        isDeepStrictEqual(external.bytes, bytes)
      )
        artifacts[artifact.path] = { ...external, bytes };
      const candidate =
        bytes === artifact.bytes ? program : { ...program, artifact: { ...artifact, bytes } };
      const existing = programs.get(program.specializationKey);
      if (existing === undefined) programs.set(program.specializationKey, candidate);
      else if (isDeepStrictEqual(existing, candidate)) return existing;
      return candidate;
    });
    return {
      ...draft,
      artifacts,
      payload: { ...payload, cooked: { ...payload.cooked, programs: sharedPrograms } } as P,
    };
  };
}
function registry(
  cookers: readonly NativeCooker[] | undefined,
): Pick<NativeCookerRegistry, 'get' | 'runDraft'> {
  const result = createCookerRegistry(cookers);
  const shareMaterial = createMaterialDraftSharing();
  return {
    get: (key) => result.get(key),
    async runDraft<P, I>(key: string, input: I) {
      const draft = await result.runDraft<P, I>(key, input);
      return key === 'material' && draft.ok ? ok(shareMaterial(draft.value)) : draft;
    },
  };
}
/** Node producer assembly. Ordinary execution is shared with the runtime producer. */
export function buildScriptablePack(options: ScriptablePackBuildOptions) {
  return execute({ ...options, cookers: registry(options.cookers) });
}
export function buildScriptablePackWorklist(options: ScriptablePackBuildWorklistOptions) {
  return executeWorklist({ ...options, cookers: registry(options.cookers) });
}

export function createStandardAssetOutputProducerRegistry(
  sceneComponents: readonly ScriptablePackSceneComponent[] = [],
): AssetOutputProducerRegistry {
  const registry = createAssetOutputProducerRegistry(sceneComponents);
  registry.register(pluginAssetOutputProducer);
  return registry;
}
