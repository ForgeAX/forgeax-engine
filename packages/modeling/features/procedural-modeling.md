# Procedural & Hard-Surface Modeling

## Overview

> `@forgeax/engine/geometry` ([geometry-primitives.md](../../geometry/features/geometry-primitives.md)) = sync zero-WASM primitives, TRS/between transforms, `GeometryBatcher`. `@forgeax/engine/modeling` = Rust-resident topology ops (`sweep`, `shell`, `inset`, `bevel`, `loft`, `revolve`, `boolean`, `remesh`, `simplify`), per-face materials, auto-UVs, spatial checks.

Immutable `Solid` handles -> canonical `MeshAsset` (`attributeStorage: 'interleaved'`). Y-up, `+Z` front, meters, degrees, right-handed; deterministic (no `Date`, `Math.random`, `fetch`).

- **Lifecycle:** `await loadModeling()` loads **only** lean `modeling_kernel_core.wasm` (1,010,087 B / 423,304 B gz, 48 exports, `0 B` `modeling_kernel.wasm`) into its own `solidCachedExports` slot. For legacy `model()`/`sel`/`rig`/NURBS/bake, call `await loadModelingFull()` from `@forgeax/engine/modeling/edit` (`full`: 6,411,234 B / 2,561,336 B gz; `poly`: 2,016,776 B / 833,436 B gz; coexists cleanly—no unload needed).
- **Disposal:** always use ES2022-safe `modelingScope((m) => ...)` (sync/async); frees every handle in `finally`.

## Minimal Usage

```ts
import { loadModeling, modelingScope } from '@forgeax/engine/modeling';
await loadModeling();
const mesh = modelingScope((m) =>
  m.box([0.8, 0.5, 0.5]).bevel('all', { width: 0.015, segments: 2 }).unwrapUvs().toMeshAsset({ key: 'crate' }),
).unwrap();
```

```ts
// Curved Sensor Shroud (.pack.ts or runtime) — shell + sweep + inset + horizontal torus + single-slot material
const out = modelingScope((m) => {
  const shroud = m.box([0.42, 0.3, 0.36], { material: 'alloy' })
    .bevel('all', { width: 0.025, segments: 2 })
    .shell({ thickness: 0.02, open: 'bottom' })
    .inset('front', { thickness: 0.025, depth: -0.02, material: 'glass' });
  const conduit = m.sweep(
    m.circle(0.016, { segments: 12 }),
    m.path([[0.21, 0.04, 0], [0.28, 0.08, -0.04], [0.24, 0.14, -0.1]], { smooth: true, segments: 8 }),
    { material: 'steel' },
  );
  const collar = m.torus(0.18, 0.014, { rot: [90, 0, 0], at: [0, -0.15, 0], material: 'trim' }); // XY by default -> rot X 90 for XZ
  const unit = m.join([shroud, conduit, collar]); // zero-boolean merge; preserves material slots
  if (!m.inspect(unit).unwrap().watertight) throw new Error('assembly check failed');
  return unit.unwrapUvs({ mode: 'box', scale: 0.5 }).finish({ key: 'shroud', normals: 'weighted' });
}).unwrap();
```

## Parameters & Defaults

