import type {
  MaterialShaderSelection,
  MaterialShaderSelectionResult,
  MaterialShaderTemplate,
  PreparedMaterialShaderTemplate,
  ShaderProgramCompiler,
  ShaderProgramTemplate,
} from '@forgeax/engine-shader';
import { err, type MaterialProgramAddress, ok, type Result } from '@forgeax/engine-types';
import {
  type PreparedShaderCompiler,
  prepareShaderCompiler,
  shaderImportClosure,
} from './compile.js';
import {
  engineMaterialArtifactReceipt,
  engineMaterialForwardFog,
  engineShaderDefines,
  prepareEngineShaderImportScanner,
  prepareEngineShaderSource,
} from './engine-program.js';
import { ShaderError } from './errors.js';
import {
  compileMaterialAddressSelection,
  compileMaterialSelection,
  selectionAbi,
} from './material/cook.js';
import {
  supportsMaterialInlineReflection,
  supportsMaterialLodCoverage,
  supportsMaterialViewClipping,
} from './material/pack-material-contract.js';
import { MATERIAL_WGSL_PROFILE } from './material/profile.js';
import { compileRayMaterialSelection } from './material/ray-material.js';
import { buildMaterialSourceCatalog } from './material/source-catalog.js';

function materialCompileFailure(cause: { readonly message: string; readonly hint?: string }) {
  return err(
    new ShaderError({
      code: 'shader-compile-failed',
      expected: 'a valid material program for the selected pass and renderer context',
      message: cause.message,
      hint: cause.hint ?? 'repair the authored material source or selected pass contract',
    }),
  );
}

function rasterCoverageFor(
  program: Parameters<typeof supportsMaterialLodCoverage>[0] &
    Parameters<typeof supportsMaterialInlineReflection>[0] & { readonly module: string },
  sceneIndex?: boolean,
) {
  return {
    ...(supportsMaterialViewClipping(program.module)
      ? {
          rasterCoverage: (supportsMaterialLodCoverage(program, sceneIndex)
            ? 'clipping-and-lod'
            : 'clipping') as 'clipping-and-lod' | 'clipping',
        }
      : {}),
    ...(supportsMaterialInlineReflection(program) ? { inlineReflection: true as const } : {}),
  };
}

function prepareMaterialShaderTemplate(
  compiler: PreparedShaderCompiler,
  template: MaterialShaderTemplate,
): Result<PreparedMaterialShaderTemplate, ShaderError> {
  const records = (modules: Readonly<Record<string, string>>) =>
    Object.entries(modules).map(([path, source]) => ({ path, source }));
  const catalog = buildMaterialSourceCatalog({
    engine: records(template.sources.engine),
    project: records(template.sources.project),
  });
  if (!catalog.ok) return materialCompileFailure(catalog.error);
  const material = {
    material: template.guid,
    table: { [template.guid]: template.material },
    sources: catalog.value,
  };
  return ok<PreparedMaterialShaderTemplate>({
    selectAddress(request: MaterialShaderSelection, address: MaterialProgramAddress) {
      const { pass, context, vertexColorAvailable } = request;
      if (context.pipeline === 'ray') {
        if (address !== 'direct') return ok(undefined);
        const selected = this.select(request);
        return !selected.ok
          ? selected
          : ok(selected.value === undefined ? undefined : { program: selected.value.direct });
      }
      const compiled = compileMaterialAddressSelection(
        { ...material, context, vertexColorAvailable },
        compiler,
        { pass, address },
      );
      if (!compiled.ok) return materialCompileFailure(compiled.error);
      const result = compiled.value;
      if (result === undefined) return ok(undefined);
      const entry = address === 'scene-index' ? result.abi.sceneIndexEntry : result.abi.directEntry;
      return ok({
        program: {
          wgsl: result.compile.wgsl,
          ...(entry === undefined ? {} : { entry }),
          abi: selectionAbi(result.abi, result.compile),
        },
        ...rasterCoverageFor(result, address === 'scene-index'),
      });
    },
    select({
      pass,
      context,
      vertexColorAvailable,
    }: MaterialShaderSelection): Result<MaterialShaderSelectionResult | undefined, ShaderError> {
      if (context.pipeline === 'ray') {
        const result = compileRayMaterialSelection(
          { ...material, context: context.pass },
          compiler,
        );
        if (!result.ok)
          return result.error.code === 'ray-material-unsupported'
            ? ok(undefined)
            : materialCompileFailure(result.error);
        return ok({
          direct: {
            wgsl: result.value.program.wgsl,
            entry: context.pass === 'ray-hit' ? 'cs_surface' : 'vs_card',
          },
        });
      }
      const result = compileMaterialSelection(
        { ...material, context, vertexColorAvailable },
        compiler,
        [pass],
      );
      if (!result.ok) return materialCompileFailure(result.error);
      const program = result.value.passes[0];
      if (program === undefined) return ok(undefined);
      return ok({
        direct: {
          wgsl: program.compile.wgsl,
          entry: program.abi.directEntry,
          abi: selectionAbi(program.abi, program.compile),
        },
        ...(program.sceneCompile === undefined || program.abi.sceneIndexEntry === undefined
          ? {}
          : {
              sceneIndex: {
                wgsl: program.sceneCompile.wgsl,
                entry: program.abi.sceneIndexEntry,
                abi: selectionAbi(program.abi, program.sceneCompile),
              },
            }),
        ...rasterCoverageFor(program),
      });
    },
  });
}

