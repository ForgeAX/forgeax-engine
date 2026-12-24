# Procedural & Hard-Surface Modeling

## Overview

> **Which package?** Use `@forgeax/engine/geometry` (feature doc `assets-geometry-primitives.md`, source [geometry-primitives.md](../../geometry/features/geometry-primitives.md)) for sync, zero-WASM primitives, 2D contour extrusions with `{ holes }`, sweeps, parametric grids, TRS/between transforms, and `GeometryBatcher`. Use `@forgeax/engine/modeling` when you need topology operations (`boolean`, `inset`, `extrude`, `bevel`, `shell`), NURBS/lofting, per-face materials, or auto-UVs.

`@forgeax/engine/modeling` is a deterministic, editable n-gon mesh modeling kernel for walls with arched/window cutouts (`boolean`), recessed coffers/doorways/panels (`inset` + `extrude`), multi-material beveled shells (`bevel` + per-face `material`), NURBS/lofted surfaces, rigs, auto-UVs, and texture bakes. It supports both zero-runtime-WASM build-time cooking in `*.pack.ts` (`m.finish({ key })`) and on-demand browser/Worker runtime mesh generation (`await loadModelingKernelPoly()` + `m.toMesh()`).

## Minimal Usage

### Single-file multi-asset architectural Pack (`*.pack.ts`, zero runtime WASM)

```ts
import { model, sel } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('01900000-0000-7000-8000-00000000a0de'),
  build: () => {
    // 1) Wall with an arched doorway cutout via boolean('difference'):
    const wall = model();
    wall.box({ size: [4.0, 3.2, 0.35], center: [0, 1.6, 0], tag: 'wall' });
    const arch = model();
    arch.box({ size: [1.4, 1.8, 0.8], center: [0, 0.9, 0] });
    const archTop = model();
    archTop.cylinder({ radiusTop: 0.7, radiusBottom: 0.7, height: 0.8, radialSegments: 24 });
    archTop.transform(sel.all(), [1, 0, 0, 0, 0, 0, -1, 1.8, 0, 1, 0, 0]);
    arch.boolean('union', archTop);
    wall.boolean('difference', arch, { label: 'arch-cut', material: 'trim' });
    wall.attributes(sel.edges.dihedral('>', 40), { sharp: true });
    wall.uv.project({ mode: 'box', scale: 0.5 });

    // 2) Recessed coffer / doorway panel with inset + extrude + bevel + per-face material:
    const coffer = model();
    coffer.box({ size: [1.6, 2.2, 0.16], tag: 'frame' });
    coffer.inset(sel.tag('frame').and(sel.facing('+z', 10)).one(), {
      thickness: 0.14,
      region: 'merged',
      label: 'recess',
    });
    coffer.extrude(sel.createdBy('recess', 'inner'), {
      distance: -0.06,
      region: 'merged',
      label: 'panel',
    });
    coffer.bevel(sel.edges.dihedral('>', 60), { width: 0.015, segments: 2 });
    coffer.attributes(sel.edges.dihedral('>', 40), { sharp: true });
    coffer.attributes(sel.createdBy('panel', 'top'), { material: 'inlay' });
    coffer.uv.project({ mode: 'box', scale: 0.5 });

    return {
      ...wall.finish({ key: 'arch-wall', normals: { mode: 'weighted' } }).unwrap(),
      ...coffer.finish({ key: 'coffer-panel', normals: { mode: 'weighted' } }).unwrap(),
    };
  },
});
```

### Browser / Worker runtime generation (`loadModelingKernelPoly` + `m.toMesh`)

