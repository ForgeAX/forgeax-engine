import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { HALL, LAMPS, lampZ } from './layout.ts';

export const MOTES_PACKAGE = definePackageId('019fb7ce-4800-7000-8000-000000000000');
export const motesEffect = () => AssetGuid.derive(MOTES_PACKAGE, 'vfx/lamp-motes');
const motesMaterial = () => AssetGuid.derive(MOTES_PACKAGE, 'material/mote');

/** Motes per lamp cone, and the cone they live in: apex at the shade, 23 degrees, down to 1.5 m. */
export const MOTES_PER_LAMP = 1300;
/**
 * Lamps whose cones carry motes: all but the one just inside the entrance. Seen from a few
 * metres below, its motes spread over half the frame like a starfield, not a lit cone.
 */
const MOTE_LAMPS = LAMPS - 1;
const CONE = Object.freeze({ halfAngleDeg: 15, floorClearance: 2.6 });
const coneHeight = HALL.lampY - CONE.floorClearance;
const coneRadius = coneHeight * Math.tan((CONE.halfAngleDeg * Math.PI) / 180);
/** Motes wander a little outside the cone before they fade: the bounds allow for it. */
const MARGIN = 1.5;

// One world-space emitter serves every lamp: a mote's lamp is its id modulo the lamp count.
// Every mote is born once and never dies; `lamp-motes.vfx.wgsl` derives its place, drift and
// fade from the effect clock, so the field is at its steady state on the first frame and is
// the same on every run.
export default definePack({
  schemaVersion: '2.0.0',
  packageId: MOTES_PACKAGE,
  name: 'Vault / Lamp Motes',
  build: () =>
    ok({
      'material/mote': Materials.unlit([1, 1, 1, 1]),
      'vfx/lamp-motes': {
        kind: 'particle-effect',
        source: {
          schemaVersion: 3,
          parameters: {
            // xyz of lamp 0's rim, w the spacing along -z..+z between lamps.
            lampLine: { type: 'vec4<f32>', default: [HALL.lampX, HALL.lampY, lampZ(0), lampZ(1) - lampZ(0)] },
            // x lamp count, y cone height, z tan(half angle), w brightness scale.
            cone: {
              type: 'vec4<f32>',
              default: [MOTE_LAMPS, coneHeight, Math.tan((CONE.halfAngleDeg * Math.PI) / 180), 1.3],
            },
          },
          emitters: [{
            id: 'lamp-motes',
            capacity: MOTE_LAMPS * MOTES_PER_LAMP,
            backend: { required: 'gpu' },
            space: 'world',
            bounds: {
              kind: 'aabb',
              min: [HALL.lampX - coneRadius - MARGIN, CONE.floorClearance - MARGIN, lampZ(0) - coneRadius - MARGIN],
              max: [HALL.lampX + coneRadius + MARGIN, HALL.lampY + 0.2, lampZ(MOTE_LAMPS - 1) + coneRadius + MARGIN],
            },
            simulationWhenCulled: 'pause',
            schedule: { rate: 0, bursts: [{ time: 0, count: MOTE_LAMPS * MOTES_PER_LAMP }] },
            program: { module: 'lamp-motes.vfx.wgsl' },
            renderers: [{
              kind: 'billboard',
              capacity: MOTE_LAMPS * MOTES_PER_LAMP,
              material: AssetGuid.format(motesMaterial()),
              blend: 'additive',
            }],
          }],
        },
      },
    }),
});
