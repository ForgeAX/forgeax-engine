# Procedural & Hard-Surface Modeling

## Overview

`@forgeax/engine/modeling` is a deterministic, editable n-gon mesh modeling kernel for building hard-surface, architectural, vehicle, organic, and rigged `MeshAsset` outputs inside `*.pack.ts` builds using selectors, labeled operations, booleans, curves/surfaces, UVs, and texture bakes.

## Minimal Usage

```ts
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
```

## Parameters & Defaults

| Concept / API | Behavior & Invariants | Notes |
|:--|:--|:--|
| Coordinate system | Y-up, `+Z` front, meters, angles in degrees | `sel.facing('+y')` selects top faces |
| Selectors (`sel.*`) | Re-evaluated dynamically at every call (`tag`, `createdBy(label, role)`, `facing`, `edges.dihedral`, `largest().one()`) | Never cache raw face/vertex indices; empty selections fail with `model-selection-empty` (use `sel.all()` explicitly) |
| Shape operations | Primitives, `inset`, `extrude`, `shell`, `mirror`, `bevel`, booleans, `sweep`, `loft`, `pipeNetwork`, `subdivide`, NURBS, `voxel`/`remesh`/`simplify` | Magnitudes (`distance`, `thickness`, sizes, segments) have no implicit defaults |
| Materials, UVs & bakes | `m.attributes(faces, { material: slot })`, `m.uv.project` / `uv.unwrap` / `uv.auto`, `bakeMaps` | Topology edits clear UVs on new faces—project/unwrap after the last edit (`finish()` requires complete `uv0`) |
| Rigs & runtime rebuild | `rig` exports part meshes, scene, and clip; browser runtime rebuild calls `await loadModelingKernelPoly()` + `assets.replace()` | Declare `sceneComponents` on the Pack when exporting a rig scene |
| Visual inspection CLI | `forgeax model render --source <file>.pack.ts --materials auto --json`, `validate`, `replay`, `diff`, `pose`, `interference` | `model render` defaults to `--materials palette`; pass `--materials auto` to bind `material/<slot>` outputs |

## Limits & Diagnostics

- The first operation error poisons the session and surfaces in `finish()` with `code`, `hint`, and `detail.site = { op, opIndex, label }`; wrap speculative branches in `m.try(() => ...)`.
- Budgets: 15 s Pack build, 60 s `forgeax model` rebuild, ~100 ms runtime rebuild; offload heavy jobs to cooked `MeshJob` / `AssetsJob` (`model-work-budget`).
- Keep modeling deterministic (no `Date`, `Math.random`, or `fetch`).
- See `packages/engine/examples/modeling-helmet.pack.ts`, `packages/modeling/README.md`, `packages/modeling/reference/`, and `packages/modeling/knowledge/`.
