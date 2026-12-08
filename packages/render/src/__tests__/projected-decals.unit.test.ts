import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import { samplerContribution } from '../assets/asset-decoders';
import { Visibility } from '../components/visibility';
import { ProjectedDecal } from '../decals/component';
import { extractProjectedDecals } from '../decals/extract';
import { projectedDecalTopology } from '../decals/graph';
import { Materials } from '../materials';
import { publicationFrameDependencies } from '../publication/dependencies';
import { prepareExtractContext } from '../render-system-extract';
import { extractSource } from '../render-system-extract-tail';
import { testAssets } from './helpers/runtime-assets';

function setup() {
  const world = new World();
  const assets = new AssetRegistry({
    shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
  });
  world.bindAssets(assets).unwrap();
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const handle = testAssets(world)
    .create(Materials.decal({ baseColor: [1, 0, 0, 1] }))
    .unwrap();
  const entity = world
    .spawn(
      { component: Transform, data: {} },
      { component: ProjectedDecal, data: { material: handle } },
    )
    .unwrap();
  const extract = () => {
    propagateTransforms(world).unwrap();
    return extractProjectedDecals(world, prepareExtractContext(world, { assets }));
  };
  return { world, entity, extract, handle };
}

describe('projected decal source contract', () => {
  it('rejects empty, mistyped and unsupported projection outputs at the factory', () => {
    expect(() => Materials.decal({})).toThrow(/projected output/);
    expect(() => Materials.decal({ roughness: Number.NaN })).toThrow(/roughness/);
    expect(() => Materials.decal({ roughness: 0.4, metallic: 1 } as never)).toThrow(/metallic/);
  });
  it('projects only the authored wet-mark roughness at default component weights', () => {
    const { world, entity, extract } = setup();
    const material = testAssets(world)
      .create(Materials.decal({ roughness: 0.08 }))
      .unwrap();
    world.set(entity, ProjectedDecal, { material }).unwrap();
    expect(extract()[0]).toMatchObject({
      colorOpacity: 0,
      normalOpacity: 0,
      roughnessOpacity: 1,
      material: { roughness: 0.08 },
    });
  });
  it('detaches mutable transforms and preserves shape identity across numeric edits', () => {
    const { world, entity, extract } = setup();
    const before = extract();
    expect(before).toHaveLength(1);
    world.set(entity, Transform, { pos: [3, 2, 1] }).unwrap();
    world.set(entity, ProjectedDecal, { opacity: 0.3, order: 5 }).unwrap();
    const after = extract();
    expect(after[0]?.transform[12]).toBe(3);
    expect(before[0]?.transform[12]).toBe(0);
    expect(projectedDecalTopology(after)).toEqual(projectedDecalTopology(before));
  });
  it('omits invisible or zero-weight work and sorts overlap deterministically', () => {
    const { world, entity, extract, handle } = setup();
    const second = world
      .spawn(
        { component: Transform, data: {} },
        { component: ProjectedDecal, data: { material: handle, order: -1 } },
      )
      .unwrap();
    expect(extract().map((d) => d.entityKey)).toEqual([second, entity]);
    world.set(entity, ProjectedDecal, { opacity: 0 }).unwrap();
    expect(extract()).toHaveLength(1);
    world.addComponent(second, { component: Visibility, data: { state: 1 } }).unwrap();
    expect(extract()).toHaveLength(0);
  });
  it('rejects singular boxes, unsupported material maps and invalid weights', () => {
    const { world, entity, extract } = setup();
    world.set(entity, Transform, { scale: [0, 1, 1] }).unwrap();
    expect(extract).toThrow(/projection box/);
    world.set(entity, Transform, { scale: [1e-39, 1, 1] }).unwrap();
    expect(extract).toThrow(/float32 inverse/);
    world.set(entity, Transform, { scale: [1, 1, 1] }).unwrap();
    world.set(entity, ProjectedDecal, { opacity: 2 }).unwrap();
    expect(extract).toThrow(/opacity/);
    const unsupported = testAssets(world)
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          metallicTexture: testAssets(world)
            .create({
              kind: 'texture',
              shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
              format: 'rgba8unorm',
              colorSpace: 'linear',
              mips: { kind: 'none' },
              data: new Uint8Array([255, 255, 255, 255]),
            })
            .unwrap(),
        }),
      )
      .unwrap();
    world.set(entity, ProjectedDecal, { opacity: 1, material: unsupported }).unwrap();
    expect(extract).toThrow(/decal material/);
  });
  it('publishes the complete texture and sampler closure for a decal-only World', () => {
    const { world, entity, extract } = setup();
    const color = testAssets(world)
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array([255, 255, 255, 255]),
      })
      .unwrap();
    const sampler = testAssets(world)
      .create({
        kind: 'sampler',
        magFilter: 'nearest',
        minFilter: 'nearest',
      })
      .unwrap();
    const material = testAssets(world)
      .create(
        Materials.decal({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: { texture: color, sampler },
        }),
      )
      .unwrap();
    world.set(entity, ProjectedDecal, { material }).unwrap();
    const decals = extract();
    const frame = extractSource(world, testAssets(world));
    expect(decals[0]?.samplers[0]?.magFilter).toBe('nearest');
    expect(publicationFrameDependencies(frame)).toEqual(
      expect.arrayContaining([material, color, sampler]),
    );
    expect(projectedDecalTopology(decals)[0]?.[0]).toMatchObject({
      format: 'rgba8unorm',
      size: { width: 1, height: 1 },
    });
    expect(() =>
      projectedDecalTopology(
        Array.from({ length: 65 }, () => decals[0] as NonNullable<(typeof decals)[0]>),
      ),
    ).toThrow(/64/);
  });
});
