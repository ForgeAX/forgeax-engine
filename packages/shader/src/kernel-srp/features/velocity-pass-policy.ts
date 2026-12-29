// UE 5.9-aligned velocity output pass timing (`EVelocityOutputPass`) and
// full depth prepass gating (`ShouldForceFullDepthPass` / `GetEarlyZPassMode`).

/**
 * Mirrors UE 5.9 `EVelocityOutputPass::Type` (`Engine/Classes/Engine/RendererSettings.h:88-96`):
 * - `DepthPass` (0): Output velocity during the DepthPrepass / Early-Z phase (`DDM_AllOpaqueNoVelocity`).
 * - `BasePass` (1): Output velocity into a BasePass / G-Buffer MRT attachment (`IsUsingBasePassVelocity`).
 * - `AfterBasePass` (2): Output velocity in a separate pass after BasePass using read-only depth
 *   (`depthWriteEnabled: false`, `depthCompare: 'greater-equal'`, `DepthRead_StencilWrite`).
 */
export const VelocityOutputPass = {
  DepthPass: 'depth-pass',
  BasePass: 'base-pass',
  AfterBasePass: 'after-base-pass',
} as const;

export type VelocityOutputPass = (typeof VelocityOutputPass)[keyof typeof VelocityOutputPass];

/** Extra-meta key publishing graph-level prepass & velocity policy facts to `SceneVelocityFeature`. */
export const VELOCITY_PREPASS_POLICY_META_KEY = 'velocityPrepassPolicyInput';

/** Extra-meta key installing the read-only AfterBasePass velocity pass after Deferred BasePass. */
export const INSTALL_AFTER_BASE_PASS_VELOCITY_META_KEY = 'installAfterBasePassVelocity';

/**
 * Real pre-BasePass depth consumers and pipeline constraints matching UE 5.9
 * `ShouldForceFullDepthPass` (`RenderUtils.cpp:813-833`) and `FScene::GetEarlyZPassMode`
 * (`RendererScene.cpp:4521-4548`).
 *
 * Prepass necessity is decided strictly by real pre-BasePass depth consumers rather than
 * hardcoding a single path such as "Deferred 1x".
 */
export interface FullDepthPrepassInput {
  /** Forward rendering path (`IsForwardShadingEnabled`). */
  readonly forwardPath?: boolean | undefined;
  /** Pre-BasePass compute/screen AO pass that reads scene depth before BasePass. */
  readonly computeAoBeforeBasePass?: boolean | undefined;
  /** Pre-BasePass coverage or early-masking consumer (e.g. TAAU coverage or TSR material-class depth load). */
  readonly earlyMaskingOrCoverage?: boolean | undefined;
  /** Cluster-LOD / Nanite two-pass occlusion consuming pre-BasePass HZB depth (`cluster-lod-occlusion-depth`). */
  readonly clusterLodTwoPass?: boolean | undefined;
  /** Selective BasePass outputs requiring a full Early-Z pass (`IsUsingSelectiveBasePassOutputs`). */
  readonly selectiveBasePassOutputs?: boolean | undefined;
  /** DBuffer decals consuming depth before BasePass (`UseDBuffer`). */
  readonly dbufferDecals?: boolean | undefined;
  /** Virtual texturing requiring a full Early-Z pass (`UseVirtualTexturing`). */
  readonly virtualTexturing?: boolean | undefined;
  /** Stencil LOD dither requiring a full Early-Z pass (`bUseStencilLODDither`). */
  readonly stencilLodDither?: boolean | undefined;
  /** Explicit center-depth prepass target (`PREPASS_CENTER_DEPTH_EXTRA_KEY`). */
  readonly prepassCenterDepth?: boolean | undefined;
  /** Prepass explicitly disabled on main depth (`PREPASS_DISABLED_EXTRA_KEY`), isolating velocity onto private depth. */
  readonly prepassDisabled?: boolean | undefined;
  /** External caller-owned depth target (`outputDepthTextureId`). */
  readonly hasExternalDepthTarget?: boolean | undefined;
  /** Visibility Buffer owns primary opaque depth rasterization. */
  readonly visibilityBuffer?: boolean | undefined;
  /** Sample count (`> 1` disables single-sample AfterBasePass read-only velocity). */
  readonly sampleCount?: number | undefined;
  /** GPU-driven / indirect full-scene velocity writes requiring prepass + full static velocity. */
  readonly gpuDrivenVelocity?: boolean | undefined;
  /** Any other active graph consumer scheduled before BasePass (`after-depth` stage). */
  readonly hasPreBasePassDepthConsumer?: boolean | undefined;
  /** Explicit Early-Z override matching UE 5.9 `r.EarlyZPass = 2/3`. */
  readonly forceFullDepthPrepass?: boolean | undefined;
}

