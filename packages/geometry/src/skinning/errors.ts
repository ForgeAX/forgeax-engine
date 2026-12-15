// @forgeax/engine-geometry/skinning -- skin cluster error classes.

export type SkinExtractErrorCode =
  | 'skeleton-resolve-failed'
  | 'joint-count-mismatch'
  | 'joint-entity-dangling';

class SkinBaseError<C extends string, D> extends Error {
  readonly code: C;
  readonly expected: string;
  readonly hint: string;
  readonly detail: D;
  constructor(name: string, code: C, message: string, expected: string, hint: string, detail: D) {
    super(message);
    this.name = name;
    this.code = code;
    this.expected = expected;
    this.hint = hint;
    this.detail = detail;
  }
}

type UnresolvedDetail = {
  readonly skinEntity: number;
  readonly path: readonly string[];
  readonly failedAtIndex: number;
};
export class SkinJointPathUnresolvedError extends SkinBaseError<
  'skin-joint-path-unresolved',
  UnresolvedDetail
> {
  constructor(skinEntity: number, path: readonly string[], failedAtIndex: number) {
    const p = path.join('/');
    super(
      'SkinJointPathUnresolvedError',
      'skin-joint-path-unresolved',
      `joint path "${p}" unresolved at index ${failedAtIndex} for entity ${skinEntity}`,
      `joint entity with Name="${path[failedAtIndex] ?? '<unknown>'}" exists in the world`,
      `joint path "${p}" for skin entity ${skinEntity} could not be resolved; verify glTF node names are preserved`,
      { skinEntity, path, failedAtIndex },
    );
  }
}

export class SkinInstancesCoexistForbiddenError extends SkinBaseError<
  'skin-instances-coexist-forbidden',
  { readonly entity: number }
> {
  constructor(entity: number) {
    super(
      'SkinInstancesCoexistForbiddenError',
      'skin-instances-coexist-forbidden',
      `Skin + Instances coexistence forbidden on entity ${entity}`,
      'Skin and Instances must not coexist on the same entity',
      `entity ${entity} has both Skin and Instances; split skinned meshes from instanced meshes into separate entities (OOS-skin-instances-coexist)`,
      { entity },
    );
  }
}

export class SkeletonResolveFailedError extends SkinBaseError<
  'skeleton-resolve-failed',
  { readonly entity: number; readonly skeletonHandle: number }
> {
  constructor(entity: number, skeletonHandle: number) {
    super(
      'SkeletonResolveFailedError',
      'skeleton-resolve-failed',
      `Skin skeleton resolve failed on entity ${entity}: handle ${skeletonHandle}`,
      `Skin.skeleton handle ${skeletonHandle} resolves to a registered SkeletonAsset`,
      `entity ${entity} Skin.skeleton handle ${skeletonHandle} is not registered; check that the SkeletonAsset went through the gltf importer into pack-index AND that AssetRegistry.register was called for the handle before extractFrame runs`,
      { entity, skeletonHandle },
    );
  }
}

export class JointCountMismatchError extends SkinBaseError<
  'joint-count-mismatch',
  { readonly entity: number; readonly expected: number; readonly actual: number }
> {
  constructor(entity: number, expected: number, actual: number) {
    super(
      'JointCountMismatchError',
      'joint-count-mismatch',
      `joint count mismatch on entity ${entity}: SkeletonAsset.jointCount=${expected}, Skin.joints.length=${actual}`,
      `Skin.joints.length === SkeletonAsset.jointCount (=${expected})`,
      `entity ${entity}: Skin.joints.length=${actual} disagrees with SkeletonAsset.jointCount=${expected}; verify SkinAsset.joints[] and SkeletonAsset jointPaths[] come from the same glTF skin node`,
      { entity, expected, actual },
    );
  }
}

export class JointEntityDanglingError extends SkinBaseError<
  'joint-entity-dangling',
  { readonly entity: number; readonly jointIndex: number }
> {
  constructor(entity: number, jointIndex: number) {
    super(
      'JointEntityDanglingError',
      'joint-entity-dangling',
      `joint entity dangling on entity ${entity} at jointIndex ${jointIndex}`,
      `Skin.joints[${jointIndex}] references a live Entity with Transform`,
      `entity ${entity} Skin.joints[${jointIndex}] points at a despawned (or Transform-less) Entity; sync Skin.joints[] when joint entities are despawned, or re-import the scene through the gltf importer to refresh Entity references`,
      { entity, jointIndex },
    );
  }
}

export class SkinAssetUnresolvedError extends SkinBaseError<
  'skin-asset-unresolved',
  { readonly skinEntity: number; readonly skeletonHandle: number }
> {
  constructor(skinEntity: number, skeletonHandle: number) {
    super(
      'SkinAssetUnresolvedError',
      'skin-asset-unresolved',
      `SkinAsset unresolved for entity ${skinEntity}: skeleton handle ${skeletonHandle}`,
      `SkinAsset registered for skeleton handle ${skeletonHandle} during Scene instantiation`,
      'verify the SceneAsset.skinGuids cross-edge and load its SkinAssets before instantiation',
      { skinEntity, skeletonHandle },
    );
  }
}

export type SkinErrorCode = SkinError['code'];
export type SkinError =
  | SkinAssetUnresolvedError
  | SkinJointPathUnresolvedError
  | SkinInstancesCoexistForbiddenError
  | SkeletonResolveFailedError
  | JointCountMismatchError
  | JointEntityDanglingError;
