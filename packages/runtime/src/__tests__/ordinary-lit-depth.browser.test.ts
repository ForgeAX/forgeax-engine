import { AssetRegistry, selectMaterialPassProgram } from '@forgeax/engine-assets-runtime';
import { FixedTime, World } from '@forgeax/engine-ecs';
import { createPrimitiveMesh } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  Camera,
  Materials,
  MeshFilter,
  MeshRenderer,
  materialContribution,
} from '@forgeax/engine-render';
import {
  type BindingSetId,
  ensureKernelModuleReady,
  KernelRenderGraphBuilder,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import type { RuntimeAssetBinding } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { completeReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT } from '../../../shader-compiler/src/material/variant-context';
import { createDevImportTransport } from '../dev-import-transport';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';

function renderValue<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: unknown },
): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error), { cause: result.error });
  return result.value;
}

function perspectiveLookAtZ3(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan(fovY * 0.5);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = far * nf;
  out[11] = -1;
  out[14] = far * near * nf - 3 * (far * nf);
  out[15] = 3;
  return out;
}

function modelMatrix(
  pos: readonly [number, number, number],
  scale: readonly [number, number, number],
): Float32Array {
  const m = new Float32Array(16);
  m[0] = scale[0];
  m[5] = scale[1];
  m[10] = scale[2];
  m[12] = pos[0];
  m[13] = pos[1];
  m[14] = pos[2];
  m[15] = 1;
  return m;
}

