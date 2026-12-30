# Procedural & Hard-Surface Modeling

## Overview

> `@forgeax/engine/geometry` ([geometry-primitives.md](../../geometry/features/geometry-primitives.md)) = sync zero-WASM primitives & batching. `@forgeax/engine/modeling` = Rust-resident `Solid` ops (`sweep`, `shell`, `inset`, `bevel`, `loft`, `revolve`, `add`/`cut`/`intersect`, `smoothAdd`, `remesh`, `simplify`), per-face materials, auto-UVs, spatial checks, plus zero-WASM foliage/surface helpers ([foliage-and-surfaces.md](foliage-and-surfaces.md)).

Immutable `Solid` -> canonical `MeshAsset` (`attributeStorage: 'interleaved'`). Y-up, `+Z` front, meters, degrees, right-handed, deterministic.

- **Lifecycle & disposal:** `await loadModeling()` loads the unified `modeling_kernel.wasm` singleton (shared with `loadModelingFull()` from `@forgeax/engine/modeling/edit`; `loadModelingKernelPoly()` remains available for slim poly). Pure foliage/surface helpers emit `0 B` WASM. Keep build-time `*.pack.ts` baking separate from runtime plugin packs (`plugins: true`). Wrap work in `modelingScope((m) => ...)` (LIFO stack; do not interleave overlapping async scopes).

## Minimal Usage

```ts
import { loadModeling, modelingScope } from '@forgeax/engine/modeling';
await loadModeling();
const mesh = modelingScope((m) =>
  m.box([0.8, 0.5, 0.5]).bevel('all', { width: 0.015, segments: 2 }).unwrapUvs().toMeshAsset({ key: 'crate' }),
).unwrap();
```

```ts
// Curved Sensor Shroud (.pack.ts or runtime) — bevel vertical corners -> shell -> inset -> sweep -> horizontal torus
const out = modelingScope((m) => {
  const shroud = m.box([0.42, 0.3, 0.36], { material: 'alloy' })
    .bevel('vertical', { width: 0.025, segments: 2 })
    .shell({ thickness: 0.02, open: 'bottom' })
    .inset('front', { thickness: 0.025, depth: -0.02, material: 'glass' });
  const conduit = m.sweep(
    m.circle(0.016, { segments: 12 }),
    m.path([[0.21, 0.04, 0], [0.28, 0.08, -0.04], [0.24, 0.14, -0.1]], { smooth: true, segments: 8 }),
    { material: 'steel' },
  );
  const collar = m.torus(0.18, 0.014, { ringSegments: 24, sectionSegments: 16, rot: [90, 0, 0], at: [0, -0.15, 0], material: 'trim' }); // XY default -> rot X 90 for XZ
  const unit = m.join([shroud, conduit, collar]); // zero-boolean merge; preserves material slots
  if (!m.inspect(unit).unwrap().watertight) throw new Error('assembly check failed');
  return unit.unwrapUvs({ mode: 'box', scale: 0.5 }).finish({ key: 'shroud', normals: 'weighted' });
}).unwrap();
```

## Parameters & Defaults

