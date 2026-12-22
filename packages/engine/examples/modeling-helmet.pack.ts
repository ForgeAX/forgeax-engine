import { model, sel } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('01900000-0000-7000-8000-00000000a0de'),
  parameters: [{ name: 'depth', type: 'f32', default: 0.03, minimum: 0.005, maximum: 0.1 }],
  build: ({ values: p }) => {
    const m = model();
    m.box({ size: [0.42, 0.3, 0.36], tag: 'shell' });
    m.inset(sel.tag('shell').and(sel.facing('+z', 10)).largest().one(), {
      thickness: 0.02,
      region: 'merged',
      label: 'visor',
    });
    m.extrude(sel.createdBy('visor', 'inner'), {
      distance: -p.depth,
      region: 'merged',
      label: 'visor-depth',
    });
    m.attributes(sel.edges.dihedral('>', 40), { sharp: true });
    m.uv.project({ mode: 'box', scale: 0.5 });
    m.attributes(sel.createdBy('visor-depth', 'top'), { material: 'glow' });
    return m.finish({ key: 'helmet', normals: { mode: 'weighted' } });
  },
});
