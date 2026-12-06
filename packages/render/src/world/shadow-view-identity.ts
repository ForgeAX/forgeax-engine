import type { ShadowViewIdentity } from '../inspection-types';

/** Capture detached logical facts owned by the render light World. */
export function captureShadowViewIdentity(identity: ShadowViewIdentity): ShadowViewIdentity {
  const { terrainReceiver, ...fields } = identity;
  return Object.freeze(
    terrainReceiver === undefined
      ? fields
      : { ...fields, terrainReceiver: Object.freeze({ ...terrainReceiver }) },
  );
}

// Directional cascades have a closed four-slot ABI, independent of scene lifetime.
const directional = [0, 1, 2, 3].map((index) =>
  captureShadowViewIdentity({ kind: 'directional', index }),
);

export function directionalShadowViewIdentity(index: number): ShadowViewIdentity {
  return directional[index] ?? captureShadowViewIdentity({ kind: 'directional', index });
}
