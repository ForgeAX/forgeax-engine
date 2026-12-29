/**
 * Animation clips, players, rigs, blending, retargeting, root motion, IK, and stable Transform targets.
 *
 * AI consumers should collect explicit entities, call
 * {@link bindAnimationTargets} once, then drive {@link AnimationPlayer} or
 * {@link bindRig} directly from game code.
 * Binding failures expose stable `code`, `hint`, and `detail` fields.
 *
 * @see ../README.md
 */

export type {
  AnimationMask,
  AnimationTimelineAction,
  AnimationTimelineKey,
} from '@forgeax/engine-types';
export type {
  AnimationDiagnostic,
  AnimationDiagnosticCode,
  AnimationDiagnosticDetail,
  AnimationDiagnosticListener,
} from './animation-diagnostic';
export { subscribeAnimationDiagnostics } from './animation-diagnostic';
export {
  ANIMATION_TIER_HIDDEN,
  ANIMATION_TIER_SHADOW,
  AnimationLod,
  type AnimationLodStats,
  animationLodStats,
  requestAnimationLodRefresh,
} from './animation-lod';
export { defineAnimationMask } from './animation-mask';
export { AnimationPlayer } from './animation-player';
/** Stable target identity, explicit ownership, and atomic batch binding. */
export {
  AnimatedBy,
  AnimationTargetId,
  AnimationTargets,
  type BindAnimationTargetsErrorCode,
  bindAnimationTargets,
} from './animation-target';
export { animationClipContribution } from './assets/animation-decoder';
export * from './blend-space';
export {
  AnimationBindingError,
  type AnimationBindingErrorCode,
  AnimationBlendError,
  type AnimationBlendErrorCode,
  type AnimationBlendFailure,
  type AnimationError,
  AnimationPlaybackError,
  type AnimationPlaybackErrorCode,
  type AnimationPlaybackFailure,
} from './errors';
export { physicsGroundQuery } from './ground-query';
export { createIKSolver, type IKOptions, type IKResult, type IKSolver } from './ik';
export type { IKJointLimit } from './ik-limits';
export type { AnimationPlaybackOptions } from './plugin';
export { animationClipsPlugin, animationPlugin } from './plugin';
export type { Pose } from './pose';
export {
  type AnimationAssetErrorCode,
  type AnimationAssetErrorDetail,
  resolveAnimationAsset,
} from './resolve-animation-asset';
export { createSkeletonRetargeter, type SkeletonRetargeter } from './retarget';
export { retargetAnimationClip } from './retarget-clip';
export type { SkeletonRetargetOptions } from './retarget-core';
export {
  bindRig,
  getRig,
  type Rig,
  type RigDefinition,
  type RigFootDefinition,
  type RigFootPlacement,
  type RigLayerDefinition,
  type RigLimbDefinition,
  type RigLimbTarget,
  type RigLookAtDefinition,
  type RigLookAtTarget,
  type RigSocketDefinition,
} from './rig';
export type { RigPlayOptions, RigStopOptions } from './rig-control';
export type { RigGroundQuery } from './rig-feet';
export type { RigGroupDefinition } from './rig-groups';
export { AnimationRootMotion } from './root-motion';
export { sampleChannel, sampleChannelAt } from './sample-channel';
export * from './system-order';
export * from './systems/advance-animation-player';
/** Derive or validate the canonical 32-lowercase-hex animation target wire. */
export { deriveAnimationTargetId, isAnimationTargetId } from './target-id';
export { type AnimationTimelineEvent, drainAnimationEvents } from './timeline';
