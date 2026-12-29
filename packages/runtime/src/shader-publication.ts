import type { BundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import { ShaderRegistry, type ShaderRegistryOptions } from '@forgeax/engine-shader';
import { ok } from '@forgeax/engine-types';

let registeredProgramCompilerLoader: ShaderRegistryOptions['prepareProgramCompiler'] | undefined;
let registeredSourceOnlyCompilerLoader: ShaderRegistryOptions['prepareProgramCompiler'] | undefined;

/** Register explicit shader program compiler loaders (optional opt-in for pre-cooked builds). */
export function registerShaderProgramCompilerLoaders(loaders: {
  readonly standard?: ShaderRegistryOptions['prepareProgramCompiler'];
  readonly sourceOnly?: ShaderRegistryOptions['prepareProgramCompiler'];
}): void {
  registeredProgramCompilerLoader = loaders.standard;
  registeredSourceOnlyCompilerLoader = loaders.sourceOnly;
}

export const prepareProgramCompiler: NonNullable<
  ShaderRegistryOptions['prepareProgramCompiler']
> = async () =>
  registeredProgramCompilerLoader !== undefined
    ? registeredProgramCompilerLoader()
    : (await import('@forgeax/engine-shader-compiler/program')).prepareShaderProgramCompiler();

const prepareSourceOnlyProgramCompiler: NonNullable<
  ShaderRegistryOptions['prepareProgramCompiler']
> = async () =>
  registeredSourceOnlyCompilerLoader !== undefined
    ? registeredSourceOnlyCompilerLoader()
    : (
        await import('@forgeax/engine-shader-compiler/program')
      ).prepareSourceOnlyShaderProgramCompiler();

const readProgramCompilerProfile: NonNullable<
  ShaderRegistryOptions['readCompilerProfile']
> = async () => {
  const result = await prepareSourceOnlyProgramCompiler();
  return result.ok ? ok(result.value.profile) : result;
};

/** Begin CPU admission independently of a device or World. */
export function stagePublicationShaders(
  bundler?: BundlerOptions & { readonly sourceOnly?: boolean },
) {
  const defaultPrepare =
    bundler?.sourceOnly === true ? prepareSourceOnlyProgramCompiler : prepareProgramCompiler;
  const deferCompiler =
    bundler?.prepareShaderProgramCompiler === undefined && bundler?.sourceOnly !== true;
  const catalog = new ShaderRegistry({
    prepareProgramCompiler: bundler?.prepareShaderProgramCompiler ?? defaultPrepare,
    ...(deferCompiler ? { readCompilerProfile: readProgramCompilerProfile } : {}),
    ...(bundler?.readShaderManifest === undefined ? {} : { readText: bundler.readShaderManifest }),
    manifestUrl:
      bundler !== undefined && 'shaderManifestUrl' in bundler
        ? bundler.shaderManifestUrl
        : '/shaders/manifest.json',
  });
  const ready = catalog.loadManifest().then((result) => {
    if (!result.ok) throw result.error;
    return catalog;
  });
  // A staged caller joins at its original startup boundary.
  void ready.catch(() => {});
  return { catalog, ready };
}
