import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { Renderer, RenderWorldLease } from '@forgeax/engine-render';
import type { Result } from '@forgeax/engine-types';
import type { Camera, Object3D, Scene, ToneMapping } from 'three/src/Three.Core.js';
import type { ThreeCompatibilityError } from './errors';
import type { SceneProjection } from './scene';
import type { ShadowMapSettings } from './shadow';

export interface MountThreeSceneOptions {
  readonly world: World;
  /** Borrowed, initialized renderer using createThreePipeline(). No second renderer is created. */
  readonly renderer: Renderer;
  readonly scene: Scene;
  readonly camera: Camera;
  readonly shadowMap?: ShadowMapSettings & { readonly transmitted?: boolean };
  readonly toneMapping?: ToneMapping;
  readonly toneMappingExposure?: number;
  readonly materialPrograms?: readonly string[];
}

export interface ThreeSceneMount {
  /** Borrowed frame source; the mount holds and releases this lease. */
  readonly source: RenderWorldLease;
  /** Project author changes before native simulation. Does not tick, propagate or draw. */
  sync(): Result<void, ThreeCompatibilityError>;
  sourceWork(): ReturnType<SceneProjection['sourceWork']>;
  entityFor(object: Object3D): Result<EntityHandle, ThreeCompatibilityError>;
  dispose(): Result<void, ThreeCompatibilityError>;
}

/** Mount source objects into an existing native World, retaining native rendering and resource ownership. */
export async function mountThreeScene(
  parameters: MountThreeSceneOptions,
): Promise<Result<ThreeSceneMount, ThreeCompatibilityError>> {
  const { mountThreeSceneImpl } = await import('./interop-impl');
  return mountThreeSceneImpl(parameters);
}
