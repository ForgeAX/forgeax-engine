import { expect, it } from 'vitest';
import { materialProgramInputs } from '../material-program-inputs';
import { defaultMaterialSnapshot } from '../render-system-extract';
import {
  requireWaterBodyBakedSources,
  waterMaterialNeedsSourceSnapshot,
} from '../water/material-admission';

const entryPoints = Object.freeze([
  { name: 'vs_main', stage: 'vertex' as const, bindings: Object.freeze([]) },
  { name: 'fs_main', stage: 'fragment' as const, bindings: Object.freeze([]) },
]);
const artifact = { paramSchema: undefined, program: { entryPoints } };

const material = {
  ...defaultMaterialSnapshot(7),
  materialShaderId: 'game::surface',
  passes: [{ name: 'forward', program: { module: 'game::surface' } }],
  materialProgramKeys: { forward: 'game::surface' },
};

it('does not classify an ordinary binding collision as a Water source requirement', () => {
  const reads = [
    { name: 'fs_main', stage: 'fragment' as const, bindings: [{ group: 2, binding: 24 }] },
  ];
  const ordinary = materialProgramInputs({ ...artifact, program: { entryPoints: reads } } as never);
  const water = materialProgramInputs({
    ...artifact,
    program: { entryPoints: reads },
    receipt: { systemInputs: { water: 'water-frame/3' } },
  } as never);
  if (ordinary === undefined || water === undefined) throw new Error('missing compiled inputs');
  expect(
    waterMaterialNeedsSourceSnapshot({ ...material, materialProgramInputs: { forward: ordinary } }),
  ).toBe(false);
  expect(
    waterMaterialNeedsSourceSnapshot({ ...material, materialProgramInputs: { forward: water } }),
  ).toBe(true);
  const system = { hasBakedQueryGrid: () => false } as never;
  const sources = [{ guid: 'body', generation: 3 }];
  expect(() => requireWaterBodyBakedSources(system, sources, [ordinary])).not.toThrow();
  expect(() => requireWaterBodyBakedSources(system, sources, [water])).toThrow(
    expect.objectContaining({ code: 'query-data-unavailable' }),
  );
});
