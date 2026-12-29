import assert from 'node:assert/strict';
import { it } from 'node:test';
import { err } from '@forgeax/engine/types';
import pack from '../game.pack.ts';

it('builds the checker from a procedural surface with no texture inputs', async () => {
  const outputs = (
    await pack.build({
      packageId: pack.packageId,
      readByGuid: async () => err(new Error('Unexpected external asset lookup')),
    })
  ).unwrap();
  const floor = outputs['material/simblank-floor'];
  assert.ok(floor && floor.kind === 'material' && 'passes' in floor);
  assert.equal(floor.values?.cellMeters, 1);
  assert.equal(floor.values?.lineMeters, 0.018);
  assert.ok(floor.passes?.some((pass) => pass.program.moduleSlots?.surface === 'vc_ue5::proc_grid'));
  assert.ok(floor.parameters?.every((p) => !p.type.startsWith('texture')));
  assert.ok(!Object.values(outputs).some((a) => a.kind === 'texture' || a.kind === 'sampler'));
});
