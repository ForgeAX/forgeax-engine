import type { BindGroup } from '@forgeax/engine-rhi';

const VARIANT_MAP_KEY = {};

function bindGroupChainNode(
  node: WeakMap<object, unknown>,
  handle: object,
): WeakMap<object, unknown> {
  let next = node.get(handle) as WeakMap<object, unknown> | undefined;
  if (next === undefined) {
    next = new WeakMap<object, unknown>();
    node.set(handle, next);
  }
  return next;
}

function bindGroupVariantMap(node: WeakMap<object, unknown>): Map<string, BindGroup> {
  let variants = node.get(VARIANT_MAP_KEY) as Map<string, BindGroup> | undefined;
  if (variants === undefined) {
    variants = new Map<string, BindGroup>();
    node.set(VARIANT_MAP_KEY, variants);
  }
  return variants;
}

export function bindGroupChainLeaf(
  root: WeakMap<object, unknown>,
  handles: readonly object[],
): Map<string, BindGroup> {
  let node = root;
  for (let index = 0; index < handles.length; index++) {
    node = bindGroupChainNode(node, handles[index] as object);
  }
  return bindGroupVariantMap(node);
}
