import type { World } from '@forgeax/engine-ecs';
import type { AssetHandle, MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { createWaterMaterialAsset } from '../../material-family.js';
import { EcsWaterSurfaceSync, type WaterSurfaceSyncAdapter } from '../water-surface-sync.js';

describe('Split-worker Single-Layer Water custom surface.module templateSources forwarding', () => {
  it('forwards MaterialRenderProjection.sourceTemplate.sources into SLW compilation when shaderRegistry is absent on Render Worker', () => {
    const customModuleId = 'project::custom_tidal_slw_surface';
    const customMarker = 'let _custom_worker_slw_marker = 0.4242;';
    const customSurfaceWgsl = `
fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData {
  ${customMarker}
  var out: SingleLayerWaterSurfaceData;
  out.baseColor = vec3<f32>(0.02, 0.08, 0.12);
  out.metallic = 0.0;
  out.roughness = 0.04;
  out.specular = 0.25;
  out.emissive = vec3<f32>(0.0);
  out.opacity = 0.0;
  out.normalWS = normalize(input.geometricNormalWS);
  out.scattering = vec3<f32>(0.04, 0.12, 0.16);
  out.absorption = vec3<f32>(0.35, 0.09, 0.05);
  out.phaseG = 0.65;
  out.colorScaleBehindWater = vec3<f32>(1.0);
  out.refractionPixelNormalStrength = 1.08;
  out.refractionDepthBias = 0.0;
  out.physicalIor = 1.333;
  out.coverage = 1.0 + _custom_worker_slw_marker * 0.0;
  return out;
}
`;

    const baseLake = createWaterMaterialAsset({ kind: 'lake' });
    const customSlwAsset: MaterialAsset = {
      ...baseLake,
      surface: {
        ...baseLake.surface,
        model: 'single-layer-water',
        module: customModuleId,
      },
      parameters: [],
      values: {},
    };

    const registeredShaders = new Map<string, string>();
    const mockSource = {
      supportsForwardExtras: true,
      registerCustomShader: vi.fn((key: string, code: string) => {
        registeredShaders.set(key, code);
        return { ok: true as const, value: key };
      }),
      ensureMaterial: vi.fn((opts: { readonly key: string }) => ({
        ok: true as const,
        value: opts.key,
      })),
    };

    const adapter = {
      host: { source: mockSource, assets: {} },
      publishedWaterInfo: () => undefined,
      publishedFluidField: () => undefined,
      publishedOceanTextures: () => undefined,
    } as unknown as WaterSurfaceSyncAdapter;

    const sync = new EcsWaterSurfaceSync(adapter);
    const materialGuid = '019fc0e7-7700-7000-8000-000000000777';
    const handle = 17 as AssetHandle;

    let projectionReady = false;
    const workerAssets = {
      shaderRegistry: undefined,
      resolveGuid: (guid: string) =>
        guid === materialGuid ? { ok: true as const, value: handle } : { ok: false as const },
      revision: () => ({ ok: true as const, value: 1 }),
      snapshot: () => ({
        ok: true as const,
        value: {
          read: () => ({ ok: true as const, value: customSlwAsset }),
          dispose: () => {},
        },
      }),
      getMaterialProjection: (h: AssetHandle) =>
        projectionReady && h === handle
          ? {
              ok: true as const,
              value: {
                sourceTemplate: {
                  sources: {
                    project: { [customModuleId]: customSurfaceWgsl },
                  },
                },
              },
            }
          : { ok: false as const },
    };

    const mockWorld = { assets: workerAssets } as unknown as World;
    const syncInternal = sync as unknown as {
      ensureCompiledSlwBaseMaterial: (
        world: World,
        guid: string,
        storedMat: MaterialAsset | undefined,
        storedRev: number,
        storedHandle: number | undefined,
        presetKind: 'lake',
        vertexMode: 'mesh',
        switches: Record<string, boolean>,
        hasFluidVelocity: boolean,
      ) =>
        | {
            readonly programs: {
              readonly forwardWgsl: string;
              readonly deferredCompactWgsl: string;
            };
          }
        | undefined;
    };

    // Frame 0 before projection arrives: safely falls back without poisoning later loaded frames
    const beforeProj = syncInternal.ensureCompiledSlwBaseMaterial(
      mockWorld,
      materialGuid,
      customSlwAsset,
      1,
      handle,
      'lake',
      'mesh',
      {},
      false,
    );
    expect(beforeProj).toBeDefined();
    expect(beforeProj?.programs.forwardWgsl).not.toContain(customMarker);

    // Frame 1 once Render Worker receives sourceTemplate.sources projection: compiles custom module
    projectionReady = true;
    const afterProj = syncInternal.ensureCompiledSlwBaseMaterial(
      mockWorld,
      materialGuid,
      customSlwAsset,
      1,
      handle,
      'lake',
      'mesh',
      {},
      false,
    );
    expect(afterProj).toBeDefined();
    expect(afterProj?.programs.forwardWgsl).toContain(customMarker);
    expect(afterProj?.programs.deferredCompactWgsl).toContain(customMarker);
  });
});
