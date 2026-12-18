import {
  err,
  ok,
  type RenderTextureSourceToken,
  type Result,
  type TextureFormat,
} from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './gpu-texture-usage.js';
import type {
  RenderFeatureGpuBufferDescriptor,
  RenderFeatureGpuBufferUsage,
  RenderFeatureGpuProgramDescriptor,
  RenderFeatureNativePlanToken,
} from './prepared-gpu-work.js';
import type {
  RenderFeatureDrawCommand,
  RenderFeatureIndexDataDescriptor,
  RenderFeatureIndexedDrawCommand,
  RenderFeaturePipelineDescriptor,
  RenderFeatureVertexDataDescriptor,
} from './prepared-graphics.js';
import type { RenderError, RenderFeatureErrorCode } from './render-errors.js';
import type { SceneDataTarget } from './scene-data-catalog.js';

function isRenderTextureSourceTokenLocal(v: unknown): v is RenderTextureSourceToken {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as { kind?: unknown }).kind === 'render-texture-source'
  );
}

export type { RenderFeatureErrorCode };

const FEATURE_TEXTURE_USAGE = {
  sampled: GPU_TEXTURE_USAGE_TEXTURE_BINDING,
  storage: GPU_TEXTURE_USAGE_STORAGE_BINDING,
  'copy-src': GPU_TEXTURE_USAGE_COPY_SRC,
  'copy-dst': GPU_TEXTURE_USAGE_COPY_DST,
} as const;
export type RenderFeatureTextureDescriptor = Readonly<Record<'width' | 'height', number>> & {
  readonly layers?: number;
  readonly format: TextureFormat;
  readonly dimension?: '2d' | '2d-array';
  readonly usage: readonly (keyof typeof FEATURE_TEXTURE_USAGE)[];
  readonly consumer?: 'material';
};
export type RenderFeatureSamplerDescriptor = Omit<GPUSamplerDescriptor, 'label'>;
export interface RenderFeatureTextureSource extends RenderTextureSourceToken {
  readonly source: 'feature';
  readonly name: string;
}
export function isRenderFeatureTextureReference(
  value: unknown,
): value is RenderFeatureTextureReference {
  if (value === null || typeof value !== 'object') return false;
  const r = value as Partial<RenderFeatureTextureReference>;
  return (
    r.kind === 'feature-texture' &&
    typeof r.featureIdentity === 'string' &&
    r.featureIdentity.length > 0 &&
    typeof r.name === 'string' &&
    r.name.length > 0 &&
    typeof r.viewIdentity === 'string' &&
    r.viewIdentity.length > 0 &&
    typeof r.format === 'string' &&
    r.sampleCount === 1
  );
}
export function isRenderFeatureTextureSource(value: unknown): value is RenderFeatureTextureSource {
  return (
    isRenderTextureSourceTokenLocal(value) &&
    value.source === 'feature' &&
    typeof value.name === 'string' &&
    value.name.length > 0
  );
}
export type RenderFeatureTemporalStage = Readonly<Record<'epoch' | 'tick', number>> & {
  readonly timeline: string;
  readonly phase: 'restore' | 'producer' | 'consumer';
};
export function validRenderFeatureTemporalStage(
  value: unknown,
): value is RenderFeatureTemporalStage {
  if (!value || typeof value !== 'object') return false;
  const v = value as RenderFeatureTemporalStage;
  return (
    Object.keys(v).every((k) => ['timeline', 'epoch', 'tick', 'phase'].includes(k)) &&
    typeof v.timeline === 'string' &&
    v.timeline.length > 0 &&
    Number.isSafeInteger(v.epoch) &&
    v.epoch >= 0 &&
    Number.isSafeInteger(v.tick) &&
    v.tick >= 0 &&
    ['restore', 'producer', 'consumer'].includes(v.phase)
  );
}
export type RenderFeatureTextureReference = Readonly<
  Record<'featureIdentity' | 'name' | 'viewIdentity', string>
> & {
  readonly sampleCount: 1;
  readonly format: TextureFormat;
  readonly kind: 'feature-texture';
};
export type FullscreenRenderFeatureStage = 'before-temporal' | 'before-output' | 'after-output';
export type RenderFeatureMaterialShaderBindingContract =
  import('@forgeax/engine-types').MaterialProgramBindingContract;
