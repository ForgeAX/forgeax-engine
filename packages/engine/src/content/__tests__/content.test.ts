import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  linearChannelToSrgb,
  type MeshAsset,
  sha256Bytes,
  srgbChannelToLinear,
  type TextureAsset,
} from '@forgeax/engine-types';
import { beforeAll, describe, expect, it } from 'vitest';
import checkerPack, {
  CHECKER_LINEAR,
  CHECKER_SIZE,
  checkerLinearLevels,
  checkerTextureBytes,
} from '../../../content/assets/checker.pack.ts';
import cloudsPack from '../../../content/assets/clouds.pack.ts';
import materialsPack from '../../../content/assets/materials.pack.ts';
import meshesPack from '../../../content/assets/meshes.pack.ts';
import soundsPack, { SOUND_SAMPLE_RATE, soundWav } from '../../../content/assets/sounds.pack.ts';
import impulseNoisePack from '../../../content/assets/water/impulse-noise.pack.ts';
import waterMaterialsPack from '../../../content/assets/water/materials.pack.ts';
import surfaceTexturesPack from '../../../content/assets/water/surface-textures.pack.ts';
import volumeNoisePack from '../../../content/assets/water/volume-noise.pack.ts';
import { FullEngineContent, type WaterContentTextureName, waterContentTextureGuid } from '../full';
import {
  BASE_CONTENT_ASSET_PACKS,
  CONTENT_CLOUD_PRESET_NAMES,
  CONTENT_MESH_NAMES,
  CONTENT_SOUND_NAMES,
  ENGINE_CONTENT_MANIFEST,
  EngineBaseContent,
  EngineContent,
  SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
} from '../index';

import { impulseNoiseReference } from './impulse-noise-reference';

const WATER_SURFACE_TEXTURES = [
  ['normal', 'f030e1fd-5b3c-57a1-a60c-018ceef83acd', 1024, 'linear'],
  ['river-diffuse', 'f9c181e7-9b0a-5297-9799-f2bc20b5f43a', 512, 'srgb'],
  ['river-normal', '7b9c681f-731b-5180-9de3-d01351fffb49', 512, 'linear'],
  ['foam', '19dbdb35-7706-50d8-97c4-b60fdf45bff5', 2048, 'srgb'],
  ['foam-normal', '987bf773-9f95-55ad-b4f4-cd6c9f0f4498', 2048, 'linear'],
  ['noise', '1f8cd962-b062-5604-94b1-9b7e2137720c', 64, 'linear'],
] as const satisfies readonly (readonly [
  WaterContentTextureName,
  string,
  number,
  TextureAsset['colorSpace'],
])[];

async function outputs(pack: {
  readonly packageId: Uint8Array;
  readonly build: (context: never) => unknown;
}): Promise<Map<string, Record<string, unknown>>> {
  const result = (await pack.build(undefined as never)) as {
    readonly ok: boolean;
    readonly value: Record<string, Record<string, unknown>>;
  };
  expect(result.ok).toBe(true);
  return new Map(
    Object.entries(result.value).map(([key, value]) => [
      AssetGuid.format(AssetGuid.derive(pack.packageId as never, key)),
      value,
    ]),
  );
}

function floats(value: unknown): Float32Array {
  expect(value).toBeInstanceOf(Float32Array);
  return value as Float32Array;
}