- **`FaceDir`:** `'top'|'bottom'|'left'|'right'|'front'|'back'|'sides'|'vertical'|'all'` (cone `15°`, `bevel('all')` dihedral `25°`; `inset`/`extrude` default `region`: `'perFace'` for `'sides'|'vertical'|'all'`, else `'merged'`). **Apply `.rotate()` after semantic `bevel()`/`inset()`/`extrude()`** (direction masks evaluate in current orientation).
- **2D -> 3D** *(plain JS, 0 WASM)*: `rect(w,h,{radius?,center?})`, `circle(r,{segments?,center?})`, `poly(pts,{holes?})`, `path(pts3,{closed?,smooth?,segments?})` *(`segments`, never `samples`)*, `extrude(prof,d,{axis?,steps?,bevel?,bevelSegments?,...trs})`, `revolve(prof,{axis?,angleDeg?,segments?,closed?,...trs})` *(`closed:false` default for `[0,y]` solids; `true` only for `r>0` rings)*, **`sweep(prof,path,{capped?,sharpAngleDeg?,profileScale?:[start,end],twistDeg?,...trs})`** *(closed sweeps require `twistDeg` multiple of 360)*, `loft(rings3d|profs2d,{height?,closed?,capped?,...trs})`.
- **Primitives & Assembly** *(`at:Vec3[]` = 1 `mk_solid_scatter` call)*: `box(s|Vec3,trs?)`, `cylinder(r|[rT,rB],h,opts?)`, `sphere(r,opts?)`, `cone(r,h,opts?)`, **`torus(R,r,{segments?,tubeSegments?,...trs})`** *(XY plane / `+Z` axis by default; `rot:[90,0,0]` for horizontal XZ)*, `capsule(r,h,opts?)`. **`m.join(parts)`** for non-overlapping multi-part assembly (zero-boolean, preserves material slots); **`.add()`/`.cut()`/`.intersect()`** only for overlaps or voids.
- **`Solid` Ops** *(TRS `{at?,rot?,scale?,pivot?}` = `T(at)·T(pivot)·Rz·Ry·Rx·S·T(-pivot)`, no `Mat4x3`)*:
  - CSG: `.add(s,{material?,tolerance?})`, `.cut(s,{material?,tolerance?})`, `.intersect(s,{tolerance?})`, `.smoothAdd(s,{radius,voxelSize,band?,material?})`.
  - Xform: `.translate(v)`, `.rotate(deg,pivot?)`, `.scale(s|v,pivot?)`, `.mirror(axis,{weldDistance?})`, `.array({kind:'linear',count,step}|{kind:'radial',count,axis,center?,angleDeg?}|{kind:'points',at,rot?,scale?})` *(prefer `proto.bevel(...).array({kind:'points',at})`)*.
  - Finish: `.material(slot,dir?,angleDeg?)` *(single-material `{material:'x'}` or `.material('x','all')` emits `['x']` at slot `0`, no unused `'Default'`)*, `.bevel(dir,{width,segments?,angleDeg?,dihedralDeg?})`, **`.inset(dir,{thickness,depth?,region?,material?,angleDeg?})`**, `.extrude(dir,d,{region?,material?,angleDeg?})`, **`.shell({thickness,open?,direction?,clamp?,angleDeg?})`**, `.remesh({targetEdgeLength,iterations?})`, `.simplify({targetTriangles?,maxError?})`, `.unwrapUvs({mode?:'auto'|'lscm'|'box',seams?:'sharp',scale?,angleDeg?,resolution?,paddingPx?})`.
  - Export: `.toMeshAsset({key,normals?:'weighted'|'smooth'|'flat',sharpAngleDeg?,storage?:'interleaved'|'separate'})` *(canonical `'interleaved'`: stride **`12` floats** = `position[0..2]`, `normal[3..5]`, `uv[6..7]`, `tangent[8..11]`; `attributes.uv` is an empty placeholder buffer)*, `.finish({key,normals?,materials?})` *(`Result` fits `definePack().build`)*.
- **6 Spatial Checks (`Result`):** `inspect`, `bounds`, `watertight`, `grounded(s,targetY=0,tol=1e-3)`, `clearance(a,b)`, `almostTouch(a,b,[1e-4,0.01])`.
- **Zero-WASM foliage & surface helpers (root `@forgeax/engine/modeling`):** `buildBranchSkeletonGeometry`, `createRibbonGeometry` (`pivot:'base'|'center'|'top'`), `createParametricGridGeometry`, `transferLobeFieldNormals`/`bakeColorRamp`, `scatterOnLobeField`, `generatePhyllotaxisFrames`/`generatePolylineFrames`, `recomputeNormals`, `displaceGeometry`, `remapBoxFaceUvs`.
- **Legacy `/edit`, subpaths & CLI:** `model()`, `sel`, `rig()`, and `loadModelingFull()` live in `@forgeax/engine/modeling/edit` (also `/surface`, `/recipes`, `/bake`). CLI: `forgeax model render --source <f>.pack.ts --materials auto --json`, `validate`, `replay`, `diff`, `pose`, `interference`.

## Limits & Diagnostics

- **Poison-propagating errors:** ops never throw mid-chain; first failure skips downstream ops and returns `Result` at checks/export (`code`, `expected`, `hint`, `detail.site`). Fallback: `const safe = wide.error ? base.bevel('top', { width: 0.04 }) : wide`.
- **Self-healing clues:** `bevel(where)` reports a direction/orientation hint on `model-selection-empty` (not width reduction); `shell({ clamp: false })` emits `maxSafeEstimate` (`minDim * 0.4`); failed `cut`/`intersect` emits `gap`, `penetrating`, `targetBounds`, `toolBounds`.
- **Rejections:** `revolve` rejects `closed: true` on `r <= 1e-9` profiles; `unwrapUvs` rejects `seams: 'marked'`. Signatures: `pnpm exec forgeax api "loadModeling,modelingScope,Solid,Modeling"`.
