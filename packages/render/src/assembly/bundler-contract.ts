import type { ShaderRegistry, ShaderRegistryOptions } from '@forgeax/engine-shader';
import type { ImportTransport } from '@forgeax/engine-types';
import type { RhiCaps, RhiLimits } from '@forgeax/engine-types/internal/rhi';

/** Host publication inputs and program services forwarded into renderer assembly. */
export interface BundlerOptions {
  readonly importTransport?: ImportTransport | undefined;
  readonly shaderManifestUrl?: string | undefined;
  readonly readShaderManifest?: ShaderRegistryOptions['readText'];
  readonly prepareShaderProgramCompiler?: ShaderRegistryOptions['prepareProgramCompiler'];
  /** Exact checkout revision emitted by the build-tool adapter. */
  readonly build?: string | undefined;
}

/** CPU publication already admitted by this exact renderer realm. */
export interface RendererHostBundlerOptions extends BundlerOptions {
  readonly admittedShaderCatalog?: ShaderRegistry;
  /** Observe the selected device before its renderer builds GPU resources. */
  readonly onDeviceAdmitted?: (device: {
    readonly caps: RhiCaps;
    readonly limits: RhiLimits;
  }) => void;
}
