import UpstreamPointShadowNode from 'three/src/nodes/lighting/PointShadowNode.js';
import UpstreamShadowNode from 'three/src/nodes/lighting/ShadowNode.js';
import type { Light, LightShadow, RenderTarget } from 'three/src/Three.Core.js';
import type { NodeConstructor } from './node-authoring';

/** Actual CPU references; no native shadow target is created by construction. */
export interface ShadowNode extends UpstreamShadowNode {
  shadow: LightShadow | undefined;
  shadowMap: RenderTarget | null;
  depthLayer: number;
}
export interface PointShadowNode extends UpstreamPointShadowNode, ShadowNode {}
export const ShadowNode = UpstreamShadowNode as unknown as NodeConstructor<
  typeof UpstreamShadowNode,
  ShadowNode,
  [light: Light, shadow?: LightShadow | null]
>;
export const PointShadowNode = UpstreamPointShadowNode as unknown as NodeConstructor<
  typeof UpstreamPointShadowNode,
  PointShadowNode,
  [light: Light, shadow?: LightShadow | null]
>;
