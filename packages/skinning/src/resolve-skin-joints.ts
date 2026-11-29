import type { EntityHandle } from '@forgeax/engine-ecs';
import { type SkinError, SkinJointPathUnresolvedError } from './errors.js';

export function resolveSkinJoints(
  jointPaths: readonly string[],
  names: ReadonlyMap<string, EntityHandle>,
  skinEntity: EntityHandle,
): { ok: true; value: Uint32Array } | { ok: false; error: SkinError } {
  const joints: number[] = [];
  for (const path of jointPaths) {
    let end = path.length;
    while (end && path.charCodeAt(end - 1) === 47) end--;
    if (!end) continue;
    const leaf = path.slice(path.lastIndexOf('/', end - 1) + 1, end);
    const entity = names.get(leaf);
    if (entity === undefined) {
      const segments = path.split('/').filter(Boolean);
      return {
        ok: false,
        error: new SkinJointPathUnresolvedError(
          skinEntity as number,
          segments,
          segments.length - 1,
        ),
      };
    }
    joints.push(entity as number);
  }
  return { ok: true, value: new Uint32Array(joints) };
}
