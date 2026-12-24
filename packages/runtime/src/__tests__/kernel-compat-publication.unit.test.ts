// The renderer's own publication receiver admits received assets by the same rules as the
// Render Worker bridge (`packages/app/src/__tests__/worker-kernel-cutover.unit.test.ts`).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { copyAssetData } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { createWorldReplicaSource } from '@forgeax/engine-ecs/replica';
import {
  copyMeshAttribute,
  createBoxGeometry,
  createMeshBuilder,
  createPrimitiveMesh,
  interleavedMesh,
  packMeshTangentFrame32,
} from '@forgeax/engine-geometry';
import {
  Materials,
  MeshFilter,
  MeshRenderer,
  type RenderTarget,
  type RenderTargetTextureSource,
} from '@forgeax/engine-render';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { KernelCompatPublicationReceiver } from '../kernel-compat-publication';
import { encodeRenderPublication, RENDER_WORLD_COMPONENTS } from '../publication/index';
import { createReceivedAssetTable } from '../publication/received-asset-table';
import {
  packedRowsEligible,
  type RenderPublication,
  trimToPackedRows,
} from '../publication/record';

function basePacket(overrides: Partial<RenderPublication>): RenderPublication {
  return {
    source: 'receiver-test',
    epoch: 1,
    revision: 1,
    base: 0,
    baseline: true,
    time: {
      delta: 1 / 60,
      elapsed: 1 / 60,
      maxDeltaSeconds: 0.1,
      unscaledDelta: 1 / 60,
      unscaledElapsed: 1 / 60,
      scale: 1,
    },
    sampleTimeSeconds: 1 / 60,
    temporalReset: false,
    transparentSort: { mode: 0, yzAlpha: 0 } as never,
    metadata: {
      cameras: [],
      auxiliaryCameras: [],
      cubeCameras: [],
      lights: {
        directional: undefined,
        directionalCount: 0,
        point: [],
        spot: [],
        rect: [],
        depthBias: undefined,
        normalBias: undefined,
        directionalShadowError: undefined,
        pointShadow: [],
        directionalCsmConfig: undefined,
        directionalCsmDirection: undefined,
      },
      environment: undefined,
      environmentReady: true,
      skylight: undefined,
      skylightCount: 0,
      skybox: undefined,
      skyboxCount: 0,
      fog: undefined,
      frustumStats: { culled: 0, total: 1 },
      visibilityStats: { explicitlyHidden: 0 },
      postProcessParams: new Map(),
    } as never,
    materials: [],
    retiredMaterials: [],
    templates: [],
    videoFrames: [],
    targets: [],
    targetSources: [],
    features: [],
    programs: [],
    upserts: new Uint32Array(0),
    removed: new Uint32Array(0),
    retiredJoints: new Uint32Array(0),
    transformEntities: new Uint32Array(0),
    transforms: new Float32Array(0),
    assets: [],
    assetPatches: [],
    retiredAssets: [],
    ...overrides,
  } as RenderPublication;
}

/** A source World with its registry, publishing replica deltas the way the publisher does. */
function createSource() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const replica = createWorldReplicaSource(world, RENDER_WORLD_COMPONENTS);
  let revision = 0;
  return {
    assets,
    world,
    publish(handles: readonly number[] = [], overrides: Partial<RenderPublication> = {}) {
      const read = replica.read();
      read.accept();
      revision += 1;
      return basePacket({
        revision,
        base: revision - 1,
        baseline: revision === 1,
        replica: read.delta,
        assets: handles.map((handle) => ({
          handle,
          revision: 1,
          value: assets.read(handle as never).unwrap() as never,
        })),
        ...overrides,
      });
    },
  };
}

function createTexture(source: ReturnType<typeof createSource>): number {
  return source.assets
    .create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: new Uint8Array(16),
    } as never)
    .unwrap() as number;
}

function spawnBox(source: ReturnType<typeof createSource>, mesh: number, material: number): void {
  source.world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      {
        component: GlobalTransform,
        data: { world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) },
      },
      { component: MeshFilter, data: { assetHandle: mesh } as never },
      { component: MeshRenderer, data: { materials: [material] } as never },
    )
    .unwrap();
}