function packIdentityMat4(): Float32Array {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

function buildDepthResolveWgsl(sampleCount: 1 | 4): string {
  const texDecl =
    sampleCount === 4
      ? '@group(0) @binding(0) var srcDepth: texture_depth_multisampled_2d;'
      : '@group(0) @binding(0) var srcDepth: texture_depth_2d;';
  return /* wgsl */ `
${texDecl}
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs_main(@builtin(position) pos: vec4<f32>) -> @builtin(frag_depth) f32 {
  return textureLoad(srcDepth, vec2<i32>(pos.xy), 0);
}
`;
}

const UNLIT_QUAD_WGSL = /* wgsl */ `
struct View { worldViewProj: mat4x4<f32>, };
struct SolidColor { color: vec4<f32>, };
struct Mesh { worldFromLocal: mat4x4<f32>, normalMatrix: mat4x4<f32>, };
struct InstanceData { localFromInstance: mat4x4<f32>, };
@group(0) @binding(0) var<uniform> view: View;
@group(1) @binding(0) var<uniform> solid: SolidColor;
@group(2) @binding(0) var<storage, read> meshes: array<Mesh>;
@group(3) @binding(0) var<storage, read> instances: array<InstanceData>;
@vertex fn vs_main(@location(0) p: vec3<f32>, @builtin(instance_index) idx: u32) -> @builtin(position) vec4<f32> {
  let world = meshes[0].worldFromLocal * instances[idx].localFromInstance * vec4<f32>(p, 1.0);
  return view.worldViewProj * world;
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  return solid.color;
}
`;

declare module 'vitest/browser' {
  interface BrowserCommands {
    startOrdinaryLitDepth(): Promise<{ id: string; guid: string; binding: RuntimeAssetBinding }>;
    stopOrdinaryLitDepth(id: string): Promise<void>;
  }
}

it.each([
  { sampleCount: 1, current: false },
  { sampleCount: 4, current: false },
  { sampleCount: 1, current: true },
] as const)('ordinary ECS custom-lit reads real scene depth with $sampleCount samples (current=$current) and restores the next shared View', async ({
  sampleCount,
  current,
}) => {
  const server = await commands.startOrdinaryLitDepth();
  const errors: unknown[] = [];
  const module = (await ensureKernelModuleReady({ backend: 'webgpu' })) as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    gpuDeviceObserver: {
      deviceCreated(device) {
        device.addEventListener('uncapturederror', (event) => {
          errors.push(event.error.message);
        });
      },
    },
  });
  const packAssets = new AssetRegistry({
    importTransport: createDevImportTransport(server.binding),
    shaderRegistry: new ShaderRegistry({
      prepareProgramCompiler: prepareShaderProgramCompiler,
    }),
  });
  packAssets.installDecoder(materialContribution.kind, materialContribution.decoder);
  try {
    packAssets.configureRuntimeBinding(server.binding);
    const litHandle = (
      await packAssets.load(renderValue(AssetGuid.parse(server.guid)), 'material')
    ).unwrap();
    const litMaterial = packAssets.read(litHandle).unwrap();
    expect(litMaterial.passes?.[0]?.program.bindings).toBe('render-lit-material-and-scene-depth');
    expect(litMaterial.passes?.[0]?.program.sceneDepth).toBe('before-pass');
    const projection = packAssets.getMaterialProjection(litHandle).unwrap();
    if (projection === undefined) throw new Error('missing ordinary lit depth projection');
    const selected = selectMaterialPassProgram(
      projection,
      'Forward',
      DEFAULT_MATERIAL_VARIANT_CONTEXT,
    );
    const artifact = packAssets.getMaterialArtifact(selected.specializationKey);
    if (artifact === undefined) throw new Error('missing cooked ordinary lit depth WGSL');
    const cookedLitWgsl = new TextDecoder().decode(artifact.bytes);
    const skyShMatch = cookedLitWgsl.match(
      /@group\((\d+)\)\s*@binding\((\d+)\)\s+var<uniform>\s+\S+\s*:\s*[^;]*SkyShPolynomial/,
    );
    if (skyShMatch === null) {
      throw new Error(
        `cooked ordinary_lit_depth WGSL missing skySh binding:\n${cookedLitWgsl.slice(0, 600)}`,
      );
    }
    const skyShGroup = Number(skyShMatch[1]);
    const skyShBinding = Number(skyShMatch[2]);

    const quad = createPrimitiveMesh('quad').unwrap();
    const positions = quad.attributes.position;
    const indices = quad.indices;
    if (!(positions instanceof Float32Array) || indices === undefined) {
      throw new Error('missing quad mesh positions/indices');
    }
    const quadMeshId = kernel.assets
      .createMesh(
        {
          vertexLayoutId: 1,
          vertexCount: positions.length / 3,
          indexCount: indices.length,
          indexFormat: indices instanceof Uint32Array ? 'uint32' : 'uint16',
        },
        new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength),
        new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength),
      )
      .unwrap();
    const quadVertexLayouts: GPUVertexBufferLayout[] = [
      {
        arrayStride: 12,
        attributes: [{ format: 'float32x3', offset: 0, shaderLocation: 0 }],
      },
    ];

    const unlitShaderId = kernel.assets
      .registerShaderProgram({
        code: UNLIT_QUAD_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        vertexBufferLayouts: quadVertexLayouts,
        colorTargets: [{ format: 'rgba8unorm' }],
        depthStencil: {
          format: 'depth32float-stencil8',
          depthWriteEnabled: true,
          depthCompare: 'less-equal',
        },
        sampleCount,
        cullMode: 'none',
        label: 'ordinary-unlit-quad',
      })
      .unwrap();

    const depthResolveShaderId = kernel.assets
      .registerShaderProgram({
        code: buildDepthResolveWgsl(sampleCount),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [],
        colorTargets: [],
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'always',
        },
        sampleCount: 1,
        cullMode: 'none',
        label: `ordinary-depth-resolve-${sampleCount}x`,
      })
      .unwrap();

    const cookedLitShaderId = kernel.assets
      .registerShaderProgram({
        code: cookedLitWgsl,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        vertexBufferLayouts: quadVertexLayouts,
        colorTargets: [{ format: 'rgba8unorm' }],
        depthStencil: {
          format: 'depth32float-stencil8',
          depthWriteEnabled: false,
          depthCompare: 'less-equal',
        },
        sampleCount,
        cullMode: 'none',
        label: `ordinary-lit-depth-cooked-${sampleCount}x-${current}`,
      })
      .unwrap();

    const viewUboF32 = new Float32Array(1408 / 4);
    viewUboF32.set(perspectiveLookAtZ3(Math.PI / 3, 1, 0.1, 10), 0);
    const viewUboBytes = new Uint8Array(viewUboF32.buffer);

    // SkyShPolynomial is 7 * vec4<f32> = 112 bytes (pad to 128 bytes).
    const skyShF32 = new Float32Array(32);
    skyShF32[0] = 0.5;
    skyShF32[1] = 0.5;
    skyShF32[2] = 0.5;
    skyShF32[3] = 1.0;
    const skyShBytes = new Uint8Array(skyShF32.buffer);

    // Mesh buffer: Mesh struct in common.wgsl is 208 bytes (pad to 256).
    const meshF32 = new Float32Array(64);
    const idMat = packIdentityMat4();
    meshF32.set(idMat, 0);
    meshF32.set(idMat, 16);
    const meshBufId = kernel.assets
      .createBuffer(
        { size: meshF32.byteLength, usage: 0x0080 | 0x0008, label: 'ordinary-meshes' },
        new Uint8Array(meshF32.buffer),
      )
      .unwrap();

    // Three instances: 0=seed, 1=lit consumer, 2=restore unlit.
    const instancesF32 = new Float32Array(16 * 3);
    instancesF32.set(modelMatrix([0, 0, 0], [3, 3, 1]), 0);
    instancesF32.set(modelMatrix([-0.5, 0, 0.2], [0.8, 0.8, 1]), 16);
    instancesF32.set(modelMatrix([0.5, 0, 0.2], [0.8, 0.8, 1]), 32);
    const instancesBufId = kernel.assets
      .createBuffer(
        { size: instancesF32.byteLength, usage: 0x0080 | 0x0008, label: 'ordinary-instances' },
        new Uint8Array(instancesF32.buffer),
      )
      .unwrap();

    const redBytes = new Uint8Array(new Float32Array([1, 0, 0, 1]).buffer);
    const blueBytes = new Uint8Array(new Float32Array([0, 0, 1, 1]).buffer);

    interface DepthFrame {
      readonly ticketId: number;
    }

    const builder = new KernelRenderGraphBuilder<DepthFrame>();
    const color = builder
      .createTexture('ordinary-color', { format: 'rgba8unorm', width: 64, height: 64, sampleCount })
      .unwrap();
    const resolved =
      sampleCount === 4
        ? builder
            .createTexture('ordinary-resolved', { format: 'rgba8unorm', width: 64, height: 64 })
            .unwrap()
        : color;
    const depth = builder
      .createTexture('ordinary-depth', {
        format: 'depth32float-stencil8',
        width: 64,
        height: 64,
        sampleCount,
      })
      .unwrap();
    const depthSnapshot = builder
      .createTexture('ordinary-depth-snapshot', {
        format: 'depth32float',
        width: 64,
        height: 64,
      })
      .unwrap();

    const depthOnlyView = builder.view(depth, { aspect: 'depth-only' });

    let seedViewBg: BindingSetId = 0 as BindingSetId;
    let seedColorBg: BindingSetId = 0 as BindingSetId;
    let meshBg: BindingSetId = 0 as BindingSetId;
    let instBg: BindingSetId = 0 as BindingSetId;
    let resolveDepthBg: BindingSetId = 0 as BindingSetId;
    let litGroup0Bg: BindingSetId = 0 as BindingSetId;
    let litSkyShBg: BindingSetId = 0 as BindingSetId;
    let restoreColorBg: BindingSetId = 0 as BindingSetId;

    builder
      .addRasterPass('ordinary-seed', {
        colorAttachments: [
          { target: color, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 1.0 },
        prepare(_frame, res) {
          const v = res.writeUniform(viewUboBytes);
          seedViewBg = res.beginBindingSet().bindUniformSlice(0, v.offset, v.length).finish();
          const r = res.writeUniform(redBytes);
          seedColorBg = res.beginBindingSet().bindUniformSlice(0, r.offset, r.length).finish();
          meshBg = res.beginBindingSet().bindBuffer(0, meshBufId, 0, meshF32.byteLength).finish();
          instBg = res
            .beginBindingSet()
            .bindBuffer(0, instancesBufId, 0, instancesF32.byteLength)
            .finish();
        },
        encode(pass) {
          pass.setShaderPipeline(unlitShaderId);
          pass.setBindGroup(0, seedViewBg);
          pass.setBindGroup(1, seedColorBg);
          pass.setBindGroup(2, meshBg);
          pass.setBindGroup(3, instBg);
          pass.setVertexBuffer(0, quadMeshId);
          pass.setIndexBuffer(quadMeshId, indices instanceof Uint32Array);
          pass.drawIndexed(indices.length, 1, 0, 0, 0);
        },
      })
      .unwrap();

    builder
      .addRasterPass('ordinary-depth-snapshot-pass', {
        reads: [depthOnlyView],
        colorAttachments: [],
        depthAttachment: {
          target: depthSnapshot,
          loadOp: 'clear',
          storeOp: 'store',
          clearDepth: 0.0,
        },
        prepare(_frame, res) {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, depthOnlyView);
          resolveDepthBg = b.finish();
        },
        encode(pass) {
          pass.setShaderPipeline(depthResolveShaderId);
          pass.setBindGroup(0, resolveDepthBg);
          pass.draw(3, 1, 0, 0);
        },
      })
      .unwrap();

    builder
      .addRasterPass('ordinary-consumers', {
        reads: [depthSnapshot],
        colorAttachments: [
          {
            target: color,
            ...(sampleCount === 4 ? { resolveTarget: resolved } : {}),
            loadOp: 'load',
            storeOp: 'store',
          },
        ],
        depthAttachment: { target: depth, loadOp: 'load', storeOp: 'store' },
        prepare(_frame, res) {
          const v = res.writeUniform(viewUboBytes);
          const g0 = res.beginBindingSet();
          g0.bindUniformSlice(0, v.offset, v.length);
          res.bindTexture(g0, 1, depthSnapshot);
          if (skyShGroup === 0) {
            const s = res.writeUniform(skyShBytes);
            g0.bindUniformSlice(skyShBinding, s.offset, s.length);
          }
          litGroup0Bg = g0.finish();
          if (skyShGroup === 1) {
            const s = res.writeUniform(skyShBytes);
            litSkyShBg = res
              .beginBindingSet()
              .bindUniformSlice(skyShBinding, s.offset, s.length)
              .finish();
          }
          const b = res.writeUniform(blueBytes);
          restoreColorBg = res.beginBindingSet().bindUniformSlice(0, b.offset, b.length).finish();
        },
        encode(pass) {
          // Draw 1: cooked custom-lit depth consumer (instance 1).
          pass.setShaderPipeline(cookedLitShaderId);
          pass.setBindGroup(0, litGroup0Bg);
          if (skyShGroup === 1) pass.setBindGroup(1, litSkyShBg);
          pass.setBindGroup(2, meshBg);
          pass.setBindGroup(3, instBg);
          pass.setVertexBuffer(0, quadMeshId);
          pass.setIndexBuffer(quadMeshId, indices instanceof Uint32Array);
          pass.drawIndexed(indices.length, 1, 0, 0, 1);

          // Draw 2: restore shared View UBO on subsequent unlit draw (instance 2).
          pass.setShaderPipeline(unlitShaderId);
          pass.setBindGroup(0, seedViewBg);
          pass.setBindGroup(1, restoreColorBg);
          pass.setBindGroup(2, meshBg);
          pass.setBindGroup(3, instBg);
          pass.drawIndexed(indices.length, 1, 0, 0, 2);
        },
      })
      .unwrap();

    builder
      .addReadbackPass('ordinary-live-readback', {
        source: resolved,
        ticketId: (frame) => frame.ticketId,
      })
      .unwrap();

    const compiled = builder.compile({ surfaceSize: { width: 64, height: 64 } }).unwrap();
    compiled.execute(kernel, { ticketId: 1 }).unwrap();
    const readback = kernel.readbackTicket?.bind(kernel);
    if (readback === undefined) throw new Error('RenderKernel readbackTicket unavailable');
    const rb = (await readback(1)).unwrap();
    expect(errors).toEqual([]);
    const bytes = rb.pixels;
    let green = 0;
    let blue = 0;
    for (let i = 0; i < bytes.length; i += 4) {
      if ((bytes[i + 1] ?? 0) > 200 && (bytes[i] ?? 0) < 20) green++;
      if ((bytes[i + 2] ?? 0) > 200 && (bytes[i + 1] ?? 0) < 20) blue++;
    }
    expect(green).toBeGreaterThan(30);
    expect(blue).toBeGreaterThan(30);
    expect(errors).toEqual([]);

    if (sampleCount === 1) {
      // Also verify dynamic geometry publication receipt through createKernelCompatRenderer.
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 64;
      document.body.append(canvas);
      const host = renderValue(
        await constructRuntimeRendererHost(
          canvas,
          { rhi: webgpu.rhi },
          { shaderManifestUrl: '/shaders/manifest.json' },
        ),
      );
      try {
        const world = new World({ assets: host.assets });
        const mesh = host.assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const mat = host.assets
          .create(Materials.unlit([0, 1, 0, 1], { renderState: { cullMode: 'none' } }))
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 3] } },
            {
              component: Camera,
              data: {
                fov: Math.PI / 3,
                aspect: 1,
                near: 0.1,
                far: 10,
                antialias: 0,
                bloom: 0,
                tonemap: 0,
              },
            },
          )
          .unwrap();
        const litEntity = world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: mesh } },
            { component: MeshRenderer, data: { materials: [mat] } },
          )
          .unwrap();
        const lease = renderValue(host.renderer.attach(world));
        const draw = async () => {
          world.update(1 / 60).unwrap();
          propagateTransforms(world).unwrap();
          const receipt = renderValue(
            host.renderer.draw({ source: lease, geometryLane: 'direct' }),
          );
          renderValue(await receipt.completed);
          return receipt;
        };
        await completeReadyFrame(draw);
        const replacement = host.assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
        const prepared = renderValue(
          host.renderer.prepareDynamicGeometry({
            world,
            entity: litEntity,
            meshHandle: replacement,
            revision: 1,
          }),
        );
        const accepted = renderValue(
          host.renderer.acceptDynamicGeometry(prepared, {
            world,
            fixedStep: world.getResource(FixedTime).tick,
          }),
        );
        const recorded = await completeReadyFrame(draw);
        expect(world.get(litEntity, MeshFilter).unwrap().assetHandle).toBe(replacement);
        expect(host.renderer.dynamicGeometryReceipt(accepted)).toMatchObject({
          frameId: recorded.frameId,
          recordStageConsumed: true,
          recordStageLane: 'gpu',
        });
      } finally {
        renderValue(await host.renderer.dispose());
        canvas.remove();
      }
    }
  } finally {
    kernel.dispose();
    packAssets.dispose();
    await commands.stopOrdinaryLitDepth(server.id);
  }
}, 120_000);
