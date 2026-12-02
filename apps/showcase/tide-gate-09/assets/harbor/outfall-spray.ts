import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { World } from '@forgeax/engine/ecs';
import { createMeshBuilder } from '@forgeax/engine/geometry';
import {
  Materials,
  MeshFilter,
  MeshRenderer,
  PointShapeValue,
  PointSizeUnitsValue,
  Points,
} from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import {
  basinLevel,
  dischargeSlots,
  filtrationSites,
  landingRun,
  outletPoint,
} from './discharge-layout.ts';

interface SprayParticle {
  readonly x: number;
  readonly z: number;
  readonly c: number;
  readonly s: number;
  readonly dx: number;
  readonly dz: number;
  readonly up: number;
  readonly life: number;
  readonly phase: number;
  readonly rate: number;
  readonly osc: number;
}

// Both banks share one dynamic mesh for airborne droplets. Foam stays on
// the moving water surface so its footprint follows the channel.
export function outfallSpray(
  world: World,
  assets: AssetRegistry,
): { advance(t: number): void; dispose(): void } {
  const particles: SprayParticle[] = [];
  const colors: number[] = [];
  const sizes: number[] = [];
  let state = 91459;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (const [x, z] of filtrationSites) {
    for (const [angle, width] of dischargeSlots) {
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      for (let j = 0; j < Math.round(43 * width + 17); j++) {
        const side = width * (rand() - 0.5) * 0.94;
        const down = landingRun + 0.16 * (rand() - 0.5);
        const [xx, , zz] = outletPoint(x, z, angle, side, down, 0);
        const dir = (rand() - 0.5) * Math.PI * 1.47;
        const speed = 0.24 + 1.33 * rand();
        const up = 0.58 + 2.07 * rand();
        const life = (2 * up) / 9.81;
        particles.push({
          x: xx,
          z: zz,
          c,
          s,
          dx: Math.cos(angle + dir) * speed,
          dz: Math.sin(angle + dir) * speed,
          up,
          life,
          phase: rand(),
          rate: 0.79 + 0.38 * rand(),
          osc: rand() * 6.283,
        });
        const tone = 0.37 + 0.42 * rand();
        colors.push(0.48 * tone, 0.68 * tone, 0.72 * tone, 0.48);
        sizes.push(0.12 + 0.44 * rand() ** 1.4, 0);
      }
    }
  }
  const pos = new Float32Array(particles.length * 3);
  function sample(t: number): void {
    for (let j = 0; j < particles.length; j++) {
      const p = particles[j]!;
      const phase = (t * p.rate) / p.life + p.phase;
      const cycle = Math.floor(phase);
      const a = phase - cycle;
      const age = a * p.life;
      const surge = 0.12 * Math.sin(cycle * 2.399 + p.osc);
      const swirl = 0.038 * Math.sin(a * 3.6 + p.osc) * a;
      const x = p.x + p.dx * age - p.s * (surge + swirl);
      const z = p.z + p.dz * age + p.c * (surge + swirl);
      pos[j * 3] = x;
      pos[j * 3 + 2] = z;
      pos[j * 3 + 1] = basinLevel(x, z) + 0.019 + p.up * age - 4.905 * age * age;
    }
  }
  sample(0);
  const mesh = assets
    .create(
      createMeshBuilder({
        attributes: {
          position: pos,
          color: new Float32Array(colors),
          uv1: new Float32Array(sizes),
        },
        submeshes: [{ topology: 'point-list', vertexCount: particles.length }],
      })
        .build()
        .unwrap(),
    )
    .unwrap();
  const material = assets
    .create(
      Materials.unlit([0.42, 0.58, 0.62, 0.54], {
        blendMode: 'additive',
        renderState: { depthWriteEnabled: false },
      }),
    )
    .unwrap();
  const entity = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: MeshFilter, data: { assetHandle: mesh } },
      { component: MeshRenderer, data: { materials: [material] } },
      {
        component: Points,
        data: {
          shape: PointShapeValue.soft,
          sizeUnits: PointSizeUnitsValue.world,
          size: 0.085,
          minPixelSize: 0,
        },
      },
    )
    .unwrap();
  const range = { attribute: 'position' as const, first: 0, values: pos };
  return {
    advance(t: number) {
      sample(t);
      assets.writeRange(mesh, range).unwrap();
    },
    dispose() {
      world.despawn(entity).unwrap();
      assets.release(material).unwrap();
      assets.release(mesh).unwrap();
    },
  };
}