/** The material the receiver holds for the one published renderable. */
function receivedMaterial(world: World): { readonly values: Record<string, unknown> } {
  const local = [...world.query({ read: [MeshRenderer] }).unwrap()][0]?.get(MeshRenderer)
    .materials[0] as number;
  expect(local).toBeGreaterThan(0);
  return (world.assets as AssetRegistry).read(local as never).unwrap() as never;
}

describe('KernelCompatPublicationReceiver', () => {
  it('admits a material again when the texture it names arrives in a later publication', () => {
    const receiver = new KernelCompatPublicationReceiver();
    const source = createSource();
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const texture = createTexture(source);
    const material = source.assets
      .create(
        Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: { texture } } as never),
      )
      .unwrap() as number;
    spawnBox(source, mesh, material);

    const accept = (packet: RenderPublication) => receiver.accept(encodeRenderPublication(packet));
    const first = accept(source.publish([mesh, material]));
    expect(first.ok).toBe(true);
    const world = first.unwrap();
    const boundTexture = () =>
      (receivedMaterial(world).values.baseColorTexture as { readonly texture?: number } | undefined)
        ?.texture;
    // A reference this side does not hold is dropped, never kept as the source's number.
    expect(boundTexture()).toBeUndefined();

    expect(accept(source.publish([texture])).ok).toBe(true);
    const bound = boundTexture();
    expect(bound).toBeGreaterThan(0);
    expect(
      ((world.assets as AssetRegistry).read(bound as never).unwrap() as { kind: string }).kind,
    ).toBe('texture');

    receiver.dispose();
    source.assets.dispose();
  });

  it('keeps a value patch on a material that samples a render target when the target changes', () => {
    let localSources = 0;
    const localTarget = {} as RenderTarget;
    const receiver = new KernelCompatPublicationReceiver({
      // A resized target gets a new texture source on this side.
      syncPublishedTargets: (targets, targetSources) => {
        localSources += 1;
        const source = {
          kind: 'render-texture-source',
          owner: 'receiver',
          id: localSources,
          source: 'target',
        } as unknown as RenderTargetTextureSource;
        return ok({
          targets: new Map(targets.map((row) => [row.token, localTarget])),
          targetSources: new Map(targetSources.map(() => ['publisher:1', source])),
        });
      },
    });
    const source = createSource();
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const token = { kind: 'render-texture-source', owner: 'publisher', id: 1, source: 'target' };
    // The contract declares the texture parameter; the published value samples the target.
    const material = source.assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: { texture: createTexture(source) },
        } as never),
      )
      .unwrap() as number;
    spawnBox(source, mesh, material);
    const target = {};
    const targets = (width: number) => ({
      targets: [{ id: 1, token: target, descriptor: { width, height: 4 } }],
      targetSources: [
        { token, target, options: { aspect: 'color', dimension: '2d', mipLevel: 0 } },
      ],
    });
    const accept = (packet: RenderPublication) => receiver.accept(encodeRenderPublication(packet));
    const first = source.publish([mesh], targets(4) as never);
    const sampled = {
      ...(source.assets.read(material as never).unwrap() as object),
      values: { baseColor: [1, 1, 1, 1], baseColorTexture: { source: token } },
    };
    const accepted = accept({
      ...first,
      assets: [...first.assets, { handle: material, revision: 1, value: sampled as never }],
    });
    expect(accepted.ok).toBe(true);
    const world = accepted.unwrap();
    const values = () =>
      receivedMaterial(world).values as {
        readonly baseColor: ArrayLike<number>;
        readonly baseColorTexture?: { readonly source?: { readonly id?: number } };
      };
    expect(values().baseColorTexture?.source?.id).toBe(1);

    const patch = {
      handle: material,
      base: 1,
      revision: 2,
      fields: { values: { baseColor: [0.25, 1, 0.25, 1], baseColorTexture: { source: token } } },
      removed: [],
      ranges: [],
    };
    expect(accept(source.publish([], { assetPatches: [patch], ...targets(4) } as never)).ok).toBe(
      true,
    );
    expect(Array.from(values().baseColor)).toEqual([0.25, 1, 0.25, 1]);

    // The target is resized: the material binds its new source and keeps the patched colour.
    expect(accept(source.publish([], targets(8) as never)).ok).toBe(true);
    expect(values().baseColorTexture?.source?.id).toBe(localSources);
    expect(localSources).toBeGreaterThan(1);
    expect(Array.from(values().baseColor)).toEqual([0.25, 1, 0.25, 1]);

    receiver.dispose();
    source.assets.dispose();
  });

  it('installs received-World systems once and reconciles them after each applied publication', () => {
    const calls: string[] = [];
    let installedWorld: World | undefined;
    let installedAssets: AssetRegistry | undefined;
    const receiver = new KernelCompatPublicationReceiver({
      worldSystems: [
        (world, assets) => {
          calls.push('install');
          installedWorld = world;
          installedAssets = assets;
          return {
            reconcile: () => {
              calls.push('reconcile');
            },
            dispose: () => {
              calls.push('dispose');
              return undefined;
            },
          };
        },
      ],
    });
    expect(calls).toEqual(['install']);
    const source = createSource();
    const mesh = source.assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as number;
    const material = source.assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1] } as never))
      .unwrap() as number;
    spawnBox(source, mesh, material);

    const first = receiver.accept(encodeRenderPublication(source.publish([mesh, material])));
    expect(first.ok).toBe(true);
    // The systems run on the World the receiver draws, with the registry it decodes into.
    expect(first.unwrap()).toBe(installedWorld);
    expect(first.unwrap().assets).toBe(installedAssets);
    expect(calls).toEqual(['install', 'reconcile']);
    expect(receiver.accept(encodeRenderPublication(source.publish())).ok).toBe(true);
    expect(calls).toEqual(['install', 'reconcile', 'reconcile']);

    receiver.dispose();
    expect(calls).toEqual(['install', 'reconcile', 'reconcile', 'dispose']);
    source.assets.dispose();
  });
});

