# Cluster LOD and streamed geometry

## Overview

Use Cluster LOD when one mesh's visible parts span wide distances. Build replacement groups offline with `@forgeax/engine/import` (`buildClusterLod`, `encodeClusterLod`, or `buildClusterLodStreamingPackage`); main and shadow views pick detail independently and only swap a group once all required pages are resident. Start with ordinary meshes for small/rare assets and compare frame intervals and resident bytes at matched quality before opting in.

| Choice | Format / Mode | When to Use |
| --- | --- | --- |
| Monolithic resident clusters | `MeshAsset.clusterLod` (`FXCL` v1 / multi-section v2) | Whole cluster hierarchy fits in GPU memory; works in default Worker mode |
| Streamed root + detail pages | `MeshAsset.clusterLodRootPack` (`FXCR` root + `FXCP` pages) | Large streamed assets; requires single-realm mode (`renderer.clusterLodStreaming`) |
| Default Worker vs single-realm | Worker: read-only `gameHost.inspectRenderer({ fields: ['clusterLod', 'geometryInventory', 'profile'] })` | Single-realm (`workers: { engine: false, render: false, kernels: false }` + `inject: ['renderer']`) unlocks `setProfile`, `setViewportOutput`, and `clusterLodStreaming` |
| GPU traversal mode | `gpuTraversalMode: 'flat'` (default) vs `'hierarchy-frustum'` | `'hierarchy-frustum'` enables per-mesh spatial culling and optional `twoPassOcclusion` |

## Minimal Usage

Attach `clusterLod` (`FXCL`) or `clusterLodRootPack` (`FXCR` + coarse fallback vertices/indices) inside `.pack.ts` (pre-bake heavy meshes in a `predev`/`prebuild` script if offline building nears the 15 s dev `ScriptablePack` timeout). Configure `standardProfile` in `assets/project-configuration.ts` (mutually exclusive with starter `configuration`):

```ts
import { DEFAULT_STANDARD_PROFILE, type RenderProfile } from '@forgeax/engine/render';

const profile: RenderProfile = {
  ...DEFAULT_STANDARD_PROFILE,
  renderPath: 'deferred',
  gbufferFormat: 'default',
  visibilityBuffer: false,
  clusterLod: { enabled: true, targetPixelsPerEdge: 1.5 },
};
```

- **Instancing & fallback**: With Cluster LOD enabled, explicit `Instances` on a cluster mesh expand into one scene row per member and material section (including `> 32` members; budget rows and indirect commands). Members with unsupported scale or missing cuts keep ordinary mesh draws; HWRT uses the registered mesh/section with member transforms independently of the raster cut. Keep distinct meshes in separate instance streams.
- **Root-only streaming**: In single-realm mode, register a page fetcher per asset handle on `renderer.clusterLodStreaming` and forward its `AbortSignal` when loading `FXCP` pages. Pass `--viewport-debug-view` to `forgeax project build` to keep debug viewport modes in production builds.

## Parameters & Defaults

| `clusterLod` Option | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Opt eligible meshes into GPU cluster selection |
| `targetPixelsPerEdge` / `shadowTargetPixelsPerEdge` | `1.5` / `3` px | Main and shadow projected edge targets (smaller = finer) |
| `maxShadowInstances` | `256` | Caps shadow candidates per view (scenes may raise e.g. `512`) |
| `reuseShadowCuts` | `false` | Reuses submitted flat orthographic shadow index streams when inputs match |
| `gpuTraversalMode` | `'flat'` | `'flat'` or `'hierarchy-frustum'` (median-split spatial tree; 64-node workgroup stack pop) |
| `twoPassOcclusion` | `false` | Forward + `forwardPrepass: true` + `'hierarchy-frustum'` + single-section (`sectionCount === 1`) static Reverse-Z HZB culling & same-frame recovery |
| `compactVisibleReferences` | `false` | With `twoPassOcclusion`, emits 4-byte mesh-local cluster IDs (bit 31 = retest) and defers index copy to depth partitions; leave off for SW raster / full-record readers |
| `pooledIndexBytesPerRow` / `shareTierIndexHeadroom` | unset / `false` | Amortized IB budget (`4..67108864`, multiple of 4) for single-section main views (`failedFlag === 2` = pool exhausted -> full-mesh fallback); `shareTierIndexHeadroom` shares 4th-tier margin (`S + (N - 1) * ceil(S / M)` indices) |
| `splitSelectionCut` / `profileSelection` | `false` / `false` | Mutually exclusive main-only compute pass splits (`cut` + `traverse-emit-finish`, or 4-pass `{cut,traverse,emit,finish}` with GPU timing) |
| `cpuSelectionMode` / `motionHistoryMode` | full walk / `'cut-signature'` | Pair `'tier-proxy'` + `'rigid-transform'` to skip CPU cut walk (preserves rigid motion across LOD shifts; may underestimate capacity) |

