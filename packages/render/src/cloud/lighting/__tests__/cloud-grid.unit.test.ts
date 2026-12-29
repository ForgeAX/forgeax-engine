import type { TextureId } from '@forgeax/engine-render-kernel';
import { ensureReady } from '@forgeax/engine-render-wasm';
import type { AssetHandle } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { volumeLayer } from '../../__tests__/volume.fixture';
import { lightingScene, localProbe, volumeGrid } from './cloud-grid.fixture';

const light = {
  id: 1,
  kind: 'point',
  position: [0, 0, -10],
  range: 0,
  intensity: 4,
  color: [1, 1, 1],
} as const;
const sun = { id: 0, kind: 'directional', intensity: 2, color: [1, 1, 1] } as const;
describe('admitted local cloud lighting', () => {
  it.each([
    128, 129, 512, 513, 1025,
  ])('uses a fixed uniform size for %i submitted local lights', (count) => {
    const lights = Array.from({ length: count }, (_, i) => ({
      ...light,
      id: i + 1,
      volumetricScatteringIntensity: i + 1,
    }));
    const { table, bytes, uniforms, bindings, inspection } = volumeGrid(
      [sun, ...lights, { ...sun, id: count + 1 }],
      true,
    );
    const admitted = Math.min(count, 1024);
    expect(inspection).toMatchObject({
      localLightCount: admitted,
      localLightGrid: 'clustered',
      droppedLocalLights: count - admitted,
      droppedClusterEntries: 0,
    });
    expect(uniforms.get(10)?.byteLength).toBe(752);
    expect(bindings.get(23)).toBe(91);
    expect(table.active).toBe(true);
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    for (let cell = 0; cell < 8; cell++) {
      const span = table.gridWordOffset + cell * 2;
      const start = table.indexWordOffset + (words[span] as number);
      expect(words[span + 1]).toBe(admitted);
      expect(words[start]).toBe(1);
      expect(words[start + admitted - 1]).toBe(admitted);
    }
    expect(floats[(table.volumeWordOffset as number) + 2 * admitted]).toBe(admitted);
    expect(words[table.dirWordOffset + 1]).toBe(admitted + 1);
  });
  it('uses a flat list only without a projection and retains spot and rectangle volume data', () => {
    const { table, bytes, inspection } = volumeGrid(
      [
        { ...light, kind: 'spot', volumetricScatteringIntensity: 0 },
        sun,
        { ...light, id: 2, kind: 'rect', rectRange: 53, volumetricScatteringIntensity: 0.625 },
      ],
      false,
    );
    expect(inspection.localLightGrid).toBe('flat');
    const u32 = new Uint32Array(bytes.buffer);
    const f32 = new Float32Array(bytes.buffer);
    expect([...u32.slice(table.indexWordOffset, table.indexWordOffset + 2)]).toEqual([0, 2]);
    const base = table.volumeWordOffset as number;
    expect(f32[base]).toBe(0);
    expect([...f32.slice(base + 4, base + 6)]).toEqual([0.625, 53]);
  });
  it('omits grid resources when sampling is disabled or no light scatters', () => {
    const base = volumeLayer({}, { enableLocalLightsSampling: false });
    const { lighting, publish } = lightingScene({
      ...base,
      lighting: { ...base.lighting, lights: [light] },
    });
    expect(lighting.requiresLightGridTexture()).toBe(false);
    publish({
      ...base,
      rendering: { ...base.rendering, enableLocalLightsSampling: true },
      lighting: { ...base.lighting, lights: [sun, { ...light, volumetricScatteringIntensity: 0 }] },
    });
    expect(lighting.requiresLightGridTexture()).toBe(false);
    lighting.dispose();
  });
});

it('invalidates static capture on content changes and keeps the real-time scheduling key stable', () => {
  const layer = volumeLayer();
  const texture = {
    name: 'noise',
    guid: 'noise',
    handle: 2 as AssetHandle<'texture'>,
    revision: 1,
    dimension: '2d',
    format: 'rgba8unorm',
  } as const;
  const material = {
    ...layer.material,
    instanceGuid: 'instance-a',
    instanceHandle: 3 as AssetHandle<'cloud-material-instance'>,
    instanceRevision: 1,
    textures: [texture],
  };
  const original = { ...layer, material, textures: [21 as TextureId] };
  const { lighting, publish } = lightingScene(original);
  const capture = lighting.skyCapture;
  const sig = capture.getSignature();
  expect(sig).toBeTruthy();
  const parameters = material.parameters.slice();
  parameters[0] = (parameters[0] ?? 0) ^ 1;
  for (const changed of [
    { ...original, material: { ...material, instanceRevision: 2 } },
    { ...original, material: { ...material, instanceGuid: 'instance-b' } },
    { ...original, material: { ...material, parameters } },
    { ...original, material: { ...material, textures: [{ ...texture, revision: 2 }] } },
    { ...original, bottomMeters: original.bottomMeters + 1 },
  ]) {
    publish(changed);
    expect(capture.getSignature()).not.toBe(sig);
    expect(capture.getSignature(undefined, true)).toBe(material.programIdentity);
    publish(original);
    expect(capture.getSignature()).toBe(sig);
  }
  lighting.dispose();
});

it('compiles the instrumented three-order local shadow path', async () => {
  const wasm = await ensureReady();
  const { source } = localProbe(true);
  wasm.validate(wasm.parse(source)).free();
});