it('admits transferred packed rows with secondary UVs and colors without duplicating channels', () => {
  const box = createBoxGeometry(1, 1, 1).unwrap();
  const uv1 = new Float32Array((box.attributes.position.length / 3) * 2).fill(0.25);
  const color = new Float32Array((box.attributes.position.length / 3) * 4).fill(0.75);
  const full = createMeshBuilder({ ...box, attributes: { ...box.attributes, uv1, color } })
    .build()
    .unwrap();
  for (const mesh of [full, interleavedMesh(full), packMeshTangentFrame32(full).unwrap()]) {
    expect(packedRowsEligible(mesh)).toBe(true);
    const trimmed = trimToPackedRows(mesh, copyAssetData);
    const received = structuredClone(trimmed, {
      transfer: [trimmed.vertices.buffer as ArrayBuffer],
    });
    expect(mesh.vertices.byteLength).toBeGreaterThan(0);
    const table = createReceivedAssetTable({
      assets: new AssetRegistry(),
      targetSource: () => undefined,
      preparedMesh: () => received,
    });
    try {
      table.accept(basePacket({ preparedAssets: [{ handle: 31, revision: 7 }] })).unwrap();
      expect(table.refused()).toEqual([]);
      expect(table.handles.has(31)).toBe(true);
      const local = table.mesh(31);
      if (!local) throw new Error('Expected a resident mesh');
      expect(local.attributes.tangentFrame?.constructor).toBe(
        mesh.attributes.tangentFrame?.constructor,
      );
      expect(local.attributes.uv1?.byteLength).toBe(0);
      expect(local.attributes.color?.byteLength).toBe(0);
      expect(copyMeshAttribute(local, 'uv1')).toEqual(uv1);
      expect(copyMeshAttribute(local, 'color')).toEqual(color);
    } finally {
      table.dispose();
    }
  }
});
