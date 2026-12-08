import { err, ok, type Result } from '@forgeax/engine-types';
import { isVfxStructuredInputData } from './structured-input.js';
import { isNonEmptyText, isRecord, isSafeNonNegInt, unknownField } from './validation.js';

export type VfxDataInterfaceKind = keyof VfxDataInterfaceBindingTypeByKind;

export type VfxDataInterfaceToken = `vfx:${VfxDataInterfaceKind}`;

export type VfxDataInterfaceBindingType = VfxDataInterfaceBindingTypeByKind[VfxDataInterfaceKind];

export type VfxDataInterfaceResourceKind = NonNullable<
  VfxDataInterfaceResource['resource']
>['kind'];

type VfxDataInterfaceBindingTypeByKind = {
  readonly camera: 'uniform';
  readonly 'gpu-events': 'read-write-storage';
  readonly 'water-displacement': 'sampled-float-array';
  readonly 'water-hull': 'sampled-float';
  readonly 'water-config': 'uniform';
  readonly 'scene-depth': 'sampled-depth';
  readonly noise: 'sampled-float';
  readonly 'structured-input': 'read-only-storage';
  readonly 'scene-sdf': 'read-only-storage';
  readonly 'force-fields': 'read-only-storage';
  /** One provider and one source descriptor, bound as grid + solver-normal views. */
  readonly 'water-surface': 'sampled-float-pair';
};

export type VfxDataInterfaceLifetime = 'generation';

export interface VfxDataInterfaceRequirement {
  readonly token: VfxDataInterfaceToken;
  readonly kind: VfxDataInterfaceKind;
  readonly binding: number;
  /** Second atomic Water-surface slot; present only for `water-surface`. */
  readonly solverNormalBinding?: number;
  /** CPU-owned lattice metadata projected into the same compute group. */
  readonly domainBinding?: number;
  /** Per-tick authored grid-emission limits and curves, present for C04 emitters. */
  readonly waterEmissionBinding?: number;
  readonly bindingType: VfxDataInterfaceBindingType;
  readonly lifetime: VfxDataInterfaceLifetime;
  /** Scene-depth composition is intentionally proven only for single-sample targets. */
  readonly sampleCount?: 1;
}

export interface VfxDataInterfaceCaptureContext {
  readonly frameNumber: number;
}

export interface VfxDataInterfaceResource {
  /** Exact temporal producer output, declared by its owner for this submitted frame. */
  readonly recovery?: {
    readonly frameNumber: number;
    readonly version: string;
    readonly temporal?: {
      readonly timeline: string;
      readonly epoch: number;
      readonly tick: number;
    };
    readonly resource: NonNullable<VfxDataInterfaceResource['resource']>;
  };
  readonly token: VfxDataInterfaceToken;
  readonly kind: VfxDataInterfaceKind;
  readonly bindingType: VfxDataInterfaceBindingType;
  readonly generation: number;
  readonly sampleCount?: number;
  /** CPU identity/domain which qualifies the paired Water resources. */
  readonly waterSurface?: VfxWaterSurfaceIdentity;
  /**
   * Provider-owned opaque resource. Render owners refine this to their typed
   * prepared-resource reference; VFX never inspects a backend handle.
   */
  readonly resource?: {
    readonly kind:
      | 'buffer'
      | 'texture-view'
      | 'sampler'
      | 'feature-texture-reference'
      | 'uniform-data'
      | 'storage-data';
    readonly value: unknown;
    /** Required when a provider supplies an external buffer to a compute bind group. */
    readonly size?: number;
    readonly usage?: 'uniform' | 'storage';
  };
  /** Atomic pair; both members are prepared or rejected together. */
  readonly textureViewPair?: {
    readonly grid: VfxDataInterfaceTextureView;
    readonly solverNormal: VfxDataInterfaceTextureView;
  };
}

export interface VfxDataInterfaceTextureView {
  /** RenderFeatureTextureReference for graph outputs, or a prepared resident view. */
  readonly value: unknown;
  /** Exact RenderFeatureTextureReference when the texture is produced in this frame. */
  readonly logicalTarget?: unknown;
  /** Exact Pack texture identity when Render must resolve the view from its asset owner. */
  readonly asset?: Readonly<{ guid: string; revision: number }>;
  /** Frame-candidate pin for an exact resident asset version. */
  readonly retainResidency?: () => { release(evict?: boolean): void };
}

