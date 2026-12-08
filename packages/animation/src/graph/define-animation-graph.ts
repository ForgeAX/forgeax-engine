import type { AnimationGraph, AnimationGraphNode, AssetHandle } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  AnimationGraphCycleError,
  AnimationGraphEmptyError,
  type AnimationGraphError,
  AnimationGraphNodeOutOfRangeError,
  AnimationGraphNodeWeightInvalidError,
} from '../errors';

export type AnimationGraphNodeRef = number & {
  readonly __animationGraphNodeRef: unique symbol;
};

export interface AnimationGraphBuilder {
  clip(clip: string | AssetHandle<'animation-clip'>, weight?: number): AnimationGraphNodeRef;
  blend(children: readonly AnimationGraphNodeRef[], weight?: number): AnimationGraphNodeRef;
  add(
    base: AnimationGraphNodeRef,
    additive: readonly AnimationGraphNodeRef[],
    weight?: number,
  ): AnimationGraphNodeRef;
}

export function animationGraphNodeChildren(node: AnimationGraphNode): readonly number[] {
  if (node.type === 'clip') return [];
  return node.type === 'blend' ? node.children : [node.base, ...node.additive];
}

function makeBuilder(nodes: AnimationGraphNode[]): AnimationGraphBuilder {
  const push = (node: AnimationGraphNode): AnimationGraphNodeRef => {
    nodes.push(node);
    return (nodes.length - 1) as AnimationGraphNodeRef;
  };
  return {
    clip: (clip, weight = 1) => push({ type: 'clip', clip, weight }),
    blend: (children, weight = 1) => push({ type: 'blend', children: children.slice(), weight }),
    add: (base, additive, weight = 1) =>
      push({ type: 'add', base, additive: additive.slice(), weight }),
  };
}

function isRef(ref: number, nodeCount: number): boolean {
  return Number.isInteger(ref) && ref >= 0 && ref < nodeCount;
}

function findInvalidWeight(
  nodes: readonly AnimationGraphNode[],
): AnimationGraphNodeWeightInvalidError | null {
  for (let i = 0; i < nodes.length; i++) {
    const weight = nodes[i]?.weight ?? Number.NaN;
    if (!Number.isFinite(weight) || weight < 0) {
      return new AnimationGraphNodeWeightInvalidError({ node: i, weight });
    }
  }
  return null;
}

function findOutOfRangeRef(
  nodes: readonly AnimationGraphNode[],
  root: number,
): AnimationGraphNodeOutOfRangeError | null {
  const nodeCount = nodes.length;
  if (!isRef(root, nodeCount)) {
    return new AnimationGraphNodeOutOfRangeError({ node: root, ref: root, nodeCount });
  }
  for (let i = 0; i < nodeCount; i++) {
    const node = nodes[i];
    if (node === undefined) continue;
    for (const ref of animationGraphNodeChildren(node)) {
      if (!isRef(ref, nodeCount)) {
        return new AnimationGraphNodeOutOfRangeError({ node: i, ref, nodeCount });
      }
    }
  }
  return null;
}

function findCycle(nodes: readonly AnimationGraphNode[]): AnimationGraphCycleError | null {
  const color = new Uint8Array(nodes.length);
  let cycleNode = -1;
  const visit = (i: number): boolean => {
    color[i] = 1;
    const node = nodes[i];
    if (node !== undefined) {
      for (const child of animationGraphNodeChildren(node)) {
        if (color[child] === 1) {
          cycleNode = child;
          return true;
        }
        if (color[child] === 0 && visit(child)) return true;
      }
    }
    color[i] = 2;
    return false;
  };
  for (let i = 0; i < nodes.length; i++) {
    if (color[i] === 0 && visit(i)) return new AnimationGraphCycleError({ node: cycleNode });
  }
  return null;
}

/** Construct and topology-validate an {@link AnimationGraph}. */
export function defineAnimationGraph(
  build: (builder: AnimationGraphBuilder) => AnimationGraphNodeRef,
): Result<AnimationGraph, AnimationGraphError> {
  const nodes: AnimationGraphNode[] = [];
  const root = build(makeBuilder(nodes)) as number;
  const error =
    nodes.length === 0
      ? new AnimationGraphEmptyError()
      : (findInvalidWeight(nodes) ?? findOutOfRangeRef(nodes, root) ?? findCycle(nodes));
  return error ? err(error) : ok({ kind: 'animation-graph', nodes, root });
}
