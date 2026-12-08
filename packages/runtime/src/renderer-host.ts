import { AssetRegistry, validateAssetBudgetBytes } from '@forgeax/engine-assets-runtime';
import type { RenderError, RendererOptions, RenderResult } from '@forgeax/engine-render';
import { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
import type {
  BundlerOptions,
  RendererHostAssembly,
  RendererHostBundlerOptions,
} from '@forgeax/engine-render/internal/construct-renderer';
import { RhiError, type RhiErrorCode } from '@forgeax/engine-rhi';
import { err, ok } from '@forgeax/engine-types';
import { installDefaultAssetDecoders } from './asset-contributions';
import { type BackendPackSelection, loadBackendPack } from './backend-selection';
import { createMaterialSourceCompiler } from './material-source-compiler';
import { postSpawnResolveJoints } from './scene-instances/index';
import { prepareProgramCompiler, stagePublicationShaders } from './shader-publication';
import { taskShaderProgramCompiler } from './tasks';

export type {
  BundlerOptions,
  RendererHostAssembly,
} from '@forgeax/engine-render/internal/construct-renderer';

const FALLBACK_ERROR_CODES = new Set<RhiErrorCode>([
  'adapter-unavailable',
  'feature-not-enabled',
  'limit-exceeded',
  'rhi-not-available',
  'device-lost',
  'oom',
]);

function canFallbackToWgpu(error: unknown): error is EngineEnvironmentError {
  if (!(error instanceof EngineEnvironmentError)) return false;
  const cause = error.detail.webgpuError;
  if (!(cause instanceof RhiError)) return false;
  if (FALLBACK_ERROR_CODES.has(cause.code)) return true;
  if (cause.code !== 'webgpu-runtime-error') return false;
  const detail = cause.detail;
  if (detail === undefined || !('error' in detail)) return false;
  const nested = detail.error;
  return (
    nested !== null &&
    typeof nested === 'object' &&
    'code' in nested &&
    (nested.code === 'request-adapter-threw' || nested.code === 'request-device-threw')
  );
}

/** Assemble one selected backend and assign environment causes to that channel. */
async function attemptRendererHost(
  constructRendererHost: typeof import('@forgeax/engine-render/internal/construct-renderer').constructRendererHost,
  backend: BackendPackSelection,
  canvas: unknown,
  options: RendererOptions | undefined,
  bundler: RendererHostBundlerOptions | undefined,
): Promise<RenderResult<RendererHostAssembly, RenderError | EngineEnvironmentError>> {
  if (!backend.ok) {
    return err(
      new EngineEnvironmentError('backend initialization failed', {
        wgpuError: backend.error,
      }),
    );
  }
  const result = await constructRendererHost(canvas, options, bundler, backend.value);
  if (
    !result.ok &&
    backend.kind === 'wgpu-webgl2' &&
    result.error instanceof EngineEnvironmentError
  ) {
    return err(
      new EngineEnvironmentError(result.error.reason, {
        wgpuError: result.error.detail.wgpuError ?? result.error.detail.webgpuError,
      }),
    );
  }
  return result;
}

/** Runtime alone owns the native-first, at-most-once backend attempt policy. */
export async function constructRuntimeRendererHost(
  canvas: unknown,
  options?: RendererOptions,
  bundler?: RendererHostBundlerOptions,
): Promise<RenderResult<RendererHostAssembly, RenderError | EngineEnvironmentError>> {
  const publication = {
    ...bundler,
    prepareShaderProgramCompiler:
      bundler?.prepareShaderProgramCompiler ??
      (async () => {
        const prepared = await prepareProgramCompiler();
        return prepared.ok && options?.tasks !== undefined
          ? ok(taskShaderProgramCompiler(prepared.value, options.tasks))
          : prepared;
      }),
  };
  // The publication-only realm never enters Renderer construction. Realm
  // hosts that do build a Renderer can load its code alongside backend selection.
  const [first, { constructRendererHost }] = await Promise.all([
    loadBackendPack(options),
    import('@forgeax/engine-render/internal/construct-renderer'),
  ]);
  let result = await attemptRendererHost(
    constructRendererHost,
    first,
    canvas,
    options,
    publication,
  );
  if (
    first.kind === 'webgpu' &&
    (options?.renderBackend ?? 'auto') === 'auto' &&
    !result.ok &&
    canFallbackToWgpu(result.error)
  ) {
    const primary = result.error.detail.webgpuError;
    const fallback = await loadBackendPack(options, 'wgpu-webgl2');
    result = await attemptRendererHost(
      constructRendererHost,
      fallback,
      canvas,
      options,
      publication,
    );
    if (!result.ok && result.error instanceof EngineEnvironmentError) {
      result = err(
        new EngineEnvironmentError(result.error.reason, {
          webgpuError: primary,
          wgpuError: result.error.detail.wgpuError,
        }),
      );
    }
  }
  if (result.ok) {
    const assets = result.value.assets;
    assets.setMaterialSourceCompiler(
      createMaterialSourceCompiler(assets.shaderRegistry, options?.tasks),
    );
    installDefaultAssetDecoders(assets);
  }
  return result;
}

export { loadBackendPack, loadRhiPack } from './backend-selection';
export type { AssetRegistry };

/** Stage the source Registry and shader readiness before the App installs its decoder leases. */
export function stagePublicationAssets(
  bundler?: BundlerOptions,
  options: {
    readonly assetBudgetBytes?: number;
    readonly shaderPublication?: ReturnType<typeof stagePublicationShaders>;
  } = {},
) {
  if (options.assetBudgetBytes !== undefined) validateAssetBudgetBytes(options.assetBudgetBytes);
  const { catalog, ready } = options.shaderPublication ?? stagePublicationShaders(bundler);
  const assets = new AssetRegistry({
    shaderRegistry: catalog,
    importTransport: bundler?.importTransport,
    postSpawnHook: postSpawnResolveJoints,
    ...(options.assetBudgetBytes === undefined
      ? {}
      : { limits: { maxBytes: options.assetBudgetBytes } }),
  });
  return { assets, ready };
}

/** Obtain the source asset assembly after its CPU shader catalog is ready. */
export async function createPublicationAssets(
  bundler?: BundlerOptions,
  options?: { readonly assetBudgetBytes?: number },
): Promise<AssetRegistry> {
  const { assets, ready } = stagePublicationAssets(bundler, options);
  try {
    installDefaultAssetDecoders(assets);
    await ready;
    return assets;
  } catch (cause) {
    assets.dispose();
    throw cause;
  }
}
