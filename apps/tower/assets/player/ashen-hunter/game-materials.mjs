// The art meshes keep named material sections for editing and export. In play, share the
// texture/roughness family and carry the different dyes/metals in linear vertex color.
import { createMeshBuilder } from '@forgeax/engine/geometry';
import { Materials } from '@forgeax/engine/render';
import { M, factor, bake } from './surfaces.mjs';

const finishes = {
  steel: [0.49, 0.71, 2.3],
  chased: [0.47, 0.73, 2.28],
  tempered: [0.39, 0.74, 2.35],
  hide: [0.65, 0, 1.95],
  weave: [0.84, 0, 2.05],
  torn: [0.85, 0, 2.1],
  tooled: [0.66, 0, 1.92],
  hair: [0.65, 0, 1.28],
  barb: [0.72, 0, 1.95],
  glass: [0.25, 0.23, 1.75],
  plain: [0.65, 0, 1.3],
  eye: [0.34, 0.02, 1.13],
};
export function gameMesh(name, source, assets, guid) {
  const { mesh, sections } = source,
    skinned = name !== 'Greatsword',
    C = mesh.attributes.color.slice();
  const groups = new Map();
  let first = 0;
  for (const [i, section] of sections.entries()) {
    const mat = section.mat,
      family = M[mat][0],
      finish = family === 'plain' && M[mat][2] < 0.5 ? 'eye' : family;
    const key = 'material/' + (skinned ? 'hunter-' : 'weapon-') + finish;
    const [rough, metal, gain] = finishes[finish],
      tint = factor(mat).map((k) =>
        Math.min(0.99, k * gain + (family === 'hair' || finish === 'eye' ? 0 : 0.01)),
      );
    for (let v = first; v < first + section.n; v++)
      for (let ch = 0; ch < 3; ch++) C[v * 4 + ch] *= tint[ch];
    first += section.n;
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    const sub = mesh.submeshes[i];
    list.push(mesh.indices.subarray(sub.indexOffset, sub.indexOffset + sub.indexCount));
    if (!assets[key]) {
      const map = (ch) => ({
        texture: guid('texture/' + family + '-' + ch),
        sampler: guid('sampler/repeat'),
      });
      assets[key] = Materials.standard({
        skinned,
        baseColor: [1, 1, 1, 1],
        roughness: rough,
        metallic: metal,
        ...(family === 'torn' ? { alphaCutoff: 0.5 } : {}),
        baseColorTexture: map('albedo'),
        normalTexture: map('normal'),
        normalScale: [0.76, 0.76],
        metallicRoughnessTexture: map('orm'),
        occlusionTexture: map('orm'),
        renderState: { cullMode: 'none' },
      });
    }
    if (!assets['texture/' + family + '-albedo']) {
      const b = bake(family);
      for (const ch of ['albedo', 'normal', 'orm'])
        assets['texture/' + family + '-' + ch] = {
          kind: 'texture',
          shape: { viewDimension: '2d', extent: { width: b.size, height: b.size } },
          format: ch === 'albedo' ? 'rgba8unorm-srgb' : 'rgba8unorm',
          colorSpace: ch === 'albedo' ? 'srgb' : 'linear',
          mips: { kind: 'generate' },
          data: b[ch],
        };
    }
  }
  const indices = new mesh.indices.constructor(mesh.indices.length),
    submeshes = [],
    materialSlots = [];
  let offset = 0;
  for (const [key, lists] of groups) {
    const materialSlot = materialSlots.length,
      begin = offset;
    for (const list of lists) {
      indices.set(list, offset);
      offset += list.length;
    }
    submeshes.push({
      indexOffset: begin,
      indexCount: offset - begin,
      materialSlot,
      topology: 'triangle-list',
    });
    materialSlots.push({ slotName: key.slice(9), sourceKey: key, defaultMaterial: guid(key) });
  }
  const result = createMeshBuilder({
    attributes: { ...mesh.attributes, color: C },
    indices,
    submeshes,
    materialSlots,
  }).build();
  if (!result.ok) throw result.error;
  return result.value;
}
