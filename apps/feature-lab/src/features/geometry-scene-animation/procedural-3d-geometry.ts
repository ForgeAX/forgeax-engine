import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { EntityHandle } from '@forgeax/engine/ecs';
import {
  createCapsuleGeometry,
  createConeGeometry,
  createPrimitiveMesh,
  createTorusGeometry,
} from '@forgeax/engine/geometry';
import { loadModeling, type ModelingError, modelingScope } from '@forgeax/engine/modeling';
import { MeshFilter } from '@forgeax/engine/render';
import type { AssetError, MeshAsset, Result } from '@forgeax/engine/types';
import { defineFeature } from '../../lab/feature';
import { spawnMesh, spawnStage, standard } from '../../lab/stage';

export default defineFeature({
  title: '3D procedural geometry',
  catalog: '3D Procedural Geometry',
  kind: 'visual',
  summary:
    'Pure geometry factories (torus, cone, capsule) and composable Rust-resident Solid ops (sweep, revolve) return Result<MeshAsset> with tangents and AABB; AssetRegistry.create makes them drawable.',
  expect:
    'ON: a row of five distinct shapes - torus, cone, capsule, swept tube and revolved vase. OFF: every shape is replaced by the same unit cube.',
  async setup({ world }) {
    const primitiveAssets = world.assets;
    if (!(primitiveAssets instanceof AssetRegistry))
      throw new Error('Scene requires its runtime asset owner');

    const stageCube = primitiveAssets.create(createPrimitiveMesh('cube').unwrap()).unwrap();

    const sceneAssets = world.assets;
    if (!(sceneAssets instanceof AssetRegistry))
      throw new Error('Scene requires its runtime asset owner');

    await loadModeling();
    spawnStage(world, { eye: [0, 2.2, 7], target: [0, 0.7, 0] });
    const built: [string, Result<MeshAsset, AssetError | ModelingError>][] = [
      ['torus', createTorusGeometry(0.4, 0.15, 24, 12)],
      ['cone', createConeGeometry(0.45, 1, 24)],
      ['capsule', createCapsuleGeometry(0.3, 0.6, 6)],
      [
        'sweep',
        modelingScope((m) =>
          m
            .sweep(
              m.circle(0.12, { segments: 12 }),
              m.path([
                [0, 0, 0],
                [0.3, 0.5, 0],
                [0, 1, 0.2],
                [-0.3, 1.3, 0],
              ]),
            )
            .unwrapUvs()
            .toMeshAsset({ key: 'feature-lab-sweep' }),
        ),
      ],
      [
        'revolution',
        modelingScope((m) =>
          m
            .revolve(
              m.poly([
                [0.1, 0],
                [0.45, 0.2],
                [0.25, 0.7],
                [0.35, 1.1],
              ]),
              { segments: 24 },
            )
            .unwrapUvs()
            .toMeshAsset({ key: 'feature-lab-revolution' }),
        ),
      ],
    ];
    const colors: readonly (readonly [number, number, number, number])[] = [
      [1, 0.2, 0.2, 1],
      [1, 0.7, 0.1, 1],
      [0.3, 1, 0.3, 1],
      [0.5, 0.3, 1, 1],
      [1, 0.3, 0.9, 1],
    ];
    const entities: {
      entity: EntityHandle;
      mesh: import('@forgeax/engine/types').AssetHandle<'mesh'>;
    }[] = [];
    built.forEach(([name, result], index) => {
      if (!result.ok) {
        console.warn(`[feature-lab] ${name} geometry failed: ${result.error.code}`);
        return;
      }
      const mesh = sceneAssets.create(result.value).unwrap();
      const x = (index - 2) * 1.25;
      const lift = name === 'torus' ? 0.6 : name === 'capsule' ? 0.6 : 0;
      const entity = spawnMesh(
        world,
        mesh,
        standard(world, { baseColor: colors[index] ?? [1, 1, 1, 1], roughness: 0.4 }),
        {
          pos: [x, lift, 0],
        },
      );
      entities.push({ entity, mesh });
    });
    return {
      toggle(on) {
        for (const { entity, mesh } of entities) {
          world.set(entity, MeshFilter, { assetHandle: on ? mesh : stageCube } as never);
        }
      },
    };
  },
});