export interface VelocityPassPolicyInput extends FullDepthPrepassInput {
  /** Requested velocity output timing (UE 5.9 `r.VelocityOutputPass`). Defaults to `AfterBasePass` when eligible. */
  readonly requestedVelocityOutputPass?: VelocityOutputPass | undefined;
  /** True when BasePass / Deferred G-Buffer already writes velocity into an MRT attachment (`deferredGbufVelocity`). */
  readonly basePassOutputsVelocity?: boolean | undefined;
  /** True when a Deferred G-Buffer BasePass populates `sceneDepth` and hosts the AfterBasePass slot. */
  readonly deferredGbufferEnabled?: boolean | undefined;
  /** True when `sceneDepth` is available to bind read-only in AfterBasePass (defaults to true). */
  readonly hasSceneDepth?: boolean | undefined;
  /** True when MSAA temporal velocity target (`SCENE_TEMPORAL_MSAA_EXTRA_KEY`) is bound. */
  readonly hasMsaaTemporalTarget?: boolean | undefined;
}

export interface VelocityPassPlan {
  /** Independent Decision (a): whether a full pre-BasePass depth prepass is required. */
  readonly requiresFullDepthPrepass: boolean;
  /** Independent Decision (b): resolved UE 5.9 velocity output pass timing. */
  readonly outputPass: VelocityOutputPass;
  /** True iff both prepass-skip and AfterBasePass predicates hold (read-only depth, `depthCompare: 'greater-equal'`). */
  readonly useAfterBasePassReadOnly: boolean;
  /** True iff CPU velocity collection only needs active/moving/settling draws. */
  readonly movingOnlyCollection: boolean;
}

function hasPreBasePassConsumer(input: FullDepthPrepassInput): boolean {
  return (
    input.computeAoBeforeBasePass === true ||
    input.earlyMaskingOrCoverage === true ||
    input.clusterLodTwoPass === true ||
    input.selectiveBasePassOutputs === true ||
    input.dbufferDecals === true ||
    input.virtualTexturing === true ||
    input.stencilLodDither === true ||
    input.hasPreBasePassDepthConsumer === true
  );
}

function hasPipelinePrepassConstraint(input: FullDepthPrepassInput): boolean {
  return (
    input.forceFullDepthPrepass === true ||
    input.forwardPath === true ||
    input.prepassCenterDepth === true ||
    input.prepassDisabled === true ||
    input.hasExternalDepthTarget === true ||
    input.visibilityBuffer === true ||
    (input.sampleCount ?? 1) > 1 ||
    input.gpuDrivenVelocity === true
  );
}

/**
 * Independent Decision (a): determines whether a full DepthPrepass must execute before BasePass,
 * driven strictly by real pre-BasePass depth consumers and pipeline depth constraints.
 */
export function shouldForceFullDepthPrepass(input: FullDepthPrepassInput): boolean {
  return hasPreBasePassConsumer(input) || hasPipelinePrepassConstraint(input);
}

function canActivateAfterBasePass(
  input: VelocityPassPolicyInput,
  requiresFullDepthPrepass: boolean,
): boolean {
  return (
    !requiresFullDepthPrepass &&
    input.deferredGbufferEnabled === true &&
    input.hasSceneDepth !== false &&
    input.hasMsaaTemporalTarget !== true
  );
}

/**
 * Resolves the two independent UE 5.9 velocity pass decisions:
 * (a) whether a full DepthPrepass is required (`requiresFullDepthPrepass`), and
 * (b) when velocity is emitted (`outputPass`: `DepthPass`, `BasePass`, or `AfterBasePass`).
 *
 * AfterBasePass read-only velocity (`depthWriteEnabled: false`, `depthCompare: 'greater-equal'`)
 * activates only when both prepass-skip (`!requiresFullDepthPrepass`) and AfterBasePass
 * eligibility predicates hold.
 */
export function resolveVelocityPassPlan(input: VelocityPassPolicyInput): VelocityPassPlan {
  const requiresFullDepthPrepass = shouldForceFullDepthPrepass(input);
  if (input.basePassOutputsVelocity === true) {
    return {
      requiresFullDepthPrepass,
      outputPass: VelocityOutputPass.BasePass,
      useAfterBasePassReadOnly: false,
      movingOnlyCollection: false,
    };
  }
  const requested = input.requestedVelocityOutputPass;
  if (requested === VelocityOutputPass.DepthPass || requested === VelocityOutputPass.BasePass) {
    return {
      requiresFullDepthPrepass,
      outputPass: VelocityOutputPass.DepthPass,
      useAfterBasePassReadOnly: false,
      movingOnlyCollection: false,
    };
  }
  if (canActivateAfterBasePass(input, requiresFullDepthPrepass)) {
    return {
      requiresFullDepthPrepass,
      outputPass: VelocityOutputPass.AfterBasePass,
      useAfterBasePassReadOnly: true,
      movingOnlyCollection: true,
    };
  }
  return {
    requiresFullDepthPrepass,
    outputPass: VelocityOutputPass.DepthPass,
    useAfterBasePassReadOnly: false,
    movingOnlyCollection: false,
  };
}
