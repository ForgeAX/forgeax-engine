import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createMaterialPackCooker } from '@forgeax/engine-shader-compiler';
import { model } from '@forgeax/engine-modeling/edit';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { Materials } from '@forgeax/engine-render';
import type { Asset, MaterialRootAsset, MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { orchidStation, packageId } from '../orchid.pack';

it('binds all seven surface models on one botanical assembly and preserves the control mesh', async () => {
  const rich: Record<string, Asset> = orchidStation(3).unwrap();
  const plain: Record<string, Asset> = orchidStation(3, false).unwrap();
  const mesh = rich['mesh/orchid-station'] as MeshAsset;
  const reference = plain['mesh/orchid-station'] as MeshAsset;
  expect(mesh.indices).toEqual(reference.indices);
  expect(mesh.attributes.position).toEqual(reference.attributes.position);
  expect(mesh.submeshes).toHaveLength(8);
  expect(mesh.materialSlots).toEqual(reference.materialSlots);
  for (const slot of mesh.materialSlots) {
    const key = `material/${slot.slotName}`;
    expect(slot.defaultMaterial).toEqual(AssetGuid.derive(packageId, key));
    expect(rich[key]?.kind).toBe('material');
  }
  const material = (key: string) => rich['material/' + key] as MaterialRootAsset;
  expect(material('canvas').staticSwitches?.cloth).toBe(true);
  expect(material('petal').staticSwitches?.subsurface).toBe(true);
  expect(material('leaf').staticSwitches?.twoSidedFoliage).toBe(true);
  expect(material('enamel').staticSwitches?.clearcoat).toBe(true);
  expect(material('display').passes?.[0]?.program.module).toMatch(/unlit/);
  expect(material('pollen').subsurfaceProfile).toBe(
    AssetGuid.format(AssetGuid.derive(packageId, 'subsurface-profile/bud')),
  );
  expect(material('brass').values?.metallic).toBe(0.77);
  for (const key of ['texture/cloth-color', 'texture/cloth-normal']) {
    const texture = rich[key] as TextureAsset;
    expect(texture).toEqual(plain[key]);
    expect(texture.colorSpace).toBe(key.endsWith('color') ? 'srgb' : 'linear');
  }
  expect(rich['scene/station']).toEqual(plain['scene/station']);
  const stock = orchidStation(3, true, false).unwrap();
  expect(stock['mesh/orchid-station']).toEqual(mesh);
  const sourceRoot = new URL('../', import.meta.url);
  const cooker = createMaterialPackCooker([fileURLToPath(sourceRoot)]);
  for (const [key, module] of [
    ['petal', 'orchid_station::petal'],
    ['brass', 'orchid_station::brass'],
  ] as const) {
    const stockMaterial = stock['material/' + key] as MaterialRootAsset;
    const deferred = (root: MaterialRootAsset) =>
      root.passes?.find((pass) => pass.name === 'deferred')?.program.moduleSlots?.surface;
    expect(deferred(material(key))).toBe(module);
    expect(deferred(stockMaterial)).not.toBe(module);
    const cooked = await cooker.cook({
      guid: AssetGuid.format(AssetGuid.derive(packageId, `material/${key}`)),
      source: material(key),
      publication: 'templates',
    });
    const publishedSources = Object.entries(cooked.artifacts)
      .filter(([path]) => path.startsWith('material-sources/'))
      .map(([, artifact]) => JSON.parse(new TextDecoder().decode(artifact.bytes)).project);
    const wgsl = await readFile(new URL(`shaders/${key}.wgsl`, sourceRoot), 'utf8');
    expect(publishedSources).toContainEqual({ [module]: wgsl });
  }
  for (const [key, asset] of Object.entries(rich)) {
    if (key !== 'material/petal' && key !== 'material/brass' && key !== 'mesh/orchid-station') {
      expect(stock[key]).toEqual(asset);
    }
  }
  const smaller = orchidStation(1).unwrap()['mesh/orchid-station'] as MeshAsset;
  expect(smaller.indices!.length).toBeLessThan(mesh.indices!.length);
  expect(smaller.materialSlots).toEqual(mesh.materialSlots);
});

it('exports by used slot identity, rejects a missing binding and permits a corrected retry', () => {
  const m = model();
  try {
    m.box({ size: [1, 1, 1], material: 'trim/brass' });
    m.uv.project({ mode: 'box', scale: 1 });
    const surface = Materials.surface({ shadingModel: 'default-lit', baseColor: '#b09060' });
    const missing = m.finish({ key: 'test', packageId, materials: { unused: surface } });
    expect(missing.ok).toBe(false);
    if (!missing.ok)
      expect(missing.error.detail).toMatchObject({ slot: 'trim/brass', output: 'mesh/test' });
    const plain = m.finish({ key: 'test' }).unwrap()['mesh/test']!;
    expect(plain.materialSlots[0]?.defaultMaterial).toBeUndefined();
    const bound = m
      .finish({ key: 'test', packageId, materials: { 'trim/brass': surface, unused: surface } })
      .unwrap();
    expect(Object.keys(bound).sort()).toEqual(['material/trim/brass', 'mesh/test']);
    expect((bound['mesh/test'] as MeshAsset).materialSlots[0]?.defaultMaterial).toEqual(
      AssetGuid.derive(packageId, 'material/trim/brass'),
    );
    const shared = m
      .finish({ key: 'test', packageId, materials: { 'trim/brass': 'material/shared' } })
      .unwrap();
    expect(Object.keys(shared)).toEqual(['mesh/test']);
    expect((shared['mesh/test'] as MeshAsset).materialSlots[0]?.defaultMaterial).toEqual(
      AssetGuid.derive(packageId, 'material/shared'),
    );
    expect(m.finish({ key: 'test', packageId, materials: { 'trim/brass': 'bad key' } }).ok).toBe(
      false,
    );
  } finally {
    m.dispose();
  }
});
