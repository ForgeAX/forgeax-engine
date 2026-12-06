// Unit tests for `#241` Kernel parity items:
//   1. DirectionalLight.contactShadowLength extraction & RenderProfile contactShadows veto.
//   2. EcsTerrainSync layer material revision, emissive sync, and baseColorTexture/emissiveTexture writeRange tracking.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStandardMaterialInput,
  type KernelStandardRenderObjectInput,
  ok,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { standardSurfaceParameters } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { samplerContribution } from '../../index';
import { extractWorldViewToKernel } from '../ecs-extract';
import { EcsTerrainSync } from '../ecs-terrain-sync';

describe('Kernel parity unit checks: contact shadow extraction and terrain layer appearance sync', () => {
  it('extracts DirectionalLight.contactShadowLength and forwards contactShadows profile veto', () => {
    const world = new World();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-1, -0.35, 0],
          intensity: 3,
          castShadow: false,
          contactShadowLength: 0.5,
        },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 2, 2]) } },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 30 }),
        },
      )
      .unwrap();

    const enabledView = extractWorldViewToKernel(world, {
      width: 128,
      height: 128,
      contactShadows: true,
    });
    expect(enabledView.lights[0]?.contactShadowLength).toBeCloseTo(0.5, 5);
    expect(enabledView.camera.contactShadows).toBe(true);

    const vetoedView = extractWorldViewToKernel(world, {
      width: 128,
      height: 128,
      contactShadows: false,
    });
    expect(vetoedView.lights[0]?.contactShadowLength).toBeCloseTo(0.5, 5);
    expect(vetoedView.camera.contactShadows).toBe(false);
  });

  it('tracks Terrain layer material updates and texture writeRange mutations in EcsTerrainSync', () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets });
    world.components.register(Terrain).unwrap();
    const tex = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        mips: { kind: 'none' },
        data: new Uint8Array([255, 255, 255, 255]),
      })
      .unwrap();
    const mat0 = assets
      .create({
        kind: 'material',
        parameters: standardSurfaceParameters([
          { name: 'baseColorTexture', type: 'texture' },
          { name: 'emissiveTexture', type: 'texture' },
        ]),
        colorSpace: 'linear',
        values: {
          baseColor: [1, 0, 0, 1],
          emissive: [1, 0, 0],
          emissiveIntensity: 1,
          baseColorTexture: tex,
          emissiveTexture: tex,
        },
        passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
      })
      .unwrap();
    const terrainAsset = assets
      .create({
        kind: 'terrain',
        columns: 2,
        rows: 2,
        subsectionVertices: 2,
        spacing: 2,
        heights: new Float32Array(4),
        weights: new Float32Array([1, 1, 1, 1]),
        layers: [{ material: mat0, blend: 'weight' }],
        materialEncoding: { kind: 'ids', maxWeightError: 0.01 },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([-1, 0, -1]) } },
        { component: Terrain, data: { asset: terrainAsset, forcedLod: 0 } },
      )
      .unwrap();

    const materials = new Map<KernelResourceKey, KernelStandardMaterialInput>();
    const meshes = new Map<KernelResourceKey, Float32Array>();
    const mockSource = {
      ensureMaterial(input: KernelStandardMaterialInput) {
        materials.set(input.key, input);
        return ok(1);
      },
      ensureMesh(input: { readonly key: KernelResourceKey; readonly vertices: Float32Array }) {
        meshes.set(input.key, input.vertices);
        return ok(1);
      },
      removeMesh(key: KernelResourceKey) {
        meshes.delete(key);
      },
    } as unknown as KernelSceneSource;

    const sync = new EcsTerrainSync(mockSource);
    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];

    sync.sync(world, upserts, removed);
    expect(upserts).toHaveLength(1);
    const matKey = upserts[0]?.materialKey as KernelResourceKey;
    expect(materials.get(matKey)?.emissive).toEqual([1, 0, 0]);

    assets.update(mat0, { values: { baseColor: [0, 0, 1, 1], emissive: [0, 0, 1] } }).unwrap();
    upserts.length = 0;
    sync.sync(world, upserts, removed);
    expect(upserts).toHaveLength(1);
    expect(materials.get(matKey)?.emissive).toEqual([0, 0, 1]);

    assets
      .writeRange(tex, {
        origin: { x: 0, y: 0 },
        size: { width: 1, height: 1 },
        data: new Uint8Array([0, 0, 0, 255]),
      })
      .unwrap();
    upserts.length = 0;
    sync.sync(world, upserts, removed);
    expect(upserts).toHaveLength(1);
    expect(materials.get(matKey)?.emissive).toEqual([0, 0, 0]);
  });
});