export interface RenderFeatureMaterialShaderContract {
  readonly forwardFog?: 'height-vertex/1';
  readonly bindings: RenderFeatureMaterialShaderBindingContract;
  readonly sceneDepth?: import('@forgeax/engine-types').MaterialSceneDepth;
  readonly systemInputs?: import('@forgeax/engine-types').MaterialProgramSystemInputs;
  readonly entryPoints?: readonly import('@forgeax/engine-types').ShaderEntryPointReads[];
}
export type RenderFeatureFullscreenRead =
  | string
  | {
      readonly key: string;
      readonly sampleType?: 'depth' | 'float-3d-repeat' | 'unfilterable-float' | 'uint';
      readonly primary?: true;
    };
export type RenderFeatureSampledTarget = string | SceneDataTarget | RenderFeatureTextureReference;
export type RenderFeatureFullscreenProgramDeclaration = Readonly<
  Record<'name' | 'source', string>
> & {
  readonly paramsSource?: 'current-view';
  readonly params?: {
    readonly byteSize: number;
    readonly defaultValue: Uint8Array;
  };
  readonly kind: 'fullscreen-program';
  readonly chain?: true;
  readonly vertexLayout?: 'clip-position-color';
  readonly depthSampleCount?: 1 | 4;
  readonly stage?: FullscreenRenderFeatureStage;
  readonly fragmentEntryPoint?: string;
  readonly reads?: readonly RenderFeatureFullscreenRead[];
  readonly usesView?: boolean;
  readonly storageBindings?: readonly number[];
  readonly frameParams?: Uint8Array;
};
export type RenderFeatureBindingValue =
  | null
  | boolean
  | number
  | string
  | ArrayBufferView
  | SceneDataTarget
  | RenderFeatureTextureReference
  | import('@forgeax/engine-types').ShaderEntryPointReads
  | readonly RenderFeatureBindingValue[]
  | { readonly [name: string]: RenderFeatureBindingValue };
export type RenderFeatureSceneSdfDescriptor = Readonly<
  Record<'spacing' | 'maxDistance' | 'maxInstances' | 'maxFieldBytes', number>
> & {
  readonly origin: readonly [number, number, number];
  readonly dimensions: readonly [number, number, number];
};
export type RenderFeatureResourceDeclaration =
  | RenderFeatureFullscreenProgramDeclaration
  | {
      readonly kind: 'feature-texture-reference';
      readonly name: string;
      readonly source: RenderFeatureTextureSource;
    }
  | ({ readonly kind: 'texture'; readonly name: string } & RenderFeatureTextureDescriptor)
  | {
      readonly kind: 'sampler';
      readonly name: string;
      readonly descriptor: RenderFeatureSamplerDescriptor;
    }
  | { readonly kind: 'texture-alias'; readonly name: string; readonly resource: string }
  | {
      readonly kind: 'graph-texture';
      readonly name: string;
      readonly allocationKey: string;
      readonly materialSource?: boolean;
      readonly retainWhileUnused?: true;
      readonly descriptor: import('./graph-types.js').GraphTextureDescriptor & {
        readonly size: Readonly<Record<'width' | 'height' | 'depthOrArrayLayers', number>>;
      };
      readonly view?: import('./graph-types.js').GraphTextureViewDescriptor;
    }
  | {
      readonly kind: 'scene-depth';
      readonly name: string;
      readonly camera: Readonly<
        Record<'position' | 'right' | 'up' | 'viewProjection', Float32Array>
      > & { readonly cullMask?: number };
    }
  | { readonly kind: 'scene-noise'; readonly name: string }
  | {
      readonly kind: 'scene-sdf';
      readonly name: string;
      readonly descriptor: RenderFeatureSceneSdfDescriptor;
    }
  | {
      readonly kind: 'compute-program';
      readonly name: string;
      readonly preparePipelines?: boolean;
      readonly program: RenderFeatureGpuProgramDescriptor;
    }
  | {
      readonly kind: 'graphics-program';
      readonly name: string;
      readonly program: RenderFeaturePipelineDescriptor;
    }
  | ({ readonly kind: 'buffer'; readonly name: string } & RenderFeatureGpuBufferDescriptor)
  | {
      readonly kind: 'prepared-gpu-resource';
      readonly name: string;
      readonly resource:
        | {
            readonly kind: 'buffer';
            readonly value: unknown;
            readonly size: number;
            readonly usage?: readonly RenderFeatureGpuBufferUsage[];
          }
        | {
            readonly kind: 'texture-view';
            readonly value: unknown;
          }
        | {
            readonly kind: 'sampler';
            readonly value: unknown;
          };
      readonly acquireResidencyLease?: () => import('./prepared-gpu-work.js').PreparedGraphicsResourceLease;
      readonly logicalTarget?: RenderFeatureSampledTarget;
    }
  | {
      readonly kind: 'compute-bindings';
      readonly name: string;
      readonly program: string;
      readonly entries: readonly ({ readonly [K in 'offset' | 'size']?: number } & {
        readonly binding: number;
        readonly resource: string;
      })[];
    }
  | (Readonly<Record<'name' | 'program', string>> & {
      readonly kind: 'graphics-bindings';
      readonly values: Readonly<Record<string, RenderFeatureBindingValue>>;
      readonly logicalTargets?: Readonly<Record<string, string>>;
    })
  | ({
      readonly kind: 'vertex-data';
      readonly name: string;
    } & RenderFeatureVertexDataDescriptor<string>)
  | ({
      readonly kind: 'index-data';
      readonly name: string;
    } & RenderFeatureIndexDataDescriptor<string>);
