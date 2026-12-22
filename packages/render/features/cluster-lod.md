# Cluster LOD and streamed geometry

## Overview

Use Cluster LOD for a mesh whose visible parts span a wide range of distances. Build the replacement groups offline. At runtime, the main camera and light views choose detail independently. A group replaces its coarse version only when all of its required pages are ready. Ordinary meshes can remain in the same scene.

The [native scene](../../../apps/showcase/alpine-crossing/README.md) exercises the complete path in a railway valley. Start with a whole mesh or authored sections for small or infrequently visible assets. Compare frame intervals and resident bytes at matched quality before opting in.

## Minimal Usage

Prepare a mesh with cluster data. Pass a standard profile like this one when configuring the renderer. The example keeps visibility-buffer reconstruction off so the cost of geometry selection can be measured separately.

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

With Cluster LOD enabled, the standard ECS bridge expands explicit `Instances` for a registered cluster mesh into one scene row per member and material section. Selection and culling use the parent world matrix multiplied by each local transform, including above 32 members. Budget for those rows and their indirect commands. A member with unsupported scale keeps its ordinary mesh draw. Meshes without cluster data and profiles with Cluster LOD disabled retain the usual spatial batching rules.

Depth and velocity use each retained member and section ID to look up the main view’s indirect draw pair. Frustum rejects skip that view’s prepass. A missing cut keeps the ordinary fallback. Hardware ray tracing uses the registered scene mesh and section with the same member transform, independent of the raster cut. Keep distinct source meshes in separate instance streams.

For a root-only start, provide the coarse vertices and indices with `clusterLodRootPack`. Use `renderer.clusterLodStreaming` when available. Register a page fetcher for each asset handle and forward the request's abort signal. The [scene setup](../../../apps/showcase/alpine-crossing/src/s05-fullscene.ts) demonstrates loading, budget changes and failure recovery. The [renderer setup](../../../apps/showcase/alpine-crossing/src/stage.ts) shows how to select a profile and wait for a ready frame.

## Parameters & Defaults

| Standard profile field | Default | Effect |
| --- | --- | --- |
| `clusterLod` | Off | Enable explicitly for eligible geometry. |
| `targetPixelsPerEdge` | 1.5 px | Main view target. A smaller value favors finer geometry. |
| `shadowTargetPixelsPerEdge` | 3 px | Shadow view target, evaluated in that view's projection. |
| `maxShadowInstances` | 256 | Limit shadow candidates per view. The scene explicitly uses 512. |
| `reuseShadowCuts` | false | Reuse submitted flat orthographic index streams when selection inputs match. |

### Asset and page ownership

Preserve adjoining material regions in one source mesh. The [importer regression](../../import/src/__tests__/cluster-lod-multimaterial.unit.test.ts) checks the boundary after simplification and validates the encoded ranges. The [binary contract](../../pack/src/cluster-lod-contract.ts) supports single-material v1 and section-aware v2. The [streaming packer](../../pack/src/cluster-lod-streaming-pack.ts) separates resident root data and its directory (FXCR) from individually checked pages (FXCP).

The [demand driver](../src/kernel/ecs-cluster-lod-fullscene-demand.ts) combines camera and shadow demand under a shared geometry budget. A detail page can serve several replacements. Keep rendering the last complete version if a required page is late, fails validation or is evicted. Resolve material slots against the current mesh revision. Only sections in the active cut produce draws. Retirement waits for prior submissions that still reference the old buffers.

### Flat selection and shadow reuse

Flat emission assigns four clusters to each 64-lane workgroup. A leader reserves each span once, then 16 lanes copy the indices. Workgroups stride across tiles on devices with a smaller dispatch limit. Rejected spans have zero length.

For flat orthographic shadows, translation and rotation do not change projected scale. The [controller](../../shader/src/kernel-srp/cluster-lod/cluster-lod-controller.ts) compares packed scale, mode, section, leader, capacity, fallback and projection words in each slot of the same asset generation. It publishes a reusable result only after successful submission, including the outer boundary of a composite frame. Transforms, visibility and shadow rendering keep updating. Perspective, hierarchical and window-owned orthographic passes bypass reuse.

