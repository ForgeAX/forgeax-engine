import { defineComponent, type EntityHandle } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { blendDualQuaternionPosition, isDualQuaternionSlot } from './dual-quaternion.js';
import { type SkinError, SkinJointPathUnresolvedError } from './errors.js';

export const Skin = defineComponent('Skin', {
  skeleton: { type: 'asset<skeleton>' },
  joints: { type: 'array<entity>' },
  affinePoint: { type: 'bool', default: false },
  /** Blend joints as dual quaternions; joints that are not rigid with uniform scale keep linear blending. */
  dualQuaternion: { type: 'bool', default: false },
});

/** Install skeletal binding components in a World that consumes skinned scenes. */
export function skinningPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax:skinning',
      displayName: 'Skinning',
      realm: 'world',
      origin: 'engine',
      summary: 'Registers the Skin component for skeletal mesh binding.',
    },
    {
      name: 'skinning',
      inject: ['world'],
      apply(ctx) {
        ctx.effect(() => {
          const lease = ctx.world.components.register(Skin).unwrap();
          return () => lease.dispose();
        }, 'skinning/components');
      },
    },
  );
}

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

export function skinVertexPosition(
  out: Float64Array,
  positions: Float32Array,
  indices: Uint16Array,
  weights: Float32Array,
  palette: Float32Array,
  vertex: number,
  meshWorld?: ArrayLike<number>,
): boolean {
  const jointCount = palette.length / 16;
  const x = positions[vertex * 3] as number,
    y = positions[vertex * 3 + 1] as number,
    z = positions[vertex * 3 + 2] as number;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  for (let lane = 0; lane < 4; lane++) {
    const inf = vertex * 4 + lane;
    if ((indices[inf] as number) >= jointCount || !Number.isFinite(weights[inf] as number)) {
      return false;
    }
  }
  if (
    isDualQuaternionSlot(palette, (indices[vertex * 4] as number) * 16) &&
    blendDualQuaternionPosition(out, indices, weights, palette, vertex, x, y, z)
  ) {
    return true;
  }
  let px = 0,
    py = 0,
    pz = 0,
    hw = 0;
  for (let lane = 0; lane < 4; lane++) {
    const inf = vertex * 4 + lane;
    const joint = indices[inf] as number;
    const w = weights[inf] as number;
    if (joint >= jointCount || !Number.isFinite(w)) return false;
    if (w === 0) continue;
    const b = joint * 16;
    px +=
      w *
      ((palette[b] as number) * x +
        (palette[b + 4] as number) * y +
        (palette[b + 8] as number) * z +
        (palette[b + 12] as number));
    py +=
      w *
      ((palette[b + 1] as number) * x +
        (palette[b + 5] as number) * y +
        (palette[b + 9] as number) * z +
        (palette[b + 13] as number));
    pz +=
      w *
      ((palette[b + 2] as number) * x +
        (palette[b + 6] as number) * y +
        (palette[b + 10] as number) * z +
        (palette[b + 14] as number));
    hw +=
      w *
      ((palette[b + 3] as number) * x +
        (palette[b + 7] as number) * y +
        (palette[b + 11] as number) * z +
        (palette[b + 15] as number));
  }
  if (meshWorld !== undefined) {
    const corr = 1 - hw;
    px += corr * (meshWorld[12] as number);
    py += corr * (meshWorld[13] as number);
    pz += corr * (meshWorld[14] as number);
    hw = 1;
  }
  out[0] = px;
  out[1] = py;
  out[2] = pz;
  out[3] = hw;
  return true;
}
