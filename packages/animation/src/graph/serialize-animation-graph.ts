import type { AnimationGraph, AssetHandle } from '@forgeax/engine-types';

export type ClipGuidResolver = (clip: string | AssetHandle<'animation-clip'>) => string | undefined;

export interface SerializedAnimationGraph {
  readonly payload: Record<string, unknown>;
  readonly refs: readonly string[];
}

/** Serialize an {@link AnimationGraph} POD into a pack payload + deduped clip GUID refs. */
export function serializeAnimationGraph(
  graph: AnimationGraph,
  resolveClipGuid: ClipGuidResolver = (clip) => (typeof clip === 'string' ? clip : undefined),
): SerializedAnimationGraph | undefined {
  const refs: string[] = [];
  const guidToIndex = new Map<string, number>();
  const internRef = (guid: string): number => {
    const existing = guidToIndex.get(guid);
    if (existing !== undefined) return existing;
    const index = refs.length;
    refs.push(guid);
    guidToIndex.set(guid, index);
    return index;
  };

  const nodes: Array<Record<string, unknown>> = [];
  for (const node of graph.nodes) {
    if (node.type === 'clip') {
      const guid = resolveClipGuid(node.clip);
      if (guid === undefined || guid.length === 0) return undefined;
      nodes.push({ type: 'clip', clip: internRef(guid), weight: node.weight });
    } else if (node.type === 'blend') {
      nodes.push({ type: 'blend', children: [...node.children], weight: node.weight });
    } else {
      nodes.push({
        type: 'add',
        base: node.base,
        additive: [...node.additive],
        weight: node.weight,
      });
    }
  }
  return { payload: { nodes, root: graph.root }, refs };
}
