import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { PointLight, SpotLight } from '../components';
import { validateLightSourceExtent } from '../components/point-light';
import { extractSource } from '../render-system-extract-tail';
import { packTestDirectLightSlot as packDirectLightSlot } from './cluster-test-abi';

const assets = () => new AssetRegistry({ shaderRegistry: {} as never });
const SOURCE_ROW = 24;

it('extracts Point and Spot source extents into the slot source row', () => {
  const world = new World();
  // A point light tilted 90 degrees about Z: its tube lies along world -X.
  world
    .spawn(
      {
        component: Transform,
        data: { pos: [0, 3, 0], quat: quat.fromEuler(quat.create(), 0, 0, Math.PI / 2, 'XYZ') },
      },
      { component: GlobalTransform, data: {} },
      { component: PointLight, data: { sourceRadius: 0.05, sourceLength: 2 } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 4, 0] } },
      { component: GlobalTransform, data: {} },
      {
        component: SpotLight,
        data: { direction: [0, -2, 0], sourceRadius: 0.1, sourceLength: 0.6 },
      },
    )
    .unwrap();
  propagateTransforms(world).unwrap();
  const lights = extractSource(world, assets()).lights;
  const point = lights.point[0];
  expect(point).toMatchObject({ sourceRadius: Math.fround(0.05), sourceLength: 2 });
  expect(point?.sourceAxis?.[0]).toBeCloseTo(-1, 5);
  expect(point?.sourceAxis?.[1]).toBeCloseTo(0, 5);
  const pointRow = [...packDirectLightSlot(point as never).slice(SOURCE_ROW, SOURCE_ROW + 4)];
  expect(pointRow.map((v) => Math.round(v * 1e4) / 1e4)).toEqual([-1, 0, 0, 0.05]);
  // The spot's tube lies on its normalized cone axis.
  const spot = lights.spot[0];
  expect(spot).toMatchObject({ sourceRadius: Math.fround(0.1), sourceLength: Math.fround(0.6) });
  const spotRow = [...packDirectLightSlot(spot as never).slice(SOURCE_ROW, SOURCE_ROW + 4)];
  expect(spotRow).toEqual([0, -Math.fround(0.3), 0, Math.fround(0.1)]);
});

it('keeps a point source free of extent fields and republishes a changed extent', () => {
  const world = new World();
  const light = world.spawn({ component: PointLight, data: {} }).unwrap();
  const first = extractSource(world, assets()).lights.point[0];
  expect(first).not.toHaveProperty('sourceRadius');
  expect(first).not.toHaveProperty('sourceAxis');
  expect([...packDirectLightSlot(first as never).slice(SOURCE_ROW, SOURCE_ROW + 4)]).toEqual([
    0, 0, 0, 0,
  ]);
  world.set(light, PointLight, { sourceRadius: 0.2 }).unwrap();
  const radius = extractSource(world, assets()).lights.point[0];
  expect(radius?.sourceRadius).toBeCloseTo(0.2);
  world.set(light, PointLight, { sourceLength: 1 }).unwrap();
  const tube = extractSource(world, assets()).lights.point[0];
  world.set(light, PointLight, { sourceLength: 3 }).unwrap();
  const longer = extractSource(world, assets()).lights.point[0];
  expect(longer).not.toBe(tube);
  expect(longer?.sourceLength).toBe(3);
});

it.each([
  ['sourceRadius', -0.1],
  ['sourceLength', Number.NaN],
  ['sourceRadius', Number.POSITIVE_INFINITY],
] as const)('drops a light whose %s is %s with a structured error', (key, value) => {
  expect(validateLightSourceExtent(value, key, 'SpotLight')).toMatchObject({
    code: 'resource-invalid-value',
    detail: { receivedKey: key },
  });
  const world = new World();
  world.spawn({ component: SpotLight, data: { direction: [0, -1, 0], [key]: value } }).unwrap();
  const point = world.spawn({ component: PointLight, data: { [key]: value } }).unwrap();
  const lights = extractSource(world, assets()).lights;
  expect(lights.spot).toHaveLength(0);
  expect(lights.point).toHaveLength(0);
  world.set(point, PointLight, { [key]: 0.5 }).unwrap();
  expect(extractSource(world, assets()).lights.point).toHaveLength(1);
});
