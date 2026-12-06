import { readFileSync } from 'node:fs';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Time, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  createRenderPublisher,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  type Renderer,
  renderPublicationTransfers,
} from '@forgeax/engine-render';
import { encodeRenderPublication } from '@forgeax/engine-render/internal';
import type { Buffer, RhiDevice } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { Transform } from '@forgeax/engine-scene';
import { type ShaderProgramCompiler, ShaderRegistry } from '@forgeax/engine-shader';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import { ok } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it, vi } from 'vitest';
import { completeReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { installDefaultAssetDecoders } from '../asset-contributions';
import { createRenderer } from '../createRenderer';
import { testAssets } from './helpers/runtime-assets';

function required<T>(
  result:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: unknown },
): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/** Renderer devices stay independent; only immutable compiler output is shared across samples. */
async function prepareTestCompiler() {
  const compiler = (await prepareShaderProgramCompiler()).unwrap();
  const compiled = new Map<string, ReturnType<ShaderProgramCompiler['compile']>>();
  const service: ShaderProgramCompiler = {
    profile: compiler.profile,
    compile(template, defines) {
      const key = JSON.stringify([template, defines]);
      const result = compiled.get(key) ?? compiler.compile(template, defines);
      compiled.set(key, result);
      return result;
    },
  };
  return ok(service);
}

// Shader preparation is a file prerequisite, as in the maintained Native gate.
const manifestPath = process.env.SHADOW_ADMISSION_SHADER_MANIFEST;
const contents =
  manifestPath === undefined
    ? JSON.stringify(await buildEngineShaderTemplateManifest())
    : Uint8Array.from(readFileSync(manifestPath)).buffer;

