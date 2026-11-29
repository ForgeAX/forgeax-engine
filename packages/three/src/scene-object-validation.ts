import {
  AmbientLight,
  BatchedMesh,
  DirectionalLight,
  Object3D,
  PointLight,
  RectAreaLight,
  SpotLight,
} from 'three/src/Three.Core.js';
import { invalid, unsupported } from './errors';
import { validateLight } from './scene-lighting';
import { isRenderable } from './scene-mesh-planning';

/** The r187 object types, callbacks and light settings scene projection admits. */
export function validateSceneObject(object: Object3D): void {
  if (!Number.isFinite(object.renderOrder)) invalid('Object3D.renderOrder', object.uuid).unwrap();
  if (
    ![
      'Scene',
      'Object3D',
      'AnimationPathHelper',
      'Group',
      'BundleGroup',
      'LOD',
      'Mesh',
      'MorphAnimMesh',
      'InstancedMesh',
      'BatchedMesh',
      'SkinnedMesh',
      'Bone',
      'Line',
      'LineSegments',
      'Points',
      'Sprite',
      'CubeCamera',
      'PerspectiveCamera',
      'OrthographicCamera',
      'AmbientLight',
      'HemisphereLight',
      'DirectionalLight',
      'PointLight',
      'RectAreaLight',
      'SpotLight',
    ].includes(object.type)
  )
    unsupported(object.type, object.uuid).unwrap();
  if (
    isRenderable(object) &&
    (object.onBeforeRender !==
      (object instanceof BatchedMesh
        ? BatchedMesh.prototype.onBeforeRender
        : Object3D.prototype.onBeforeRender) ||
      object.onAfterRender !== Object3D.prototype.onAfterRender)
  )
    unsupported('Object3D renderOrder/shadows/render callbacks', object.uuid).unwrap();
  if (
    object instanceof RectAreaLight ||
    object instanceof AmbientLight ||
    object instanceof DirectionalLight ||
    object instanceof PointLight ||
    object instanceof SpotLight
  ) {
    validateLight(object);
  }
}
