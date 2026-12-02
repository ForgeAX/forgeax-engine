import { textureFrom } from '@forgeax/engine/modeling';
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { OUTLET, outletLanding, outletMouth, RIVER } from '../env/dam-layout.ts';

// Spray and mist where the bottom outlet's jet lands (dam-layout.ts `OUTLET`): one
// world-space effect. Every puff is born once and loops forever; `outlet-spray.vfx.wgsl`
// derives its place from the effect clock, so the plume is at its steady state on the
// first frame.
export const SPRAY_PACKAGE = definePackageId('019fb7ce-4e00-7000-8000-000000000000');
export const outletSprayEffect = () => AssetGuid.derive(SPRAY_PACKAGE, 'vfx/outlet-spray');
const text = (key: string) => AssetGuid.format(AssetGuid.derive(SPRAY_PACKAGE, key));

export const SPRAY_COUNT = 1400;

export default definePack({
  schemaVersion: '2.0.0',
  packageId: SPRAY_PACKAGE,
  name: 'Highlands / Outlet Spray',
  build: () => {
    const land = outletLanding().at;
    const mouth = outletMouth();
    const puff = textureFrom(
      64,
      64,
      (x, y) => {
        const u = (x + 0.5) / 32 - 1;
        const v = (y + 0.5) / 32 - 1;
        const r = Math.hypot(u, v);
        const a = Math.max(0, 1 - r) ** 1.8;
        return [1, 1, 1, a];
      },
      { colorSpace: 'srgb' },
    ).unwrap();
    return ok({
      'texture/puff': puff,
      'material/puff': Materials.unlit([1, 1, 1, 1], { baseColorTexture: text('texture/puff') }),
      'vfx/outlet-spray': {
        kind: 'particle-effect',
        source: {
          schemaVersion: 3,
          parameters: {
            // xyz landing point on the river, w the jet's horizontal speed.
            landing: { type: 'vec4<f32>', default: [land[0], RIVER.waterY, land[2], OUTLET.speed] },
            // xyz the mouth, w the fall height.
            mouth: { type: 'vec4<f32>', default: [mouth[0], mouth[1], mouth[2], OUTLET.drop] },
          },
          emitters: [{
            id: 'outlet-spray',
            capacity: SPRAY_COUNT,
            backend: { required: 'gpu' },
            space: 'world',
            bounds: {
              kind: 'aabb',
              min: [land[0] - 45, RIVER.waterY - 2, land[2] - 25],
              max: [mouth[0] + 6, RIVER.waterY + 40, land[2] + 25],
            },
            simulationWhenCulled: 'pause',
            schedule: { rate: 0, bursts: [{ time: 0, count: SPRAY_COUNT }] },
            program: { module: 'outlet-spray.vfx.wgsl' },
            renderers: [{
              kind: 'billboard',
              capacity: SPRAY_COUNT,
              material: text('material/puff'),
              blend: 'alpha',
              softParticle: { fadeDistance: 2.5 },
              sorting: 'view-depth',
            }],
          }],
        },
      },
    });
  },
});
