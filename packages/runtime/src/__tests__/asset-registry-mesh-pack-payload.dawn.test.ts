// Malformed source meshes fail before runtime admission; valid source handles
// upload and render through the real Dawn RHI. Layout comes from attributes, not a fixed stride.
import { AssetRegistry, createCatalogSource } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, meshAssetContribution } from '@forgeax/engine-geometry';
import { createRuntimePackPublication } from '@forgeax/engine-pack/runtime';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { assert, describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const GUID = '00000000-0000-7000-8000-000000000033';
const dawnReady = globalThis.navigator?.gpu !== undefined;
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

function installMeshCatalog(registry: AssetRegistry, mesh: MeshAsset): void {
  const sourcePath = 'mesh.pack.ts';
  const packageUrl = 'https://mesh.invalid/mesh.pack.json';
  const publication = createRuntimePackPublication({
    scopeId: 'asset-runtime',
    sourcePath,
    sourceRevision: 'fixture',
    packageUrl,
    pack: { assets: [{ guid: GUID, kind: 'mesh', payload: mesh, refs: [], artifacts: {} }] },
  });
  const body = JSON.stringify(publication.pack, (_key, value) =>
    ArrayBuffer.isView(value) ? Array.from(value as Uint8Array) : value,
  );
  registry.setCatalogSource(
    createCatalogSource({
      entries: [
        { guid: GUID, kind: 'mesh', sourcePath, packageUrl, publication: publication.publication },
      ],
      fetch: async () => new Response(body),
    }),
  );
}

function sourceRegistry(mesh: MeshAsset): AssetRegistry {
  const registry = new AssetRegistry();
  registry.installDecoder(meshAssetContribution.kind, meshAssetContribution.decoder);
  installMeshCatalog(registry, mesh);
  return registry;
}

describe.skipIf(!dawnReady)('mesh Pack source admission (Dawn)', () => {
  it.each([
    9, 11,
  ])('rejects %i stored floats inconsistent with authored attributes', async (length) => {
    const registry = sourceRegistry({
      ...createBoxGeometry(1, 1, 1).unwrap(),
      vertices: new Float32Array(length),
    });
    try {
      const loaded = await registry.load(GUID, 'mesh');
      expect(loaded).toMatchObject({
        ok: false,
        error: { code: 'asset-package-invalid', detail: { guid: GUID } },
      });
      if (!loaded.ok) {
        expect(loaded.error.expected).toBeTruthy();
        expect(loaded.error.hint).toBeTruthy();
        if (loaded.error.code === 'asset-package-invalid') {
          expect(loaded.error.detail.reason).toBeTruthy();
        }
      }
      expect(registry.inspect().assets).toEqual([]);
      expect(registry.catalogEntry(GUID)?.kind).toBe('mesh');
    } finally {
      registry.dispose();
    }
  });

  it('failed source admission remains atomic across repeated loads', async () => {
    const registry = sourceRegistry({
      ...createBoxGeometry(1, 1, 1).unwrap(),
      vertices: new Float32Array(9),
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await registry.load(GUID, 'mesh')).ok).toBe(false);
        expect(registry.inspect().assets).toEqual([]);
      }
    } finally {
      registry.dispose();
    }
  });

  it.each([
    'box',
    'position-only',
  ] as const)('loads and uploads a valid %s source mesh', async (shape) => {
    const position = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const source: MeshAsset =
      shape === 'box'
        ? createBoxGeometry(1, 1, 1).unwrap()
        : {
            kind: 'mesh',
            vertices: position,
            attributes: { position },
            materialSlots: [{ slotName: 'Default' }],
            submeshes: [
              {
                indexOffset: 0,
                indexCount: 0,
                vertexCount: 3,
                topology: 'triangle-list',
                materialSlot: 0,
              },
            ],
          };
    const target = offscreenCanvas(64);
    let raw: GPUDevice | undefined;
    const constructed = await constructRuntimeRendererHost(
      target.canvas,
      {
        gpuDeviceObserver: {
          deviceCreated(device) {
            raw = device;
          },
        },
      },
      { shaderManifestUrl: manifestUrl },
    );
    assert(constructed.ok, constructed.ok ? undefined : String(constructed.error));
    const { renderer, assets } = constructed.value;
    if (raw === undefined) throw new Error('Dawn RHI must expose its native device');
    const errors: unknown[] = [];
    const stop = renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    raw.pushErrorScope('validation');
    let validationPopped = false;
    try {
      installMeshCatalog(assets, source);
      const handle = (await assets.load(GUID, 'mesh')).unwrap();
      const mesh = runtimeAssets(assets).borrow<MeshAsset>(handle).unwrap();
      expect(mesh.vertices).toEqual(source.vertices);

      const world = new World({ assets });
      const material = assets.create(Materials.unlit([0.9, 0.2, 0.1, 1])).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50, antialias: 0, bloom: 0 },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: MeshFilter, data: { assetHandle: handle } },
          { component: MeshRenderer, data: { materials: [material] } },
        )
        .unwrap();
      const lease = renderer.attach(world);
      assert(lease.ok);
      world.update(1 / 60).unwrap();
      const receipt = await drawReadyFrame(renderer, { source: lease.value });
      expect(receipt.presentation).toBe('ready');
      await raw.queue.onSubmittedWorkDone();
      expect(await raw.popErrorScope()).toBeNull();
      validationPopped = true;
      expect(errors).toEqual([]);
      assets.release(handle).unwrap();
    } finally {
      stop();
      if (!validationPopped) await raw.popErrorScope();
      await renderer.dispose();
      target.destroy();
    }
  }, 60_000);
});
