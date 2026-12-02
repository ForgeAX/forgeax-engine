/** Structured errors for `defineAnimationGraph` construction-time validation. */
export class AnimationGraphEmptyError extends Error {
  readonly code = 'animation-graph-empty' as const;
  readonly expected = 'an AnimationGraph declares at least one node';
  readonly hint =
    'declare at least one clip/blend/add node inside defineAnimationGraph(...) and return its ref as the root';

  constructor() {
    super('AnimationGraph is empty: the builder produced zero nodes');
    this.name = 'AnimationGraphEmptyError';
  }
}

interface AnimationGraphNodeOutOfRangeDetail {
  readonly node: number;
  readonly ref: number;
  readonly nodeCount: number;
}

export class AnimationGraphNodeOutOfRangeError extends Error {
  readonly code = 'animation-graph-node-out-of-range' as const;
  readonly expected = 'every node reference is a valid index in [0, nodeCount)';
  readonly hint: string;

  constructor(readonly detail: AnimationGraphNodeOutOfRangeDetail) {
    const { node, ref, nodeCount } = detail;
    super(
      `AnimationGraph node ${node} references out-of-range node ${ref} (graph has ${nodeCount} nodes)`,
    );
    this.name = 'AnimationGraphNodeOutOfRangeError';
    this.hint = `node ${node} references index ${ref}, but valid indices are 0..${nodeCount - 1}; reference only node refs returned by the builder in this graph`;
  }
}

interface AnimationGraphNodeWeightInvalidDetail {
  readonly node: number;
  readonly weight: number;
}

export class AnimationGraphNodeWeightInvalidError extends Error {
  readonly code = 'animation-graph-node-weight-invalid' as const;
  readonly expected = 'every node static weight is a finite number >= 0';
  readonly hint: string;

  constructor(readonly detail: AnimationGraphNodeWeightInvalidDetail) {
    const { node, weight } = detail;
    super(`AnimationGraph node ${node} has an invalid static weight ${weight}`);
    this.name = 'AnimationGraphNodeWeightInvalidError';
    this.hint = `node ${node} has weight ${weight}; pass a finite non-negative static weight (Add layers may sum above 1, but a single node weight must be >= 0)`;
  }
}

interface AnimationGraphCycleDetail {
  readonly node: number;
}

export class AnimationGraphCycleError extends Error {
  readonly code = 'animation-graph-cycle' as const;
  readonly expected = 'the AnimationGraph is a DAG (no node reaches itself)';
  readonly hint: string;

  constructor(readonly detail: AnimationGraphCycleDetail) {
    const { node } = detail;
    super(`AnimationGraph contains a cycle reachable from node ${node}`);
    this.name = 'AnimationGraphCycleError';
    this.hint = `node ${node} participates in a cycle; a graph must be acyclic -- remove the self/back reference so no node transitively references itself`;
  }
}

export type AnimationGraphError =
  | AnimationGraphEmptyError
  | AnimationGraphNodeOutOfRangeError
  | AnimationGraphNodeWeightInvalidError
  | AnimationGraphCycleError;
