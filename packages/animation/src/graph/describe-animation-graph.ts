import type { AnimationGraph, AnimationGraphNode } from '@forgeax/engine-types';
import { animationGraphNodeChildren } from './define-animation-graph';

export interface AnimationGraphNodeDescription {
  readonly index: number;
  readonly type: AnimationGraphNode['type'];
  readonly weight: number;
  readonly children: readonly number[];
}

export interface AnimationGraphDescription {
  readonly nodes: readonly AnimationGraphNodeDescription[];
  readonly root: number;
  readonly staticWeights: readonly number[];
}

/** Enumerate a validated {@link AnimationGraph}'s nodes, topology, root, and static weights. */
export function describeAnimationGraph(graph: AnimationGraph): AnimationGraphDescription {
  const nodes = graph.nodes.map((node, index) => ({
    index,
    type: node.type,
    weight: node.weight,
    children: animationGraphNodeChildren(node),
  }));
  return { nodes, root: graph.root, staticWeights: nodes.map((node) => node.weight) };
}