describe('Engine Content', () => {
  let textureOutputs: Map<string, Record<string, unknown>>;
  beforeAll(async () => {
    textureOutputs = await outputs(checkerPack);
    for (const pack of [surfaceTexturesPack, impulseNoisePack, volumeNoisePack])
      for (const [guid, asset] of await outputs(pack)) textureOutputs.set(guid, asset);
  });

  it('keeps checker independent and publishes Water surfaces as byte-free GPU textures', async () => {
    expect([...(await outputs(checkerPack)).keys()].sort()).toEqual(
      [EngineContent.textures.checker, EngineContent.samplers.checker].sort(),
    );
    for (const [name, guid, size, colorSpace] of WATER_SURFACE_TEXTURES) {
      expect(FullEngineContent.water.textures[name]).toBe(guid);
      const texture = textureOutputs.get(guid);
      const source = texture?.source as { generator: string };
      expect(texture, name).toEqual({
        kind: 'gpu-texture',
        shape: { viewDimension: '2d', extent: { width: size, height: size } },
        format: colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm',
        colorSpace,
        mips: { kind: 'generate' },
        source: { kind: 'generated', generator: expect.any(String), output: name },
      });
      const generator = textureOutputs.get(source.generator);
      expect(generator, name).toMatchObject({
        kind: 'texture-generator',
        outputs: { [name]: { shape: texture?.shape, mips: { kind: 'generate' } } },
      });
    }
  });

  it('publishes the Water volume at its stable GUID as a byte-free, single-channel GPU texture', () => {
    const guid = '8cfb3537-cbc8-5195-bc8c-c03f2513508f';
    expect(FullEngineContent.water.textures['volume-noise']).toBe(guid);
    const texture = textureOutputs.get(guid);
    expect(texture).toEqual({
      kind: 'gpu-texture',
      shape: { viewDimension: '3d', extent: { width: 128, height: 128, depth: 128 } },
      format: 'r8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      source: { kind: 'generated', generator: expect.any(String), output: 'noise' },
    });
    const source = texture?.source as { generator: string };
    expect(textureOutputs.get(source.generator)).toMatchObject({
      kind: 'texture-generator',
      passes: [{ kind: 'compute-volume', writes: ['noise'] }],
    });
  });

  it('publishes surf foam and flat opt-in Ocean materials through Water Content', async () => {
    const texture = textureOutputs.get(FullEngineContent.water.textures['surf-foam']);
    expect(texture).toMatchObject({
      kind: 'gpu-texture',
      shape: { viewDimension: '2d', extent: { width: 512, height: 512 } },
      format: 'rgba8unorm-srgb',
      mips: { kind: 'generate' },
    });
    const generator = texture?.source as { generator: string };
    expect(textureOutputs.get(generator.generator)).toMatchObject({
      inputs: {},
      values: { seed: 619 },
      passes: [{ writes: ['relief'] }, { writes: ['surf-foam'] }],
    });
    const materials = await outputs(waterMaterialsPack);
    const oceanSurf = materials.get(FullEngineContent.water.materials['ocean-surf']);
    expect(oceanSurf).not.toHaveProperty('parent');
    expect(oceanSurf).toMatchObject({
      kind: 'material',
      values: {
        waterFoamTexture: { texture: waterContentTextureGuid('surf-foam') },
        foamScatteringFollowsCoverage: 1,
        surfaceCrestFoamPersistenceSeconds: 0.8,
      },
    });
    const oceanSurfLod = materials.get(FullEngineContent.water.materials['ocean-surf-lod']);
    expect(oceanSurfLod).not.toHaveProperty('parent');
    expect(oceanSurfLod).toMatchObject({
      kind: 'material',
      staticSwitches: { waterInfo: false, waterVertexMapping: false },
    });
  });

  it('publishes nine custom GPU impulse-noise mips at the stable GUID', () => {
    const guid = FullEngineContent.water.textures['impulse-noise'];
    expect(guid).toBe('12734661-7b8e-5bb1-8ab4-8cad728c536f');
    const texture = textureOutputs.get(guid);
    expect(texture).toMatchObject({
      kind: 'gpu-texture',
      format: 'rgba8unorm-srgb',
      colorSpace: 'srgb',
      mips: { kind: 'custom', levelCount: 9 },
    });
    expect(texture).not.toHaveProperty('data');
    const reference = impulseNoiseReference();
    expect(reference.byteLength).toBe(349524);
    expect(sha256Bytes(reference)).toBe(
      'c07e949104fbd663c9d478519a9abaff15dca0b3d50049c1e0b1be87f2ebc928',
    );
  });

  it('splits the 28 base GUIDs cleanly from Water with zero top-level water imports', async () => {
    const baseIds = Object.values(EngineBaseContent).flatMap((group) => Object.values(group));
    expect(baseIds).toHaveLength(28);
    expect(EngineContent).toBe(EngineBaseContent);
    expect('water' in EngineContent).toBe(false);
    expect(ENGINE_CONTENT_MANIFEST.basePacks).toEqual(BASE_CONTENT_ASSET_PACKS);
    expect(ENGINE_CONTENT_MANIFEST.optionalDomains.water.owner).toBe(
      '@forgeax/engine-water/content',
    );
    for (const file of ['ids.ts', 'manifest.ts', 'index.ts']) {
      const source = await readFile(resolve(import.meta.dirname, '..', file), 'utf8');
      expect(source, file).not.toMatch(/(?:from|import\s*\()\s*['"]@forgeax\/engine-water/);
    }
  });

  it('publishes built-in UE-aligned volumetric cloud material and presets through EngineContent.clouds', async () => {
    const clouds = await outputs(cloudsPack);
    expect([...clouds.keys()].sort()).toEqual(Object.values(EngineContent.clouds).sort());
    const material = clouds.get(EngineContent.clouds.material);
    expect(material).toMatchObject({
      kind: 'cloud-material',
      execution: 'cooked',
      source: {
        version: 1,
        model: { kind: 'program', source: 'simple-volumetric-cloud.wgsl' },
        parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
      },
    });
    for (const preset of CONTENT_CLOUD_PRESET_NAMES) {
      expect(clouds.get(EngineContent.clouds[preset]), preset).toMatchObject({
        kind: 'cloud-material-instance',
        execution: 'cooked',
        source: {
          version: 1,
          material: EngineContent.clouds.material,
          parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS,
        },
      });
    }
  });

  it('publishes exactly the FullEngineContent GUID set from its Pack sources', async () => {
    const built = new Set(
      [...textureOutputs]
        .filter(([, value]) => value.kind !== 'texture-generator')
        .map(([guid]) => guid),
    );
    for (const pack of [meshesPack, materialsPack, cloudsPack, waterMaterialsPack])
      for (const guid of (await outputs(pack)).keys()) built.add(guid);
    const declared = [
      ...Object.values(FullEngineContent.meshes),
      ...Object.values(FullEngineContent.textures),
      ...Object.values(FullEngineContent.samplers),
      ...Object.values(FullEngineContent.materials),
      ...Object.values(FullEngineContent.clouds),
      ...Object.values(FullEngineContent.water.textures),
      ...Object.values(FullEngineContent.water.materials),
      FullEngineContent.water.sampler,
    ];
    expect(new Set(declared).size).toBe(declared.length);
    expect([...built].sort()).toEqual([...declared].sort());
  });

  it('gives every mesh complete vertex attributes and the default checker material', async () => {
    const meshes = await outputs(meshesPack);
    for (const name of CONTENT_MESH_NAMES) {
      const mesh = meshes.get(EngineContent.meshes[name]) as unknown as MeshAsset;
      expect(mesh.kind, name).toBe('mesh');
      const vertexCount = floats(mesh.attributes.position).length / 3;
      expect(vertexCount, name).toBeGreaterThan(2);
      expect(floats(mesh.attributes.normal).length, name).toBe(vertexCount * 3);
      expect(floats(mesh.attributes.tangent).length, name).toBe(vertexCount * 4);
      expect(floats(mesh.attributes.uv).length, name).toBe(vertexCount * 2);
      const color = floats(mesh.attributes.color);
      expect(color.length, name).toBe(vertexCount * 4);
      expect(
        color.every((component) => component === 1),
        name,
      ).toBe(true);
      expect(mesh.vertices.length, name).toBe(vertexCount * (3 + 3 + 2 + 4 + 4));
      const slots = mesh.materialSlots ?? [];
      expect(slots, name).toHaveLength(1);
      expect(AssetGuid.format(slots[0]?.defaultMaterial as never), name).toBe(
        EngineContent.materials.default,
      );
      const aabb = mesh.aabb as Float32Array;
      for (let axis = 0; axis < 3; axis++) {
        expect(aabb[axis], name).toBeGreaterThanOrEqual(-0.5 - 1e-6);
        expect(aabb[axis + 3], name).toBeLessThanOrEqual(0.5 + 1e-6);
      }
    }
    const plane = meshes.get(EngineContent.meshes.plane) as unknown as MeshAsset;
    expect(Array.from(floats(plane.attributes.normal).subarray(0, 3))).toEqual([0, 1, 0]);
    expect(Array.from((plane.aabb as Float32Array).subarray(0, 6))).toEqual([
      -0.5, 0, -0.5, 0.5, 0, 0.5,
    ]);
  });

  it('box-filters the checker mip chain in linear space down to one mean gray texel', () => {
    const levels = checkerLinearLevels();
    expect(levels).toHaveLength(Math.log2(CHECKER_SIZE) + 1);
    const mean = (level: Float32Array) =>
      level.reduce((sum, value) => sum + value, 0) / level.length;
    const expected = (CHECKER_LINEAR[0] + CHECKER_LINEAR[1]) / 2;
    for (const level of levels) expect(mean(level)).toBeCloseTo(expected, 6);
    expect(levels.at(-1)).toHaveLength(1);

    const bytes = checkerTextureBytes();
    let offset = 0;
    const decodedMeans: number[] = [];
    let nonGrayOpaqueTexels = 0;
    for (const level of levels) {
      let sum = 0;
      for (let texel = 0; texel < level.length; texel++, offset += 4) {
        const r = bytes[offset] ?? 0;
        if (r !== bytes[offset + 1] || r !== bytes[offset + 2] || bytes[offset + 3] !== 255)
          nonGrayOpaqueTexels++;
        sum += srgbChannelToLinear(r / 255);
      }
      decodedMeans.push(sum / level.length);
    }
    expect(nonGrayOpaqueTexels).toBe(0);
    expect(offset).toBe(bytes.length);
    const [base = Number.NaN] = decodedMeans;
    for (const value of decodedMeans) expect(Math.abs(value - base)).toBeLessThan(0.004);
    const last = bytes.subarray(bytes.length - 4);
    expect(last[0]).toBe(Math.round(linearChannelToSrgb(expected) * 255));
  });

  it('round-trips the sRGB transfer function', () => {
    for (let index = 0; index <= 32; index++) {
      const value = index / 32;
      expect(srgbChannelToLinear(linearChannelToSrgb(value))).toBeCloseTo(value, 6);
    }
  });

  it('declares the checker as a mipmapped sRGB texture with a 16x anisotropic repeat sampler', async () => {
    const built = textureOutputs;
    const texture = built.get(EngineContent.textures.checker) as unknown as TextureAsset;
    expect(texture).toMatchObject({
      format: 'rgba8unorm-srgb',
      colorSpace: 'srgb',
      mips: { kind: 'packed', levelCount: 9 },
    });
    expect(built.get(EngineContent.samplers.checker)).toEqual({
      kind: 'sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      maxAnisotropy: 16,
    });
    const material = (await outputs(materialsPack)).get(EngineContent.materials.default);
    expect(JSON.stringify(material)).toContain('baseColorTexture');
  });
});

describe('Engine Content sounds', () => {
  it('publishes every starter sound as a WAV clip at its stable GUID', async () => {
    const published = await outputs(soundsPack);
    expect([...published.keys()].sort()).toEqual(Object.values(EngineContent.sounds).sort());
    expect(EngineContent.sounds.jump).toBe('6b3b8c9f-43d1-5898-adc8-a3f567d5f162');
    for (const name of CONTENT_SOUND_NAMES) {
      const clip = published.get(EngineContent.sounds[name]);
      expect(clip, name).toMatchObject({ kind: 'audio', mediaType: 'audio/wav' });
      expect(clip?.bytes, name).toEqual(soundWav(name));
    }
  });

  it('renders short, bounded, click-free mono PCM that is the same every time', () => {
    for (const name of CONTENT_SOUND_NAMES) {
      const wav = soundWav(name);
      expect(wav, name).toEqual(soundWav(name));
      const view = new DataView(wav.buffer);
      expect(String.fromCharCode(...wav.subarray(0, 4)), name).toBe('RIFF');
      expect(view.getUint16(22, true), name).toBe(1);
      expect(view.getUint32(24, true), name).toBe(SOUND_SAMPLE_RATE);
      expect(view.getUint32(40, true), name).toBe(wav.length - 44);
      const frames = (wav.length - 44) / 2;
      expect(frames / SOUND_SAMPLE_RATE, name).toBeLessThanOrEqual(0.5);
      let peak = 0;
      for (let frame = 0; frame < frames; frame++)
        peak = Math.max(peak, Math.abs(view.getInt16(44 + frame * 2, true)));
      // Audible, and leaves headroom for several cues at once.
      expect(peak, name).toBeGreaterThan(3000);
      expect(peak, name).toBeLessThanOrEqual(16384);
      expect(Math.abs(view.getInt16(44, true)), name).toBeLessThan(400);
      expect(Math.abs(view.getInt16(wav.length - 2, true)), name).toBeLessThan(400);
    }
  });

  it('gives the three footsteps different audio', () => {
    expect(soundWav('step-1')).not.toEqual(soundWav('step-2'));
    expect(soundWav('step-2')).not.toEqual(soundWav('step-3'));
  });
});
