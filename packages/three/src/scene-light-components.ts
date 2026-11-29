import type {
  Component,
  ComponentSchema,
  EntityHandle,
  InputShapeOf,
  World,
} from '@forgeax/engine-ecs';
import {
  DirectionalLight as NativeDirectionalLight,
  PointLight as NativePointLight,
  PointLightShadow as NativePointLightShadow,
  RectAreaLight as NativeRectAreaLight,
  SpotLight as NativeSpotLight,
} from '@forgeax/engine-render';
import type { AssetHandle } from '@forgeax/engine-types';
import {
  DirectionalLight,
  type Object3D,
  PointLight,
  RectAreaLight,
  SpotLight,
  Vector3,
} from 'three/src/Three.Core.js';
import { SPOT_PROJECTOR_TEXTURE } from './scene-mesh-planning';
import type { ScenePreparation } from './scene-state';
import type { ShadowLight, ShadowUpdates } from './shadow';

/** The World writes a light's native components go through; scene projection owns them. */
export interface LightComponents {
  readonly world: World;
  /** Writes only the fields that differ from World storage. */
  write<S extends ComponentSchema>(
    entity: EntityHandle,
    component: Component<string, S>,
    data: Partial<InputShapeOf<S>>,
  ): void;
  /** The light's native shadow this frame, or undefined when it casts none. */
  shadow(frame: ScenePreparation, light: ShadowLight): ReturnType<ShadowUpdates['project']>;
}

const direction = new Vector3();
const origin = new Vector3();

/** Write one r187 light's native components; a light outside the view writes zero intensity. */
export function writeLightComponents(
  out: LightComponents,
  frame: ScenePreparation,
  object: Object3D,
  entity: EntityHandle,
): void {
  if (!frame.visible.has(object)) {
    darkenLight(out, object, entity);
    return;
  }
  if (object instanceof DirectionalLight || object instanceof SpotLight)
    writeAimedLight(out, frame, object, entity);
  if (object instanceof RectAreaLight)
    out.write(entity, NativeRectAreaLight, {
      color: object.color.toArray(),
      intensity: object.intensity,
      width: object.width,
      height: object.height,
    });
  if (object instanceof PointLight) writePointLight(out, frame, object, entity);
}

function darkenLight(out: LightComponents, object: Object3D, entity: EntityHandle): void {
  if (object instanceof DirectionalLight)
    out.write(entity, NativeDirectionalLight, { intensity: 0 });
  if (object instanceof SpotLight) out.write(entity, NativeSpotLight, { intensity: 0 });
  if (object instanceof PointLight) out.write(entity, NativePointLight, { intensity: 0 });
  if (object instanceof RectAreaLight) out.write(entity, NativeRectAreaLight, { intensity: 0 });
}

function writeAimedLight(
  out: LightComponents,
  frame: ScenePreparation,
  object: DirectionalLight | SpotLight,
  entity: EntityHandle,
): void {
  direction
    .setFromMatrixPosition(object.target.matrixWorld)
    .sub(origin.setFromMatrixPosition(object.matrixWorld))
    .normalize();
  const hasDirection = direction.lengthSq() > 0;
  if (!hasDirection) direction.set(0, -1, 0);
  const light = {
    direction: direction.toArray(),
    color: object.color.toArray(),
    intensity: hasDirection ? object.intensity : 0,
  };
  const shadow = out.shadow(frame, object) ?? { castShadow: false };
  if (object instanceof SpotLight)
    out.write(entity, NativeSpotLight, {
      ...light,
      ...shadow,
      // Published with this frame's textures by planSpotProjector.
      projector: (object.map === null
        ? 0
        : (frame.lists.textureBindings[SPOT_PROJECTOR_TEXTURE]?.get(object.map)?.texture ??
          0)) as AssetHandle<'texture'>,
      range: object.distance === 0 ? Infinity : object.distance,
      decay: object.decay,
      outerConeDeg: (object.angle * 180) / Math.PI,
      innerConeDeg: (object.angle * (1 - object.penumbra) * 180) / Math.PI,
    });
  else out.write(entity, NativeDirectionalLight, { ...light, ...shadow });
}

function writePointLight(
  out: LightComponents,
  frame: ScenePreparation,
  object: PointLight,
  entity: EntityHandle,
): void {
  const shadow = out.shadow(frame, object);
  if (shadow !== undefined) {
    if (!out.world.hasComponent(entity, NativePointLightShadow))
      out.world.addComponent(entity, { component: NativePointLightShadow, data: shadow }).unwrap();
    else out.write(entity, NativePointLightShadow, shadow);
  } else if (out.world.hasComponent(entity, NativePointLightShadow))
    out.world.removeComponent(entity, NativePointLightShadow).unwrap();
  out.write(entity, NativePointLight, {
    color: object.color.toArray(),
    intensity: object.intensity,
    range: object.distance === 0 ? Infinity : object.distance,
    decay: object.decay,
  });
}
