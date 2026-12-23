export type { RenderTargetMaterialSourceBinding } from '@forgeax/engine-render/internal';

import { AssetGuid } from '@forgeax/engine-pack/guid';
import type {
  RenderError,
  RenderResult,
  RenderTarget,
  RenderTargetDescriptor,
  RenderTargetTextureSource,
  RenderTargetTextureSourceOptions,
} from '@forgeax/engine-render';
import {
  admitRenderTargetDescriptor,
  createRenderTargetMaterialSource,
  createRenderTargetOwner,
  type RenderTargetAdmissionLimits,
  RenderTargetCapabilityMissingError,
  RenderTargetDescriptorInvalidError,
  RenderTargetStateInvalidError,
  resolveRenderTargetMaterialSource,
  retireRenderTargetMaterialSources,
} from '@forgeax/engine-render/internal';

const DEFAULT_LIMITS: RenderTargetAdmissionLimits = {
  maxTextureDimension2D: 8192,
  maxTextureDimension3D: 2048,
  maxTextureArrayLayers: 256,
  maxBytesPerTarget: 256 * 1024 * 1024,
  renderableFormats: [
    'rgba16float',
    'rgba8unorm',
    'rgba8unorm-srgb',
    'r8unorm',
    'rg8unorm',
    'r16float',
    'rg16float',
    'r32float',
    'rg32float',
    'rgba32float',
  ],
  sampleCounts: [1, 4],
  depthFormats: ['depth24plus-stencil8', 'depth32float'],
};
const stateInvalidErr = (
  detail: ConstructorParameters<typeof RenderTargetStateInvalidError>[0],
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetStateInvalidError(detail),
});
const descriptorInvalidErr = (
  field: string,
  value: unknown,
  expected: string,
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetDescriptorInvalidError({ field, value, expected }),
});
const capabilityMissingErr = (
  operation: 'source' | 'readback',
  capability: 'sampled' | 'readback',
): RenderResult<never, RenderError> => ({
  ok: false,
  error: new RenderTargetCapabilityMissingError({
    operation,
    requested: `${capability}=true`,
    capability,
    actual: 'false',
  }),
});
export function createRenderTargetAuthoring() {
  let disposed = false;
  const limits = DEFAULT_LIMITS,
    currentGeneration = () => 0;
  const owner = createRenderTargetOwner({
    rendererId: Symbol('renderer'),
    getGeneration: currentGeneration,
  });
  const targets = new Set<RenderTarget>(),
    sourceOwner = AssetGuid.format(AssetGuid.random());
  let nextSourceId = 1;
  return Object.freeze({
    descriptions() {
      return [...targets].map((target) => {
        const state = owner.inspect(target);
        if (!state.ok) throw state.error;
        return { target, descriptor: state.value.candidate?.descriptor ?? state.value.descriptor };
      });
    },
    createRenderTarget(
      descriptor: RenderTargetDescriptor,
    ): RenderResult<RenderTarget, RenderError> {
      if (disposed)
        return stateInvalidErr({
          operation: 'inspect',
          reason: 'destroyed',
          state: 'destroyed',
          generation: currentGeneration(),
        });
      const admitted = admitRenderTargetDescriptor(descriptor, limits);
      if (!admitted.ok) return admitted;
      const created = owner.create(admitted.value);
      if (created.ok) targets.add(created.value);
      return created;
    },
    resizeRenderTarget(
      target: RenderTarget,
      descriptor: RenderTargetDescriptor,
    ): RenderResult<void, RenderError> {
      const admitted = admitRenderTargetDescriptor(descriptor, limits);
      if (!admitted.ok) return admitted;
      const staged = owner.stage(target, admitted.value);
      return staged.ok ? { ok: true, value: undefined } : staged;
    },
    createRenderTargetTextureSource(
      target: RenderTarget,
      sourceOptions: RenderTargetTextureSourceOptions,
    ): RenderResult<RenderTargetTextureSource, RenderError> {
      const inspected = owner.inspect(target);
      if (!inspected.ok) return inspected;
      const { descriptor, generation } = inspected.value;
      if (!descriptor.sampled) return capabilityMissingErr('source', 'sampled');
      if (sourceOptions.dimension !== descriptor.shape)
        return descriptorInvalidErr(
          'dimension',
          sourceOptions.dimension,
          `dimension matches ${descriptor.shape}`,
        );
      if (
        !Number.isInteger(sourceOptions.mipLevel) ||
        sourceOptions.mipLevel < 0 ||
        (descriptor.mipLevels === 1 && sourceOptions.mipLevel !== 0)
      )
        return descriptorInvalidErr(
          'mipLevel',
          sourceOptions.mipLevel,
          'an admitted mip level for the target',
        );
      const binding = createRenderTargetMaterialSource(target, descriptor, {
        ...sourceOptions,
        generation,
        source: Object.freeze({
          kind: 'render-texture-source',
          owner: sourceOwner,
          id: nextSourceId++,
          source: 'target',
        }),
      });
      return binding.ok ? { ok: true, value: binding.value.source } : binding;
    },
    resolveRenderTargetTextureSource(source: RenderTargetTextureSource) {
      if (disposed || source.owner !== sourceOwner || source.source !== 'target') return undefined;
      const binding = resolveRenderTargetMaterialSource(source);
      return binding !== undefined && owner.inspect(binding.target).ok ? binding : undefined;
    },
    destroyRenderTarget(target: RenderTarget): RenderResult<void, RenderError> {
      const destroyed = owner.destroy(target);
      if (destroyed.ok) targets.delete(target);
      return destroyed;
    },
    dispose(): void {
      disposed = true;
      retireRenderTargetMaterialSources(sourceOwner);
      for (const target of targets) owner.destroy(target);
      targets.clear();
    },
  });
}