export interface VfxWaterSurfaceIdentity {
  readonly bodyGuid: string;
  /** Current Water Body binding generation. */
  readonly bodyBindingGeneration: number;
  /** Captured source Body generation retained as lineage. */
  readonly sourceBodyGeneration: number;
  readonly source: 'live' | 'baked';
  readonly sourceRecipeGuid: string;
  readonly simulationGeneration: number;
  readonly sequence: number;
  readonly sourceFrame: Readonly<{
    readonly generation: number;
    readonly sequence: number;
    readonly step: number;
    readonly timeSeconds: number;
  }>;
  readonly completion?: Readonly<{
    readonly frameId: number;
    readonly deviceGeneration: number;
    readonly graphGeneration: number;
  }>;
  readonly domain: Readonly<{
    readonly originXZ: readonly [number, number];
    readonly originY: number;
    readonly spacingXZ: readonly [number, number];
    readonly resolution: readonly [number, number];
    readonly yawRadians: number;
    readonly basis: 'lattice-axis0-axis1-up/1';
  }>;
}

export interface VfxDataInterfaceErrorDetail {
  readonly token: VfxDataInterfaceToken;
  readonly providerId?: string;
  readonly expectedGeneration?: number;
  readonly actualGeneration?: number;
  readonly expectedBindingType?: VfxDataInterfaceBindingType;
  readonly actualBindingType?: VfxDataInterfaceBindingType;
  readonly expectedResourceKind?: VfxDataInterfaceResourceKind;
  readonly actualResourceKind?: VfxDataInterfaceResourceKind;
}

export interface VfxDataInterfaceError {
  readonly code:
    | 'vfx-data-interface-missing'
    | 'vfx-data-interface-wrong-type'
    | 'vfx-data-interface-stale'
    | 'vfx-data-interface-duplicate';
  readonly expected: string;
  readonly hint: string;
  readonly detail: VfxDataInterfaceErrorDetail;
}

export interface VfxDataInterfaceRecoveryLease {
  release(): void;
}

export type VfxDataInterfaceProvider<K extends VfxDataInterfaceKind = VfxDataInterfaceKind> = {
  readonly id: string;
  readonly token: `vfx:${K}`;
  readonly kind: K;
  readonly bindingType: VfxDataInterfaceBindingTypeByKind[K];
  readonly retainRecovery?: (
    snapshot: NonNullable<VfxDataInterfaceResource['recovery']>,
  ) => Result<VfxDataInterfaceRecoveryLease, VfxDataInterfaceError>;
  readonly provide: (
    generation: number,
    context?: VfxDataInterfaceCaptureContext,
  ) => Result<VfxDataInterfaceResource, VfxDataInterfaceError>;
};

export interface VfxDataInterfaceResolution {
  readonly generation: number;
  readonly resources: readonly VfxDataInterfaceResource[];
}

function expectedResourceKind(kind: VfxDataInterfaceKind): VfxDataInterfaceResourceKind {
  switch (kind) {
    case 'water-config':
      return 'uniform-data';
    case 'structured-input':
      return 'storage-data';
    case 'water-displacement':
    case 'water-hull':
      return 'feature-texture-reference';
    case 'gpu-events':
    case 'camera':
    case 'scene-sdf':
    case 'force-fields':
      return 'buffer';
    case 'scene-depth':
    case 'noise':
      return 'texture-view';
    case 'water-surface':
      return 'texture-view';
  }
}

function failure(
  code: VfxDataInterfaceError['code'],
  requirement: VfxDataInterfaceRequirement,
  expected: string,
  hint: string,
  detail: Omit<VfxDataInterfaceErrorDetail, 'token'> = {},
) {
  return err<VfxDataInterfaceError>({
    code,
    expected,
    hint,
    detail: { token: requirement.token, ...detail },
  });
}

function indexProviders(
  providers: readonly VfxDataInterfaceProvider[],
  requirements: readonly VfxDataInterfaceRequirement[],
): Result<Map<VfxDataInterfaceToken, VfxDataInterfaceProvider>, VfxDataInterfaceError> {
  const byToken = new Map<VfxDataInterfaceToken, VfxDataInterfaceProvider>();
  for (const provider of providers) {
    const prior = byToken.get(provider.token);
    if (prior !== undefined) {
      const requirement = requirements.find((entry) => entry.token === provider.token) ?? {
        token: provider.token,
        kind: provider.kind,
        binding: -1,
        bindingType: provider.bindingType,
        lifetime: 'generation',
      };
      return failure(
        'vfx-data-interface-duplicate',
        requirement,
        'at most one provider for each reflected Data Interface token',
        `remove duplicate providers ${prior.id} and ${provider.id} and retry`,
        { providerId: provider.id },
      );
    }
    byToken.set(provider.token, provider);
  }
  return ok(byToken);
}