- **`FaceDir`:** `'top'|'bottom'|'left'|'right'|'front'|'back'|'sides'|'vertical'|'all'` (`angleDeg: 15°`). On **faces**, `'vertical'` matches horizontal caps (`|n.y| >= cos`, use `'sides'` for walls); on **edges** (`bevel('vertical', ...)`), it matches vertical edges (`sharpOnly` off). **Apply `.rotate()` after semantic `bevel()`/`inset()`/`extrude()`**.
- **2D contours & paths** *(0 WASM)*: `rect(w,h,{radius?,center?,segments?})`, `circle(r,{segments?,center?})`, `poly(pts,{holes?})`, `path(pts3,{closed?,smooth?,segments?,parametrization?})` *(never `samples`; default `8`/span, `'centripetal'`)*.
- **Profile -> 3D** *(WASM)*: `extrude(prof,d,{axis?,steps?,bevel?,bevelSegments?,...trs})` *(`bevel < |d|/2`)*, `revolve(prof,{axis?,angleDeg?,segments?,closed?,...trs})` *(takes `Profile2D`, not `Vec2[]`; `segments: 24`; `closed: true` only for `r > 0`)*, `sweep(prof,path,{capped?,sharpAngleDeg?,profileScale?,twistDeg?,endProfile?,profiles?,rail?,frameMode?,up?,normalizedUv?,checkOverlap?,...trs})`, `loft(rings3d|profs2d,{height?,closed?,capped?,...trs})`.
- **Primitives & assembly** *(WASM; `at: Vec3[]` batch scatter)*: `box`, `plane`, `cylinder` (`24`), `sphere` (`24`), `cone` (`24`), `torus(R,r,{ringSegments:24,sectionSegments:16,angleDeg?,...trs})` *(XY default, `rot:[90,0,0]` for XZ)*, `capsule` (`16`). Use `m.join(parts)` for non-overlapping assembly; `.add()`/`.cut()`/`.intersect()` only for overlaps/voids.
- **`Solid` ops** *(TRS `{at?,rot?,scale?,pivot?}` = `T(at)·T(pivot)·Rz·Ry·Rx·S·T(-pivot)`)*:
  - CSG & xform: `.add`/`.cut`/`.intersect`/`.smoothAdd(s,{radius,voxelSize,band:2})`, `.translate`, `.rotate`, `.scale`, `.mirror`, `.array({kind:'linear'|'radial'|'points',...})`.
  - Finish & UV: `.material(slot,where?)`, `.bevel(where,{width,segments:1,angleDeg:15,dihedralDeg:25})`, `.inset(where,{thickness,depth?,region?,material?})`, `.extrude(where,d,{region?,material?})`, `.shell({thickness,open?,direction:'in'|'out'|'both',clamp:true})`, `.panelLine`, `.planeCut`, `.bend`/`.twist`/`.taper`/`.spherize`/`.smooth`/`.subdivide`/`.snapToLimit`, `.remesh`, `.simplify`, `.markSeams`, `.boxUvs`, `.unwrapUvs({mode?:'auto'|'lscm'|'box',strategy?:'planarFast'|'conformal'|'autoChart',seams?,scale?,...})`, `.packUvs`, `.lightmapUvs`, `.straightenUvs`.
  - Export: `.toMeshAsset({key,normals?:'weighted'|'smooth'|'autoSmooth'|'flat',sharpAngleDeg?,bevelBorrowDeg?,split?:'seams',storage?:'interleaved'|'separate'})` *(interleaved `asset.vertices` stride `12` floats = `pos[0..2], nrm[3..5], uv[6..7], tan[8..11]`)*, `.finish({key,normals?,sharpAngleDeg?,materials?})`.
- **Curved housings & checks:** Author curved housings as monolithic `loft` -> `.shell()` -> `.cut()` -> `sweep` trim; export lenses separately with `normals: 'smooth'`. Spatial checks (`Result`): `inspect`, `bounds`, `watertight`, `grounded`, `clearance`, `almostTouch`.
- **Zero-WASM foliage/surface helpers:** `createGrassTuftGeometry` *(default 20-blade radial domed tussock with hemisphere normals; prefer over `createRibbonGeometry` for grass tufts)*, `buildBranchSkeletonGeometry`, `createRibbonGeometry` (`crossCount <= 3`), `createParametricGridGeometry`, `transferLobeFieldNormals`/`bakeColorRamp`, `scatterOnLobeField`, `generatePhyllotaxisFrames`/`generatePolylineFrames`, `recomputeNormals`, `displaceGeometry`, `remapBoxFaceUvs`.
- **Legacy `/edit` & CLI:** `model()`, `sel`, `rig()`, `loadModelingFull()` live in `@forgeax/engine/modeling/edit` (also `/surface`, `/recipes`, `/bake`). CLI: `forgeax model render|validate|replay|diff|pose|interference`.

## Limits & Diagnostics

- **Poison-propagating `Result`:** Ops never throw mid-chain; first error skips downstream ops and returns structured `Result` (`code`, `expected`, `hint`, `detail.site`). Branch from intact base: `const safe = wide.error ? base.bevel('top', { width: 0.04 }) : wide`.
- **Bevel & shell clamping:** `bevel` before per-face materials; oversized widths clamp (`maxSafeEstimate = minDim * 0.25`). `shell` defaults `clamp: true` (check `solid.diagnostics.clamped`); `clamp: false` fails above `minDim * 0.4`.
- **Auto-UV behavior:** `revolve()` emits metric cylindrical side UVs + planar cap UVs by default. `toMeshAsset()` auto-box-projects only faces missing `uv0` (preserving authored/cylindrical/sweep UVs) — do not blanket-call `.unwrapUvs({ mode: 'box' })` over revolved anisotropic metal.
- **Rejections & runtime tips:** `revolve` rejects `closed: true` on `r <= 1e-9`; explicit `unwrapUvs({ strategy: 'conformal'|'autoChart' })` fails closed with zero fallback. Read loaded meshes via `assets.read(handle)` (no `.get()`); `createPlaneGeometry` faces `+Z` (rotate `Rx(-90°)` for XZ). Query signatures: `pnpm exec forgeax api loadModeling modelingScope Modeling Solid`.
