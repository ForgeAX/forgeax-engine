import { meshAttributeChannels } from '@forgeax/engine/geometry';
import type { AssetGuid, MeshAsset } from '@forgeax/engine/types';
import { castingJob } from './cast-assets.ts';
import { entryPoint, entryUx, entryUz } from './gallery-access.ts';
import { Kit, type KitShape } from './kit.ts';
import { bakeValve } from './pump-bake.ts';
import { valveFingerprint, valveFinish } from './valve-model.ts';

function place(low: MeshAsset, material: AssetGuid): MeshAsset {
  const channels = meshAttributeChannels(low);
  const position = channels.position as Float32Array;
  const normal = channels.normal as Float32Array;
  const uv = channels.uv as Float32Array;
  const parts = [0, 0.72].map((offset) => ({
    offset,
    remap: new Map<number, number>(),
    attributes: { position: [] as number[], normal: [] as number[], uv: [] as number[] },
    indices: [] as number[],
  }));
  for (const i of low.indices!) {
    const part = parts[position[3 * i]! > 0.35 ? 1 : 0]!;
    let v = part.remap.get(i);
    if (v === undefined) {
      v = part.attributes.position.length / 3;
      part.remap.set(i, v);
      part.attributes.position.push(
        position[i * 3]! - part.offset,
        position[i * 3 + 1]!,
        position[i * 3 + 2]!,
      );
      part.attributes.normal.push(normal[i * 3]!, normal[i * 3 + 1]!, normal[i * 3 + 2]!);
      part.attributes.uv.push(uv[i * 2]!, uv[i * 2 + 1]!);
    }
    part.indices.push(v);
  }
  const kit = new Kit();
  const slot = 'pressure-casting';
  const rot: [number, number, number] = [0, Math.atan2(-entryUx, -entryUz), 0];
  const placements: readonly [KitShape, number, number][] = [
    [parts[0]!, -0.27, 5.29],
    [parts[1]!, -0.439, 5.89],
    [parts[1]!, 0.439, 5.89],
  ];
  for (const [shape, x, h] of placements) {
    kit.add(slot, shape, entryPoint(1.37, x, h), [1, 1, 1], rot);
  }
  return kit.finish({ [slot]: material });
}

export const { job: valveJob, outputs: valveOutputs } = castingJob({
  name: 'filter-door-transmission',
  key: 'mesh/valve',
  bake: bakeValve,
  fingerprint: { valveFingerprint, valveFinish, layout: place.toString(), cage: [0.0025, 0.016] },
  place,
});