function validRecoverySnapshot(resource: VfxDataInterfaceResource): boolean {
  const recovery = resource.recovery;
  if (!recovery) return true;
  if (
    !isSafeNonNegInt(recovery.frameNumber) ||
    !isNonEmptyText(recovery.version) ||
    !recovery.resource ||
    recovery.resource.kind !== resource.resource?.kind
  )
    return false;
  const t = recovery.temporal;
  return (
    t === undefined ||
    (isNonEmptyText(t.timeline) &&
      isSafeNonNegInt(t.epoch) &&
      isSafeNonNegInt(t.tick) &&
      unknownField(t as unknown as Record<string, unknown>, ['timeline', 'epoch', 'tick']) ===
        undefined)
  );
}

const validWaterView = (view: VfxDataInterfaceTextureView | undefined): boolean =>
  view !== undefined &&
  ((view.value !== undefined && view.value !== null) ||
    view.logicalTarget !== undefined ||
    (isNonEmptyText(view.asset?.guid) && isSafeNonNegInt(view.asset?.revision)));

function validateProvidedResource(
  requirement: VfxDataInterfaceRequirement,
  provider: VfxDataInterfaceProvider,
  resource: VfxDataInterfaceResource,
  generation: number,
): Result<never, VfxDataInterfaceError> | undefined {
  const providerDetail = { providerId: provider.id };
  if (!validRecoverySnapshot(resource))
    return failure(
      'vfx-data-interface-wrong-type',
      requirement,
      'an exact frame/version and same-kind temporal resource',
      'publish a real producer snapshot instead of a current-resource alias',
      providerDetail,
    );
  if (resource.token !== requirement.token || resource.kind !== requirement.kind)
    return failure(
      'vfx-data-interface-wrong-type',
      requirement,
      `${requirement.kind} resource for ${requirement.token}`,
      `repair provider ${provider.id} so its resource matches its reflected token`,
      providerDetail,
    );
  if (resource.bindingType !== requirement.bindingType)
    return failure(
      'vfx-data-interface-wrong-type',
      requirement,
      `resource binding type ${requirement.bindingType}`,
      `repair provider ${provider.id} resource binding metadata`,
      {
        ...providerDetail,
        expectedBindingType: requirement.bindingType,
        actualBindingType: resource.bindingType,
      },
    );
  const expectedKind = expectedResourceKind(requirement.kind);
  if (resource.resource === undefined)
    return failure(
      'vfx-data-interface-missing',
      requirement,
      `${requirement.kind} backed by a resident ${expectedKind} resource`,
      `refresh provider ${provider.id} with a generation-owned resource before dispatch`,
      { ...providerDetail, expectedResourceKind: expectedKind },
    );
  if (resource.resource.kind !== expectedKind)
    return failure(
      'vfx-data-interface-wrong-type',
      requirement,
      `${requirement.kind} backed by a ${expectedKind} resource`,
      `repair provider ${provider.id} so its opaque resource matches the reflected binding kind`,
      {
        ...providerDetail,
        expectedResourceKind: expectedKind,
        actualResourceKind: resource.resource.kind,
      },
    );
  if (requirement.kind === 'structured-input' && !isVfxStructuredInputData(resource.resource.value))
    return failure(
      'vfx-data-interface-wrong-type',
      requirement,
      '16-aligned immutable storage input bytes within the 64 KiB bound',
      'publish a detached bounded Uint8Array snapshot',
      providerDetail,
    );
  if (
    requirement.kind === 'water-surface' &&
    (resource.textureViewPair === undefined ||
      !validWaterView(resource.textureViewPair.grid) ||
      !validWaterView(resource.textureViewPair.solverNormal) ||
      resource.waterSurface === undefined ||
      !validWaterSurfaceIdentity(resource.waterSurface))
  )
    return failure(
      'vfx-data-interface-missing',
      requirement,
      'one complete Water grid + solver-normal pair with matching source identity and domain',
      `refresh provider ${provider.id} with both current Water texture views and their CPU lineage/domain`,
      providerDetail,
    );
  if (requirement.sampleCount !== undefined && resource.sampleCount !== requirement.sampleCount)
    return failure(
      'vfx-data-interface-wrong-type',
      requirement,
      `a scene-depth resource with sampleCount=${requirement.sampleCount}`,
      `provide a single-sample scene depth target for ${provider.id}; MSAA resolve is not implicit`,
      providerDetail,
    );
  if (resource.generation !== generation)
    return failure(
      'vfx-data-interface-stale',
      requirement,
      `a resource from generation ${generation}`,
      `refresh provider ${provider.id} for generation ${generation} before rendering`,
      { ...providerDetail, expectedGeneration: generation, actualGeneration: resource.generation },
    );
  return undefined;
}