## Limits & Diagnostics

- Reuse keys cost 36 bytes per allocated slot, capped at 64 KiB per batch. Larger active batches dispatch normally. The keys are released with their buffers. `reusedShadowBatches` counts hits and `indexCopyBytes` excludes retained indices.
- Account for old and new streamed geometry during replacement. Count textures, other meshes and render targets separately. Track unmet groups alongside peak bytes. A stable coarse view can still miss the requested detail.
- Keep ordinary geometry available for unsupported inputs and inspect fallback reasons. The visibility buffer is optional and has a separate admission decision.
- For pixel attribution, request `requestObservation(['geometry-routing'])` before drawing. Wait for a ready receipt to complete, then observe that same receipt. Inspect `geometryInventory` with its frame, device and graph generations. Missing or stale counters cannot establish pixel coverage. Keep readbacks outside timing windows.

### Recording geometry views

Use `setViewportOutputMode` with `visibility-triangles` for local triangle colors, `cluster-lod-clusters` for asset-local cluster colors, or `cluster-lod-levels` for relative coarseness within each asset. The level ramp uses the asset's hierarchy limit. A level color does not imply a common metric error across assets.

The debug viewport maps each output pixel center to the corresponding depth and ID texel with point sampling. At 1920×1080 internal resolution and 3840×2160 output, each 2×2 output block addresses one source texel. Keep the whole frame. Display encoding and dithering can still produce small differences inside a block.

| View | Source and coverage | Stable comparison |
| --- | --- | --- |
| Triangles | The winning visibility-buffer draw row and primitive. Selected draws resolve the emitted primitive through that frame's triangle metadata. Ordinary draws can also win. | Match the same asset generation, instance and local triangle. Include the source cluster for selected draws. Draw rows, mesh slices and emission offsets can move. |
| Clusters and levels | A separate debug raster tests cluster draws against the main depth. An ordinary mesh can occlude a cluster without writing a cluster ID. | Compare the same selected cluster before comparing colors. Changes in selection, depth shading and contours can change the displayed result. |

For selected draws, `cluster-lod-vis-id.x` holds the full asset-local cluster ordinal plus one. Zero denotes no cluster ID and the reserved `0xffff0000` prefix marks fallback. The upper 12 bits of `.y` distinguish scene rows for contours. They can wrap and cannot identify a persistent instance. The low 20 bits hold the group tag. Different objects can share a color. Row and material-bin views deliberately expose transient submission data.

A native DX12 comparison at the resolutions above preserved the main-view selection counts across 108 matched poses. Nine sampled image pairs showed restored detail in the lower-right quadrant. Cluster coverage remained partial in both versions. To investigate a blank region, check the same frame's `visibility-hit` draw row and `cluster-lod-vis-id` together. A winning selected draw with a missing cluster ID warrants investigation. Submission counts and screenshots alone cannot identify the winning primitive.

### Selection budget and GPU readback

The standard profile defaults to `gpuTraversalMode: 'flat'`. Set it to
`'hierarchy-frustum'` for a spatial hierarchy per mesh and a compact visible
list per slot. A node can discard fine clusters as replaced only when its
bounds cover every prerequisite of the consuming groups, including groups
outside that subtree. The builder propagates the enclosing sphere and
maximum error through the dependency graph.

Traversal pops up to 64 nodes from a workgroup stack per step.
The median split bounds stack storage by tree depth. The visible list can still
overflow. A failed slot uses its fallback range, which can be the entire source mesh.

Set `twoPassOcclusion: true` with `gpuTraversalMode: 'hierarchy-frustum'`
to test the main view's selected clusters against Reverse-Z depth. The option
defaults to off. It requires the desktop forward split velocity prepass to
prime the internal single-sample scene depth. It bypasses debug metadata,
multi-section plans, custom viewports and scissors, external depth, visibility
buffer rendering and shadow views. Moving draws keep their original cut.