export type RenderFeatureDispatch =
  | {
      readonly kind: 'direct';
      readonly entryPoint: string;
      readonly bindings?: string;
      readonly workgroups: readonly [number, number?, number?];
    }
  | (Readonly<Record<'entryPoint' | 'resource', string>> & {
      readonly kind: 'indirect';
      readonly bindings?: string;
      readonly offset: number;
    });
export type RenderFeatureDraw =
  | ({ readonly kind: 'draw' } & RenderFeatureDrawCommand)
  | ({ readonly kind: 'draw-indexed' } & RenderFeatureIndexedDrawCommand)
  | {
      readonly kind: 'draw-indirect' | 'draw-indexed-indirect';
      readonly resource: string;
      readonly offset?: number;
    };
export interface RenderFeatureDrawDeclaration {
  readonly enabled?: boolean | undefined;
  readonly program: string;
  readonly bindings: readonly string[];
  readonly vertexData: readonly { readonly slot: number; readonly resource: string }[];
  readonly vertexLayout?: 'none';
  readonly indexData?: {
    readonly resource: string;
    readonly format: 'uint16' | 'uint32';
  };
  readonly draw: RenderFeatureDraw;
}
export type RenderFeaturePassDeclaration = (
  | (Readonly<Record<'name' | 'bindings' | 'destination', string>> &
      Readonly<Record<'width' | 'height' | 'vertexCount', number>> & {
        readonly kind: 'deformation-texture';
        readonly volume: boolean;
        readonly pose: Float32Array | undefined;
      })
  | {
      readonly kind: 'copy';
      readonly name: string;
      readonly textureReadbacks?: readonly { readonly name: string; readonly target: string }[];
      readonly copies: readonly (Readonly<Record<'source' | 'destination', string>> & {
        readonly [K in 'sourceOffset' | 'destinationOffset']?: number;
      } & { readonly enabled?: boolean | undefined; readonly size: number })[];
    }
  | {
      readonly kind: 'shadow-caster';
      readonly name: string;
      readonly draws: readonly RenderFeatureDrawDeclaration[];
    }
  | (Readonly<Record<'name' | 'program' | 'bindings', string>> & {
      readonly kind: 'compute';
      readonly dispatches: readonly RenderFeatureDispatch[];
    })
  | {
      readonly kind: 'raster';
      readonly name: string;
      readonly colorAttachments: readonly {
        readonly target: string;
        readonly loadOp: 'load' | 'clear';
        readonly clearValue?: Readonly<Record<'r' | 'g' | 'b' | 'a', number>>;
        readonly storeOp: 'store' | 'discard';
      }[];
      readonly depthStencilAttachment?: {
        readonly target: string;
        readonly depthClearValue?: number;
        readonly depthLoadOp: 'load' | 'clear';
        readonly depthStoreOp: 'store' | 'discard';
      };
      readonly sampledTargets?: readonly RenderFeatureSampledTarget[];
      readonly sceneDepth?: import('@forgeax/engine-types').MaterialSceneDepth;
      readonly draws: readonly RenderFeatureDrawDeclaration[];
    }
) & {
  readonly temporal?: RenderFeatureTemporalStage;
  readonly enabled?: boolean | undefined;
};
export interface RenderFeatureWorkPlan {
  readonly submission?: 'atomic';
  readonly placement?: RenderFeaturePlacement;
  /** @internal */
  readonly waterView?: unknown;
  readonly resources: readonly RenderFeatureResourceDeclaration[];
  readonly passes: readonly RenderFeaturePassDeclaration[];
}
export interface RenderFeatureLogicalTarget {
  readonly name: string;
  readonly kind: 'color' | 'depth' | 'swapchain';
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
}
export type RenderFeatureWorkScope = 'frame' | { readonly view: string };
export interface RenderFeatureWork extends RenderFeatureWorkPlan {
  readonly scope: RenderFeatureWorkScope;
}
export type RenderFeaturePlan =
  | ({ readonly [K in 'native' | 'sourceFeedback' | 'readbacks']?: never } & {
      readonly pendingSource: { readonly resource: string; readonly reason: string };
      readonly work: readonly [];
    })
  | {
      readonly pendingSource?: never;
      readonly native?: RenderFeatureNativePlanToken;
      readonly work: readonly RenderFeatureWork[];
      readonly sourceFeedback?: unknown;
      readonly readbacks?: readonly { readonly resource: string; readonly tag: unknown }[];
    };
