import {
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  type Renderer,
  type RenderProfile,
} from '@forgeax/engine-render';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  EngineConfigurationError,
  type EngineStartupPlan,
  projectEngineStartup,
} from './configuration-core';
import type { ExecutionControl } from './execution/types';
import { serializableDetail } from './execution/worker-error';

export interface ConfigurationApplyRequest {
  readonly kind: 'configuration-apply';
  readonly requestId: number;
  readonly worldIdentity: string;
  readonly previousRevision: number;
  readonly plan: EngineStartupPlan;
}
export interface ConfigurationApplyResponse {
  readonly kind: 'configuration-result';
  readonly requestId: number;
  readonly worldIdentity: string;
  readonly revision: number;
  readonly gi?: import('@forgeax/engine-render').GiDiagnostics;
  readonly result:
    | { readonly ok: true; readonly value: void }
    | {
        readonly ok: false;
        readonly error: Pick<EngineConfigurationError, 'code' | 'expected' | 'hint' | 'detail'>;
      };
}

export function staleConfiguration(reason: string): EngineConfigurationError {
  return new EngineConfigurationError('configuration-stale', { path: 'configuration', reason });
}

function isSoftwareAdapterInspection(
  adapterInfo:
    | {
        readonly isFallbackAdapter?: boolean | null;
        readonly vendor?: string;
        readonly architecture?: string;
        readonly device?: string;
        readonly description?: string;
      }
    | null
    | undefined,
): boolean {
  if (adapterInfo == null) return false;
  if (adapterInfo.isFallbackAdapter === true) return true;
  const text =
    `${adapterInfo.vendor ?? ''} ${adapterInfo.architecture ?? ''} ${adapterInfo.device ?? ''} ${adapterInfo.description ?? ''}`.toLowerCase();
  return (
    text.includes('swiftshader') ||
    text.includes('llvmpipe') ||
    text.includes('lavapipe') ||
    text.includes('software') ||
    text.includes('subzero') ||
    text.includes('basic render driver')
  );
}

type InspectedRendererProfileFacts = {
  readonly capabilities?: { readonly backendKind?: string };
  readonly installedPluginSlots?: readonly string[];
  readonly deviceInfo?: {
    readonly adapterInfo?: {
      readonly isFallbackAdapter?: boolean | null;
      readonly vendor?: string;
      readonly architecture?: string;
      readonly device?: string;
      readonly description?: string;
    } | null;
  };
};

function resolveStartupAntialias(
  profile: RenderProfile,
  plan: EngineStartupPlan,
  backendKind: string | undefined,
  installedSlots: ReadonlySet<string> | undefined,
): RenderProfile {
  const inherited =
    plan.settings.rendering?.defaultAntialias === undefined &&
    plan.settings.rendering?.profile?.defaultAntialias === undefined;
  if (!inherited) return profile;
  const mobile = plan.facts.platform === 'ios' || plan.facts.platform === 'android';
  if (
    mobile &&
    backendKind === 'wgpu-webgl2' &&
    (profile.defaultAntialias === ANTIALIAS_MSAA ||
      profile.defaultAntialias === ANTIALIAS_MSAA_FXAA)
  ) {
    return { ...profile, defaultAntialias: ANTIALIAS_FXAA };
  }
  if (
    profile.defaultAntialias === ANTIALIAS_TEMPORAL_UPSCALER &&
    installedSlots !== undefined &&
    !installedSlots.has('temporal-upscaler') &&
    !installedSlots.has('taa')
  ) {
    return { ...profile, defaultAntialias: ANTIALIAS_FXAA };
  }
  return profile;
}

function resolveStartupRenderPath(
  profile: RenderProfile,
  plan: EngineStartupPlan,
  softwareAdapter: boolean,
  installedSlots: ReadonlySet<string> | undefined,
): RenderProfile {
  if (profile.renderPath !== 'deferred') return profile;
  const inherited =
    plan.sources['rendering.renderPath']?.startsWith('default-render-path.') === true;
  if (!inherited) return profile;
  if (softwareAdapter || (installedSlots !== undefined && !installedSlots.has('deferred'))) {
    return { ...profile, renderPath: 'forward' };
  }
  return profile;
}

