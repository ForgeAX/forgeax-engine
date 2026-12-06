import type { BindGroup, Buffer, RenderPipeline, RhiDevice } from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RenderError,
  RenderFeaturePreparationFailedError,
  RenderFeaturePreparedStateMismatchError,
  RenderFeatureStageFailedError,
} from '../errors/render';
import type { RenderFeatureMaterialShaderBindingContract } from '../features/plan';
import type {
  PreparedGraphicsResourceLease,
  RenderFeatureResolvedGpuBuffer,
} from '../features/prepared-gpu-work';
import type {
  RenderFeatureBindingsDescriptor,
  RenderFeaturePreparedRef,
} from '../features/prepared-graphics';
import type {
  PreparedGraphicsItem,
  PreparedGraphicsKind,
  PreparedGraphicsNormalizedDescriptor,
} from '../features/prepared-graphics-store';
import { definedProps } from '../gpu-resource';
import { materialDepthStencil } from '../material-render-state';

export type TranslucentFogComposition = 'straight' | 'premultiplied' | 'additive';

function translucentFogComposition(
  blend: GPUBlendState | undefined,
): TranslucentFogComposition | undefined {
  const color = blend?.color;
  if (color === undefined || (color.operation ?? 'add') !== 'add') return undefined;
  const src = color.srcFactor ?? 'one';
  const dst = color.dstFactor ?? 'zero';
  if (dst === 'one' && (src === 'one' || src === 'src-alpha')) return 'additive';
  if (dst !== 'one-minus-src-alpha') return undefined;
  if (src === 'src-alpha') return 'straight';
  return src === 'one' ? 'premultiplied' : undefined;
}

type PreparedBufferKind = Exclude<PreparedGraphicsKind, 'pipeline' | 'bindings'>;

type PreparedGraphicsMismatch =
  | {
      readonly reason: 'missing-prepared-state';
      readonly missingResource: string;
    }
  | {
      readonly reason: 'generation-mismatch';
      readonly expectedGeneration: number;
      readonly actualGeneration: number;
    };

export type PreparedGraphicsReference =
  | RenderFeaturePreparedRef<'pipeline'>
  | RenderFeaturePreparedRef<'bindings'>
  | RenderFeaturePreparedRef<'vertex-data'>
  | RenderFeaturePreparedRef<'index-data'>;

interface PreparedGraphicsShadingBase {
  readonly fog?: false;
  readonly forwardFog?: 'height-vertex/1';
  readonly reference: RenderFeaturePreparedRef;
  readonly bindingContract?: RenderFeatureMaterialShaderBindingContract;
  /** Derived from the pipeline blend; selects the translucent View copy. */
  readonly fogComposition?: TranslucentFogComposition;
}

export type PreparedGraphicsResolvedResource =
  | (PreparedGraphicsShadingBase & {
      readonly kind: 'pipeline';
      readonly handle: RenderPipeline;
      /** Renderer-selected context; never authored by a RenderFeature. */
      readonly standardLighting?: boolean;
      /** Derived from the same material state used to construct the pipeline. */
      readonly writesDepth?: boolean;
    })
  | (PreparedGraphicsShadingBase & {
      readonly kind: 'bindings';
      readonly handle: BindGroup | undefined;
      readonly pipeline?: RenderPipeline;
      readonly descriptor?: RenderFeatureBindingsDescriptor;
      readonly dynamicOffsets?: readonly number[];
    })
  | {
      readonly kind: PreparedBufferKind;
      readonly reference: RenderFeaturePreparedRef;
      readonly handle: Buffer;
      readonly size: number;
      readonly physicalUsage: number;
      readonly byteOffset?: number;
      readonly byteLength?: number;
    };

