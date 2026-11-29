import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { VolumetricFog, VolumetricFogSamplingValue } from '@forgeax/engine-render';
import { NoToneMapping, PerspectiveCamera, Scene, SpotLight } from 'three/src/Three.Core.js';
import { expect, it } from 'vitest';
import { cameraData } from '../camera';
import { SceneProjection } from '../scene';
import { type ThreeVolumetricFogOptions, ThreeVolumetricFogProjection } from '../volumetric-fog';

it('owns one uniform volume per binding and follows the source light lifecycle without pose writes', () => {
  const projection = new SceneProjection(new AssetRegistry());
  const fog = new ThreeVolumetricFogProjection(projection);
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const light = new SpotLight();
  const settings: ThreeVolumetricFogOptions = {
    light,
    bounds: { min: [-10, -10, -10], max: [10, 10, 10] },
    extinction: [0.001, 0.002, 0.003],
    albedo: [1, 1, 1],
    emission: [0, 0, 0],
    anisotropy: 0,
    maxDistance: 30,
  };
  const volumes = projection.world.query({ read: [VolumetricFog] }).unwrap();
  const sync = (source: Scene) => {
    projection.sync(source, camera, cameraData(camera, NoToneMapping, 1));
    fog.sync(source);
    return Array.from(volumes, ({ entity }) => ({
      entity,
      data: projection.world.get(entity, VolumetricFog).unwrap(),
    }));
  };
  try {
    fog.configure(scene, [settings]);
    expect(sync(scene)).toHaveLength(0);
    scene.add(light, light.target);
    const [owner] = sync(scene);
    if (owner === undefined) throw new Error('Volume was not created');
    expect(owner.data.light).toBe(projection.entityFor(light));
    expect(owner.data.sampling).toBe(VolumetricFogSamplingValue.uniform);
    const epoch = projection.world.getStructureEpoch();
    light.target.position.x = 2;
    expect(sync(scene)[0]?.entity).toBe(owner.entity);
    expect(projection.world.getStructureEpoch()).toBe(epoch);

    scene.remove(light);
    expect(sync(scene)).toHaveLength(0);
    scene.add(light);
    const [recreated] = sync(scene);
    expect(recreated?.entity).not.toBe(owner.entity);
    expect(recreated?.data.light).toBe(projection.entityFor(light));

    expect(() => fog.configure(scene, [{ ...settings, maxDistance: 0 }])).toThrow();
    expect(sync(scene)[0]?.entity).toBe(recreated?.entity);
    expect(sync(new Scene())).toHaveLength(0);
    expect(sync(scene)).toHaveLength(1);
    fog.configure(scene, []);
    expect(sync(scene)).toHaveLength(0);
  } finally {
    fog.clear();
    projection.dispose();
  }
});
