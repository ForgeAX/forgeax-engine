export { skeletonContribution, skinContribution } from './assets/skin-decoder';
export {
  compactJointRows,
  compactSkinJoints,
  remapSkinJoints,
  type SkinInfluences,
  type SkinJointCompaction,
} from './compact-skin-joints';
export { encodeDualQuaternionPalette } from './dual-quaternion';
export {
  JointCountMismatchError,
  JointEntityDanglingError,
  SkeletonResolveFailedError,
  SkinAssetUnresolvedError,
  type SkinError,
  type SkinErrorCode,
  SkinInstancesCoexistForbiddenError,
  SkinJointPathUnresolvedError,
} from './errors';
export { type FitShadowCapsulesOptions, fitShadowCapsules } from './fit-shadow-capsules';
export { resolveSkinJoints, Skin, skinningPlugin, skinVertexPosition } from './plugin';