export interface PreparedGraphicsResolverInput {
  readonly device: RhiDevice;
  /** Owning feature identity survives lookup failures for feature-local diagnostics. */
  readonly featureIdentity?: string;
  readonly generation: number;
  readonly capabilityAvailable: boolean;
  readonly lookup: (reference: RenderFeaturePreparedRef) => PreparedGraphicsItem | undefined;
  readonly resolvePipeline: (
    descriptor: PreparedGraphicsNormalizedDescriptor & { readonly kind: 'pipeline' },
    reference: RenderFeaturePreparedRef<'pipeline'>,
  ) => Result<
    | RenderPipeline
    | {
        readonly handle: RenderPipeline;
        readonly forwardFog?: 'height-vertex/1';
        readonly standardLighting: boolean;
        readonly bindingContract?: RenderFeatureMaterialShaderBindingContract;
      },
    unknown
  >;
  readonly resolveBindings: (
    descriptor: RenderFeatureBindingsDescriptor,
    pipeline: RenderPipeline,
  ) => Result<
    | undefined
    | BindGroup
    | {
        readonly handle: BindGroup;
        readonly dynamicOffsets?: readonly number[];
        readonly release: () => Result<void, unknown>;
      },
    unknown
  >;
  readonly resolveGpuBuffer?: (
    reference: import('../features/prepared-gpu-work').RenderFeatureGpuBufferRef,
  ) => RenderFeatureResolvedGpuBuffer | undefined;
  readonly featureOrder?: number;
}

export interface PreparedGraphicsResolver {
  resolve(
    reference: PreparedGraphicsReference,
  ): Result<PreparedGraphicsResolvedResource, RenderError>;
  readonly leases: readonly PreparedGraphicsResourceLease[];
  /** True when a leased physical buffer is imported by the compiled graph. */
  readonly requiresGraphRebuild: boolean;
  readonly resolveGpuBuffer?: PreparedGraphicsResolverInput['resolveGpuBuffer'];
  release(): Result<void, RenderError>;
}

export type { PreparedGraphicsResourceLease } from '../features/prepared-gpu-work';

export interface PreparedGraphicsResolvedSnapshot {
  readonly generation: number;
  readonly leases?: readonly PreparedGraphicsResourceLease[];
  readonly resolve: (
    reference: RenderFeaturePreparedRef,
  ) => PreparedGraphicsResolvedResource | undefined;
  readonly resolveGpuBuffer?: (
    reference: import('../features/prepared-gpu-work').RenderFeatureGpuBufferRef,
  ) => RenderFeatureResolvedGpuBuffer | undefined;
  /** Resolve a feature-owned prepared buffer by its declarative resource name. */
  readonly resolveGpuResource?: (name: string) => RenderFeatureResolvedGpuBuffer | undefined;
}

function preparationFailure(
  item: PreparedGraphicsItem | undefined,
  input: PreparedGraphicsResolverInput,
  kind: RenderFeaturePreparedRef['kind'],
  name: string,
  reason: string,
): RenderError {
  return new RenderFeaturePreparationFailedError(
    item?.featureIdentity ?? input.featureIdentity ?? 'unknown',
    input.featureOrder ?? -1,
    'resolve',
    kind,
    name,
    reason,
    'next-frame',
  );
}

function pipelineResolutionReason(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'rhi-not-available'
    ? 'pipeline-pending'
    : 'pipeline resolution failed';
}

function stateMismatch(
  input: PreparedGraphicsResolverInput,
  reference: RenderFeaturePreparedRef,
  detail: PreparedGraphicsMismatch,
): RenderError {
  return new RenderFeaturePreparedStateMismatchError({
    featureIdentity: input.featureIdentity ?? 'unknown',
    order: input.featureOrder ?? -1,
    stage: 'contribute',
    operation: 'resolve',
    resourceKind: reference.kind,
    recovery: 'next-frame',
    ...detail,
  });
}

function bufferUsage(kind: PreparedBufferKind): number {
  const copyDst = 8;
  return kind === 'vertex-data' ? 32 | copyDst : 16 | copyDst;
}

function uploadBuffer(
  input: PreparedGraphicsResolverInput,
  item: PreparedGraphicsItem,
  kind: PreparedBufferKind,
): Result<Buffer, RenderError> {
  const bytes = item.uploadBytes;
  if (bytes === undefined || bytes.length === 0) {
    return err(preparationFailure(item, input, kind, item.name, 'upload bytes are missing'));
  }
  const size = Math.max(4, (bytes.length + 3) & ~3);
  const created = input.device.createBuffer({
    label: `${item.featureIdentity}::${item.name}`,
    size,
    usage: bufferUsage(kind),
  });
  if (!created.ok) {
    return err(preparationFailure(item, input, kind, item.name, 'device buffer creation failed'));
  }
  const payload = new Uint8Array(size);
  payload.set(bytes);
  const uploaded = input.device.queue.writeBuffer(created.value, 0, payload);
  if (!uploaded.ok) {
    input.device.destroyBuffer(created.value);
    return err(preparationFailure(item, input, kind, item.name, 'device buffer upload failed'));
  }
  return ok(created.value);
}