function resolveStartupAmbientOcclusion(
  profile: RenderProfile,
  plan: EngineStartupPlan,
  softwareAdapter: boolean,
  installedSlots: ReadonlySet<string> | undefined,
): RenderProfile {
  if (profile.ambientOcclusion?.enabled !== true) return profile;
  const inherited =
    plan.settings.rendering?.ambientOcclusion === undefined &&
    plan.settings.rendering?.profile?.ambientOcclusion === undefined;
  if (!inherited) return profile;
  const missingSsao =
    installedSlots !== undefined && (!installedSlots.has('ssao') || !installedSlots.has('hzb'));
  if (softwareAdapter || missingSsao) {
    return {
      ...profile,
      ambientOcclusion: { ...profile.ambientOcclusion, enabled: false },
    };
  }
  return profile;
}

/**
 * Resolves the effective startup `RenderProfile` for a live renderer backend.
 * - Mobile WebGL2 unified-memory hosts degrade inherited default MSAA to FXAA.
 * - CPU software/fallback WebGPU adapters (SwiftShader, llvmpipe, lavapipe) degrade
 *   inherited default desktop `deferred` -> `forward` and disable inherited profile SSAO.
 * - When a live renderer reports `installedPluginSlots`, any preset-inherited default
 *   whose required optional plugin slot is not installed (`deferred`, `ssao`+`hzb`,
 *   `temporal-upscaler`/`taa`) safely degrades (`deferred` -> `forward`, inherited AO -> disabled,
 *   inherited `ANTIALIAS_TEMPORAL_UPSCALER` -> `ANTIALIAS_FXAA`) while preserving explicit author
 *   `renderPath`, `renderPathByPreset`, `ambientOcclusion`, `defaultAntialias`,
 *   per-camera components, and full-plugin hardware GPU defaults.
 */
export function resolveRenderProfileForRenderer(
  renderer: Pick<Renderer, 'inspect'>,
  plan: EngineStartupPlan,
): RenderProfile | undefined {
  const profile = projectEngineStartup(plan).standardProfile;
  if (profile === undefined) return undefined;
  let inspected: InspectedRendererProfileFacts | undefined;
  try {
    inspected = renderer.inspect({
      fields: ['capabilities', 'deviceInfo', 'installedPluginSlots'],
    });
  } catch {
    return profile;
  }
  const softwareAdapter = isSoftwareAdapterInspection(inspected?.deviceInfo?.adapterInfo);
  const installedSlots = Array.isArray(inspected?.installedPluginSlots)
    ? new Set<string>(inspected.installedPluginSlots)
    : undefined;
  let next = resolveStartupAntialias(
    profile,
    plan,
    inspected?.capabilities?.backendKind,
    installedSlots,
  );
  next = resolveStartupRenderPath(next, plan, softwareAdapter, installedSlots);
  next = resolveStartupAmbientOcclusion(next, plan, softwareAdapter, installedSlots);
  return next;
}

/**
 * Applies any backend-dependent startup profile adjustment (such as mobile WebGL2
 * default MSAA -> FXAA fallback) right after renderer construction.
 */
export function syncRendererStartupProfileForBackend(
  renderer: Pick<Renderer, 'inspect' | 'setProfile'>,
  plan: EngineStartupPlan | undefined,
): void {
  if (plan === undefined) return;
  const baseProfile = projectEngineStartup(plan).standardProfile;
  const effective = resolveRenderProfileForRenderer(renderer, plan);
  if (effective !== undefined && effective !== baseProfile) {
    renderer.setProfile(effective);
  }
}