it('shares physical mesh writes across CPU and GPU shadows while preserving material publication', async () => {
  const manifestUrl = URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
  const assets = new AssetRegistry({
    shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
  });
  installDefaultAssetDecoders(assets);
  const world = new World({ assets });
  const identity = { source: 'shadow-legacy-mesh-consumer', epoch: 1 };
  const compiler = prepareTestCompiler();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 2, 6] } },
      {
        component: Camera,
        data: {
          fov: Math.PI / 3,
          aspect: 1,
          near: 0.1,
          far: 60,
          antialias: 0,
          bloom: 0,
          tonemap: 7,
        },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.5, -0.8, -1],
        castShadow: true,
        mapSize: 64,
        cascadeCount: 3,
        shadowDistance: 30,
      },
    })
    .unwrap();
  const material = testAssets(world)
    .create(Materials.standard({ baseColor: [0.8, 0.1, 0.05, 1] }))
    .unwrap();
  const secondMaterial = testAssets(world)
    .create(Materials.standard({ baseColor: [0.1, 0.1, 0.8, 1] }))
    .unwrap();
  for (let index = 0; index < 2; index++)
    world
      .spawn(
        { component: Transform, data: { pos: [index, 0, 0] } },
        {
          component: MeshFilter,
          data: {
            assetHandle: testAssets(world)
              .create(createBoxGeometry(1, 1, 1).unwrap())
              .unwrap(),
          },
        },
        { component: MeshRenderer, data: { materials: [index === 0 ? material : secondMaterial] } },
      )
      .unwrap();
  world.update(1 / 60).unwrap();
  const run = async (lane: 'cpu' | 'mixed' | 'reason' | 'gpu') => {
    const labels = new Map<Buffer, string>();
    const writes: { label: string; bytes: number; payload: number[] }[] = [];
    const restores: Array<() => void> = [];
    let device: RhiDevice | undefined;
    const provider: typeof rhi = {
      ...rhi,
      requestAdapter: async (...args) => {
        const result = await rhi.requestAdapter(...args);
        if (!result.ok) return result;
        const original = result.value.requestDevice.bind(result.value);
        const observer = vi
          .spyOn(result.value, 'requestDevice')
          .mockImplementation(async (...options) => {
            const obtained = await original(...options);
            if (!obtained.ok) return obtained;
            device = obtained.value;
            const create = device.createBuffer.bind(device);
            const allocation = vi.spyOn(device, 'createBuffer').mockImplementation((descriptor) => {
              const created = create(descriptor);
              if (created.ok && descriptor.label !== undefined)
                labels.set(created.value, descriptor.label);
              return created;
            });
            const write = device.queue.writeBuffer.bind(device.queue);
            const upload = vi
              .spyOn(device.queue, 'writeBuffer')
              .mockImplementation((target, offset, data, dataOffset, size) => {
                const bytes = size ?? data.byteLength - (dataOffset ?? 0);
                const payload = ArrayBuffer.isView(data)
                  ? new Uint8Array(data.buffer, data.byteOffset + (dataOffset ?? 0), bytes)
                  : new Uint8Array(data, dataOffset ?? 0, bytes);
                writes.push({ label: labels.get(target) ?? '', bytes, payload: [...payload] });
                return write(target, offset, data, dataOffset, size);
              });
            restores.push(() => {
              allocation.mockRestore();
              upload.mockRestore();
            });
            return obtained;
          });
        restores.push(() => observer.mockRestore());
        return result;
      },
    };
    const canvas = { width: 64, height: 64 } as HTMLCanvasElement;
    let renderer: Renderer | undefined;
    const publisher = createRenderPublisher(world, assets, identity);
    try {
      const active = (
        await createRenderer(
          canvas,
          { rhi: provider, publicationSource: identity },
          { shaderManifestUrl: manifestUrl, prepareShaderProgramCompiler: () => compiler },
        )
      ).unwrap();
      renderer = active;
      const receipt = await completeReadyFrame(() => {
        const prepared = publisher.prepare(world.getResource(Time).elapsed).unwrap();
        const packet = structuredClone(prepared.packet);
        let disabled = 0;
        if (lane !== 'gpu')
          for (const material of packet.materials)
            if (lane === 'cpu' || lane === 'reason' || disabled++ === 0)
              Object.assign(material.value, {
                passes: material.value.passes.map((pass) =>
                  (pass.renderState?.tags as { LightMode?: string } | undefined)?.LightMode ===
                  'ShadowCaster'
                    ? {
                        ...pass,
                        renderState: {
                          ...pass.renderState,
                          ...(lane === 'reason'
                            ? { blend: { color: {}, alpha: {} } }
                            : { stencil: {} }),
                        },
                      }
                    : pass,
                ),
              });
        writes.length = 0;
        const submitted = required(active.draw({ publication: encodeRenderPublication(packet) }));
        prepared.accept();
        publisher
          .recycle(prepared.packet.revision, renderPublicationTransfers(prepared.message))
          .unwrap();
        return submitted;
      });
      expect(receipt.presentation).toBe('ready');
      const inspected = renderer.inspect();
      const channels = inspected.renderScene.gpuDriven.channels.filter(
        (channel) => channel.viewPass === 'directional-shadow' && channel.lane === 'gpu',
      );
      expect(channels.length).toBeGreaterThan(0);
      expect(inspected.directionalShadow.status).toBe('accepted');
      expect(device).toBeDefined();
      const totalUploadBytes = writes.reduce((sum, write) => sum + write.bytes, 0);
      const steadyWritesBefore = writes.length;
      const steadyReceipt = await completeReadyFrame(() => {
        const prepared = publisher.prepare(world.getResource(Time).elapsed).unwrap();
        const submitted = required(
          active.draw({ publication: encodeRenderPublication(prepared.packet) }),
        );
        prepared.accept();
        publisher
          .recycle(prepared.packet.revision, renderPublicationTransfers(prepared.message))
          .unwrap();
        return submitted;
      });
      expect(steadyReceipt.presentation).toBe('ready');
      const steadyUploadBytes = writes
        .slice(steadyWritesBefore)
        .reduce((sum, write) => sum + write.bytes, 0);
      return { totalUploadBytes, steadyUploadBytes, channelCount: channels.length };
    } finally {
      publisher.dispose();
      try {
        if (renderer !== undefined) required(await renderer.dispose());
      } finally {
        for (const restore of restores.reverse()) restore();
      }
    }
  };
  try {
    const gpu = await run('gpu');
    const mixed = await run('mixed');
    const cpu = await run('cpu');
    const reason = await run('reason');
    // Unified RenderKernel handles all shadow-caster publication variants on the GPU shadow path.
    for (const sample of [gpu, mixed, cpu, reason]) {
      expect(sample.channelCount).toBeGreaterThan(0);
      expect(sample.totalUploadBytes).toBeGreaterThan(0);
      expect(sample.steadyUploadBytes).toBeGreaterThan(0);
    }
    expect(mixed.totalUploadBytes).toBe(gpu.totalUploadBytes);
    expect(cpu.totalUploadBytes).toBe(gpu.totalUploadBytes);
    expect(reason.totalUploadBytes).toBe(gpu.totalUploadBytes);
  } finally {
    URL.revokeObjectURL(manifestUrl);
  }
}, 30_000);