function descriptorFor<K extends PreparedGraphicsNormalizedDescriptor['kind']>(
  item: PreparedGraphicsItem,
  kind: K,
): Extract<PreparedGraphicsNormalizedDescriptor, { readonly kind: K }> | undefined {
  return item.descriptor?.kind === kind
    ? (item.descriptor as Extract<PreparedGraphicsNormalizedDescriptor, { readonly kind: K }>)
    : undefined;
}

export function createPreparedGraphicsResolver(
  input: PreparedGraphicsResolverInput,
): PreparedGraphicsResolver {
  const resolved = new WeakMap<object, PreparedGraphicsResolvedResource>();
  const leases: PreparedGraphicsResourceLease[] = [];
  let requiresGraphRebuild = false;
  const fail = (
    item: PreparedGraphicsItem | undefined,
    kind: RenderFeaturePreparedRef['kind'],
    name: string,
    reason: string,
  ): Result<never, RenderError> => err(preparationFailure(item, input, kind, name, reason));
  const pushLease = (item: PreparedGraphicsItem, dispose: () => Result<void, unknown>) => {
    let released = false;
    leases.push({
      release: () => {
        if (released) return ok(undefined);
        released = true;
        return dispose().ok
          ? ok(undefined)
          : err(
              new RenderFeatureStageFailedError(
                item.featureIdentity,
                input.featureOrder ?? -1,
                'dispose',
                'renderer-recover',
              ),
            );
      },
    });
  };

  const resolve = (
    reference: PreparedGraphicsReference,
  ): Result<PreparedGraphicsResolvedResource, RenderError> => {
    if (!input.capabilityAvailable)
      return fail(undefined, reference.kind, reference.kind, 'required capability is unavailable');
    const item = input.lookup(reference);
    if (item === undefined || item.reference !== reference)
      return err(
        stateMismatch(input, reference, {
          reason: 'missing-prepared-state',
          missingResource: reference.kind,
        }),
      );
    if (item.generation !== input.generation || reference.generation !== input.generation)
      return err(
        stateMismatch(input, reference, {
          reason: 'generation-mismatch',
          expectedGeneration: input.generation,
          actualGeneration: reference.generation,
        }),
      );
    const cached = resolved.get(reference);
    if (cached !== undefined) return ok(cached);
    const result =
      reference.kind === 'pipeline'
        ? resolvePipeline(item, reference)
        : reference.kind === 'bindings'
          ? resolveBindings(item, reference)
          : resolveBuffer(item, reference);
    if (result.ok) resolved.set(reference, result.value);
    return result;
  };

  const resolvePipeline = (
    item: PreparedGraphicsItem,
    reference: RenderFeaturePreparedRef<'pipeline'>,
  ): Result<PreparedGraphicsResolvedResource, RenderError> => {
    const descriptor = descriptorFor(item, 'pipeline');
    if (descriptor === undefined)
      return fail(item, reference.kind, item.name, 'pipeline descriptor is missing');
    const created = input.resolvePipeline(descriptor, reference);
    if (!created.ok || created.value === undefined)
      return fail(
        item,
        reference.kind,
        item.name,
        created.ok ? 'pipeline resolution failed' : pipelineResolutionReason(created.error),
      );
    const fogComposition =
      descriptor.renderState?.fog === false
        ? undefined
        : translucentFogComposition(descriptor.renderState?.blend);
    const detailed = 'handle' in created.value ? created.value : undefined;
    return ok(
      definedProps({
        kind: 'pipeline' as const,
        reference,
        fog:
          descriptor.renderState?.fog === false || descriptor.colorFormats.length === 0
            ? (false as const)
            : undefined,
        writesDepth:
          descriptor.depthFormat !== undefined &&
          materialDepthStencil(descriptor.depthFormat, descriptor.renderState).depthWriteEnabled ===
            true,
        handle: detailed ? detailed.handle : (created.value as RenderPipeline),
        standardLighting: detailed?.standardLighting,
        forwardFog: detailed?.forwardFog,
        bindingContract: detailed?.bindingContract,
        fogComposition,
      }),
    );
  };

  const resolveBindings = (
    item: PreparedGraphicsItem,
    reference: RenderFeaturePreparedRef<'bindings'>,
  ): Result<PreparedGraphicsResolvedResource, RenderError> => {
    const descriptor = descriptorFor(item, 'bindings');
    if (descriptor === undefined)
      return fail(item, reference.kind, item.name, 'bindings descriptor is missing');
    const pipeline = resolve(descriptor.pipeline);
    if (!pipeline.ok || pipeline.value.kind !== 'pipeline') return pipeline;
    const created = input.resolveBindings(descriptor, pipeline.value.handle);
    if (!created.ok)
      return fail(
        item,
        reference.kind,
        item.name,
        `bindings resolution failed: ${created.error instanceof Error ? created.error.message : String(created.error)}`,
      );
    const binding =
      created.value !== undefined &&
      typeof created.value === 'object' &&
      created.value !== null &&
      'handle' in created.value &&
      'release' in created.value
        ? created.value
        : undefined;
    if (binding !== undefined) pushLease(item, () => binding.release());
    return ok({
      handle: binding?.handle ?? (created.value as BindGroup | undefined),
      ...definedProps({
        kind: 'bindings' as const,
        reference,
        fog: pipeline.value.fog,
        forwardFog: pipeline.value.forwardFog,
        pipeline: pipeline.value.handle,
        bindingContract: pipeline.value.bindingContract,
        descriptor,
        dynamicOffsets: binding?.dynamicOffsets,
        fogComposition: pipeline.value.fogComposition,
      }),
    });
  };

  const resolveBuffer = (
    item: PreparedGraphicsItem,
    reference: RenderFeaturePreparedRef<PreparedBufferKind>,
  ): Result<PreparedGraphicsResolvedResource, RenderError> => {
    const descriptor = descriptorFor(item, reference.kind);
    if (descriptor === undefined)
      return fail(item, reference.kind, item.name, `${reference.kind} descriptor is missing`);
    if ('buffer' in descriptor && descriptor.buffer !== undefined) {
      const handle = input.resolveGpuBuffer?.(descriptor.buffer);
      if (handle === undefined)
        return fail(item, reference.kind, item.name, 'GPU buffer is unavailable');
      const offset = descriptor.offset ?? 0;
      const size = descriptor.size ?? handle.size - offset;
      const alignment = descriptor.kind === 'index-data' && descriptor.format === 'uint16' ? 2 : 4;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset % alignment !== 0 ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size % alignment !== 0 ||
        size > handle.size - offset
      )
        return fail(item, reference.kind, item.name, 'GPU buffer range is invalid');
      return ok({
        kind: reference.kind,
        reference,
        handle: handle.buffer,
        // Graph imports retain the complete underlying allocation. Binding
        // ranges never hide aliases from dependency and lifetime analysis.
        size: handle.size,
        physicalUsage: handle.physicalUsage,
        ...(descriptor.offset === undefined && descriptor.size === undefined
          ? {}
          : { byteOffset: offset, byteLength: size }),
      });
    }
    const buffer = uploadBuffer(input, item, reference.kind);
    if (!buffer.ok) return buffer;
    requiresGraphRebuild = true;
    pushLease(item, () => input.device.destroyBuffer(buffer.value));
    return ok({
      kind: reference.kind,
      reference,
      handle: buffer.value,
      size: Math.max(4, ((item.uploadBytes?.length ?? 0) + 3) & ~3),
      physicalUsage: bufferUsage(reference.kind),
    });
  };

  return {
    resolve,
    leases,
    get requiresGraphRebuild() {
      return requiresGraphRebuild;
    },
    ...(input.resolveGpuBuffer === undefined ? {} : { resolveGpuBuffer: input.resolveGpuBuffer }),
    release: () => {
      let firstError: RenderError | undefined;
      for (const lease of leases) {
        const released = lease.release();
        if (!released.ok && firstError === undefined) firstError = released.error;
      }
      return firstError === undefined ? ok(undefined) : err(firstError);
    },
  };
}
