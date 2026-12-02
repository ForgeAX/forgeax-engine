import { type Object3D, Scene } from 'three/src/Three.Core.js';
import { createdTracked } from './source-collections';

const selected = new WeakMap<Scene, boolean>();

/** Opt in at the integration boundary. See the tracked source mutation contract in the package README. */
export function setThreeSceneTracking(scene: Scene, enabled: boolean): void {
  selected.set(scene, enabled);
}

export function trackingSelected(root: Object3D): boolean {
  return root instanceof Scene && (selected.get(root) ?? createdTracked(root));
}