/** Synchronous constructor-profile transaction, used only between frame recordings. */
export function applyRenderConfiguration(
  renderer: Renderer,
  plan: EngineStartupPlan,
): Result<void, EngineConfigurationError> {
  const profile = resolveRenderProfileForRenderer(renderer, plan);
  if (profile === undefined) return err(staleConfiguration('the render configuration is absent'));
  const applied = renderer.setProfile(profile);
  return applied.ok
    ? ok(undefined)
    : err(
        new EngineConfigurationError('configuration-invalid', {
          path: 'settings.rendering',
          reason: 'the Renderer rejected the complete quality request',
          cause: applied.error,
        }),
      );
}

/** A bounded, identity-fenced channel. Replaced realms cannot acknowledge a newer request. */
export class ConfigurationRequests {
  private nextId = 0;
  private closed = false;
  private pending:
    | {
        readonly id: number;
        readonly world: string;
        readonly revision: number;
        finish(result: Result<void, EngineConfigurationError>): void;
      }
    | undefined;

  request(
    plan: EngineStartupPlan,
    previousRevision: number,
    world: string,
    send: (message: ConfigurationApplyRequest) => void,
  ): Promise<Result<void, EngineConfigurationError>> {
    if (this.closed || this.pending !== undefined)
      return Promise.resolve(err(staleConfiguration('the configuration channel is unavailable')));
    const id = ++this.nextId;
    return new Promise((resolve) => {
      const finish = (result: Result<void, EngineConfigurationError>) => {
        if (this.pending?.id !== id) return;
        clearTimeout(deadline);
        this.pending = undefined;
        resolve(result);
      };
      const deadline = setTimeout(
        () => finish(err(staleConfiguration('configuration acknowledgement timed out'))),
        30_000,
      );
      this.pending = { id, world, revision: plan.revision, finish };
      try {
        send({
          kind: 'configuration-apply',
          requestId: id,
          worldIdentity: world,
          previousRevision,
          plan,
        });
      } catch (cause) {
        finish(
          err(
            new EngineConfigurationError('configuration-stale', {
              path: 'configuration',
              reason: 'configuration transport failed',
              cause,
            }),
          ),
        );
      }
    });
  }

  receive(
    message: ConfigurationApplyResponse,
    onAccepted?: (message: ConfigurationApplyResponse) => void,
  ): void {
    const pending = this.pending;
    if (
      pending === undefined ||
      message.requestId !== pending.id ||
      message.worldIdentity !== pending.world ||
      message.revision !== pending.revision
    )
      return;
    if (message.result.ok) onAccepted?.(message);
    pending.finish(
      message.result.ok
        ? ok(undefined)
        : err(new EngineConfigurationError(message.result.error.code, message.result.error.detail)),
    );
  }

  invalidate(reason: string): void {
    this.pending?.finish(err(staleConfiguration(reason)));
  }
  dispose(): void {
    this.closed = true;
    this.invalidate('the configuration channel was disposed');
  }
}

/** Error cloning does not preserve producer-owned fields; publish an explicit data result. */
export function configurationApplyResponse(
  request: ConfigurationApplyRequest,
  result:
    | { readonly ok: true; readonly value: void }
    | { readonly ok: false; readonly error: EngineConfigurationError },
  gi?: import('@forgeax/engine-render').GiDiagnostics,
): ConfigurationApplyResponse {
  return {
    kind: 'configuration-result',
    requestId: request.requestId,
    worldIdentity: request.worldIdentity,
    revision: request.plan.revision,
    ...(gi === undefined ? {} : { gi }),
    result: result.ok
      ? { ok: true, value: undefined }
      : {
          ok: false,
          error: {
            code: result.error.code,
            expected: result.error.expected,
            hint: result.error.hint,
            detail: {
              path: result.error.detail.path,
              reason: result.error.detail.reason,
              ...(result.error.detail.cause === undefined
                ? {}
                : { cause: serializableDetail(result.error.detail.cause) }),
            },
          },
        },
  };
}

/** Assembly-private extension. Public callers configure through App.configuration. */
export interface ConfiguredExecutionControl extends ExecutionControl {
  applyConfiguration(
    plan: EngineStartupPlan,
    previousRevision: number,
  ): Promise<Result<void, EngineConfigurationError>>;
}
