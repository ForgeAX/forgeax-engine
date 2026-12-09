import { globSync } from 'node:fs';
import modelingCoverageDeferred from './core-coverage-modeling-deferred.json' with { type: 'json' };
import deferred from './core-validation-deferred.json' with { type: 'json' };

// Only workflow callers opt in. Local and full-profile runs retain every owner.
export function coreDeferredFiles(environment = process.env) {
  return environment.FORGEAX_CI_CORE_VALIDATION === '1' ? deferred.map(({ file }) => file) : [];
}

export function coreValidationFiles(files, environment = process.env) {
  const excluded = new Set(coreDeferredFiles(environment));
  return files.filter((file) => !excluded.has(file));
}

// Modeling owns the complete B-rep and quad kernel CI. Engine core retains
// public operators, mesh export and the consumer journeys. Authoring parameter
// sweeps have a representative here and remain available through full Coverage.
const modelingCoreWitnesses = new Set([
  ...[
    'bake',
    'bake-maps',
    'bevel',
    'blend',
    'boolean',
    'boolean-identity',
    'highlight-lines',
    'recipes',
    'uv-pack',
    'uv-tiles',
  ].map((name) => `packages/modeling/src/__tests__/${name}.unit.test.ts`),
  'packages/modeling/src/brep/__tests__/barrel.unit.test.ts',
  'packages/modeling/src/brep/query/__tests__/clearance.unit.test.ts',
  'packages/modeling/src/brep/__tests__/loft.unit.test.ts',
  'packages/modeling/src/brep/__tests__/e1e-plate-holes.unit.test.ts',
  'packages/modeling/src/brep/__tests__/brep-browser-smoke.unit.test.ts',
  'packages/modeling/src/brep/__tests__/brep-ops.unit.test.ts',
  'packages/modeling/src/brep/__tests__/serialize.unit.test.ts',
  'packages/modeling/src/brep/__tests__/tessellate.unit.test.ts',
  'packages/modeling/src/quad/__tests__/quad-subpath-api.unit.test.ts',
  'packages/modeling/src/quad/__tests__/quad-remesh.unit.test.ts',
]);
function modelingCoreOmissions() {
  const files = globSync(
    [
      'packages/modeling/src/{brep,quad}/**/*.unit.test.ts',
      'packages/modeling/src/__tests__/{bake*,bevel*,blend*,boolean*,highlight*,pipe-weld*,recipe*,thread-modeled,pin-joint,uv-*,seam-visibility}.unit.test.ts',
      'packages/modeling/examples/**/*.unit.test.ts',
    ],
    { cwd: new URL('../../', import.meta.url) },
  );
  const retained = new Set([
    ...modelingCoreWitnesses,
    ...modelingCoverageDeferred.map(({ retained }) => retained),
    ...dailyModelingStressFiles,
  ]);
  return files
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !retained.has(file))
    .sort();
}

// Browser and Dawn already own their separate profiles. Unit/integration files
// in the same reviewed list are deferred only by the coverage caller.
export function coreDeferredCoverageFiles(
  environment = process.env,
  { historicalModeling = false } = {},
) {
  if (environment.FORGEAX_CI_CORE_VALIDATION !== '1') return [];
  return [
    ...coreDeferredFiles(environment).filter((file) => !/\.(?:browser|dawn)\.test\.ts$/.test(file)),
    ...(historicalModeling
      ? []
      : [...modelingCoverageDeferred.map(({ file }) => file), ...modelingCoreOmissions()]),
  ];
}

// Whole authored demonstrations remain useful to their Modeling developer.
export const localModelingShowcases = Object.freeze([
  'packages/modeling/examples/mechanism-kit/__tests__/mechanism-kit.unit.test.ts',
  'packages/modeling/examples/wheel-rim/__tests__/wheel-rim.unit.test.ts',
  'packages/modeling/examples/ssi-nurbs-quadrics/__tests__/chain-closure.test.ts',
  'packages/modeling/examples/planar-boolean/__tests__/bracket.render.test.ts',
  'packages/modeling/examples/planar-boolean/__tests__/slot-and-pocket.render.test.ts',
  'packages/modeling/examples/planar-boolean/__tests__/union-intersection.render.test.ts',
  'packages/modeling/examples/c4carrier/__tests__/heavy-turret.unit.test.ts',
  'packages/modeling/examples/transforming-limb/__tests__/limb.unit.test.ts',
  'packages/modeling/examples/brep-clearance/__tests__/clearance.unit.test.ts',
  'packages/modeling/examples/hole-catalogue/__tests__/hole-catalogue.unit.test.ts',
  'packages/modeling/examples/loft/__tests__/showcase.unit.test.ts',
  'packages/modeling/examples/plate-holes/__tests__/plate-holes-render.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g3-clothing.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g4-hair.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g5-attach.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g6-apron.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g6-back-hair.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g6-bangs.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g6-faceted.import.integration.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g6-faceting.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g6-hair-tags.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g6-skirt.unit.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g7-charts.integration.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/g7-face.import.integration.test.ts',
  'packages/modeling/examples/maid-whale/__tests__/turnaround-structure.unit.test.ts',
  'packages/modeling/examples/mech-gt/__tests__/s7-motion.engine.integration.test.ts',
  'packages/modeling/examples/mech-gt/__tests__/s7-motion.unit.test.ts',
  'packages/modeling/examples/limb-choreography/__tests__/choreo.unit.test.ts',
  'packages/modeling/examples/c4carrier/__tests__/turret-uv.unit.test.ts',
  'packages/modeling/examples/c4carrier/__tests__/turret-seams.unit.test.ts',
  'packages/modeling/examples/brep-offset-solids/__tests__/render.unit.test.ts',
  'packages/modeling/examples/ssi-nurbs-plane/__tests__/render.test.ts',
  'packages/modeling/examples/ssi-nurbs-quadrics/__tests__/render.test.ts',
  'packages/modeling/examples/ssi-nurbs-nurbs/__tests__/render.test.ts',
  'packages/modeling/examples/trimmed-faces/__tests__/render.unit.test.ts',
]);

// Keep the original wall-clock limits on high-CPU geometry probes.
export const dailyModelingStressFiles = Object.freeze([
  'packages/modeling/src/brep/__tests__/e1/e1-corpus.unit.test.ts',
  'packages/modeling/src/brep/__tests__/ssi/intersect-nurbs-analytic-hook.unit.test.ts',
  'packages/modeling/src/__tests__/scan-motion-bound.unit.test.ts',
  'packages/modeling/src/__tests__/recipe-cable.unit.test.ts',
  'packages/modeling/examples/brep-query/__tests__/query.unit.test.ts',
]);