```ts
import { loadModelingKernelPoly, model, sel } from '@forgeax/engine/modeling';

// Initialize the lightweight polyhedral WASM kernel once at startup in browser/Worker code:
await loadModelingKernelPoly();

const m = model();
m.cylinder({ radiusTop: 0.3, radiusBottom: 0.35, height: 0.6, radialSegments: 24, tag: 'body' });
m.inset(sel.tag('body').and(sel.facing('+y', 10)).one(), {
  thickness: 0.04,
  region: 'merged',
  label: 'rim',
});
m.extrude(sel.createdBy('rim', 'inner'), {
  distance: -0.45,
  region: 'merged',
  label: 'cavity',
});
m.attributes(sel.edges.dihedral('>', 45), { sharp: true });
m.uv.project({ mode: 'box', scale: 1 });

const mesh = m.toMesh({ normals: { mode: 'weighted' } }).unwrap().mesh;
// Register with AssetRegistry: const handle = assets.create(mesh);
void mesh;
```

## Parameters & Defaults

| Entry / Subpath | Key Exports | Role & Invariants |
|:--|:--|:--|
| `@forgeax/engine/modeling` | `model`, `sel`, `path`, `rig`, `region2d`, `sketch`, `loadModelingKernelPoly`, `loadModelingKernel` | Editable mesh session (`box`, `cylinder`, `extrudePolygon`, `revolve`, `inset`, `extrude`, `bevel`, `shell`, `mirror`, `boolean`, `sweep`, `loft`, `subdivide`, `transform`, `attributes`, `uv`, `toMesh`, `finish`), dynamic selectors, and WASM kernel loaders (`loadModelingKernelPoly` for lightweight runtime polyhedral ops, `loadModelingKernel` for full NURBS/voxel/bake tier) |
| `@forgeax/engine/modeling/surface` | `nurbs`, `blendSurfaces`, `splitAlong`, `resolveLayout`, `subdivisionLimit`, `checkSurfaceQuality`, `draft` | NURBS curves/surfaces, surface blending and splitting, patch layout resolution, and curvature/continuity inspection |
| `@forgeax/engine/modeling/recipes` | `arrayGeometry`, `buildPipeNetwork`, `addSupportLoops`, `cutPanelLine`, `growStrands`, `buildLowpoly`, `extrudeDrawingContour`, `intersectThreeView`, `validateMesh` | High-level multi-operation modeling recipes, ortho-drawing hull intersection, and mesh validation helpers |
| `@forgeax/engine/modeling/bake` | `bakeMaps`, `bakeLowpoly`, `textureFrom`, `normalFromHeight`, `normalTexture`, `decalTexture`, `mipChain`, `proceduralMaterials` | High-to-lowpoly map baking, procedural CPU textures/height-to-normal maps, and PBR material generators |
| Coordinates & selectors | Y-up, `+Z` front, meters, degrees; `sel.tag`, `sel.createdBy(label, role)`, `sel.facing`, `sel.edges.dihedral`, `sel.all()` | Selectors re-evaluate dynamically at every operation; never cache raw face/edge indices. Magnitudes (`distance`, `thickness`, sizes, segments) have no implicit defaults |
| Materials & UVs | `m.attributes(faces, { material })`, `m.uv.project` / `m.uv.unwrap` / `m.uv.auto` | Topology edits clear UVs on newly created faces; project or unwrap after the last topology edit (`finish()` / `toMesh()` require complete `uv0`) |
| Inspection CLI | `forgeax model render --source <file>.pack.ts --materials auto --json`, `validate`, `replay`, `diff`, `pose`, `interference` | `model render` defaults to `--materials palette`; pass `--materials auto` to bind `material/<slot>` outputs |

## Limits & Diagnostics

- The first operation error poisons the session and surfaces in `finish()` or `toMesh()` with `code`, `hint`, and `detail.site = { op, opIndex, label }`; wrap speculative branches in `m.try(() => ...)`.
- Empty selections fail closed with `model-selection-empty`—pass `sel.all()` explicitly when targeting every face.
- `m.boolean(kind, operand, options)` uses `'union'`, `'difference'`, `'intersection'`, or `'split'` on closed outward-facing operands.
- Budgets: 15 s Pack build, 60 s `forgeax model` rebuild, ~100 ms runtime rebuild (`model-work-budget`).
- Keep modeling deterministic (no `Date`, `Math.random`, or `fetch`).
- Use `pnpm exec forgeax api "model,Model,sel,path"` to inspect full signatures.