function stageFailure(identity: string): RenderError {
  return {
    code: 'render-feature-stage-failed',
    expected: 'a closed RenderFeatureWorkPlan with valid named descriptor references',
    hint: 'declare each program, binding, buffer, draw, dispatch, and logical target exactly once',
    detail: {
      featureIdentity: identity,
      order: -1,
      stage: 'plan',
      recovery: 'next-frame',
    },
  } as RenderError;
}
function validName(name: string): boolean {
  return /^[a-z][a-z0-9.-]{0,127}$/.test(name);
}
export type RenderFeaturePlanSignatureMetrics = Record<
  'calls' | 'typedArrayBytes' | 'outputChars',
  number
>;
export type RenderFeatureSignatureTokenReuseMetrics = {
  [K in 'lookups' | 'hits' | 'remembered' | 'serializedCharacters']: number;
} & { [K in 'environmentFallbacks' | 'budgetFallbacks']: number };
export type RenderFeaturePlanSignatureSnapshot = { readonly sig: string };
const cmpKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
function stableVal(v: unknown, parts: string[], m?: RenderFeaturePlanSignatureMetrics): void {
  if (v === null || typeof v !== 'object') {
    parts.push(
      typeof v === 'number' && Object.is(v, -0) ? '-0' : (JSON.stringify(v) ?? 'undefined'),
    );
    return;
  }
  if (ArrayBuffer.isView(v)) {
    const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    if (m) m.typedArrayBytes += b.byteLength;
    parts.push('[bytes:', Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''), ']');
    return;
  }
  if (Array.isArray(v)) {
    parts.push('[');
    for (let i = 0; i < v.length; i++) {
      if (i > 0) parts.push(',');
      stableVal(v[i], parts, m);
    }
    parts.push(']');
    return;
  }
  const rec = v as Readonly<Record<string, unknown>>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort(cmpKey);
  parts.push('{');
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) parts.push(',');
    parts.push(JSON.stringify(keys[i]), ':');
    stableVal(rec[keys[i] as string], parts, m);
  }
  parts.push('}');
}
function sigResource(
  r: RenderFeatureResourceDeclaration,
  m?: RenderFeaturePlanSignatureMetrics,
): unknown {
  if (r.kind === 'fullscreen-program') {
    const { frameParams: _fp, params, ...rest } = r;
    return {
      ...rest,
      ...(params && {
        params: r.paramsSource === 'current-view' ? { byteSize: params.byteSize } : params,
      }),
    };
  }
  if (r.kind === 'scene-depth') return { ...r, camera: undefined };
  if (r.kind === 'buffer') {
    if (m && r.data) m.typedArrayBytes += r.data.byteLength;
    const { uploads: _u, data: _d, initialization, ...rest } = r;
    return {
      ...rest,
      ...(initialization && {
        initialization: { version: initialization.version, byteLength: initialization.byteLength },
      }),
      usage: [...r.usage].sort(cmpKey),
    };
  }
  if (r.kind === 'prepared-gpu-resource') {
    const { acquireResidencyLease: _a, ...rest } = r;
    return {
      ...rest,
      resource:
        r.resource.kind === 'buffer'
          ? {
              kind: 'buffer',
              size: r.resource.size,
              usage: [...(r.resource.usage ?? [])].sort(cmpKey),
            }
          : { kind: r.resource.kind },
    };
  }
  return r;
}
const omitEn = <T extends { readonly enabled?: boolean | undefined }>(x: T) => {
  const { enabled: _e, ...rest } = x;
  return rest;
};
function sigPass(p: RenderFeaturePassDeclaration): unknown {
  if (p.kind === 'deformation-texture') {
    const { pose: _p, ...rest } = p;
    return rest;
  }
  if (p.kind === 'copy') {
    const { enabled: _e, copies, ...rest } = p;
    return { ...rest, copies: copies.map(omitEn) };
  }
  if (p.kind === 'compute') {
    const { enabled: _e, dispatches, ...rest } = p;
    return {
      ...rest,
      dispatches: dispatches.map((d) =>
        d.kind === 'direct' ? (({ workgroups: _w, ...c }) => c)(d) : d,
      ),
    };
  }
  if (p.kind === 'raster' || p.kind === 'shadow-caster') {
    const { enabled: _e, draws, ...rest } = p;
    return { ...rest, draws: draws.map(omitEn) };
  }
  return p;
}
export function renderFeaturePlanSignature(
  plan: RenderFeatureWorkPlan,
  m?: RenderFeaturePlanSignatureMetrics,
): string {
  if (m) m.calls += 1;
  const parts: string[] = [];
  stableVal(
    {
      ...(plan.placement && { placement: plan.placement }),
      ...(plan.submission && { submission: plan.submission }),
      resources: plan.resources.map((r) => sigResource(r, m)),
      passes: plan.passes.map(sigPass),
    },
    parts,
    m,
  );
  const s = parts.join('');
  if (m) m.outputChars += s.length;
  return s;
}
export function cloneRenderFeaturePlanSignatureSnapshot(
  plan: RenderFeatureWorkPlan,
  prev?: RenderFeaturePlanSignatureSnapshot,
): RenderFeaturePlanSignatureSnapshot {
  const sig = renderFeaturePlanSignature(plan);
  return prev?.sig === sig ? prev : Object.freeze({ sig });
}
export const cloneOwnedRenderFeaturePlanSignatureSnapshot = (
  plan: RenderFeatureWorkPlan,
  prev?: RenderFeaturePlanSignatureSnapshot,
  _m?: RenderFeatureSignatureTokenReuseMetrics,
) => cloneRenderFeaturePlanSignatureSnapshot(plan, prev);
export const renderFeaturePlanSignatureSnapshotEquals = (
  plan: RenderFeatureWorkPlan,
  snap: RenderFeaturePlanSignatureSnapshot,
) => renderFeaturePlanSignature(plan) === snap.sig;
export function validateRenderFeaturePlan(
  identity: string,
  plan: RenderFeatureWorkPlan,
  _logicalTargets: readonly RenderFeatureLogicalTarget[] = [],
): Result<void, RenderError> {
  if (
    (plan.submission !== undefined && plan.submission !== 'atomic') ||
    (plan.placement !== undefined &&
      !'environment,scene,after-depth,before-medium,after-tonemap,post'
        .split(',')
        .includes(plan.placement))
  )
    return err(stageFailure(identity));
  const resNames = new Set<string>();
  for (const r of plan.resources) {
    if (!validName(r.name) || resNames.has(r.name)) return err(stageFailure(identity));
    resNames.add(r.name);
  }
  const passNames = new Set<string>();
  for (const p of plan.passes) {
    if (
      !validName(p.name) ||
      passNames.has(p.name) ||
      (p.enabled !== undefined && typeof p.enabled !== 'boolean')
    )
      return err(stageFailure(identity));
    if (
      p.temporal !== undefined &&
      (!validRenderFeatureTemporalStage(p.temporal) || (p.kind !== 'compute' && p.kind !== 'copy'))
    )
      return err(stageFailure(identity));
    passNames.add(p.name);
  }
  return ok(undefined);
}
export type PreparedKind = 'pipeline' | 'bindings' | 'vertex-data' | 'index-data' | 'attachment';
type RenderFeatureStageU0 = 'extract' | 'plan' | 'prepare' | 'contribute' | 'record';
type RenderFeatureStageU1 = 'receipt' | 'recover' | 'dispose';
export type RenderFeatureStage = RenderFeatureStageU0 | RenderFeatureStageU1;
export type RenderFeatureRecovery = 'next-frame' | 'renderer-recover' | 'registration';
type BooleanCapabilityKey = {
  [Key in keyof RhiCaps]-?: NonNullable<RhiCaps[Key]> extends boolean ? Key : never;
}[keyof RhiCaps];
export type RenderFeatureCapabilityKey = BooleanCapabilityKey;
export interface RenderFeatureGpuBufferInitialization {
  readonly version: string;
  readonly byteLength: number;
  copyInto(target: Uint8Array): boolean;
}
export type RenderFeatureStatus = 'active' | 'failed' | 'disabled' | 'disposed';
export type RenderFeatureCompletion = Readonly<Record<'frameId' | 'deviceGeneration', number>> & {
  readonly graphGeneration?: number;
};
type RenderFeaturePlacementU0 = 'environment' | 'scene' | 'after-depth' | 'before-medium';
type RenderFeaturePlacementU1 = 'after-tonemap' | 'post';
export type RenderFeaturePlacement = RenderFeaturePlacementU0 | RenderFeaturePlacementU1;
export type RenderFeatureShaderModuleMode = 'validated' | 'immediate';
export type RenderFeatureViewContext = Readonly<
  Record<'width' | 'height' | 'cameraRevision' | 'deviceGeneration', number>
