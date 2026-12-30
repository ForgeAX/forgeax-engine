import {
  type KernelCullSummary,
  type KernelStandardCameraInput,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  SceneDeltaWriter,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import { ok } from '../errors.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import type {
  BufferId,
  CullId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import {
  KernelStandardSceneRenderer,
  type KernelStandardSceneRenderer as StandardRendererType,
} from '../pipeline/standard-renderer.js';
import { csmShadowPlugin } from '../plugins/csm-shadow.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { hzbPlugin } from '../plugins/hzb.js';

function makeCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): KernelStandardCameraInput {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((60 * Math.PI) / 180, 1, 0.1, 200, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    position: eye,
    view,
    proj,
    viewProj,
    near: 0.1,
    far: 200,
    cullMask: 0xffff_ffff,
  };
}

function translationMatrix(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function createUnitBoxMesh() {
  const corners = [
    [-0.5, -0.5, -0.5],
    [0.5, -0.5, -0.5],
    [0.5, 0.5, -0.5],
    [-0.5, 0.5, -0.5],
    [-0.5, -0.5, 0.5],
    [0.5, -0.5, 0.5],
    [0.5, 0.5, 0.5],
    [-0.5, 0.5, 0.5],
  ] as const;
  const vertices = new Float32Array(corners.length * 12);
  for (let i = 0; i < corners.length; i++) {
    const c = corners[i] as readonly [number, number, number];
    const base = i * 12;
    vertices[base] = c[0];
    vertices[base + 1] = c[1];
    vertices[base + 2] = c[2];
    vertices[base + 4] = 1;
    vertices[base + 8] = 1;
    vertices[base + 11] = 1;
  }
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  return {
    vertices,
    indices,
    boundsMin: [-0.5, -0.5, -0.5] as const,
    boundsMax: [0.5, 0.5, 0.5] as const,
  };
}

function createInstrumented4BglRenderer() {
  let nextTexId = 10;
  let nextBufId = 10;
  let nextSampId = 10;
  let nextShaderId = 10;
  let nextMatId = 10;
  let nextMeshId = 10;
  let nextCullId = 1;
  let submittedFrames = 0;
  const createdTextureLabels: string[] = [];
  const registeredShaderLabels: string[] = [];
  const boundShadowArrays: { csm: number; spot: number; point: number }[] = [];

  const assets = {
    createTexture: (desc?: { readonly label?: string }) => {
      if (desc?.label !== undefined) createdTextureLabels.push(desc.label);
      return ok(nextTexId++ as TextureId);
    },
    destroyTexture: () => ok(undefined),
    writeTexture: () => ok(undefined),
    createBuffer: () => ok(nextBufId++ as BufferId),
    destroyBuffer: () => ok(undefined),
    writeBuffer: () => ok(undefined),
    createSampler: () => ok(nextSampId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: (desc?: { readonly label?: string }) => {
      if (desc?.label !== undefined) registeredShaderLabels.push(desc.label);
      return ok(nextShaderId++ as ShaderProgramId);
    },
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextMatId++ as MaterialId),
    destroyMaterial: () => ok(undefined),
    updateMaterialParams: () => ok(undefined),
    createMesh: () => ok(nextMeshId++ as MeshId),
    destroyMesh: () => ok(undefined),
    setSceneLtcTextures: () => undefined,
    setSceneShadowArrays: (csm: number, spot: number, point: number) => {
      boundShadowArrays.push({ csm, spot, point });
    },
    setScenePlanarReflection: () => undefined,
  };

  const kernel = {
    backendKind: 'webgpu',
    supportsScene4Bgl: () => true,
    supportsCompute: () => true,
    supportsStorageTexture: () => true,
    supportsCubeArrayDepth: () => true,
    supportsDepth32FloatStencil8: () => true,
    supportsRg11b10ufloatRenderable: () => true,
    float16Filterable: () => true,
    beginSceneDelta: () => new SceneDeltaWriter(),
    commitSceneDelta: () => ok(1),
    beginFrame: () => ok(new FrameRecorder()),
    cull: () =>
      ok({
        cullId: nextCullId++ as CullId,
        candidateCount: 1,
        visibleOpaqueCount: 1,
        visibleMaskedCount: 0,
        visibleShadowCasterCount: 1,
        visibleBoundsMin: [-1, -1, -1] as const,
        visibleBoundsMax: [1, 1, 1] as const,
        visibleLights: [],
      } as KernelCullSummary),
    submitFrame: () => {
      submittedFrames += 1;
      return ok({
        frameId: submittedFrames,
        sceneRevision: 1,
        status: 'ready' as const,
        submittedPassCount: 1,
        mergedPassCount: 0,
        submittedDrawCount: 0,
        submittedIndirectCount: 0,
        pendingPipelineCount: 0,
        firstMissingObjectId: 0 as const,
        firstMissingSubmesh: 0,
        poolTextureCount: 0,
        poolAllocations: 0,
        poolReuses: 0,
      });
    },
    assets,
  } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

  const renderer = KernelStandardSceneRenderer.create(kernel, {
    outputFormat: 'bgra8unorm',
    headless: true,
  }).unwrap();
  mountRenderPluginsSync(renderer.slots, [deferredPipelinePlugin, csmShadowPlugin, hzbPlugin]);

  const executedPassesByFrame: string[][] = [];
  const capturedPayloads: KernelStandardPipelineFrame[] = [];
  const compiledGraphPassNames: string[][] = [];

  const internal = renderer as unknown as {
    passes: {
      buildPipelineFramePayload: (...args: unknown[]) => KernelStandardPipelineFrame;
      getTopologyMemoStats: () => { readonly hits: number; readonly misses: number };
      prepareFrameGraph: (...args: unknown[]) => {
        ok: boolean;
        value?: {
          graph: {
            record: (rec: FrameRecorder, frame: KernelStandardPipelineFrame) => void;
            getExecutedPassNames: () => readonly string[];
            inspect: () => { passes: readonly { name: string }[] };
          };
        };
      };
    };
  };

  const origBuildPayload = internal.passes.buildPipelineFramePayload.bind(internal.passes);
  internal.passes.buildPipelineFramePayload = (...args: unknown[]) => {
    const payload = origBuildPayload(...args);
    capturedPayloads.push(payload);
    return payload;
  };

  const origPrepare = internal.passes.prepareFrameGraph.bind(internal.passes);
  const wrappedGraphs = new WeakSet<object>();
  let graphCompileCount = 0;
  internal.passes.prepareFrameGraph = (...args: unknown[]) => {
    const res = origPrepare(...args);
    if (res.ok && res.value !== undefined && !wrappedGraphs.has(res.value.graph)) {
      wrappedGraphs.add(res.value.graph);
      graphCompileCount += 1;
      compiledGraphPassNames.push(res.value.graph.inspect().passes.map((p) => p.name));
      const graph = res.value.graph;
      const origRecord = graph.record.bind(graph);
      graph.record = (rec: FrameRecorder, frame: KernelStandardPipelineFrame) => {
        const ret = origRecord(rec, frame);
        executedPassesByFrame.push([...graph.getExecutedPassNames()]);
        return ret;
      };
    }
    return res;
  };

  return {
    renderer: renderer as StandardRendererType,
    createdTextureLabels,
    registeredShaderLabels,
    boundShadowArrays,
    executedPassesByFrame,
    capturedPayloads,
    compiledGraphPassNames,
    getGraphCompileCount: () => graphCompileCount,
    getMemoStats: () => internal.passes.getTopologyMemoStats(),
  };
}

describe('cold-hitch RenderGraph topology stability', () => {
  it('(1a) skips topology memo miss and graph recompile when adding ordinary PBR materials, while still invalidating on topology-affecting materials', () => {
    const ctx = createInstrumented4BglRenderer();
    try {
      ctx.renderer.ensureMesh({ key: 'box', ...createUnitBoxMesh() }).unwrap();
      ctx.renderer.ensureMaterial({ key: 'pbr-0', baseColor: [0.8, 0.8, 0.8, 1] }).unwrap();

      const cam = makeCamera([0, 0, 5], [0, 0, 0]);
      const frame = () =>
        ctx.renderer
          .renderFrame({
            width: 128,
            height: 128,
            deferredPath: true,
            compactGbuffer: true,
            camera: cam,
            lights: [],
            objects: [
              {
                entityId: 1,
                meshKey: 'box',
                materialKey: 'pbr-0',
                worldMatrix: translationMatrix(0, 0, 0),
              },
            ],
          })
          .unwrap();

      frame();
      expect(ctx.getGraphCompileCount()).toBe(1);
      const missesAfterFrame1 = ctx.getMemoStats().misses;
      const hitsAfterFrame1 = ctx.getMemoStats().hits;

      // Register 8 ordinary PBR materials + update params (advances materialsRevision).
      for (let i = 1; i <= 8; i++) {
        ctx.renderer
          .ensureMaterial({
            key: `pbr-${i}`,
            baseColor: [0.1 * i, 0.5, 0.4, 1],
            roughness: 0.35,
            metallic: 0.1,
          })
          .unwrap();
      }
      ctx.renderer
        .ensureMaterial({
          key: 'pbr-0',
          baseColor: [0.6, 0.7, 0.8, 1],
          roughness: 0.4,
        })
        .unwrap();

      frame();
      expect(ctx.getMemoStats().misses).toBe(missesAfterFrame1);
      expect(ctx.getMemoStats().hits).toBeGreaterThan(hitsAfterFrame1);
      expect(ctx.getGraphCompileCount()).toBe(1);

      // Adding a topology-affecting material (forwardOnlyInDeferred) MUST miss & update topology.
      ctx.renderer
        .ensureMaterial({
          key: 'fwd-only-mat',
          baseColor: [1, 0.2, 0.2, 1],
          forwardOnlyInDeferred: true,
        })
        .unwrap();
      frame();
      expect(ctx.getMemoStats().misses).toBe(missesAfterFrame1 + 1);
      expect(ctx.getGraphCompileCount()).toBe(2);
    } finally {
      ctx.renderer.dispose();
    }
  });

  it('(1b-transparent) transitions Deferred hasTransparent 0 -> 1 -> 0 with 0 graph recompiles and 0 active transparent pass when inactive', () => {
    const ctx = createInstrumented4BglRenderer();
    try {
      ctx.renderer.ensureMesh({ key: 'box', ...createUnitBoxMesh() }).unwrap();
      ctx.renderer.ensureMaterial({ key: 'opaque', baseColor: [0.8, 0.8, 0.8, 1] }).unwrap();

      const cam = makeCamera([0, 0, 5], [0, 0, 0]);
      // Frame 1: opaque-only scene (`hasTransparent === false`).
      ctx.renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();

      expect(ctx.getGraphCompileCount()).toBe(1);
      expect(ctx.capturedPayloads[0]?.hasTransparent).toBe(false);
      expect(ctx.executedPassesByFrame[0]).not.toContain('standard-forward-transparent');
      expect(ctx.executedPassesByFrame[0]).not.toContain(
        'dynamic-gi-transparent-ssr-backdrop-copy',
      );

      // Frame 2: dynamically introduce the first transparent material & object (`0 -> 1`).
      ctx.renderer
        .ensureMaterial({
          key: 'glass',
          baseColor: [0.3, 0.6, 1, 0.4],
          transparent: true,
          queue: 3000,
        })
        .unwrap();
      ctx.renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'glass',
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();

      expect(ctx.getGraphCompileCount()).toBe(1);
      expect(ctx.capturedPayloads[1]?.hasTransparent).toBe(true);
      expect(ctx.executedPassesByFrame[1]).toContain('standard-forward-transparent');

      // Frame 3: remove transparent object (`1 -> 0`) -> skips pass with 0 recompiles.
      ctx.renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();

      expect(ctx.getGraphCompileCount()).toBe(1);
      expect(ctx.capturedPayloads[2]?.hasTransparent).toBe(false);
      expect(ctx.executedPassesByFrame[2]).not.toContain('standard-forward-transparent');
    } finally {
      ctx.renderer.dispose();
    }
  });

  it('(1b-spot) transitions local spotlight 0 -> 1 -> 0 under VSM (csmSlotCount = 0) with 0 graph recompiles, 0 inactive spot shadow passes, and lazy spot array allocation', () => {
    const ctx = createInstrumented4BglRenderer();
    try {
      ctx.renderer.ensureMesh({ key: 'box', ...createUnitBoxMesh() }).unwrap();
      ctx.renderer.ensureMaterial({ key: 'opaque', baseColor: [0.8, 0.8, 0.8, 1] }).unwrap();

      const cam = makeCamera([0, 2, 6], [0, 0, 0]);
      const vsmSun: KernelStandardLightInput = {
        kind: 'directional',
        direction: [-0.4, -1, -0.3],
        color: [1, 0.98, 0.95],
        intensity: 3.0,
        castShadow: true,
      };
      const localSpot: KernelStandardLightInput = {
        kind: 'spot',
        position: [0, 4, 2],
        direction: [0, -1, -0.5],
        color: [1, 0.9, 0.8],
        intensity: 8.0,
        range: 20,
        innerConeCos: Math.cos(0.3),
        outerConeCos: Math.cos(0.6),
        castShadow: true,
      };
      const objects = [
        {
          entityId: 1,
          meshKey: 'box',
          materialKey: 'opaque',
          worldMatrix: translationMatrix(0, 0, 0),
          castShadow: true,
        },
      ];

      // Frame 1: VSM sun only (`csmSlotCount = 0`, `spotShadows.length = 0`).
      ctx.renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          virtualShadowMap: true,
          camera: cam,
          lights: [vsmSun],
          objects,
        })
        .unwrap();

      expect(ctx.getGraphCompileCount()).toBe(1);
      expect(ctx.capturedPayloads[0]?.hasShadowLight).toBe(false);
      expect(ctx.executedPassesByFrame[0]?.some((n) => n.startsWith('standard-shadow-spot-'))).toBe(
        false,
      );
      expect(ctx.executedPassesByFrame[0]?.some((n) => n.startsWith('standard-shadow-csm-'))).toBe(
        false,
      );
      // Zero full-resolution spot shadow array texture allocated while 0 spotlights are active.
      expect(ctx.createdTextureLabels).not.toContain('standard.shadow-spot-array');
      // Built-in rigid shadow shader primed once for VSM/typed-spot PSO warmup.
      expect(ctx.registeredShaderLabels).toContain('standard.default-shadow-caster');
      expect(ctx.registeredShaderLabels).not.toContain('standard.default-shadow-caster-masked');

      // Frame 2: Activate local shadow-casting spotlight (`0 -> 1`) -> 0 graph recompile!
      ctx.renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          virtualShadowMap: true,
          camera: cam,
          lights: [vsmSun, localSpot],
          objects,
        })
        .unwrap();

      expect(ctx.getGraphCompileCount()).toBe(1);
      expect(ctx.capturedPayloads[1]?.hasShadowLight).toBe(true);
      expect(ctx.createdTextureLabels).toContain('standard.shadow-spot-array');
      expect(ctx.boundShadowArrays.some((b) => b.spot > 0)).toBe(true);
      expect(ctx.executedPassesByFrame[1]).toContain('standard-shadow-spot-0');

      // Frame 3: Deactivate spotlight (`1 -> 0`) -> skips pass with 0 graph recompiles.
      ctx.renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          virtualShadowMap: true,
          camera: cam,
          lights: [vsmSun],
          objects,
        })
        .unwrap();

      expect(ctx.getGraphCompileCount()).toBe(1);
      expect(ctx.capturedPayloads[2]?.hasShadowLight).toBe(false);
      expect(ctx.executedPassesByFrame[2]?.some((n) => n.startsWith('standard-shadow-spot-'))).toBe(
        false,
      );
    } finally {
      ctx.renderer.dispose();
    }
  });

  it('(1b-optout) leaves simple Forward scenes without VSM or spotlights free of reserved spot passes and shadow shader registration', () => {
    const ctx = createInstrumented4BglRenderer();
    try {
      ctx.renderer.ensureMesh({ key: 'box', ...createUnitBoxMesh() }).unwrap();
      ctx.renderer.ensureMaterial({ key: 'opaque', baseColor: [0.8, 0.8, 0.8, 1] }).unwrap();

      ctx.renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: false,
          camera: makeCamera([0, 0, 5], [0, 0, 0]),
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();

      expect(ctx.getGraphCompileCount()).toBe(1);
      expect(
        ctx.compiledGraphPassNames[0]?.some((n) => n.startsWith('standard-shadow-spot-')),
      ).toBe(false);
      expect(ctx.registeredShaderLabels).not.toContain('standard.default-shadow-caster');
    } finally {
      ctx.renderer.dispose();
    }
  });
});