The first frame and temporal resets keep the full cut. Subsequent frames
project static cluster bounds with the previous submitted jittered matrix.
A box entirely outside the previous viewport uses its clamped edge footprint
for prediction. A prediction can only defer a draw. An empty edge or equal
depth keeps it in the main pass. Bounds intersecting the viewport retain the
conservative footprint. The static depth prepass draws survivors.
A second test uses current jitter
and the new static depth to recover deferred clusters before velocity and
material passes. A stationary source whose cut history is invalid, including
after a brief frustum exit, can still be tested. Its surviving and recovered
indices draw together in the velocity pass with invalid motion. It cannot
seed static depth that frame. Moving, reactive, animated and invalid source
motion draws bypass the test. Each test keeps bounds crossing the near or far plane.
Uncovered depth cannot occlude. The recovery draw addresses only appended
indices. Final indirect pairs and GPU counters cover both phases once.
An empty selected command can mean frustum rejection or occlusion. Check
the paired fallback before counting it as empty.

The full selection still validates capacity and writes indices before
partitioning. The two phases reuse that allocation. Overflow retains the
original fallback. A single additional GPU buffer stores minimum depth
starting at half render extent, rounding each dimension up at each level
through 1×1, with four bytes per texel. It is rebuilt after velocity for
the next submitted frame. Allocation failure retains ordinary selection.
Measure the additional compute work against savings in all depth and
material consumers before enabling it for a scene.

The default `motionHistoryMode: 'cut-signature'` requires the CPU cut.
To estimate capacity without that full walk, pair `cpuSelectionMode: 'tier-proxy'`
with `motionHistoryMode: 'rigid-transform'`. This keeps rigid motion across
LOD changes and can underestimate capacity. GPU selection still uses the view's
error target. Check fallback draws when changing modes.

Static tables and source indices are shared per registered mesh generation.
Each view reserves output per instance and material section. Above the 128K
triangle tier, round the padded estimate up in 128K triangle increments, capped
by the aligned asset capacity. An explicit fourth-tier capacity override
preserves the requested aligned size. Pool matching strides together. The 64 MiB
limit bounds each batch buffer. Additional batches, views, retained slots and
generation replacements all contribute to peak memory. Before allocating for a
view, the controller releases excess chunks from earlier frames that the view
no longer needs. At frame end, all views share one 64 MiB allowance for unused
batches retained for up to two frames. Buffers referenced by this frame remain
live through submission. Active slots and pending destruction can exceed the
idle allowance.

After submission, await `readClusterLodGpuCounters()` on the kernel renderer.
Choose the `main` view with `isShadow === false`. Sum `submittedIndices` and
`fallbackIndices`, then divide by three for cluster-path indirect triangles.
These counts include the indirect instance count. They exclude ordinary draws
outside cluster admission and say nothing about pixel coverage. Missing readback
is unknown. Frame totals also include other views. Use `getClusterLodMainDraws()`
to locate the corresponding draw pairs. CPU estimates cannot detect GPU queue overflow.

For each main batch, inspect `instances[i].mainDraw` to correlate GPU slot
counts with the object ID, scene row, section, logical output capacity and
fallback range (in indices). The range describes the registered geometry,
which can differ from the source file. `hzbEligible` reports inclusion in
the prepared static test mask. Empty and failed slots can still bypass the test.

`selectedPasses` and `fallbackPasses` list encoder families that issued the
respective indirect command. For Forward with an auxiliary G-buffer, check
`forward`, `gbuffer` and the depth writer (`depth` or `velocity`). The two
halves can have different depth writers. Only include a half's triangle
count in a consumer budget if that family encoded it. A recovery command
reads only the appended range before finalization. Count static depth and
recovery together once using the restored pair. These lists describe CPU
command encoding, not GPU completion or fragment visibility. Do not add
material and depth totals to the main-view selection count.

On ticket-only native devices, await the snapshot before advancing the frame.
The controller limits a snapshot to 32 concurrent copies to leave room in the
native completion table. A concurrent request or a frame change before all
copies start returns no snapshot. After a timeout, later calls drain expired
tickets before issuing new copies. Keep this diagnostic off the frame hot path.
