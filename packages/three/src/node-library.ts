import OriginalObserver from 'three/src/materials/nodes/manager/NodeMaterialObserver.js';
import type NodeMaterial from 'three/src/materials/nodes/NodeMaterial.js';
import type NodeBuilder from 'three/src/nodes/core/NodeBuilder.js';
import OriginalLighting from 'three/src/renderers/common/Lighting.js';
import OriginalBasic from 'three/src/renderers/webgpu/nodes/BasicNodeLibrary.js';
import OriginalStandard from 'three/src/renderers/webgpu/nodes/StandardNodeLibrary.js';
import type { Material, Object3D } from 'three/src/Three.Core.js';
import type { NodeConstructor } from './node-authoring';

/** No matching CPU conversion returns null in r187. These are not native registries. */
export interface BasicNodeLibrary extends Omit<OriginalBasic, 'fromMaterial'> {
  fromMaterial(material: Material): NodeMaterial | null;
}
export const BasicNodeLibrary = OriginalBasic as unknown as NodeConstructor<
  typeof OriginalBasic,
  BasicNodeLibrary,
  []
>;
export interface StandardNodeLibrary extends Omit<OriginalStandard, 'fromMaterial'> {
  fromMaterial(material: Material): NodeMaterial | null;
}
export const StandardNodeLibrary = OriginalStandard as unknown as NodeConstructor<
  typeof OriginalStandard,
  StandardNodeLibrary,
  []
>;

/** r187 accepts Scene/Group and returns a default node for other objects. */
export interface Lighting
  extends Omit<OriginalLighting, 'getNode' | 'beginRender' | 'finishRender'> {
  getNode(scene: Object3D): ReturnType<OriginalLighting['getNode']>;
  beginRender(scene: Object3D): void;
  finishRender(scene: Object3D): void;
}
export const Lighting = OriginalLighting as unknown as NodeConstructor<
  typeof OriginalLighting,
  Lighting,
  []
>;

/** The CPU constructor/containsNode path only reads these authored facts. */
export interface NodeMaterialObserverContext {
  readonly material: Material;
  readonly object: Object3D;
  readonly context: {
    readonly modelViewMatrix?: unknown;
    readonly modelNormalViewMatrix?: unknown;
    readonly getAO?: unknown;
    readonly getShadow?: unknown;
    readonly getGI?: unknown;
  };
}
export interface NodeMaterialObserver extends Omit<OriginalObserver, 'containsNode'> {
  containsNode(context: NodeMaterialObserverContext | NodeBuilder): boolean;
}
export const NodeMaterialObserver = OriginalObserver as unknown as NodeConstructor<
  typeof OriginalObserver,
  NodeMaterialObserver,
  [context: NodeMaterialObserverContext | NodeBuilder]
>;
