import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import type { KernelSceneSource } from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { ANTIALIAS_FXAA, Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { Lines } from '../../components/lines';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { Materials } from '../../materials';
import { EcsCustomSurfaceSync } from '../ecs-custom-surface-sync';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const REPO_ROOT = resolve(__dirname, '../../../../..');
const RETURN_FLOW_WGSL = readFileSync(
  resolve(REPO_ROOT, 'apps/showcase/tide-gate-09/assets/shaders/return-flow.wgsl'),
  'utf8',
);
const RECORDER_INK_WGSL = readFileSync(
  resolve(REPO_ROOT, 'apps/showcase/tide-gate-09/assets/shaders/recorder-ink.wgsl'),
  'utf8',
);

function createLineListMesh(): MeshAsset {
  const vertices = new Float32Array([-0.8, 0.2, 0.2, 0.8, 0.2, 0.2]);
  return {
    kind: 'mesh',
    vertices,
    attributes: { position: vertices },
    submeshes: [
      {
        topology: 'line-list',
        vertexCount: 2,
        indexOffset: 0,
        indexCount: 0,
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'default' }],
  };
}

function countNonBlackPixels(pixels: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if ((pixels[i] ?? 0) > 4 || (pixels[i + 1] ?? 0) > 4 || (pixels[i + 2] ?? 0) > 4) {
      count += 1;
    }
  }
  return count;
}

