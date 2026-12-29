import { World } from '@forgeax/engine-ecs';
import {
  buildDirectionalLightKernelInput,
  type KernelStandardLightInput,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { Atmosphere, DirectionalLight, Skylight } from '../../../components/index';
import { cloudFrame, volumeLayer } from '../../__tests__/volume.fixture';
import { CloudFrameUniform, captureCloudCamera } from '../../tracing/frame';
import { cloudViewLayout } from '../../tracing/view';
import { extractCloudLighting, extractSkyShDcLuminance } from '../environment';

describe('sky and atmospheric lights', () => {
  it('recovers rotation-invariant SH L0 DC luminance from envSkySh even when zonal L6 makes sh[3] negative', () => {
    // UE 5.9 ReflectionEnvironment.cpp:740-768 packs:
    //   sh[c*4 + 3] = c0*L0 - c3*L6
    //   sh[(3 + c)*4 + 2] = 3*c3*L6
    // A horizon-lit blue-hour sky concentrated along +-Z has positive c3*L6 > c0*L0, making
    // raw sh[3] negative; adding sh[14]/3 cancels -c3*L6 and recovers exact c0*L0.
    const sh = new Float32Array(28);
    const c0L0 = [0.14, 0.22, 0.45] as const;
    const c3L6 = [0.25, 0.3, 0.1] as const;
    for (let ch = 0; ch < 3; ch++) {
      sh[ch * 4 + 3] = (c0L0[ch] as number) - (c3L6[ch] as number);
      sh[(3 + ch) * 4 + 2] = 3 * (c3L6[ch] as number);
    }
    expect(sh[3]).toBeLessThan(0);
    const dc = extractSkyShDcLuminance(sh);
    expect(dc?.[0]).toBeCloseTo(c0L0[0], 6);
    expect(dc?.[1]).toBeCloseTo(c0L0[1], 6);
    expect(dc?.[2]).toBeCloseTo(c0L0[2], 6);
  });

  it('preserves ground, space and scattering inputs through the ECS bridge', () => {
    const world = new World();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.19585958, -0.70228738, -0.68442053],
          intensity: 120000,
          cloudScatteredLuminanceScale: [0.5, 0.6, 1.0],
          castCloudShadows: true,
        },
      })
      .unwrap();
    const direct = (): KernelStandardLightInput =>
      buildDirectionalLightKernelInput(
        1,
        world.get(sun, DirectionalLight).unwrap() as unknown as Record<string, unknown>,
        undefined,
        Number(sun),
      );
    expect(extractCloudLighting(world, [direct()], undefined).sun[0]?.ground).toEqual([
      120000, 120000, 120000,
    ]);
    world.spawn({ component: Atmosphere, data: {} }).unwrap();
    const sky = world
      .spawn({ component: Skylight, data: { cloudAmbientOcclusion: true } })
      .unwrap();
    const input = extractCloudLighting(world, [direct()], undefined);
    expect(input.planetRadiusMeters).toBe(6360000);
    expect(input.atmosphereSamples).toEqual([2, 32, 150]);
    expect(input.sun[0]?.atmosphereShadowLightIndex).toBeUndefined();
    expect(input.sun[0]?.ground.map(Math.fround)).toEqual([
      107560.8046875, 94341.3984375, 75229.28125,
    ]);
    expect(input.sun[0]?.outer).toEqual([120000, 120000, 120000]);
    expect(input.sun[0]?.scattered).toEqual([0.5, Math.fround(0.6), 1]);
    expect(input.sun[0]?.shadow?.resolution).toBe(512);
    expect(input.ambientOcclusion?.extentMeters).toBe(150000);
    world
      .set(sun, DirectionalLight, { atmosphereSunLightIndex: 1, castCloudShadows: false })
      .unwrap();
    world.set(sky, Skylight, { cloudAmbientOcclusion: false }).unwrap();
    const moved = extractCloudLighting(world, [direct()], undefined);
    expect(moved.sun[0]).toBeUndefined();
    expect(moved.sun[1]?.outer).toEqual(input.sun[0]?.outer);
    expect(moved.sun[1]?.shadow).toBeUndefined();
    expect(moved.ambientOcclusion).toBeUndefined();
  });

  it('separates shadow owners and full ray settings from the fast SkyView LUT', () => {
    const world = new World();
    world
      .spawn({
        component: Atmosphere,
        data: {
          rayMarchSampleCountMin: 0,
          rayMarchSampleCountMax: 16,
          rayMarchDistanceToMaxSamplesMeters: 30000,
        },
      })
      .unwrap();
    const entity = world
      .spawn({
        component: DirectionalLight,
        data: {
          atmosphereSunLightIndex: 1,
          castShadow: true,
          castShadowsOnAtmosphere: true,
        },
      })
      .unwrap();
    const directional = buildDirectionalLightKernelInput(
      2,
      world.get(entity, DirectionalLight).unwrap() as unknown as Record<string, unknown>,
      undefined,
      Number(entity),
    );
    const input = extractCloudLighting(world, [directional], undefined);
    expect(input.atmosphereSamples).toEqual([1, 16, 30]);
    expect(input.skyViewSamples).toEqual([4, 32]);
    expect(input.sun[1]?.atmosphereShadowLightIndex).toBe(0);
    expect(input.sun[1]?.opaqueShadow).toBe(false);
  });

  it('never synthesizes an ambient source or a fallback sun', () => {
    const world = new World();
    expect(extractCloudLighting(world, [], undefined).skyRadiance).toEqual([0, 0, 0]);
    expect(extractCloudLighting(world, [], [1, 2, 3]).skyRadiance).toEqual([1, 2, 3]);
    expect(extractCloudLighting(world, [], undefined).sun).toEqual([undefined, undefined]);
  });
});

it('routes late fog to reconstruction modes 0 and 2 and never applies it in a direct view', () => {
  const frame = cloudFrame();
  const camera = captureCloudCamera(frame, new Float32Array(16));
  for (const mode of [0, 1, 2, 3])
    for (const applyFogLate of [true, false]) {
      const layer = volumeLayer({}, { mode, applyFogLate });
      const uniforms = new CloudFrameUniform();
      for (const direct of [false, true]) {
        const layout = cloudViewLayout([1287, 724], layer.rendering, direct);
        uniforms.write(frame, layer, {
          layout,
          camera,
          previous: undefined,
          offset: [0, 0],
          previousSize: undefined,
          noiseFrame: 0,
          forward: false,
          emptySpace: false,
        });
        expect(new Float32Array(uniforms.bytes.buffer)[117]).toBe(
          +(!direct && (mode === 0 || mode === 2) && applyFogLate),
        );
      }
      uniforms.auxiliary(frame, layer, 'capture');
      expect(new Float32Array(uniforms.bytes.buffer)[117]).toBe(0);
    }
});
