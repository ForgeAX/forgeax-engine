import { createShaderModuleImmediate, RhiNullAdapter } from '@forgeax/engine-rhi-null';
import { describe, expect, it } from 'vitest';
import {
  createHwrtDirectionalShadow,
  DEFAULT_HWRT_SUN_ANGULAR_RADIUS,
  HWRT_DIRECTIONAL_SHADOW_WGSL,
} from '../../raytracing/hwrt-shadow';
import { planIrradianceField } from '../../raytracing/irradiance-field-plan';
import { createWorldAcceleration } from '../../raytracing/world-acceleration';

describe('HWRT P2 real-time directional direct shadows', () => {
  it('compiles WGSL contract and records trace + bilateral denoise passes on RhiNullDevice', async () => {
    expect(HWRT_DIRECTIONAL_SHADOW_WGSL).toContain('enable wgpu_ray_query;');
    expect(HWRT_DIRECTIONAL_SHADOW_WGSL).toContain('fn hwrtTraceDirectionalShadow(');
    expect(HWRT_DIRECTIONAL_SHADOW_WGSL).toContain('fn hwrtTemporalDirectionalShadow(');
    expect(HWRT_DIRECTIONAL_SHADOW_WGSL).toContain('fn hwrtDenoiseDirectionalShadow(');
    expect(HWRT_DIRECTIONAL_SHADOW_WGSL).toContain('worldRayQueryCandidateCoverage(');

    const adapter = new RhiNullAdapter({
      rayQuery: {
        maxBlasGeometryCount: 4,
        maxBlasPrimitiveCount: 16,
        maxTlasInstanceCount: 16,
        maxAccelerationStructuresPerShaderStage: 1,
      },
    });
    const device = (await adapter.requestDevice()).unwrap();
    const module = createShaderModuleImmediate(device, {
      code: HWRT_DIRECTIONAL_SHADOW_WGSL,
    }).unwrap();
    const owner = createHwrtDirectionalShadow(device, module).unwrap();
    const world = createWorldAcceleration(device, {
      maxInstances: 4,
      maxTriangles: 8,
      maxBlasBuildsPerFrame: 4,
    }).unwrap();
    world
      .set(
        {
          instanceId: 1,
          geometryId: 1,
          mask: 255,
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          surfaceCoverage: 'opaque',
        },
        {
          geometryId: 1,
          positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        },
      )
      .unwrap();

    const depthTex = device
      .createTexture({
        size: { width: 16, height: 16, depthOrArrayLayers: 1 },
        format: 'depth32float',
        usage: 0x4,
      })
      .unwrap();
    const normalTex = device
      .createTexture({
        size: { width: 16, height: 16, depthOrArrayLayers: 1 },
        format: 'rg32uint',
        usage: 0x4,
      })
      .unwrap();
    const depthView = device.createTextureView(depthTex, { dimension: '2d' }).unwrap();
    const normalView = device.createTextureView(normalTex, { dimension: '2d' }).unwrap();
    const baseline = device.createBuffer({ size: 16 * 16 * 12, usage: 0x80 }).unwrap();
    const invViewProj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    const enc1 = device.createCommandEncoder().unwrap();
    world.update(enc1).unwrap();
    const r1 = owner
      .record(enc1, {
        width: 16,
        height: 16,
        invViewProj,
        viewProj: invViewProj,
        toLight: [0, 1, 0],
        frameIndex: 0,
        acceleration: world,
        sceneDepth: depthView,
        normalRoughness: normalView,
        diffuseGiBaseline: baseline,
        options: {
          sunAngularRadius: DEFAULT_HWRT_SUN_ANGULAR_RADIUS,
          samplesPerPixel: 2,
          denoisePasses: 2,
        },
      })
      .unwrap();
    expect(r1.texture).toBeDefined();
    expect(r1.view).toBeDefined();

    // Second frame with same extent & light direction exercises temporal history ping-pong.
    const enc1b = device.createCommandEncoder().unwrap();
    const r1b = owner
      .record(enc1b, {
        width: 16,
        height: 16,
        invViewProj,
        viewProj: invViewProj,
        toLight: [0, 1, 0],
        frameIndex: 1,
        acceleration: world,
        sceneDepth: depthView,
        normalRoughness: normalView,
        diffuseGiBaseline: baseline,
        options: {
          sunAngularRadius: DEFAULT_HWRT_SUN_ANGULAR_RADIUS,
          samplesPerPixel: 1,
          denoisePasses: 2,
        },
      })
      .unwrap();
    expect(r1b.texture).toBeDefined();
    expect(r1b.view).toBeDefined();

    // Resize exercises pooled texture recreation without leaking.
    const enc2 = device.createCommandEncoder().unwrap();
    const r2 = owner
      .record(enc2, {
        width: 32,
        height: 24,
        invViewProj,
        toLight: [0.2, 0.9, 0.1],
        frameIndex: 1,
        acceleration: world,
        sceneDepth: depthView,
        normalRoughness: normalView,
        options: { sunAngularRadius: 0, denoisePasses: 0 },
      })
      .unwrap();
    expect(r2.texture).toBeDefined();

    owner.dispose();
    world.dispose();
    device.destroyBuffer(baseline);
    device.destroyTexture(depthTex);
    device.destroyTexture(normalTex);
  });

  it('validates hardwareRayTracedShadows in planIrradianceField', () => {
    const base = {
      region: {
        grid: {
          origin: [-4, -4, -4] as const,
          dimensions: [33, 33, 33] as const,
          spacing: 0.25,
          maxDistance: 2,
          coverageDistance: 1,
        },
        maxInstances: 64,
        maxFieldBytes: 16 * 1024 * 1024,
      },
      probeSpacing: 1,
      raysPerProbe: 64,
      probeBudget: 32,
      hysteresis: 0.9,
      cards: { resolution: 32, maxCaptureBytes: 8 * 1024 * 1024, budget: 64 },
      resolution: 'half' as const,
      radiosity: true,
    };
    expect(planIrradianceField(base).ok).toBe(true);
    expect(planIrradianceField({ ...base, hardwareRayTracedShadows: false }).ok).toBe(true);
    expect(planIrradianceField({ ...base, hardwareRayTracedShadows: true }).ok).toBe(true);
    expect(
      planIrradianceField({
        ...base,
        hardwareRayTracedShadows: { sunAngularRadius: 0.01, samplesPerPixel: 2, denoisePasses: 2 },
      }).ok,
    ).toBe(true);
    expect(planIrradianceField({ ...base, hardwareRayTracedShadows: 'invalid' as never }).ok).toBe(
      false,
    );
  });
});
