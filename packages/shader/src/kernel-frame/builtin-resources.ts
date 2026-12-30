import type {
  KernelBlendMode,
  KernelOwnedAssetApi,
  KernelShaderProgramDesc,
} from './kernel-interfaces.js';
import type { ShaderProgramId } from './kernel-primitives.js';
import {
  err,
  type KernelError,
  LAYOUT_FAMILY_SCENE_4BGL,
  ok,
  type Result,
} from './kernel-primitives.js';

export const RENDER_ENTRY_POINTS = { vertexEntryPoint: 'vs_main', fragmentEntryPoint: 'fs_main' };

export class BuiltinResources {
  private readonly undo: (() => void)[] = [];
  private failed: KernelError | undefined;

  private constructor(private readonly assets: KernelOwnedAssetApi) {}

  static create<T>(
    assets: KernelOwnedAssetApi,
    build: (resources: BuiltinResources) => T,
  ): Result<T, KernelError> {
    const resources = new BuiltinResources(assets);
    try {
      return ok(build(resources));
    } catch (cause) {
      for (let i = resources.undo.length - 1; i >= 0; i--) resources.undo[i]?.();
      if (resources.failed !== undefined && cause === resources.failed)
        return err(resources.failed);
      throw cause;
    }
  }

  /** Record a successful acquisition until ownership transfers to the complete renderer. */
  take<T>(result: Result<T, KernelError>, release: (value: T) => unknown): T {
    if (!result.ok) {
      this.failed = result.error;
      throw result.error;
    }
    const value = result.value;
    this.undo.push(() => release(value));
    return value;
  }

  shader(desc: KernelShaderProgramDesc): ShaderProgramId {
    return this.take(this.assets.registerShaderProgram(desc), (id) =>
      this.assets.destroyShaderProgram(id),
    );
  }

  scene(
    code: string,
    layout: readonly GPUVertexBufferLayout[],
    label: string,
    format?: GPUTextureFormat,
    topology?: KernelShaderProgramDesc['primitiveTopology'],
  ): ShaderProgramId {
    return this.shader({
      code,
      ...(format === undefined ? { vertexEntryPoint: 'vs_shadow' } : RENDER_ENTRY_POINTS),
      layoutFamilyId: LAYOUT_FAMILY_SCENE_4BGL,
      vertexBufferLayouts: layout,
      colorFormats: format === undefined ? [] : [format],
      ...(format === undefined
        ? {
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: true,
              depthCompare: 'greater-equal',
              depthBias: 0,
              depthBiasSlopeScale: 0,
              depthBiasClamp: 0,
            },
          }
        : { depthFormat: 'depth32float' }),
      ...(topology === undefined ? {} : { primitiveTopology: topology }),
      label,
    });
  }

  fullscreen(
    code: string,
    format: GPUTextureFormat,
    label: string,
    stages: Pick<KernelShaderProgramDesc, 'vertexEntryPoint' | 'fragmentEntryPoint'>,
    blendMode?: KernelBlendMode,
    bindGroupLayouts?: KernelShaderProgramDesc['bindGroupLayouts'],
  ): ShaderProgramId {
    return this.shader({
      code,
      ...stages,
      layoutFamilyId: 0,
      ...(bindGroupLayouts === undefined ? {} : { bindGroupLayouts }),
      colorFormats: [format],
      ...(blendMode === undefined ? {} : { blendMode }),
      label,
    });
  }
}