export function resolveVfxDataInterfaces(
  requirements: readonly VfxDataInterfaceRequirement[],
  providers: readonly VfxDataInterfaceProvider[],
  generation: number,
  context?: VfxDataInterfaceCaptureContext,
): Result<VfxDataInterfaceResolution, VfxDataInterfaceError> {
  const indexed = indexProviders(providers, requirements);
  if (!indexed.ok) return indexed;
  const byToken = indexed.value;
  const resources: VfxDataInterfaceResource[] = [];
  for (const requirement of requirements) {
    const provider = byToken.get(requirement.token);
    if (provider === undefined)
      return failure(
        'vfx-data-interface-missing',
        requirement,
        `a registered ${requirement.kind} provider for ${requirement.token}`,
        `register ${requirement.token} for generation ${generation} before starting the effect`,
      );
    if (provider.kind !== requirement.kind || provider.bindingType !== requirement.bindingType)
      return failure(
        'vfx-data-interface-wrong-type',
        requirement,
        `${requirement.kind} with ${requirement.bindingType} binding semantics`,
        `replace provider ${provider.id} with a ${requirement.token} provider matching reflection`,
        {
          providerId: provider.id,
          expectedBindingType: requirement.bindingType,
          actualBindingType: provider.bindingType,
        },
      );
    const provided = provider.provide(generation, context);
    if (!provided.ok) return provided;
    const error = validateProvidedResource(requirement, provider, provided.value, generation);
    if (error !== undefined) return error;
    resources.push(provided.value);
  }
  return ok({ generation, resources: Object.freeze(resources) });
}

const finitePair = (candidate: unknown): candidate is readonly [number, number] =>
  Array.isArray(candidate) && candidate.length === 2 && candidate.every(Number.isFinite);

function validWaterDomain(domain: VfxWaterSurfaceIdentity['domain']): boolean {
  return (
    isRecord(domain) &&
    finitePair(domain.originXZ) &&
    Number.isFinite(domain.originY) &&
    finitePair(domain.spacingXZ) &&
    domain.spacingXZ.every((part) => part > 0) &&
    Array.isArray(domain.resolution) &&
    domain.resolution.length === 2 &&
    domain.resolution.every((part) => Number.isSafeInteger(part) && part > 0) &&
    Number.isFinite(domain.yawRadians) &&
    domain.basis === 'lattice-axis0-axis1-up/1'
  );
}

function validWaterSurfaceIdentity(value: VfxWaterSurfaceIdentity): boolean {
  if (!isRecord(value)) return false;
  const { sourceFrame: frame, domain, completion } = value;
  if (
    !isNonEmptyText(value.bodyGuid) ||
    (value.source !== 'live' && value.source !== 'baked') ||
    !isNonEmptyText(value.sourceRecipeGuid) ||
    !isRecord(frame)
  )
    return false;
  const integersOk = [
    value.bodyBindingGeneration,
    value.sourceBodyGeneration,
    value.simulationGeneration,
    value.sequence,
    frame.generation,
    frame.sequence,
    frame.step,
  ].every(isSafeNonNegInt);
  const completionOk =
    completion === undefined ||
    (isRecord(completion) &&
      [completion.frameId, completion.deviceGeneration, completion.graphGeneration].every(
        isSafeNonNegInt,
      ));
  return (
    integersOk &&
    Number.isFinite(frame.timeSeconds) &&
    value.sequence === frame.sequence &&
    completionOk &&
    validWaterDomain(domain)
  );
}
