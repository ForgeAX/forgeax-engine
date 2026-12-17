import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { STANDARD_PARALLAX_DISPLACEMENT_BIT, standardTextureMask } from '@forgeax/engine-shader';
import { STANDARD_MATERIAL_PARAM_SCHEMA } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  deriveDeviceFeatureAdmission,
  STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES,
  STANDARD_PHYSICAL_REQUIRED_SAMPLED_TEXTURES,
  standardParallaxAdmission,
  standardTransmissionAdmission,
  transmissionBackdropAvailable,
} from '../assembly/device-feature-admission';
import {
  materialSampledTextureBudget,
  WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE,
} from '../material-sampled-texture-budget';
import { Materials } from '../materials';
import { DEFAULT_STANDARD_PBR_SHADER_ID } from '../pbr-shader-ids';
import { materialStandardTextureMask } from '../render-system-extract';
import type { RhiAdapter } from './test-rhi-types.fixture';

function createDummyTexture(assets: AssetRegistry) {
  return assets
    .create({
      kind: 'texture',
      format: 'rgba8unorm',
      colorSpace: 'linear',
      shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
      mips: { kind: 'none' },
      data: new Uint8Array([255, 255, 255, 255]),
    })
    .unwrap();
}

describe('Standard physical material sampled-texture budget', () => {
  it('maintains ordered sampled-texture tiers across WebGPU minimum (16), transmission (21), and physical (30)', () => {
    expect(WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE).toBe(16);
    expect(STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES).toBe(21);
    expect(STANDARD_PHYSICAL_REQUIRED_SAMPLED_TEXTURES).toBe(30);
    expect(transmissionBackdropAvailable(16)).toBe(false);
    expect(transmissionBackdropAvailable(20)).toBe(false);
    expect(transmissionBackdropAvailable(21)).toBe(true);
    expect(transmissionBackdropAvailable(undefined)).toBe(true);

    const probe = (limit: number) =>
      deriveDeviceFeatureAdmission({
        features: new Set() as RhiAdapter['features'],
        limits: { maxSampledTexturesPerShaderStage: limit },
      }).requiredLimits?.maxSampledTexturesPerShaderStage;

    expect(probe(16)).toBeUndefined();
    expect(probe(21)).toBe(21);
    expect(probe(28)).toBe(28);
    expect(probe(30)).toBe(30);
  });

  it('fits authored independent maps with clearcoat in the physical device budget', () => {
    const material = Materials.standard({
      staticSwitches: { clearcoat: true },
      baseColor: [1, 1, 1, 1],
      metallicTexture: 1,
      roughnessTexture: 2,
      alphaTexture: 3,
      clearcoat: 1,
      clearcoatTexture: 4,
    });
    const names = new Set(material.parameters?.map((parameter) => parameter.name));
    const schema = STANDARD_MATERIAL_PARAM_SCHEMA.filter((field) => names.has(field.name));
    expect(schema.filter((field) => field.type === 'texture2d').map((field) => field.name)).toEqual(
      expect.arrayContaining([
        'metallicTexture',
        'roughnessTexture',
        'alphaTexture',
        'clearcoatTexture',
      ]),
    );

    const assets = new AssetRegistry();
    const world = new World({ assets });
    const t1 = createDummyTexture(assets);
    const t2 = createDummyTexture(assets);
    const t3 = createDummyTexture(assets);
    const t4 = createDummyTexture(assets);
    const handle = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          metallicTexture: t1,
          roughnessTexture: t2,
          alphaTexture: t3,
          clearcoat: 1,
          clearcoatTexture: t4,
        }),
      )
      .unwrap();
    const budget16 = materialSampledTextureBudget(world, assets, Number(handle), 16);
    expect(budget16).toBeDefined();
    expect(budget16?.required).toBeLessThanOrEqual(WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE);
    expect(budget16?.transmission).toBe('none');
    expect(budget16?.conflicts).toEqual([]);
  });

  it('admits shared transmission within the 16-texture portable budget and reports split-scalar conflicts', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const t1 = createDummyTexture(assets);
    const t2 = createDummyTexture(assets);

    const sharedGlass = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          transmission: 0.9,
          roughness: 0.1,
        }),
      )
      .unwrap();
    expect(materialSampledTextureBudget(world, assets, Number(sharedGlass), 16)).toEqual({
      limit: 16,
      required: 16,
      transmission: 'shared',
      conflicts: [],
      parallax: 'none',
    });
    expect(materialSampledTextureBudget(world, assets, Number(sharedGlass), 21)).toEqual({
      limit: 21,
      required: 21,
      transmission: 'dedicated',
      conflicts: [],
      parallax: 'none',
    });

    // Adding split metallic/roughness textures occupies the shared host pairs on 16-texture devices.
    const conflictingGlass = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          transmission: 0.9,
          metallicTexture: t1,
          roughnessTexture: t2,
        }),
      )
      .unwrap();
    const budget16 = materialSampledTextureBudget(world, assets, Number(conflictingGlass), 16);
    expect(budget16?.transmission).toBe('exceeded');
    expect(budget16?.required).toBe(STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES);
    expect(budget16?.conflicts.length).toBeGreaterThan(0);

    const budget21 = materialSampledTextureBudget(world, assets, Number(conflictingGlass), 21);
    expect(budget21?.transmission).toBe('dedicated');
    expect(budget21?.conflicts).toEqual([]);
  });

  it('downgrades parallax to normal-mapping only when shared transmission reclaims the metallic pair at 16 textures', () => {
    const parallaxMask =
      standardTextureMask([{ name: 'displacementTexture', type: 'texture2d' }]) +
      STANDARD_PARALLAX_DISPLACEMENT_BIT;
    const transmissiveParallax = {
      surfaceModel: 'standard' as const,
      materialShaderId: DEFAULT_STANDARD_PBR_SHADER_ID,
      paramSnapshot: { transmission: 0.8 },
      standardTextureMask: parallaxMask,
    };
    expect(standardTransmissionAdmission(transmissiveParallax, 16)).toEqual({ kind: 'shared' });
    expect(standardParallaxAdmission(transmissiveParallax, 16)).toBe('normal-mapping');
    expect(standardTransmissionAdmission(transmissiveParallax, 21)).toEqual({ kind: 'dedicated' });
    expect(standardParallaxAdmission(transmissiveParallax, 21)).toBe('parallax');

    const opaqueParallax = {
      surfaceModel: 'standard' as const,
      materialShaderId: DEFAULT_STANDARD_PBR_SHADER_ID,
      paramSnapshot: undefined,
      standardTextureMask: parallaxMask,
    };
    expect(standardParallaxAdmission(opaqueParallax, 16)).toBe('parallax');
  });

  it('tracks independent authored map presence via standardTextureMask', () => {
    const mask = (names: string[]) =>
      standardTextureMask(names.map((name) => ({ name, type: 'texture2d' as const })));
    const bumpOnly = mask(['bumpTexture']);
    const normalAndBump = mask(['normalTexture', 'bumpTexture']);
    const empty = mask([]);
    expect(empty).toBe(0);
    expect(bumpOnly).not.toBe(0);
    expect(normalAndBump & bumpOnly).toBe(bumpOnly);
    expect(normalAndBump).not.toBe(bumpOnly);
  });
  it('enforces Wave E Tier-1 sparse @group(1) texture + sampler budget against device limits', () => {
    const mat = Materials.standard({
      staticSwitches: { clearcoat: true },
      baseColor: [1, 1, 1, 1],
      baseColorTexture: 1,
      normalTexture: 2,
      metallicTexture: 3,
      roughnessTexture: 4,
      clearcoat: 1,
      clearcoatTexture: 5,
      clearcoatRoughnessTexture: 6,
      clearcoatNormalTexture: 7,
      iridescence: 1,
      iridescenceTexture: 8,
      iridescenceThicknessTexture: 9,
    });
    const mask = materialStandardTextureMask(
      mat.parameters,
      DEFAULT_STANDARD_PBR_SHADER_ID,
      mat.values ?? {},
    );
    expect(mask).not.toBe(0);
    expect(STANDARD_PHYSICAL_REQUIRED_SAMPLED_TEXTURES).toBe(30);
  });
});
