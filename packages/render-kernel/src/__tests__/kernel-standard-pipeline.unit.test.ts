import { TONEMAP_SHADER_MODE } from '@forgeax/engine-shader';
import {
  forwardLightVariant,
  forwardShadowFilter,
  type KernelStandardMaterialInput,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import {
  createNativeRenderKernel,
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
  NativeRenderKernel,
} from '../desktop/index.js';
import type { BindingSetId } from '../handles.js';
import {
  compileKernelRenderPipeline,
  createKernelStandardPipeline,
  createPipelineTargets,
  type KernelRenderFeature,
  type KernelRenderPipeline,
  type KernelStandardFrameInput,
  type KernelStandardPipelineFrame,
  KernelStandardSceneRenderer,
  kernelErr,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  mountRenderPluginsSync,
  ok,
  packKernelMeshVertices,
} from '../index.js';
import { buildKernel4BglCustomSurfaceProgram } from '../pipeline/shaders.js';
import {
  computeShadowAtlasLayout,
  resolveEffectiveShadowTileDim,
} from '../pipeline/standard-renderer-resources.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { hzbPlugin } from '../plugins/hzb.js';
import { physicalMaterialExtensionsPlugin } from '../plugins/physical-material-extensions.js';
import type { WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

it('keys the directional-only path on the complete view light list and preserves filter bits', () => {
  const sun = { id: 7, kind: 'directional', intensity: 1, color: [1, 1, 1] } as const;
  const spot = { ...sun, id: 8, kind: 'spot' } as const;
  const lights = [sun, spot];
  expect(forwardLightVariant(undefined, 6)).toBe(6);
  expect(forwardLightVariant([], 6)).toBe(6);
  expect(forwardLightVariant([spot], 6)).toBe(6);
  expect(forwardLightVariant([sun, { ...sun, id: 12 }], 6)).toBe(6);
  expect(forwardLightVariant(lights, 6)).toBe(6);
  lights.pop();
  expect(forwardLightVariant(lights, 6)).toBe(14);
  expect(forwardLightVariant([{ ...sun, intensity: 0, lightingChannels: 2 }], 4)).toBe(12);
  expect(forwardLightVariant(lights, 0)).toBe(8);
  lights.push(spot);
  expect(forwardLightVariant(lights, 6)).toBe(6);
});

it('selects light paths from the admitted spans without specializing on exact counts', () => {
  const sun = { id: 1, kind: 'directional', intensity: 1, color: [1, 1, 1] } as const;
  const point = { ...sun, id: 2, kind: 'point' } as const;
  const view = [point, sun];
  const mixed = { directionalCount: 1, admittedLocalLights: 1 };
  const directions = { directionalCount: 2, admittedLocalLights: 0 };
  expect(forwardLightVariant(view, 6, mixed)).toBe(22);
  expect(forwardLightVariant([sun, point, point], 6, { ...mixed, admittedLocalLights: 2 })).toBe(
    22,
  );
  expect(forwardLightVariant([point], 6, { ...mixed, directionalCount: 0 })).toBe(22);
  expect(forwardLightVariant([sun, sun], 6, directions)).toBe(38);
  expect(forwardLightVariant([sun, sun, point], 6, { ...mixed, directionalCount: 2 })).toBe(6);
  // A local budget of zero leaves the sun at index 1. Row-zero access would read the point.
  expect(forwardLightVariant(view, 6, { ...mixed, admittedLocalLights: 0 })).toBe(38);
  expect(forwardLightVariant([sun], 6, { ...mixed, admittedLocalLights: 0 })).toBe(14);
  expect(forwardLightVariant(undefined, 6, directions)).toBe(6);
  // Eight receivers plus the dynamic fallback in each light family, within the six-bit PSO key.
  const keys = new Set<number>();
  for (let filter = 0; filter <= 8; filter++) {
    keys.add(forwardLightVariant([sun, sun, point], filter, { ...mixed, directionalCount: 2 }));
    keys.add(forwardLightVariant([sun], filter));
    keys.add(forwardLightVariant(view, filter, mixed));
    keys.add(forwardLightVariant([sun, sun], filter, directions));
  }
  expect(keys.size).toBe(36);
  const absent = { ssrHistoryReadId: 0 } as const;
  const deferred = { ...absent, deferredSsrConfig: { enabled: true } };
  const history = { ssrHistoryReadId: 1 as KernelStandardPipelineFrame['ssrHistoryReadId'] };
  expect(forwardLightVariant([sun], 8, mixed)).toBe(49);
  expect(forwardLightVariant([sun], 8, mixed, absent)).toBe(57);
  expect(forwardLightVariant([sun], 8, mixed, history)).toBe(49);
  expect(forwardLightVariant([sun], 8, mixed, deferred)).toBe(49);
  expect(forwardLightVariant([sun], 6, mixed, absent)).toBe(14);
  keys.add(forwardLightVariant([sun, sun, point], 8, { ...mixed, directionalCount: 2 }, absent));
  keys.add(forwardLightVariant([sun], 8, mixed, absent));
  keys.add(forwardLightVariant(view, 8, mixed, absent));
  keys.add(forwardLightVariant([sun, sun], 8, directions, absent));
  expect(keys.size).toBe(40);
  const empty = {
    ...absent,
    hasSceneReflectionBindings: false,
    planarReflectionTextureId: 0,
    planarReflectionUniformBufferId: 0,
  } as const;
  const primary = forwardLightVariant([sun], 8, mixed, empty);
  expect(primary).not.toBe(57);
  for (const frame of [
    { ...empty, hasSceneReflectionBindings: true },
    { ...empty, hasSceneReflectionBindings: undefined },
    {
      ...empty,
      planarReflectionTextureId: 1 as KernelStandardPipelineFrame['planarReflectionTextureId'],
    },
    {
      ...empty,
      planarReflectionUniformBufferId:
        1 as KernelStandardPipelineFrame['planarReflectionUniformBufferId'],
    },
    { ...empty, planarReflectionTextureId: undefined },
  ]) {
    expect(forwardLightVariant([sun], 8, mixed, frame)).toBe(57);
  }
  expect(forwardLightVariant([sun], 8, mixed, { ...empty, ...history })).toBe(49);
  expect(forwardLightVariant([sun], 8, mixed, { ...empty, ...deferred })).toBe(49);
  expect(forwardLightVariant([sun], 8, mixed, empty)).toBe(primary);
  expect(forwardLightVariant([sun], 6, mixed, empty)).toBe(14);
  keys.add(forwardLightVariant([sun, sun, point], 8, { ...mixed, directionalCount: 2 }, empty));
  keys.add(primary);
  keys.add(forwardLightVariant(view, 8, mixed, empty));
  keys.add(forwardLightVariant([sun, sun], 8, directions, empty));
  expect(keys.size).toBe(44);
  expect(Math.max(...keys)).toBeLessThan(64);
  const simple = { ...empty, simpleMobileView: true };
  expect(forwardLightVariant([sun], 8, mixed, simple)).toBe(primary | 64);
  expect(forwardLightVariant([sun], 8, mixed, empty)).toBe(primary);
  expect(forwardLightVariant([sun], 6, mixed, simple)).toBe(14);
  expect(forwardLightVariant([sun, point], 8, mixed, simple)).toBe(
    forwardLightVariant([sun, point], 8, mixed, empty),
  );
});

it('selects only distinct forward shadow receiver programs for each backend', () => {
  const select = (code: number, scene: boolean) =>
    forwardShadowFilter(
      { id: 1, kind: 'directional', color: [1, 1, 1], intensity: 1, shadowFilter: code },
      scene,
    );
  expect(select(8, true)).toBe(8);
  expect(select(8, false)).toBe(8);
  const codes = [0, 1, 2, 3, 4, 5, 6, 7, 15];
  expect(forwardShadowFilter(undefined, true)).toBe(6);
  expect(forwardShadowFilter(undefined, false)).toBe(6);
  expect(codes.map((code) => select(code, true))).toEqual([6, 1, 2, 3, 4, 5, 6, 7, 0]);
  expect(codes.map((code) => select(code, false))).toEqual([6, 1, 6, 6, 4, 5, 6, 6, 6]);
});

function makeBoxGeometry(
  halfX: number,
  halfY: number,
  halfZ: number,
): {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array;
} {
  const faces: readonly {
    readonly n: readonly [number, number, number];
    readonly c: readonly (readonly [number, number, number])[];
  }[] = [
    {
      n: [0, 0, 1],
      c: [
        [-halfX, -halfY, halfZ],
        [halfX, -halfY, halfZ],
        [halfX, halfY, halfZ],
        [-halfX, halfY, halfZ],
      ],
    },
    {
      n: [0, 0, -1],
      c: [
        [halfX, -halfY, -halfZ],
        [-halfX, -halfY, -halfZ],
        [-halfX, halfY, -halfZ],
        [halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, 1, 0],
      c: [
        [-halfX, halfY, halfZ],
        [halfX, halfY, halfZ],
        [halfX, halfY, -halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, -1, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, -halfY, halfZ],
        [-halfX, -halfY, halfZ],
      ],
    },
    {
      n: [1, 0, 0],
      c: [
        [halfX, -halfY, halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, halfY, -halfZ],
        [halfX, halfY, halfZ],
      ],
    },
    {
      n: [-1, 0, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [-halfX, -halfY, halfZ],
        [-halfX, halfY, halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
  ];
  const pos: number[] = [];
  const norm: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    if (face === undefined) continue;
    const base = f * 4;
    for (const p of face.c) {
      pos.push(p[0], p[1], p[2]);
      norm.push(face.n[0], face.n[1], face.n[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return {
    vertices: packKernelMeshVertices(pos, norm, uvs),
    indices: new Uint16Array(idx),
  };
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

const POST_TINT_WGSL = /* wgsl */ `
struct TintUniform { factor: vec4<f32> };
@group(0) @binding(0) var t_in: texture_2d<f32>;
@group(0) @binding(1) var s_in: sampler;
@group(0) @binding(2) var<uniform> u_tint: TintUniform;
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut; o.pos = vec4<f32>(p[idx], 0.0, 1.0); o.uv = uv[idx]; return o;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(t_in, s_in, in.uv);
  return vec4<f32>(saturate(c.rgb * u_tint.factor.rgb + vec3<f32>(u_tint.factor.a)), 1.0);
}
`;

describe('KernelStandardPipeline & KernelRenderGraph composition', () => {
  it.skipIf(!isNativeRenderKernelAvailable())(
    'releases built-ins after failed and successful construction on a borrowed kernel',
    () => {
      const kernel = createNativeRenderKernel({ headless: true }).unwrap();
      const assets = kernel.assets;
      const register = assets.registerShaderProgram.bind(assets);
      const createTex = assets.createTexture.bind(assets);
      const createSmp = assets.createSampler.bind(assets);
      const programs: number[] = [];
      const textures: number[] = [];
      const samplers: number[] = [];
      const destroyShader = vi.spyOn(assets, 'destroyShaderProgram');
      const destroyTexture = vi.spyOn(assets, 'destroyTexture');
      const destroySampler = vi.spyOn(assets, 'destroySampler');
      vi.spyOn(assets, 'createTexture').mockImplementation((desc, bytes) => {
        const res = createTex(desc, bytes);
        if (res.ok) textures.push(res.value);
        return res;
      });
      vi.spyOn(assets, 'createSampler').mockImplementation((desc) => {
        const res = createSmp(desc);
        if (res.ok) samplers.push(res.value);
        return res;
      });
      let rejecting = true;
      vi.spyOn(assets, 'registerShaderProgram').mockImplementation((desc) => {
        if (rejecting && desc.label === 'standard.tonemap-output')
          return kernelErr(
            'kernel-budget-exceeded',
            'test.builtins',
            'available program',
            'retry creation',
          );
        const result = register(desc);
        if (result.ok) programs.push(result.value);
        return result;
      });
      try {
        for (const fail of [true, false]) {
          rejecting = fail;
          const result = KernelStandardSceneRenderer.create(kernel, { headless: true });
          expect(result.ok).toBe(!fail);
          if (result.ok) result.value.dispose();
          else expect(result.error.code).toBe('kernel-budget-exceeded');
          expect(programs.length).toBeGreaterThan(1);
          expect(destroyShader.mock.calls.map(([id]) => id).sort()).toEqual(programs.sort());
          expect(destroyTexture.mock.calls.map(([id]) => id).sort()).toEqual(textures.sort());
          expect(destroySampler.mock.calls.map(([id]) => id).sort()).toEqual(samplers.sort());
          programs.length = 0;
          textures.length = 0;
          samplers.length = 0;
          destroyShader.mockClear();
          destroyTexture.mockClear();
          destroySampler.mockClear();
        }
      } finally {
        kernel.dispose();
      }
    },
  );

  it.skipIf(!isNativeRenderKernelAvailable())(
    'publishes retained tint edits across row removal and retries rejected object bytes',
    async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = KernelStandardSceneRenderer.create(kernel, { headless: true }).unwrap();
      const vertices = packKernelMeshVertices(
        [-1, -1, 0, 1, -1, 0, 0, 1, 0],
        [0, 0, 1, 0, 0, 1, 0, 0, 1],
      );
      const tint: [number, number, number, number] = [0.8, 0.1, 0.1, 1];
      const visible = {
        entityId: 68,
        meshKey: 1,
        materialKey: 1,
        worldMatrix: translationMat4(0, 0, 0),
        tint,
      };
      const objects = Array.from({ length: 67 }, (_, i) => ({
        entityId: i + 1,
        meshKey: 1,
        materialKey: 1,
        worldMatrix: translationMat4(10 + i, 0, 0),
      }));
      objects.push(visible);
      const frame = {
        width: 32,
        height: 32,
        camera: {
          viewProj: translationMat4(0, 0, 0),
          position: [0, 0, 2] as const,
          tonemap: 'none' as const,
        },
        lights: [],
        objects,
      };
      const sample = async (ticket: number) => {
        renderer.renderFrame({ ...frame, readbackTicketId: ticket }).unwrap();
        const { pixels } = (await renderer.readbackTicket(ticket)).unwrap();
        return [...pixels.subarray((16 * 32 + 16) * 4, (16 * 32 + 16) * 4 + 3)];
      };
      try {
        renderer.ensureMesh({ key: 1, vertices, indices: new Uint16Array([0, 1, 2]) }).unwrap();
        renderer
          .ensureMaterial({ key: 1, baseColor: [1, 1, 1, 1], unlit: true, doubleSided: true })
          .unwrap();
        const red = await sample(1);
        expect(red[0] as number).toBeGreaterThan((red[1] as number) + 80);
        objects.splice(0, 65);
        tint[0] = 0.1;
        tint[1] = 0.8;
        const green = await sample(2);
        expect(green[1] as number).toBeGreaterThan((green[0] as number) + 80);

        const acceptedRevision = renderer.stats().sceneRevision;
        const commit = kernel.commitSceneDelta.bind(kernel);
        let rejected: Uint8Array | undefined;
        const spy = vi
          .spyOn(kernel, 'commitSceneDelta')
          .mockImplementationOnce((writer) => {
            rejected = writer.finish().slice();
            return kernelErr('kernel-budget-exceeded', 'test', 'accepted object delta', 'retry');
          })
          .mockImplementationOnce((writer) => {
            expect(writer.finish()).toEqual(rejected);
            return commit(writer);
          });
        visible.worldMatrix[12] = 0.05;
        expect(renderer.renderFrame(frame).ok).toBe(false);
        expect(renderer.stats().sceneRevision).toBe(acceptedRevision);
        kernel.beginSceneDelta().reset(3, 100, 0, 0).setLights([]);
        tint[1] = 0.1;
        tint[2] = 0.8;
        const blue = await sample(3);
        expect(blue[2] as number).toBeGreaterThan((blue[1] as number) + 80);
        expect(spy).toHaveBeenCalledTimes(3);
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    },
  );

  it('orders stage features topologically by dependencies and rejects dependency cycles', () => {
    const order: string[] = [];
    const makeFeat = (
      name: string,
      dependencies?: readonly string[],
    ): KernelRenderFeature<Record<string, never>> => ({
      name,
      stage: 'post',
      ...(dependencies === undefined ? {} : { dependencies }),
      install(builder, targets) {
        order.push(name);
        const out = builder.createTexture(`${name}.out`, { format: 'rgba8unorm' });
        if (!out.ok) return out;
        const src = targets.currentColor ?? targets.sceneColor;
        const r = builder.addCopyTexturePass(`${name}.copy`, {
          source: src,
          destination: out.value,
        });
        if (!r.ok) return r;
        targets.setCurrentColor?.(out.value);
        return r;
      },
    });

    const pipe: KernelRenderPipeline<Record<string, never>> = {
      name: 'dep-test',
      build(builder, features) {
        const sc = builder.createTexture('sc', { format: 'rgba8unorm' }).unwrap();
        const out = builder.importSurface('out', { format: 'rgba8unorm' }).unwrap();
        builder
          .addRasterPass('seed', {
            colorAttachments: [{ target: sc, loadOp: 'clear', storeOp: 'store' }],
            encode() {},
          })
          .unwrap();
        const targets = createPipelineTargets({ sceneColor: sc, outputTarget: out });
        return builder.installFeatures('post', features, targets);
      },
    };

    const okRes = compileKernelRenderPipeline(
      pipe,
      [makeFeat('second', ['first']), makeFeat('first')],
      { surfaceSize: { width: 32, height: 32 } },
    );
    expect(okRes.ok).toBe(true);
    expect(order).toEqual(['first', 'second']);

    const cycRes = compileKernelRenderPipeline(pipe, [makeFeat('a', ['b']), makeFeat('b', ['a'])], {
      surfaceSize: { width: 32, height: 32 },
    });
    expect(cycRes.ok).toBe(false);
    if (!cycRes.ok) expect(cycRes.error.code).toBe('kernel-pass-resource-conflict');
  });

  it.skipIf(!isNativeRenderKernelAvailable())(
    'renders identical 3D PBR + Shadow + Bloom + Multi-Curve Tonemap + FXAA + Chained Features on Native wgpu and Dawn WebGPU (4-BGL + RHI Debug)',
    async () => {
      const W = 96;
      const H = 96;
      const proj = kernelMat4Perspective(
        (50 * Math.PI) / 180,
        W / H,
        0.1,
        100,
        new Float32Array(16),
      );
      const view = kernelMat4LookAt([0, 3.2, 6.2], [0, 0.4, 0], [0, 1, 0], new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      const box = makeBoxGeometry(0.9, 0.9, 0.9);
      const ground = makeBoxGeometry(6, 0.1, 6);
      const panel = makeBoxGeometry(0.7, 0.7, 0.05);

      const buildSceneFrame = (
        tonemap: 'aces' | 'agx',
        ticketId: number,
        tintBias = 0.0,
      ): KernelStandardFrameInput => ({
        width: W,
        height: H,
        camera: {
          viewProj,
          position: [0, 3.2, 6.2],
          clearColor: [0.04, 0.05, 0.08, 1],
          exposure: 1.15,
          tonemap,
          bloom: { enabled: true, threshold: 0.85, intensity: 0.45 },
          fxaa: true,
        },
        skybox: {
          zenithColor: [0.12, 0.24, 0.55],
          horizonColor: [0.65, 0.75, 0.88],
          groundColor: [0.12, 0.1, 0.09],
          intensity: 1.0,
        },
        skylight: { skyColor: [0.5, 0.6, 0.8], groundColor: [0.2, 0.18, 0.15], intensity: 0.4 },
        fog: { mode: 'linear', color: [0.5, 0.6, 0.7], near: 12, far: 45, maxOpacity: 0.4 },
        lights: [
          {
            id: 1,
            kind: 'directional',
            direction: [-0.45, -1.0, -0.35],
            color: [1.0, 0.96, 0.9],
            intensity: 3.2,
            castShadow: true,
            cascadeCount: 2,
            shadowDistance: 16,
          },
          {
            id: 2,
            kind: 'point',
            position: [2.2, 1.5, 1.8],
            color: [0.3, 0.7, 1.0],
            intensity: 6.0,
            range: 12,
          },
        ],
        objects: [
          {
            entityId: 1,
            meshKey: 'ground',
            materialKey: 'mat-ground',
            worldMatrix: translationMat4(0, -0.5, 0),
          },
          {
            entityId: 2,
            meshKey: 'box',
            materialKey: 'mat-red',
            worldMatrix: translationMat4(-0.6, 0.45, 0),
          },
          {
            entityId: 3,
            meshKey: 'box',
            materialKey: 'mat-emissive',
            worldMatrix: translationMat4(1.4, 0.45, -0.4),
          },
          {
            entityId: 4,
            meshKey: 'panel',
            materialKey: 'mat-glass',
            worldMatrix: translationMat4(-0.2, 0.7, 1.6),
            castShadow: false,
          },
        ],
        readbackTicketId: ticketId,
        userData: { tintBias },
      });

      const registerAssetsAndFeatures = (
        renderer: KernelStandardSceneRenderer,
        assets: NonNullable<typeof renderer.kernel.assets>,
      ) => {
        renderer
          .ensureMesh({ key: 'ground', vertices: ground.vertices, indices: ground.indices })
          .unwrap();
        renderer.ensureMesh({ key: 'box', vertices: box.vertices, indices: box.indices }).unwrap();
        renderer
          .ensureMesh({ key: 'panel', vertices: panel.vertices, indices: panel.indices })
          .unwrap();
        renderer
          .ensureMaterial({ key: 'mat-ground', baseColor: [0.65, 0.65, 0.62, 1], roughness: 0.85 })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mat-red',
            baseColor: [0.85, 0.18, 0.14, 1],
            roughness: 0.35,
            metallic: 0.15,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mat-emissive',
            baseColor: [1, 0.9, 0.5, 1],
            emissive: [3.2, 2.2, 0.6],
            roughness: 0.2,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'mat-glass',
            baseColor: [0.2, 0.6, 1.0, 0.45],
            transparent: true,
            doubleSided: true,
          })
          .unwrap();

        const postShader = assets
          .registerShaderProgram({
            code: POST_TINT_WGSL,
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_main',
            layoutFamilyId: 0,
            colorFormats: ['rgba8unorm'],
            label: 'test.post-tint',
          })
          .unwrap();

        // Chained user features in 'post' stage exercising topological dependencies + currentColor ping-pong!
        const featWarm: KernelRenderFeature<KernelStandardPipelineFrame> = {
          name: 'user-warm-grade',
          stage: 'post',
          install(builder, targets) {
            const src = targets.currentColor ?? targets.sceneColor;
            const dst = builder.createTexture('user-warm-out', { format: 'rgba8unorm' });
            if (!dst.ok) return dst;
            let bg = 0;
            const passRes = builder.addRasterPass('user-warm-pass', {
              reads: [src],
              colorAttachments: [{ target: dst.value, loadOp: 'clear', storeOp: 'store' }],
              prepare(frame, res) {
                const u = res.writeUniform(new Float32Array([1.05, 0.98, 0.92, 0.0]));
                const b = res.beginBindingSet();
                res.bindTexture(b, 0, src);
                b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
                bg = b.finish();
              },
              encode(pass) {
                pass.drawFullscreen(postShader, bg as BindingSetId);
              },
            });
            if (!passRes.ok) return passRes;
            targets.setCurrentColor?.(dst.value);
            return passRes;
          },
        };
        const featLift: KernelRenderFeature<KernelStandardPipelineFrame> = {
          name: 'user-lift',
          stage: 'post',
          dependencies: ['user-warm-grade'],
          install(builder, targets) {
            const src = targets.currentColor ?? targets.sceneColor;
            const dst = builder.createTexture('user-lift-out', { format: 'rgba8unorm' });
            if (!dst.ok) return dst;
            let bg = 0;
            const passRes = builder.addRasterPass('user-lift-pass', {
              reads: [src],
              colorAttachments: [{ target: dst.value, loadOp: 'clear', storeOp: 'store' }],
              prepare(frame, res) {
                const bias = (frame.userData as { tintBias?: number } | undefined)?.tintBias ?? 0;
                const u = res.writeUniform(new Float32Array([1.0, 1.0, 1.0, bias]));
                const b = res.beginBindingSet();
                res.bindTexture(b, 0, src);
                b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
                bg = b.finish();
              },
              encode(pass) {
                pass.drawFullscreen(postShader, bg as BindingSetId);
              },
            });
            if (!passRes.ok) return passRes;
            targets.setCurrentColor?.(dst.value);
            return passRes;
          },
        };
        // Register in reverse order to prove topological sorting works!
        renderer.registerFeature(featLift).unwrap();
        renderer.registerFeature(featWarm).unwrap();
      };

      // --- 1. Native wgpu (macOS Metal / Windows DX12 or Vulkan) ---
      const nativeKernel = createNativeRenderKernel({ maxInFlight: 2 }).unwrap();
      const nativeRenderer = KernelStandardSceneRenderer.create(nativeKernel, {
        headless: true,
        shadowMapSize: 512,
      }).unwrap();
      let nativePixelsAces: Uint8Array;
      try {
        registerAssetsAndFeatures(
          nativeRenderer,
          nativeKernel.assets as NonNullable<typeof nativeRenderer.kernel.assets>,
        );
        nativeRenderer.renderFrame(buildSceneFrame('aces', 101, 0.04)).unwrap();
        const rb1 = (await nativeRenderer.readbackTicket(101)).unwrap();
        expect(rb1.width).toBe(W);
        expect(rb1.height).toBe(H);
        nativePixelsAces = rb1.pixels;

        // Verify graph inspection shows all passes & topologically ordered features
        const info = nativeRenderer.inspectGraph();
        expect(info).toBeDefined();
        expect(info?.installedFeatures.map((f) => f.name)).toEqual([
          'user-warm-grade',
          'user-lift',
        ]);
        expect(
          info?.passes.some(
            (p) => p.name === 'standard-shadow-depth' || p.name.startsWith('standard-shadow-csm-'),
          ),
        ).toBe(true);
        expect(
          info?.passes.some((p) => p.name === 'bloom-prefilter' || p.name === 'bloom-down-0'),
        ).toBe(true);
        expect(info?.passes.some((p) => p.name === 'standard-grade')).toBe(true);
        expect(
          info?.passes.some((p) => p.name === 'standard-final' || p.name === 'standard-fxaa'),
        ).toBe(true);

        // Steady-state frame reuses compiled graph (0 recompilations) & AgX changes output visibly
        nativeRenderer.renderFrame(buildSceneFrame('agx', 102, 0.04)).unwrap();
        const rb2 = (await nativeRenderer.readbackTicket(102)).unwrap();
        expect(nativeRenderer.stats().graphCompilations).toBe(1);
        expect(nativeRenderer.stats().graphCacheHits).toBe(1);

        let curveDiffs = 0;
        let nonZeroPixels = 0;
        for (let i = 0; i < nativePixelsAces.length; i += 4) {
          const r = nativePixelsAces[i] as number;
          const g = nativePixelsAces[i + 1] as number;
          const b = nativePixelsAces[i + 2] as number;
          if (r + g + b > 40) nonZeroPixels++;
          if (Math.abs(r - (rb2.pixels[i] as number)) > 4) curveDiffs++;
        }
        expect(nonZeroPixels).toBeGreaterThan(W * H * 0.6);
        expect(curveDiffs).toBeGreaterThan(200);
      } finally {
        nativeRenderer.dispose();
        nativeKernel.dispose();
      }

      // --- 2. Dawn WebGPU (the WASM kernel on its own device) ---
      let wasmKernel: WasmWgpuRenderKernel | undefined;
      try {
        if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
          const dawn = await import('upstream-webgpu');
          Object.defineProperty(globalThis, 'navigator', {
            value: { gpu: dawn.create([]) },
            configurable: true,
            writable: true,
          });
        }
        wasmKernel = await createOwnedHeadlessKernel();
      } catch {
        // Dawn is optional for this native-only test.
      }

      if (wasmKernel !== undefined) {
        const dawnRenderer = KernelStandardSceneRenderer.create(wasmKernel, {
          headless: true,
          shadowMapSize: 512,
        }).unwrap();
        try {
          registerAssetsAndFeatures(dawnRenderer, wasmKernel.assets);
          dawnRenderer.renderFrame(buildSceneFrame('aces', 201, 0.04)).unwrap();
          const dawnRb = (await dawnRenderer.readbackTicket(201)).unwrap();
          expect(dawnRb.width).toBe(W);
          expect(dawnRb.height).toBe(H);

          // Compare Native Metal/DX12/Vulkan vs Dawn WebGPU pixel-for-pixel!
          let meanAbsDiff = 0;
          for (let i = 0; i < nativePixelsAces.length; i++) {
            meanAbsDiff += Math.abs((nativePixelsAces[i] as number) - (dawnRb.pixels[i] as number));
          }
          meanAbsDiff /= nativePixelsAces.length;
          expect(meanAbsDiff).toBeLessThan(2.5);
        } finally {
          dawnRenderer.dispose();
          wasmKernel.dispose();
        }
      }
    },
  );

  it.skipIf(!isNativeRenderKernelAvailable())(
    'executes user KernelRenderFeature installed on native KernelStandardSceneRenderer witness path',
    () => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const desktop = session.renderer;
      try {
        const shader = session.kernel.assets
          .registerShaderProgram({
            code: POST_TINT_WGSL,
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_main',
            layoutFamilyId: 0,
            colorFormats: ['rgba8unorm'],
            blendMode: 'additive',
            label: 'desktop.custom-feature',
          })
          .unwrap();
        const box = makeBoxGeometry(0.8, 0.8, 0.8);
        desktop.ensureMesh({ key: 'cube', vertices: box.vertices, indices: box.indices }).unwrap();
        desktop
          .ensureMaterial({ key: 'gray', baseColor: [0.4, 0.4, 0.4, 1], roughness: 0.5 })
          .unwrap();
        const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 100, new Float32Array(16));
        const view = kernelMat4LookAt([0, 1.5, 4], [0, 0, 0], [0, 1, 0], new Float32Array(16));
        const vp = kernelMat4Multiply(proj, view, new Float32Array(16));
        const frame = {
          width: 64,
          height: 64,
          camera: {
            viewProj: vp,
            position: [0, 1.5, 4] as const,
            clearColor: [0.05, 0.05, 0.05, 1] as const,
          },
          lights: [
            {
              id: 1,
              kind: 'directional' as const,
              direction: [0, -1, -0.5] as const,
              color: [1, 1, 1] as const,
              intensity: 2,
            },
          ],
          objects: [
            {
              entityId: 1,
              meshKey: 'cube',
              materialKey: 'gray',
              worldMatrix: translationMat4(0, 0, 0),
            },
          ],
        };

        const before = desktop.renderWitnessFrame(frame).unwrap();
        const center = (32 * 64 + 32) * 4;
        const rBefore = before.image.pixels[center] as number;

        desktop
          .registerFeature({
            name: 'desktop-red-boost',
            stage: 'before-present',
            install(builder, targets) {
              let bg = 0;
              return builder.addRasterPass('desktop-boost', {
                reads: [targets.sceneColor],
                colorAttachments: [
                  { target: targets.outputTarget, loadOp: 'load', storeOp: 'store' },
                ],
                prepare(ctx, res) {
                  const u = res.writeUniform(new Float32Array([0.0, 0.0, 0.0, 0.35]));
                  const b = res.beginBindingSet();
                  res.bindTexture(b, 0, targets.sceneColor);
                  b.bindSampler(1, ctx.postSampler).bindUniformSlice(2, u.offset, u.length);
                  bg = b.finish();
                },
                encode(pass) {
                  pass.drawFullscreen(shader, bg as BindingSetId);
                },
              });
            },
          })
          .unwrap();

        const after = desktop.renderWitnessFrame(frame).unwrap();
        const rAfter = after.image.pixels[center] as number;
        expect(rAfter).toBeGreaterThan(rBefore + 40);
      } finally {
        session.dispose();
      }
    },
  );

  it('skips before-present features when rendering directly into an external offscreen render target', () => {
    const uiOverlayFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'ui-overlay-before-present',
      stage: 'before-present',
      install(builder, targets) {
        return builder.addRasterPass('ui-overlay-composite', {
          colorAttachments: [{ target: targets.currentColor, loadOp: 'load', storeOp: 'store' }],
          encode() {},
        });
      },
    };

    const offscreenRt = compileKernelRenderPipeline(
      createKernelStandardPipeline({
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: false,
        supportsScene4Bgl: true,
        hasShadowLight: false,
        shadowAtlasDim: 0,
        hasSkybox: false,
        hasTransparent: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        hasReadback: false,
        directTargetOutput: true,
        hasExternalOutputTarget: true,
        outputColorFormats: ['rgba16float'],
      }),
      [uiOverlayFeature],
      { surfaceSize: { width: 512, height: 512 } },
    ).unwrap();
    expect(offscreenRt.inspect().passes.some((p) => p.name === 'ui-overlay-composite')).toBe(false);

    const swapchainDirect = compileKernelRenderPipeline(
      createKernelStandardPipeline({
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: false,
        supportsScene4Bgl: true,
        hasShadowLight: false,
        shadowAtlasDim: 0,
        hasSkybox: false,
        hasTransparent: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        hasReadback: false,
        directTargetOutput: true,
        hasExternalOutputTarget: false,
        outputColorFormats: ['rgba8unorm'],
      }),
      [uiOverlayFeature],
      { surfaceSize: { width: 512, height: 512 } },
    ).unwrap();
    expect(swapchainDirect.inspect().passes.some((p) => p.name === 'ui-overlay-composite')).toBe(
      true,
    );
    expect(ok(true).ok).toBe(true);
  });

  it('honors 2048 directional shadowMapSize with 2x1 atlas layout and allocates >12 custom shadow queues', async () => {
    const dir2048 = [
      {
        id: 1,
        kind: 'directional' as const,
        direction: [0, -1, 0] as const,
        color: [1, 1, 1] as const,
        intensity: 1,
        castShadow: true,
        shadowMapSize: 2048,
      },
    ];
    expect(resolveEffectiveShadowTileDim(dir2048, 1024, false)).toBe(2048);
    expect(resolveEffectiveShadowTileDim(dir2048, 1024, true)).toBe(1024);
    const dir4096 = [{ ...dir2048[0], shadowMapSize: 4096 }];
    expect(resolveEffectiveShadowTileDim(dir4096, 2048, false, 4096)).toBe(4096);
    expect(resolveEffectiveShadowTileDim(dir4096, 2048, false, 2048)).toBe(2048);

    const layout2 = computeShadowAtlasLayout(2, false, 2048);
    expect(layout2).toEqual({
      cols: 2,
      rows: 1,
      tileDim: 2048,
      width: 4096,
      height: 2048,
    });

    if (!isNativeRenderKernelAvailable()) return;
    const { kernel, renderer } = createNativeStandardSceneRenderer({
      width: 64,
      height: 64,
    }).unwrap();
    try {
      const assign = renderer as unknown as {
        customShaders: Map<string, { shaderId: number }>;
        assignCustomPassQueue(
          input: KernelStandardMaterialInput,
          transparent: boolean,
        ): number | undefined;
      };
      const opaqueQueues = new Set<number>();
      for (let i = 0; i < 16; i++) {
        const key = `opaque-shadow-${i}`;
        assign.customShaders.set(key, { shaderId: 100 + i });
        const q = assign.assignCustomPassQueue(
          { key, baseColor: [1, 1, 1, 1], customShadowShaderKey: key },
          false,
        );
        expect(q).toBeDefined();
        expect(q).toBeGreaterThanOrEqual(2350);
        expect(q).toBeLessThanOrEqual(2500);
        opaqueQueues.add(q as number);
      }
      expect(opaqueQueues.size).toBe(16);
      expect(opaqueQueues.has(2491)).toBe(true);
      expect(opaqueQueues.has(2350)).toBe(true);

      const transQueues = new Set<number>();
      for (let i = 0; i < 16; i++) {
        const key = `trans-shadow-${i}`;
        assign.customShaders.set(key, { shaderId: 200 + i });
        const q = assign.assignCustomPassQueue(
          { key, baseColor: [1, 1, 1, 1], customShadowShaderKey: key },
          true,
        );
        expect(q).toBeDefined();
        expect(q).toBeGreaterThanOrEqual(3900);
        expect(q).toBeLessThanOrEqual(3999);
        transQueues.add(q as number);
      }
      expect(transQueues.size).toBe(16);
      expect(transQueues.has(3990)).toBe(true);
      expect(transQueues.has(3900)).toBe(true);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('rechecks the active backend on recovery without polling stats for each material', () => {
    let backendName = 'Vulkan';
    let adapterDriverInfo = '';
    const stats = vi.fn(() => ({
      backendName,
      adapterDriverInfo,
      rayQuery: backendName === 'Vulkan',
    }));
    const kernel = new NativeRenderKernel(
      { nativeKernelVersion: () => 'test' } as ConstructorParameters<typeof NativeRenderKernel>[0],
      2,
      undefined,
      { stats, recoverDevice: () => 1 } as unknown as ConstructorParameters<
        typeof NativeRenderKernel
      >[3],
    );
    expect(kernel.prefersSpecializedOpaquePbr).toBe(true);
    expect(kernel.supportsUniformShadowGather).toBe(true);
    expect(kernel.hasSceneReflectionBindings).toBe(false);
    expect(kernel.supportsSceneAccel).toBe(true);
    expect(stats).toHaveBeenCalledTimes(1);
    backendName = 'Gl';
    kernel.recoverDevice().unwrap();
    expect(kernel.prefersSpecializedOpaquePbr).toBe(false);
    expect(kernel.supportsUniformShadowGather).toBe(false);
    expect(kernel.supportsSceneAccel).toBe(false);
    expect(stats).toHaveBeenCalledTimes(2);
    for (const [version, supported] of [
      ['OpenGL ES 3.0', false],
      ['OpenGL ES 3.1 vendor', true],
      ['OpenGL ES 3.2 vendor', true],
      ['3.3 Core Profile', false],
      ['4.1 Core Profile', true],
    ] as const) {
      adapterDriverInfo = version;
      kernel.recoverDevice().unwrap();
      expect(kernel.supportsUniformShadowGather, version).toBe(supported);
      expect(kernel.prefersSpecializedOpaquePbr).toBe(false);
    }
    stats.mockImplementationOnce(() => {
      throw new Error('adapter unavailable');
    });
    kernel.recoverDevice().unwrap();
    expect(kernel.prefersSpecializedOpaquePbr).toBe(false);
    expect(kernel.supportsUniformShadowGather).toBe(false);
    expect(kernel.supportsSceneAccel).toBe(false);
  });

  it.each([
    false,
    true,
  ])('registers and releases lazy programs with opaque specialization %s', (specialize) => {
    const registered: { readonly id: number; readonly label: string }[] = [];
    const destroyed: number[] = [];
    let nextShaderId = 1;
    let rejectTonemap = false;
    let rejectNextProgram = false;
    const materialPrograms: number[] = [];
    const passConstants: boolean[] = [];
    const programSource = new Map<number, string>();
    const assets = {
      createSampler: () => ok(1),
      destroySampler: () => {},
      createTexture: () => ok(1),
      destroyTexture: () => {},
      createDynamicTexture: () => ok(1),
      destroyDynamicTexture: () => {},
      createBuffer: () => ok(1),
      destroyBuffer: () => {},
      createMaterial: (desc: {
        readonly shaderProgramId: number;
        readonly renderStateBits: number;
      }) => {
        passConstants.push((desc.renderStateBits & (1 << 14)) !== 0);
        materialPrograms.push(desc.shaderProgramId);
        return ok(materialPrograms.length);
      },
      destroyMaterial: () => {},
      registerShaderProgram: (desc: { readonly label?: string; readonly code: string }) => {
        if (rejectNextProgram || (rejectTonemap && desc.label === 'standard.tonemap-output')) {
          rejectNextProgram = false;
          return kernelErr(
            'kernel-budget-exceeded',
            'test.lazy-shaders',
            'available program',
            'retry creation',
          );
        }
        const id = nextShaderId++;
        registered.push({ id, label: desc.label ?? '' });
        programSource.set(id, desc.code);
        return ok(id);
      },
      destroyShaderProgram: (id: number) => {
        destroyed.push(id);
      },
    };
    const kernel = {
      backendKind: specialize ? 'rust-wgpu-native' : 'rust-wgpu-wasm',
      ...(specialize ? { prefersSpecializedOpaquePbr: true } : {}),
      supportsScene4Bgl: () => true,
      supportsDepth32FloatStencil8: () => true,
      supportsRg11b10ufloatRenderable: () => true,
      assets,
    } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

    // Atomic rollback on failed construction must still release every eager shader.
    rejectTonemap = true;
    const failed = KernelStandardSceneRenderer.create(kernel, { outputFormat: 'bgra8unorm' });
    expect(failed.ok).toBe(false);
    expect(registered.length).toBeGreaterThan(1);
    expect([...destroyed].sort((a, b) => a - b)).toEqual(
      registered.map((r) => r.id).sort((a, b) => a - b),
    );

    registered.length = 0;
    destroyed.length = 0;
    rejectTonemap = false;

    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
    }).unwrap();
    // Mount the shader owners before exercising lazy registration and disposal.
    mountRenderPluginsSync(renderer.slots, [
      deferredPipelinePlugin,
      hzbPlugin,
      physicalMaterialExtensionsPlugin,
    ]);
    // Only minimal core shaders are registered eagerly; deferred and WebGL2 fallback shaders stay lazy.
    expect(registered.map((r) => r.label)).toEqual([
      'standard.present-blit',
      'standard.ui-overlay',
      'standard.debug-lines',
      'standard.tonemap-output',
    ]);

    const internal = renderer as unknown as {
      resources: {
        shaders: Record<string, number>;
        materialPrograms: Record<string, number>;
        getStandardOutputV2Shader(entry: string, format: GPUTextureFormat, mode?: number): number;
      };
      resolveFrameShaders(
        directTargetOutput: boolean,
        directMergedPass: boolean,
        activeSceneFormats: readonly GPUTextureFormat[],
        forceWitnessRgba8: boolean,
        hasColorLut: boolean,
        useAeTex: boolean,
      ): Record<string, number>;
    };

    // Overlaying frame shaders must not trigger untouched lazy shader getters.
    const overlaid = internal.resolveFrameShaders(false, false, [], true, false, false);
    expect(overlaid.tonemapOutput).toBeGreaterThan(0);
    expect(registered.some((r) => r.label.includes('deferred'))).toBe(false);
    expect(registered.some((r) => r.label.includes('uniform-pbr'))).toBe(false);

    // Changing the tone curve must not invalidate unrelated passes or material programs.
    const output = internal.resources.getStandardOutputV2Shader;
    const grade = (mode?: number) => output('fs_grade', 'rgba8unorm', mode);
    const { acesFilmic, none } = TONEMAP_SHADER_MODE;
    const acesProgram = grade(acesFilmic);
    expect(acesProgram).toBeGreaterThan(0);
    expect(grade(none)).not.toBe(acesProgram);
    expect(grade(acesFilmic)).toBe(acesProgram);
    expect(grade(1234)).toBe(grade());
    expect(grade()).not.toBe(grade(none));
    expect(programSource.get(acesProgram)).not.toContain('output.exposureTone.w');
    expect(programSource.get(grade())).toContain('output.exposureTone.w');
    expect(output('fs_grade_lut', 'rgba8unorm', acesFilmic)).not.toBe(acesProgram);
    expect(output('fs_grade', 'rgba16float', acesFilmic)).not.toBe(acesProgram);
    // A failed specialization must keep the LUT and bloom bindings, even when no
    // program for this format has been registered yet.
    rejectNextProgram = true;
    const recovered = output('fs_grade_lut_bloom', 'bgra8unorm', acesFilmic);
    expect(recovered).toBeGreaterThan(0);
    expect(recovered).toBe(output('fs_grade_lut_bloom', 'bgra8unorm'));
    expect(recovered).toBe(output('fs_grade_lut_bloom', 'bgra8unorm', acesFilmic));
    expect(programSource.get(recovered)).toContain('output.exposureTone.w');
    for (const entry of ['fs_final', 'fs_encode', 'fs_scene_fxaa']) {
      expect(output(entry, 'rgba8unorm', acesFilmic)).toBe(output(entry, 'rgba8unorm', none));
    }

    // Clearcoat fits the GBuffer. A generic opaque program keeps its material
    // and updates the coverage, while a specialized program changes variants.
    const material = { key: 'changing-layers', baseColor: [1, 1, 1, 1] as const, roughness: 0.82 };
    const baseId = renderer.ensureMaterial(material).unwrap();
    const layeredId = renderer.ensureMaterial({ ...material, clearcoat: 0.6 }).unwrap();
    expect(renderer.getMaterialRecord(material.key)?.input.clearcoat).toBe(0.6);
    const restoredId = renderer.ensureMaterial(material).unwrap();
    expect(renderer.getMaterialRecord(material.key)?.input.clearcoat).toBeUndefined();
    const plain = materialPrograms[baseId - 1];
    const full = materialPrograms[layeredId - 1];
    expect(plain).toBeGreaterThan(0);
    expect(full).toBeGreaterThan(0);
    expect(plain === full).toBe(!specialize);
    expect(materialPrograms[restoredId - 1]).toBe(plain);
    expect(materialPrograms).toEqual(specialize ? [plain, full, plain] : [plain]);
    expect(passConstants).toEqual(specialize ? [true, true, true] : [false]);
    for (const id of materialPrograms) {
      const source = programSource.get(id) ?? '';
      expect(source.includes('override fx_pass_variant: u32 = 0u;')).toBe(specialize);
      expect(source.includes('fx_pass_variant & 7u')).toBe(specialize);
      expect(source.includes('(fx_pass_variant & 56u) >= 40u')).toBe(specialize);
      expect(source.includes('_light_variant & 8u')).toBe(specialize);
      expect(source.includes('_light_variant & 16u')).toBe(specialize);
      expect(source.includes('_light_variant & 32u')).toBe(specialize);
      expect(source).toContain(
        'let i = select(s_cluster_data[_dir_offset + d], 0u, _primary_only);',
      );
      expect(source).toContain('if (!_no_locals && s_cluster_data[3u] != 0u)');
      expect(source).toContain('let i = s_cluster_data[local_start + j];');
      expect(source).not.toContain('s_light_tree[i_at]');
      expect(source).not.toContain('_cl_total');
    }
    expect(registered.filter((r) => r.label.startsWith('standard.4bgl-material:'))).toHaveLength(
      specialize ? 2 : 1,
    );
    expect(registered.some((r) => r.label === 'standard.4bgl-pbr-opaque')).toBe(false);

    // The pass does not change. Only the declared layer changes the opaque
    // program. Animating coverage within the same layer must reuse it.
    const forcedStart = materialPrograms.length;
    const forced = { ...material, key: 'forced', forwardOnlyInDeferred: true };
    const coated = { ...forced, clearcoatEnabled: true, clearcoat: 0 };
    renderer.ensureMaterial(forced).unwrap();
    const coatedId = renderer.ensureMaterial(coated).unwrap();
    expect(renderer.ensureMaterial({ ...coated, clearcoat: 0.8 }).unwrap()).toBe(coatedId);
    renderer.ensureMaterial(forced).unwrap();
    expect(materialPrograms.slice(forcedStart)).toEqual(
      specialize ? [plain, full, plain] : [plain],
    );

    // Raster state must preserve the selected shader, even for two materials
    // with identical bias values. Check the registered WGSL, not just its name.
    const biased = { ...forced, depthBias: 2 };
    renderer.ensureMaterial(biased).unwrap();
    renderer.ensureMaterial({ ...coated, key: 'coat-bias', depthBias: 2 }).unwrap();
    renderer.ensureMaterial({ ...biased, key: 'same-bias' }).unwrap();
    const [first, second, reused] = materialPrograms.slice(-3);
    expect(first).toBe(reused);
    expect(first === second).toBe(!specialize);
    const source = (id: number | undefined) => {
      const code = id === undefined ? undefined : programSource.get(id);
      if (!code) throw new Error('Expected a registered shader program');
      return code;
    };
    expect(source(first)).toBe(source(plain));
    expect(source(second)).toBe(source(full));
    expect(source(plain).includes('fn eval_physical_brdf(')).toBe(!specialize);
    expect(source(full)).toContain('fn eval_physical_brdf(');

    // Program identity follows slot use, including when resources stream
    // in late. Changing the texture key alone must not compile a new program.
    const mapped = { ...material, baseColorTextureKey: 'paving-a' };
    const count = materialPrograms.length;
    renderer.ensureMaterial(mapped).unwrap();
    const albedoProgram = materialPrograms[count];
    expect(source(albedoProgram)).toContain('sample_material_tex_biased(t_albedo');
    expect(source(albedoProgram)).not.toContain('sample_material_tex_biased(t_normal');
    expect(source(plain)).not.toContain('sample_material_tex_biased(t_albedo');
    const other = { ...mapped, key: 'other', baseColorTextureKey: 'paving-b', roughness: 0.17 };
    renderer.ensureMaterial(other).unwrap();
    const a = renderer.getMaterialRecord(mapped.key);
    const b = renderer.getMaterialRecord(other.key);
    const parent = a?.standardParent;
    expect(parent).toBeDefined();
    expect(b?.standardParent).toBe(parent);
    expect(a?.materialId).not.toBe(b?.materialId);
    expect(a?.params).not.toBe(b?.params);
    expect(materialPrograms.at(-1)).toBe(albedoProgram);
    const previousId = a?.materialId;
    renderer.ensureMaterial({ ...mapped, baseColorTextureKey: 'pending' }).unwrap();
    expect(a?.input.baseColorTextureKey).toBe('pending');
    expect(b?.input.baseColorTextureKey).toBe('paving-b');
    expect(a?.materialId).toBe(previousId);
    expect(a?.standardParent).toBe(parent);
    renderer.ensureMaterial({ ...mapped, roughness: 0.57 }).unwrap();
    expect(a?.standardParent).toBe(parent);
    expect(a?.roughness).toBe(0.57);
    expect(b?.roughness).toBe(0.17);
    renderer.ensureMaterial({ ...mapped, normalTextureKey: 'detail' }).unwrap();
    expect(a?.standardParent).toBeDefined();
    expect(a?.standardParent).not.toBe(parent);
    expect(b?.standardParent).toBe(parent);
    expect(source(materialPrograms.at(-1))).toContain('sample_material_tex_biased(t_normal');
    renderer.ensureMaterial(mapped).unwrap();
    expect(a?.standardParent).toBe(parent);
    expect(materialPrograms.at(-1)).toBe(albedoProgram);
    // A flag edit reselects the normal source, including on the original key.
    // Neither a new instance nor a round trip should create a third variant.
    const expectSmooth = (id: number | undefined) => {
      const code = source(id);
      expect(code).not.toMatch(/use_flat|flat_cross|mat_flags & 128u/);
      expect(code).toContain('unitNormalSpread(geom_n)');
      expect(code).toContain('dot(in.world_n, in.world_n)');
    };
    const expectFlat = (id: number | undefined) => {
      const code = source(id);
      expect(code).not.toMatch(
        /use_flat|mat_flags & 128u|dot\(in.world_n, in.world_n\)|geometricNormalSpread\(geom_n\)/,
      );
      expect(code).toContain('cross(dpos_dy, dpos_dx)');
    };
    expectSmooth(albedoProgram);
    renderer.ensureMaterial({ ...mapped, flatShading: true }).unwrap();
    const flatProgram = materialPrograms.at(-1);
    expect(a?.standardParent).toBe(parent);
    expect(flatProgram).not.toBe(albedoProgram);
    expectFlat(flatProgram);
    renderer.ensureMaterial({ ...other, flatShading: true }).unwrap();
    expect(materialPrograms.at(-1)).toBe(flatProgram);
    renderer.ensureMaterial({ ...mapped, flatShading: false }).unwrap();
    expect(materialPrograms.at(-1)).toBe(albedoProgram);
    renderer.ensureMaterial(other).unwrap();
    expect(materialPrograms.at(-1)).toBe(albedoProgram);
    if (specialize) {
      expect(source(albedoProgram)).not.toContain('mat_flags');
      let general: number | undefined;
      for (const change of [
        { vertexColors: true },
        { flipYBaseColor: true },
        { fog: false },
        { toneMapped: false },
        { premultipliedAlpha: true },
        { noBlending: true },
        { mirroredFrontFace: true },
      ]) {
        renderer.ensureMaterial({ ...mapped, ...change }).unwrap();
        general ??= materialPrograms.at(-1);
        expect(materialPrograms.at(-1)).toBe(general);
        expect(source(general)).toContain('mat_flags');
        renderer.ensureMaterial(mapped).unwrap();
        expect(materialPrograms.at(-1)).toBe(albedoProgram);
      }
    }
    // Raster state and vertex layout select variants under the same parent.
    renderer.ensureMaterial({ ...mapped, key: 'rigged', skinned: true }).unwrap();
    expect(renderer.getMaterialRecord('rigged')?.standardParent).toBe(parent);
    expect(materialPrograms.at(-1)).not.toBe(albedoProgram);
    renderer.ensureMaterial({ ...mapped, depthBias: 1 }).unwrap();
    expect(a?.standardParent).toBe(parent);
    expect(materialPrograms.at(-1)).not.toBe(albedoProgram);
    renderer.ensureMaterial(material).unwrap();
    expect(materialPrograms.at(-1)).toBe(plain);
    expect(renderer.removeMaterial(mapped.key)).toBe(true);
    expect(renderer.getMaterialRecord(other.key)?.standardParent).toBe(parent);
    expect(destroyed).not.toContain(albedoProgram);

    const another = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
    }).unwrap();
    another.ensureMaterial(other).unwrap();
    expect(another.getMaterialRecord(other.key)?.standardParent).toBeDefined();
    expect(another.getMaterialRecord(other.key)?.standardParent).not.toBe(parent);
    expect(materialPrograms.at(-1)).not.toBe(albedoProgram);
    another.dispose();
    expect(destroyed).not.toContain(albedoProgram);

    // A material definition owns only the variants it actually encounters.
    if (!parent) throw new Error('missing Standard parent');
    const vogel = parent.uniformProgram('opaque', 0, undefined, 6, true);
    const hard = parent.uniformProgram('opaque', 0, undefined, 1, true);
    expect(hard).not.toBe(vogel);
    expect(parent.uniformProgram('opaque', 0, undefined, 6, true)).toBe(vogel);
    expect(source(vogel)).toContain('let filter_profile = 6u;');
    expect(source(hard)).toContain('let filter_profile = 1u;');
    const mobile = parent.uniformProgram('opaque', 0, undefined, 8, true);
    expectSmooth(mobile);
    // Only zero changes the material recipe. Varying the nonzero scalar and
    // returning to the original surface must reuse both registered programs.
    const uniformWithMetal = (metallic: number) =>
      parent.uniformProgram('opaque', 0, undefined, 8, true, false, false, { metallic });
    const dielectric = uniformWithMetal(0);
    expect(dielectric).not.toBe(mobile);
    expect(source(dielectric)).toContain('let metallic = 0.0;');
    expect(source(dielectric)).toContain('pbr_comp_from_energy(f0, fb_dfg.energy)');
    expect(uniformWithMetal(0.5)).toBe(mobile);
    expect(uniformWithMetal(1)).toBe(mobile);
    expect(uniformWithMetal(0)).toBe(dielectric);
    renderer.ensureMaterial({ ...mapped, metallic: 0.25 }).unwrap();
    const metal = materialPrograms.at(-1);
    expect(metal === albedoProgram).toBe(!specialize);
    expect(source(metal)).toContain('u_mat.pbr_params.y * mr_tex.b');
    renderer.ensureMaterial({ ...mapped, metallic: 0.85 }).unwrap();
    expect(materialPrograms.at(-1)).toBe(metal);
    renderer.ensureMaterial(mapped).unwrap();
    expect(materialPrograms.at(-1)).toBe(albedoProgram);
    expect(renderer.getMaterialRecord(mapped.key)?.metallic).toBe(0);
    const flatUniform = parent.uniformProgram('opaque', 0, undefined, 8, true, true);
    expectFlat(flatUniform);
    expect(parent.uniformProgram('opaque', 0, undefined, 8, true, true)).toBe(flatUniform);
    expect(parent.uniformProgram('opaque', 0, undefined, 8, true, false)).toBe(mobile);
    expect(source(mobile)).not.toContain('fb_shadow_dir_pcss(');
    expect(source(mobile)).toContain('mobile_csm_pcf3(suv * dims_px');
    expect(source(mobile)).not.toContain('textureGather(');
    expect(source(vogel)).not.toContain('mobile_csm_pcf3(');
    expect(source(vogel)).toContain('eval_pbr_brdf_standard(n, v, l_dir');
    expect(source(vogel)).not.toMatch(/fb_(clearcoat|irid|sheen|aniso)|eval_physical_brdf/);
    const physical = parent.uniformProgram('opaque', 0, undefined, 6, false);
    expect(physical).not.toBe(vogel);
    expect(source(physical)).toContain('if (fb_clearcoat > 0.0)');
    expect(source(physical)).toContain('eval_physical_brdf(n, v, l_dir');
    for (const filter of [4, 5] as const) {
      const pcss = source(parent.uniformProgram('instanced', 0, undefined, filter, true));
      expect(pcss).toContain(`let filter_profile = ${filter}u;`);
      expect(pcss).toContain('let lit_pcss = fb_shadow_dir_pcss(');
    }

    // Accessing a shared lazy shader via both materialPrograms and shaders registers it once.
    const pbrOpaqueA = internal.resources.materialPrograms.pbrOpaque;
    const pbrOpaqueB = internal.resources.shaders.pbrForwardOpaque;
    expect(pbrOpaqueA).toBeGreaterThan(0);
    expect(pbrOpaqueB).toBe(pbrOpaqueA);
    expect(registered.filter((r) => r.label === 'standard.4bgl-pbr-opaque')).toHaveLength(1);

    // The shader interface determines participation. A registry key, material
    // instance, or the route used to generate the surface cannot opt a draw in.
    const coat = {
      ...material,
      key: 'convoy',
      shadingModel: 'clear-coat' as const,
      clearcoat: 0.85,
      clearcoatTextureKey: 'coat-map',
      skinned: true,
    };
    renderer.ensureMaterial(coat).unwrap();
    const coatProgram = materialPrograms.at(-1);
    expect(source(coatProgram)).toContain('evaluateClearcoatEnvironment(');
    expect(passConstants.at(-1)).toBe(specialize);
    renderer.ensureMaterial({ ...coat, key: 'other-convoy', clearcoat: 0.42 }).unwrap();
    expect(materialPrograms.at(-1)).toBe(coatProgram);
    const inputs = {
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '  base = vec3<f32>(0.4);',
    };
    const unlit = buildKernel4BglCustomSurfaceProgram({ ...inputs, unlit: true });
    expect(typeof unlit).toBe('string');
    expect(unlit).not.toContain('fx_pass_variant');
    const surface = buildKernel4BglCustomSurfaceProgram(inputs);
    renderer.registerCustomShader('surface', surface, { lazy: true }).unwrap();
    const beforeReuse = registered.length;
    renderer.registerCustomShader('surface', buildKernel4BglCustomSurfaceProgram(inputs)).unwrap();
    expect(registered.length).toBe(beforeReuse);
    const rust = { ...material, key: 'iron', customShaderKey: 'surface' };
    renderer.ensureMaterial(rust).unwrap();
    expect(passConstants.at(-1)).toBe(specialize);
    for (const id of [coatProgram, materialPrograms.at(-1)]) {
      const wgsl = source(id);
      expect(wgsl.includes('override fx_pass_variant: u32 = 0u;')).toBe(specialize);
      if (!specialize) continue;
      expect(wgsl).toContain('_light_variant & 8u');
      expect(wgsl).toContain('_light_variant & 16u');
      expect(wgsl).toContain('_light_variant & 32u');
      expect(wgsl).toContain('fx_pass_variant & 7u');
      expect(wgsl).toMatch(/!\(.*fx_pass_variant.*\) && u_view\.ssr_params\.x/);
      expect(wgsl.match(/if \(skip_scene_captures\(\)\)/g)).toHaveLength(2);
      expect(wgsl).toMatch(/fn skip_scene_captures\(\) -> bool \{ return .*fx_pass_variant/);
    }
    renderer.ensureMaterial({ ...rust, key: 'glass', transparent: true }).unwrap();
    expect(passConstants.at(-1)).toBe(false);
    const raw =
      '// override fx_pass_variant: u32 = 0u;\n@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }';
    renderer.reloadCustomShader('surface', raw).unwrap();
    expect(passConstants.at(-1)).toBe(false);
    renderer.reloadCustomShader('surface', surface).unwrap();
    expect(passConstants.slice(-2)).toEqual([specialize, false]);

    // Wave A optional shaders (colorless/paired MSAA depth resolve, MSAA HZB seed, compact Deferred
    // GBuffer) remain lazy at startup and materialize cleanly on demand before disposal.
    expect(registered.some((r) => r.label.includes('depth-resolve-msaa'))).toBe(false);
    expect(registered.some((r) => r.label.includes('hzb-seed-msaa'))).toBe(false);
    expect(registered.some((r) => r.label.includes('deferred-gbuffer-compact'))).toBe(false);
    expect(internal.resources.shaders.depthResolveMsaa).toBeGreaterThan(0);
    expect(internal.resources.shaders.depthResolveMsaaSurface).toBeGreaterThan(0);
    expect(internal.resources.shaders.hzbSeedMsaa).toBeGreaterThan(0);
    expect(registered.filter((r) => r.label === 'standard.hzb-seed-msaa')).toHaveLength(1);
    expect(internal.resources.shaders.deferredGbufferCompact).toBeGreaterThan(0);
    expect(internal.resources.shaders.deferredGbufferCompactChannels).toBeGreaterThan(0);

    renderer.dispose();
    expect([...destroyed].sort((a, b) => a - b)).toEqual(
      registered.map((r) => r.id).sort((a, b) => a - b),
    );
  });
});