describe('Tide Gate GPU validation regressions [dawn-metal-gpu]', () => {
  it('merges points-lines with shadow-lit transparent 4BGL draws and compiles deform_vertex + #ifdef surfaceModules with zero GPU validation errors', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();

    const baseRegistry = new AssetRegistry();
    const syntheticMap = new Map<number, MaterialAsset>();
    const registryWithShaders = new Proxy(baseRegistry, {
      get(target, prop, receiver) {
        if (prop === 'shaderRegistry') {
          return {
            shaderTemplateSources: () => ({
              'tide_gate::return_flow': RETURN_FLOW_WGSL,
              'tide_gate::recorder_ink': RECORDER_INK_WGSL,
            }),
          };
        }
        if (prop === 'getMaterialProjectionForPayload') {
          return (payload: MaterialAsset) => {
            for (const synth of syntheticMap.values()) {
              if (synth === payload) return undefined;
            }
            return target.getMaterialProjectionForPayload(payload);
          };
        }
        if (prop === 'validate' || prop === 'retain' || prop === 'release') {
          return (handle: AssetHandle) =>
            syntheticMap.has(Number(handle))
              ? { ok: true as const, value: undefined, unwrap: () => undefined }
              : (target[prop] as (h: AssetHandle) => unknown)(handle);
        }
        if (prop === 'revision') {
          return (handle: AssetHandle) =>
            syntheticMap.has(Number(handle))
              ? { ok: true as const, value: 1 }
              : target.revision(handle);
        }
        if (prop === 'snapshot') {
          return (handle: AssetHandle) => {
            const synth = syntheticMap.get(Number(handle));
            if (synth !== undefined) {
              return {
                ok: true as const,
                value: {
                  read: () => ({ ok: true as const, value: synth }),
                  dispose: () => {},
                },
              };
            }
            return target.snapshot(handle);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const world = new World({ assets: registryWithShaders });

    try {
      const box = baseRegistry.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const quad = baseRegistry.create(createPrimitiveMesh('quad').unwrap()).unwrap();
      const lineMesh = baseRegistry.create(createLineListMesh()).unwrap();

      const opaqueMat = baseRegistry
        .create(
          Materials.standard({
            baseColor: [0.3, 0.35, 0.4, 1],
            roughness: 0.6,
          }),
        )
        .unwrap();
      const lineMat = baseRegistry.create(Materials.unlit([1.0, 0.2, 0.1, 1.0])).unwrap();
      const returnFlowMat = 991001 as unknown as AssetHandle;
      syntheticMap.set(
        Number(returnFlowMat),
        Materials.standard({
          surfaceModule: 'tide_gate::return_flow',
          parameters: [{ name: 'alphaMode', type: 'f32', default: 2 }],
          values: { alphaMode: 2 },
          queue: 3000,
          renderState: {
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            },
            depthWriteEnabled: false,
            cullMode: 'none',
          },
        }) as unknown as MaterialAsset,
      );
      const recorderInkMat = 991002 as unknown as AssetHandle;
      syntheticMap.set(
        Number(recorderInkMat),
        Materials.standard({
          surfaceModule: 'tide_gate::recorder_ink',
          alphaMode: 'mask',
          alphaCutoff: 0.5,
          parameters: [{ name: 'nibTangent', type: 'vec4<f32>' }],
          values: { nibTangent: [0, 0, 1, 0] },
        }) as unknown as MaterialAsset,
      );

      // Shadow-casting sun populates `frame.shadowBindSet` (binding 0 = shadowDepth), which
      // standard-forward-transparent passes into the merged `points-lines` render pass.
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.3, -0.8, -0.5]),
            color: new Float32Array([1, 0.98, 0.95]),
            intensity: 2.5,
            castShadow: true,
            cascadeCount: 1,
            mapSize: 256,
            shadowDistance: 12,
          },
        })
        .unwrap();

      // Opaque floor + recorder-ink surface (#ifdef SURFACE_COVERAGE_DEFERRED).
      world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, -1.2, 0], quat: [0, 0, 0, 1], scale: [4, 0.2, 4] },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [opaqueMat] } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: [-0.7, 0, 0], quat: [0, 0, 0, 1], scale: [0.9, 0.9, 1] },
          },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [recorderInkMat] } },
        )
        .unwrap();

      // Points-lines pass (1x color+depth in after-opaque).
      world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          { component: MeshFilter, data: { assetHandle: lineMesh } },
          { component: MeshRenderer, data: { materials: [lineMat] } },
          { component: Lines, data: { width: 6 } },
        )
        .unwrap();

      // Transparent return-flow surface (deform_vertex + SurfaceVertexInput), immediately merged
      // onto the `points-lines` render pass on 1x FXAA.
      world
        .spawn(
          {
            component: Transform,
            data: { pos: [0.6, 0, 0.1], quat: [0, 0, 0, 1], scale: [0.9, 0.9, 1] },
          },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [returnFlowMat] } },
        )
        .unwrap();

      world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 0, 3.2], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, near: 0.1, far: 30 }),
              antialias: ANTIALIAS_FXAA,
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();

      const submit1 = host.renderWorld(world, {
        width: 128,
        height: 128,
        readbackTicketId: 9101,
        dt: 0.016,
      });
      expect(submit1.ok).toBe(true);
      const executedPasses = host.getExecutedPassNames();
      expect(executedPasses).toContain('points-lines');
      expect(executedPasses).toContain('standard-forward-transparent');
      if (submit1.ok) {
        // Proves `points-lines` (custom layout) and `standard-forward-transparent` (4BGL with
        // shadowBindSet) actually merged into one render pass, exercising the exact CI failure path.
        expect(
          submit1.value.mergedPassCount,
          `executedPasses=${JSON.stringify(executedPasses)}`,
        ).toBeGreaterThanOrEqual(1);
      }
      const frame = (await host.readbackTicket(9101)).unwrap();
      expect(countNonBlackPixels(frame.pixels)).toBeGreaterThan(200);

      // Second frame exercises frameTime update for deform_vertex + steady-state merged pass replay.
      const submit2 = host.renderWorld(world, {
        width: 128,
        height: 128,
        readbackTicketId: 9102,
        dt: 0.25,
      });
      expect(submit2.ok).toBe(true);
      if (submit2.ok) {
        expect(submit2.value.mergedPassCount).toBeGreaterThanOrEqual(1);
      }
      const frame2 = (await host.readbackTicket(9102)).unwrap();
      expect(countNonBlackPixels(frame2.pixels)).toBeGreaterThan(200);

      const gpuError = await native.popErrorScope();
      expect(gpuError).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('wires SurfaceVertexInput/deform_vertex and resolves #ifdef SURFACE_COVERAGE_DEFERRED in EcsCustomSurfaceSync', () => {
    const registered = new Map<string, string>();
    const fakeSource = {
      registerCustomShader(key: string, wgsl: string) {
        registered.set(key, wgsl);
        return { ok: true as const, value: 1 };
      },
      getCustomShaderCode(key: string) {
        return registered.get(key);
      },
    } as unknown as KernelSceneSource;
    const shaderRegistry = {
      shaderTemplateSources: () => ({
        'tide_gate::return_flow': RETURN_FLOW_WGSL,
        'tide_gate::recorder_ink': RECORDER_INK_WGSL,
      }),
    };
    const sync = new EcsCustomSurfaceSync();

    const flowRes = sync.resolve(
      fakeSource,
      Materials.standard({
        surfaceModule: 'tide_gate::return_flow',
        alphaMode: 'blend',
        parameters: [],
        values: {},
      }) as unknown as MaterialAsset,
      shaderRegistry,
    );
    expect(flowRes?.compiledWgsl).toContain('struct SurfaceVertexInput');
    expect(flowRes?.compiledWgsl).toContain('struct SurfaceVertex');
    expect(flowRes?.compiledWgsl).toContain('fn surfaceVertex(');
    expect(flowRes?.compiledWgsl).toContain('let _fx_vs_out = deform_vertex(_fx_vs_in);');
    expect(flowRes?.compiledWgsl).not.toMatch(/^\s*#/m);

    const inkRasterRes = sync.resolve(
      fakeSource,
      Materials.standard({
        surfaceModule: 'tide_gate::recorder_ink',
        alphaMode: 'mask',
        parameters: [{ name: 'nibTangent', type: 'vec4<f32>' }],
        values: { nibTangent: [0, 0, 1, 0] },
      }) as unknown as MaterialAsset,
      shaderRegistry,
    );
    expect(inkRasterRes?.compiledWgsl).toContain('if(beyondNib){discard;}');
    expect(inkRasterRes?.compiledWgsl).not.toContain('SURFACE_COVERAGE_DEFERRED');
    expect(inkRasterRes?.compiledWgsl).not.toMatch(/^\s*#/m);

    const inkDeferredMat = Materials.standard({
      surfaceModule: 'tide_gate::recorder_ink',
      alphaMode: 'mask',
      parameters: [{ name: 'nibTangent', type: 'vec4<f32>' }],
      values: { nibTangent: [0, 0, 1, 0] },
    }) as unknown as {
      passes: [{ program: { defines?: Record<string, unknown> } }];
    };
    inkDeferredMat.passes[0].program.defines = { SURFACE_COVERAGE_DEFERRED: true };
    const inkDeferredRes = sync.resolve(
      fakeSource,
      inkDeferredMat as unknown as MaterialAsset,
      shaderRegistry,
    );
    expect(inkDeferredRes?.compiledWgsl).toContain('let coverage=select(1.,0.,beyondNib);');
    expect(inkDeferredRes?.compiledWgsl).not.toContain('if(beyondNib){discard;}');
    expect(inkDeferredRes?.compiledWgsl).not.toMatch(/^\s*#/m);

    const compactCaptured = new Map<string, string>();
    const compactSource = {
      ...fakeSource,
      supportsForwardExtras: false,
      registerCustomShader(key: string, wgsl: string) {
        compactCaptured.set(key, wgsl);
        return { ok: true as const, value: 1 };
      },
    };
    const compactSync = new EcsCustomSurfaceSync();
    const compactRes = compactSync.resolve(
      compactSource,
      Materials.standard({
        surfaceModule: 'tide_gate::recorder_ink',
        alphaMode: 'mask',
        parameters: [{ name: 'nibTangent', type: 'vec4<f32>' }],
        values: { nibTangent: [0, 0, 1, 0] },
      }) as unknown as MaterialAsset,
      shaderRegistry,
    );
    expect(compactRes?.compiledWgsl).toBeDefined();
    expect(compactRes?.compiledWgsl).not.toContain('@group(2) @binding(18)');
    expect(compactRes?.compiledWgsl).not.toContain('@group(2) @binding(21)');
    expect([...compactCaptured.values()][0]).not.toContain('@group(2) @binding(18)');
    expect([...compactCaptured.values()][0]).not.toContain('@group(2) @binding(21)');
  });
});