### Asset and page ownership

Keep adjoining material regions in one source mesh (`FXCL` v1 single-material or v2 section-aware; `FXCR` resident root + integrity-checked `FXCP` pages). Camera and shadow demand share one geometry budget; if a page is late, invalid, or evicted, the last complete version stays visible. Buffer retirement waits for prior submissions referencing old buffers.

### Flat selection and shadow reuse

Flat emission assigns 4 clusters per 64-lane workgroup (leader reserves each span once; 16 lanes copy indices; rejected spans have length 0). For flat orthographic shadows (translation/rotation preserve projected scale), the controller compares packed scale, mode, section, leader, capacity, fallback, and projection words per slot on the same asset generation and publishes reusable streams only after successful submission. Perspective, hierarchical, and window-owned orthographic passes bypass reuse.

## Limits & Diagnostics

- **Budgets & memory**: Shadow reuse keys cost 36 B/slot (capped at 64 KiB/batch; `reusedShadowBatches` counts hits, `indexCopyBytes` excludes retained copies). Each batch buffer is capped at 64 MiB; above the 128K-triangle tier, padded estimates round in 128K-triangle steps. Views share one 64 MiB idle retention allowance (up to 2 frames). Always count simultaneous old + new streamed geometry during replacement and track unmet groups alongside peak bytes.
- **Pooled IB & two-pass HZB caveats**: With `mainDraw.pooledIndexCapacity`, host `selectedFirstIndex` is `0` — read indirect byte offset `+8` or GPU `selectedFirstIndex` (in **indices**). `twoPassOcclusion` bypasses moving/animated/reactive draws, multi-section meshes, custom viewports/scissors, external depth, visibility buffer, debug metadata, and shadows; builds a half-res min-depth pyramid (4 B/texel) after velocity. Check paired fallbacks before treating an empty selected command as culled.
- **Pixel attribution & debug views**: Request `requestObservation(['geometry-routing'])` before drawing, wait for the ready receipt, and inspect `geometryInventory` (matching frame/device/graph generations; keep readbacks off timing windows). Use `setViewportOutputMode` with `visibility-triangles` (winning visibility draw + primitive), `cluster-lod-clusters`, or `cluster-lod-levels` (relative to asset hierarchy limit, not shared metric error across assets). Debug triangles pack 3×u32 (`clusterOrdinal + 1`, `(localTri << 16) | level`, `errorBits`; stride `CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES`); `cluster-lod-vis-id.x` holds `clusterOrdinal + 1` (`0` = none, `0xffff0000` prefix = fallback), `.y` upper 12 bits = transient row contour, low 20 bits = group tag. At 2× upscaling (e.g. 1080p -> 4K), point sampling maps each 2×2 block to one source texel; investigate blank regions by checking `visibility-hit` and `cluster-lod-vis-id` on the same frame.
- **Kernel-only readback**: Ordinary games use `gameHost.inspectRenderer({ fields: ['clusterLod', 'geometryInventory'] })`. Internal kernel harnesses may await `readClusterLodGpuCounters()` (pick `main` with `isShadow === false`; `(submittedIndices + fallbackIndices) / 3` gives cluster indirect triangles, excluding ordinary draws) and `getClusterLodMainDraws()` (`instances[i].mainDraw`, `hzbEligible`, `selectedPasses`/`fallbackPasses`, `compactReferences`, `deferredExpansion`). Ticket-only native devices cap snapshots at 32 concurrent copies; await before advancing frames and keep off the hot path.