/** One initialized compiler service; source/reflection cache and GPU lifetime remain Registry-owned. */
export async function prepareShaderProgramCompiler(): Promise<
  Result<ShaderProgramCompiler, ShaderError>
> {
  const prepared = await prepareShaderCompiler();
  if (!prepared.ok) return prepared;
  const compiler = prepared.value;
  const importScanners = new WeakMap<
    ShaderProgramTemplate,
    ReturnType<typeof prepareEngineShaderImportScanner>
  >();
  const profile = Object.freeze({ ...MATERIAL_WGSL_PROFILE });
  return ok(
    Object.freeze({
      profile,
      prepareMaterial: (template: MaterialShaderTemplate) =>
        prepareMaterialShaderTemplate(compiler, template),
      compile(template: ShaderProgramTemplate, defines: Readonly<Record<string, boolean>>) {
        const engine = template.engine;
        const effectiveDefines =
          engine === undefined
            ? defines
            : engineShaderDefines(
                engine.identifier ?? '',
                template.options?.defines,
                defines,
                engine.pointShadows,
                engine.paramSchema,
              );
        const file = {
          id: engine?.identifier ?? '<shader-template>',
          source: template.source,
          ...(engine === undefined ? {} : { paramSchema: engine.paramSchema }),
          ...(engine?.identifier === undefined ? {} : { reservedIdentifier: engine.identifier }),
          ...(engine?.surfaceModule === undefined ? {} : { surfaceModule: engine.surfaceModule }),
          ...(engine?.program === undefined ? {} : { program: engine.program }),
        };
        let readImports = importScanners.get(template);
        if (engine !== undefined && readImports === undefined) {
          readImports = prepareEngineShaderImportScanner(template.imports);
          importScanners.set(template, readImports);
        }
        const lowered =
          engine === undefined
            ? ok({ source: template.source, imports: template.imports })
            : prepareEngineShaderSource(
                file,
                template.imports,
                template.imports,
                effectiveDefines,
                readImports,
              );
        if (!lowered.ok)
          return err(
            new ShaderError({
              code: 'shader-compile-failed',
              expected: 'a valid Engine Surface and parameter source contract',
              message: lowered.error.message,
              hint: 'repair the authored source contract before selecting this program',
            }),
          );
        const compiled = compiler.compile(lowered.value.source, {
          ...template.options,
          id: file.id,
          imports: shaderImportClosure(lowered.value.source, lowered.value.imports),
          defines: { ...effectiveDefines },
        });
        if (!compiled.ok) return compiled;
        const receipt =
          engine === undefined
            ? ok(undefined)
            : engineMaterialArtifactReceipt(file, compiled.value, effectiveDefines);
        if (!receipt.ok) return receipt;
        const forwardFog = engineMaterialForwardFog(file);
        return ok({
          ...(forwardFog === undefined ? {} : { forwardFog }),
          manifestEntry: {
            ...compiled.value.manifestEntry,
            compilerProfile: MATERIAL_WGSL_PROFILE,
          },
          uvSetCount: compiled.value.uvSetCount,
          ...(receipt.value === undefined ? {} : { receipt: receipt.value }),
        });
      },
    }),
  );
}

/**
 * Source-only catalog validator for split Engine Workers whose child Render Worker
 * owns actual backend/feature WGSL variant composition. Does not load render-wasm.
 */
export async function prepareSourceOnlyShaderProgramCompiler(): Promise<
  Result<ShaderProgramCompiler, ShaderError>
> {
  const profile = Object.freeze({ ...MATERIAL_WGSL_PROFILE });
  const deferredError = () =>
    materialCompileFailure({
      message: 'Source-only shader program compiler defers WGSL composition to the GPU consumer',
      hint: 'use prepareShaderProgramCompiler on the renderer realm that owns GPU backend selection',
    });
  return ok(
    Object.freeze({
      profile,
      sourceOnly: true,
      prepareMaterial(template: MaterialShaderTemplate) {
        const records = (modules: Readonly<Record<string, string>>) =>
          Object.entries(modules).map(([path, source]) => ({ path, source }));
        const catalog = buildMaterialSourceCatalog({
          engine: records(template.sources.engine),
          project: records(template.sources.project),
        });
        if (!catalog.ok) return materialCompileFailure(catalog.error);
        return ok<PreparedMaterialShaderTemplate>({
          selectAddress: () => deferredError(),
          select: () => deferredError(),
        });
      },
      compile: () => deferredError(),
    }),
  );
}