> &
  ({ readonly [K in 'cameraCut' | 'recovery']?: boolean } & {
    readonly cameraPosition: readonly [number, number, number];
    readonly identity: string;
    readonly shadowAnchor?: readonly [number, number, number];
    readonly sceneDepthVersion?: number;
  });
export type RenderFeatureSourceFailure = Pick<
  RenderError,
  'name' | 'message' | 'code' | 'expected' | 'hint'
> & { readonly detail?: unknown; readonly cause?: unknown; readonly stack?: string };
export type MotionBlurParams = Readonly<
  Record<'shutterAngle' | 'maxRadiusPixels' | 'sampleCount' | 'targetFps', number>
>;
export type MotionBlurInvalidParamsDetail = Readonly<Record<'min' | 'max', number>> & {
  readonly field: keyof MotionBlurParams;
  readonly value: unknown;
  readonly integer?: boolean;
};
export class MotionBlurValidationError extends Error {
  readonly code = 'motion-blur-invalid-params' as const;
  readonly expected: string;
  readonly hint: string;
  readonly detail: MotionBlurInvalidParamsDetail;
  constructor(detail: MotionBlurInvalidParamsDetail) {
    const integer = detail.integer === true ? 'integer ' : '';
    const expected = `${detail.field} ${integer}in [${detail.min}, ${detail.max}]`;
    super(`motion-blur-invalid-params: ${expected}`);
    this.name = 'MotionBlurValidationError';
    this.expected = expected;
    this.hint = `set ${detail.field} to an ${integer}value in [${detail.min}, ${detail.max}]`;
    this.detail = detail;
  }
}
export function featureScopeKey(scope: RenderFeatureWorkScope): string {
  return scope === 'frame' ? 'frame' : `view:${scope.view}`;
}
export function featureResourceKey(scope: RenderFeatureWorkScope, name: string): string {
  return JSON.stringify([featureScopeKey(scope), name]);
}
