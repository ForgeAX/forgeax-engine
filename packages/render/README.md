<!-- LANG-SWITCH -->
**Language**: **English** · [简体中文](README.zh-CN.md)

# `@forgeax/engine-render`

Retained field byte limits cover the complete numeric backing of samples and
canonical surface geometry. Each field snapshot counts a shared backing once;
instances of the same field share its snapshot. Admission precedes that field's
clone. Metadata and caller-held older snapshots have separate ownership.

## Direct mesh draw parameters

Attach `MeshDrawParameters` to selected mesh entities. The render components
plugin registers it for Scene loading. A standalone World can register it directly.
The eight finite floats populate `meshes[0].drawParameters` and
`meshes[0].drawParametersExtra` in a custom direct mesh vertex shader. Pass the
values through flat varyings when the fragment stage needs them. This contract
uses one row per renderable entity, shared by its submeshes and draw instances.
Use a direct mesh shader whose draw membership, depth and bounds are independent
of these values.

Ordinary ECS writes feed a separate change projection. A source publication
keeps the final value of each changed entity and omits identical values. Values
survive updates to sort order because the recorder addresses them by entity.
The render worker applies these rows with the scene publication and reuses the
direct mesh buffer and its dirty-slot upload. Render creates the projection
after the first ECS mutation of this component. Native recording reads the
eight scalar columns into synchronous scratch. An ordinary mesh with no
parameter component needs no temporary row. Both the local and Worker paths
compare the physical F32 values at the draw's buffer address, including edits
to a reused input array. Removing the component clears its previous GPU words.

## Quality budgets

App selects presets/device recommendations; Render owns their budget projection
in [quality.ts](src/quality.ts). Render requirements retain topology, lighting,
GI method and resource identity. Quality never enables a disabled effect or
writes back to scene components.

| Group | Consumed work budget |
|:--|:--|
| Resolution | Display CameraView scale, composed by minimum with author scale; UI and explicit targets retain their own extent |
| Shadows | Directional/Spot/Point map ceilings and directional cascades before fitting/allocation |
| Ambient occlusion | Quality and scale after camera AO authoring |
| Reflections | Opaque SSR quality, trace density, Hi-Z iteration and refine limits |
| Global illumination | Budgets within the authored gather route; exact remains exact |
| Volumetrics | Fog depth/tile/kernel and cloud view/shadow sample ceilings |
| Textures | Eligible GPU mip residency at construction; source downloads and CPU bytes are unchanged |
| Shading | Existing subsurface diffusion kernel quality; material model is unchanged |

High preserves the author upper bound. Low/medium are bounded work policies,
not measured device recommendations. Water SSR and probe update policies keep
their independent contracts. Precise `RenderQualityLimits` can tighten a tier.
Halving spatial trace density reduces the radiance and hit-reactivity descriptors
and dispatch. The view depth hierarchy retains its size.
`FrameReceipt.configurationRevision` is captured from the submitted compiled
scene graph, and is absent on UI-only output.

The installed graph's preflight invokes each typed scene preparation owner,
including its exact hidden-material raster PSOs, before encoding attachments.
Capture or texture readiness therefore cannot postpone those selected requests
until a later main pass. This is explicit scene demand, not optional global
variant warming; ordinary geometry and selected-entry contracts still apply.

`render-lit-material-and-scene-depth` is the native prepared/ordinary draw contract
for custom parameter schemas that consume scene lighting, Skylight IBL and the
before-pass depth snapshot. It retains the cooked parameter layout, supplies the
complete renderer-owned View/light resources, and appends only the declared IBL
inputs after the user binding region. Use the compiler-generated
`forgeax_material::lighting_inputs` module in authored WGSL. The separate
`render-standard-material-and-scene-depth` contract retains its fixed Standard
particle parameter prefix.
Custom pipelines pass `topology.materialSceneDepth` to `addTypedScenePass`
where the selected draws use this contract. An omitted or false flag leaves
that pass on its ordinary attachment and batching path.

## Internal Level render preparation

The internal `streamingMaterialRejection` helper reuses Render's Surface and
program semantics to reject blended, transmission, medium and sprite content
from static Scene preparation. This is content eligibility; actual graph,
resource, capacity and pipeline staging remains a separate owner obligation.

The internal `prepareMeshSourceSteps` reads a caller-owned inactive Scene roster
through the same Mesh extraction owner, without enabling its entities or reading
the frame environment. It captures fresh author visibility, reads prepared
GlobalTransform poses, owns Instances copies, and isolates candidate material
snapshots from the ordinary source cache. Routed extraction errors reject the
task rather than silently omitting required rows. The caller retains real asset
holds and guards the fixed roster, ancestor inputs, content and compiler facts.
Initial visibility capture and large per-member copies still count toward its
budget. These CPU results are data, not admission capabilities or native
readiness.

`SceneComposition.beginStagedGroup` privately drives that extraction for an
exact Scene roster observation, content lease and render-read session. It
admits closed-group rows into the existing SceneRows, canonical material cache
and Instances store. Ordinary source consumption reuses these same identities
after an adjacent controlled Scene switch; background work does not accept the
ordinary source cursor. Unsupported derived renderers reject preparation.
The task borrows the caller's real content lease until retirement. Composition
maintenance and disposal attempt safe retirement without another frame, retain
unconfirmed source-stop responsibilities and preserve independent cleanup errors.
A configured device without its actual Renderer resource adapter rejects at
entry. The actual Renderer now drives private Mesh/Texture preparation after
ordinary inactive extraction, with exact versions, submission leases, generated
mips and real completion signals. Cold Mesh and ordinary Texture allocations stay
unpublished during private preparation, then their original receipts commit at
Data handoff; existing same-version resources retain ordinary cache ownership. Cancelling waits
for queued work and advances exact resource retirement without new frames.
The same task now passes its real Mesh receipts, material snapshots and dispatch
through CameraViews to the existing candidate PSO owner. Local demand borrows
actual staged View inputs, source light adoption, fitted views and the retained
source session; no publication recipe is manufactured. Shared material demand
survives until its last ticket releases. View roster, graph, source and device
changes invalidate qualification. Cancellation waits for a late result and
releases it before physical resources, without requiring another frame.
Preparation checks progress guards per quantum, then performs full PSO receipt
qualification in the measured final resume. That synchronous cohort bookends
one physical/source observation and shares actual per-view demand facts while
still classifying every recipe and performing every real pipeline lookup.
The original View input/options, lane, probe demand, graph, owner roster and
preparation-hold revisions must remain valid; callbacks cannot wash invalidation
by recapturing newer facts. Nested checks reject, and finally closes all borrowed
observations. Individual ticket checks retain full freshness and liveness
validation. No observation survives a yield or becomes a second PSO cache.
This qualifies the original pre-Data read domain; actual C1 pass demand must
be qualified after Data handoff. Source Data does not grant Prepared.

Fixed local Source pipeline requests retain their pure geometry/material projection
until release. The existing request holds only a weak graph reference and records
the actual compiler artifact arguments/results. Reuse rechecks those selections,
graph and projection flags; qualification rechecks them again after actual native
PSO lookup. Source currency still covers all owned source, Mesh and Material inputs.
This preserves the existing hidden-execution retention without retaining a frame
or adding a PSO cache. Borrowed materials and publication/dynamic recipes retain
conservative rebuilding. Pure projection reuse grants no native row admission.

The same fixed Source projection can retain complete typed-producer lookup
arguments for immutable stock pass selectors. Qualification replays each actual
native lookup; it never retains a PSO result or a Ready conclusion. Pure copied
arguments are frozen, compiler reads must remain consistent, and both optional
resolver availability and actual returned artifact identities are observed.
The key includes all narrow geometry/view facts, actual entry selection, shadow
reflection demand, device capability inputs, UV count and consumed native state
fields. Graph/demand/native state observations are weak. Raw/custom selectors,
borrowed materials and publication/dynamic inputs retain ordinary construction.
Cancellation stops further native queries and release clears this data with the
projection. Extra retained request bytes and complete frame/memory cost remain
part of Level qualification; this optimization still grants no native admission.

Scalar qualification uses compile-time exhaustive geometry/view field vectors,
retaining value semantics, clipping copies and weak native identities without
building temporary comparison records. The owned argument copy is consumed by
actual native lookup during each request's preparation before its ticket is
issued; aggregate qualification still performs actual native queries. Recorder
invalidation is monotonic within that recording attempt, including seal-time
revalidation. An unretainable trace still needs current ordinary qualification.

The same Source task calls its actual GpuScene owner with final Scene-issued row
identities. It reserves disjoint physical addresses in the existing allocators,
without adding them to accepted high-water or active slot mappings, and encodes
primitive/instance metadata, material payloads and root/local transforms into private tables.
Cold Mesh/material descriptors and logical resource slots are reserved by the
same Inputs allocators, with task-owned copied words. Accepted Mesh geometry is
borrowed only with matching producer identity and revision; material borrowing
also checks the exact schema used to pack the accepted payload. Ordinary and
private paths share their ABI encoders and effective draw projection. The private
geometry can now enter its exact reserved Scene row through the existing
MeshFrame, without resolving the asset or capturing metadata again. This handoff
contains only the original reserved identity and geometry; authored snapshot
fields stay with Scene. Producer namespace/revision, current canonical geometry
and row ownership are checked before publication and after callback observation.
Actual Source now consumes this same geometry after the matching GPU
row/resource custody has transferred. The private
descriptor words now enter a task-private successor of the same Inputs resource
tree and numeric backing. Source uploads that root, its private pages and exact
Mesh/material descriptor words through the existing incremental upload algorithm.
Active mappings and accepted backing stay unchanged. Source/address currency
is independent from ordinary table catch-up:
old-world frames may dirty a valid candidate while its private Inputs tree is
constructed. Native binding preparation still requires both numeric uploads to
be current at the common boundary. Nonempty row preparation owns private targets
even when capacity does not grow. Ordinary
uploads/stamps dirty the baseline copy; catch-up preserves encoded intervals.
Each grant creates one table, copies at most 64 KiB, or encodes one pose/instance.
Inspect separates table write traffic and private descriptor extents from retained
native/CPU table bytes and uploaded bytes; Source separately reports the actual
Inputs buffer extent, root, private page bytes and uploaded bytes. These are not
a complete memory account.
Cancellation fences queued writes, retires exact private tables and returns one
address claim per grant without another frame. Partial resource claims enter the
same task's custody before constructors allocate. An unknown rollback faults its
owners and retains exact receipts; repeated retirement cannot claim success or
blindly repeat the failed release. Ordinary new allocations can land
beyond reserved addresses and require real backing growth; preparation does not
guarantee unchanged frame cost under arbitrary concurrent edits.

Capacity-only publication already hands off existing CameraViews/Production/View,
Material and Retained consumers. Actual Source first prepares ordinary allocation
shapes, numeric rows and resource claims, commits its original physical receipts,
then consumes the matching Inputs/table/binding handoff. Scene's original row
publication adopts the same addresses, packed versions and geometry. Data currency
checks actual allocation stamps and resource claims across coherent later table
replacement. Execution stays closed; App still refuses complete native preparation.

Retirement detaches at most one Source row per grant and observes a fresh fence
after final clear uploads before returning claims. Clean disposed settlement
excludes every unknown disposal/retirement fault. Cold physical eviction checks
the current exact ResourceScope closure and rechecks lifetime ownership after
qualification callbacks. Shared current consumers retain the same native object.
These are Data ownership rules, not C1 or complete cost qualification.

The original Scene/storage/source guards and native failure responsibility remain.
Before Data publication, Source drives actual Camera/Production View address
preparation. Private batches/counters and compute groups grow to the Source table
envelope; the exclusive final quantum copies latest history/order/Skin state and
patches moving offsets while retaining raster storage and graph topology.
Ordinary frames can update the accepted plan during this preparation while
the View's physical storage and binding facts remain current. View
retirement journals exact native receipts, destroys one buffer per turn after its
fence, and retains unknown failures. Source waits for the captured cohort before
releasing Input/Capacity custody, including without future frames.

Surface frame records use the full filtered candidate index, independently of
physical Scene address extent. Equivalent direct-address mappings retain their
buffer/groups; page/schema/device validation, content upload and consumption
remain mandatory. The material binding owner retains the actual fixed graph
variants (including backdrop/raw-depth/nearest-layer views) and transfers their
Scene table bindings. The existing mesh binding owner also captures imperative
clustered groups; migration no longer depends on a retained render bundle.
Graph observations are separate when two live graphs share one native group.
Native callbacks, new variants, empty-to-nonempty rosters and retirement can
invalidate a private cohort; ordinary native results recheck the original graph
before returning. Graph retirement removes its binding index. Imported/dynamic
views do not acquire fixed-view qualification. Target View/Pass/topology,
first-Level bootstrap and full frame/memory/budget acceptance remain incomplete. Cold Mesh
packing and native creation also retain synchronous work; one asset per grant
does not establish its bound. Execution and public Prepared remain refused.

Cold native View creation now has one recipe shared by ordinary synchronous
construction and continuable preparation. The latter advances one native
layout/module call at a time and waits for actual completion of the eight
compute pipelines; a synchronous-only backend does not qualify that preparation.
Initial static-plan storage uses the ordinary capacity algorithm with one
buffer allocation per resume. A View-owned private scope and the original
retirement journal cover suspended and late-returning receipts; disposal and
settlement need no iterator progress. Accepted storage transfers once.
These internal stages are not connected to complete Source C1 yet. Topology,
Inputs, constants, bindings, Skin/shadow demand and actual target Pass/graph
preparation remain independent required stages; allocating storage does not grant
execution or Prepared. A Camera-only permanent World can admit first Source
Data without a previously drawn Mesh and still correctly refuses incomplete C1.

The internal first-Source Camera path now prepares the prospective main topology,
actual Inputs, the original compiled graph, material PSOs and fixed native Pass
bindings without a target draw or a retained frame read. The real first ordinary
raster test consumes that graph and native resources, changes actual pixels and
asserts no extra native creation over the permanent-world frame baseline.
This is a small first-Source Renderer witness. Existing-View and complete shadow
coverage, App/static-Physics integration, repeated lifecycle and the frozen
scale/cost envelope remain required; App keeps its native-incomplete refusal.
The original resource owners retain exact cancellation and no-frame retirement
receipts, including pending native compilation and allocated rejected graphs.

`GpuSceneInputs.prepareResourceBuffer` captures its task before creating private
resource paths. Ordinary and private roots use the same copy-on-write kernel;
failed construction attempts every independent child release and retains exact
unconfirmed pages. Private upload chunks merge current accepted bytes with the
same arena's reserved descriptor words, including addresses beyond accepted
backing. Ordinary numeric dirty tracking continues. Source/mapping revision,
reservation release, owner disposal and actual device limits gate qualification.
Cancelling retires the native buffer before returning at most one private page
per retirement grant, without another frame. The Inputs owner can consume a
complete successor's numeric addresses, CPU mirror, logical mappings, resource
root and already-uploaded buffer together. Consumed private reservations become
invalid and release becomes a no-op; ordinary ownership now retires those ranges.
Old submitted reads keep their original buffer/root. For unchanged Inputs
content, this owner transfer and its first ordinary read perform no native
creation or upload; this is not a complete Source first-frame guarantee. Source qualification,
observation and stepping share the task's busy boundary: nested commits reject,
and cancellation defers physical retirement until the outer operation returns.
This owner transfer alone does not admit Source rows. Actual Source pairs it
with prebuilt row/resource custody before the Camera handoff; an unpaired Source
table target rejects before consuming Inputs. Complete topology and pass custody
remain required. A later unexpected handoff failure still faults its owner rather
than claiming an atomic transfer across callbacks.

World guards, native work, App/Worker coordination and complete Level acceptance
remain unqualified against the streaming budgets.

Material demand uses the existing BatchTopology residency authority. Its frozen,
issuer-checked active observation gates ordinary material queries, CPU candidate
reads, surface/temporal projection and native explicit preparation slots.
Resident material queries use a separate data observation that survives pure
execution toggles. Both query phases share one binding/hold authority and one
incremental algorithm; only their derived work, material frames and entry caches
are independent. `queryResident` returns its own data frame and never replaces
the ordinary `materials()` result. A resident observation cannot authorize
execution. These are internal demand boundaries; complete Source admission,
native preparation, graph coverage and switching budgets remain unqualified.

| Material query fact | Ordinary execution | Resident data preparation |
|:--|:--|:--|
| Group inclusion | Current active groups | All groups of the issuing owner |
| Pure gate toggle | Invalidates the observation | Keeps the binding observation current |
| Material frame | `materials()` | The explicit `queryResident` result |
| Permission | Requires the active phase | Data only; rejected as execution permission |

Resident batch-row acceptance uses `GpuScene.holdMaterialRoots` to retain the
current logical material allocations as well as their fixed version pins. An
ordinary material frame can drop a resource without retiring a resident row's
logical root. Qualification checks the actual allocation, accepted snapshot,
initialized descriptor and Inputs mapping without opening another read domain.
Each holder releases once; Scene disposal settles its allocation owner before
late lease release. Failed transfer cleanup remains owned and faulted.
This holds existing initialized data only: new allocation, descriptor upload,
capacity, native bindings, texture and PSO preparation remain separate work.

Private numeric uploads can prepare a fresh target through bounded writes,
retaining their own dirty observations while the active upload continues.
`commitPrepared` consumes only a complete current upload from the original
active session; it avoids a repeated full copy. Ordinary `activate` retains
its cold recovery behavior. Cancelling preparation leaves active dirty work
intact. This numeric fact does not qualify device/buffer lifetime or consumer
bindings; the Inputs owner must coordinate those before publishing a target.

`GpuSceneInputs.prepareBuffer` owns a fresh native target and a detached upload
connection within the same Inputs authority. Existing reads and resource mappings
remain valid; prepared publication swaps only the upload and physical buffer.
Retirement waits for held reads and a queue fence, progresses without a new frame,
and retains failed physical cleanup receipts. Upload accounting includes cancelled
accepted writes. This internal mechanism does not qualify Device liveness or
prebuild every View/bundle binding. Ordinary backing growth can still invalidate
preparation and trigger the existing synchronous capacity path.

Views can privately prepare cull and cached Skin binding pairs for an actual
Inputs-issued target. Publication consumes the pair after the Inputs handoff;
it acquires no read lease and changes no graph generation. Production's internal
`prepareInputBindings` gathers its main and all owned shadow Views, including
retiring records, and composes their actual existing raster demands. Ordinary
same-storage frames can continue while the candidate remains current.

MaterialABI can separately prebuild its existing cached main/shadow windows
for the same Inputs issuer without changing active bindings. It preserves the
portable offsets and shared-window demands; publication after the Inputs handoff
only swaps prepared table/cache pointers. The caller supplies the real visible
buffer roster, so this is neither future-demand preparation nor a roster proof.
PreparedRasterBundleCache privately re-records its existing pass variants
against replacement windows while old bundles remain usable. Failed or cancelled
recordings release their private state; observation/publication reject reentry.
Its supplied owner guard must remain valid through publication.

RetainedRasterEncodes can prepare a private replacement of pass identities,
physical facts and recorded bundles together. Changed facts with a recorded
bundle require an explicit bundle mapping; a missing mapping rejects the whole
candidate and preserves accepted runs. Unchanged ordinary encodes can refresh
pass ages before publication. Production supplies the actual identity and
native-cache mappings at its idle boundary. A missing or foreign binding in
this Scene's actual main/shadow consumers rejects preparation; a cache miss
never means an unaffected consumer.

The aggregate validates its captured owners and publishes Retained runs, native
bundle caches, Material windows, main/shadow projection facts and View bindings
in dependency order after the actual Inputs commit. Publication only consumes
private prepared state; it performs no native creation or upload. Old readonly
shadow publications retain their own facts. Native tests cover main stock
Retained raster and direct shadow arena reads for active/retiring Views; the
latter is not a stock shadow retained-bundle or all-graph lifetime proof.

CameraViews coordinates that handoff for the recoverable primary and its live
camera recorders, including RenderTarget cameras. It derives a temporary roster
from those owners and prebuilds only actual consumers of the issuing Scene's
Inputs. A dormant nonconsumer does not acquire cold resources. Scene liveness,
source, recorder, Production, device scope, installed graph and owned View facts
must remain current through construction and publication. Reset cancels both
accepted and still-constructing candidates. The aggregate commits numeric Inputs
and all prepared consumer state at the same pure boundary. Terminated camera
recorders keep old submission leases until settlement; resumable shadow records
remain in their existing pool's preparation roster.

This scope covers existing CameraViews GPU input consumers. Future pass/window
demands, other capture/feature paths, complete Renderer Device qualification and
Source native readiness remain separate obligations; configured-native Source
refusal is unchanged. Closed tasks release owner/snapshot references; Material
owner disposal also closes its private preparation. This is not native drain
qualification. Native preparation is synchronous, and full checks around mapper
callbacks can take quadratic validation work. Neither streaming budgets,
working-set plateau nor Level Ready is established by this route.

Local admission and Worker publication read the same source change candidate.
The candidate captures membership, hierarchy, content and instance edits;
validation fences source mutation, discard preserves pending edits, and accept
advances only the captured cursor. Both paths apply through SceneRows; local
inputs retain borrowed numeric windows and Worker inputs retain validated owned
storage. Transport encoding remains specific to the Worker path.

Feature source capture retains exact asset versions with the extracted input;
planning resolves those captured versions before consulting the live asset scope.
The shared fluid graph uploads its plan-validated impulse noise payload directly
with the source scope; a disposed extraction snapshot is not a live exact-version
lookup token.
An optional feature-owned `source` adapter supplies detached publication data and
source acknowledgments. WaterInfo uses its existing v6 DTO through this adapter;
renderer frame identity never crosses the Worker boundary. Builtin producers have
one roster in `features/builtins.ts`, and publication source adapters persist for
the publisher lifetime. Local capture derives view/device and graph-owner facts
from the receiving renderer. GPU WaterMesh plans against that frame's WaterInfo
publication after WaterInfo admission, retaining its view/device/source fences.

Publication program rows retain the full canonical compiler context alongside
artifact identity and vertex selection. Sharing shader bytes does not merge
forward/deferred, geometry or pass selections. Repeated identical selections
reuse their owned immutable row after structural validation.

One Renderer accepts one active source World. Draw with `{ source: lease }`,
optionally selecting `{ camera: { entityKey } }`, or use `{ source: null }` for
UI-only admission. Independent Apps/Worlds use independent Renderers; CameraView,
targets, stereo and Render ECS remain per-renderer capabilities. Wire protocol 6
and LOD inspection 4 reject previous formats. IBL kernels are retained by each
renderer DeviceScope; equal generation numbers do not share mutable cache state.
These API removals belong to the next breaking SDK release.

### Scene raster ownership

Ordinary Forward schedules its cubemap background after depth, lighting and
capture preparation, adjacent to opaque shading. Sky and geometry share the
scene color/depth pair; the background uses a lazy depth-compatible pipeline
without depth testing or writes. RenderGraph joins compatible consecutive raster
stages automatically, retaining logical names and resource visibility. Its
instrumentation observes the physical pass once. Full Atmosphere, intermediate
fog/scene reads, extra attachments, feature work and conditional writers retain
their required boundaries. Ordinary Forward display views now use certified
vertex height fog by default, including pipelines created with
`createStandardForwardPipeline` that replace only the output graph. Their shared
Standard identity retains the same View fog admission. Full Atmosphere, Deferred
and captures retain their separate transport. Whole-game performance acceptance remains independent.

A chained fullscreen program declares its uniform layout and fallback with
`params`. Send current view-specific uniform bytes in `frameParams` with the
exact declared byte size. These bytes update the accepted view each frame
without replacing the render graph or pipeline. Explicit `PostProcessParams`
components keep precedence over the producer default.

Forward scene writers use graph-owned automatic color stores. Only dead resolved
MSAA samples can be discarded after their final writer; intervening consumers,
diagnostics and retained targets keep storage. Depth remains stored for its own
consumers. Deferred defaults are unchanged.

Actual selected material pipelines begin preparation before binding resolution
can suspend a draw for pending texture residency. This retains the same draw,
layout and binding validation without preparing unused material variants.

Submitted atmosphere tables retain their cache identity even while scene pipelines
are preparing. Queue acceptance advances only encoded table contents; environment,
fog and temporal history retain their scene/presentation gates. Rejected submissions
discard the staged table publication.

### Native screen-space AO

Standard builds SSAO before the lighting reader. Forward shares its depth
prepass, and MSAA uses a single-sample depth source. Deferred reads its current
depth and normal inputs without growing the Standard GBuffer. See the
[screen-space AO contract](#screen-space-ambient-occlusion) for method selection,
per-view history, and diagnostics.

### Native output core

A sole full-size, full-rate, all-channel CameraView writes directly to the
surface, preserving its camera owner, history and shared preparation barrier.
No camera output texture or display compositor draw is needed for this route.
Partial/scaled views, held pictures, stereo channels and multiple display views
retain composition. Target views keep their output/readback owners. Direct
views use the existing receipt observation owner; Surface UI still owns the
final observation after UI composition. Rejected output transitions restore
the previous texture; accepted transitions retire it after the shared fence.

New Standard renderers select `standard-output-v2`: one native Grade draw, plus
encoded-space Final/FXAA when spatial finishing is enabled. Each view owns its 160-byte parameter buffer across graph replacement;
its output graphs import that buffer. View disposal releases it and device loss
drops the lost handle before recreation. Grade reads the same-frame GPU exposure candidate
and the accumulated Bloom result directly. Disabled Bloom has no filter targets. Manual or
disabled metering never reads a retained auto-exposure candidate.

| Selected work | Physical output boundary |
|:--|:--|
| Ordinary SDR | Grade directly encodes. With FXAA, Final reads display-encoded `rgba8unorm`. |
| Float consumer or lens grain | With FXAA, Final reads display-encoded `rgba16float` to retain sub-code precision. |
| Outline, editor helpers, barrel, SMAA or linear-LDR observation | Grade writes linear `rgba16float`. SMAA can blend and encode directly into the encoded destination. Other linear consumers retain a separate Encode pass. |
| Lens flare | Retains its HDR neighborhood after explicit Bloom composition; Grade does not apply Bloom/fringe twice |

With compact FXAA input, Grade or Encode dithers RGB at the first UNORM8
write. FXAA keeps the existing encoded-space filter and alpha behavior. An
ordinary portable Output Transform uses the same 8-bit boundary when FXAA
samples encoded color. Portable FXAA that consumes linear LDR keeps float
precision.

FXAA stays in a fullscreen raster draw on WebGPU and WebGL2. The ordinary
direct view writes the display attachment in that draw. On Apple M4 Pro,
shared-memory Compute trials took longer on the compact SDR path when measured
from the color producer through the display write, including a Present draw or
a storage-capable Canvas write where applicable.

Shader preparation remains deferred until selection. The pipeline JSON decoder
normalizes saved assets without `outputContract` to `standard-output-v1`; explicit
V1/V2 assets retain their contract. This does not establish whole-game performance
or full-plan acceptance.
Forward Standard draws select receiver shape and modifier-free lighting from
independent accepted View facts. The published plain storage-forward rows support
full directional shadows with lean lighting; PCSS, CSM and authored filters retain
their original algorithms. Direct and GPU-driven requests retain both facts in
native pipeline and cache identity. Stock lit VFX consumes the same View lighting
projection; modifiers becoming active select the full lighting program.

### Camera geometry layers

`MeshRenderer.renderLayers` is an unsigned 32-bit membership mask (default `1`).
`Camera.cullMask` selects intersecting geometry bits (default `0xffffffff`);
zero selects no geometry. These fields are independent of lighting channels,
transparent sort layers and shadow participation. Scene snapshots and Worker
publications preserve them. Each native direct or GPU main view applies its own
mask without changing shared scene membership or another camera's visibility.
Render features receive the same mask in `selectedView.cullMask`.
Set `MeshRenderer.frustumCulled` to false when the mesh bounds cannot establish
view visibility, for example with procedural vertex displacement. Direct and
GPU views skip the bounds/frustum test. Geometry layers, shadow participation,
LOD and occlusion retain their own policies.

### Editor assistance

`editorAssistance(world)` lazily installs tool-owned presentation state. It is
disabled by default; idle extraction creates no helper frame, pass or GPU resource.
Use `configure`, `select`, `style` and bounded owner contributions; release each
contribution with its owner. Render owns accepted source data, exact asset
versions, projection, graph resources and submitted helper maps.

The built-in Feature supports independent editor outlines, fixed-pixel camera/light
icons, world-space frusta/ranges, selected mesh bounds/collision attachments and
custom line/mesh geometry. Direction-only lights never invent a finite range.
Editor and authored Outline collections/styles remain separate; editor selection
wins overlap. Helpers are excluded from capture/shadow/probe views.

Workspace controls use `engine.target.assistance` on the exact target/generation;
View only configures derived presentation and uses existing read-only selection; it adds no Gizmo drag, Transform edits or undo history. `pickSubmittedEditorAssistance` validates
frame, device, source and view identities and returns complete entity handles.
Unobserved occlusion returns unavailable. It never waits for the GPU or substitutes
latest World poses. `FrameReceipt.editorAssistance` carries the bounded detached
map through local and Worker frame notifications.
## GPU Water Mesh

Saved Zone `gpuMesh` opts into the `water-gpu-mesh` RenderFeature. Its capability
admission requires compute, storage buffers and indirect drawing. Source geometry,
raster/mips and same-frame WaterInfo/WaveParam publications retain their exact
World, Zone, Body, view and device generations. Only a successful submission
commits static raster reuse. Changed sources, device recovery and view retirement
rebuild or retire the graph-owned products through ordinary queue fences.

During a source revision, retained and current WaterInfo target cohorts can
contain the same unchanged Body. WaterMesh material binding selects the cohort
with the accepted draw key, so that its instance range and all transition Body
rows belong to one target. Missing ranges and stale generations remain errors.

The Params storage ABI contains seven fixed `vec4<u32>` records followed by one
`vec4<u32>` mip descriptor per level; it has no fixed nine-mip or 256-grid cap.
Power-of-two dimensions, u32 node/tile counts and the actual storage, buffer,
texture and workgroup limits are validated before allocation. Tile records retain
the existing 96-byte WaterMesh layout. Per-view/material headers use aligned
256-byte windows, and indirect commands use 20-byte indexed-draw records.
GPU count/prefix/scatter owns the visible material ranges. CPU work supplies only
accepted static triangles, view inputs and the reusable tile template.

HZB and precise occlusion consume the current view's graph depth and run before
material scatter. Unsupported capabilities and source overflow remain structured
diagnostics. WaterInfo input wire v6 transfers detached GPU source arrays,
same-owner flat-far boundary masks and each accepted Body's WaveSet readiness,
and rejects older versions. The mask derives from the selected far receipt's
actual geometry at the same mean height; sliding near bounds alone do not prove
adjacency. Tile schema v8 stores the four side bits at byte 92 of the existing
96-byte record. Its upper 28 bits optionally address a v1 `WCN1` numeric
continuity block in the existing coverage payload. Draw admission validates its
range, grid count and finite [0,1] weights before packing. Actual frame upload
retains the source/target generations and shared depth authority; old uploaded
frames remain detached. CPU terminal continuity is optional and GPU traversal
rejects that opt-in until it owns equivalent support. An explicitly
pending dependency preserves GPU intent and holds the complete frame at source
planning without native work or source feedback. Ready sources require their
exact same-frame WaveParam rows; missing, failed and incompatible inputs fail.
See the [Water entry](../water/README.md#optional-gpu-watermesh)
for authoring and [R5 app](../../apps/water/r5-gpu-mesh-async-pontoons/README.md)
for the public runtime entry.

## Advanced Water Producer Entry

The explicit `mode-projected-gravity/1` OceanPatch branch projects accepted
native geometry into depth slabs, evolves finite-depth Fourier modes and
publishes height, normals and foam from the same field. It uses complete native
source intervals; unsupported sample budgets or oversized intervals refuse
work. Initialization/replacement/teleport reseed the source baseline, while
abort or partial submission cannot commit wave/source history. Its material
mapping marks residual-only output, preserving Terrain depth and Body flow.
The saved surface-transport role uses current native primitive/SDF submerged
unions and horizontal velocity. Only facing boundaries export water; the flux
divergence has zero DC and drives the same depth-resolved modes. Retreating stern
volume is not an entry source, and zero horizontal velocity emits no wave during
passive heave or roll. Initial immersion is not frozen. Geometry and velocity are
sampled from the same committed native body snapshot.
Source birth contributes entry volume without reseeding unrelated sources.
Queued `OceanPatch.enqueueWaveImpulse` inputs add the analytic Fourier transform
of a localized Laplacian Gaussian to vertical velocity, with exactly zero DC.
The same finite-depth dispersion and damping evolve its height and normals;
background Gerstner and the independent visual FFT remain separate additive
inputs. Native timestamps age delayed impulses before insertion. Accepted
generation/sequence history prevents duplicate insertion across overlapping
published frames, and submission commits that history. Receiver-qualified
fields omit their own receiver's impulses. Render supplies this generic wave
operation; authored callers choose footprint and momentum budgets.
The recipe's `entryWaveMultiplier` defaults to 1 and scales only the projected
full-displacement change. Visual and receiver-excluded planes use the same
multiplier; the facing-boundary transport term remains independent. Initialization
still seeds existing immersion without emitting an entry wave.
The separate `surfaceTransportMultiplier` (finite nonnegative, default 1)
scales facing-boundary transport before mode evolution, with the same value in
visible and external receiver fields. It leaves entry displacement and source
geometry/velocity unchanged. Params `p[7].w` carries this artistic gain.
Free nonzero modes use positive `waveDampingPerSecond` (default 0.35/s)
in visible and receiver fields. Their amplitude and velocity envelope decays
by elapsed native time; mean displaced water is conserved. Boundary absorption
and foam coverage decay remain independent. Background Gerstner forcing does
not use this local-wave dissipation.
Receiver-qualified buoyancy fields evolve without that receiver's entity and
native generation; visual output retains the complete source roster. Empty
external histories publish zero planes, while existing external waves retain
their history after source retirement. Query planes share one original-frame
readback and receipt, independently of native force and appearance acceptance.

Contact foam retains the latest unacknowledged state per visual probe while GPU
preparation is pending. Held source frames keep their original samples, and an
older acknowledgement cannot discard newer state. Physics entry/exit events
retain their event identities; the shared 4096-entry budget remains bounded.
An enabled, valid explicit contact-probe source owns contact appearance for its
native root/generation. Pontoon contact events remain the fallback for roots
without probes, avoiding circular force-point foam over an authored hull source.

The standard Water RenderFeature consumes the Water owner's current shallow and
World OceanPatch work. Both producers retain shared graph ownership across
material readiness and foam admission changes, with their original view scope.
Render owns their compute stages, ping-pong fields,
optional flat grid buffers, submission/completion receipts and retirement.
`renderFeatureTextureSource` binds a named producer output to an ordinary
material texture value; it retains the producer's current graph target and
sampler contract. A pending or unavailable producer remains explicit.
See the [Water API entry](../water/README.md#advanced-simulation-entry) and
[R7 project](../../apps/water/r7-advanced-shallow-bake-fft/README.md).

Water recipe version 2 adds the visual-only `visualNormalDetailFft` child to
the mode-projected World OceanPatch. Render reuses that feature's spectrum and
Stockham transforms but owns distinct scratch and `visualNormal` output
resources. Its child revision, accepted noise revision, target size and device
generation qualify retention: held, paused and collision-pending frames declare
the same submitted target allocation without rerunning the FFT. A changed noise
revision, parent generation or device cannot retain the old target. The output
becomes current only after the full child pass roster and matching frame
completion; its signed +Y-up normal RGB and raw height A remain separate from
residual normal/grid/foam/query outputs. See the v2 producer contract.

The WaterBody shallow moving-window profile preserves sampled height and velocity
and rebuilds depth against the current bed. Bottom-contour change suppression is
disabled; window remapping does
not reset a wet cell to a changed bed height.

Ocean contact FoamRT can consume the current shallow producer's real foam and
mapping in the shared frame graph. Admission requires its exact Body/simulation
generation and a current publish pass; retained, blocked and disabled work does
not inject old pixels again. The original view scope and source receipts remain
authoritative, and each producer executes once across views. The shared history
keeps released world pixels and decays them after the local window moves away.
Its local contribution uses the same four-cell edge weight as additive Water.
Per-draw FoamRT inspection requires the uploaded Body row's shared-foam flag,
reflected material bindings and the submitted producer/import/consumer closure.
Shared resource names alone do not establish a draw's foam contribution.

View graph reuse follows exported texture shapes and view-owned work. Shared
simulation pass counts and per-frame payloads do not rebuild the view graph.
Each recording imports its selected shared physical textures and uploads the
matching Fluid/WaterInfo Body rows anew. Missing, stale and incompatible
publications reject recording; held observations retain their encoded identity.

Each captured Scene page holds the rows issued by its writer. An edit copies
64 row references once per touched page and replaces its affected lanes. Pose
writes append 16 floats in admission order. Individual writes reserve eight-matrix
pages when the open page is full. Distinct validated spans reserve up to 64 matrices per new native page,
bounded by the remaining input rows. Numeric draw, bounds, temporal and sort
consumers read their lanes without opening an owned matrix. Explicit matrix reads
detach sixteen floats from wider pages, so a held matrix pins at most 512 bytes.
An issued Scene row or a held native frame can still retain that row's full
native page. Earlier versions remain readable across deletion and slot reuse.
Material and feature scans read contiguous entity and content columns, shared
across all pose edits. An actual content or membership change owns their next
revision. Mesh and temporal draw owners read the same issued row.
Rigid draws without probe bindings reuse the pass's prepared identity instance
descriptor; probe, Sprite and authored Instances retain their separate bindings.

Native material receive detaches program metadata alongside numeric values.
Plain JSON program groups are canonicalized as immutable facts; unsupported legacy
groups retain their detached live path. Schema rebinding freezes its newly derived
snapshot and entry-point map without freezing caller aliases. Surface contributors
reuse program facts and exact serialized strings only after proving the complete
program groups immutable, plain and dense. Borrowed/accessor/sparse data stays live;
`immutableValues` alone grants no program proof. The memo follows snapshots and
Passes, with bounded weak generations and no per-entity contributor registry.
Value-only replacement snapshots reuse the current MaterialResource program proof
when all five immutable program-group references match. The retained observation
holds those groups, not the retired snapshot or its numeric/texture values.
Low-frequency capture/rebinding costs are separate from warm contribution savings.
Shared shadow content retains only material roots consumed by its selected draws.
Native fixed numeric materials reuse their existing accepted frame leaves; unrelated
non-casting effects can change without invalidating retained static depth. Scope,
selected snapshots and shader-read texture versions still invalidate that depth.
Material binding caches retain their actual submitted descriptor entries. IBL
inspection derives frozen hit facts lazily at that same owner; warm hits reuse
them without rebuilding resource rows or reflection arrays. Miss receipts stay
detached, and frame/pipeline validation keeps current errors and generations.
Contributor selection reads the existing dispatch directly, observing identity and
selection fields before borrowed material reads. It builds the frozen source tuple
and native JSON identity only for contributing passes. Missing rows retain their
sentinel identities and full diagnostics; no per-entity identity cache is retained.

Stock source environment extraction observes its actual query vocabulary through
ECS StateProjection, including optional absence, pose joins and membership.
Unrelated gameplay writes and structural edits do not rebuild cameras or lights.
Active-camera resource selection, interpolated poses, time-dependent media,
asset changes and routed failures retain their separate invalidation rules.
The source owner admits light content independently from camera pose changes.
Successful nested reads carry component/global/pose inputs into the parent even
on a cache hit; time dependence and routed failures also propagate. Failed
nested reads restore the parent's observation, and foreign or unobserved child
dependencies remain conservative. Per-view shadow fitting and culling keep
their existing consumers and current camera inputs.
Arbitrary extractors keep conservative mutation and structure checks.
Stock environment queries keep detached read-only declarations and one live ECS
Query per World. Every use still records the complete input vocabulary, including
optional absence and joins, and iteration resolves current membership. Failed
query creation is retried. An ECS-owned active-cursor probe gives nested error
callbacks an independent Query while the outer traversal stays live. Temporal
and arbitrary queries retain ordinary independent construction.
Hidden-entity facts are captured as unique immutable producer snapshots. Feature
frames reuse an unchanged snapshot without copying or deduplicating every hidden
entity. Borrowed/custom arrays keep their ordinary per-frame observations, and
Feature additions still merge by World and entity. Large populations are copied
by iteration rather than expanded as function arguments.

Standard surface admission can retain its prior available proof when all current
producer-owned contributor fields, rejection inputs and view/device generations
match. Its existing proof retains a detached roster of immutable
producer observations; matching current program, dispatch and deformation facts
can reuse a contributor before allocating its tuple or output objects. Raw/custom
contributors retain full re-judgment and fresh diagnostics. An unavailable
admission may retain its result only after the same complete contributor proof; a program identity alone never proves coverage.

Forward views with SSAO explicitly disabled omit surface admission only when every
installed Feature carries a factory-owned proof that its extract/plan code never
uses Standard surface-data schemas. Temporal scene data and ordinary scene-depth
resources keep their independent contracts. Deferred, enabled SSAO, conformance
diagnostics and unknown Features retain full admission. The proof lives on the
produced Feature, not a second identity roster; copies and replaced callbacks do
not acquire it. Dropping demand clears the prior frame's admission before planning.

Single-source extraction passes its detached rows and sorted dispatch through
composition, preserving the source's complete entity handles. Source template hits
compare the actual row fields before constructing another publication envelope. Large,
synchronous dispatch grouping uses one bounded World arena span; tiny grouping
keeps a single local array. Only detached template/transfer outputs survive it.
Pose-only publication leaves its cold template/value ledgers unconstructed. Identity-only
transform admission uses the retained query's synchronous borrowed traversal; no row
capability escapes it. Per-World extraction fills one private request while preserving
option observation order and independently owned prepared outputs.
Publisher preparation and settlement reject callback reentry before shared state
can be changed; closed candidates never acquire a later preparation's authority.

Scene transform admission compares the canonical numerical pose before creating
a pending identity or row observation. Earlier edits in the same batch retain
their staged authority; selected source offsets, parity changes and late identities
keep their normal merge behavior. Each live source window is read once, and an
absent row does not read it. Only actual changes hydrate a row for its public delta.
Published transform columns have already passed the receiver's uniqueness and
shape checks. A transform-only packet uses the distinct-row writer directly,
including the selected ordinal ranges that exclude joint-only rows. Structural
edits and borrowed multi-span inputs still stage coordinates for merge order and
sticky parity. The ordinary borrowed path admits its World arena chunks before
writing anything, so denied budgets leave the prior row root intact. The
returned delta owns immutable row observations. The row owner counts its
issued pose backing allocations independently of any staging workspace.

Publication admission consumes verified transform ranges synchronously into the
canonical Scene rows. Transform-only changes do not expand into per-entity
operation objects or detached temporary matrices. The returned delta names the
changed rows; old column pages remain immutable after transfer buffers recycle.
Native address maintenance consumes the view's fixed membership changes. Required
output validation still visits its output rows; unchanged native membership skips
the address mark/sweep, and changed paths retain unaffected addresses. Independent
capture sources, folded work, generation reuse and retirement keep their own rules.
Retained authored-hidden and zero-instance identities request no raster work and
enter neither GPU membership nor the CPU residual roster. Receipt, lane-summary
and presentation admission use the same demand predicate. Visibility/count
changes restore ordinary membership; genuinely visible unsupported or blocked
work retains its recovery evidence.
Captured Scene roots retain ordered raster membership alongside their existing
sparse source indexes. No-light diagnostics and lane summaries consume that
membership without materializing hidden rows. Pose writes preserve the index;
visibility, instance-count and identity changes update it. Ordinary/custom
projections retain live traversal because their output can change source demand.
Disabled production warnings perform no row reads. Full diagnostic exports that
return every retained entity remain proportional to their requested output.
LOD/occlusion recording uses the identity lookup already captured by an admitted
Scene row projection. It does not scan the roster merely to detach diagnostic
samples; an explicit query resolves samples against that fixed root, preserving
old slots and generations after deletion or address reuse. CPU LOD levels still
capture submit-time residency. Borrowed lists and custom projections observe their
current LOD count and sample addresses in one pass; list identity does not prove
unchanged content, and a custom mapping cannot inherit its source's LOD facts.

GPU Scene pose and instance updates read the required allocation columns directly;
material updates read the shared range owner. Full detached allocation views remain
for consumers that need the complete facts. Publication preserves create/update/
recreate order without concatenating all rows or mapping temporary slot arrays.

Dynamic Mesh candidates and ordinary Worker publication capture program rows
through the same native declaration owner. Candidates retain complete variant
families and their referenced programs, including unselected clipping variants.
Byte declarations stay byte-backed; source declarations retain lazy text until
serialization. Receiver integrity and atomic missing-closure checks stay strict.

Capture Scene Pass consumers follow the retained capture lighting view, target
writer and device lifetime, rather than each short-lived compiled graph. Current
camera inputs still drive LOD and transparent ordering, and Scene/material edits
retain ordinary incremental invalidation. Same-frame writers keep independent
consumers; retirement and device recovery create fresh consumers.
Capture consumers apply their own projection and clip planes through the same
native slot-culling core as display views. Bounds come from the accepted Scene,
Mesh, material and Skin roots; generated geometry retains its own bounds, and
unknown bounds stay visible. Native journals and persistent visibility sets keep
quiet and changed-row preparation incremental. Display-camera admission never
culls another capture view.
A Skin input frame captures a semantic input revision alongside its physical
root. Memos that outlive the frame compare both: exclusive page reuse after
release does not prove unchanged poses. Held frames and GPU palette history
retain their existing leases. Borrowed displacement values are observed again,
including edits within one MaterialFrame. Live draw content holds the displacement
radius of its effective fixed material binding across pose edits. Rigid bounds
write directly to the consumer. Only instance sets retain world-union columns.

Scene Pass preparation captures its admitted material frame and pass ranges in a
separate factory scope. Its finish callback has no reference to the prior memo or
full frame input bag. Replacing the cache releases superseded preparations;
explicitly held preparations keep their own rows and material observations.

Material layout requests read their current optional-resource facts before cache
admission, including borrowed schema changes. Hits use the existing finite numeric
layout slots without constructing resource-name arrays. Only a rejected texture
budget builds its conflict list; cold layout descriptors and residency/error
behavior keep the same resource contract.

Material preparation and native publication receive construct fixed value
snapshots at the Render producer. Their existing MaterialResource keeps that
fact for its exact current snapshot. Presentation and binding inspection pass
it directly to the phase-local residency observer, without re-inspecting
property descriptors. Readiness and device resources are still observed anew
each phase. Old accepted snapshots, borrowed objects, copies and proxies retain
ordinary live metadata reads; adoption replaces the resource's current proof.
Program schema and entry-point rebinding preserve that value fact through their
fresh metadata projection. This does not freeze public borrowed values or change
the metadata record's existing shape; native value detachment retains its own
freeze boundary.
The snapshot's fixed-value fact stays in the existing identity table when its
latest resource adopts another version. Exact-snapshot clones and accepted
resource replacement retain it; a copied or borrowed snapshot does not acquire it.

A stock view retains its immutable Cluster membership when all numerical binning
inputs match: both camera matrices, near/far, grid/capacity and ordered local-light
positions/ranges. Current directional/color/shadow data and the rendering path
remain frame-specific. A failed budget or overflow never replaces the successful
fact. Held outputs remain independent after later changes and owner disposal.
Runtime reuse is admitted only for the stock pipeline and its frozen default
grid; custom pipelines and borrowed grids, including shallow-frozen copies, keep
ordinary preparation. This does not cache generic user declarations by identity.
Ordinary Cluster index writes call the shared numeric kernel without per-light
profiling closures; explicit profiling keeps its existing ordered phase boundaries.

GPU Scene CPU tables retain their full byte/DataView windows per physical backing.
Row writes, clearing and uploads use explicit offsets; growth refreshes only the
replaced views. Synchronous sync/commit scopes reject reentry and keep CPU backing
alive through the last queue call. Disposal drops that backing after the CPU scope
closes; captured GPU tables and material/Mesh versions keep their independent
resource leases. Disposal during growth retires every unadopted replacement.

Render World systems read scalar and managed-reference identities directly from
their current query entities. Dense camera staging reads span columns into the
existing view scratch instead of materializing component rows. Managed payload
edits still publish the ordinary component version through the derived writer;
they neither replace the reference nor create a separate freshness registry.

Feature installation slots retain immutable extract/plan event facts until identity
or installation order changes; each frame still owns its event roster. Submission
and abort use shared synchronous runners with the exact preparation and accepted
work passed as arguments. Every finalizer still runs after a sibling failure;
producer callbacks, frame contexts and native-plan capabilities remain frame-owned.

Native work builders publish the exact plan returned by `finish`. Pass readback
requests through its `readbacks` option so the Host admits the work scopes and
readbacks under that same identity. Copying the finished plan loses its native
publication capability and is rejected before execution.

View entities retain canonical source-World membership and camera/resource roles.
Frame adoption publishes a changed role through the existing component version;
leases and immutable prepared inputs remain specific to that frame. Feature slots
retain resource-name routes across stable declarations while reading each new
publication's resource values. Residual selection changes visit the affected material/group, World, Mesh and
draw routes, including peer bindings whose coverage follows another execution.
Only producer-admitted immutable selections use that dependency index; borrowed
selection routes retain complete re-judgment, including in-place domain edits.
Retired routes are removed with their source batches. Residual reads project their persistent accepted
slot roster directly; publication and availability changes update that membership
without rebuilding dense record and draw arrays. Bind-group producers retain only
the latest physical dependency route into the existing weak cache. Layout, resource
replacement and recovery roots resolve a new route. Stock GPU view selection encodes
reset, compact and finalize as ordered dispatches within one compute pass; custom
projections retain separate passes unless they explicitly select the combined mode.
Skin clear/reset/claim/finalize share a pass as well. A dedicated 12-byte indirect
dispatch buffer lets Skin resolve join the following selection pass without
aliasing its writable draw arguments. Resolve still precedes selection, including
overflow propagation; each view retains its own dispatch arguments. Separate
compute mode preserves the individual stage boundaries.

Fixed shadow restrictions retain a membership bound with their existing query
owner and enumerate the smaller domain, including nested restrictions. Ordered
member multiplicity and held queries remain stable. The exact restricted count
is retained after its first read. Internal sparse consumers borrow independent
key cursors; empty roots share immutable termination and public Set iterators
keep ordinary independent results. Closing a merged walk closes its inner cursors.

Terrain, Skin, capsule and Points/Lines sparse rosters use fixed numeric bitmaps.
Known membership edits coalesce by bitmap page before capture; changing one
member does not copy and sort the complete roster. Older frame facts retain
their own membership through removals and source-slot reuse.

Transparent Sprite folding materializes only consecutive compatible runs with
at least two draws. Non-Sprite, isolated and unsupported-sort work retains its
direct commands without allocating inert buckets or copied transform matrices.
Fold instance buffers remain resident for the admitted draw heads across frames;
different graph nodes retain independent slots. Transform payloads still upload
on every draw, and removed heads or changed payload sizes retire their buffers.
Ordinary selected geometry reuses the phase's complete row order when its actual
renderable keys agree; reordered capture and partial dispatch retain their lookup.
Fixed parameter-only material versions retain their canonical Pass placements.
Row-only moves keep an equal dispatch order while publishing new row snapshots;
changed compact indices replace the consumed dispatch key. Borrowed material
tables retain ordinary replacement. Fold and transmission value projections
observe their own accepted-material changes, including zero-binding Sprite demand.
Owned frames without any foldable Sprite skip fold source projection entirely.
Prepared GPU plans own detached material/class requirements. Their first complete
shared-material table supplies the fixed slot index for subsequent recordings.
Each recording still reads accepted material versions and current World scopes.
Mixed CPU/GPU requirements merge through the ordinary table without changing the
shared index; borrowed or merely frozen arrays keep their live preparation route.

Graph-selected Scene Passes always queue their real retained phases. Unchanged
request/output/offset rosters reuse the combined row, dispatch and fold arrays;
a changed row or request still publishes the selected phase's current work.
Shadow identities originate with their ECS projection or typed graph producer.
Owned immutable identities retain their logical key and bounded static child;
borrowed declarations still observe their current properties on every read.
Rebuilds keep equal private matrix/clipping evidence instead of copying it again.
Shadow view rebuilds update their existing private record after successful preparation.
Each externally visible submission remains a fresh immutable value with a shared,
lazy enumerable selection accessor. Deferred culling readback captures its original
physical view and culling mode before that private record can change.
Stock shadow views retain and copy only batch culling counters for observation.
Main views keep complete member and indirect readback; explicit geometry captures
retain their original submission and resource fences.
Shadow artifact observations retain detached scalar facts in their existing
material-keyed map. Every observation reads the current complete field domain;
equal facts reuse their value identity without allocating another scalar snapshot
or serializing another signature.
Borrowed edits, program replacement and independently retained history remain live.
Standard lighting prepares membership with its view's existing cluster scratch.
Quiet frames retain temporary counts, cursors and difference-volume capacity;
each prepared frame still owns detached grid, index and light-bound outputs.
Recording keeps a stock selector's already prepared dispatch identity. Each
retained phase member owns its emitted material Pass groups; pose-only moves,
neighboring membership changes and compact index shifts reuse equal groups.
Changed Pass entries or order replace that member's groups. Exact complete owned
Scene Passes consume the phase lookup; borrowed/custom dispatch is grouped from
its current entries on every call, including in-place same-length replacements.
An unchanged emitted dispatch and temporal mode reuse the complete lookup before
any member-group scan; compact-address or mode changes publish a fresh lookup.
The submitted-position join carries the original row-order proof into geometry;
reordered plans and overridden dispatch still resolve their actual draw order.
The extract owner constructs its base renderable and GPU draw fields together;
World combination retains detached world-id-stamped snapshots.
Complete owned Scene Passes consume their exact admitted material mode without
projecting the row table again. Borrowed values, clipped capacity, different
selectors/modes and special surface passes retain their ordinary live reads.
Equal singleton material-lane selections share immutable values within the
selection; multi-material routing and later borrowed reads remain independent.
Residual camera tests reuse only their numeric facts when the complete row,
Mesh, material, availability, Skin-root and camera-frustum inputs are equal.
Fixed residual bounds retain a conservative enclosing box and their actual
canonical Mesh reads. Camera motion that proves the whole box visible tests only
changed rows; an unrelated Mesh replacement does not invalidate those bounds.
Borrowed values, missing geometry, lost row history and an insufficient enclosure
keep the ordinary conservative tests. Retired geometry dependencies remain weak.
Singleton material slot vectors are immutable and shared by their actual binding;
owner-specific classes, sparse slots and custom array mapping stay observable.
Owned Scene Passes retain entity-to-material relations as numeric identity columns
and shared immutable tuples in fixed pages, without one object per row. The view's
material reader bitmaps consume changed pages, retaining unchanged relationships
across pose updates. Draws read shared tuple slots directly; no complete per-frame
row-to-slot array is required. Material versions remain captured independently,
and removed readers retire their resources. Current resource scopes are read only
for the actual shared bindings, independently of persistent membership.
Borrowed values, reordered custom
work and object-specific binding classes keep their ordinary live preparation.
Adjacent direct draws in one synchronous pass share equal immutable execution
facts; each submission still supplies its own entity and submesh identity.
Changed facts publish detached values, and nested or later passes remain independent.
Synchronous geometry recording shares submit callbacks within its actual pass;
nested passes retain independent prepared draw facts. Material readiness observers
reuse the latest owned snapshot within one resource scope and projection phase;
borrowed keys, changed snapshots/scopes and the next phase observe their inputs.
Command-cache hits compare selected dynamic offsets without a per-binding callback.
On-demand queries bind the current frame; they never retain a released Skin
frame's query closure. Changed bounds conservatively re-test residual rows.

GPU Scene keeps each live source slot's primitive address stable while its
instance, transform and material ranges resize independently. A prepared GPU
resource frame resolves its actual Mesh/material demands during preparation;
assembly seals that read domain after main/shadow preparation and before
submission. Sealed frames reject further lookups;
submission and abort retain the existing completion/release ownership. The
source fence still rejects an outdated native Scene, including capture-only
submission. Sealing does not turn mutable World input into a historical snapshot.

Persistent material adoption retains authored override groups and shared member
roots. It does not discover or refresh their consumers. The real Pass/caster
query resolves the required geometry variants through the composition-owned
factory and derives its exact material demand before temporal/culling reads and
GPU Scene synchronization. The query validates the whole source domain before
publishing work or prepared binding facts; recursive queries and source writes
are rejected. Quiet queries and parameter-only changes retain completed work.
Old accepted frames keep their captured material versions and GPU read leases.

`samplerContribution` and `renderPipelineContribution` provide synchronous owner
preparation for runtime `create`, `update` and `replace`, sharing source admission
rules. Engine installs them; standalone asset owners install the contributions
explicitly. Samplers require ordered nonnegative LOD bounds, integer anisotropy
in [1, 16], and linear mag/min/mip filters when anisotropy exceeds 1. Pipeline
configuration reuses the renderer's SSAO parameter validation. Invalid candidates
never replace accepted content or emit a change.
Persistent SSAO noise and static shadow arrays own their sampled and layer
views. Typed SSAO and fullscreen depth reads declare views in the render graph,
so physical resource replacement also replaces those views. Main SSAO lighting
bindings follow mesh, light-buffer and resolved-view identity; analytic fog
bindings follow its resolved depth and View buffer. Lighting selection never
evicts the membership producer's binding merely because a prewarm call omits
the lighting topology. Its writer still validates device, layout and buffer
identity before reuse. Failed creations publish no reusable handle.

### Forward depth prepass

Standard Forward enables `forwardPrepass` by default on WebGPU and WebGL2. Set
`forwardPrepass: false` on the Standard profile to let opaque color write the
first scene depth. Inline SSR, lighting SSAO/GTAO, projected decals and
screen-space contact/capsule shadows require early depth. Their requests take
effect again when the prepass is enabled. SSR and lighting AO report
`forward-prepass-disabled` in inspection when requested without it. Directional
shadows can still sample the shadow map directly. Color-only post effects and
single-sample temporal consumers can run with depth produced by opaque color.

With 4x MSAA and inline SSR, WebGPU seeds Hi-Z from the multisampled depth.
Portable WebGL2 draws its shared prepass into sampleable single-sample depth;
opaque color writes its own multisampled depth. Both schedule one early geometry
pass for this combination.

### Forward direct output (ultra-low-end LDR)

Set `directOutput: true` on the Standard Forward profile to draw opaque, skybox,
sprite and sorted transparent geometry directly into the display surface
(`rgba8unorm` / `bgra8unorm`, 1x write or 4x MSAA resolve) without allocating an
offscreen HDR scene-color target or running a fullscreen post-processing pass:

- **Per-fragment output**: Camera `tonemap`, `exposure`, `whitePoint` and output
  gamut are carried in the View UBO (`surfaceMipBias.yzw`). Built-in Forward
  shaders (`default-standard-pbr`, `default-standard-pbr-skin`, `unlit`,
  `skybox`, `sprite`, `sprite-lit`) tone-map and display-encode before writing
  the surface; `Camera.clearColor` is encoded with the same operator on CPU.
- **Single-pass depth discard**: `forwardPrepass` is disabled and opaque plus
  sorted transparent draws merge into one raster pass with `depthStoreOp: 'discard'`
  and `stencilStoreOp: 'discard'`. With 4x MSAA, the transient 4x surface-format
  color attachment discards after resolving directly into the display surface.
- **Excluded features and diagnostics**: Post-processing (Bloom, Auto Exposure,
  3D LUT, White Balance, Lens Effects/Flare, Vignette, Grain, Sharpen, DoF,
  Motion Blur, Barrel Distortion, Outline), screen/temporal AA (`FXAA`/`TAA`/`TSR`/`SMAA`),
  SSR, lighting SSAO/GTAO, projected decals, screen-space contact/capsule shadows,
  transmission, OIT, full Atmosphere, volumetric clouds/fog, dynamic resolution
  and linear observation domains are disabled while preserving authored settings.
  SSR, lighting AO, OIT, capsule shadow and forward directional shadow inspection
  report `forward-direct-output`.
- **No-float-RT devices**: When `directOutput: true` is active on a `raw-only`
  (WebGL2) surface, surface configuration and the 4x MSAA capability probe do not
  require `rgba16floatRenderable`.
- **Known limitation**: Alpha-blended transparent draws blend in display-encoded
  8-bit space (matching Three.js `WebGLRenderer` direct draw). On `raw-only`
  surfaces, requesting a `final-display` frame observation allocates one
  copyable 8-bit intermediate for readback and presents it.

### Device-based Standard path

`RendererOptions.standardProfile` and `renderer.setProfile()` accept
`renderPath: 'auto'`. The renderer selects Deferred when the admitted device
supports storage buffers, six color attachments and the base Deferred attachment
byte budget; otherwise it selects Forward. This default is independent of the
selected camera and AO. Recovery resolves the retained author request against
the replacement device before candidate preparation. Inspection exposes the
resolved `forward` or `deferred` path. Portable startup/background archives select only recipes
whose color attachments fit the actual device; this selection repeats on recovery
without changing the original archive or any runtime draw descriptor. Other native
validation failures remain errors, and inspection counts omitted render-target recipes.
Explicit paths retain validation and feature admission; unsupported Deferred-only features remain structured
failures. Valid Forward-only opaque materials use the existing later Forward
pass. Stock Deferred AO consumes the GBuffer before those writers; their lack
of GBuffer output does not reject the frame. Full-scene SceneData normal/depth
requests still require complete coverage and report unsupported contributors.
Stock Deferred AO also accepts selected writers with a producer-certified
`standard-gbuffer/2` ABI, including Terrain, without granting full-scene SceneData
coverage. Such writers keep the GBuffer nonempty even when that coverage is unavailable.
Admission follows the selected pass: an unused `fs_gbuffer` published in a
Forward module is not GBuffer coverage. The complete current-device contributor
proof can certify an empty GBuffer. Its lighting pass retains attachment loads
and auxiliary clears but creates no fullscreen lighting pipeline or draw;
mixed, unsupported and stale-device inputs retain ordinary lighting admission.
Cooked Skin aliases retain their artifact layouts; surface admission checks
their supported authored Standard root independently from layout identity. `DEFAULT_STANDARD_PROFILE` keeps its existing Forward default.

Deferred uses the producer-certified `standard-gbuffer/2` layout. Its normal
attachment is `rg32uint`: XYZ10 normal, validity and direct-DFG bits in word 0;
roughness/AO bytes in word 1. Independent dielectric F0/F90 occupies `r32uint`;
mixed F0 is reconstructed from dielectric F0, base color and metallic. The full
six-target layout remains 36 bytes/sample. The separate receiver normal and
32-bit lighting channels remain intact. Old cooked writers and utility readers
must be rebuilt; ordinary Standard ABI validity alone does not certify this output.

Forward SceneData publishes depth. Deferred publishes `standard-gbuffer-normal-v2`
for consumers that require material normals and roughness. Forward screen lighting
reconstructs geometric normals from depth. SSR history and Water origin normals
use their own encoding.

## Preparing hidden loadout pipelines

> [!IMPORTANT]
> Material pipeline `constants` are common to both stages; texture masks also
> control vertex displacement. `vertexConstants` can explicitly select the vertex
> values and participates in pipeline cache identity. Standard material assembly
> removes fragment-only Surface discard and shadow-reception gates from that vertex projection,
> including the fixed GPU Scene path, while retaining the complete fragment map.
> A stock Standard Surface compiled without vertex displacement resources also
> omits the texture-mask override from the vertex descriptor when its vertex
> bits are zero. The fragment descriptor retains the original value.

The material PSO owner also omits Engine ABI constants that the selected shader
program does not declare, before deriving its cache key. A custom ShadowCaster
does not inherit Standard texture-mask overrides from its parent material.
Authored constants retain native descriptor validation.

Direct geometry requests its selected PSO before material bindings. A pending
pipeline, or a general fallback without the selected material's group contract,
creates no material binding and does not block later draws from requesting their
own PSOs. Existing pending/error classification and ready-frame admission remain
authoritative; only a ready material pipeline reaches draw binding and submission.

Ordinary direct draws derive the same Surface discard mask as GPU Scene draws.
Their direct ABI cannot read GPU LOD coverage; the view-clipping bit follows the
current camera's plane count. Only the selected material program declaring the
existing override receives it. Pipeline receipt and constant selection share one
cooked-program request. Preparation and visible recording select identical constants; authored alpha/material clipping and temporal entries keep their rules.

Direct Standard draws also specialize shadow reception from the admitted
`ShadowParticipation.receive` snapshot. An explicit nonreceiver omits shadow
sampling from native compilation; receiving and unknown GPU batches retain the
conservative shader default. The selected program must declare the numeric
override. Hidden preparation and visible recording share this selection, and
receiver state participates in the pass-local lookup key; changing reception
cannot reuse a nonreceiver pipeline. Texture masks remain valid vertex constants.

Forward WebGL2 also omits shadow sampling when the current View has no shadow
views, contact shadows, cloud shadows or capsule shadows. This uses the same
program override and restores reception as soon as a shadow source is admitted.

Set `MeshRenderer.preparePipelines: true` on the finite mesh roster that this
session can select, including meshes with hidden `Visibility`. The renderer
requests their authored color and active ShadowCaster PSOs through the same
selection used for visible draws. Preparation neither changes visibility nor
encodes a draw. CPU asset loading and shader-program registration remain
separate prerequisites. The same explicit roster prepares the device-owned
morph utility from admitted Mesh metadata, including neutral weights that need
no deformation yet. Preparation allocates no per-entity output buffers and does
not dispatch deformation; unsupported compute keeps its existing CPU fallback.

Ordinary hidden entities keep their persistent Scene and GPU Scene records but
do not enter raster batches or request their pipelines. Only explicit
`MeshRenderer.preparePipelines` or candidate preparation requests prepare hidden
PSOs; making an entity visible updates its ordinary batch membership.

Hidden preparation retains geometry bindings and execution joins for each
validated source, across frame validation wrappers. Forward and shadow preparation keep separate joins, while
accepted material versions and every resolved shader artifact are rechecked.
A new validated geometry source starts a new preparation; uncaptured material
inputs retain live selection. This reuses the existing execution owner and
does not bypass physical residency, pipeline readiness or device recovery.

| Receipt | Meaning |
| --- | --- |
| `FrameReceipt.presentation === 'pending'` | At least one requested pipeline is still being prepared |
| `FrameReceipt.presentation === 'ready'` | The current frame's required pipeline requests and existing presentation checks succeeded |

`FrameReceipt.completed` acknowledges the submitted GPU work. It does not wait
for asynchronous shader validation or native pipeline compilation.
`preparationCompleted`, when present, is a separate generation-fenced completion
for the runtime-demanded preparation captured at submission, including actual
cubemap/IBL derivation jobs. It can already be
settled if compilation finished between preparation and submission. It excludes
undemanded background warmup and later requests; failure and Renderer disposal
settle the captured wait. Completion is not a displayed-picture proof: submit
again without advancing the static World, then require a new completed `ready`
receipt. Never infer readiness from a duration or replace a failed compile with a
synchronous fallback. Worker completion metadata remains a separate projection;
the capability belongs to the local Render owner's actual `FrameReceipt`.
Pending completion inspection retains a receipt until both its GPU fence and
preparation signal settle; a completed queue stage alone does not mean the
preparation dependency has finished.

Candidate preparation retries only the current shader-module or native PSO owner's live pending signal. Module completion, invalidation and device retirement end
that signal; compile and descriptor failures still reject the candidate.

Published candidates can reuse the installed graph's exact typed demand without another Record when every ordinary PSO lookup is already ready; current accepted view facts are rechecked at lease admission. Mesh readiness requires accepted writes on the same queue and the actual current pipelines, not GPU completion of those writes or unrelated earlier submissions. The original held queue fence still retains physical allocations and source payloads through cancellation or retirement. A rejected completion invalidates its prepared leases and faults the owning Renderer; it is not a successful upload receipt. Unknown/custom demand retains the Record route.

`Renderer.inspect().featureGraph.candidatePipelines` reports initial warm attempts, ready results, queued fallbacks, unavailable accepted demand and unsupported graphs; final currentness checks do not increment these counters.

Skin pose history advances only after an accepted scene picture has ready
presentation. Pending physical submissions still pin task buffers and retire
their reads at GPU completion. The existing presentation record owns this check.

A preparation barrier leaves the canvas surface untouched and does not publish
a partially rendered scene or update shadow/temporal history. The receipt stays
`pending`; this is not evidence that gameplay rendering continues.
Composed display and auxiliary views share that barrier: one pending view holds
all capture/scene encoding and the surface compositor, including Surface UI,
until every required view pipeline is ready. The frame still submits its
preparation fence; a ready sibling cannot publish a partial picture.

For a specific pending variant, inspect `pipelineLibrary.pending` through the
existing Renderer inspection (or `execution.inspectRenderer` across Workers).
It exposes every recorded live native request with semantic identity, shader
digests, entry points, attachment/vertex formats, specialization constants and
complete recipe state. `preload` distinguishes a missing exact recipe from an
in-progress library index or an entry already declared for startup/background
warmup. The frame's `presentationPendingReason` remains the first
producer blocker, not a complete compilation roster. Hidden preparation retains
its admitted materials until its final preparation membership retires.
An explicit `inspect({runtimeRequests:true})` includes supported bounded
runtime-request history, omitting the legacy full pending list to avoid uncached source
hashing. Default Renderer inspection never materializes that history.
Keep request outcomes/library-local timestamps separate from current pending state;
historical compilation does not establish the cause of a later stalled frame.

When the backend exposes `RhiDevice.createRenderPipelineAsync`, explicit
preparation waits for native pipeline compilation completion. WebGPU forwards
`GPUDevice.createRenderPipelineAsync`; a pending or failed result never becomes
a ready PSO, and the visible draw reuses the completed handle. Ordinary pipelines
without preparation intent retain their existing creation path. Backends without
this optional operation retain synchronous creation semantics; they do not provide
the stronger compilation-completion guarantee. Device retirement and source or
layout replacement reject stale completions.

Readiness follows the actual view, attachment formats, authored state and device
cache; it is not a fixed frame delay. Keep the intent while these inputs may
change, or clear it after a matching ready receipt when the application owns
that transition. This flag does not provide a Source Worker acknowledgment for
switching a new mid-session loadout; retaining the previous selection until
such acknowledgment is a separate game transition responsibility. It does not
prepare an asset library that has not been requested.

App options and recovery data retain immutable source owners. Received WGSL stays
whole, without runtime fragmentation or eager source hashing. Current startup/background rosters retain their device records; replacing or
disposing their generation releases that holding. A new local material/feature owner
consumes completed device work without expanding its admitted source. Source or full
state changes still create a distinct recipe; diagnostic labels are not identity.

`inspect({pipelineLibrary:true, pipelineLibraryLimits})` applies an optional policy
to that single export and returns the actual `pipelineLibraryPolicy` alongside its
complete manifest. A failed export does not alter readiness or recovery.
`pipelineLibraryRequestedOnly: true` limits that export to recipes a renderer asked
the device for; recipes compiled solely because the installed library was prepared
are left out. The mark is kept after compilation settles and lasts for the device.

An imported pipeline library also prepares CPU material-program facts for the
shader sources referenced by its graphics recipes, after native preparation
succeeds. The existing ShaderRegistry owns those source analyses across passes
and device recovery. Compute-only sources remain outside material analysis;
uncaptured graphics sources still prepare on their first ordinary use.

Boot material pipelines read the admitted program's UV count, with the existing
manifest reflection as fallback. Geometry's existing vertex layout derivation aliases
missing UV sets onto the last supplied set; startup never assumes that every
built-in material consumes only UV0. The qualified layout also owns the prewarm
cache key across attachment formats and device recovery.

### Internal resident batch selection

`BatchTopology` now owns a private source-local residency capability. A group
starts closed, cannot be forged or reused after retirement/reset, and a live
Scene row cannot change its claim. Hidden and zero-instance rows still own their
claim until the actual Scene removal. `residentSourcePlan()` retains all source
batches; `sourcePlan()` derives the active source subset. Ordinary unpartitioned
sources keep their existing constant-time root publication. The active unbatched
set follows the same authority; `residentUnbatchedSlots` retains the background
preparation footprint.

`MeshBatchProjection.query` and `BatchTopology.query` return one
`MeshExecutionPlans { resident, active }` pair from the complete source join.
Closing a group does not free its existing windows, change its member roots, or
confuse source batch IDs with physical execution IDs. `querySceneExecution`
consumes the source callback once and carries `residentExecution` separately from
the active `plan`; execution plans are never reinterpreted as source-only resident
links. Actual source retirement still releases windows and obsolete selection
memos. Group identity splits membership, not Mesh/Material resources or shaders.

Prepared rows preserve their exact execution origin through Pass/resource
projection. `assemblePreparedPlan` can derive an ordered, unique whole-contribution
subset of resident rows; inconsistent identities, order or candidate totals fail.
Only constructor-issued outer preparations are accepted; copied/frozen wrappers
have no qualification. This establishes selection structure, not source currentness,
fixed task headers or GPU readiness. Its raw-input observation contract stays separate.
`FilteredPlanContributionOwner.update` maintains the resident rows and windows
once and returns `FilteredExecutionPlans { resident, active }`. The canonical
GPU input source adopts the complete resident source before opening a read frame;
the view still selects only active candidates.

`GpuDrivenView.prepareResidentMembers(plan, scene)` explicitly encodes and retains
member roots independently of active updates. It accepts only owned fixed task
headers and canonical member roots on the same live device/input incarnation,
including empty plans. It acquires replacements before releasing predecessors;
cleanup attempts every receipt, retains failed responsibility and poisons reuse.
Disposal drains these references without another frame. Existing per-read leases
still protect in-flight work until completion. This method does not flush shared
inputs, reserve View capacity or prepare material/PSO resources. Native object
binding partitions preserve canonical subset roots only for the exact native
candidate/member pair; raw inputs retain their observation path.

`GpuDrivenView.prepareResidentHeaders(plan, scene)` additionally encodes and
holds the fixed task's static columns in the same Scene Inputs arena. Each
77-word header owns its member root; the active View table stores only an
eight-byte work-prefix/header-address pair per active task. Ordinary GPU
selection reads these actual shared headers through its existing input binding;
counter, readback and ordering indices remain active ordinals. A header memo is
lookup-only. Independent resident and read-frame leases protect actual node
incarnations, and copied addresses cannot acquire custody. Fixed-plan reuse
checks exact batch/member pairing; raw rows still observe their current fields
and candidates on every encode. Equal captured columns may reuse the same live
node without treating mutable row identity as proof.
The previous View table retains a captured batch-ID lookup hint for rows moving
between active ordinals. It never deduplicates work or grants custody; Inputs
prefers its exact-row observation and still checks the complete captured value.

Header preparation retires its temporary reads before its final Scene/Inputs
and View-liveness check. A stale refusal may already have replaced the inactive
resident lease; that actual lease remains View-owned for replacement or disposal,
while the active lane is independent. Unknown rollback or retirement effects
remain sticky owner failures with cleanup responsibility, rather than silently
qualifying the next attempt. This entry does not flush Inputs, reserve native
View buffers or acquire Mesh/Texture/PSO resources. Normal View update still
performs its native upload and binding acceptance. Complete background source
staging, native capacity, stop gates and Level readiness remain separate work.

For actual View compute, Inputs checks private lifetime facts for the selected
physical buffer and its captured mapping root. Copied, foreign or released reads
cannot grant that custody; changing public reader methods grants none. A held old
snapshot can remain usable after current inputs change, while a failed Scene or
View owner refuses execution. Every Skin task stage checks its actual selected
binding before encoding commands. Retained-shadow hits observe the frame's real
read and refresh changed native input bindings without re-encoding headers or
rewriting compute constants. Compute with a new mapping root still requires the
ordinary full View update. These checks do not provide background native staging
or Level readiness.

`GpuDrivenProduction.prepareResidentBatch` probes one native contribution at an
exclusive idle boundary. It opens a fresh resource read domain, rechecks the
source owner's guard, seals, releases the temporary domain and only then accepts
its deferred entry into the same per-Pass `BatchPreparation` cache. Results are
`provisional` or `no-pass`; returned pins record versions and hold no physical
reference. This operation does not publish an active aggregate or frame barrier.
Missing inactive artifacts reject that contribution while the current active
frame retains its ordinary path. The caller still owns budget admission and the
actual source/attempt guard; no Level or Worker stage issuer is implied.

The same call now stages an unbound inactive Filtered contribution using the
ordinary row/window assembler. It preserves the accepted active publication,
checks the actual issued row proof around staging and retirement, and acquires
replacement CPU windows before releasing old ones. Expected refusal rolls back
new ranges; unknown allocator effects retain all affected journals and require
an explicit owner reset. Ordinary duplicate observations defer dropped-key
retirement until their pass ends. Accepted active IDs and immutable output
windows protect background work from borrowed-source edits and reused holes.
Each staged row also owns its actual encoded task headers and member roots.
Ordinary row rebases acquire successor custody before retiring the previous
hold, so value-equivalent tasks retain their shared nodes through activation.
Negative contributions, membership removal and clear/disposal retire these
holds. Numeric allocator reset cannot clear unconfirmed physical retirement;
that failure and its receipts remain owned. Ordinary update checks its epoch
through callbacks and final publication; clean Scene replacement rebuilds
custody on the new Inputs incarnation.
This cache step does not upload headers, flush Inputs, reserve native View
storage, acquire native Mesh/Texture/PSO leases or prove Render readiness.

`GpuDrivenProduction.createResidentPreparation` advances one group's descriptor
row work using fresh producer reads. It scans the captured resident membership,
then prepares each selected Forward/Shadow contribution in the existing cache.
Final acceptance adopts the exact issued version proofs in a fresh Scene read
domain and transfers real Material/Mesh descriptor references into a hold. The
transfer closes Input/table reads immediately, so held groups do not consume the
128 ordinary read-domain slots or retain a complete old frame. A hold has no
read/submission authority and does not retain native vertex/index buffers,
textures or PSOs. `validate()` replaces custody only after fresh validation and
returns frozen row observations; the task retains its sole release authority.
Cancellation and Production disposal drain it without another frame, including
synchronous cancellation during retirement of a previous hold.

The existing `BatchTopology` issues an opaque group-plan qualification over the
initial complete native execution. Each fresh read must be the exact current
resident output of that topology's Mesh projection. Source and physical execution
tree differences reject changes to the target group; unrelated spawn/removal and
gate changes keep the original group definition and batch/window identities.
A monotonic per-group claim revision also rejects hidden, zero-instance and
unbatched member changes, including empty-group add/remove. Only proved equivalent
immutable roots advance the difference baseline. Private target-group facts reject
using the credential for another group's old index or contribution before resource
acquisition. Cache retirement consumes the certified fresh complete resident
roster, so the captured older plan cannot remove new unrelated cached batches.

The work grant counts owner operations, not a time guarantee. Discovery visits
the complete resident plan, and the final acceptance operation checks the whole
selected contribution/version roster. These costs and retirement must pass the
shared maintenance and indivisible-work budgets before App admission. A `held`
progress status is not currentness or Render readiness; `validate()` is the fresh
check. Ordinary unfinished recordings postpone task work without reading its
producer. Source guards cannot certify Scene lifetime or execution identity:
the owner checks those facts, and rejects synchronous Scene changes around the
guard as well as changes during custody transfer.

Tree-difference work, first full-roster retirement and retention of the initial
complete CPU plan still require measurement under ongoing-world churn. This group
qualification proves membership/window correspondence only; source/asset guards,
fresh descriptor pins and actual native-resource/graph credentials stay separate.

Native execution producers separately qualify immutable task membership. The
Mesh owner seals its own path-copied tree/frame before issuing that fact. This
qualification allows resident-cache retirement to reuse an unchanged roster;
it does not qualify encoded headers, source currentness or resource residency.
Unqualified raw rosters retain actual observation. Active assembly removes rows
only when their resident membership retires. Retained address fast paths require
exact coverage by the adopted active aggregate, and replacing that aggregate
immediately drops its derived coverage memo.

Resource-frame retirement attempts every input, material, Mesh and table release.
An unknown failure retains its frame/pin responsibility, faults the Scene and
keeps repeated retirement/disposal erroneous. Production also becomes terminal
before disposal callbacks and attempts its remaining owners even after failure.
Failed numeric releases are not blindly replayed: this state requires receiver
recovery and is not evidence of successful group retirement.

This is internal owner work, not a Level API or a `Prepared` receipt. App budget admission, complete Render acceptance, production adoption of real
member holds, actual per-view capacity/uploads, all-pass/direct/bundle and shadow-history gates, source
publication identity, Worker protocol and full frame qualification still need
integration before a Level consumer may use it. Ordinary production preparation
still assembles its active rows; the new pair is not proof of background readiness.
A rebuilt source invalidates its old capabilities and requires fresh staging.

## Explicit material resources and depth versions

Cooked material ABI receipts select the declared binding interface. Render never
uses WGSL variable names to choose the interface; see the
[shared declarations](../types/README.md). Scene-depth layouts permit vertex and
fragment reads. `View.viewportWidth` and `View.viewportHeight` provide the current
render extent without requiring a depth texture just to call `textureDimensions`.
They occupy the existing padding at float offsets 23 and 27; the View size and
all existing member offsets stay unchanged.

A feature raster pass that samples and writes the same depth target must declare
`sceneDepth: 'before-pass'`. Graph projection copies the single-sample depth into
a separately leased texture, binds that snapshot for sampling, then keeps the
original attachment writable for this pass and subsequent consumers. Undeclared
or `read-only` writers fail with `resource-descriptor-invalid`; multisampled
feedback also fails until a separate snapshot producer exists. Read-only depth
sampling keeps the original attachment read-only. VFX cannot coalesce explicit
snapshot boundaries into a single draw pass.

Uniform-only direct mesh/material bindings use bounded physical pages in the existing
per-view grow owner. The logical mesh/material slot order and shader binding windows
stay unchanged; one resolver supplies each page handle and its dynamic byte offset to
color, sprite, skin and shadow recording. Mesh windows can overlap page boundaries, so
the upload owner writes every intersecting page tail. Clustered materials retain the
complete lighting bindings and the current SSAO view when selecting a mesh page.
Pages remain at most 16 KiB
(and within the device uniform binding limit), append without rotating live handles,
and follow the existing DeviceScope generation and allocation rollback lifetime.
Storage-capable devices retain shared arenas and whole-buffer GPU Scene bindings;
mesh rows and interned material slots have independent capacities and growth demands.
Each stream uses its own stride and binding window to enforce device limits; growing
one stream retains the other stream's physical handles. Growth publishes atomically,
and failed allocation keeps both prior capacities. Complete draw rows are bounded by
both capacities on degradation. Independent CPU shadow transforms still occupy mesh
rows even when their materials share the main table. This bounds driver-side uniform
layout conversion without changing shaders or RHI semantics.

Material numeric storage is keyed by shared asset root. Accepting a material frame
allocates and releases only roots in its persistent change set. An actual draw
prepares its selected immutable version and exact texture/sampler tuple once;
probe or view binding classes reuse the same numeric slot. One submission pins
the immutable versions and texture/sampler tuples its draws actually use; simultaneous old/new versions
fork that root slot until queue acceptance, while ordinary consecutive frames
retain ordered writes to the same slot. Unused materials and
unrelated texture edits trigger no packing. Physical buffer/page write evidence
keeps fixed older frames correct and retries failed writes without publishing success.

Mesh defaults and complete authored override tuples form shared Pass expressions.
Material adoption replaces only its fixed source and Pass roots; it does not visit
Mesh expressions or their instance members. A changed Mesh compiles only that
Mesh's distinct authored bindings into actual Pass work and demand counts. The
cost follows those bindings and produced Passes, not the number of instances or
unrelated meshes. Actual draw traversal merges member order; a completed traversal
retains that order on its fixed work root for subsequent draws and scalar edits.
This costs one binding reference per consumed Pass member until that work and
its retained frames retire; partial queries never precompute the remaining work.
Each consumed membership walk owns a private cursor and one reused numeric result;
independent readers and early return never share progress. Rank lookup reads that
fixed sequence directly. Public dispatch entries retain their ordinary identities
and complete-traversal generation policy. The existing read cache stamps its
entries in one table, retaining only consecutive-query readers without mutating
returned observations. Cold entry metadata and expiry scans remain cache costs.
Binding preparation selects programs once per shared Mesh, authored tuple and
geometry context, including vertex-color availability from the fixed layout.
Rigid and skinned instances can share a Mesh without sharing an incompatible
program. Worker asset rows carry the accepted material context table when it
changes; scalar rows reuse it and previously published program artifacts. The
receiver binds that fixed table to its admitted payload, never the latest GUID
entry, so old frames and later Mesh layout changes preserve the same source.

A Render receiver publishes its backend and material capability tier. Worker
material projections carry every pipeline, geometry, visibility and address
variant in that domain, plus its backend's ray closure. Unrelated tiers stay
in source Ready; they do not cross the Worker boundary. An unsupported custom
set keeps its complete contract for ordinary admission. A new receiver epoch
creates a fresh publisher and selects again from the complete source contract.
Within the receiving domain, unselected cooked programs remain lazy
`sourceEncoding: 'utf8'` declarations whose artifact is their sole byte payload.
Receiver admission still checks byte digests, schemas and ABI metadata before
commit. Device registry recovery adopts these declarations and prepared CPU
facts without preparing unused variants.

Mesh rows contain only instance facts: current/previous transforms, temporal and
surface metadata, and an optional Sprite region. A real draw stages its selected
source row; the submission boundary coalesces those dirty addresses. Material
value or flip changes never repack mesh rows. Sprite flip belongs to the shared
material, while `SpriteRegionOverride` stays in the draw row (176-byte storage
layout, 96-byte uniform layout, both using aligned 256-byte direct addresses).

Renderer startup prewarms seven common unlit/output pipeline specs. Standard PBR
uses the material pipeline cache keyed by admitted geometry, lighting, render
state and attachments. Recovery acquires and validates the replacement device,
surface and environment roots before publication (20-second deadline); the
first ordinary frame after publication prepares pipelines through this cache.
The separate generic Standard bootstrap matrix and unused
`PipelineState.standardPipeline` handle are removed.

Deferred lighting keeps immutable pipeline/layout variants in their live device
scope across graph replacement. Device, view layout, complete cooked shader,
cluster/LUT contract, fragment entry and ordered target formats determine reuse.
Graph texture views and bind groups remain local to each graph. Scope retirement
clears the program references; failed creation stays retryable.

## Presentation transform authority

All render extraction reads Scene's `readPresentationWorldMatrix`: meshes,
skin joints, cameras, light/probe captures and terrain share one sampled
hierarchy. Each sampled joint world is one shared row in the renderer-owned input
arena; a joint edit updates that row only, with no joint-to-Skin fanout. Native
publications copy those same matrices and publish half-fixed-frame changes even
when the exact simulation root did not change. Static Skin membership (Skeleton
identity plus full ordered joint handles) is published separately and alone
determines rebinding. Deformation multiplies joint world by inverse bind only at
actual draw demand: GPU candidates claim, deduplicate and resolve transient
current/previous task output before culling, and Direct/uniform draws write
transient task buffers. No binding retains a pose palette across frames.
Physics keeps GlobalTransform.world; Render owns no interpolation history.

Skin input frames capture their owner's logical content revision. Actual joint,
Skeleton and Binding edits advance it; identical writes do not. Retaining an old
frame preserves its captured revision even after newer edits. The revision is
independent of recyclable GPU addresses and remains diagnostic metadata after
release, without retaining input pages. A shadow view records this dependency
with its retained depth and can reuse an unchanged Skin pose. Changed, missing
or unknown Skin facts invalidate it; ordinary light, caster, material and graph
invalidation still applies. New graphs explicitly initialize their physical
Skin task resources even when depth itself is retained.

CPU Skin shadow demand retains a staged GPU route across binding-count edits
and canonical numeric-only material edits. The existing material batch class
proves unchanged programs, physical bindings and admission; only changed
accepted material versions are compared. Borrowed numeric values cannot widen
that proof across program tables. A changed class, added/removed material
or unproved custom-program replacement keeps conservative CPU demand. This
does not retain a CPU palette or replace the current frame's resource fence.

Skin demand runs after GPU preparation, so losing the resident lane widens this
frame's CPU demand before recording. Prepare captures the shadow caster query
and fitted lights without walking Skin rows; Queue resolves only its CPU Skin
residuals under the current program fence. Main and shadow queries intersect
captured Skin membership with their own residual sets through fixed bitmap
diffs. They do not materialize rigid residual rows to discover Skin bindings. A Mesh source is fully
GPU-owned only when every authored submesh execution is covered. Residual
coverage invalidation indexes each submesh's material/geometry route, including
mixed GPU/CPU Skin meshes; owning the first execution never suppresses the
remaining CPU palette demand.
Capture, unknown shadow fits, generated rows and missing index evidence retain
conservative candidates. Row frames capture the sparse index roots they describe;
later writes and slot reuse do not change an older frame's query.

Implicit engine defaults enter the accepted material frame only when a real Mesh
slot query consumes them. Explicit overrides retain their authored resources;
an unused fallback does not widen the frame's borrowed-value proof. A later
missing override admits the default through the ordinary effective-Mesh query.

Residual camera admission consumes the Scene row journal and the fixed residual
and unavailable slot-set diffs. With unchanged frusta and bound resources, a row
edit tests only that row; a removed, unavailable or newly GPU-owned slot releases
its retained admission without resolving a bound. Hidden, bounded and Skin
membership remain fixed bitmap roots for captured frames. Changing Skin inputs
re-tests residual Skin rows only. Owned material edits preserve admission when
the displacement interval and position proof agree. Camera, Mesh, unknown/raw
material changes and a lapsed row journal retain the complete residual test.

## Managed simulation scene SDF

Retained scene freshness uses the existing consumed asset closure and change journal. It does not inspect each entity, Mesh or Material to find asset edits. Fixed material and Mesh frames supply current bindings when an actual field projection is required; native Cards use that same source fence and device generation.

World attachment remains lease-owned: disposing the last `renderer.attach(world)`
lease detaches that World and retires its scene inputs after their last submission
completes. Another live lease keeps the attachment valid; disposed leases cannot
be drawn, and attaching the World again creates a fresh read lease.

`RenderFeatureSceneResource` can request `kind: 'scene-sdf'` for the current
source and a
[`RenderFeatureSceneSdfDescriptor`](src/features/scene-sdf.ts). The producer
reads the full current retained CPU composition even when GPU Scene tables or
GI are absent. The actual recording RenderSystem passes its current retained
projection and resource scopes into preparation, including per-view recording
and recovery candidates; the shared field owner retains no inactive primary
scene callback. Display views do not choose its range or collider roster.
Every author-visible static Mesh in that World must carry a checked geometric
field; unsupported deformation or material coverage rejects the request.
The closed diagnostic owner is [`SceneSdfUnavailableError`](src/errors/scene-sdf.ts).

```mermaid
flowchart LR
    Mesh["Ordinary checked Mesh field"] --> Scene["Retained composition"]
    Scene --> Compose["Demand-scoped shared graph producer"]
    Compose -->|"same physical storage buffer"| Update["Fixed-tick VFX update"]
    Update --> Receipt["Renderer receipt and fence"]
```

The buffer has a 256-byte grid header and canonical 16-byte Global SDF voxels.
Composition writes the voxel range at offset 256; consumers bind the complete
buffer. Matching range/source requests share it without a texture copy. Initial
production is graph work even on a render-only frame; unchanged accepted fields
skip composition. Candidate replacement adopts only on accepted submission.
A source changing inside a transaction fails closed, rejected candidates retire,
and accepted resources survive their last consuming fence. World detach and
device recovery use the same lifetime owner. The particle helper and response
contract belong to [VFX](../vfx-render/README.md#managed-scene-sdf-collision).

> [!NOTE]
> This package-owner README contains physical `@forgeax/engine-render` imports
> in internal ownership examples. Game-facing code should use the public
> facade `@forgeax/engine/render`; the Bloom consumer route is documented in
> [hello-bloom](../../apps/hello/bloom/README.md).

> [!IMPORTANT]
> The Standard pipeline keeps dark-gradient color in `rgba16float` until one
> `outputTransform` reaches the `surface.storage.raw` endpoint; `inspect()` and
> `observe()` expose stable graph/backend identity facts, while pixel metrics
> belong exclusively to the Engine-owned hello-fxaa fixture report.

Skinned main-pass draws select their group(2) layout from each submesh's resolved
material pipeline contract. Direct skin and clustered skin may coexist on one
mesh; the binding cache includes the selected layout, and the uniform Skin task
address dynamic offset selects the draw's transient output. Pipeline preparation remains the admission authority;
recording does not probe a separate canonical skin program or infer bindings from
shader names.

## Adjacent LOD coverage

Resident rigid Standard PBR meshes (opaque or alpha-masked) use
complementary screen-door coverage in the GPU LOD lane. Author the usual
`MeshAsset.lods` and `lodHysteresis`; no second component or material alpha
animation is required. The existing fractional boundary band defaults to 0.08;
zero retains a hard switch, and its batches keep the discard-free Standard
surface (no dither specialization). Outside the band, exactly one level is
drawn. The band is spatial, not a timed transition: every instance inside it
stays dithered while the camera holds, which TSR resolves as moving noise on
dense instanced foliage. Use `lodHysteresis: 0` for large `Instances` forests.

For boundary $b$ and half-width $w$, the lower-detail coverage is
$t = 0.5 + (b - h) / (2w)$, where $h$ is projected screen height. Each band is
bounded by neighboring threshold midpoints so only adjacent levels overlap.
The same screen-space noise partitions the pair into complementary samples:
the outgoing level keeps $n \ge t$ and the incoming level keeps $n < t$.
Reversing or stopping the camera reverses or holds coverage without a timer,
random reseed, or per-object transition history. Camera teleports select the
new band directly; they do not enqueue intermediate levels.

| Path | Behavior |
|:--|:--|
| Standard Forward / Deferred / generated ShadowCaster | The selected pair uses the same signed coverage value; depth writes and authored alpha clipping remain enabled. |
| Standard temporal data for rigid LOD meshes | Reuses the selected geometry and coverage; transition samples reject stale color history. The depth-and-velocity prepass and the scene-data producers (`fs_scene_velocity`, `fs_temporal`, `fs_temporal_depth`) consume the colour pass's per-level compacted indirect commands, as Unreal's HISM does for every mesh pass. Admission is by name for the stock Standard program, or by the program's own proof for a content-addressed (Pack-cooked) one: `positionBounds: 'standard-input'`, `vs_temporal` and those fragment entries. A program without either proof records a direct residual draw at LOD0 in that pass. |
| Cached camera-only frame | Grouping, candidates and the filtered plan are retained across every band and threshold; the GPU cull recomputes height, level and coverage from the view camera. |
| Missing lower mesh or invalid projection | Resident fallback remains visible; a missing level never fades to an empty draw. |
| Skinned, transparent, or arbitrary custom shader | Existing single-level behavior; no uncontracted opacity or extra draw is injected. |
| CPU lane (no compute, storage or indirect, e.g. WebGL2) | Rigid indexed meshes hard-select resident levels per camera from the same projected height, without crossfade. Explicit `Instances` select each composed entity/instance transform independently. Uniform-only opaque collections group equal levels inside each 128-instance page, so alternating levels need at most one draw per page/level/submesh. Main and shadow recording share the same packing and selected resident `first/count/baseVertex` ranges. Authored matrices, generations and ordinal identities remain unchanged; each distinct view permutation owns its buffer. Unchanged revisions upload nothing, a proven next revision uploads affected buckets, and skipped revisions upload conservatively. Blended collections retain original-order consecutive runs; storage-backed CPU draws retain their existing ranges. Skinned and morphed instances keep LOD0. Source submeshes retain material/claim identity; meshes without resident ranges keep their source index range and zero base vertex. |

The GPU cull owns selection. Each candidate derives its projected height from
its composed world matrix (GpuScene root transform times its instance row, the
same matrix the frustum and occlusion tests use) and local bounds plus the
view's `LodViewConstants` (camera position, projection, height scale), then
hard selects a level or, for crossfade-capable batches, a coverage pair. Every
`Instances` row is one candidate, so each instance selects its own level from
its own position and scale, as on the CPU lane: a forest drawn as one entity
per variant draws near trees at LOD0 and far trees at their impostor level
while the camera moves, with no game-side distance split. The selection writes
each visible instance into its level's compacted segment of the batch, and each
level is one indirect command; a plain entity's identity instance row leaves its
height unchanged. LOD distance uses the transformed local AABB center, so
relocating the mesh-local origin with a compensating entity transform preserves
coverage and selection. LOD members with an identical chain share one batch;
the batch owns one indirect command and one visible segment per level, so a
level change moves an item between segments without touching the plan. There
is no CPU height payload and no per-frame CPU walk of instances.

The compared quantity is the **screen size** (Unreal `ScreenSize`): the
bounding sphere's diameter over the view height, `r / (d * tan(fov / 2))` for a
sphere of radius `r` at distance `d` (`2r / viewHeight` orthographic). A
level is drawn once the screen size falls below its `MeshLodLevel.screenSize`.
Thresholds may exceed 1, so a large mesh near the camera (a 25 m tree 30 m
away has screen size 1.5 under a 37 degree view) can switch as early as the
content allows. Author a switch distance with `lodScreenSize({ radius,
distance, fovY })` from `@forgeax/engine-types`. The GPU row stores the root's
screen size as the largest finite f32; selection never reads it.

Lower mesh levels become physically resident independently as their ordinary
Catalog payloads arrive. Missing levels retain their authored index without
substitute geometry; the selector falls back to the nearest finer resident
level. Later arrivals preserve resident levels and settle before validation
captures frame bindings and the residency epoch. Earlier submissions retain
their allocations through the existing submission lifetime.

Unchanged mesh submission and completion register or remove one pending fence
without visiting resident meshes. Fence storage is O(F), where F is the number
of unfinished submissions; a lease release or first retirement attaches those
fences in O(F). Later submissions do not extend a released caller's wait, while
delayed physical retirement captures work submitted before eviction. Already
retired meshes accept later uses only through explicit leases. App execution
constrains F through its existing render pipeline capacity; direct Renderer
calls have no cache-enforced hard limit.

Immutable meshes share vertex and index buffers by exact uploaded bytes and
physical usage until their last physical owners release them. At 64 KiB and above,
ordinary buffers compare exact bytes in 1 MiB SIMD chunks using a fixed 2 MiB
scratch allocation. Smaller buffers, shared memory and hosts without SIMD retain
the scalar scan. NaN payloads, view offsets and tails remain byte-exact; no result
or source reference survives a comparison. Index sharing
also matches format and retains zero padding and rebased LOD ranges.
Retiring one mesh preserves sharing through surviving meshes,
leases and submissions. Exclusive in-place writes remove the old immutable byte
identity before mutation; failed uploads acquire no shared allocation ownership.
The final physical release also drops the CPU comparison copy, even while an old
draw result retains the destroyed buffer wrapper. Exclusive writes drop that
obsolete copy when they leave immutable sharing.

Mesh residency changes retain unrelated prepared batches and static shadow
layers. Each resident mesh carries its last content epoch from the residency
owner's sequence, including in-place writes. Changed prepared primitives join
the existing GPU Scene content log, so shadow views consume their conservative
bounds independently through ordinary dynamic classification and partial updates.
Replacing a submission plan is a content change after physical source checks pass.
When a changed caster moves to the dynamic layer, its old and new bounds still
clear its retained static footprint; unavailable bounds require a full redraw.
Static layers observe scene changes only for members of their retained GPU plan;
removing a dynamic or unrelated caster cannot invalidate depth it never wrote.
New static members and removed or replaced static members still use the existing
plan comparison and old/new bounds, including slot reuse. Final layers retain
scene-wide change checks for their dynamic and CPU residual casters.
Shadow draw projections retain their topology and physical binding resources when
camera or caster motion invalidates depth, including source edits outside the view.
Each view checks its retained plan, meshes, physical bindings and shared execution;
an unrelated source-plan replacement does not discard every view's bindings.
Within one pending submission, views with the same source and candidate membership
share the candidate plan. Frusta, uploads and GPU buffers remain view-owned;
aborted or replaced views receive fresh projected candidate plans for re-upload.
After these shared binding checks, a changed plan retains individual projections
whose batch, first draw, material program and physical window remain unchanged.
Fresh equivalent artifact wrappers retain bindings; shifted visible windows do not.
Each existing projected shadow batch owns its prepared native command cache.
The cache observes current physical pipeline, view/material/mesh bindings,
vertex/index buffers, indirect ranges and LOD windows; changed buffer contents
alone do not change those commands. Batch retirement releases its cache references.
The view owns aggregate command hit/build/recorded-command counters. Depth reuse
is a separate decision: a final dynamic layer can redraw while its commands hit.
Shadow plan comparisons skip identical batch references and use the canonical
submission membership index for affected primitives and reordered membership,
without a second primitive-to-draw registry. Inspection reports successful view
hit/rebuild decisions, first rebuild reasons and actual retained-content comparison
work; those counters do not describe every preparation scan. Measured maintenance
and negative outcomes are preserved in the controlled game report.
Shadow selection uses the native view's ordered candidate ranges and its existing
slot/generation index. Material adoption changes shared execution rows; it does
not rebuild entity claims, shader maps or a consumer index. The actual submesh
queries its view selection only when recording a direct draw. A static selection
is usable after its retained depth was submitted, or after its raster completed
in the current recording; GPU culling to zero still owns that selected draw.
Shadow material validity derives from the selected compiler entry read sets and
the existing schema-driven uniform writer. A parameter edit compares changed
shared material roots and their read bytes; it never walks caster members.
Selected texture/sampler versions are captured during shared shadow preparation,
so a texture-only edit invalidates the affected depth while unrelated Catalog
activity does not. Unknown shader facts invalidate conservatively. Shared mesh
execution replacement retains candidate-array identity, including submesh growth;
physical material-address changes alone do not invalidate equal depth content.
A changed shadow-read asset redraws the full static layer, since geometry history
cannot bound a material-only change. A proved empty geometric region set keeps
its submitted depth and completes the current selection without caster work.
Main material binding caches retain their own asset versions and physical views,
with no global texture/catalog epoch. Internal `preparedMaterialTexture` resources
join this same binding/cache path; their producing renderer owner retains the GPU
lifetime, and they do not become author assets or public render targets.
`preparedMaterialParameters` supplies immutable numeric parameters at the same
recording boundary. Its identity joins the uniform version key, so replaying a
fixed Terrain plan may acquire current GPU addresses without changing its author
snapshot or overwriting earlier draws in the same submission. Capture and display
runtimes sharing one physical material buffer share its address allocator; replacing
the storage controller starts a fresh allocator for the recovered device.

The compiled GPU raster graph keys its captured vertex/index buffers and geometry
layout directly. Replacing an asset handle with another resident mesh sharing
both physical buffers keeps the graph, as do unrelated residency and in-place
content writes. Each asset residency and submitted-frame fence still owns its
allocation lifetime. Physical buffer, index format, layout, capacity, scene or
selected-program changes rebuild the graph.
The raster owner compares complete graph facts before retaining a short opaque
identity, so outer graph keys do not reserialize all raster classes each frame.
Replacement owners always receive distinct identities.
Within that projection, equal shader, vertex-layout and render-state inputs share
one lazy set of raster pipeline resolvers. Distinct physical mesh resources
still own separate declared graph buffers and index formats; triangle-list index
width does not split pipelines, while strip topology and Surface entry routing do.
Only successful format selections are retained, and failed admission retries on
the next use. This sharing ends with the compiled projection.
Within one main raster encode, rigid clustered batches resolve their shared
whole-scene transform and lighting binding only on first use. Each new encode
starts fresh; Skin task output still resolves separately, and pipeline transitions
still rebind group(2). This adds no cross-frame binding cache.
Raster class keys use the shared geometry, selected program and physical buffers.
Object-specific reflection-probe selections partition geometry independently of
material content. Probe texture generations retain those partitions; a changed
probe address or object selection publishes new binding classes.
Prepared batches compare their own selected producer artifact, so an unrelated
material entering or leaving the frame does not rebuild their admission facts.
Main and shadow programs are selected once per shared geometry/material binding
from the accepted material frame. Main raster binding addresses a shared material
and its physical resource class directly; shadow binding addresses the shared
material's resource scope. Neither path searches candidate entities for a material
representative. Surface admission and adapter construction use the selected artifacts. Unused publication entries and changes to the first
resident fallback do not invalidate the graph. Selected shader entries, receipts
and shadow programs still refresh pipelines and shadow bindings, including across
unsubmitted replacements and aborts.
The main material table also accepts GPU-only frames with no direct draw rows.
Its demand comes from the prepared batch partitions and its values from the fixed
material frame. Resource classes such as `probe:<index>` address the sorted,
possibly sparse probe table directly; an unfinished probe keeps the skylight
fallback. Material capacity cannot silently truncate that shared demand.
Native direct shadow work selects shared executions before visiting their members;
GPU and absent executions do not enumerate members. Selected submeshes retain their
authored draw indices and physical ranges, including non-indexed first vertices.
Nine-slice sprites share material-derived geometry and require a single source
submesh; a multi-submesh source fails with `rhi-descriptor-invalid` rather than
discarding its other draws.
Direct transform addresses belong to the retained Scene's source slot and
generation, not a pass's list position. The existing range allocator gives
ordinary, terrain-section and folded transforms independent addresses; Scene
removal/reset returns their ranges directly. Each view keeps its existing private
buffer, while its captures reuse those addresses. Folded identity and the ordinary
transform coexist, so a capture that disables folding still sees the source pose.
The next frame retires only the preceding frame's actual folded allocations before
reserving ordinary draws; an optional fold cannot occupy their capacity indefinitely.
If its extra identity slots exceed the budget, the frame records ordinary draws.
Sparse uploads coalesce changed physical addresses without compacting surviving
draws. Native submissions require capacity for their complete physical address set.
Material readiness observes the residency owner's accepted texture receipt and
mip count; source mip layouts are derived only when a texture is admitted.
Each synchronous presentation, inspection or submission projection observes a
shared material snapshot once per resource scope. Later phases and frames read
the owners again, so recovery and newly resident resources remain observable.
Snapshots without texture, sampler or video dependencies share the observation
by MaterialAsset handle within that scope; their numeric and color values do not
change resource readiness. Resource overrides retain snapshot-specific observations.
Cooked values-only children observe their accepted publication program owner;
the child GUID does not become a second program owner. Uncooked payloads and
actual program-owner failures retain their structured diagnostics.
Cloned snapshots sharing a texture payload validate its mip layout once within
that synchronous projection. The next projection validates live author data again;
GPU admission, material failures and video readiness retain their owner reads.
GPU residency indexes complete numeric handles within resource-scope tables.
Weak World tokens isolate equal handles without retaining their source World or
building strings on cache hits. Empty tables retire with their final mapping;
replaced allocations still drain through their existing submission leases.
Within one GPU artifact collection, an accepted target reuses vertex-color derivation
and admission for repeated draws with the same program, material/deformation, receipt
and immutable vertex-input table. Current program identities and entries are still
read for each draw. Changed inputs re-enter admission; a rejected draw never replaces
that target.
The retained scene shares canonical frozen prepared vertex-input tables, including
receiver-owned ShaderRegistry receipts, across entities. Extraction derives mesh input
tables once per immutable Geometry layout; an authored attribute-mask change selects
the new canonical layout before reuse. Borrowed tables are copied
into immutable owned values; each replacement snapshots their current values again.
Accessors and custom array methods retain the original copying/observation path.
Shadow admission retains matches by owned table and immutable shader requirements;
mutable or accessor-based requirements and borrowed geometry remain live observations.
Transform-only updates reuse those values. Mutable manifest receipt tables still
take the copying path until their producer owns immutable data.
Material pipeline selection queries the ShaderRegistry's manifest index directly.
Runtime-published programs without a manifest row remain ordinary missing lookups;
the renderer keeps no parallel manifest cache or per-draw publication scan.
CPU geometry recording prepares mesh-page bindings only after an actual submesh
survives GPU ownership, selected-pass and transparency filters. The skin binding
resolver runs for that selected skin consumer, without a closure per candidate.
The CPU directional atlas compares mesh identity and content epochs from the
existing complete caster validation, including off-camera casters; it does not
invalidate for a resource the caster set never consumes.
CPU shadow recording consumes the same fixed `MaterialFrame` as GPU preparation.
Each actual triangle submesh reads its accepted Pass list, bounds and material
slot. Multiple Shadow Passes remain direct; Forward transparency does not decide
Shadow admission. Hidden or non-casting objects leave the existing caster classes,
and point/line submeshes have no Shadow execution. Reflected and terrain receiver
raster state remains explicit at the consumption point.
The final layer observes the fixed material root whenever direct casters exist,
including morph and terrain geometry. A root change or leaving the direct lane
invalidates final depth; static GPU depth keeps its independent selected-batch
checks. This is conservative across direct materials and does not walk instances.
View-derived terrain materials join the same fixed root when their sections are
generated. Capsule geometry stays on the entity; its build and inspection consume
Shadow participation from the accepted material frame.
Within one GPU shadow recording, adjacent batches sharing the same immutable
material and shadow artifact reuse the material owner's accepted binding while its
residency epoch, uniform/scene buffers and pipeline resources remain unchanged.
Dynamic Canvas, video and target sources still visit their resource owner for
every batch. A later recording queries the artifact, schema and layout again,
so layout publication, recovery and failed binding retries remain observable.
Fallbacks from incomplete texture or sampler residency do not become accepted
bindings; the next batch still retries their owner.

Standard graph LightMode selectors share internal deeply frozen requests. The
matcher recognizes only those exact identities and reads each pass tag once,
without allocating selector entry tuples. Custom selectors retain eager
`Object.entries` observation, including accessor ordering and thrown values;
copies and proxies use the same custom path. No selector result is cached.

During a transition, GPU candidate/visible histograms count raster candidates,
including both levels. `geometryWork` exposes the extra work (`indirectDrawCount`
stays one row per level); `rootGeometryWork` counts the original candidate once. No extra material,
bind group, texture, render pass, or persistent transition-state table is added.

The regression fixtures are `lod-transition.unit.test.ts` in Render and the
shared `lod-transition.fixture.ts` Browser/Dawn journey in Runtime. The Dawn
journey saves real frame tapes, selected work indices, bindings, color/depth
readback, and live/fresh-device replay comparisons under
`artifacts/lod-transition/dawn/`. Per-instance selection is gated by
`instance-lod.fixture.ts` (Runtime, Browser and Dawn): one `Instances` entity
whose near row must draw LOD0 and far row LOD1 in the same frame, then again
after the camera moves; `lod-origin.unit.test.ts` holds the CPU reference.
`instance-lod-scene-data.dawn.test.ts` (Runtime) requires the Deferred + TSR
`standard-scene-data` pass of a cooked forward-only chain to draw the same
indirect commands as its colour pass.

References: [Three.js LOD](https://github.com/mrdoob/three.js/blob/dev/src/objects/LOD.js)
uses hysteretic single-object visibility; the contrasting coverage approach is
Unreal's [Dithered LOD Transition material option](https://dev.epicgames.com/documentation/en-us/unreal-engine/material-properties-in-unreal-engine).
The Unreal documentation endpoint was access-restricted during implementation;
this implementation uses its own deterministic coverage contract and tests.

Native presentation uses the same Renderer and frame receipts. A context's explicit
`supportedAlphaModes` controls composition selection: prefer premultiplied when
supported, otherwise opaque; an empty list fails before configuration. With no
capability fact, browser/WebGL2 defaults remain unchanged. Native windows do not
inherit transparency from their WebGPU backend name.

## Public frame contract

The built-in output transform has one registration owner after shader preparation.
An empty RhiNull manifest uses that same owner for its structural placeholder;
an unloaded registry cannot select the empty-manifest path. A missing canvas fails
before backend acquisition.

Initialization validates the boot pipelines, base Standard PBR/skin modules,
GPU-driven programs and producer-declared shader inputs, and waits for boot GPU
work before publishing the device generation. On backends with synchronous shader
module creation, unused Standard PBR/skin variants are created when their first
pipeline is requested. That first draw does not enqueue asynchronous module
warmup or omit the material. Async-only backends retain device-compatible variant
prewarming. Authored material and declared feature preparation is unchanged.
Boot module aliases and fallback module lookup compare complete source bytes
through the Shader owner's admitted fragments. Matching does not materialize
every unselected capability variant; byte-identical aliases retain their labels.
Point-shadow lane inspection reads complete WGSL temporarily without retaining
unselected variants in the Shader decode cache. The Forward projection utility
contributes point-shadow availability through the submitted receiver's point
channel.
Prepared material and View-only depth programs share one View/scene-depth ABI
descriptor in `assembly/material-shader-policy`. Renderer derives its admitted
Atmosphere flag and retains ownership of native layouts and generation caches.
View-only depth recording binds exactly that descriptor's entries. Its View
uniform uses the selected buffer offset directly; it does not supply dynamic
offsets or inherit the Standard material's additional bindings.
`render-standard-material-and-scene-depth` retains the full Standard View ABI
and dynamic offsets. Its sampled depth view is created only on an existing
View bind-group cache miss; the cache follows the device scope, immutable
pipeline/layout accessor and all current physical lighting/depth resources.
View uploads and fog offset changes reuse the bound resources.

An unused malformed Standard variant therefore fails when selected, rather than
at initialization. Synchronous creation failures use the existing structured
material-pipeline error; native WebGPU validation reaches `Renderer.onError`.
Explicitly prewarmed modules belong to the Renderer device generation. Its scope
retains them until retirement. Runtime Feature installation uses a child scope
that releases its modules on failed installation or uninstall. Adapter lookup
uses weak handles and validates the seed source before reusing an alias. Recovery builds fresh
device-owned modules through the same preparation boundary.

Material graph projection and command recording consume the immutable
`MaterialShaderArtifact.program` published by ShaderRegistry. Camera motion,
graph replacement and material pass selection do not rescan shader source for
group-2 or ProbeBlend bindings and do not recompute program identity. Replacing
source replaces the complete program description; GPU recovery preserves the
CPU description through the registry fork.

GPU-driven material pipeline lookup uses the admitted geometry projection and
shader UV count directly. Cached pipelines do not reconstruct vertex descriptors;
custom material factories receive the original projection. Only a legacy pipeline
miss derives a GPU descriptor, including geometry-owned missing-UV aliases and
their stride adjustment. Empty projections still fail before cache lookup.

GPU raster graph classes retain physical mesh, layout, selected program, texture
specialization and render-state facts. Texture/sampler asset changes and alpha
cutoff admission keep their source batch boundaries but reuse the same compiled
class: encoding reads each live batch's material bind group and current material
rows. Shadow coverage still selects and invalidates through the shadow owner.
Material asset textures remain owned by residency rather than the raster graph.
Shadow recording also reuses the last successful pipeline for adjacent batches
with the same immutable program, layout and raster facts within one invocation.
Each batch still resolves its live material and draw bindings; a later view or
invocation starts a fresh lookup.

Material extraction and GPU Scene row packing also reuse the selected program's
admitted nonempty `paramSchema`. Native publication acceptance installs programs in
the receiving ShaderRegistry, then rebinds snapshot schemas with identical complete
content to that owner's schema before retaining scene rows. Multi-pass selection,
defaults and author metadata participate in that check; merged or distinct schemas
keep their own values. Stable frames reuse the admitted interface without repeated
shape checks or layout derivation. Unregistered programs and uncompiled custom Surfaces
retain their authored schema projection. Empty shader-manifest layouts retain
the authored or built-in Sprite fallback; the built-in Standard ABI remains canonical.
For local Worlds with a separate AssetRegistry, source assets still own material
values and cooked program selection. Snapshot entry reads and position-bound
receipts come from the receiving Renderer's ShaderRegistry, matching the artifact
used for recording. An empty source shader registry cannot erase an admitted
Deferred `fs_gbuffer` entry, and a missing receiving artifact remains unavailable.
CPU uniform packing also selects the built-in shader's own parameter schema when
an authored material omits it. Unlit, Sprite and MSDF parameters must never inherit
Standard PBR byte offsets or defaults; numeric packing and texture-coordinate
projection share that schema selection.

\`Materials.standard({ baseColor, flatShading: true })\` and \`Materials.lambert\`
can select primitive geometric normals without changing mesh attributes. The
optional \`flatShading\` u32 material field selects smooth (0) or flat (nonzero)
shading in the same cooked program; omitting it retains the canonical ABI. The
stock Surface uses that basis for base normals, normal/bump maps and triplanar
projection. Rigid and skinned Forward/GBuffer suppress smooth-normal specular
broadening for flat faces; Forward clearcoat uses the same normalized, face-oriented basis.
Standard Forward/Deferred derive parallel orthographic view rays from the existing
View projection, so Fresnel and highlights do not vary with the camera position.
Shadow receiver geometry remains independent of the selected shading mode.

Material binding assembly retains resident texture/sampler handles across Worker
clones and numeric material edits. Dynamic sources, binding-source changes and
physical resource generations still invalidate it. The existing immutable-schema
projection also owns field lookup and texture order; recording does not scan the
schema for each texture or rebuild these lists on an assembly-cache hit. Only
owner-admitted schemas use that index. Unadmitted schemas retain Types' exact
shape validation and current per-field reads, including edits during target
resolution; array identity alone does not establish immutability.
Shared-layout compatibility uses Shader's admitted canonical user-region schema.
Admitted candidates retain their identity when no physical fields need exclusion;
raw or filtered schemas keep their original field observation and validation.
The material layout and recording paths both derive physical texture fields from
that schema: ordinary textures precede IBL and physical maps retain their fixed
slots. Cooked program digests and authored aliases use the same binding rule.
The layout and bind group also share the registry's cold source binding facts when
removing an undeclared backdrop sampler. Cooked material families use the union of
their complete entry-read contracts, retaining a declared transmission backdrop
even on a 16-texture device. Capability templates, unknown declarations and the
fixed Surface medium ABI retain their existing binding policy.

GPU source topology groups World, source mesh/draw and shared material bindings,
including geometry whose current Forward pass is transparent. Main and shadow
executions prepare independently from the accepted material frame; changing a
Forward pass never removes a capable ShadowCaster pass. Binding preparation reads
shared geometry, program and residency facts without selecting a representative
entity or traversing candidates. Reflection-probe partitions depend only on object
selection and physical probe indices. Material edits preserve their membership.
Zero ShadowCaster passes select no execution; multiple passes remain direct, and
one pass independently checks the supported shadow raster state. A view with a
fixed geometry selection retains its candidate ranges when shared execution rows
change, including material descriptor replacement. Its depth invalidation does
not expand the material change into an instance list.

Stock GPU recording omits a built-in Unlit color draw with explicit zero color
mask and disabled depth writes, without changing source membership or shadow
ownership. Stencil, declared outputs, custom entries, raw recording and coverage
overrides retain their ordinary execution. Surface admission filters native shared
Pass work before expanding rows; fixed numeric shadow materials are captured only
once per exact snapshot and preparation while preserving resource scopes. Scene content revisions compare each row's own generation,
so a pose write preserves content identity and real generation changes invalidate it.

Native surface walks use physical Pass member slots only when dispatch and columns
hold the exact same Scene frame. Other roots and custom iterators retain indexed
entry consumption; both paths preserve Mesh/material readiness checks. Retained
batch rows reuse geometry facts only across the same immutable Mesh frame and
captured binding. Raster graph dependencies compare class membership without
sorting class keys.

GPU execution batches capture a material descriptor address in the existing shared
input arena. Its two u32 words hold the payload start (16-byte material units) and
f32 displacement-radius bits; address zero explicitly selects zero values.
MaterialVersion owns that range and its payload through the existing reference
count. Resource mapping pages retain numeric addresses, while the prepared resource
frame pins the exact versions and input buffers. Material versions therefore do
not allocate primitive, instance or transform rows. Arena or payload growth keeps
its own physical-buffer replacement and invalidation policy. Shared Mesh versions
use seven u32 words in the same arena: bounds flags and min/max f32 bits. They
also allocate no primitive, instance or transform row. Material and Mesh addresses
are word offsets; resource mapping pages contain only these numbers. The original
versions retain reference-counted ownership, and sealed resource frames retain the
exact input buffer. Shared bounds update once without patching mesh consumers.

A prepared frame pins
the descriptor, packed material rows and current table buffers. Editing a pinned
material allocates a new descriptor and value range; changing its size or program
layout cannot overwrite the old frame. Each production owner permits one unfinished
preparation; submit or abort it before preparing another. Native views retain their
own production owners and share the Renderer submission. The physical submission
callback binds pins to that submission's completion before publication callbacks.
Aborting unsubmitted work releases immediately; aborting publication after physical
submission retains the pins until GPU completion. Freed ranges are
reused, and replaced table buffers retire after their last preparation and queued
work finish. At most 128 material frames may be retained per GPU Scene. Unpinned
values reuse storage and upload only changed rows. All this work scales with shared
material bindings and changed material bytes, not the number of objects using them.

Each GPU Scene reuses a retired private pin workspace in each resource domain.
The ordered rows keep exact version references and the typed index locates rows.
Publishing a roster freezes its membership by ownership; the frame copies into
private workspace on its next added version. Published rosters cannot be
recycled. Adoption validates the complete material/Mesh versions and accepted
input mapping before taking references. Retirement drops all version references
from private workspace, and the idle capacity shrinks with the live roster.
GPU passes borrow slot indices from the accepted material table. Fixed GPU-only
binding rosters reuse that table while material versions and resource scopes
match; mutable borrowed bindings remain observed on each preparation.

Direct drawing queries the frame's shared GPU execution selection at the point
of consumption. It does not retain a per-entity ownership or validation table.
Requested submitted draw observations stream receipts from the same selection;
failed submissions do not commit geometry consumption. Shadow passes use the
same shared execution model. Capability fallback restores the complete Direct
caster roster, and independent captures retain both GPU and Direct casters.

Native source publications carry shadow pass ownership but cannot authorize
receiver GPU admission. After preparing local geometry and skin receipts, the
receiver derives each pass's CPU reason and eligibility through the same
predicate as local extraction. Source-side `unprepared` state therefore cannot
outlive successful receiver preparation; transparency, multiple passes,
unsupported render state, prepared contract mismatches and missing skin bounds
remain ineligible for GPU shadows. Receipt validation and structured preparation
failures are unchanged. Material edits and receiver recovery repeat that
derivation from current facts without a second admission cache.

Geometry admission includes the selected shader's clamp-to-last UV aliases from
the same Geometry descriptor used for recording. Aliases may only reuse the
resident vertex stride; they cannot manufacture missing UV storage, normals,
skin attributes or matching formats. Cooked receipts retain all reflected inputs.

When `caps.firstInstanceIndirect` is available, GPU-driven finalization writes
each batch/LOD visible base into the indirect command. Main and shadow draws
share a whole visible-buffer binding, including the late-occlusion mirror;
recording rebinds it only when the physical group or pipeline changes. Devices
without the feature retain aligned per-batch windows and zero first instance.
Visible rows, material and palette addresses, coverage, and draw ranges are
unchanged, and replacement buffers retire through the existing view owner.

GPU mesh preparation resolves each shared mesh once in its resource scope and
joins that residency directly to source batches. It neither scans Scene slots
nor overlays the CPU validation's per-entity mesh rows. Each batch checks its
shared mesh identity and content revision; an unrelated residency change cannot
trigger a member comparison. Shadow projections retain the observed shared mesh
revision, so an in-place write invalidates cached depth without per-primitive
invalidation fanout. Required missing program receipts refuse GPU preparation;
material semantics that need direct rendering retain their explicit direct route.
Both lease-based and published draw requests accept the optional
`geometryLane` diagnostic; omission or `'automatic'` preserves ordinary lane
selection. This request option does not change publication content or revisions.
The explicit `geometryLane: 'direct'` acceptance path keeps material/mesh admission,
recovery artifacts and submit hooks. Frames without Surface stop after admission:
they use the scene Material table and CPU draw receipts without filtering indirect
batches, projecting GPU LOD/visibility, uploading cull buffers or preparing raster
bindings. Retained GPU resources remain owned until graph replacement or disposal;
direct submissions do not report an unencoded GPU geometry generation as submitted.
Frames containing Surface retain the complete shared preparation and dynamic
page/frame/time/instance closure.
Its CPU shadow recorder consumes the validated caster roster without preparing a
GPU shadow plan or view. Previously active GPU shadow buffers retire after a
successful submission; returning to automatic after a failed direct frame cancels
that retirement through the existing shadow-view owner.
Scene passes prepare the indirect material-slot projection and clustered binding
callbacks only when they encode GPU-driven work. Direct Surface draws retain their
page/frame closure and scene Material table without rebuilding an unused indirect
material roster for each pass.
Main geometry recording and post-submit draw receipts consume the same GPU
selection. It indexes shared geometry/material bindings; a consuming draw queries
that selection directly. Source identity keeps sparse submeshes and dispatch
reordering independent of material/mesh slot order. Captures and direct graph
passes omit this main-view selection, and temporal draws retain their own
eligibility predicate. Native GPU preparation resolves shared geometry and
materials without expanding per-entity validation rows. Actual Direct graph
passes, shadow draws and explicit hidden pipeline preparation retain their own
validated geometry. TAA Direct preparation retains jitter-visible edge geometry.

Canonical Standard and default Unlit rows with the same pipeline, resource bindings,
material schema and route share a row-material batch. Each candidate reads numeric
parameters through its own GPU Scene material slot; the batch binds one held
material for its common pipeline and texture facts. Removing that material's last
row selects another held binding without changing the batch identity. Dynamic
texture/video sources and incompatible bindings keep their existing partitions.

| Accepted edit | Retained work |
|:--|:--|
| Numeric material values | Update the material row; no member reclassification |
| A material changes batch class | Reclassify only that material's rows; a sole-material group may re-key in place |
| A row swaps compatible materials | Keep its batch and update held membership |
| Visibility intent or membership changes | Capture only the World's changed entities into a persistent intent root; prior captures remain immutable |

Asset identity admission remains owned by AssetRegistry. Its default `maxAssets`
is 65,536; a 100,000-unique-material workload therefore requires an explicitly
configured larger registry budget before it can measure rendering cost. A budget
rejection remains `asset-budget-exceeded`; batching does not merge asset identities,
truncate the scene, or silently increase that limit.

Transmission and single-layer-medium topology demand belongs to the fixed
shared Material frame. Binding changes adjust group cardinality; a material
adoption adjusts its contribution once without enumerating users. Retained
frames keep their prior demand, and hidden sources contribute no active demand.

Scene preparation joins one shared geometry, resident mesh and accepted material
Pass. It stores no per-primitive material facts, admission map, draw-key set or
entity retention set. Visibility uses the scene's own source membership and
active-view publication independently of material adoption. Object binding
partitions keep their candidate ranges when a material or mesh changes; execution
preparation does not re-read or copy those ranges. Temporarily direct batches stay
in the GPU selector table with zero execution capacity. This preserves every other
batch's candidate address when transparency or Pass routing changes. The early
and late GPU kernels skip those inactive batches.

`gpuOwnedSnapshotsMaterialized` is zero for this preparation path;
`filteredPlanBuilds` counts main-view execution publications. The stock recorder
supplies immutable source and object-binding publications. Mutable alias observation
and the previous undefined-scope full-projection path are removed.

Within one GPU raster encode, unchanged physical material and mesh bind groups
keep their bindings. A program proven at registration to never reference its
material uniform binds offset zero: its numeric values come from GPU Scene, so
reordering the frame-local material table does not invalidate retained commands.
Custom programs with any uniform reference keep their material offset. Physical
material bindings and rigid/skin offset shapes remain part of the comparison,
and pipeline transitions reset both bindings. The
indirect buffer resolves once on the first admitted draw; every visible window,
LOD command and early/late region still records independently. No binding state
survives the encode invocation.

Each live Main batch retains its resolved visible-window bind groups by LOD and
early/late phase. Recording resolves only windows that actually draw, then reads
those handles directly across passes and unchanged frames. The existing batch
owner drops affected bindings when its visible buffer, scene tables, ProbeBlend
page or Surface buffers change; content-only writes preserve them. Graph reuse
still reads the current live batches after split/rejoin, and unused late windows
allocate no bind groups.

When the selected camera has no directional, point or spot shadow projection,
normal recording and recovery omit shadow artifacts and preparation. An empty
light-view roster retires active shadow views without scanning caster classes.
Re-enabling a light observes its current material and caster facts through the
same preparation.

Batch topology keeps each batch's identity and generation stable across
content edits. Source batches and retained filtered groups also own reusable,
aligned visible ranges and indirect command ranges. Removing or resizing one
batch does not compact surviving batches; a shadow subset keeps its source
windows and LOD strides. Removed ranges return to the same allocator, growth
replaces only the affected allocation, and a full owner reset clears its ranges.
GPU buffer capacities follow the maximum live window end independently of the
dense candidate and batch table sizes. Source `contentEpoch` tracks candidate
membership; material content and selected programs do not change that membership.
A 20-byte candidate contains primitive identity/generation, instance ordinal,
batch index and logical source slot. Its batch's 300-byte execution record contains
material address/deformation, draw commands, visible windows and up to eight LOD
rows. Changing a material address, its Pass route or the shared mesh content
does not re-encode, compare or upload candidate bytes. Color, roughness and other material row values update GpuScene without
rebuilding draw preparation or comparing entire material/schema records. Material storage starts at one 16-byte unit and grows with distinct accepted material ABIs, independently of entity capacity. Scene preparation is memoized per
batch by `(generation, contentEpoch)`; `preparedBatchBuilds` and
`filteredBatchBuilds` count the source and per-world batches re-prepared in
the last frame and are zero in steady motion. Prepared batches retain shared
program, physical LOD and raster identities. Geometry partitions retain only
source membership and object-binding facts. Freed windows return to the allocator;
excess fragmentation compacts windows without copying candidate membership.
Shadow projections retain their accepted program and native view selection. There is no per-batch mesh
projection: every GPU-driven raster and shadow draw binds the whole GpuScene
transform, instance and primitive tables, and the culler's visible item
`(instanceRow, materialIndex, customDataStart, lodFade)` names a scene instance
row directly. The vertex stage derives world and previous-world matrices,
reactive and motion-valid flags, and the probe identity from those rows, so a
moved entity costs only its dirty GpuScene rows. Surface frame inputs are keyed
by the same scene instance row.
`planRebuildBatches` and `planRebuildCandidates` count the submission-plan
shared batches and candidate records re-derived in the last frame. Material and
mesh preparation leaves `planRebuildCandidates` at zero, including Pass changes.
LOD selection of GPU-lane rows exists only inside the per-view GPU cull; a
camera move performs no CPU walk of LOD candidates.
`indirectDrawCount` counts indirect commands, one per LOD level of each
admitted batch. The existing
`sceneTableUploadBytes`, `candidateUploadBytes`,
`batchUploadBytes` and `paletteUploadBytes` are the per-frame upload counts at
their single write points. Mesh vertex/index residency uploads have no single
choke point on this path and are not reported.

Shadow ownership validation and CPU residual culling read world-space bounds
from the retained scene, including instance unions. Object transforms, instance
publications and mesh changes invalidate those bounds at the scene owner;
camera rotation does not. Each shadow view still intersects the bounds with its
own light-space planes. Unknown bounds and deformed geometry stay conservative.

Every accepted `FrameReceipt` with a submitted camera context carries an
immutable `barrelDistortion` mapping, including the exact identity mapping when
the camera has no active distortion. The optional property is a transport and
pre-first-frame shape: `undefined` means that no accepted submitted display
context exists. It is fail-closed, never an identity guess; display consumers
must wait for a new submitted frame.
The mapping is tied to the submitted output extent, camera matrices, device
generation, graph generation, and frame identity. Consumers must keep those
facts together; a mapping from a newer World edit cannot be applied to an older
picture. The renderer publishes the mapping only after queue submission, and a
candidate that fails validation keeps the previous accepted picture and
mapping. The public projection is deeply frozen and contains no device, graph,
texture, or mutable resource handle.
Equal submitted camera and warp facts reuse the prior same-realm immutable value
after current lens validation and matrix computation. Receipt frame, device and
graph identities still advance at their ordinary submission boundary.

`renderer.inspect().barrelDistortion` projects the same accepted context as
`effectiveMapping`, `extent`, `frameId`, `deviceGeneration`,
`graphGeneration`, and `lastKnownGood`. Before the first accepted frame, after
surface retirement, or during device loss, `effectiveMapping` is unavailable;
display consumers must wait for a new submitted frame. An invalid authoring
value returns `barrel-distortion-invalid-parameter` with its field and bound.
Unsupported float attachment capability is reported only for an active plan;
an empty or zero-strength plan stays zero-work. A pending or failed disable
keeps the old nonzero mapping with its picture, while a successful disable
publishes identity and retires the old feature resources through the normal
in-flight fence.

`renderComponentsPlugin()` registers `Fog` for scene instantiation.

`Fog` provides distance fog. `mode` picks the law (`FogModeValue`):

| `mode` | Opacity | Three.js equivalent |
|:--|:--|:--|
| `exp` (default) | `maxOpacity * (1 - exp(-opticalDepth))` along the camera ray, with `heightFalloff` density | none |
| `exp2` | `maxOpacity * (1 - exp(-(density * depth)^2))` | `FogExp2(color, density)` |
| `linear` | `maxOpacity * smoothstep(near, far, depth)` | `Fog(color, near, far)` |

`exp2` and `linear` use camera view depth like Three.js, so the same numbers
transfer; `linear` leaves everything nearer than `near` unfogged, which keeps
an orthographic diorama board clear. `heightFalloff` applies to `exp` only and
is ignored by the other modes; `linear` needs `0 <= near < far` and ignores
`density`. `color` is scene-linear and may exceed 1 (HDR), like a Three.js
`Color`. `color`, `maxOpacity` and the law fields are selected from the
frame's resource owner. Disabled fog (zero opacity, zero exponential density or
an empty linear range) records no fog pass; there is no 3D texture, froxel grid
or temporal history. Without an `Atmosphere`, the authored background is not
fogged; only finite surfaces receive fog. With an `Atmosphere`, fog also covers
the sky: background pixels take height fog at the camera far depth, independent
of the optical planet intersection. The fog source radiance
is `color` plus the atmosphere's distant sky light and in-scattered sunlight;
`color` defaults to black, as Unreal's height fog, so the atmosphere alone lights
it. Without an `Atmosphere`, `color` is the whole fog color.
The default exponential medium matches Unreal's height-fog density profile and
transmittance after conversion to metres and natural exponentials:
`density = 0.002 * ln(2)^2` per metre and `heightFalloff = 0.02 * ln(2)` per metre,
with zero height at world Y = 0. Positive falloff leaves the upper sky visible
while filling empty lower-hemisphere pixels. A uniform fog (`heightFalloff: 0`)
can instead obscure the entire sky. Fog remains an independently authored component;
`Atmosphere` alone does not create it or draw a visible ground surface.
`skyOpacity` (default 1, in `[0, 1]`) scales the fog opacity on those
background pixels only: 1 is the physical distant fog, 0 leaves the sky
unfogged, and finite surfaces are fogged the same either way. Without an
`Atmosphere` it has no effect. An out-of-range value reports
`environment-selection-invalid` naming `skyOpacity`.
Ordinary Forward display views evaluate analytic `Fog` at geometry vertices,
interpolate transmittance and apply it to final HDR material color before
blending. This route works with ordinary raster MSAA coverage and omits the
screen `analytic-fog` pass, per-sample depth reconstruction and its color
resolve. It also applies when Atmosphere is background-only. Full Atmosphere,
Deferred and capture views retain their screen transport. Local `VolumetricFog`
retains one integrated ray per pixel and nearest-covered Reverse-Z depth.
Use `VolumetricFog` for spatial density and lighting/scattering effects;
ordinary distance haze needs only `Fog`.

### Fog and translucency

The shared `forgeax_view::fog` owner separates `vertex_height_fog` from
`forward_fog` composition. Standard, Skin, Unlit, Sprite, text, point/line and
GPU VFX writers retain their final-color and blend semantics. Straight alpha
adds in-scatter, premultiplied alpha adds in-scatter times coverage, and
additive blending only attenuates the contribution. Transmission preserves its
already-fogged backdrop rather than fogging the background twice.

The recorder selects a View slot from each material's fog policy and blend
state. `renderState: { fog: false }` uses the existing disabled slot; ordinary
Forward keeps these opaque draws in `main` without a `main-unfogged` pass.
Depth, shadow, velocity and nearest-layer writers also use a disabled slot to
avoid computing unused vertex fog. A raw scene capture fogs its surfaces inline
and keeps the same disabled slot in its own View buffer, so a `fog: false`
material draws unfogged in a render target as it does on the display. Full
Atmosphere retains its existing
opaque screen composition and Forward unfogged-material separation; Deferred
opaque still uses screen fog. VolumetricFog remains a separate integrated
volume after translucency.

Custom WGSL color writers declare `program.forwardFog: 'height-vertex/1'` and
apply the same vertex/fragment helpers, or opt out with `renderState.fog: false`.
The runtime checks published material program facts for direct, indirect and
prepared material features. An absent contract fails with a repair hint;
it does not silently leave a custom writer unfogged. The declaration travels
through native cook, immutable program publication, templates and device adoption.

`translucent-fog.dawn.test.ts` verifies live and fresh-device replay pixels on
both render paths with unlit and Standard panes, including the wrong-depth
falsifier. Ordinary CI omits repeated performance sampling without a cost bound;
receipt and timestamp correctness remain with the dedicated GPU timing gates.

### Local volumetric fog

Spawn one `VolumetricFog` per local medium in the rendered environment World.
Each owner selects its own light, a 3D density texture or uniform sampling, world-space bounds, and
optical coefficients. Up to `MAX_VOLUMETRIC_FOG_OWNERS` (11) owners share the
renderer-owned inject, integrate, temporal, and composite passes. Overlapping
media add coefficients before integration; removing one owner keeps the others.
Removing the last owner retires the volume graph resources.

The Renderer prepares volume shader modules and pipelines on the first eligible
view that requests the effect. A frame waiting on those programs reports pending
presentation and exposes the preparation result on its receipt. The next
eligible frame can present with fog. Prepared programs stay available across
owner removal and reactivation until the device generation changes.

The capacity follows the portable 16 sampled-texture budget: integration binds
five auxiliary textures plus eleven independent 3D density textures, including
when atmosphere or cloud shadows are disabled. At the 64-depth profile, eleven
owners use 176 froxel array layers, below the portable 256-layer limit. Each
density retains its own texels, normalized coordinates, filtering and generation;
no world-grid resampling or shared atlas changes local sampling.

`Renderer.setProfile()` accepts `volumetricFog: { quality, depth, tileSize }`.
The public `validateRenderProfile()` applies the same admission rules without a
GPU, allowing build hosts to reject invalid profiles before Renderer assembly.
The closed values are quality `low`/`high`, depth `48`/`64`, and tile size
`4`/`16`; all combinations are valid. Omission keeps the existing high,
64-depth, 4-tile default. The Renderer snapshots this nested configuration;
mutating the caller object cannot change an accepted profile. Invalid fields
fail with `frame-input-invalid` before resource admission. Tile size and depth
are budget choices; inspect the accepted volume extents and bytes after a
submitted frame rather than inferring them from the quality label.
Low quality reconstructs the center plus four axial neighbors (five taps);
high quality keeps the center plus eight neighbors (nine taps). The optional
two-neighbor shader specialization remains available internally but is not the
low-profile default after visible artifact feedback.

| Author field | Contract |
|:--|:--|
| `density` | Shared linear `TextureAsset`, `viewDimension: '3d'`; required unless sampling is uniform |
| `sampling` | ECS enum: `VolumetricFogSamplingValue.noise` (default animated atmospheric grain), `.density` (local normalized bounds sample), `.densityAlbedo` ([premultiplied RGBA](#volumetric-density-coordinates)), or `.uniform` (constant unit density inside bounds, no density asset) |
| `boundsMin`, `boundsMax` | Finite world coordinates, strictly increasing on each axis; not transformed by `Transform` |
| `extinction`, `albedo`, `emission` | Nonnegative RGB; albedo additionally at most 1 |
| `anisotropy`, `maxDistance` | Finite, respectively `(-1, 1)` and positive world units |
| `light`, `spotLight` | Same-World selected light (Directional, Point or Spot). `spotLight` is set only for the Point + Spot pair, where both lights scatter (see below) |

Uniform sampling uses `sampling: VolumetricFogSamplingValue.uniform` in ECS or
`sampling: 'uniform'` in pure authoring. Omit `density`; `extinction` scales the
constant medium. Textured modes still reject missing or invalid density assets.
The composite reconstructs depth-edge footprints on the actual scene silhouette,
retaining hardware filtering on continuous surfaces and finite sky comparisons.

Pure `VolumetricFogAuthoring` validation uses the string sampling labels, not
the ECS numeric values. `extractVolumetricFog(inputs, eye?)` validates every
member atomically and returns an available `fogs` collection with the input
position of each kept owner (`kept`); invalid author parameters retain the
existing structured error contract.

**Owner budget.** One view integrates at most `MAX_VOLUMETRIC_FOG_OWNERS` (11)
owners: each owner binds its own 3D density texture, and integration already
binds five other textures under the portable 16 sampled-texture limit. With
more owners, the renderer keeps the 11 most important as seen from the primary
display camera and skips the rest for that frame, like Unreal's per-view light
budgets. Importance is `volumetricFogImportance(bounds, eye)`: the box's
bounding radius squared over its squared distance from the camera plus that
radius, so a camera inside a box scores 1 and a large near medium outranks a
small far one. Ties keep World query order, so a held camera keeps one set. On
entering the over-budget state the World receives one
`volume-owner-budget-exceeded` warning (`detail: { ownerCount, budget,
dropped }`, `dropped` in World query order); it fires again only after the
count has returned within budget. The budget is a binding limit, not a profile
setting. To show more media: merge nearby lamps into one owner whose bounds
cover them, with a shared density texture (or one `uniform` box) and the
lamps' light; reserve owners for media the camera approaches; or let the
camera-ranked set swap owners as the camera moves (a swapped owner appears or
disappears at once).

**Which light scatters.** `light` selects the source. A `SpotLight` entity
there gives a cone-shaped beam on its own; no PointLight is needed. The
optional pair (`light` = PointLight, `spotLight` = SpotLight) integrates two
lights, as the pinned Three.js volumetric spot-light example does: the
PointLight scatters in every direction inside the bounds (limited only by its
`range` and decay), so it lights the whole box around the lamp, and the
SpotLight adds the cone. Use the pair only for a lamp that should glow around
its bulb too, and give that PointLight a short `range`.

Read `renderer.inspect().volumetricFog.ownerCount` after a completed frame for
the accepted collection, alongside status, pass count, memory, and generation.
It is not an echo of a rejected candidate. Light projectors retain the shared
renderer-selected projector contract; only its selected light samples the map.

> [!IMPORTANT]
> This is local-medium integration against opaque scene depth. The integrated
> volume holds one camera-to-opaque-depth integral per pixel, so it is
> composited after translucency: a translucent or VFX writer behind the medium
> (cloud deck, sky card, distant particle) is fogged exactly, and one inside the
> medium also receives the segment behind it. Composited before translucency,
> every blended writer would cut its own silhouette out of the lit medium.
> Translucent writers additionally receive the analytic `Fog` at their own depth. Software GPU readback is
> correctness evidence, not hardware performance evidence.

## Lighting Entry Points

Three direct entry points:

1. `RectAreaLight`: declare a one-sided rectangular emitter on an existing `Transform`, with `width` and `height` owning its dimensions. Optional `sourceTexture` accepts any-sized 2D `TextureAsset`: rgba8/bgra8 sRGB or linear, r8 grayscale, and rgba16float/rgba32float clamped to [0,1] use CPU projection. KTX2 BC/ETC2/ASTC block compression uses one compute submission to resample level 0 into a shared slice, requiring compute and the device's compression feature; otherwise one `feature-not-enabled` error is reported and a white slice is used. Like Unreal SourceTexture, it modulates diffuse/specular lighting by projecting the LTC mean direction onto the light plane for UVs and choosing mip by footprint. It shares the light-texture array with Spot `cookie`, deduplicated by handle. Unsupported formats report structured errors and fall back to uniform emission.
2. `PointLight`, `SpotLight` and `RectAreaLight`: bind photometric assets with `iesProfile`. Spot also has `cookie` and `rollDeg`; absent handles act as multiplicative identities.
3. `LightProbe`: declare 27 `irradiance` values and one `radius`; position and orientation still come from `Transform`.

These are authored/render inputs, not GPU slots, LTC, probe assets or a second Renderer API. Dimensions, radius and `rollDeg` survive scene serialization. Asset GUIDs round-trip through Pack/Catalog `refs`; never infer identity from URLs or array positions.

### Extended-lighting consumer route

Small public examples are `RectAreaLight(width, height, sourceTexture?, iesProfile?)`,
`PointLight(iesProfile?)`, `SpotLight(iesProfile, cookie, rollDeg)`, and
`LightProbe(irradiance, radius)`.
Probe diffuse uses `A={admitted && d<r}`, `c=1-(d/r)^2`, scaled finite `qhat`,
`alpha=q/Q`, `C=1-prod(1-c)`, and `S=1-C`; Sky is only
`S*E_sky(N)`. It never enters probe admission, `Q`, `alpha`, specular, or
`DirectLightSlot`. `recordByteLength=160` is the per-object ABI receipt.
The persistent scene materializes object positions only when local probes exist.
Without them, every surface reads Sky directly; cooked programs with an
always-present probe binding share its zero lane. Material edits never change
probe membership or allocate per-object sky residual records. The retained roster
follows scene revision and probe presence, including transitions without geometry changes.

Recovery is inspected as data: read `code`, `expected`, `hint`, and typed
`detail`; keep the current LKG until the replacement generation is accepted.
GPU, Browser, and Dawn evidence that cannot execute is `not-run` or
`unavailable`, never a verified structural substitute.

### IES directional emission

`PointLight.iesProfile`, `SpotLight.iesProfile`, and `RectAreaLight.iesProfile`
reference the same cooked `IesProfileAsset`. Import accepts LM-63 Type C with
`TILT=NONE`; peak-normalized samples are baked to a 256 × 128 `r16float` grid.
The profile multiplies `color * intensity`; it does not replace the light's
intensity with the file's absolute candela or normalize integrated flux.

Point and Rect use the companion Transform's frame: local **+Z** is polar
angle zero, **+X** is azimuth zero, and azimuth increases toward **+Y**.
Rotate that Transform to aim an asymmetric profile. Point covers the entire
sphere. Rect retains its one-sided +Z emission, width/height and LTC evaluation;
IES samples the direction from its center to the receiver and multiplies both
diffuse and specular, including transmission and `sourceTexture`. This is a
center-direction approximation; it does not integrate measured photometry
separately over each emitter point in the near field. Spot keeps its existing
`direction` and `rollDeg` frame and cone attenuation.

For a pedestal lamp, author zero intensity for directions below the emitter
and rotate the profile into place. This suppresses emitted direct light below
the lamp even with shadows disabled. Geometry shadows remain independent:
add `PointLightShadow` when other objects must occlude the point lamp.

Standard Forward/Deferred and their surface captures share this sampling path.
The local volume integration and VolumetricFog paths do not consume IES; the
opt-in ray reference explicitly refuses IES lights. Custom lighting shaders must
implement their own emission contract. The extended-lighting texture topology
is required; a topology without it retains identity modulation.

One composition admits 32 profile bindings, deduplicated per World/handle
across Point/Spot/Rect; handles from different Worlds cannot alias a GPU layer.
An invalid cooked shape or exhausted capacity reports `light-resource-unavailable`
and keeps that modifier at identity. Import/load failures retain their owning
error. Removing a profile restores ordinary emission immediately. The existing
96-byte light slot and 2 MiB IES array are reused, with no extra lighting pass;
each affected fragment/light adds one filtered profile lookup. Stable payloads
produce no texture writes or repeated payload hashes on the local World path.
Cooked profile bytes are immutable; replace the asset to change photometry.
The polar endpoints use texel centers, while the
azimuth axis wraps continuously.

The Feature Lab entry `lighting-shadows/ies-light-profiles` demonstrates a warm
point pedestal lamp and a cool rectangular lamp with an IES on/off toggle.
`ies-local-lights.{browser,dawn}.test.ts` checks HDR identity, hemisphere cuts,
rotation, poles, removal, transferred publications, shadow/texture composition,
and fresh-device RHI replay of the actual light table, profile array and HDR
attachment. Opt-in `IES_PERF=1` Dawn measurements use 60-frame alternating windows
at 1/32/256 lights; the matching Browser carrier requires the Vite definition
`import.meta.env.IES_PERF: '"1"'`.

The public frame vocabulary is intentionally small. `Camera` is the authoring
owner for tone, exposure, color grading, antialiasing, bloom, and `historyVersion`; `Atmosphere` and
`Fog` are independent ECS components. The renderer extracts these facts into
an immutable `FramePlan`, records one frame, and returns a `FrameReceipt`.
`FrameReceipt` is the only successful synchronous proof that the host submit
reached the queue. Use `Renderer.inspect()` for detached lifecycle and
capability facts, then `observe(receipt, request)` for receipt-bound evidence.

When optional `backgroundPipelineLibrary` preparation starts,
`inspect().backgroundPipelineLibraryState` remains `running` until both native
preparation and CPU material analysis settle. It reports `done` only for the
current device and `failed` on preparation failure or retirement. The nested
`pipelineLibrary.backgroundWarmup` counters describe the native RHI lane only;
its completion alone does not establish whole-Renderer preparation completion.

Request per-view GPU LOD facts explicitly with
`observe(receipt, { include: ['lod-occlusion'] })`. The returned
`lodOcclusion` value is a detached `complete` or `unavailable` observation. A
complete result contains the submitted display roster, each view's Camera
identity, attachment, `Camera.historyVersion`, own graph generation, rendered
state, and that view owner's existing LOD inspection. It is receipt evidence,
not a projection of the current live `inspect()` state. The view generations
belong to their individual Cameras and need not match across Cameras.
The capture also retains each actual view, view owner, graph incarnation, and
World lease. A selector readback may replace the inspection only when that
view owner returns its frozen result after validating the same submit and
World map; the capture is revalidated after async work and on cached reuse.

LOD observation retains only the newest successful submit's bounded CPU capture.
Observe its completed receipt before the next successful submit; a later submit
supersedes the prior capture and yields the closed `unavailable` reason instead
of substituting newer rows. A held view, missing selector attribution, empty
telemetry without owner evidence, stale view/lease, unsupported lane, or exceeded
bound cannot produce `complete`. The whole `lodOcclusion` subtree is limited to
16 KiB and each existing LOD sample list remains bounded to 64. This observation
does not report physical mesh residency or prove a GPU backend's pixels.

The optional `lodOcclusion.views[].lodOcclusion.gpu` snapshot preserves the
whole native GPU selector's `candidateCount`, submitted `visible` instances,
`frustumCulled`, `texelCulled`, `cameraCulled`, `overflow` and selected/root
`geometryWork`. It is independent of `count` and `lodHistogram`, which may
describe only the World's LOD subset. It is absent on CPU projections and
without same-submit producer attribution. The additive snapshot retains the
existing inspection v4 format and its 16 KiB bound.

`gpu.occlusion` is present only when that submit ran the late HZB phase; its
`culled` and `late` values come from the pyramid-test and late-append counters.
HZB tests also visit previously visible early draws, so `culled` is not an
exclusive partition of submitted instances. Crossfades may submit a candidate
twice. `frustumCulled` counts actual early frustum rejection after per-view
suppression. Suppressed, inactive and stale candidates have no separate count;
do not infer one by subtracting these counters. `overflow: true` marks incomplete
compaction. In particular, legacy `count.occluded = candidates - visible` must
not be interpreted as HZB rejection or a complete rejection-reason histogram.

`receipt.presentation` is `pending` while the visible scene still uses a readiness
fallback. Presentation checks validate current texture layouts, sampler residency and
video availability once after successful submission and geometry coverage checks,
without retaining unused material-detail rows. Selecting the display workset before
recording does not repeat material readiness or video checks. Material
binding inspection still publishes complete texture mip and sampler details;
this projection introduces no readiness cache or skipped resource admission.
 Authored image-based Skybox and Skylight sources require their resident
cube and completed IBL publication before it becomes `ready`; lazy projection
continues during pending submissions. A single display view without cube/probe capture,
nonempty local Feature, or adaptive exposure/LUT/resolution dependencies uses
the preparation barrier while an authored image is pending after its first
geometry picture, including planar reflections. It retains that picture instead of
queueing fallback scene/shadow/reflection/post work behind IBL stages. The queue still accepts real submissions;
these do not commit scene transforms, temporal history, or post-processing submissions.
Uncached Forward/Deferred main-geometry pipelines explicitly select the existing
generation-owned async preparation path when the backend supports it. Existing submitted-draw evidence keeps
an incomplete scene pending while the frame still submits UI/composition work.
Material getters, including Feature, shadow and temporal callers, retain their
existing preparation policy; an explicit preparation owner selects async work. Warm draws reuse
ordinary identities; retired generations cannot publish late compilation results.
UI composition derives its background operation from the frame's actual encoded
surface views. A preparation-only submission clears opaque black before blending
UI; an encoded scene is loaded. The same graph and output survive this switch,
preventing transparent UI from accumulating on the prior UI picture and keeping
fresh-device capture replay identical to live pixels.
Graph-admitted post-process parameter buffers remain
owned by that graph when native pipeline preparation defers presentation; rejecting
the frame releases only buffers which were never admitted. Scene-depth Feature
consumers abort their batch while that input is pending, retaining queue completion
without publishing an unwritten capture or acknowledging source feedback.
First display still records the complete fallback graph; an offscreen capture does not qualify as a prior display. Once the image is resident, the complete graph resumes.
This path permits manual exposure without a LUT and excludes retained automatic
exposure or LUT state; those configurations keep their complete recording path.
LUT absence depends on its handle, independently of its default strength.
Picture retention requires an accepted output whose extent matches the current canvas,
including CameraView output. Resize or device recovery records the complete graph
until a matching display submission is accepted.
An installed Feature whose plans declare no resources and no passes does not
block retention; this includes the workspace VFX host with no active emitters.
Any declared Feature resource, pass, or fullscreen effect preserves the complete
recording path and its submission-sensitive consumption.
Other view/dependency combinations keep their ordinary complete recording path.

`createFullscreenRenderFeature({ stage: 'before-temporal', ... })` composes a
scene-linear HDR effect after scene composition and before TAA, on the same
internal pixel lattice as raw depth. The default `after-output` stage samples
display-encoded color. Depth-based geometry effects should use `before-temporal`;
reading jittered depth after TAA can reintroduce unstable edges. Stage is part of
the frozen declaration, Worker transport, and graph/cache identity. Scene effects
use separate color targets and require no copy of the input texture.

Dynamic geometry acceptance changes the RenderScene mesh identity. Its existing
`geometry-revision`, `new-slot`, and `generation-reuse` reactive projection rejects
affected surfaces locally; it must not reset the submitted camera or the entire
TAA history. Explicit pause/resume and device/session recovery retain their
global temporal cut semantics.

The recorder compares normalized temporal input facts before publishing one final
`TemporalView`. Staging detaches camera data once; commit adopts that private data
and returns only success or failure. Public snapshots copy on observation. Native
recording reuses the temporal producer's fixed camera projection; raw helpers
keep their later camera observation.

A solid-color Skylight or Atmosphere needs no image cube. Consumers requiring the ready picture must wait for a matching completed
`ready` receipt, rather than counting clear-only submissions as scene readiness.

A World without a display `Camera` is a valid clear/UI frame: no
`render-system-no-camera` error is emitted and no scene geometry is drawn. The
internal clear parameters do not create a World entity. Once initialization is
complete, an admitted camera-free World can return a completed `ready` receipt;
explicit scene-free startup/retirement UI remains `pending`. Adding or removing the
last camera uses the same Renderer lifetime and submission path.

CPU draw routing and submitted receipts query `GpuDrawSelection` against shared
geometry/material bindings and the current validated source. Successful submission
consumes actual draws; rejected submissions produce no presentation or geometry
receipt. Scene identity, World remapping and physical resource replacement remain
part of the native geometry contract.

Typed Scene Pass execution predicates borrow the common frame and receive the
exact `ScenePassRequest` that owns their prepared draw work. Predicates that
need CPU selection derive `scenePassContext(frame, request)` at that point;
GPU/resolve checks need no copied draw context. Actual recording still owns a
detached context for the selected pass.

Shadow readiness records the shadow views actually bound by scene receivers in
this frame. A later scene pass without shadow inputs, including Outline selection,
preserves that evidence. Recording resets the views at each frame start; a cached
shadow receiver still publishes its bound view even when no shadow raster pass runs.

### Forward primary depth coverage

Forward rasterizes its primary depth directly into the scene depth attachment,
including at four samples. The base color pass loads that attachment. A material
uses read-only pipeline depth only when its selected producer ABI proves standard
position inputs, matching coverage entries, and no depth, sample-mask or storage
side effects. Native entry facts are required; legacy or unknown programs retain
normal base-pass depth writes. Blending, alpha-to-coverage, stencil operations and
scene-depth-dependent programs remain outside this proof.

Screen-space effects share the Forward scene depth. On lanes that can sample
MSAA depth, per-pixel consumers share a nearest-covered-sample resolve,
and consumers of motion receive the data from that same sample. If only the
screen HZB reads it, its seed resolves the samples inline. GPU occlusion uses
the furthest of all samples to preserve visibility through coverage gaps.
The Standard screen HZB rounds each viewport axis up to a power of two and
halves it for mip 0. Its seed clamps the padding to the render rectangle, and
screen-space sampling uses that rectangle. Native compute batches up to three
reduction levels per dispatch.

Forward TAA, TAAU, TSR, and standalone Motion Blur request opaque velocity
from the prepass. Base Pass loads the seeded depth. The prepass writes the
attachments required by the view:

| View requirements | Opaque temporal production |
| :-- | :-- |
| Packed velocity | Stationary geometry writes depth first. Moving geometry and supported GPU batches write depth and packed velocity next. The AA or Blur shader decodes velocity and reconstructs camera motion. |
| MSAA | The primary pass writes per-sample depth and temporal data. The screen depth resolve selects both from the same sample. Water's opaque backdrop resolve also selects color from its matching sample. |

Single-sample water consumes the opaque temporal target. Water writes its own
surface motion and composes it over the opaque result. Scene-depth-dependent
materials and custom Forward outputs can require the late temporal producer.

### MSAA on WebGL2

`Camera.antialias = ANTIALIAS_MSAA` selects four-sample Forward coverage.
WebGL2 readiness qualifies the actual RGBA16F/D32FS8 attachment, depth-test
and resolve chain once per physical device. A missing or failed receipt returns
`rhi-texture-format-capability-unavailable`; it cannot silently retain a
single-sample graph. Recovery qualifies the replacement device independently.
AO, SSR, projected decals and Forward screen shadows consume the shared
single-sample scene surface while the main color/depth pair remains multisampled.
See the [coverage and resize regression](../runtime/src/__tests__/msaa-webgl2.browser.test.ts).

Select `ANTIALIAS_MSAA_FXAA` for four-sample Forward coverage followed by the
ordinary FXAA output pass. It shares the MSAA attachment, resolve and capability
owners; it adds no jitter, motion vectors or temporal history.

### SMAA

Set `Camera.antialias` to `ANTIALIAS_SMAA` from `@forgeax/engine/render`.
It selects SMAA 1x Medium: spatial color-edge detection, eight two-pixel search
steps with the original area/search tables, then linear neighborhood blending.
It requires no jitter, motion vectors or history. The mode is exclusive with
FXAA, MSAA and TAA; `DynamicResolution` accepts TAA or TSR.

| Stage | Input and output | Work |
|:--|:--|:--|
| `smaa-edges` | Pre-Tonemap scene color to RG8 edges and stencil | Threshold 0.1, local contrast adaptation and stencil reference 1 on surviving edges |
| `smaa-weights` | Edges and lookup tables to RGBA8 weights | Stencil equality limits orthogonal searches and area lookups to marked pixels |
| `smaa-blend` | Post-Tonemap linear color and weights to the display-encoded destination | Blend the strongest adjacent edge, including alpha, then run the existing output transform |

Standard runs SMAA at the output extent in Forward and Deferred, including
`tonemap: none`. The blend follows tone mapping, LUT and outlines. It precedes
barrel distortion so the edge mask and blend share the same pixel coordinates.
A downstream linear effect or a linear-LDR observation retains a linear
blend result and the separate encode pass. Display-only rendering blends
and encodes in one draw. Disabling SMAA removes all SMAA passes
and targets. The graph owns resize, replacement and fence-delayed retirement;
lookup uploads occur once per graph texture, with no external asset request.
Medium does not include the diagonal/corner detection of High/Ultra or T2x.

Inspect `renderer.inspect().perFramePassNames`, then capture with RHI Debug.
The browser fixture under `packages/runtime/src/__tests__/smaa.*`
compares against a 4x-per-axis coverage reference, exercises 60 completed frames,
odd extents and disable/restore, reads every captured stage, compares live and
fresh-device replay, and removes the weight draw as a negative control.

The implementation references Three.js r184 `SMAANode.js` / `SMAAPass.js`
(commit `d3b629c0c2097cec664ad16369bb6eae3b10e335`) and Unreal's
`SubpixelMorphologicalAA.cpp` / `Shaders/Private/SMAA` at
`71fe36aac5a8df5ccd66c763ffc902b29b6a9c43` for pass and sampler ownership.
The WGSL adaptation and lookup data derive from Three.js and SMAA v2.8;
no Epic source is distributed. Redistribution terms are in
[src/features/smaa/LICENSE.txt](src/features/smaa/LICENSE.txt).

> Uses SMAA. Copyright (C) 2011 by Jorge Jimenez, Jose I. Echevarria,
> Tiago Sousa, Belen Masia, Fernando Navarro and Diego Gutierrez.

### Texture mip skip

`RendererOptions.textureMipSkip` (integer 0-32, default 0) lets a quality tier
drop the largest packed mip levels from the GPU copy of textures that opt in
with `TextureAsset.skippableMips: true`. The resident texture then starts at
authored level N: extents halve per skipped level, `mipLevelCount` shrinks by N,
and only the retained level bytes are allocated and written. A 2048x2048 RGBA8
chain of 22,369,620 bytes becomes 5,592,404 bytes at skip 1 and 1,398,100 at
skip 2. The projection is a view of the authored bytes; nothing is resampled.

```ts
const renderer = await createRenderer(canvas, { textureMipSkip: 1 });
```

- At least the final level always remains; a skip larger than the chain clamps.
- Block-compressed chains stop before a base level would leave the block grid.
- Only packed 2D and 2D-array chains with the opt-in qualify. `none` and
  `generate` mips, 3D textures, and textures without the opt-in keep their
  full authored chain at the authored size. Basis/KTX2 sources qualify after
  transcoding to their native packed chain.
- The receipt reports the resident shape, level count and bytes. Sampler LOD
  clamps stay as authored; the GPU clamps them to the remaining levels.
- CPU image pages keep the authored extent. Region writes to a skipped
  residency re-upload the projected chain.
- The CPU asset and its pack bytes are still loaded in full; only GPU memory
  shrinks. Zero, the default, uploads byte-identical to builds without it.

### AI cold-start route

An AI consumer can start with the public sequence `state -> inspect -> recover
-> FrameReceipt`. `Renderer.state()` is the closed lifecycle union: only
`alive` admits a frame; `device-lost` permits one explicit recovery flight;
`recovering` shares that flight; `faulted` requires a new Renderer; and
`disposed` is terminal. `inspect()` is detached POD evidence for the current
state, recovery attempt, and named output contract. After `recover()` succeeds, submit the current
draw input and use the new `FrameReceipt` as the proof for that generation.
An active device loss includes native `destroyed` notifications. Retired and
unpublished candidate generations are isolated from active health. Disposal
retires the loss observer, so late native loss or validation notifications cannot
change the disposed Renderer or report an active failure. Pending
dynamic geometry must be prepared again for the replacement generation before
admission. Explicit preparation between recovery and draw may upload its new
payload; the first-draw guard still rejects lazy cold uploads or pipeline builds
inside rendering. Preparation does not make an old-generation receipt current.
A Host that owns transferable presentation supplies `RendererOptions.resolveRecoveryCanvas`.
The existing recovery flight calls it once during `quiesce`, under the same total
deadline, and aborts an abandoned request. The candidate device and graph use the
returned canvas; only successful generation publication changes Render's active
canvas. Rejection keeps the renderer device-lost and its World leases intact.
A healthy renderer never requests a replacement surface.

`inspect({ fields: ['deviceInfo', 'frame'] })` copies the current renderer's
`GPUDevice.adapterInfo` through its existing `RhiDevice.nativeDevice()` capability.
`deviceInfo.deviceGeneration` uses the same active scope as `frame.deviceGeneration`,
including generation zero. Independent Render Workers return this detached POD
through `execution.inspectRenderer()` with the existing session and request fences.

| Native observation | Meaning |
|:--|:--|
| `adapterInfo.isFallbackAdapter === false` | That device's native adapter reports non-fallback. |
| `adapterInfo.isFallbackAdapter === true` | That device's native adapter reports fallback. |
| `adapterInfo.isFallbackAdapter === null` | The native API did not publish a boolean. |
| `adapterInfo === null` | Native device information is missing, unsupported or inaccessible. |

Unselected `deviceInfo` fields do not read native metadata. Inspection requests
no adapter or device, submits no work and does not change worker placement.
Recovery reads the replacement device rather than retaining old-generation facts.
These facts describe the configured device; they do not replace execution
provenance, completed-frame or pixel evidence.

If submission succeeds but its queue completion rejects, the current generation
becomes `faulted` (`health().reason: 'internal-fault'`). Its pending receipts fail
with the first completion error, preserving the native `Error.cause`; both public
and Host drawing stop. The failure does not prove hardware device loss and does
not immediately dispose the device scope. Dispose and recreate the Renderer.
An unaccepted submit failure remains retryable, and completion failures from a
disposed or replaced generation cannot fault the current generation.

Hosts may supply `RendererOptions.ui`, the shared `UiPaintSource` contract.
`kind: 'rgba'` returns tightly packed premultiplied sRGB RGBA8 at the physical
output size. `kind: 'sparse-strips'` supplies the matching shaders and owned
`UiGpuFrame` preparation. Both call `paint(timeMs, width, height)` once per
admitted frame and return `null` when unchanged. Renderer owns the five raster
pipelines, integer data textures, image residency and temporary layers; the UI
producer owns no device or rendering context. Sparse preparation requires four
bind groups and nine vertex attributes, with no compute or storage resources.

Renderer copies changed CPU pixels or accepts immutable GPU preparation, then
composites the UI after camera output processing in the same encoder, submission
and receipt. Final-display captures include the UI. Retirement follows the
submission fence; recovery reuploads retained pixels or rasterizes retained
preparation on the replacement device. Unchanged UI submits no new raster work.
On a surface without copy-source support, an observed frame composes camera
pictures and UI into one Renderer-owned display target, then presents the same
encoded pixels. Private camera selection and per-view targets remain unchanged.
The document and its lifecycle remain borrowed from the Host.

With UI configured, the internal renderer Host construction returns after the
graphics/UI surface is usable and exposes the existing scene `initialization`
promise. The Host starts its App before awaiting that promise. UI-only receipts
remain `presentation: 'pending'`; scene initialization failure leaves UI usable.
The public Runtime convenience constructor still awaits complete initialization.
Shader readiness and scene activation are independent. Until activation commits,
submit `{ source: null }` through the same `draw`
boundary. This requires configured UI, remains `pending` even after shaders are
ready, and carries no previous scene's camera mapping or terrain projection.
Admitted scene requests still diagnose missing Camera normally. A failed Host
withdraws its scene through this same frame shape so Fatal and Reload keep drawing.

Recovery rebuilds no frame from the last submission. Publication clears derived
GPU state (`resetGpuForRecover`), and the next draw re-extracts the current World
through the same extraction, residency and preparation path as a cold start.
Skin snapshots retain CPU pose facts for both local and published sources; the
shared Skin root rebuilds from the receiver's complete current baseline and
previous-pose history is cut. Discarding a candidate leaves the active projection unchanged.
Standard and Skin module preparation deduplicates exact source bytes in bounded
batches, retains every reachable draw variant, and settles all started compilation
before rejecting a frame. Both direct and scene-index addressing remain
prepared for clustered, probe and skin draws, including backends without immediate
shader creation. The dedicated non-clustered GPU program does not cover those
combinations; each still uses its own matching pipeline layout.
Ordinary graph replacement retains the previous graph until submission settles,
using the same retirement boundary for resize and post-process changes.

`inspect().recovery` is always present. Its `phase` is `null` outside an active
attempt and otherwise follows `quiesce`, `acquire-adapter`, `acquire-device`,
`rehydrate`, `compile-graph`, `publish`, and `cleanup`. The projection also
reports the `fromGeneration`/`candidateGeneration` fence, monotonic `attempt`,
`lastOutcome`, committed `rehydratedRoots`, and bounded `staleLossEvents`.
These are detached facts; they never expose devices, graphs, textures, or
mutable resource collections.

During `device-lost` or `recovering`, the App keeps its host heartbeat but does
not advance the World or submit a frame. A failed `Result` is repaired from
`error.code`, `expected`, `hint`, and typed `detail`: wait for the shared
recovery flight, explicitly retry, repair the named owner, or create a new
Renderer according to the closed error. Do not parse `message`. Target and
history tokens retain logical identity, but their new-generation contents are
uninitialized until a successful receipt; a neutral target or last-known-good
fallback is not proof of real recovery. Public consumers never receive graph
nodes, devices, history textures, or prepared handles.

The current-source manifest and schema identify `source`, `build`, `backend`,
`runner`, and `frameIdentity`. Structural graph receipts, Browser/Dawn
readback or PNG evidence, and historical oracle data are separate evidence
classes. An unavailable backend is reported as unavailable.

Image-based environment preparation retains 38 bounded queue submissions and 43
draws. Face and prefilter uniforms are immutable slots written before submission;
queue order preserves the stage dependencies. One final BRDF completion fence
gates publication. Texture sizes and shader sample counts stay unchanged;
candidate outputs and bake counters publish only after that fence succeeds in
the same live DeviceScope generation. Rejected submission or retired generation
stops further stages and prevents publication.

### Renderer-wide graph allocation inspection

`renderer.inspect().renderGraphGenerationAllocation` is the renderer-owned
logical allocation receipt across active, volumetric candidate, retiring, and
detached recovery graph generations:

```ts
const allocation = renderer.inspect().renderGraphGenerationAllocation;
if (allocation?.availability === 'complete') {
  console.log(allocation.liveBytes, allocation.pendingRetirementBytes, allocation.peakBytes);
  for (const entry of allocation.entries) {
    console.log(entry.generation, entry.roles, entry.retirement, entry.allocation);
  }
}
```

`roles` identifies `active`, `candidate`, and `retiring` ownership; `retirement`
is `active`, `pending`, or `failed`. `liveBytes` and
`pendingRetirementBytes` are current logical bytes, while `peakBytes` is the
simultaneous logical high-water mark captured at compile, replacement, and
retirement events. `failedRetirementCount` and `failedRetirementBytes` keep a
destroy refusal, throw, or fence failure visible until its owner is repaired.
`availability` is `complete`, `partial`, or `unavailable`, with
`unavailableGenerationCount` explaining omitted graph facts. `unit` is
`engine-allocation-bytes` and `physicalResidency` is always `unknown`: imported
resources remain with their importing owner and logical byte size is not a VRAM
measurement. After a device-loss recovery, inspect the replacement generation
and retry the frame; a retained failed or pending row is recovery evidence.

Topology replacement shares exact-descriptor graph-created textures with the
live previous generation. Aggregate bytes deduplicate `physicalAllocationKey`;
a live lease takes precedence over a pending lease of the same allocation.
Per-generation lease totals can therefore sum to more than the aggregate.
Resize, descriptor change, device replacement, and failed candidate rollback
retain their existing validation and fence boundaries.

Compute program compilation is reused by exact WGSL, entry points, and binding
layout within one device/feature generation, with at most 64 retained programs.
Playback names keep independent references and buffers. Descriptor changes
still validate, and recovery compiles against the new device session.

## RenderFeature: the producer seam (first-read index)

### Material contract projection

Render consumes only the Pack-owned material publication projection. Its
inputs are runtime bool/value data, composed module slots, and the closed
compiler context; render never authors, cooks, writes DDC, or selects a
fallback material. The projection preserves `layoutIdentity`,
`programIdentity`, `cookIdentity`, and `materialPublicationIdentity` so a
stale draw can be traced to the first producer divergence.

Receiving devices select cooked storage programs by the same sampled-texture topology as
their View layout: `storage-buffer-minimum` below 21 slots, `storage-buffer-projector`
at 21-23, `storage-buffer` at 24-30, and `storage-buffer-atmosphere` at 31 or more.
Storage support alone never admits optional lighting bindings. Missing publications require
producer re-cook; runtime does not compile or rewrite the authored Surface to fit a device.

`SpriteInstances` selects the published `sprite-instances` geometry context.
Its material snapshots are isolated from ordinary mesh snapshots even when
entities share a material handle, including reuse across extraction frames.
A missing cooked context is a producer error requiring re-cook, not permission
to reinterpret a mesh buffer as a region-bearing instance buffer.

### Direct-light multiscattering quality

Image-based Skylight and SkyboxBackground residency includes the selected resource
scope and complete asset handle, so equal numeric handles in different Worlds
and different generations cannot reuse another image. Their baked irradiance,
prefilter and BRDF textures publish together after completion. The device cache
shares pipelines, not a last-image output. Distinct background and lighting
images both prepare; a shared source prepares once. Returning to solid Skylight
uses its constant environment even after an image has been rendered.
Managed edits to the same equirect handle invalidate only that source's scoped
cube and IBL, through the existing local or published asset-change stream. The
next use rebuilds once across views. Superseded async work cannot publish; its
child resources retire after their submitted readers complete. Pipeline reuse
and direct scope removal keep unchanged frames free of asset or consumer scans.

A solid-color Skylight represents constant environment radiance, including
specular reflections. Its BRDF response uses the checked Three r184 16x16 GGX
DFG data with the existing IBL sampling axes; roughness and view angle remain
physical inputs even without an image. Panorama BRDF integration reuses
Standard's correlated Smith visibility function. No Skylight means zero
environment contribution. See the uniform-environment comparison
for the measured scope and remaining LUT differences.

`Materials.standard` uses the mobile-friendly DFG numerical fit by default.
`directMultiscattering: 'lut'` explicitly enables the engine's precomputed
direct-light DFG texture; this adds one sampled texture and reuses the existing
linear sampler. It is independent of Skylight and its IBL integration table.

```ts
const material = Materials.standard({
  baseColor: [0.8, 0.3, 0.1, 1],
  metallic: 1,
  roughness: 0.3,
  directMultiscattering: 'lut',
});
```

A custom Standard Surface opts in through its ordinary root contract:

```ts
const material = Materials.standard({
  surfaceModule: 'game::surface',
  parameters: [{ name: 'directMultiscatteringLut', type: 'u32', default: 1 }],
  values: { directMultiscatteringLut: 1 },
});
```

The declared `u32` is a real material uniform: zero selects the fit, nonzero
selects the LUT. A child can change the value without changing the root's
resource capability; clearing the value restores the declared default. The
texture is engine-owned, so authors provide no texture GUID, UVs, or sampler.
Default, canonical and glTF-imported materials do not declare this opt-in field.

The first LUT material uploads one immutable 16 × 16 RG16F texture (1 KiB) into
the current DeviceScope. Forward, Deferred and submitted ray transport share
that resource, independently of whether Skylight exists. Device recovery creates
one replacement upload; material changes and repeated frames do not re-upload it.
The additional sampled texture participates in the actual pipeline binding
budget. An unavailable budget rejects the requested LUT material with
`material-sampled-texture-budget-exceeded`; it does not substitute the fit.

Standalone ray transport, diffuse-GI diagnostics and irradiance baking accept
`kernelLut`, the build-time `DIRECT_DFG_LUT_AVAILABLE` kernel variant, alongside
the fitted `kernel`. A LUT material without that variant fails explicitly.
Standalone operations own and dispose their texture scope; an irradiance bake
shares one scope across its probe batches. The bake fingerprint includes the
selected kernel and the exact LUT texel bytes.

### Independent Standard scalar maps

`Materials.standard` accepts independent linear-data textures without a custom
Surface or repacking image channels. Each slot accepts a GUID or the existing
`{ texture, sampler?, coordinates? }` value, including its own UV set/transform.

| Input | Channel selector | Default | Evaluation |
|:--|:--|:--|:--|
| `metallicTexture` | `metallicChannel` | B (`2`) | Multiply the selected texel by `metallic` |
| `roughnessTexture` | `roughnessChannel` | G (`1`) | Multiply by `roughness`, then clamp to `[0.04, 1]` |
| `alphaTexture` | `alphaChannel` | G (`1`) | Multiply base-color, base-map and vertex opacity |

Selectors are integers `0..3` for R/G/B/A. The default channels and scalar
multiplication follow [Three.js MeshStandardMaterial](https://threejs.org/docs/pages/MeshStandardMaterial.html).
ForgeAX retains its `metallic` naming; Standard roughness defaults to `1`, matching Three r184.
The shared schema also defaults `emissiveIntensity` and `sheenRoughness` to `1`.
An emissive color therefore works without an additional intensity override; black remains the default color.
An independent metallic/roughness input replaces only its corresponding packed
`metallicRoughnessTexture` sample; absent independent inputs use the packed
sample, or neutral white when neither is authored. The two texture sources are
never multiplied together. Alpha preserves the existing `alphaCutoff` and
`renderState.blend` policy; assigning a texture does not enable blending.

The canonical Standard pipeline reuses an earlier texel sample when an
independent map resolves to the same texture and sampler with the same UV set,
transform, and physical UV scale. A different sampler or coordinate mapping
keeps its own sample. This specializes the shader's sampling work; the
material's stable texture bindings remain separate slots, so existing packed
maps and independently authored maps can coexist without repacking.

```ts
const material = Materials.standard({
  baseColor: [1, 1, 1, 1],
  metallic: 1,
  roughness: 1,
  metallicTexture: metalGuid,
  roughnessTexture: { texture: roughGuid, coordinates: { set: 1 } },
  roughnessChannel: 0,
  alphaTexture: opacityGuid,
  alphaCutoff: 0.5,
});
```

#### Texture coordinates and scrolling

Each texture value can carry `coordinates`: `set` selects the UV set and `transform` follows
`KHR_texture_transform` (`uv' = rotate(uv * scale, rotation) + offset`). `transform.scroll` adds a
constant offset velocity in transformed UV units per second, Unreal's Panner and Godot's animated
`uv1_offset`, for flowing water, foam and conveyor belts:

```ts
Materials.standard({
  baseColor: [1, 1, 1, 0.85],
  baseColorTexture: {
    texture: foamGuid,
    sampler: repeatSamplerGuid, // the default material sampler also repeats
    coordinates: { transform: { scale: [1, 6], scroll: [0, -0.8] } },
  },
  normalTexture: { texture: rippleGuid, coordinates: { transform: { scale: [2, 8], scroll: [0, -1.1] } } },
  alphaHash: true,
  alphaMode: 'opaque',
  roughness: 0.2,
});
```

The GPU adds `fract(scroll * t)` to the offset, where `t` is the View's render elapsed seconds (the
World clock, so a paused World stops the flow); `fract` keeps the term bounded and is invisible
through a repeating sampler. The material row is written once, so a scrolling material costs no
per-frame CPU work, material publication or pipeline change, and a static scene pays nothing.
Scroll applies to every Standard slot (base, alpha, normal, bump, metallic/roughness, occlusion,
emissive, triplanar planes and the physical layers) on Forward and Deferred, to the alpha coverage
of their temporal entries, and to Unlit `baseColorTexture` and `alphaTexture`. Each slot scrolls on its own,
so two maps of one texture with different scrolls are sampled separately. `Materials.standard` and
`Materials.unlit` throw `MaterialAuthoringContractError` (`parameter: 'textureScroll'`, `actual:
{ slot, scroll }`) for a scroll that is not two finite numbers, and for one on `displacementTexture`
(vertex displacement and its bounds are static); projected decals refuse it with
`ProjectedDecalInvalidError`. Ray-traced hit shading has no View clock and samples `t = 0`.
Scrolling content has no motion vectors, so TAA/TSR see it as shading change; a fast scroll on a
fine texture can smear under a held camera. Time and `scroll * t` are f32: at 1 UV/s the step is
about half a 2048 texel after one hour and doubles with each doubling of the session time.

A game can also animate `offset` itself: replacing the material values
(`assets.update(material, { values: { baseColorTexture: { texture, coordinates } } })`) re-publishes
the material each frame and is not the intended route for continuous motion.

Import the scalar images as linear data. Pack publication preserves GUID edges,
channel values, sampler references and coordinates, including child-material
GUID shorthand. glTF keeps its standard packed metallic-roughness input;
independent overrides can be authored on the resulting Standard material.
Forward, Deferred, skinned and shadow templates consume the same Surface.
New independent slots are declared only when authored in a cooked root. The
shared runtime layout keeps the minimum 16-texture profile by omitting unused
transmission maps and the backdrop when transmission is unavailable. Standard
backdrop sampling reuses the IBL prefilter sampler, retaining the 16-sampler
ceiling. Dedicated transmission and extended-lighting topologies require 21 and 25
sampled textures respectively; device creation requests the admitted topology.
Below 21, transmission uses the shared-slot variant described in
[Standard sampled-texture budget](#standard-sampled-texture-budget).

The scalar-map GPU regression runs in both Dawn and Chromium. It reads Surface
outputs before lighting, captures each draw with RHI Debug, checks seeded texture
bindings, and compares fresh-device replay pixels with live readback. Dawn saves
its twelve tapes and work/event/digest receipts under
`artifacts/standard-independent-maps/`. These focused probes supplement the
full Browser, Dawn and 60-frame hello/learn smoke gates.

### Custom Standard Surface coverage

`Materials.standard({ surfaceModule, parameters, values, alphaClip })` publishes
the threshold choice as `staticSwitches.alphaClipping`. Custom Surfaces default
to no threshold or hash coverage; opt into hash coverage with
`staticSwitches.alphaHash: true`. A conflicting `alphaClip` and
`staticSwitches.alphaClipping` fails authoring. Pass tags are not a second
coverage authority. Pack/JSON roots use those same static switches directly.

The custom Surface's `opacity` and `alphaClipThreshold` outputs own its coverage,
independently of stock parameter names. Forward, Deferred and shadow cooking
select the same threshold gate, including direct, scene-index, skinned and
uniform-fallback programs. Blending alone does not enable that gate. This does
not strip authored discard instructions or disable independent LOD and view/local
clipping. The legacy `alphaMask` receipt describes only the stock
`baseColor.a / alphaCutoff` input pair; empty fields are not proof that a custom
fragment entry has no discard or other effects.

### Single-layer medium Surface

`MaterialAsset.surface` selects the Engine template and one imported Surface
implementation. A Standard Surface imports
`forgeax_material::surface_v1::{SurfaceInput, SurfaceData}` and exports
`evaluate_surface(SurfaceInput) -> SurfaceData`. A
`model: 'single-layer-medium'` Surface instead imports
`forgeax_material::single_layer_medium_surface_v1::{SingleLayerMediumSurfaceInput,
SingleLayerMediumSurfaceData}` and exports that separate input/data ABI. The
Surface returns normal, roughness, coverage, foam, absorption, scattering, IOR,
and phase facts; Render performs the finite Beer-Lambert/single-scatter
integral, one Fresnel allocation, and consumes renderer-owned paired
color/depth frame facts. `maxDistanceMeters` is a finite authored upper bound
in metres for the sky-miss case. A valid value is carried through the Surface
ABI and Cook output, while invalid or absent input uses the conservative Engine
bound; it never turns an unavailable depth producer into a synthetic sample.
The Surface does not declare a stage, binding, attachment, BRDF, or vertex
displacement.

```ts
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok, type MaterialAsset } from '@forgeax/engine/types';

const packageId = definePackageId('01900000-0000-7000-8000-000000000001');

const material = {
  kind: 'material',
  surface: {
    model: 'single-layer-medium',
    module: 'game::water_surface_a',
    dynamicInput: {
      name: 'waterEvents',
      fields: [
        { name: 'position', type: 'vec3<f32>' },
        { name: 'time', type: 'f32' },
        { name: 'eventId', type: 'u32' },
      ],
      maxRecords: 64,
      maxDomains: 8,
      maxPageBytes: 2048,
      maxBindings: 1,
      maxEventsPerSample: 8,
    },
  },
  passes: [{ name: 'color', program: { module: 'forgeax::single-layer-medium' } }],
  parameters: [
    { name: 'coverage', type: 'f32' },
    { name: 'absorption', type: 'vec3' },
  ],
  values: { coverage: 0.85, absorption: [0.22, 0.07, 0.025] },
} satisfies MaterialAsset;

export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  name: 'Water',
  build: () => ok({ 'material/water': material }),
});
```

The authored module reads that schema through the compiler-generated accessor;
parameter names are fields on `material`, not free uniforms or string lookups:

```wgsl
#define_import_path game::water_surface_a
#import forgeax_material::parameters::{material}
#import forgeax_material::single_layer_medium_surface_v1::{SingleLayerMediumSurfaceInput, SingleLayerMediumSurfaceData}

fn evaluate_surface(input: SingleLayerMediumSurfaceInput) -> SingleLayerMediumSurfaceData {
  return SingleLayerMediumSurfaceData(
    normalize(input.geometricNormalWS),
    0.16,
    material.coverage,
    0.0,
    material.absorption,
    vec3<f32>(0.018, 0.04, 0.085),
    1.333,
    0.24,
    900.0,
  );
}
```

Cook validates this accessor against `parameters`, the Pack transport writes
the cooked material through JSON while preserving its GUID, and runtime loads
that GUID before allocating the `MaterialAsset` handle used by `MeshRenderer`.
The executable [LightProbe to ProbeBlend to Surface example](#lightprobe-to-probeblend-to-surface-example)
shows the `assets.load(guid, 'material')` → World → `MeshRenderer` → `draw` half of
the same route.

The generated dynamic page is a bounded, read-only storage record. Create one
`ReadonlyDynamicInputPage`, write only changed records, then reserve an explicit
`{ domain, recordStart, recordCount, instanceIndex, member }` range for each draw.
`member` is the stable public address
`{ worldIdentity: world.identity, entityKey, drawItemIndex, instanceOrdinal }`.
Its
`contentRevision`, `bufferGeneration`, and `deviceGeneration` are separate
facts; stale ranges and consumption before an upload return a structured error.
The page uses the existing instance bind group's free binding and never uses
skinning's `customDataStart`. Publish the page to the existing Renderer owner
before drawing:
`renderer.setSurfaceDynamicInput({ page, ranges, projectionRevision, frameTime })`.
An App simulation publishes the same input with
`publishSurfaceDynamicInput(sourceWorld, { page, ranges, projectionRevision, frameTime })`.
The native Render publication captures bounded records and source addresses for
the Render Worker. The receiver retains its own page and physical ranges,
refreshes them for the active device generation, and releases them on withdrawal
or Renderer disposal. Publish `undefined` to withdraw the source input before
releasing its page. Each member address must name the publishing World.
For source publication, `page.capture()` returns detached schema, record bytes and
content revision. `ReadonlyDynamicInputPage.fromSnapshot(snapshot)` creates an
independent receiver page; `applySnapshot(snapshot)` updates retained bytes only
after validating the complete schema, revision and encoded records. The receiver
owns its device generation, ranges and upload receipts; configure its active
device generation and reserve its native ranges before consumption. Stale
snapshots and changed bytes at an unchanged revision return structured errors
without changing accepted bytes or dirty state.
Advance `projectionRevision` only when range membership or addresses change;
record values and World time keep the current revision so stable frames reuse
the retained validation and consumption projection.
Range order is irrelevant: Render joins each range to the admitted candidate by
`member` and rejects missing, duplicate, or non-admitted identities.

#### Sea sun and sky

A Surface only defines material properties; it receives no sun, sky or camera data
(`SurfaceInput` has no `light`). Sun glint, sky reflection and fog belong to the material
model. The stock `model: 'single-layer-medium'` water adds the main `DirectionalLight`
glint (Three.js `Water` specular, widened by the wave-normal footprint), samples the
Skylight prefiltered environment along the reflection direction, and fogs its own light.
When the camera's `ScreenSpaceReflection` is admitted, on either render path, the colour
pass first traces the opaque depth pyramid along the mirror direction and reads the hit from
the opaque colour of the same frame; a miss keeps the sky and a planar capture still wins.
Bind the same generated HDR equirect asset to `SkyboxBackground` and `Skylight` so
the visible sky and water reflection share one source.
Generate a fixed sky in a build-time Pack; use `Atmosphere` for a physical sky that changes
with the sun, as the Game 3D template does. `GradientSky` and its presets have been removed. A solid fallback
uses `Camera.clearColor` and passes through exposure and tone mapping.

#### Visible surface observation

Visible-surface demand uses the same submit-fenced scene history as temporal
camera effects. Instance replacement and material edits invalidate motion;
instance storage retains both current and previous revisions so stopping
settles velocity on the following accepted frame. Device recovery uses the
active profile to select the same material ABI as normal preparation.

`StandardProfile.visibleSurface: true` enables the deferred rigid-surface
attachment. The device must expose `primitive-index`, seven color attachments and
48 aligned attachment bytes/sample; this path is single-sample. It preserves
the ordinary color output and uses the same authored Standard material coverage.
The four unsigned words are a frame-local row, draw-local primitive, packed
geometric normal and coverage/front-face flags. Shading normals stay in the
existing packed G-buffer and motion stays with the shared temporal producer.
Skinned, morphed and LOD draws publish no rows yet: they write row 0 (uncovered)
and the projection skips their slots instead of failing the frame.

GPU-driven rigid draws keep transforms in the shared GPU Scene tables. An
optional view-owned `u32` table maps each candidate to its submitted receiver
row at group 3 binding 7; buffer replacement reseeds both topology and rows.
Disabling visible surfaces removes this allocation. Color and shadow vertices
share the visible stream at binding 2, leaving ProbeBlend binding 1
fragment-only so the complete skin layout fits the portable storage limit.

Arm `renderer.requestObservation(['visible-surface'])` before `draw`, then read
`renderer.observe(receipt, { include: ['visible-surface'] })` after completion.
The returned observation includes padded `rgba32uint` bytes and detached
`records`; `resolveVisibleSurface(observation, row, primitive)` resolves the
matching entity, instance generation, material and source element range. A row
is only meaningful with its own observation, never with the current scene.
`row === 0` is uncovered; the primitive starts at zero for each draw, including
nonzero source ranges. Background and MASK-discarded fragments remain invalid.

At most four unread frame observations are admitted. Read their receipts before
arming more; observing the receipt releases its admission credit. Automatic
feature completion may retire physical readbacks first, while explicit captures
retain their bounded credit and detached bytes until observed. Resize and later scene edits
do not reinterpret earlier copies. Armed receipts expose `observationDomains`,
the domains actually captured by that submission. A preparation barrier can
report an empty list; a pending partial frame can contain fewer domains than
requested. Retry drivers consume these actual pending captures before retrying,
while the ready receipt still requires the caller's complete requested domains.
Device loss, replacement and disposal reject old
receipts, including an observation whose asynchronous read crosses retirement. With no observation request there is no readback allocation, map or
copy; turning off the profile removes the extra attachment and temporal demand.
Current qualification is rigid base-LOD Standard geometry with unchunked
instances and local World leases. Skin/morph/LOD, storage-split instances,
shared publications and reflection-fallback combinations remain unqualified.

#### Linear HDR optical oracle

The physical oracle observes the real Pack → GUID → World → medium nearest/color
path before exposure, tone mapping, and anti-aliasing. Arm the next successful
submit with `renderer.requestObservation(['linear-hdr'])`, keep its `FrameReceipt`,
then call `renderer.observe(receipt, { include: ['linear-hdr'] })`. The returned
bytes are padded-row `rgba16float`; `frameId`, device and graph generations,
texture identity, and readback identity bind them to that exact completed frame.
When no observation is requested, the renderer does not copy, map, or synchronously
read this attachment.

> [!IMPORTANT]
> Compare optical math in this linear attachment. A canvas screenshot is an
> exposed, tone-mapped, anti-aliased presentation artifact and cannot prove the
> Beer-Lambert, scatter, or Fresnel contract.

The permanent fixture loads authored water through the Preview Pack, freezes the
camera, medium parameters, paired background, light, event time, and fixed ROI,
then compares the observed half-floats with an independent double-precision
screen-space reference. Its evidence also carries the actual nearest/color
program and resource generations plus the completed submission receipt.

Author 4x coverage through the Camera component. ECS fields retain their numeric
schema representation; `ANTIALIAS_MSAA` extracts to the public closed
`antialias: 'msaa'` render fact:

```ts
import { ANTIALIAS_MSAA, Camera, orthographic } from '@forgeax/engine/render';

world.spawn({
  component: Camera,
  data: {
    ...orthographic({ left: -3, right: 3, bottom: -2, top: 2 }),
    antialias: ANTIALIAS_MSAA,
  },
});
```

The edge oracle independently projects the authored rod, wall, shoreline, and
rough-water rectangles onto the canonical four sample positions. Fully covered
control regions calibrate each authored linear-HDR endpoint. For opaque edges,
the nearest depth sample selects its matching color before the full-coverage
water pass. For partial water coverage, the final hardware resolve averages the
independently predicted covered samples. The oracle rejects the opposite policy,
checks a small moving-camera interval, repeats after an 800-by-450 backing resize,
and keeps the physical maximum per-channel error at `0.05`. Its pure four-sample
counterexample separately proves why averaging color and then choosing the
nearest depth loses the color/depth pair.

```sh
FORGEAX_SURFACE_LANE_PARITY=1 pnpm exec vitest run --project=dawn --retry=0 \
  --maxWorkers=1 --no-file-parallelism \
  packages/runtime/src/__tests__/surface-standard-pipeline.dawn.test.ts

FORGEAX_SURFACE_LANE_PARITY=1 pnpm exec vitest run \
  --config vitest.browser.config.ts --project=browser --retry=0 \
  --maxWorkers=1 --no-file-parallelism \
  packages/runtime/src/__tests__/surface-standard-pipeline.browser.test.ts

FORGEAX_SURFACE_MSAA4X=1 FORGEAX_SURFACE_LANE_PARITY=1 \
  pnpm exec vitest run --project=dawn --retry=0 --maxWorkers=1 \
  --no-file-parallelism \
  packages/runtime/src/__tests__/surface-standard-pipeline.dawn.test.ts

VITE_FORGEAX_SURFACE_MSAA4X=1 FORGEAX_SURFACE_LANE_PARITY=1 \
  pnpm exec vitest run --project=browser --retry=0 --maxWorkers=1 \
  --no-file-parallelism \
  packages/runtime/src/__tests__/surface-standard-pipeline.browser.test.ts

# Public App lifecycle: World-time water events plus a cooked GPU splash.
VITE_FORGEAX_SURFACE_APP_LIFECYCLE_ONLY=1 pnpm exec vitest run --project=browser \
  --retry=0 --maxWorkers=1 --no-file-parallelism \
  packages/runtime/src/__tests__/surface-standard-pipeline.browser.test.ts
```

The Dawn Surface gate also compares every output pixel between Forward and
Deferred, then toggles SH irradiance on base and Physical materials to reject a
shared missing-lighting implementation. Native WebGPU validation errors fail
the gate. Set `FORGEAX_SURFACE_RHI_CAPTURE_DIR=artifacts/surface-rhi` on the same
command to retain each paired `.rhitape` and its original `live.rgba8`. The
recorder follows device loss before recovery, so captures never mix generations.

The lifecycle gate enqueues two deduplicated impacts into one attached World.
Its Update system takes one `Time.elapsed` snapshot, stamps both Surface records,
and starts the matching `ParticleEffectPlayer` edges. The splash is the authored
`surface-water-splash.pack.json` asset: the Pack transport resolves its GUID,
`loadVfxGpuEffect` loads its cooked program, and `createVfxRuntimeHost` contributes
the production renderer feature. The gate rejects an effect without a renderer;
an intent-only program is not visible evidence.

Before each target submit, the gate arms the existing `linear-hdr` observation.
It reads pre-frozen 16-by-16 water-A, water-B, and above-water splash ROIs from
that completed receipt, and compares every pixel. The mask never depends on
brightness, medians, or observed error. Evidence carries the frame, device,
graph, texture, and readback identities. The active splash ROI must change and
return to its baseline after the effect expires; the VFX host must also retire
both players. `rgba16float` samples remain unclamped linear values, including
values above 1, and use the same maximum per-channel error of `0.05` at every
lifecycle stage. The oracle does not round them through an 8-bit domain.

A real wait while paused preserves World time, committed VFX state, receipt
count, and the exact active completed image: `paused` reuses the active receipt
and does not submit a zero-delta frame. `resume()` continues from retained World
time without adding the paused host interval or replaying either splash. The
later `stepFrame(0.05)` calls are explicit deterministic simulation steps used
to reach camera coverage and expiry; they advance World time and therefore are
not evidence that a paused App remains frozen. In Dawn only, a timer supplies
the missing host scheduling primitive; the same App remains the sole owner of
World update and Renderer draw.

### LightProbe to ProbeBlend to Surface example

The following scene uses one authored water material for two entities. Each
entity selects a different local `LightProbe` domain, while both consume the
same bounded dynamic-input page. The renderer derives `ProbeBlendRecord`, slot,
generation, and the direct or scene-index consumer lane from the attached
World; application code does not build a second probe table.

`drawProbeLitWater` receives an already-constructed Runtime `Renderer`.
Construct it at the Runtime boundary with `await createRenderer(canvas)`, check
the returned `Result` (`if (!result.ok) throw result.error`), and pass
`result.value` to this helper. Runtime completes renderer initialization before
returning that value, so the render helper does not own a second initialization
promise.

```ts
import { Time, World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  LightProbe,
  MeshFilter,
  MeshRenderer,
  ReadonlyDynamicInputPage,
  type Renderer,
} from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { type AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { AssetGuid, MaterialAsset } from '@forgeax/engine/types';

export async function drawProbeLitWater(
  renderer: Renderer,
  assets: AssetRegistry,
  waterGuid: AssetGuid,
) {
  // The Pack producer cooks the authored MaterialAsset and its Surface module;
  // runtime consumers load only the GUID-addressed publication.
  const loaded = await assets.load(waterGuid, 'material');
  if (!loaded.ok) throw loaded.error;
  const material = loaded.value;
  const water = assets.read(material).unwrap();
  const dynamicInput = water.surface?.dynamicInput;
  if (water.surface?.model !== 'single-layer-medium' || dynamicInput === undefined) {
    throw new Error('expected an authored single-layer-medium Surface');
  }

  const world = new World({ assets });
  const plane = createPlaneGeometry(1.8, 1.8).unwrap();
  const mesh = assets.create(plane).unwrap();
  const waterEntities = [-1.2, 1.2].map((x) =>
    world
      .spawn(
        { component: Transform, data: { pos: [x, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap(),
  );

  const red = new Float32Array(27);
  red[0] = 1.8;
  const blue = new Float32Array(27);
  blue[2] = 1.8;
  world.spawn(
    { component: Transform, data: { pos: [-1.2, 0, 0] } },
    { component: LightProbe, data: { irradiance: red, radius: 1 } },
  );
  world.spawn(
    { component: Transform, data: { pos: [1.2, 0, 0] } },
    { component: LightProbe, data: { irradiance: blue, radius: 1 } },
  );
  world.spawn(
    { component: Transform, data: { pos: [0, 0, 6] } },
    {
      component: Camera,
      data: { fov: Math.PI / 4, aspect: 16 / 9, near: 0.1, far: 20 },
    },
  );
  world.spawn({
    component: DirectionalLight,
    data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 1 },
  });

  const page = ReadonlyDynamicInputPage.create({
    sourceId: 'water-events',
    pageId: 1,
    schema: dynamicInput,
  }).unwrap();
  const eventLifetimeSeconds = 0.45;
  const events = [
    { position: [-1.2, 0, 0] as const, time: 0, eventId: 1 },
    { position: [1.2, 0, 0] as const, time: 0, eventId: 2 },
  ] as const;
  let publishedEventCount = 0;
  let projectionRevision = 1;
  let publishedDeviceGeneration = renderer.inspect().frame.deviceGeneration;
  page.reconfigureDevice(publishedDeviceGeneration).unwrap();

  const reserveFreshRanges = () =>
    waterEntities.map((entityKey, index) =>
      page
        .reserveRange({
          domain: index === 0 ? 'water-left' : 'water-right',
          recordStart: index,
          recordCount: 1,
          instanceIndex: index,
          member: {
            worldIdentity: world.identity,
            entityKey,
            drawItemIndex: 0,
            instanceOrdinal: 0,
          },
        })
        .unwrap(),
    );
  let ranges = reserveFreshRanges();
  let deviceLost = renderer.state() === 'device-lost';

  const publishDynamicInput = (now: number): void => {
    const activeEvents = events.filter(
      (event) => now >= event.time && now - event.time < eventLifetimeSeconds,
    );
    const recordsToRewrite = Math.max(publishedEventCount, activeEvents.length);
    for (let index = 0; index < recordsToRewrite; index += 1) {
      page
        .writeRecord(
          index,
          activeEvents[index] ?? { position: [0, 0, 0], time: -1_000, eventId: 0 },
        )
        .unwrap();
    }
    publishedEventCount = activeEvents.length;
    renderer.setSurfaceDynamicInput({ page, ranges, projectionRevision, frameTime: now });
  };

  const recoverAndRepublish = async (): Promise<number> => {
    if (renderer.state() !== 'device-lost') {
      throw new Error('water recovery requires the Renderer device-lost state');
    }
    const recovered = await renderer.recover();
    if (!recovered.ok) throw recovered.error;
    const nextDeviceGeneration = renderer.inspect().frame.deviceGeneration;
    if (nextDeviceGeneration <= publishedDeviceGeneration) {
      throw new Error('water recovery did not publish a new device generation');
    }
    const previousRanges = ranges;
    page.reconfigureDevice(nextDeviceGeneration).unwrap();
    ranges = reserveFreshRanges();
    if (
      ranges.some(
        (range, index) =>
          range === previousRanges[index] ||
          range.deviceGeneration !== nextDeviceGeneration ||
          range.bufferGeneration === previousRanges[index]?.bufferGeneration,
      )
    ) {
      throw new Error('water recovery reused a pre-recovery dynamic range');
    }
    publishedDeviceGeneration = nextDeviceGeneration;
    projectionRevision += 1;
    publishDynamicInput(world.getResource(Time).elapsed);
    deviceLost = false;
    return nextDeviceGeneration;
  };

  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'state-changed' && event.current === 'device-lost') {
      deviceLost = true;
    }
  });
  try {
    const attachment = renderer.attach(world);
    if (!attachment.ok) throw attachment.error;
    const attached = attachment.value;
    publishDynamicInput(world.getResource(Time).elapsed);
    world.update(1 / 60).unwrap();
    const submitAndObserve = async () => {
      // The Renderer keeps this logical World lease valid across recovery;
      // retry the same lease after the page and ranges are revalidated.
      const submitted = renderer.draw({
        source: attached,
      });
      if (!submitted.ok) throw submitted.error;
      const completed = await submitted.value.completed;
      if (!completed.ok) throw completed.error;
      const observed = await renderer.observe(submitted.value, { include: ['draws'] });
      if (!observed.ok) throw observed.error;
      return submitted.value;
    };

    let submitted: Awaited<ReturnType<typeof submitAndObserve>>;
    try {
      submitted = await submitAndObserve();
    } catch (cause) {
      // A first frame can fail before it yields a receipt. Recover only when
      // the public lifecycle reports the actual device-lost state.
      if (renderer.state() !== 'device-lost') throw cause;
      await recoverAndRepublish();
      submitted = await submitAndObserve();
    }
    if (deviceLost || renderer.state() === 'device-lost') {
      await recoverAndRepublish();
      submitted = await submitAndObserve();
    }
    const inspection = renderer.inspect();
    if (submitted.deviceGeneration !== publishedDeviceGeneration) {
      throw new Error('water draw receipt does not match the published device generation');
    }
    return {
      world,
      attached,
      page,
      receipt: submitted,
      submission: inspection.renderScene.submission,
      deviceGeneration: inspection.frame.deviceGeneration,
    };
  } finally {
    unsubscribe();
  }
}
```

The repository exercises this route through real Pack/GUID publication and a
physical texture or compositor readback:

```bash
pnpm exec vitest run --project=dawn \
  packages/runtime/src/__tests__/surface-standard-pipeline.dawn.test.ts --retry=0
pnpm exec vitest run --config vitest.browser.config.ts --project=browser \
  packages/runtime/src/__tests__/surface-standard-pipeline.browser.test.ts --retry=0

# Same material, scene, time, events, ProbeBlend domains, exposure, and ROI;
# cold direct -> GPU -> direct. The original 0.05 RGB oracle remains active.
FORGEAX_SURFACE_LANE_PARITY=1 FORGEAX_DAWN_LIGHTWEIGHT=1 \
  pnpm exec vitest run --project=dawn \
  packages/runtime/src/__tests__/surface-standard-pipeline.dawn.test.ts --retry=0
```

Direct medium draws use a dedicated group(3): ordinary instance transforms,
the retained ProbeBlend record, dynamic page, per-member frame rows, shared
frame time, and a producer-owned per-draw frame-base uniform. The vertex shader
addresses `frameBase + instance_index`; neither GUID order nor a scene-index
visible slot is used to infer that address. Missing member identity, page,
generation, or frame-base publication fails the draw through the structured
Render error path.

After a successful submission, `renderer.inspect().renderScene.gpuDriven.surfaceArtifact`
exposes the selected direct/scene-index entries and artifact/resource
generation. `renderer.inspect().renderScene.submission` separates
`requestedLane` from the command-derived `actualLane` and publishes only
nearest/color passes that encoded a real `draw*` or `draw*Indirect` command.
When the current forward Standard frame carries the reflection fallback MRT, the same
submission projection reports `actualLane: 'direct'` with
`actualLaneReason: 'reflection-fallback-mrt'`. Deferred writes that fallback in its
lighting pass, so its G-buffer keeps the GPU-driven lane. This is a pass-ownership
constraint, not a device-capability result; the reason is absent again when a
later frame resumes the ordinary GPU-driven lane. An admitted inline Forward SSR
trace attaches no fallback MRT and keeps the GPU-driven lane. A view that does give
the raster up while it draws a single-layer medium keeps the same owner in its direct
geometry lane, so the Surface frame its direct medium draws address is still prepared.
Direct rows contain the actual command range (`firstInstance` remains `0`),
the producer's separate `surfaceFrameBase`, and the member identities bound by
that command. Every command reports the exact selected artifact's
`receiptIdentity`/`receiptGeneration`; `programEvidence: 'missing'` means the
recorder could not prove that producer identity. Indirect rows contain the
actual indirect buffer identity and byte offset. `status: 'completed'` is published only after the existing queue
completion fence resolves for the same device generation.

GPU member identity is opt-in because it requires readback. Call
`await renderer.observe(frameReceipt, { include: ['draws'] })` before reading
the inspection row. Until that call, an indirect pass reports
`memberEvidence: 'indirect-readback-required'` and omits members. The observe
path reuses the selector telemetry copy, reads its actual visible rows, and
then reports `indirect-visible-readback`. The readback carries its recording
sequence, frame/device/resource/view identity, and per-pass indirect ranges;
an older or reordered shared-buffer result is rejected even within one device
generation. Nearest and color share the same
visible member set because both consume the same submitted selector/indirect
projection; each pass still has its own encoded command receipt. CPU candidate
lists are never substituted for this GPU readback. The lane-parity gates pair
these command facts with completed fixed-ROI pixels at the unchanged `0.05`
RGB epsilon.

The public consumer sequence is `draw` -> `observe` -> `inspect`:

```ts
import type { SurfaceGpuIndirectParameters } from '@forgeax/engine/render';

const receipt = renderer.draw(frameInput);
if (!receipt.ok) throw receipt.error;
const observed = await renderer.observe(receipt.value, { include: ['draws'] });
if (!observed.ok) throw observed.error;
const inspection = renderer.inspect();
const completePasses = (inspection.renderScene.submission?.passes ?? []).filter(
  (pass) => pass.memberEvidence === 'indirect-visible-readback',
);
const indirectParameters: readonly SurfaceGpuIndirectParameters[] = completePasses.flatMap(
  (pass) => {
    if (pass.indirectParameters === undefined) throw new Error('complete GPU readback is missing');
    return pass.indirectParameters;
  },
);
void indirectParameters;
```

`pass.indirectParameters` appears only after the requested observation resolves
and the renderer accepts a complete matching GPU readback. A pass before
readback, with no complete identity match, reports
`memberEvidence: 'indirect-readback-required'` and has no parameters. A valid
readback whose bounded command sample is truncated reports
`memberEvidence: 'indirect-visible-readback-truncated'` and also has no
parameters; its saved and dropped counts remain diagnostic facts. GPU-byte
truncation, a stale/reordered copy, or an identity mismatch is rejected and
leaves the pass in `indirect-readback-required`. Only a complete valid copy
reports `memberEvidence: 'indirect-visible-readback'` with parameters. These
states are diagnostic facts and never proof when the required evidence is
absent. Each record is bound to the same
`sequence`, `frameId`, `deviceGeneration`, `resourceGeneration`, `viewIdentity`,
and Surface `pass` as the published submission, plus the exact indirect
`indirectBufferIdentity` and `indirectOffset`. For indexed commands, `count`,
`first`, `instanceCount`, signed `baseVertex`, and `firstInstance` decode the
five WebGPU indirect words. For non-indexed commands, `count`, `first`,
`instanceCount`, and `firstInstance` decode the four words and `baseVertex` is
zero by definition.

Each pass exposes `totalCommandCount`, bounded `savedCommandCount`,
`droppedCommandCount`, and `truncated`. A truncated indirect row is diagnostic
evidence, never a complete member set; a valid readback labels it
`indirect-visible-readback-truncated` and omits `indirectParameters`. A direct
row uses `direct-command-members-truncated` for the same bounded-sample limit.

The Render owner validates the cooked layout, source/page identity, generation,
range bounds, and device storage limit. It begins a detached upload and commits
the page revision only after every queue write succeeds; graph submission then
consumes the validated ranges. The same input is carried through GPU
preparation. In the scene-index lane, the renderer
maps each GPU-written visible member's stable candidate row to a frame row and
keeps each producer `instanceIndex` in the row; the atomic compact draw slot is
never used as a dynamic-input address.

On a device with compute, storage-buffer, and indirect-drawing capabilities,
GPU-driven preparation records the published Surface submission and binds the
Surface page and frame records through the existing GPU-driven instance owner.
The Standard Forward and Deferred graph owners allocate the two
`nearest-layer`/`color` targets and share the transmission backdrop producer.
The backdrop is the paired opaque color input. At 1x, both Standard paths copy
the completed depth into an `r32float` sampled target. At 4x MSAA, Render does
not use the hardware-averaged color resolve as the medium backdrop. A typed
fullscreen producer examines all four depth samples, selects the nearest
sample, and publishes both that depth and the color at the same sample index.
The nearest-water pass uses 4x color and depth attachments and the identical
paired rule before the color pass consumes it. Both resolved depth facts are
`r32float` with an unfilterable-float/non-filtering binding, so the color pass
never samples a depth attachment while writing scene depth. Inputs other than
the admitted 1x or paired 4x forms fail with `resource-descriptor-invalid`;
`addSingleLayerMediumPasses` never creates a synthetic depth value. This policy
is a nearest-sample coverage resolve, not an average of already-resolved color.
The color pass binds the copied depth, the preceding nearest-layer color/depth
pair, and the shared backdrop through the existing material bind-group owner.
GPU-driven recording reuses the existing Standard raster
dispatch with a Surface-family filter; devices without the required
capability use the existing CPU record lane and its structured admission
reason. These tests prove the owner boundary and fail-closed behavior;
Browser, Dawn, and physical GPU frame evidence remain separate gates. A
missing Surface ABI, pass, resource, or prepared generation is a
producer/preparation error. The public paired math and two example Surface
modules live in
[`src/examples/single-layer-medium-surface.ts`](src/examples/single-layer-medium-surface.ts).

The public route is one `RenderFeature<FrameData>` through the Standard
Pipeline and the active RenderGraph pass. In the examples below, `type FrameData`
is the producer-owned extracted value. A feature extracts one frame value,
then its mandatory `plan(data, context)` declares named resources and passes;
the host derives graph access, preparation, recording, and recovery from that
plan. Register it at construction with
`createRenderer(canvas, { features: [feature] })`. A feature never receives a
device, queue, encoder, staging builder, or submit callback.

Standard registers the static Outline, LensEffects, LensFlare, LightShafts and SMAA shader
programs once through its existing built-in post-process owner. That owner keeps
parameter buffers through empty Feature frames and recreates them on device
recovery; camera snapshots and Standard topology still control activation,
ordering and per-view parameter writes. These declarations do not require
per-frame Feature extract/plan transactions. Required startup shader sources
include them independently of active camera effects. BarrelDistortion retains
its ordinary Feature plan and graph contribution.

One Renderer owns one feature host and one instance of each installed feature.
`extract` and `plan` run once per outer frame with the complete `context.views`
roster. Each view has a stable `identity` and `render` flag; a held low-frequency
view remains in the roster with `render: false`. Single-camera rendering uses the
same path with one view.

`RenderFeaturePlan.work` separates shared work from camera-dependent work:

| Scope | Resources and commands | Lifetime |
|:--|:--|:--|
| `'frame'` | Simulation, shared deformation, formation caches and reusable source buffers | One Renderer feature generation |
| `{ view: identity }` | Projection, sorting, view bindings and raster/post-processing | That view's feature resources and history |
| Full roster | Held views retain accepted pictures and histories; shared simulation continues | Renderer frame transaction |

A work scope owns its resource names. View work may read frame resources;
view-local resources cannot shadow frame resources. Different views may use the
same local name because their physical resources have distinct scope identities.
Each view receives its own logical targets and semantic scene-data catalog.
Shared declarations do not repeat simulation when another camera is added.

Standard target declarations are four immutable definitions: sample count 1 or
4, with or without cloud-history aliases. Views select these shared declarations;
their concrete graph textures and histories remain view-owned. Their logical
rows are prepared once. Custom or borrowed target rosters still read their
current handles, including getters and Proxies, on each projection.

Frame work explicitly declares `scene-depth` with its simulation camera or
`scene-noise` when those inputs are needed. The Renderer allocates them lazily;
scene depth uses the ordinary typed scene-capture graph at the root render extent,
including objects outside every display camera. Capture completes before shared
simulation and every updating view in the same encoder. Held display views do not
pause simulation inputs. View graphs import those same resources, while each view
retains its own color, depth and temporal history. Resource replacement is committed
only after the outer queue submission; preparation, submission and device-recovery
failures cannot publish an incomplete input or acknowledge unrecorded simulation.

Prepared resources are an outer-frame transaction. A changed descriptor or
borrowed resource creates a candidate reference under the same logical name;
successful queue submission publishes it and retires the preceding allocation
after the completion fence. Failure discards candidate allocations and restores
the accepted resource indexes. Held graphics retain their shared buffer
dependencies. Replacing one view's resources invalidates that view's graph,
without resetting another view or shared simulation.

Empty prepared-graphics transactions create their overlay and touched-resource
collections only on actual admission or retention. The store owns one frozen
snapshot per accepted generation and ordered resource roster; an unchanged
commit reuses it, while removal, reordering or a generation cut publishes a new
snapshot. Previously returned snapshots remain independent of later commits.

```mermaid
flowchart LR
  E["Extract complete view roster"]
  P["Plan shared and view work once"]
  D["Capture declared simulation scene inputs"]
  S["Record shared work"]
  V["Record each updating view"]
  C["Composite and submit once"]
  A["Commit histories and acknowledge source once"]
  E --> P
  P --> D
  D --> S
  S --> V
  V --> C
  C --> A
```

After successful outer submission, `onFrameSubmitted(data, receipt)` runs once.
`receipt.works` identifies each admitted scope and its named compute/raster
passes after prepared-resource resolution. Source-owned intent acknowledgment
runs once for accepted shared frame work. A record, finish or submit failure
aborts the entire feature transaction; it consumes no source intents and
commits no candidate view histories. Submission confirms admitted commands;
GPU pixels and indirect instance counts still require readback or RHI Debug.

`BarrelDistortion` is supplied by the ordinary ordered RenderFeature host. A
missing or zero-strength component produces no allocation, upload, or pass;
the feature still declares its shader for production validation. A positive
component adds one fullscreen pass after linear-LDR LUT output and before FXAA
and final encoding. There is no separate built-in registration path, so feature
ordering and retirement use the same graph and in-flight lifetime rules as
other post-process features.

Compute program compilation is reused by exact WGSL, entry points, and binding
layout within one device/feature generation, with at most 64 retained programs.
Playback names keep independent references and buffers. Descriptor changes
still validate, and recovery compiles against the new device session.

## RenderFeature: the producer seam (first-read index)

The public route is one `RenderFeature<FrameData>` through the active RenderGraph
and `Standard Pipeline`. Here `type FrameData` is the
producer-owned extracted value; `plan(data, context)` declares named resources and passes.
Register it with
`createRenderer(canvas, { features: [feature] })`. The renderer derives graph
access, preparation, recording, and recovery; the feature never receives a
device, queue, encoder, or submit callback. Each declaration becomes a
`RenderGraph pass` inside the active frame submit boundary.

### Material contract projection

Render consumes only the Pack-owned material publication projection. Its
inputs are runtime bool/value data, composed module slots, and the closed
compiler context; render never authors, cooks, writes DDC, or selects a
fallback material. The projection preserves `layoutIdentity`,
`programIdentity`, `cookIdentity`, and `materialPublicationIdentity` so a
stale draw can be traced to the first producer divergence.

### Sun disc specular (`DirectionalLight.sourceAngle`)

`sourceAngle` is the light's apparent diameter in degrees (finite, >= 0,
default 0.5357, the sun). The View UBO carries `sunSourceRadius =
sin(0.5 * radians(sourceAngle))` in float 251 (the former `cloudShadowUp.w`
padding; the 1280 B layout is unchanged). When it is positive, directional
specular ports Unreal's sphere-light model: `SphereMaxNoH` (BRDF.ush:63-137,
Newton iteration on) picks the N.H / V.H of the brightest point on the disc and
`EnergyNormalization` (ShadingModels.ush:122-160) widens GGX and rescales it by
`a2 / New_a2`. The disc shrinks with roughness as `saturate(R * (1 - alpha))`
(CapsuleLightIntegrate.ush:98). `sourceAngle: 0` is the point-light path,
bit-identical to before. Not ported: Unreal's soft source radius and the
anisotropic X/Y terms. Direct lighting also floors roughness at 0.02 (Unreal
`View.MinRoughness`, SceneView.cpp:2921); environment lobes are unaffected.

### Extended point and spot sources (`sourceRadius`, `sourceLength`)

`PointLight` and `SpotLight` take Unreal's `SourceRadius` and `SourceLength`
in metres (finite, >= 0, default 0). `sourceRadius` makes the emitter a
sphere; `sourceLength` makes it a tube centred on the light, along the point
light's Transform +Y axis or the spot's `direction`; both together give a
capsule. They change specular only: the lobe is evaluated toward the
representative point (Karis 2013, "Real Shading in Unreal Engine 4"), the
point of the tube nearest the mirror ray and then of the sphere around it, and
renormalized by `alpha / alpha'` for the tube and `(alpha / alpha')^2` for
the sphere with `alpha' = saturate(alpha + extent / (2 * distance))` (the
tube's extent is its half length). Diffuse, the distance attenuation, the cone,
IES, cookies and shadows keep the light centre, as in Unreal. A glossy floor
then reflects the lamp's size; at a grazing view a vertical tube reflects as a
streak running from under the lamp toward the camera (wet floors and roads).
Forward and Deferred share the evaluator (`lighting-punctual.wgsl`
`punctualSpecularSource`); the extent travels in row 6 of the 112-byte
`DirectLightSlot` (tube half axis xyz, sphere radius w). An invalid value
drops the light with `resource-invalid-value` naming the field.

```ts
// A hanging lamp: a 1.2 m tube with a 3 cm radius over a wet floor.
world.spawn(
  { component: Transform, data: { pos: [0, 3.5, -14] } },
  { component: SpotLight, data: { direction: [0, -1, 0], intensity: 4000, outerConeDeg: 85,
    sourceRadius: 0.03, sourceLength: 1.2 } },
);
```

Limits: the energy normalization is Karis's approximation, not an exact
integral; the no-storage View-uniform point lane (`maxStorageBuffersPerShaderStage
= 0`) and the HDRP slot keep point sources; volumetric fog keeps the centre.
Gates: `shader/src/__tests__/punctual-specular-source.dawn.test.ts` (representative
point and normalization) and `runtime/src/__tests__/light-source-streak.dawn.test.ts`
(a grazing glossy floor: the point highlight aspect is 3.5, the tube streak 8 or more,
Forward and Deferred, point and spot).

### Forward shadow receivers

The screen shadow projection is sampled at group 0 binding 25. It shares the
view and pass lifetime across receivers. Forward AO and other screen-surface
data use group 0 binding 29 and the View linear sampler at binding 17.
The stock shadow-only entry reflects the mask alone. The coexistence entry
reflects both textures. Group 2 contains mesh and clustered light data.
The closest-depth hierarchy is bound at group 0 binding 27 for inline
reflection tracing. Group 0 binding 28 supplies the reflection hit color.

Eligible Standard Forward views use the screen-space shadow mask by default.
Inspect `directionalShadow.forwardReceiver` for the selected route and the
reason a view uses the existing direct-sampling fallback.
Authored directional shadow matrices and constant-bias policies use the
native receiver that preserves their projection and comparison contract.

The screen-mask directional PCF resolves the default `pcfVogel` selection to
a fixed 5×5 Gather filter. Camera-depth derivatives estimate the receiver
plane in shadow space so each tap compares against the depth of that plane.
Depth discontinuities and large projected corrections check one-sided
scene-depth differences. When the adjacent differences disagree, samples
two pixels away help choose the consistent side. Fixed PCF clamps the
comparison so the estimate cannot darken a tap relative to its center-depth
comparison.
The filter uses the existing half-texel constant caster bias for the comparison
transition and squares the filtered visibility before blending cascades.
Explicit `pcf5` and `pcf3` with a non-default radius use the shared radius-based
filter in the projection pass. Both use the camera-depth receiver plane.
Fixed Gather PCF uses `depthBias` as a reverse-Z far-depth floor. Radius-based
comparisons and the native surface receiver use it as a normalized offset. The
screen-space gradient also feeds the existing PCSS blocker search and filter,
and the Soft PCF tap comparisons, using depth per shadow texel.

### Directional shadow quality: author → inspect → recover

Set `DirectionalLight.castShadow: true` to enable the following shadow path.
The bare light defaults off; `game-3d` explicitly enables its sun.

`DirectionalLight` is the only authoring entry for directional shadow quality.
Set `shadowFilter` with the numeric constant for one of the eight closed labels
below; it is an ECS enum field, not a label string. Do not invent a numeric
label or a compatibility alias. The default is `pcfVogel` (five rotated Vogel comparison samples, as in Three r184). The two PCSS fields
are read only when `shadowFilter` is `pcssMedium` or `pcssHigh`:

```ts
import { DirectionalLight, DirectionalShadowFilterValue } from '@forgeax/engine-render';

world.spawn({ component: DirectionalLight, data: {
  direction: [0.2, -0.98, 0],
  shadowFilter: DirectionalShadowFilterValue.pcssHigh,
  shadowAngularRadius: 0.00465,
  maxPenumbraTexels: 32,
} });
```

| Author field | Valid values / units | Default | Effective meaning |
|:--|:--|:--|:--|
| `shadowFilter` | `pcfVogel`, `pcf1`, `pcf3`, `pcf5`, `pcfSoft`, `pcssMedium`, `pcssHigh` | `pcfVogel` | Requested directional filter profile |
| `shadowRadius` | Nonnegative shadow texels | `1` | Explicit PCF3/5 and native Vogel footprint |
| `shadowAngularRadius` | Radians, finite range `[0.0001, 0.05]` | `0.00465` | PCSS light angular radius |
| `maxPenumbraTexels` | Texels, finite integer range `[1, 64]` | `32` | PCSS penumbra ceiling |

The remaining CSM fields keep these public units and defaults: `cascadeCount`
is an integer in `[1, 4]` (default `3`), `splitLambda` is `[0, 1]` (default
`0.5`), `cascadeBlend` is `[0, 0.5]` (default `0.2`), `mapSize` is a positive
map resolution (default `2048`), `depthBias` is a depth value (default
`0.00001`, a normalized depth floor in screen PCF and an offset in native
surface comparison), `normalBias` offsets the native surface receiver along
its world-space normal before projection (default `0`), and
`shadowDistance` is a positive world-unit cap (default `200`); coverage ends at
`min(camera.far, shadowDistance)`. Camera far still defaults to `2000`, so distant
visibility does not implicitly spread the default shadow maps across that whole
range. Set `shadowDistance` explicitly when a scene needs shorter or longer
coverage. A world unit represents a meter only when the scene uses that scale.
This coverage rule matches Three.js CSM, while the default cap intentionally
prioritizes nearby detail over Three.js's `maxFar: 100000`.
CSM defaults to three cascades, practical split lambda `0.5`, and blend `0.2`.
The native automatic bias has one shared budget, expressed in shadow texels
and normalized by each cascade's depth span. The caster VS uses its vertex
normal and a bounded slope term; the receiver uses the actual raster triangle
normal. Surface normal maps never move this geometric shadow test.

The screen mask estimates its receiving plane from camera depth. The native
surface receiver takes the optional authored world-space `normalBias` offset.
A fixed 0.05-unit offset can lift a query above an entire centimeter-scale caster.
An authored offset overlaps the automatic caster separation; the surface
receiver compensates that overlap instead of adding both budgets. The authored
normalized `depthBias` floor remains `0.00001`. Volume samples have no surface
normal offset. Explicit constant-bias shadow cameras keep their authored policy.

Native PCF compares every bilinear texel against its own receiver-plane depth,
then combines visibility weights. The plane correction is one-sided toward
light, as in UE's PCSS, and its projected slope is bounded instead of switching
off at an arbitrary world-space cosine. This avoids the false curved-surface
occlusion caused by a negative plane correction. Sampling at exact texel centers
uses ordinary comparison sampling on both WebGPU and GLES; it needs no mixed
raw/comparison depth binding.

Native PCF3 and PCF5 change sample density within the same authored
`shadowRadius`; increasing quality no longer silently widens contact blur.
PCF1 retains one bilinear footprint. PCFSoft retains its compact weighted grid.
PCSS quality changes blocker/filter sample counts while angular radius and the
penumbra ceiling own softness. Explicit constant-bias cameras preserve the
Three adapter's original kernels. Where the existing raw-depth
capability is available, native point comparisons load one depth per texel
instead of issuing a bilinear hardware comparison at every texel center.
The caster budget is `min(0.1, (0.5 + 2 * min(tan(theta), 2.875)) * worldTexel / depthSpan)`.
Its slope reaches the 6.25-texel cap only at grazing incidence. Saturating at
45 degrees erased the existing 5 cm blocker at 1024 resolution; intermediate
angles now retain proportionate separation, while the grazing cap and authored
receiver-overlap compensation remain shared. The same unchanged centimeter
contact gates cover 1024/2048 maps and three camera positions. The
comparison-sampler fallback retains identical coverage on other backends. The
four reads and plane references are expanded together to avoid nested fragment
loops. On one M4 Pro Metal replay at 1280x720 with identical HDR output, a 512
shadow map and 40 alternating samples, main-pass median was 1.51 ms versus
1.18 ms for the old filter control (the first corrected implementation was
2.42 ms). This is a bounded GPU cost comparison, not an application FPS result.

At a fixed camera range and map size, reducing split lambda gives the near
cascade more coverage and larger texels. Keep coverage, map size, filter radius
and exposure fixed when comparing bias changes. The contact and curved-receiver
regressions use real HDR on/off comparisons with SSAO and contact shadows disabled.

Automatic orthographic CSM uses near-plane pancaking, as UE's traditional
whole-scene directional shadows do. Source admission, CPU recording and GPU
culling disable only the Reverse-Z near plane; the caster VS clamps depth to
`min(z, w)` while preserving x/y coverage. The far and four side planes remain
active. This keeps a blocker upstream of the finite depth fit from disappearing
before it can cast into the receiver slice. Standard (including skinning and
displacement) and Unlit share `forgeax_shadow::surface::projectShadowPosition`.
Point and spot perspective projections, and explicit `shadowProjection: matrix`
projections, retain normal clipping. The latter also preserves the Three adapter's
explicit shadow-camera contract. Clamp policy is carried in the existing caster
header. The VS applies its bounded bias after near clamping; receiver filtering
uses the same budget authority.

These are finite raster approximations. A local plane does not reconstruct
arbitrary neighboring curvature or height changes. Real curved and continuous
fold controls retain failures at the original 2/255 threshold, including the
default PCF3 profile. An attempted full-radius receiver bound with added caster
slope improved some self-shadow controls but failed existing 8 cm/20 degree
near-caster and centimeter contact gates; that product experiment was withdrawn.
The reports and captures preserve both outcomes. This foundation provides the
Standard shadow path but does not establish complete curved-terrain shadow quality.
Cascade projections include their incoming blend band, and PCSS depth spans
match the actual projection, including toward-light caster reach. The normal
position offset follows the approach in
[Three.js shadowmap_vertex](https://github.com/mrdoob/three.js/blob/e45cbf7ff66df079cfa39d9699ccb42729934be1/src/renderers/shaders/ShaderChunk/shadowmap_vertex.glsl.js).
The real-render regression is
[`shadow-contact.fixture.ts`](../runtime/src/__tests__/shadow-contact.fixture.ts);
[`shadow-receiver-plane.dawn.test.ts`](../runtime/src/__tests__/shadow-receiver-plane.dawn.test.ts)
keeps PCF5 contact shadows in coarse cascades.

#### Terrain directional PCF families

> [!WARNING]
> The candidate Terrain repair is implemented but its real GPU, picture and performance acceptance is pending. The curved/folded failure evidence above remains authoritative until those same gates pass.

A Terrain root is a finite opaque height surface without holes or boundary walls. Its ordinary shadow pass admits both faces. Directional PCF receivers whose original outward triangle faces the light use a separate cascade family containing that root's back faces and every other ordinary caster; all other receivers and PCSS use the ordinary family. Forward chooses from unquantized primitive Ng. Deferred makes the same choice in its GBuffer writer and carries the physical layer base in the receiver-geometry high eight bits; the low 24-bit normal remains available for bias.

The typed graph derives families from World plus entity identity, including different entities reusing one asset, before view culling. For C cascades and R roots it admits C(1+R) layers against the device and eight-bit carrier limits. Changing roots, cascades or map resolution prevents a failed candidate from falling back to an incompatible accepted graph. Root families copy the complete current GPU-only static layer and then add the role-specific dynamic, CPU and feature casters; their scheduling follows that static producer on abort/retry. They never copy the composed ordinary depth or retain only partial dirty rectangles.

The detailed proof, finite-edge semantics, cost estimate and required falsifiers are in the repair contract. The Standard WGSL helper `evalDirectionalShadowFactor(normal, worldPos, viewZ, layerBase)` requires the physical base; ordinary custom receivers pass `0u`. Root-family routing remains renderer-owned rather than an author-controlled material option.

#### Screen-space contact shadows

Cascade texels are centimeters to decimeters wide, so they cannot resolve the
occlusion where small geometry (grass blades, pebbles, feet) meets a surface.
`contactShadowLength` adds a short screen-space ray march toward the sun that
recovers this detail:

```ts
world.spawn({ component: DirectionalLight, data: {
  direction: [0.3, -0.6, 0.2],
  contactShadowLength: 0.25, // meters; 0 (default) disables the march
} });
```

| Author field | Valid values / units | Default | Effective meaning |
|:--|:--|:--|:--|
| Render profile `contactShadows` | Boolean | `true` | Allows lights to request the effect. `false` disables contact shadows across the renderer. |
| Directional light `contactShadowLength` | Meters, finite `>= 0` | `0` | World length of the depth-buffer march toward the light |

Set `settings.rendering.contactShadows` to `false` to disable the effect at
configuration time. The renderer keeps each light's authored length when the
profile switches off, so re-enabling it restores the light's setting.

- It runs inline in the Deferred Standard lighting pass. It adds no pass,
  render target, bind group or pipeline, and the frame topology is identical
  with the field on or off. The value travels in the View UBO lane
  `directionalShadowFilter.w`; `0` takes a uniform early-out.
- Forward derives a geometric normal from depth. Admitted screen projection
  multiplies cascaded and contact visibility in R. Full-resolution SSAO
  shares the reconstruction and writes A in the same draw. Standalone
  screen effects use the same depth reconstruction on other Forward views.
  The Base Pass applies the directional shadow to direct sunlight and AO
  to indirect lighting.
- It is independent of `castShadow`. It multiplies the directional shadow
  factor, so it can supplement cascades or stand alone for a cheap sun
  occlusion term. Deferred pixels already in full cascade shadow skip the march.
- Cost is bounded: 3–8 depth taps, about one per 4 px of the ray's projected
  length. Rays shorter than 1.5 px and back-facing pixels do no work.
- Noise uses interleaved gradient noise. It rotates per frame only when TAA
  accumulates, and stays static otherwise.
- The march only sees on-screen depth. Occluders outside the view or hidden
  behind nearer geometry cast no contact shadow. Keep the length short
  (typically `0.1`–`0.5` m); the cascades remain the long-range owner.
- `validateDirectionalLightData` returns `shadow-invalid-config` with
  `detail.field === 'contactShadowLength'` for negative or non-finite values.

The real-render regression and RHI Debug replay evidence is
[`contact-shadow.fixture.ts`](../runtime/src/__tests__/contact-shadow.fixture.ts).

#### Capsule character shadows

The Deferred prepare pass defines the complete capsule and tile buffers, clearing
unused tails even when the feature is disabled. RHI captures therefore require no
previous contents for these graph-declared storage inputs.

Skinned characters are the most expensive directional shadow casters: every
cascade re-rasterizes their deforming mesh every frame, and the dynamic layer
can never be cached. Tag a skinned entity with `CapsuleShadow` to cast its
directional shadow from the skeleton's shadow capsules instead, following
Unreal Engine's capsule shadows:

```ts
world.spawn(
  { component: MeshFilter, data: { assetHandle: mesh } },
  { component: MeshRenderer, data: { materials: [material] } },
  { component: Skin, data: { skeleton, joints } },
  { component: CapsuleShadow, data: {} },
);
```

- The capsules are `SkeletonAsset.shadowCapsules`: bind-space segments with
  a radius, each bound to one joint. glTF and FBX import fit them for every
  skeleton (`fitShadowCapsules` in `@forgeax/engine-skinning`); procedural
  skeletons author them directly. Loaders reject malformed sets and more than
  `MAX_SHADOW_CAPSULES_PER_SKELETON` capsules.
- Admission needs a capsule consumer in Forward or Deferred, a `castShadow` DirectionalLight, a
  ShadowCaster pass on the material, and capsules on the skeleton. An
  admitted entity leaves every directional cascade; spot and point shadows
  still rasterize its mesh. A non-admitted entity keeps its cascade shadow.
- Extraction poses capsules with `jointWorld x inverseBind`. Preparation
  sorts them closest-first, keeps at most 1024 per view,
  and bins each light-swept bound into 16 px tiles (at most 32 per tile). The
  consumer evaluates only its tile's capsules: the shared cone-versus-sphere
  kernel toward the sun with a soft end fade.
- The cone half-angle is five times the PCSS `shadowAngularRadius`, clamped
  to [1 deg, 30 deg], so PCSS lights give matching softness. Capsule shadows
  are soft, blob-like body occlusion: they do not reproduce fingers, clothing,
  or other silhouette detail, and they self-shadow only through the capsules.

| Consumer | Transport and composition |
|:--|:--|
| Deferred | Existing capsule/tile storage buffers, evaluated inside lighting. |
| Forward, including WebGL2 | Bounded RGBA32F capsule and RGBA32UI tile textures feed a fragment pass. Capsule and contact visibility share the existing Forward screen-data channel; material sampler count is unchanged. A directional-only capsule scene requests that transport even without local lights. |
| Auxiliary cube/probe capture | Retains mesh cascades while its graph has no capsule surface consumer. |

Forward applies the combined visibility only to shadow-receiving directional
lighting; ambient and emissive terms retain their ordinary evaluation. Missing
cooked consumers keep mesh cascades. A failed graph switch cannot retain a graph
whose capsule consumer disagrees with the prepared caster policy.

After `draw`, `renderer.inspect().capsuleShadow` is `undefined` without any
tagged entity. Otherwise it reports `requested`, `admitted`, `capsuleCount`,
`droppedCapsules` (past the per-frame budget), `tileCount`, `tileOverflow`,
and `fallbacks` counted by `forward-path | not-skinned | no-shadow-capsules |
no-shadow-caster-pass | no-directional-shadow`.

The real-render regression and RHI Debug tile-table evidence is
[`capsule-shadow.fixture.ts`](../runtime/src/__tests__/capsule-shadow.fixture.ts).

After `draw`, read the single `renderer.inspect().directionalShadow` projection.
It is JSON-safe and bounded: `requested` is author intent, `effective` is the
admitted profile, `status` is `accepted | fallback | rejected`, and
`fallbackReason` explains `rhi-null-structural` or `candidate-failed`. The legacy
`webgl2-unsupported` wire label remains readable but is no longer emitted for PCSS. `lastKnownGood` identifies retained output and
`pixelEvidence` distinguishes real pixel evidence from `not-available`.
`cascadeCount`, `mapSize`, `shadowMapBytes`, `writerPasses`, `blockerTaps`,
`filterTapUpperBound`, `seamTapUpperBound`, `deviceGeneration`, and
`graphGeneration` are inspection facts, not additional author controls.

A queue-accepted preparation-only submission, such as an unfinished IBL projection,
records no scene or shadow work. Its settlement reports `sceneSubmitted: false`
and no current shadow pixel evidence, without inventing a shadow candidate
error. Rejected submissions, recording failures and invalid light configuration
retain their directional-shadow errors.

`renderer.inspect().shadowRaster` reports the last submitted frame's shadow
raster work across directional, point, and spot views. `passCount` counts the
views that re-rastered and `drawCount` sums their draw commands. Each
`views[]` row carries its `identity`, `cache: 'hit' | 'miss'`, and `drawCount`;
a miss also carries the closed `ShadowViewInvalidationReason` (source in
[`inspection-types.ts`](src/inspection-types.ts)). A steady static scene reports
`passCount: 0`; a persistent miss names the input that keeps changing.
Each row also exposes `statistics`: committed decision, hit, rebuild and draw
counts plus counts by invalidation reason. These totals begin when the view
enters the active roster and retire when it leaves. Failed submissions do not
advance them, and a previously returned inspection remains immutable and
structured-cloneable. Native source identities used for revision admission stay
private. Automatic final shadow maps refresh on graph membership changes,
including removed feature casters; static layers keep their pool-proven cache,
and manual frozen maps retain their submitted depth. Spot map allocation and
raster viewport share the same admitted size, independent of directional maps.
`shadowMapBytes` counts the resident shadow array even when the graph imports it.

Without a spot shadow, the graph supplies an initialized 1×1 depth array with
the same four-layer binding shape. A nonzero spot-shadow count keeps the authored
map resolution. Light count belongs to graph identity, so entering or leaving
this state rebuilds and initializes the matching target.
Spot lights beyond the four-tile shadow budget retain direct illumination.
Their unallocated tiles do not hold `FrameReceipt.presentation` pending;
allocated shadow tiles retain the ordinary pipeline and resource readiness gates.

Shadow views stay cached under ordinary motion:

- Directional cascades fit a bounding sphere snapped to whole shadow pages.
  The last submitted matrix remains reusable across page boundaries while the
  receiver sphere, upstream caster reach, receiver normal bias, filter footprint
  and raster guard fit its existing coverage. Coverage loss, light-basis or
  projection-scale changes refit immediately; map resolution and extent retain
  their authored policy. Every shadow consumer uses the accepted projection.
- A retained view re-rasters only when a caster whose drawn content, view
  membership, or selected LOD level changed touches the retained frustum, judged
  by every world bound the caster occupied since the view last rastered. Any
  other change (an out-of-view move, add, remove, or class flip) adopts the
  new plan and stays a hit. A caster without a conservative bound
  misses every view; a mesh content change uses its affected caster bounds.
- An unchanged source sync still flushes committed temporal primitive flags.
  It uses the retained projection's bounds and instance-row resolvers, so this
  metadata upload proves an empty caster-change set and preserves static classes.
  Real source changes and resync retain their normal shadow invalidation.
- A light view with a matrix selects caster LOD per instance (each `Instances`
  row from its own composed matrix) by the caster's footprint in
  that light projection (`lodViewCameraFromMatrix`), never coarser than
  `SHADOW_LOD_COARSEST` (LOD1), so a wide cascade cannot drop a caster to a
  proxy that no longer matches its lit silhouette. The GPU cull applies the cap
  through the view's clamp-flagged `LodViewConstants` row. The selection
  depends on caster pose, mesh and light matrix only, so main-camera motion
  never invalidates a retained layer and needs no CPU LOD mirror. LOD1 is a
  conservative cap: for every main level it is no coarser than the former
  `mainLevel + 1` bound. Far casters can therefore use finer geometry than
  before; record their GPU work separately from the removed CPU projection.
- A light uses one depth layer by default. Its caster-channel selection includes visible
  and off-camera casters on the light's layers. Opting into a static shadow layer
  admits explicitly declared `Mobility` static rigid casters. Skin, morph, instance
  and feature-produced vertex streams use the dynamic layer. A depth-relevant
  source edit demotes a previously declared caster immediately. A new mobility
  declaration or slot generation admits it again. Time spent stationary never
  changes its class. A journal gap demotes surviving casters whose history cannot
  be proved. Preparation projects the touched membership pages without advancing
  the submitted classification. Disabling the layered path releases its slot data.
  Inspection counts actual population and class changes. The existing
  `shadowCasterPendingPromotions` field is always zero.
- Each layer draws per-batch subsets of the fixed source's member roots. A
  frame re-judges only slots whose class or caster-channel membership changed
  and the member paths of edited batches; a batch absent from the source keeps
  its subset dormant, so toggling a shadow Pass walks no members. Channel masks
  keep one membership per mask, patched from the scene journal. A GPU view
  holds its subset encodings in the shared scene input until its next accepted
  topology, so a successor re-encodes only changed paths. View preparation
  counters report `layerSlotVisits`, `layerBatchSelections` and
  `layerBatchPatches` (subsets holding a changed slot). Each view keeps a
  `layer: 'static'` companion identity for its declared static casters. The final view
  copies the static layer and re-rasters only dynamic casters;
  `static-layer-changed` marks a final miss caused by its static layer. A view
  whose selected task draws skinned casters redraws as `skin-task-demand`;
  joint edits broadcast nothing to other views. A change to
  camera clipping with `clipShadows` invalidates every view. The static
  layer doubles shadow depth memory for directional, spot, and point maps.
- A static-layer miss caused only by changed content or membership, with
  an unchanged light matrix, target and graph, re-rasters only the dirty
  regions: every box the changed casters occupied since the retained revision
  projects through the light matrix into at most four merged rects, and each is
  scissored, depth-cleared and redrawn over the retained layer (`loadOp:
  'load'`). The raster row reports `dirtyRectCount`; more than four rects,
  over half of the map, an unproven box, a new matrix or a graph recompile
  fall back to a full clear-and-redraw.
- Orthographic (directional) views skip casters whose world extent across the
  shadow map is below one texel in every layer. Static/dynamic classification
  changes caching, never this visibility threshold. The view row reports `minCasterDiameter` in the pool inspection and the
  raster row reports `texelCulled`, read back after each submit that re-culled
  the view (Skin-task-only re-culls reuse the last count), so a retained layer
  keeps the count of the cull that produced it. Perspective views never
  texel-cull. Shadow observation decodes only the submitted batch cull counters
  through the same map and resource-generation checks as complete LOD
  observation; it does not reconstruct visible members or Surface records.

If author validation returns `error.code === 'shadow-invalid-config'`, do not
parse `error.message`. Read `error.expected`, `error.hint`,
`error.detail.field`, `error.detail.actual`, `error.detail.bound`, and
`error.detail.reason`; repair the named `DirectionalLight` field and retry the
same request. For a rejected candidate, retain `lastKnownGood` from inspection,
repair or rebuild the named producer, then call the existing `renderer.recover()`
boundary and retry. WebGL2 admits the original Medium/High PCSS blocker search,
world-scale penumbra and filter taps. Its cooked no-storage variant uses raw depth
for both blocker reads and four bilinearly weighted shader comparisons per logical
filter tap, avoiding incompatible raw/comparison sampler interpretations of the
same GLES depth binding. Reverse-Z comparison, receiver bias and cascade/tile
clamps stay shared with native. Native storage variants retain hardware comparison
sampling. Tap inspection counts logical comparisons, not the four scalar depth
loads inside a portable comparison. RhiNull reports `rhi-null-structural` only and
provides no PCSS pixel evidence.
Missing or `not-run` Browser/Dawn/PNG/timing evidence remains missing or
`not-run`, never a pass. The authoritative labels and validation remain in
[`directional-light.ts`](src/components/directional-light.ts) and
[`light-helpers.ts`](src/components/light-helpers.ts); this section is an AI
index path, not a second schema.

```ts
import {
  ANTIALIAS_TAA,
  Atmosphere,
  BLOOM_DISABLED,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera,
  Fog,
  type FramePlan,
  type Renderer,
} from '@forgeax/engine-render';

void ANTIALIAS_TAA;
void Atmosphere;
void Camera;
void Fog;
declare const renderer: Renderer;
declare const plan: FramePlan;
void renderer.inspect();
void plan;
```

Environment selection is a closed `none | image | atmosphere` fact. Multiple
environment owners or multiple fog owners return structured errors with a
code-specific `detail`; they do not create a second registry or silently pick
the first entity. Frame facts contain IDs, revisions, and POD values only, not
textures, buffers, devices, or other live GPU objects.

An Atmosphere also requires exactly one `DirectionalLight` sun. A direct render
extraction with no sun routes `SunCardinalityError` through the World-owned
error boundary (`console.error` with the structured error) before extraction
throws; that internal route is deliberately separate from `app.onError`.
`app.onError` receives errors returned by the App frame loop and renderer event
stream. Inspect `error.code` and `error.detail.value`, repair the owning World,
then retry the same extraction or the next frame. For zero suns, spawn one
`DirectionalLight`; for multiple suns, remove the extras so the Atmosphere has
one owner. The renderer does not manufacture a fallback sun or retain a
partially selected environment.

The Standard graph evaluates a spherical atmosphere in linear HDR. Authoring uses
metres and inverse metres; shaders convert once to kilometres. The Atmosphere
Transform is the ground reference point, with the planet centre one radius below
it on world -Y. Rayleigh and Mie density are exponential; the absorption layer is
a tent profile. `DirectionalLight.intensity` is outer-space illuminance in lux.
The same medium attenuates direct solar lighting, the visible disc and finite
camera-to-surface paths. Geometry and cloud visibility affect single scattering;
the multiple-scattering closure remains a low-frequency spherical approximation.
Background rays below the horizon accumulate air scattering up to the planet
intersection. `groundAlbedo` contributes reflected sunlight to multiple scattering;
the display background does not draw a ground surface. Author a mesh for visible
terrain and use `Fog` only when an additional height medium is intended. This
matches Unreal's `Ground = false` display integration while retaining ground bounce
in the multiple-scattering producer. The sky cube uses the same optical transport;
ForgeaX has no separate Unreal-style SkyLight solid-color lower-hemisphere override.

### Atmosphere and aerial perspective

For a surface radiance `C`, the camera receives `T * C + L`. Both `T` and `L`
are RGB; a scalar extinction approximation was rejected by the fixed-exposure
colour error gate. Sky and finite-depth surfaces use one transport kernel.
Far objects retain physically appropriate silhouettes instead of being forced
to match a fixed sky colour. Ordinary outdoor haze needs no additional `Fog`.

| Author input | Default | Meaning |
|:--|:--|:--|
| `planetRadius`, `atmosphereHeight` | 6,360,000 m; 60,000 m | Spherical bounds |
| `rayleighScattering`, `rayleighScaleHeight` | (5.802, 13.558, 33.100)e-6 /m; 8,000 m | Molecular scattering and density |
| `mieScattering`, `mieAbsorption`, `mieScaleHeight` | 3.996e-6 /m; 0.444e-6 /m; 1,200 m | Aerosol scattering, absorption and density |
| `mieAnisotropy` | 0.8 | Henyey-Greenstein phase asymmetry |
| `absorption`, `absorptionPeakHeight`, `absorptionHalfWidth` | (0.650, 1.881, 0.085)e-6 /m; 25,000 m; 15,000 m | Ozone-like absorption |
| `groundAlbedo`, `multipleScattering` | RGB 0.4; 1 | Ground bounce and high-order scattering scale |
| `sunAngularRadius` | 0.004675 rad | Disc radius; zero hides the disc. Disc radiance is the sun illuminance over the disc solid angle, capped at 100 × the sun colour (the default disc would otherwise be about 14,500 ×) |
| `aerialPerspectiveStart`, `aerialPerspectiveDistanceScale` | 0 m; 1 | Skipped prefix and optical-distance scale |

The component schema and extraction validation own supported ranges. Removed
empirical turbidity, colour-power and halo controls have no compatibility path.
Use fixed manual exposure and disable Bloom for comparisons; for the 100,000-lux
Earth fixture, exposure is 1/5,000 with ACES Filmic output.

| GPU result | Shape | Update dependency |
|:--|:--|:--|
| Transmittance | 256 x 64 RGBA16F | Medium geometry and density |
| Multiple scattering | 32 x 32 RGBA16F | Medium and ground albedo |
| Sky View | 192 x 208 RGBA16F | Observer, sun and local visibility |
| Aerial perspective | Native: two 32-cubed RGBA16F volumes; no-storage Forward: 32-cubed packed RGB transport in the Cluster texture | View, sun and local visibility |
| Distant sky illumination | 1 x 1 RGBA16F | Atmosphere and sun; fixed ground reference |

Radiance LUTs store unit-white-sun transport and consumers multiply the frozen
solar colour and illuminance once. This keeps 100,000-lux lighting within RGBA16F
range without clamping radiance. Cloud depth intermediates store kilometres;
cloud transmittance remains separate from presentation alpha.

AP uses quadratic distance slices with a view-derived range capped at 96 km.
The last stored centre transitions to direct integration at the finite endpoint;
out-of-range, orthographic and space-view paths use the same integrator.
The production step budget is 64. Independent 512-step comparisons measure
sampling error separately from the high-order scattering approximation.

The sky cube is an environment capture output, not the display sky authority.
An explicit asset-free Skylight consumes its irradiance and prefiltered radiance;
no Skylight means no global ambient contribution. The Skylight Transform selects
its capture position, defaulting to the atmosphere ground reference plus 1 m.
The solar disc is excluded from IBL. Captures retain their atmosphere generation
and solar snapshot until the scheduled faces and filtering finish. Environment
versions retire after GPU completion and the last capture lease; disabling the
source releases its owner lease. Each camera owns its Sky/AP resources while
medium tables are shared by the Renderer. All work uses its outer submission.

`Atmosphere.backgroundOnly: true` explicitly selects a physical **display
background** on WebGPU and WebGL2. It uses the same optical parameters, sun,
transmittance, multiple scattering and Sky View kernels through raster LUT passes.
It requires renderable/filterable RGBA16F, without compute, storage textures, 3D
sampling or the full material binding extension. Background precedes geometry;
a Skylight without an equirect also receives the physical sky through the existing
cube, irradiance and roughness filtering. Without a Skylight, those producers do
no GPU work. Atmospheric surface solar attenuation and aerial perspective stay
disabled.

| Mode | Sky and solar disc | Aerial perspective / surface solar attenuation | Automatic sky IBL and environment captures |
|:--|:--|:--|:--|
| Default (`backgroundOnly: false`) | Physical sky | Enabled | Enabled on capable devices |
| `backgroundOnly: true` | Physical display sky, dynamic sun and observer | Disabled explicitly | Supplied through Skylight; auxiliary cube, planar and environment captures still require full Atmosphere |

```ts
world.spawn({ component: DirectionalLight,
  data: { direction: [0, -0.6, 0.8], intensity: 100000 } }).unwrap();
world.spawn({ component: Atmosphere, data: { backgroundOnly: true } }).unwrap();
// Camera: exposure 1 / 5000, ACES Filmic; one unit is one metre.
```

The background mode is opt-in on every backend; full Atmosphere never silently
downgrades to it. It shares the Renderer medium-generation and completion-fenced
retirement owner. Sun and camera updates rebuild the dependent Sky View, while
unchanged medium tables are reused. Resize and host-injected device-loss recovery
retain real completed-frame and pixel controls. The injected signal exercises
recovery on replacement GPU devices; it does not claim an operating-system or
driver reset.

`atmosphere-background.browser.test.ts` covers both actual backends, an unchanged
Unlit foreground, sixty completed frames, sun/observer changes, resize, recovery
and disable/restore. `atmosphere-tables.browser.test.ts` compares every LUT channel
across WebGPU compute, WebGPU raster and actual WebGL2 raster, including an
independent vertical Beer-law integral. Native Atmosphere optics, ray, transport
and 512-step quality tests retain their original assertions.

Default full Atmosphere has two GPU execution paths with the same transport
kernel and 64-step integration budget:

| Device path | Requirements | Material transport |
|:--|:--|:--|
| Native storage layout | Compute, filterable/storage RGBA16F, 3D sampling and 32 sampled textures | Ordinary LUTs and two 3D AP volumes |
| No-storage Forward, including WebGL2 | Renderable/filterable RGBA16F, 16 sampled textures and a 1024-wide integer Cluster texture | Fragment LUT production and a GPU-owned 50-row Cluster footer; manual bilinear/trilinear reads |

On storage-capable devices, physical sky generation is admitted separately from
the 32-sampler Standard material extension. When compute, storage buffers and
textures, renderable RGBA16F, 32-wide 3D textures and 16 sampled textures are
available, the Renderer retains physical sky and Skylight response with reduced
Standard variants. Those variants omit per-material aerial perspective and
surface solar attenuation. Full Standard material atmosphere still requires 32
sampled textures.

The footer packs the same medium tables, distant sky and RGB AP without adding
another material texture binding. Its logical allocation is 819,200 bytes,
294,912 bytes more than the two native AP volumes; these are resource descriptor
bytes, not measured VRAM. Disabled full Atmosphere allocates no footer. Accepted
submissions publish cached contents; unchanged frames do not regenerate tables.
The backend continues reporting compute, storage and timestamp capabilities
accurately. `backgroundOnly` remains an explicit authoring choice.

`atmosphere-full-webgl2.browser.test.ts` exercises real WebGPU and WebGL2 paths:
opaque and blended AP, Sprite transport, direct solar lighting, Fog/AO coexistence,
medium/sun/camera edits, resize, pinned six-face cube and planar HDR captures,
steady-state RHI Debug work, and real WebGL context loss followed by sixty completed
recovered frames. Desktop pixel evidence does not qualify mobile hardware or FPS.

Missing capabilities return structured unavailable; there is no silent old-sky
fallback. Full Atmosphere accepts single-sample scene depth; choose TAA, FXAA or
no AA. GPU observations name the `atmosphere-*` passes and report unavailable
timestamps explicitly. Existing cooked materials must be recooked to include the
updated shader closure; runtime consumers do not cook shaders.
The source lifecycle inspection and graph resource accounting describe different
owners: a source revision is not a claim that its GPU cube was submitted.

The reusable [Wave 1 recipe](../../scripts/dev-verify/wave1-rendering/README.md)
shows the public scene inputs and associated acceptance gates.

## Adaptive dynamic resolution

Add `DynamicResolution` to the active TAA or TSR camera. Renderer consumes completed
GPU timestamps and changes Standard's internal scene extent; the canvas, TAA
history, output, overlays, and observation images retain their output dimensions.
No App frame clock or World component is rewritten.
Volumetric fog derives its froxel grid, resolve and graph-owned history from this same
internal extent. Its authored tile size, slice depth and light/medium inputs stay fixed;
temporal upscaling does not make scene-domain fog run at the larger output extent.

```ts
import { ANTIALIAS_TAA, Camera, DynamicResolution } from '@forgeax/engine/render';

world.set(camera, Camera, { antialias: ANTIALIAS_TAA }).unwrap();
world.addComponent(camera, {
  component: DynamicResolution,
  data: { targetGpuMs: 16.67, minScale: 0.67, maxScale: 1 },
}).unwrap();
const resolution = renderer.inspect().dynamicResolution;
```

| Field | Default | Contract |
|:--|:--|:--|
| `targetGpuMs` | `16.67` | Positive finite GPU frame budget in milliseconds. |
| `minScale` | `0.67` | Minimum scale in `[0.5, 1]`, no greater than `maxScale`. |
| `maxScale` | `1` | Maximum scale in `[0.5, 1]`; equal bounds select fixed TAAU. |

The controller starts at `maxScale`, smooths completed frame intervals with an
EMA (weight 0.25), and evaluates every eight valid samples. The decision uses
the larger of that EMA and the midpoint between the window's minimum and
second-largest interval. This ignores one isolated high outlier and symmetric
near-budget noise, while retaining repeated expensive frames even when the
window ends cheaply. If a majority of that window misses the 105% bound, its
second-largest interval also contributes: a skewed high-cost cycle cannot appear feasible merely because
the window ends cheaply. Balanced noise and one isolated high outlier retain
their existing behavior. The window stores three extrema and one overrun count;
feedback retains its single query owner. It holds within
85–105% of the budget. Outside that band, a pixel-area estimate aims at 95% of
the budget. Before quantization, one decision limits the downward change to 1/16
or the upward change to 1/32 for ordinary pixel-area decisions. The result rounds to 1/32 steps within the authored
bounds, with 8-pixel internal-axis
alignment inherited from fixed TAAU. Very small surfaces retain their native
extent. Alignment may place the physical axis slightly below the nominal scale.
A quality increase is a measured headroom probe. If it exceeds the budget, the
controller returns to the preceding feasible scale and avoids repeating that
probe until filtered work at an unchanged held scale becomes at least 15%
cheaper than its baseline. That baseline starts at the least expensive sample
in the feasible eight-sample window and can only decrease while rollback work
settles, so a settling resize tail is not new workload headroom.
One budget-fitting window does not discard the probe: delayed overload still
returns to its preceding feasible scale.
Overloaded rollback samples lower the held boundary: a preceding extent that
also exceeds the budget is no longer feasible. Any subsequent extent change, including rejection of a quality probe,
clears the cost baseline;
the first completed window at that extent establishes it before recovery can
unlock the boundary. Lower-scale savings alone are not workload headroom. This
prevents repeated crossings of a nonlinear GPU cost boundary without retaining
a parallel timing history. A probe whose eight-sample minimum still rises by
more than 15% waits for another complete window before increasing quality again.

An increase in the authored GPU budget requests the same bounded maximum-quality
trial after eight fresh samples. It clears the old budget boundary, but the new
budget still owns acceptance or rollback. This prevents settling guards from
delaying explicitly requested quality recovery.

A decrease in the successfully submitted camera-visible candidate count is a
workload-change hint. It comes from the existing extraction culling facts, not
residency row length: GPU-owned culled candidates remain in the residency plan. Below `maxScale`, it invalidates old feedback and measures
eight complete GPU samples at the held extent before one `maxScale` trial. GPU
cost accepts that trial or returns to the saved extent; an unchanged roster does
not repeat a rejected trial. This maximum-quality recheck is distinct from the
ordinary bounded pixel-area steps. A sparse reduced view can be more expensive
than native, so row count never substitutes for timing or estimates cost. Fixed
bounds and unavailable timestamps cannot enter the trial; a failed submission
cannot publish the hint.

| Inspection status | Meaning |
|:--|:--|
| `fixed` | Equal authored bounds; DRS allocates no timing queries. |
| `warming` | Waiting for enough valid completed samples; a missing or failed sample is never headroom. |
| `adaptive` | Valid GPU feedback is active. `gpuMs` is the filtered interval, absent immediately after a scale change. |
| `unavailable` | The device lacks a trustworthy timestamp capability; rendering stays at `maxScale`. |

`extent` is the last successfully submitted extent, absent before the first
submit. Inspect `temporalTarget.descriptor` for the actual internal temporal
attachment and `temporal.coverage` for output history dimensions. Graph replacement
and history retirement retain their existing submit/fence ownership. A failed
submission cannot publish the candidate extent or contribute a timing sample.
Rejected TAA history outputs the current sample and zero stability directly,
preserving HDR rounding and temporal metadata while skipping unused history
neighborhood and clipping work.

### TAA flickering temporal analysis

`Camera.taaFlickering` (default `1`, on; `0` disables) ports Unreal TSR's
flickering temporal analysis (`TSRShadingAnalysis.ush`, cvars
`r.TSR.ShadingRejection.Flickering.*`) into `taa-resolve.wgsl`. A 2-frame
oscillation that the clip box would otherwise chase (thin specular, Moire) is
detected from the luma history and the luma clip range is widened by the
measured error (UE `StableFilteredBox`) so the history is held stable. Chroma
is not widened. Pixels with reactive coverage, or whose screen velocity exceeds
the parallax limit, count as moving: they keep updating normally and reset the
analysis, so camera motion disables it.

UE defaults used: period 2, frame-rate cap 60 Hz with AdjustToFrameRate,
max parallax velocity 10 px at 1080p, min blend 0.05, 0.95 per-frame decay.
Departures from UE: single pass (no 3x3 dilation, no median/MaxRMinG filters),
nearest history fetch, no thin-geometry relaxation, no exposure scale.

Cost: one extra `rgba8unorm` ping-pong history (luma, gradient, total
variation, count), 8 B/px; TAA history is now 42 B/px (1200x826:
+7,929,600 B, 41,630,400 B total). It is allocated whenever TAA is active.

At most one DRS readback is pending. Device generation, camera/World switch,
resize, removal, detach and recovery invalidate old feedback. Budget/range edits
clear filtered samples and clamp the current scale. DRS reuses requested GPU pass
or frame timing; it never overwrites producer timestamp writes, accepts partial
pass timing, or sums pass costs as frame latency. Without an existing timing
owner it captures the first-to-last raster/compute interval of the submitted graph.
The controller never waits for GPU readback on the draw path.

> [!NOTE]
> Renderer admits `timestamp-query` when the adapter supports it so a camera can
> enable DRS after startup. Admission alone allocates no query resources. GPU
> timestamp quantization, unsupported adapters, partial captures and non-pixel
> workloads can limit adaptation. CPU stalls alone do not trigger downscaling.
> DRS is a bounded quality adjustment, not a guarantee of meeting every budget.

Remove the component to restore native TAA. `antialias` must remain `taa` while
DRS is present; validation reports `dynamic-resolution-requires-taa` otherwise.
The Browser and Dawn `adaptive-drs` fixtures exercise late enable, overload,
headroom recovery and removal, preserving real RHI Debug tapes, output pixels,
fresh-device replay comparisons and a missing-output-draw falsifier.

### Three.js reference

Compared against Three.js commit
[`b745e6c`](https://github.com/mrdoob/three.js/tree/b745e6cb7b098e4b56bb9a3dbb1ab0b480f35aa2):

| Three.js source | Applied boundary |
|:--|:--|
| [`PassNode.setResolutionScale`](https://github.com/mrdoob/three.js/blob/b745e6cb7b098e4b56bb9a3dbb1ab0b480f35aa2/src/nodes/display/PassNode.js) | Scale internal scene attachments independently of the drawing buffer. |
| [`TAAUNode`](https://github.com/mrdoob/three.js/blob/b745e6cb7b098e4b56bb9a3dbb1ab0b480f35aa2/examples/jsm/tsl/display/TAAUNode.js) | Keep resolve/history at output size across internal scale changes. |
| [`WebGPUTimestampQueryPool`](https://github.com/mrdoob/three.js/blob/b745e6cb7b098e4b56bb9a3dbb1ab0b480f35aa2/src/renderers/webgpu/utils/WebGPUTimestampQueryPool.js) | Resolve GPU timestamps asynchronously with bounded pending readback. |

These sources supply scaling, reconstruction and timing primitives. The automatic
budget controller, smoothing thresholds and scale-step policy above are ForgeAX
choices. Existing ForgeAX TAAU retains its reconstruction and 8-pixel alignment;
Three.js floors each scaled axis. The GPU regression checks output-sized history
on every completed transition frame and verifies the actual TAAU texture bindings
in the captured RHI work.

### Shared Standard temporal raster

Deferred GBuffer can publish the existing `temporal-v1` target beside its material
facts when the device admits seven attachments and 40 bytes per sample.
The geometric receiver normal remains the sixth attachment. With visible-surface
demand, its seventh attachment stays in place; merged temporal uses the eighth
attachment and requires 56 bytes per sample.
Insufficient capacity retains the real independent temporal raster. Forward-only
surfaces fill their own temporal pixels while loading the merged target.
A loaded supplement is skipped only when both CPU material selection and the GPU
projection have no eligible work. `RenderPipelineGpuDrivenProjection.hasWork`
reads the live batches through the encoder's same family/temporal predicate; a
false result proves no indirect draw, while true may still be culled by the view.
The independent clear producer always runs, including an empty scene.

Both producers share motion validity, log view depth and the alpha-hash reactive
policy. Vertex-stage clip differences preserve exact zero motion for equal poses,
including equal skin palettes. GBuffer temporal coverage comes from the evaluated
Surface. Alpha hashing commits binary coverage and does not convert its fractional
sampling alpha into source reactivity. Output-sized TAAU coverage remains a separate
raster; this change adds no texture or history slot.

## GPU pass timing: opt in, draw, observe, branch on status

Use `summarizeSkyGpuPassTiming(timings.frame)` from `@forgeax/engine/render` to
read two per-receipt interval unions. `completeSky` covers physical atmosphere,
its view and environment tables, the atmosphere-owned lighting update, clouds,
cloud shadows, cloud history and resolve, and any enabled analytic or volumetric
fog passes. `cloud` covers the cloud producers only. Both sum unique covered GPU
time and omit gaps. Independent captures, diagnostic cloud probes, generic
scene geometry, output processing, readback, and the generic skybox/clear
pass are outside this physical sky measurement. Host queue writes are outside
command-buffer timestamps; an atmosphere prepare marker does not time the upload.

Use the raw observations for individual passes. The helper accepts either a
complete or partial frame and returns a number only when the group has measured
coverage, its selected queries succeeded, and no pass identities were dropped.
Unmeasured queries outside a group do not invalidate that group's union.

When App owns the draw loop, `renderer.subscribe` delivers the exact `receipt`
in each `frame-submitted` event. Pass that receipt to `observe`; do not construct
one from the frame number. Start observation promptly because retention is bounded.

GPU pass timing is disabled by default. Opt in once on `createRenderer`, keep the
returned `FrameReceipt`, and request facts only for that receipt. The pass
duration is a bounded GPU fact; it is not frame latency.

Profile capture admission combines the fixed catalog with exact conditional
graph-pass names declared by installed features for current view scopes. The
Recorder freezes that catalog when capture starts; declarations only admit
phase names, while CPU spans and GPU identities still come from executed passes.

```ts
import { createRenderer } from '@forgeax/engine-runtime';

const created = await createRenderer(canvas, { gpuPassTiming: {} });
if (!created.ok) throw created.error;
const renderer = created.value;
const attached = renderer.attach(world);
if (!attached.ok) throw attached.error;
const drawn = renderer.draw({
  source: attached.value,
});
if (!drawn.ok) throw drawn.error;

const observed = await renderer.observe(drawn.value, { include: ['timings'] });
if (!observed.ok) throw observed.error;
const timings = observed.value.timings;
if (timings === undefined) throw new Error('timings were not requested');
switch (timings.status) {
  case 'complete':
    console.log(timings.frame.passes);
    break;
  case 'partial':
    console.log(timings.reason.code, timings.frame.passes);
    break;
  case 'unavailable':
    console.log(timings.reason.code, timings.capability);
    break;
  case 'failed':
    console.log(timings.error.code, timings.latestKnownGood);
    break;
}
```

The [bounded fact contract](src/record/gpu-pass-timing/contract.ts),
and [recovery errors](src/record/gpu-pass-timing/errors.ts) are the source-linked
references for the four status branches.
A timing error exposes the closed `code` union plus `expected`, `hint`, and
`detail`; follow the producer-owned recovery action in the error before
observing a later receipt. `latestKnownGood` is a separate reference and never
changes the current status or completeness. Omitting `timings` from `include`
returns receipt metadata without materializing timing facts.

Timestamp readback never holds frame submission. When all `maxFramesInFlight`
timing slots still wait for readback, the next frame renders untimed: its
observation is `failed` with `timing-in-flight-exhausted`, and
`error.detail.skippedFrames` counts every frame the session skipped this way.

When an observation is `partial`, branch on
`timings.reason.code === 'timestamp-write-unavailable'`, retain the
unmeasured pass and its structured `detail.cause`, then observe the next
receipt after the producer-owned recovery action. Do not turn that pass into a
zero-duration sample.

Measured entries expose `measurementSource`: raster and compute entries use
`pass-boundary`; copy entries use `copy-boundary-envelope`, the interval between
marker passes, including their dispatch and synchronization overhead, and must not
be read as exact copy duration. Each marker performs one invocation that writes
a session-owned four-byte storage buffer; this keeps the pass from being elided
and orders marker work. The pipeline/bind group/buffer are created on the first
copy, reused by all bounded slots, and retired with the session. Renderer assembly
supplies its active shader module factory; a standalone timing session needs the
same factory when it records copies. Timing-disabled and raster-only paths allocate
no marker resources.
Marker queries use a separate query set so a changed layout cannot read old
raster/compute timestamps as copy timing. Zero or unchanged marker writes
produce `unmeasured` with `timestamp-write-unavailable`, when a backend fails to publish the ordered marker timestamps. This does not remove
valid raster/compute observations. Pass intervals can overlap; neither their
sum nor cross-frame timestamp differences define GPU frame latency.

Engine-owned carriers can derive coverage with
`render/internal.summarizeGpuPassTimingIntervals(passes, timestampPeriodNanoseconds)`.
It validates raw decimal ticks through the same parser and returns a `Result` with
measured/unmeasured counts plus sum, union, envelope and repeated coverage in ns.
It does not turn missing queries into zero samples or remove copy marker overhead.
The envelope uses the earliest beginning and latest end across all selected passes,
including gaps; it is not an independent native outer query. `measuredPassNanoseconds`
retains its diagnostic sum semantics. Neither union nor envelope proves exclusive
feature cost: paired whole-submission measurements must retain their sampling protocol.
The legacy volume `frameMs`/`totalMs`/cloud `totalMs` also describe derived pass envelopes.

## Fog and point-shadow observations

`Fog` is a one-per-World environment input. Extract validates its parameters
before publication; an invalid update keeps the renderer's last-known-good
fog frame and exposes the structured failure through the existing inspection
path. There is no app-local fog state.

Fog extraction produces that immutable fact directly, sharing its cardinality,
parameter and value authority with full environment selection. It does not build
an unused environment or its signatures. Fog admission remains independent:
a full environment rejected for invalid sky or sun inputs publishes no partial
environment, while the Fog owner keeps its own accepted value and failure.

### VolumetricFog authoring, World time, and recovery

Each `VolumetricFog` authors one local medium backed by a linear 3D
`TextureAsset`; a view integrates up to eleven owners (the most important when
there are more, see the owner budget above). The selected light must be a live same-World
`DirectionalLight`, `PointLight`, or `SpotLight`; Point/Spot selection also
requires the corresponding `Transform`. Validate the authoring POD before
spawning the component, then let the existing RenderSystem extract it. The
World `Time` resource is the only simulation clock: `world.update(delta)`
advances it, and the volume parameter block receives that elapsed value.

Local volumes compose into the linear scene color in both Standard Forward and
Deferred, including `Camera.tonemap = TONEMAP_NONE`. Tone mapping controls the
subsequent Output Transform; changing it does not disable the medium.

```ts
import { Time, World } from '@forgeax/engine-ecs';
import {
  Atmosphere,
  BLOOM_DISABLED,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera,
  DirectionalLight,
  VolumetricFog,
  extractVolumetricFog,
  perspective,
  resolveSelectedVolumetricLight,
  validateVolumetricFog,
  type VolumetricFogAuthoring,
  type Renderer,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';

const world = new World();
const densityAsset: TextureAsset = {
  kind: 'texture',
  shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
  format: 'r8unorm',
  colorSpace: 'linear',
  mips: { kind: 'none' },
  data: new Uint8Array(4 * 4 * 4).fill(32),
};
const density = assets.create(densityAsset).unwrap();
// A production project normally obtains this TextureAsset from its existing
// Pack/Catalog load path and binds the returned asset handle.
// The inline payload keeps this authoring example executable and deterministic.
const camera = world.spawn(
  { component: Transform, data: { pos: [0, 0, 3] } },
  { component: Camera, data: {
    ...perspective({ fov: Math.PI / 4, aspect: 16 / 9 }),
    exposureMode: CAMERA_EXPOSURE_MODE_MANUAL,
    exposure: 1,
    bloom: BLOOM_DISABLED,
  } },
).unwrap();
const sun = world.spawn({
  component: DirectionalLight,
  data: { direction: [-0.4, -0.8, -0.3], castShadow: true },
}).unwrap();
const atmosphere = world.spawn({
  component: Atmosphere,
  data: { mieAnisotropy: 0.8, sunAngularRadius: 0.004675 },
}).unwrap();

const authored: VolumetricFogAuthoring = {
  light: sun,
  density: {
    guid: 'density-demo',
    generation: 1,
    shape: { viewDimension: '3d', extent: { width: 4, height: 4, depth: 4 } },
    format: 'r8unorm',
    colorSpace: 'linear',
  },
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  extinction: [0.2, 0.2, 0.2],
  albedo: [0.8, 0.8, 0.8],
  emission: [0, 0, 0],
  anisotropy: 0,
  maxDistance: 50,
};
const checked = validateVolumetricFog(authored);
if (!checked.ok) throw checked.error;
const extracted = extractVolumetricFog([checked.value]);
if (!extracted.ok) throw extracted.error;
const selected = resolveSelectedVolumetricLight(world, sun);
if (selected.status === 'unresolved') {
  throw new Error(`${selected.reason}: ${selected.hint}`);
}
world.spawn({
  component: VolumetricFog,
  data: {
    light: sun,
    density,
    boundsMin: authored.bounds.min,
    boundsMax: authored.bounds.max,
    extinction: authored.extinction,
    albedo: authored.albedo,
    emission: authored.emission,
    anisotropy: authored.anisotropy,
    maxDistance: authored.maxDistance,
  },
}).unwrap();

world.update(1 / 60).unwrap();
const elapsed = world.getResource(Time).elapsed; // the projected volume time
void camera;
void atmosphere;
void elapsed;
```

If validation fails, read its structured `code`, `expected`, `hint`, and typed
`detail`. If light resolution is unresolved, read its `reason`, `expected`,
`actual`, and `hint`; repair the owning authoring field, and extract again.
Do not manufacture a light or a density fallback. After a submitted frame,
`renderer.inspect().volumetricFog` reports `status`, `resourceStage`, the
selected-light facts, and candidate/LKG generations. For a renderer device
loss, wait for the host recovery boundary, call `await renderer.recover()`,
then submit the same World again and inspect the replacement generation:

```ts
import type { World } from '@forgeax/engine-ecs';
import type { Renderer } from '@forgeax/engine-render';

// After the existing createRenderer(canvas) happy path returns a Renderer,
// call `await recoverAndDraw(renderer, world)` with the World above.
async function recoverAndDraw(renderer: Renderer, world: World): Promise<void> {
  const attached = renderer.attach(world);
  if (!attached.ok) throw attached.error;
  const lease = attached.value;
  if (renderer.state() === 'device-lost') {
    const recovered = await renderer.recover();
    if (!recovered.ok) throw recovered.error;
  }
  const retry = renderer.draw({
    source: lease,
  });
  if (!retry.ok) throw retry.error;
  const completed = await retry.value.completed;
  if (!completed.ok) throw completed.error;
  const volume = renderer.inspect().volumetricFog;
  console.log(volume?.status, volume?.resourceStage, volume?.generation);
}
```

The recovery call rebuilds renderer-owned resources; it is not a second volume
clock or registry. Pausing the simulation means withholding `world.update`.
Equal time and normal monotonic World ticks up to 100 ms retain eligible
volume history. Clock rollback, a larger jump, or changed time availability
invalidates it. Camera, light, medium, size and resource changes still invalidate
history. Integration and shadow visibility use stable cell centers, so a reset
does not expose render-frame random noise. The ray uses 96 base intervals;
segments within four interval lengths of a selected punctual source use four
midpoints to resolve its inverse-square peak and spot cone. This local refinement
keeps the density expression and packed shadow resolution unchanged. A real GPU
punctual-scattering oracle protects spatial accuracy alongside the continuous-frame
browser check; homogeneous transmittance alone cannot detect light-band artifacts.
History is clipped to the current
neighborhood and its weight decays with elapsed World time (at most 0.875 per
frame, about 87 ms half-life at 60 Hz or slower), limiting trails from animated
density. `VolumetricCloudLayer` is the cooked cloud route described
below; it does not change the volumetric fog component or add a second clock.

### Volumetric cloud authoring and transport

One `VolumetricCloudLayer` owns the rendered World cloud medium. Its material
is a loaded `cloud-material` asset; optional `materialInstance` selects cooked
parameter overrides. The Standard renderer installs the cloud producer and
owns its shadow projection and per-view history.

In an SDK project, declare `cloud-material` or `cloud-material-instance` with
`execution: 'cooked'` and the authored `source` in a ScriptablePack. DevKit supplies
both cookers in development and production; project asset checks also validate
authored JSON cloud rows. A program model's WGSL source must remain beside its
Pack. No project build plugin is required for ordinary cloud cooking.

Custom build hosts can assemble `createCloudCookers()` from
`@forgeax/engine-render/authoring`. The cooker accepts a uniform medium sample
or an authored WGSL program with declared parameters and static variants.
`cloudMaterialDecoder` verifies the cooked identity, program artifacts and
texture dependency closure before publication. The
[authoring contract](src/cloud/contracts.ts),
[cooker and decoder](src/cloud/authoring/assets.ts), and
[runtime schema](src/components/volumetric-cloud-layer.ts) own these fields.

#### Start with one programmable material

Copy the [example Pack](examples/volumetric-clouds/cloud.pack.ts)
and its [sibling WGSL](examples/volumetric-clouds/cloud.wgsl)
into one project asset directory. The Render package ships both files, and the
DevKit cloud cooking integration test exercises them together. Both instances
share the material parameter declaration and supply overrides. The cooker
emits both variants of the `detail` static switch.

Scalar fields arrive in `CloudParameters`. Static switches are WGSL
constants. Use the explicit wind offset when sampling your density field.

Load all three handles once in your existing game World. Use keys 1, 2 and 3
to select the default, light and dense appearances on the same layer. A
nonzero request revision lets a playthrough correlate each selection with
the completed frame.

```ts
import { VolumetricCloudLayer } from '@forgeax/engine/render';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '@forgeax/engine/render/authoring';
import { cloudGuids } from './cloud.pack.ts';

const material = (await assets.load(cloudGuids.material, cloudMaterialKind)).unwrap();
const light = (await assets.load(cloudGuids.light, cloudMaterialInstanceKind)).unwrap();
const dense = (await assets.load(cloudGuids.dense, cloudMaterialInstanceKind)).unwrap();
let requestRevision = 1;
const cloud = world.spawn({
  component: VolumetricCloudLayer,
  data: { material, bottomMeters: 1200, thicknessMeters: 800, shadowMode: 1, requestRevision },
}).unwrap();
const base = world.get(cloud, VolumetricCloudLayer).unwrap().materialInstance;
const options = [base, light, dense] as const;

// Call on a key press edge, with index 0, 1 or 2.
function selectCloud(index: 0 | 1 | 2) {
  world.set(cloud, VolumetricCloudLayer, {
    materialInstance: options[index], requestRevision: ++requestRevision,
  }).unwrap();
}
```

Use Standard HDR with depth sample count 1. Keep the level's `Atmosphere`
and `DirectionalLight` independent of the cloud layer. Enable cloud casting
on the layer and use a lit ground for a visible shadow receiver. For wind,
advance `windOffsetMeters` from simulation time.

| Runtime input | Contract |
|:--|:--|
| `bottomMeters`, `thicknessMeters` | Physical layer bounds in meters |
| `entryLimitMeters`, `traceLimitMeters` | Bounded camera tracing distances |
| `extinctionOverridePerMeter` | Negative one selects the cooked value; zero is a clear medium |
| `viewSampleCountScale` | Scales the upper bound on samples per view ray. Mode 0 keeps its trace, history and composition dimensions. |
| `windOffsetMeters` | Explicit material sampling offset; advance it through game simulation |
| `shadowMode`, `shadowExtentMeters`, `shadowResolution` | Secondary raymarch or Beer shadow-map policy |
| `initializationRevision` | Explicit discontinuity; continuous changes retain ordinary history admission |
| `requestRevision` | Optional nonzero application stamp; does not change rendering or invalidate history |

`renderer.inspect().cloudLayer` is keyed by view identity. Its `mode0` record
reports prepared phase, accepted frame/phase, material identity and reset
reasons. A held view keeps its accepted history; only successful physical
trace, reconstruction and composition submission advances it. An absent view
or explicitly disabled layer retires that view's history. Optional resource
measurements remain unavailable unless their owner supplies them; use the RHI
capture's physical texture descriptors for allocation evidence.

If the selected view cannot run the cloud lane, its inspection reports
`status: 'unavailable'` and an `unavailableReason` while the scene continues.
With a local renderer, inject `renderer` in the game plugin and read
`ctx.renderer.inspect({ fields: ['cloudLayer'] })`. Send unavailable status
to the HUD over the game Host port. With a Render Worker, tools can read the
same evidence through `execution.inspectRenderer({ fields: ['cloudLayer'] })`.
Show a player-facing message such as “Volumetric clouds are unavailable on this
renderer. The game continues with the sky background.” Full Atmosphere also
requires single-sample depth. Use `Atmosphere.backgroundOnly: true` for a sky
fallback on a multisampled view. Keep the renderer reason for diagnostics.
Missing or invalid cloud assets still produce their own errors.
A missing inspection row can mean that the layer has yet to contribute to a
rendered view. Check the row after the browser has completed a scene frame.

For a nonzero `requestRevision`, the built-in producer captures each view's
effective inputs when its trace, reconstruction and resolve draws are
accepted. `renderer.inspect().cloudLayer[viewId].completedAdoption` appears
only after the exact ready `FrameReceipt.completed` succeeds. Match its
source World, cloud entity and request revision before relating it to a
current request. The result includes the receipt's public frame, device and
graph identifiers. The graph identifier is the receipt's frame-wide graph
generation (the final compositor for camera-view output), not a separate
graph identity for the inspected view. `mode0.acceptedFrame` remains the internal history frame
number and can advance ahead of queue completion. `values` describes the
consumed renderer inputs (including the effective cooked static switch),
`materialValues` reports custom program uniforms and switches, and
`unavailableFields` distinguishes known inactive and unsupported inputs.
Wind velocity, reference time and nonunique authored sun angles remain with
the application; the renderer exposes the submitted offset and direction.
`viewSampleCountMax` is the bound sent to the trace, not per-ray work.
Effective display exposure belongs to the Standard Output producer and is
not established by cloud adoption.

Cooked cloud Mode 0 traces and applies aerial perspective at ceil-quarter resolution, reconstructs into the existing ceil-half Renderer history pairs, and composes at full resolution. A device with FP32 filtering and blending and at least 48 color attachment bytes per sample uses RGBA32F for far/near transport, both history slots, and the cloud scene resolve. Otherwise those targets use RGBA16F and cannot retain radiance above its finite range. Meter-depth remains RGBA32F; depth reads declare `unfilterable-float` and use texture loads without requiring `float32-filterable`. Cold history is cleared before binding; only actual submitted trace, reconstruction, and resolve draws advance the phase. `CloudLayerInspection.mode0` reports the renderer-owned prepared phase, accepted frame/phase, device generation, material identity, and reset reasons. Scene-linear transport uses pre-exposure 1; the later Output Transform owns camera exposure. Opaque background air transport precedes cloud composition. Each trace output receives air and height fog once at its own independently accumulated representative depth. The 96 km AP volume is independent of the opaque camera far plane; regular distant samples compose the LUT prefix with a bounded far segment. A smooth grazing-angle guard retains reference integration at the planet silhouette. Full-resolution cloud resolve combines already fogged cloud radiance with the background without applying air or fog again. Aerial transport preserves both cloud transmittances and clear-sky identity. Selected atmosphere or fog parameters and camera far changes invalidate this history; ordinary camera and continuous sun motion do not clear it. Translucent writers retain their own depth-based fog.

Cloud incident lighting runs only when the actual scattering coefficient is nonzero. Pure absorption and emissive-only media retain their base transport. Beer self-shadowing clamps queries to the map edge, as in UE, and never enters the secondary raymarch. Explicit Raymarch mode still integrates the secondary light path. Ground and atmosphere receivers retain their finite coverage policy. Disabling external ground casting does not disable a map needed by cloud self-shadowing.

Beer maps use a shadow-specific shell interval and metre front depth, nonempty mean extinction and total optical depth. A pre-opaque 2x2 encoded-space filter reduces the authored raw `shadowResolution` to `ceil(N/2)` for all receivers; author 64 allocates raw 64 and filtered 32 exactly once. Projection snapping uses the final receiver texel size. GPU cloud and complete-sky timing include the filter. RenderPrepare anchors one shared projection to the selected camera's planet surface. `shadowExtentMeters` is the full lateral width; `shadowLightDistanceMeters` (default 300000) and `shadowFarDepthMeters` (default 600000) independently set the light plane and finite trace depth. A UE reference with Extent 40 km maps to full width 160000, light distance 80000 and far depth 160000 in this API. `shadowMapSamples` remains an exact manual midpoint budget.

Cloud atmospheric transmittance mode 0 consumes a ground solar RGB prepared once for the selected sun: the UE reference starts 500 m above the pole and integrates 15 left-endpoint samples to the atmosphere top, including below-ground density on a planet-crossing ray. It does not clamp negative solar elevations to the horizon. Mode 1 retains per-cloud-sample LUT transmittance and stable planet occlusion, allowing elevated clouds to remain sunlit after ground sunset. The prepared ground RGB is part of completed cloud adoption when available; exposure remains with the Output producer.

Textureless cooked renderer products use Cook payload version 2 and declare `uniformAbiVersion: 2` for the ground-solar uniform and 240-byte material offset. The outer version also makes older Engine decoders reject these new products. The current decoder rejects older or unknown renderer ABIs through `asset-decode-failed` with cold-Cook recovery; a self-consistent older artifact hash does not qualify the current uniform layout. Texture-based shared sampled products retain Cook version 1 and their separate built-in shader identity. Source authoring remains version 1.

Mode 0 history compares submitted solar facts separately from structural policy: motion over 0.25 degrees or a channel change over 10% (with a 0.01 lux floor) produces `lighting-changed`. Smaller changes retain the four-phase history. Mode 0 compares ground-attenuated illuminance; per-sample mode compares outer-space RGB so high-cloud lighting edits remain visible after ground sunset. Projection settings, authored scattering parameters and material changes retain structural invalidation. Scene-linear history does not depend on display exposure.

AP lookup protects the planet silhouette using the actual angular texel footprint. Within one to two texels it smoothly selects the existing exact transport path, avoiding interpolation between rays with different planet-clipped lengths. Native and packed table readers share this coordinate policy; orthographic views retain their exact path.

Each Feature scope owns one work and resource namespace. Mode 0 merges its shadow, fogged trace, initialization, reconstruction and composition into that view work. A work may declare `submission: 'atomic'`: every declared pass must actually encode before the Renderer finishes or submits the physical frame. Disabled or omitted producers reject the whole frame, including any staged TAA history, so producer metadata and the shared texture ring cannot advance independently. Attachment-only initialization is an explicit raster clear with no sampled reads; a drawless load is rejected.

Atomic work preserves compute pass boundaries so a physical encode receipt cannot hide a skipped logical child; ordinary work retains compute coalescing. The Host's accepted execution preserves the declared `submission` policy with its frozen passes and scope; name lookup does not change that policy. Cloud display modes 3 and 4 show physical transmittance and the existing opacity contour after reconstruction, including clear-sky results. Reference-material modes 1 and 2 conditionally add a separate 1x1 GPU probe at the requested full-resolution ray, with the same captured material inputs. Its C4/count results never overwrite cloud history; absent probe work allocates no probe targets. Materials without that conservative diagnostic contract report `mode0.diagnostic.status: 'unsupported'` for modes 1/2 while retaining normal rendering.

Transparent geometry remains depth-read-only unless its authored render state
explicitly enables `depthWriteEnabled`; this keeps ordinary alpha smoke from
truncating later volume/cloud segments while allowing an intentional cutout or
water surface to publish its own depth. Use `renderer.inspect().cloudLayer`
for the accepted Mode 0 history and capability facts. Physical adapter timing
and residency require their actual owner receipts; an absent measurement is
unavailable. Unavailable compute or storage support is data rather than a
hidden fallback texture.

Point shadows use one renderer-owned cube-array `ShadowAtlas`. The public
`SHADOW_ATLAS_DEFAULT_FACE_SIZE` and `SHADOW_ATLAS_DEFAULT_LAYERS` constants
are the only capacity owner; extract assigns `shadowAtlasLayer: -1` to
requests beyond that capacity while retaining them for inspection. After a
successful frame, `renderer.inspect().pointShadow` reports `requested`,
`admitted`, `shadowed`, `shadowAtlasOccupancy`, and `shadowAtlasCapacity`.
The App `pointShadowPlugin()` consumes that renderer capability and provides
structured preflight failures for missing-storage-buffer, invalid, or
over-budget requests. A World with no `PointLightShadow` remains `inactive`;
there is no pseudo-disabled shadow mode. When no loaded Standard shader
samples the cube atlas (the app did not enable `pointShadows`, below), the
status is `unavailable` with `admitted: 0` whatever the request count; the
renderer derives this from the composed WGSL, never from a build flag copy. Directional CSM remains a separate
shadow owner; PointLightShadow is not a second directional-light path.

The cube atlas uses negated world axes: cube lookup is `lightPos - worldPos`,
and each face camera looks opposite its cube axis with the corresponding face-up
vector. This matches WebGPU framebuffer V without reflecting clip-space Y or
changing authored front-face/culling state. Raster matrices and sampling must
change together; a standalone Z flip is not a valid conversion.

`PointLightShadow` receiver bias follows Bevy's point-light convention and is
scale-invariant. `depthBias` is in world meters (default `0.08`): the receiver's
largest-axis distance to the light shrinks by that amount before the depth
compare. `normalBias` is in cube texels (default `0.6`): the receiver moves
along its light-facing normal by that many texels at its own distance. The
default `pcfKernelSize: 3` uses five rotated Vogel hardware comparison samples,
matching Three r184 radius 1. Width 5 uses radius 2; width 1 uses one hardware
2x2 comparison. Point and Spot share this filter policy. Standard point-shadow sampling is compiled only when the app enables
`forgeaxShader({ engineEntries: { pointShadows: true } })` (DevKit game projects:
`package.json#forgeax.pointShadows: true`); the renderer also
needs `propagateTransforms` to publish the light position.

Camera-culled scene meshes remain shadow candidates when their bounds intersect
an admitted light frustum. Their projected dispatch contains only `ShadowCaster`,
never Forward/Deferred work. Persistent composition uses the merged light frame,
including lights from another World. `frustumStats.culled` continues to count
camera rejection even when the retained object casts a shadow. Draws owned by the
GPU raster lane are admitted without a CPU visit: the CPU camera test runs only on
residual CPU-drawn rows, and the frame stays uncompacted. `ExtractedFrame.gpuOwned`
exposes those residual rows; presentation verification, per-entity receipts and
dynamic-geometry consumption visit only them, while batch coverage stands as the
evidence for GPU-drawn rows and draw summaries are computed on `inspect()`.
Residual read lists retain fixed numeric membership and resolve only consumed rows.
Their bitmap cursor and row projection reuse walk results, while row values remain
captured independently. Ordinary FrameSet iterators retain their result lifetime;
separate and early-closed walks keep independent state.

A residual draw carries the Scene row it was selected from: its draw address,
shadow-cull bounds and GPU-lane ownership read that row rather than searching
by identity, and each recorded view resolves one pipeline per accepted material
version, Pass and geometry layout instead of one per draw.
`frustumStats` adds the owned-row counts lazily, on first read, so it reports the
same rejection as the CPU-culled path.

## Render happy path

`RenderScene -> Standard Pipeline -> DeviceScope -> FrameReceipt` is the only frame
model. A draw that reports a precise Renderer owner failure and then rejects submission
returns that same-call failure instead of hiding it behind a generic submit contract error.
A later draw never reuses an earlier failure. The host calls `createRenderer`, `attach(world)`, and `draw(request)`; diagnostics use
`inspect`, `observe(receipt, request)`, and `recover`. `FrameReceipt` is the synchronous proof that
submit completed. A failed `Result` carries `code`, `hint`, and `detail`; repair the named owner,
rebuild or cold-cook its source, then retry the same request.

Standard captures its linear HDR observation from the original scene target after
generic feature writers, including indirect particles, and before HDR lens and
output processing. Reflection fallback observations retain their own target.

```ts
const created = await createRenderer(canvas);
if (!created.ok) throw created.error;
const renderer = created.value;
const attached = renderer.attach(world);
if (!attached.ok) throw attached.error;
const frame = renderer.draw({
  source: attached.value,
});
if (!frame.ok) throw frame.error;
const observation = await renderer.observe(frame.value, { include: ['timings'] });
```

The Standard pipeline uses the same Cluster membership for every local light on all devices
and keeps shadow, PBR, IBL, SSAO, bloom, tone, antialiasing, sky, material, VFX, and debug feature
ownership inside the same graph and submit boundary. CPU and WebGL2 remain capability lanes for the
Cluster membership producer and integer-texture transport, or for mesh/instance storage fallback; they do not reintroduce a
PointLight/SpotLight buffer or a fixed four-light ABI.
Asynchronous IBL shader preparation revalidates its DeviceScope before creating
layouts or pipelines. If disposal or recovery retires that scope while compilation
is pending, preparation returns `rhi-not-available` without touching the retired
device; the current source owner can retry on the replacement generation.
`Renderer.inspect().iblBinding` reports the bounded final Standard IBL binding
receipt when a Standard material pass is recorded. It reflects the resources
used by the frame and needs no process-environment diagnostic flag. Preparation
baselines without a matching Standard draw are not published as final receipts.
Texture residency failures continue through the structured renderer error channel and
the existing fallback path.

## SSR admission and bounded inspection

Coverage counters are `null` until GPU measurements are supplied; missing
measurements must not be interpreted as zero hits. The hello-ssr Browser smoke
captures a v7 RHI tape, reads trace/temporal/compose outputs at their producing
work indices, and requires positive confidence plus a measurable composition
delta. It also verifies that the composed resource reaches a later draw and
retains its pixels through that draw. Ordinary `hello-ssr` startup enables SSR.

Standard Deferred evaluates each admitted opaque Surface once in `fs_gbuffer`.
Rigid, skinned, direct and GPU-driven receivers use the same material layout;
GPU-claimed submeshes are excluded from the direct G-buffer loop.

| Location | Format | Content |
|:--|:--|:--|
| 0 | `rgba16float` | Existing SceneColor: linear HDR emissive, opacity |
| 1 | `r32uint` | Octahedral world normal (12 + 12 bits), perceptual roughness (8 bits) |
| 2 | `rg32uint` | R: mixed F0 RGB and material AO; G: dielectric F0 RGB and specular F90. RGB uses square-root encoding; each channel occupies 8 bits. |
| 3 | `r32uint` | Square-root encoded albedo RGB (8 bits/channel), linear metallic (8 bits) |
| 4 | `r32uint` | Reflection environment in high 8 bits, retained SH row in low 24 bits |
| 5 | `rg32uint` | R: camera-facing raster triangle normal (12 + 12 bit oct) and Terrain shadow-family bits; G: u32 receiver lighting channels |

Surface attachments cost 28 bytes/pixel. The existing 8-byte SceneColor makes
the geometry pass 36 bytes/sample, requiring more than WebGPU's default 32-byte attachment
budget. The former separate emissive texture is absent. Deferred requires storage buffers
and at least six color attachments; unsupported devices must select Forward.
The context reserves zero for Skylight/no local SH and supports 255 reflection
environments. SH records retain their existing renderer-owned storage lifetime.

Directional shadow receivers use the raster triangle plane for their world offset and
PCF footprint; BRDF, normal maps, Terrain BA gradients and decals keep the shading
normal. Forward freezes geometry before clipping/alpha discard. Deferred transports
that same source plane through location 5 with explicit 12-bit oct quantization; it
does not infer primitive geometry from neighboring depth. The additional target costs
4 bytes/pixel of graph-owned storage plus geometry writes and lighting reads per view.

`standard-gbuffer.wgsl` owns the shared encoder and decoder. Normal consumers
load integer texels and decode before any spatial reconstruction; packed bits
are never interpolated. Reflectance is normalized to [0, 1], with a square-root
transfer allocating more codes to dark albedo and dielectric F0; AO, metallic
and perceptual roughness remain linear UNORM8. Emissive is unrestricted linear
HDR in SceneColor. Background initializes SceneColor before geometry; geometry
replaces covered pixels with emissive/opacity, then lighting uses additive RGB
and preserves destination alpha. Lighting never samples its color attachment.

```mermaid
flowchart LR
    B["Background initializes SceneColor"] --> G["Geometry writes material facts and emissive SceneColor"]
    S["Standard / custom Surface"] --> G
    G --> A["SSAO"]
    G --> L["Fullscreen lighting adds radiance to SceneColor"]
    A --> L
    L --> R["SSR / fog / output / AA"]
    F["Forward-only physical and transparent materials"] --> R
```

`standard-lighting.wgsl` owns the base environment and direct-light evaluation
used by Forward rigid/skin and Deferred. The fullscreen resolve reconstructs
world position from depth, applies directional cascades, cluster lights,
Skylight/reflection environments, SH probes, material AO and screen AO. Emissive
already resides in SceneColor and is not fetched or accumulated a second time.
It submits one masked fullscreen triangle per resident reflection environment
(including Skylight), with no receiver vertex/index buffers or depth attachment.
Physical lobes that require Forward keep their existing material admission;
custom base Surface programs remain eligible for Deferred.

Environment lighting uses the split-sum DFG integral directly for single
scattering (`F0 * DFG.x + F90 * DFG.y`); an extra roughness Fresnel would count
it twice. Fdez-Aguera multiple scattering draws energy from diffuse irradiance,
including local SH, and diffuse loses the sum of single and multiple scattering.
Only directional single scattering belongs to the SSR replacement/fallback lane.
Irradiance textures already store E/pi, so there is no second pi division.

With live GI reflections, the same separation applies to transported light:
the diffuse gather supplies cosine-weighted multiple scattering, and the reflection
composite supplies directional single scattering. The existing Deferred response
texture carries single scattering times material AO in RGB and missing GGX energy
in alpha; the GI composite borrows it without allocating another texture or LUT.
Turning reflections off removes both specular lobes. Screen Probes and the field
share directional reflections, while their broad contribution follows their own
diffuse gather. SSR replaces only the directional fallback.

Image Skylights, ReflectionProbe and Atmosphere share Three r184 WebGPU's
CubeUV PMREM representation, progressive 512-sample GGX filtering and nonlinear
roughness-to-mip mapping. Seven lowest logical levels retain 16-pixel faces,
including their one-texel borders. A 128-pixel source produces ten logical levels
in a 384×512 atlas. This changes specular radiance, not Skylight's UE-style
ownership of diffuse and reflected environment light.
Image Skylight diffuse irradiance is convolved after the prefilter, from logical
PMREM level 4 of that finished atlas, rather than by point-sampling the full
resolution cube. This matches Three's environment node, which reads diffuse from
a blurred PMREM level, and keeps a single sun texel from aliasing into blocky
speckles on rough surfaces. Imported `.hdr` radiance is clamped to the largest
finite half float (65504), as Three's `HDRLoader` does; an unclamped sun texel
used to encode as `+Inf` and turned the whole IBL black.
ForgeAX retains its image-environment BRDF LUT; Three uses a 16×16 DFG table,
also used by ForgeAX's solid environment. ForgeAX evaluates compensation on the blended
F0, whereas Three mixes dielectric and metallic compensation. Material-grid
appearance is therefore not claimed pixel-identical from the furnace gate.

When SSR needs them, the resolve also writes the exact environment fallback and
unit-radiance specular response. SSR applies one fullscreen additive delta:
`confidence * (filteredRadiance * specularResponse - fallback)`. Equal-depth
receiver overlap therefore cannot subtract the fallback more than once.
Composition samples the spatial trace. Current lighting coverage, the View's
roughness cutoff, and the trace confidence determine the replacement weight.
With DynamicResolution, the depth hierarchy and trace follow the submitted
internal extent. TAAU color history and presentation retain the output size.

> [!IMPORTANT]
> SSR M0 is a consumer-only admission boundary. It reads detached producer,
> r32float format, and optional prior temporal receipts with one four-field
> integration identity. Missing required, stale, structural-only, or mismatched receipts stay
> `fallback-only` and emit zero SSR work. An admitted Standard frame exposes
> its spatial pass roster through `renderer.inspect().ssr`.

```mermaid
flowchart LR
  P["producer detached receipt"] --> A["admitSsrM0"]
  F["format stage receipt"] --> A
  T["optional prior temporal receipt"] -.-> A
  A -->|"all identity and verdict checks pass"| E["admitted: parent M1 may unlock"]
  A -->|"missing, stale, unavailable, or mismatched"| B["fallback-only: zero work"]
```

The inspection route is deliberately progressive:

| Layer | Read first | Owner action on failure |
|:--|:--|:--|
| Status | `status`, `failure.code`, `failure.expected` | branch on the closed failure code |
| Identity | `sourceHead`, `sourceTree`, `lockSha256`, `buildSha256` | rebuild the owner receipt for the current identity |
| Generation | producer `generation`, format `deviceGeneration`, temporal `generation` | discard stale completion and reinspect |
| Recovery | `failure.hint`, typed `detail.owner`, `detail.action` | use LKG/Skylight/neutral, recapture, rebuild, or retry through that owner |
| Work | attachment/pass/binding/resource/history/temporal counters | require exact zero on every blocked path |

```ts
const admission = admitSsrM0({ requested, identity, reflectionFallback, format, temporal });
if (admission.status === 'fallback-only') {
  // Read admission.failure.code and route recovery to its owner.
  console.log(admission.work); // every SSR counter is zero
}
```

After the ordinary frame, read the detached spatial projection without opening
the graph or a GPU handle:

```ts
const spatial = renderer.inspect().ssr;
switch (spatial.status) {
  case 'not-requested':
  case 'requested':
  case 'fallback-only':
    // Base probe / Skylight / neutral reflection remains visible.
    break;
  case 'structural-only':
    // The graph is admitted, but this run has no executable shader carrier.
    break;
  case 'admitted':
    // Inspect history, passRoster, fallbackSource, and coverage before evidence.
    break;
}
```

| `renderer.inspect().ssr.status` | Meaning | SSR work |
|:--|:--|:--|
| `not-requested` | Active camera has no `ScreenSpaceReflection` | Exact zero |
| `requested` | Authoring is present; M0/spatial facts are not yet complete | Exact zero |
| `fallback-only` | A closed config, lane, input, capability, or owner receipt failed | Exact zero |
| `structural-only` | Spatial admission and graph topology exist, but no executable shader source is bound | Topology only |
| `admitted` | Standard spatial path and shader manifest are bound | Inspect `history`, `passRoster`, `fallbackSource`, and coverage |

A `scene-input-unavailable` failure names what withheld the inputs in
`failure.detail.actual`: `withheld` (`no-renderable`, `no-receiver`,
`writer-without-reflection-outputs`, `writer-not-gbuffer`) with the first
`renderableIndex`, `entityKey`, `materialShader` and `surfaceModel`. A requesting camera
whose view is `fallback-only` also logs one `[forgeax] ScreenSpaceReflection is not drawn`
line with the same facts. The inline Forward trace needs one Standard or single-layer
medium receiver; Terrain and other materials contribute depth and colour. Terrain sections
write the early depth pass, so the depth pyramid that reflections and AO trace contains them.
Only the separate Forward trace (no compute or storage textures) needs every Forward
material to be a Standard surface.

The SSR inspection reports the spatial pass roster and fallback source.
Its history fields report `not-owned`. The View owns the accepted scene color
used by reflection traces and the main temporal AA history.

| `ScreenSpaceReflection` field | Default | Meaning |
|:--|--:|:--|
| `maxDistance` | `1` | Ray distance in world units |
| `thickness` | `0.1` | Hit tolerance in view-space distance |
| `maxRoughness` | `0.6` | Roughness at which SSR reaches zero |

Opaque and water receivers keep full SSR roughness weight through half of
`maxRoughness` (`0.30` by default), then fade linearly to zero at
`maxRoughness`. Spatial descriptor admission allows 320 MiB.

Under TAA or TSR the trace is stochastic and the temporal filters integrate
it: receivers at roughness 0.1 and above draw a GGX visible-normal sample per
pixel and temporal phase, and the march step offset is the pixel's
interleaved gradient noise rotated each frame by the golden-ratio step of the
phase. Every pixel's offsets therefore share one temporal mean, so a held
camera converges without a fixed checker grain. Without a temporal filter the
trace takes the mirror ray with unshifted steps. The trace is one sample per
pixel, so where a reflection ends each pixel hits or misses by its step offset:
a binary pattern whose per-frame contrast TSR rejects as shading change.
Composition therefore resolves the single-level trace spatially first, as
FidelityFX SSSR does before its temporal pass: a 3x3 tent over receivers whose
normals agree averages confidence, so the edge reaches the temporal filter as
a fractional fade. Mirror receivers (roughness below 0.1) keep their own hit
radiance; a missed centre and rough receivers take the confidence-weighted
radiance of the footprint. The Dawn gate `ssr-held-edge.dawn.test.ts` holds a
TSR camera on a wet-floor shot and bounds the frame-to-frame deviation of the
settled reflections.

The march samples the furthest depth pyramid from level 0 (two-pixel cells)
and climbs with roughness, as UE's SSR does. A step that crosses a surface,
in the pyramid or in full-resolution depth, is then bisected six times on
full-resolution depth (the inline Forward trace bisects on pyramid level 0,
its finest input) and the hit lands on the secant crossing, as in UE's and
FidelityFX SSSR's precise final level. The refined hit is accepted when the
ray is behind the surface by at most `thickness` metres (or by the bisected
interval). Hits therefore follow a reflected edge exactly instead of the step
lattice or the pyramid cells: no stair steps along a near-mirror reflection,
no columns a cell wide at thin occluders, and no per-pixel grain from the
jittered step offset. A ray passing behind a thin object farther than
`thickness` misses it. When a coarse crossing has no full-resolution crossing
in its step, the coarse hit is kept under the same thickness test, so
refinement never loses a hit the hierarchy reports and a ray passing behind a
thin object does not pick up its colour from the object's furthest cell. The Dawn gate `ssr-wet-edge.dawn.test.ts` traces a thin
pier over a wet floor and requires every row of the reflected edge within one
pixel of the analytic mirror image.

A water or single-layer-medium surface is drawn over the opaque depth it
traces, so it cannot hit itself. Its inline trace starts at the surface
instead of the first jittered sample, takes every step from in front of the
depth to behind it as a crossing however deep, walks that step a pyramid cell
at a time to the first crossing before bisecting it, and accepts a crossing
up to one cell of ray depth behind the surface. A grazing mirror ray toward a
far shore reaches the shore from over the lake bed (farther, seen through the
water) already metres behind it, so a fixed `thickness` rejected it and the
shore line read as a one-pixel line of sky. Opaque receivers keep the
jittered start and the thickness test alone. The Dawn gate
`ssr-shore-crossing.dawn.test.ts` traces such a shore.

Use `inspect -> owner recovery -> matching submit -> reinspect` as the complete
AI route. No returned field is a device, graph node, texture, buffer, encoder,
or other live handle. A stable generation keeps `resetCount`, `rebuildCount`,
and additional format probe work at zero; a changed generation must be
reinspected before admission can be considered again.

`inspect()` is a synchronous snapshot. Explicit `RendererOptions.ssrIdentity`
opts into one real format probe during initialization of each device generation;
initialization and recovery await it before the first synchronous draw. A renderer
without that option does not probe. Camera demand still controls all per-frame
SSR attachments, passes, history and uploads. An unavailable format stays
fallback-only; an absent previous temporal receipt does not block fresh spatial
SSR. Current-frame motion/coverage comes from the Standard graph. History is
read only after its normal successful-submit validation, never fabricated to
admit the first frame.

There are two action projections. `admission.failure.detail.action` is the coarse
M0 gate instruction (`retry` for demand/readiness and `rebuild` for a missing or
mismatched receipt). `reflectionFallbackInspection.recoveryAction` is the
producer's more specific source/recapture instruction. Neither is a second SSR
API; use the existing owner operation shown here, then submit and inspect again:

| Action field | Owner operation | Next observation |
|:--|:--|:--|
| `reflectionFallbackInspection.recoveryAction = use-LKG` | Keep the compatible probe row and draw the next frame | Read the committed row and matching temporal receipt |
| `reflectionFallbackInspection.recoveryAction = use-Skylight` / `use-neutral` | Change the World-owned probe/`Skylight` source, then draw | Confirm selected source and committed generation |
| `reflectionFallbackInspection.recoveryAction = recapture` / `rebuild` / `retry` | Draw again so the producer/RHI owner retries pending work | Await completion and inspect the owner receipt/failure |
| `admission.failure.detail.action = retry` / `rebuild` | Retry the consumer frame, or rebuild the named owner receipt | Reinspect required receipts and any supplied temporal receipt |
| device-loss recovery | `await renderer.recover()` before the next draw | Confirm the replacement `deviceGeneration` and its completed format probe |

SSR never invokes these operations or mutates producer/device state; this table
maps the typed action to the existing public World and Renderer seams.

### Shared view depth pyramid

The Standard view HZB is the half-resolution `r32float` pyramid of furthest
linear view distances. The renderer builds it on demand from a specific opaque
depth version. An uncovered sample leaves its coarse cell empty. Consumers
that need exact hits still validate the receiver or hit against their finer
depth inputs.

| Depth pyramid | Scene-depth version | Consumers |
| --- | --- | --- |
| `hzb` | The opaque scene depth for the view | Standard SSAO and GTAO, ordinary SSR, Screen Probe short-range AO, and Forward / Deferred Water SSR when its opaque depth still matches |
| `hzb-closest` | The Deferred opaque scene depth | Screen Probe hierarchical screen tracing |
| `occlusion-hzb` | The early depth before late geometry | GPU-driven late visibility and eligible shadow receiver culling |
| `water-hzb` | The matching opaque depth for Water after an intervening write or MSAA resolve | Forward / Deferred Water SSR |
Deferred Water SSR traces the opaque furthest hierarchy and refines against
full-resolution opaque depth through the shared SSR surface traversal and
quality budgets. Its displaced receiver comes from the Water visibility pass;
source normals, material coverage and motion
come from the matching opaque GBuffer. Compact and extended GBuffer producers
retain their declared decoding layout. It can use accepted main AA scene color
as hit radiance and falls back to current no-water HDR. The main AA resolves
the composed image for both opaque and Water; there is no independent SSR history.

Traversal addresses crossed cells with directional f32 rounding and uses linear
view depth for orthographic rays, reciprocal-affine depth for perspective rays.
Rejected surface candidates resume within the same total traversal/refinement
budgets; depth crossing alone does not become a valid radiance coordinate.
Water hit history reconstructs the current raster hit once and samples previous
color in the unjittered screen domain, with motion admitted only for the matching
opaque depth layer. Water Surface normal animation contributes temporal
reactivity separately from geometric motion; previous producer texture contents
are not reconstructed.

The Standard graph builds only as many mips as its consumers need. SSAO and
Screen Probe short-range AO sample mip zero. GTAO and SSR can read additional
mips. The shared builder uses overlapping floor/ceil footprints at odd
extents so every source texel contributes.

The native Forward path traces opaque reflections in the color draw and
samples the preceding accepted View HDR. Forward Water traces against its
current no-water HZB and color. Deferred Water uses its visibility pass to
supply the ray origin and uses opaque HZB for the hit. Water refraction and
material depth calculations retain a full-resolution device-depth input.
With Forward MSAA, the nearest sample selects the paired refraction color
and depth, while the final Water draw blends into the averaged display resolve.

After-tonemap depth consumers under TAA use a full-output, single-sample
geometry depth pass and the matching unjittered View. Its coverage uses the
same authored deformation, alpha and cull rules, including nearest medium and
Water coverage. This Engine-specific adaptation runs only for an active
depth-reading pass; it adds full-resolution depth storage and coverage raster
work. Dilated temporal metadata is not a geometry-depth source.
Water coverage retains the same graph-owned FoamRT as SLW's depth, color and
velocity passes. Every consumer declares its sampled read of that one producer.

## Screen-space ambient occlusion

Standard enables SSAO by default. Set `settings.rendering.ambientOcclusion` on
the project, or use the corresponding Standard profile field. The project
selects `ssao` or `gtao`; each camera can override `enabled`, intensity, power,
quality, radius, bias and fade range with `AmbientOcclusion`. Omitted numeric
camera fields inherit the project. Set `enabled: false` to disable AO.

| Route | Input and execution | Filtering and output |
| :-- | :-- | :-- |
| Forward SSAO | Single-sample depth, HZB, one raster estimator | In-pass normal-aware quad filter in quality permutations 1 and 2. Full-size visibility uses R8 or the screen shadow mask A channel. |
| Deferred SSAO | GBuffer normals and depth, one to three resolution levels, R16G16B16A16 setup where needed | Depth and normal weighted coarse-to-fine reconstruction, full-size R8 visibility |
| Deferred GTAO | Furthest HZB, default depth reconstruction, native compute raw estimator on storage devices | 5x5 spatial filter, independent per-view history, four-sample full-resolution resolve |

Forward uses SSAO for a GTAO request. WebGL2 runs Forward SSAO as fragment work
and packs its R8 visibility into the existing Cluster integer texture. GTAO's
camera reprojection can use available object velocity. The renderer advances
its history on accepted frames, including when the main AA is off.

Defaults follow desktop UE conventions. `quality` is on a 0-100 scale (50
default), `intensity` is 0.5, `power` is 2, and visibility fades from 30 m to
80 m. SSAO defaults to radius 2 m in view-relative mode; use
`radiusInWorldSpace: true` for a fixed world radius. `levels: 0` disables AO.
GTAO supports `gtao.downsample`, `gtao.useNormals`, and independent spatial and
temporal options.

Standard combines material and screen AO for indirect diffuse and applies
specular occlusion to environment reflection. Direct radiance, emissive, and
screen-space hit radiance keep their respective lighting inputs. The old
`spiral-ssao`, scene-color application and direct-light strength are retired.
Saved legacy pipeline settings migrate at decode. Retune estimator-specific
radius, bias, intensity and sample settings in authored configurations.

Check `renderer.inspect().standardLighting.ambientOcclusion` after submission
for requested and effective methods, physical passes, levels and accepted
history. Use linear HDR paired pixels and a direct-only and emissive-only
control to verify composition. The
UE alignment design
records sampling parameters and desktop renderer comparisons.

## Target and probe lifecycle index

The public target route is one Renderer owner: create a typed `RenderTarget`, create a
`RenderTargetTextureSource` for the material slot, initialize it through its camera writer,
request a readback ticket, draw, await `FrameReceipt.completed`, then call `observe(receipt, ...)`.
The submitted copy binds the ticket to that exact receipt; an unencoded request or another
receipt cannot consume it. Successful observation removes the ticket and releases its
staging buffer while the target remains alive. Failed encoding or submission leaves the request available to
retry. Each pending ticket retains its requested format, mip extent, layer and device
generation. During resize it reads a compatible newly written candidate, or the matching
accepted physical image. If neither matches, observation returns
`render-target-operation-failed` and releases the staging allocation without encoding an
invalid copy; request a fresh ticket for the replacement extent. Copies already submitted
remain bound to their original receipt until observation. A selected `Camera.target` contributes
one capture into `Camera.targetLayer` (0 for a 2D target); `CubeCamera` contributes six real face views to the existing frame graph; a candidate becomes active only after its completed
receipt. Target captures omit material draws that sample the same target, preventing a GPU
read/write feedback loop; other submeshes remain eligible. Color captures draw opaque
surfaces followed by ordinary sorted transparency in linear target space; distance
sorting uses each capture's own camera. Each writer evaluates Fog at its surface
depth, and neither display tone mapping nor output conversion is baked into the
target. Transmission/backdrop media and depth-only feature inputs keep their
separate admission policies. `ReflectionProbe` adds bounded PMREM face/mip work, local box projection, and Skylight
irradiance fallback through the same Standard material binding path.

Use `inspect()` for bounded target/probe counts, pending work, and the last structured failure.
`inspection.reflectionProbes.selection` identifies the selected probe by its complete `entityKey`,
or reports `{ kind: 'skylight' }` for the explicit fallback. `recover()` is meaningful only from `device-lost`; on a healthy renderer its structured
`renderer-state-invalid` result is a guard. Device recovery invalidates old generations and
rebuilds producer-owned physical resources, so old tickets and sources must not be reused.
For the SSR dependency producer, `inspection.reflectionProbes.reflectionFallbackInspection`
is the bounded recovery projection: its `receipt` is the committed source row selected for
the current lighting selection, while `failureStage`, `failureCode`, `expected`, and
`recoveryAction` describe the latest closed failure without exposing a texture, graph, or
device handle. `reflectionFallbackReadback` is the separate completed attachment fact; it
must match the committed row's frame and device generation before it is used as evidence.
The exact public names and stable consumer IDs are machine-readable in
`src/__tests__/render-target-public-schema.json`.

### Explicit ordered target submissions

`draw({ source, camera, targetWrite })` uses the selected camera and existing capture
graph as the sole recording, without acquiring the canvas or adding another draw owner.
`targetWrite` names the target, optional `layer`/`mipLevel`, independent
`clearColor`/`clearDepth`/`clearStencil` flags and optional `clearOnly`. Explicit
writes reject sampled destination feedback instead of dropping the offending draw.
A premultiplied forward output runs the same display-encoded effect tail as
Standard: `after-output` fullscreen programs follow its output transform in plan
order as `encoded-output-effect-N` passes.
`generateMipmaps` on a level-0 write of a 2D target fills the rest of its chain in
the same submission, through the mip passes a planar mirror uses. A receiver that
filters across levels binds a source created with `mipLevels: 'chain'`; a source
without it views its one `mipLevel`.
Each call has its own ordinary FrameReceipt and preparation barrier; a pending
receipt does not establish that the write executed. Submitted replacements can be
sampled by subsequent ordered queue work; completed promotion remains unchanged.
Mip attachments belong to their physical target and retire on the same queue fence.

Explicit cube scene writes require a depth clear when depth is authored: private
capture depth is shared across faces. Color-only clears and readback-only operations
do not retain or draw against another face's depth.

`captureRenderTargetEnvironment(target, { prepareFace })` submits six mip-0 HDR
cube views in native layer order. `prepareFace(layer)` supplies the source, camera
and attachment clear flags. Render only waits for face preparation when a
ready write could not submit. The six submitted face receipts must match the
current cube writes before Render queues the GPU snapshot and native diffuse/PMREM
filter. One filtered lease is returned after the filter fence and face receipt
validation.

`prepareRenderTargetEnvironment(target)` requires six completed mip-0 HDR cube
faces. It snapshots raw radiance GPU-to-GPU and reuses native irradiance/PMREM
kernels without an equirect stage. Its returned source attaches through
`RenderTargetEnvironment` on the Skylight entity, using
`source: world.internSharedRef('RenderTargetEnvironmentSource', lease.source)`. Retain the returned lease while
that source is selected, then call `release()`; prior submitted consumers drain
before its DeviceScope retires. Filtering and binding are separate operations, so
already filtered sources never undergo a second convolution at material binding.

### Framebuffer region snapshot

`renderer.requestFramebufferSnapshot(target, { region, destination?, camera? })` arms a
one-shot copy of a rectangle of this frame's scene color into a 2D public target and
returns a `FramebufferSnapshotTicket`. The next submitted frame records the copy in its own
graph and submission, right after the linear-HDR scene color is final (after scene features,
before post-processing and tonemap). Pass the ticket through
`observe(receipt, { framebufferSnapshots: [ticket] })`: the result carries
`FramebufferSnapshotData` (frame, device generation, camera, region, destination and
source extent) only after `receipt.completed`. Sample the target through an ordinary
`createRenderTargetTextureSource`; it keeps the frame-N pixels until another writer
replaces them.

`aspect: 'depth'` on level 0 of a 2D target with a depth attachment sources the
depth its last scene write left: reversed, 1 at the near plane, and
unfilterable, so the material parameter it binds declares
`sampleType: 'unfilterable-float'` and its program loads texels. A multisampled
target sampled this way resolves sample 0 into a single-sample depth after each
level-0 scene write, as WebGL's framebuffer blit does.

Target colors are `rgba16float`, `rgba8unorm`, `rgba8unorm-srgb`, `r8unorm`,
`rg8unorm`, `r16float`, `rg16float`, `r32float`, `rg32float` and `rgba32float`;
scene pipelines render in the target's own format. WebGPU never multisamples
32-bit float color. A `RenderTargetWrite` may name a `viewport` and a `scissor`
(pixels from the top-left of the written level): draws fill the viewport and are
clipped to the scissor, while a clear still clears the whole level.

`DrawOptions.displayComposition` composes a frame's views over the display
instead of replacing it: the display keeps its pixels outside them, a
`clearColor` fills the whole display first, and a `scissor` clips every view.

- **Color domain: linear-HDR `rgba16float` scene color**, a bit-exact
  `copyTextureToTexture`. The snapshot re-enters the scene as material input, so tonemap
  and output encoding apply once, on the later frame. A final-sRGB source would double
  tonemap and depend on the swapchain's `bgra`/`rgba` format. So the target must be
  `2d`, `rgba16float`, `sampleCount: 1`, `mipLevels: 1`.
- **Source selection**: with `camera` omitted, the source is the single-camera display frame.
  In a `CameraView` composite frame, name the view's camera entity key. Region and
  destination use the chosen scene color's internal pixel grid (see `sourceExtent`).
- **Visibility**: a first write into a staged or resized candidate is promoted after
  completion. An in-place write to an active target is visible to material sampling from
  frame N+1. Observation is one-shot.
- **Failures** are `framebuffer-snapshot-failed` with a closed `detail.reason`:
  - `request-invalid`
  - `target-incompatible`
  - `writer-conflict`: a second pending request, or a camera, capture or view writes the
    same target this frame
  - `source-unavailable`: no matching Standard linear-HDR scene color, for example MSAA
    or an unnamed composite
  - `source-out-of-bounds`
  - `destination-out-of-bounds`
  - `destination-invalidated`: a resize promoted a different physical before observation

  Device recovery and destroyed targets report `render-target-state-invalid` with
  operation `snapshot`. A frame that produced no receipt re-arms the request.
- **Worker publication**: renderer-local targets are snapshotted in publication-mode frames.
  Targets authored through `RenderPublicationTargetOwner.authoring` can't be named on the
  receiving Renderer, so they are not snapshot destinations.
- **Evidence**: `packages/runtime/src/__tests__/framebuffer-snapshot.browser.test.ts` asserts
  retention and RHI Debug replay. Its per-frame cost sampling is opt-in with
  `FORGEAX_SNAPSHOT_PERF=1`, which adds `perf` to `summary.dawn.json`.

### Layered targets: `3d` and `2d-array`

`RenderTargetShape` is the closed union `'2d' | 'cube' | '3d' | '2d-array'`. The layered
shapes name their slice or layer count in `depthOrArrayLayers`; `2d` and `cube` must omit
it, and `renderTargetLayerCount(descriptor)` is the one layer count every writer,
readback and source resolution indexes.

```ts
const volume = renderer.createRenderTarget({
  shape: '3d', width: 32, height: 32, depthOrArrayLayers: 4,
  format: 'rgba8unorm', mipLevels: 1, sampleCount: 1, sampled: true, readback: true,
}).unwrap();
world.spawn(
  { component: Transform, data: { pos: [0, 0, 1] } },
  { component: Camera, data: { ...perspective({ fov: 1, aspect: 1, near: 0.1, far: 40 }),
    target: world.allocSharedRef('RenderTarget', volume), targetLayer: 2 } },
);
const source = renderer.createRenderTargetTextureSource(volume, {
  aspect: 'color', dimension: '3d', mipLevel: 0,
}).unwrap(); // binds a `texture_3d` material parameter; `2d-array` binds `texture_2d_array`
const ticket = renderer.requestTargetReadback(volume, { mipLevel: 0, layer: 2 }).unwrap();
```

- **Admission** is structured: `3d` extent and slice count are checked against
  `maxTextureDimension3D`, `2d-array` layers against `maxTextureArrayLayers`, and every shape
  against `maxBytesPerTarget`: the full single-sample color mip chain, any additional
  MSAA color attachments, and one shared single-layer D32S8 depth attachment. The budget
  counts every admitted mip extent, including rectangular tails, and includes writer
  depth storage even when the descriptor omits `depth`. `3d` accepts only `sampleCount: 1`, and formats must be renderable.
- **Writers** select one layer with `Camera.targetLayer`. An out-of-range layer returns
  `render-target-layer-invalid` (`operation: 'write'`); two writers on the same layer are a
  `duplicate-target` rejection. The writer pass attaches a single-slice `2d` view for a
  `2d-array` layer, and the `3d` view with `depthSlice` for a volume slice. This mirrors
  Three.js r184 `RenderTarget3D` / `RenderTargetArray`, whose WebGPU backend maps
  `activeCubeFace` to `depthSlice` or `baseArrayLayer` in `_getRenderPassDescriptor`, and UE
  `UTextureRenderTargetVolume` / `UTextureRenderTarget2DArray`
  (UnrealEngine@71fe36a `TextureRenderTargetVolume.cpp`, `TextureRenderTarget2DArray.cpp`).
- **Budget:** the per-frame `Camera.target` budget counts targets, not writers. Every
  distinct-layer writer of the selected target records in the same frame. With the current
  budget of one target, a second layered target gets its capture in a frame where it is
  the only target with writers (selection is ordered by entity key and does not rotate).
  Each same-frame writer of one target owns its capture view uniform, so every layer
  records its own camera.
- **Sources** are dimension-exact: a `3d` or `2d-array` source binds only a parameter of
  the same dimension. Until the first write is promoted, the material samples a
  dimension-correct neutral fallback view.
- **Readback** copies one `layer` (the `3d` depth slice or the array layer), and the data
  echoes it. Resize, device recovery and generation invalidation follow the 2D rules above.
  Feedback exclusion also holds per target: a capture into any layer omits draws that
  sample the same target, so the other layers keep their content.
- **Evidence:** `packages/runtime/src/__tests__/render-target-layered.{dawn,browser}.test.ts`.
  They run 60 frames, check per-layer readbacks and material sampling, capture an RHI Debug
  tape, replay it on a fresh device, and apply a `depthSlice` falsifier.
  `render-target-layered-rhi.browser.test.ts` checks per-slice and per-layer attachment
  writes on both the `rhi-wgpu` and `rhi-webgpu` backends.

### Dynamic reflection probes

```ts
const probe = world.spawn(
  { component: Transform, data: { pos: [0, 1, 0] } },
  { component: ReflectionProbe, data: {
    halfExtents: [5, 3, 5], resolution: 128,
    updateIntent: REFLECTION_PROBE_UPDATE_ON_CHANGE,
  } },
).unwrap();
// Explicit invalidation also works for a once probe.
const current = world.get(probe, ReflectionProbe).unwrap();
world.set(probe, ReflectionProbe, {
  invalidationVersion: current.invalidationVersion + 1,
}).unwrap();
```

| Update intent | Trigger |
|:--|:--|
| `REFLECTION_PROBE_UPDATE_ONCE` | Initial capture, explicit invalidation, or probe movement |
| `REFLECTION_PROBE_UPDATE_ON_CHANGE` | Above, plus retained scene/material/geometry or light/environment changes |
| `REFLECTION_PROBE_UPDATE_CONTINUOUS` | Start another capture after the previous candidate completes |

The renderer shares **one capture face or one PMREM step per submitted
frame across all probes**, round-robin. A PMREM step filters two faces and copies
their tiles to the next level's input. A 64-pixel probe needs six raw faces plus
27 filtering steps (nine levels); the default 256-pixel probe needs 33 filtering
steps (eleven levels), for 39 completed submissions after pipeline readiness. Multiple probes
share that budget. This is amortized realtime updating, with visible latency;
it does not provide a fresh six-face snapshot every display frame. Changes
arriving during a cycle coalesce into the next cycle rather than starving
publication. Video and time-driven shader changes require continuous mode or
explicit invalidation when their producer does not update scene change evidence.

A complete candidate swaps atomically after successful GPU completion. Each
recording attempt settles its probe tickets, including early native preparation
barriers before submission. Failed submissions retry the same step, and stale
device-generation completions cannot publish. A moving probe uses Skylight fallback until a capture at its new center
is ready. Each face sees the retained authored scene, including objects outside
the display camera; authored hidden objects stay excluded. Probe specular keeps
the global Skylight diffuse color, intensity, and rotation. Shared materials
select probes independently for each object. CPU receiver selection binds one
ready local capture or the default reflection environment from Skylight.
Both use the same specular prefilter slot, also used by clearcoat. The sky SH
continues to supply diffuse lighting. Receivers crossing a probe volume boundary
change environment at the next CPU selection. Box projection applies inside
the selected box. Deferred stores the selected receiver address in the GBuffer
and groups local captures into resident PMREM arrays or overflow draws.

Raw atmosphere faces evaluate the shared spherical transport kernel at the probe
centre, with a retained medium/solar generation. Their own camera and frozen sun
also drive capture lighting and directional CSM; a moving display sun cannot mix
new shadow matrices with old solar radiance. The display-only disc stays out of
probe IBL. Each in-flight cycle finishes before newer changes start a new one.
Other sources use the authored `SkyboxBackground` or Skylight environment.
Atmosphere changes invalidate `on-change` probes through the selected environment
signature; display-camera-only changes do not.
Environment asset readiness precedes capture. Camera-cube orientation is normalized during PMREM
production; runtime probe sampling does not apply the image-IBL Y conversion.
Place capture centers in empty space, away from the interior of opaque objects.

Fallback source receipts publish only after the actual graph output completes
on the GPU. Normal rendering performs no fallback pixel readback or hashing.
Set `captureReflectionFallbackReadback: true` on `createApp` / `createRenderer`
only for diagnostics that need `reflectionFallbackReadback`: this copies,
maps, validates and hashes the full HDR attachment each submitted frame.
Source receipts contain selection facts; the optional readback receipt contains
actual sampled pixel evidence. Submission failure preserves compatible LKG,
and stale device or source completions cannot publish either kind of receipt.

The selected probe is admitted per object, but its influence is evaluated per
shaded pixel. Pixels outside `halfExtents` use the global Skylight specular map;
the outer 10% of the box blends into that source. The global texture stays
resident alongside the local cube, including GPU-driven and custom Surface
materials. Changing either resource invalidates material binding reuse.

`boxProjection` defaults to `false`, as a general captured cubemap has no known
wall geometry. Set it to `true` only when `halfExtents` also describes a room's
reflection proxy. A small influence box around an outdoor object is not a room
proxy: forcing that correction can reflect the wrong surface even for an
otherwise valid ray. The SSR demo exposes independent SSR/probe controls and a
**Plane + cube** fixture; the Objects fixture keeps every object resting on its
floor and contains the probe receiver within the influence box.

Resolution is an actual power of two from 16 through 256. The 64 MiB admission
budget counts the raw cube, two filtered cubes, and depth attachments, with at
most 16 probes; at 256 pixels the byte budget admits five. Start at 64 or 128 for
frequent updates. `inspect().reflectionProbes.updates` reports intent, requested
and captured revision, active generation, pending work, and completion latency.
The SSR fallback source identity includes the active probe generation, so a
new environment invalidates stale SSR history. Probe capture, SSR ray tracing,
and SSR composition remain separate observable work.

## Stable inspection and dark-gradient evidence

Progressive disclosure is intentional: read Camera configuration first, then
the graph facts, backend facts, and finally the stable observation identity.
The JSON-safe `RenderInspection` projection keeps renderer lifecycle facts and
the output contract in separate named subtrees. Read `renderer.inspect().output`
for output facts; do not infer output state from renderer-level fields:

| Field | Meaning | Owner |
|:--|:--|:--|
| `output.outputTransform` | `forgeax::standard::output-transform` | Standard post chain |
| `output.displayEncoded` | final output is display encoded | Output Transform |
| `output.intermediateFormat` | linear intermediate format (`rgba16float`) | Standard target owner |
| `output.surfaceStorage` / `output.surfaceDisplay` | raw storage and display surface formats | surface adapter |
| `output.endpoint` | `surface.storage.raw` | backend adapter |
| `output.capability` / `output.error` | structured availability and recovery facts | RHI/render surface |
| `observation.observationId` / `frameId` | stable correlation refs | renderer observation owner |

### Perspective angles

`perspective({ fov, aspect })` takes a vertical angle in radians. Convert degrees
explicitly, for example `(74 * Math.PI) / 180`. The factory and shared lens
projection reject non-finite or out-of-range Float32 angles with
`CameraError.code === 'camera-projection-invalid'` and `detail.field === 'fov'`.
The valid range is strictly between zero and `Math.PI`; passing `74` directly
must not silently produce an inverted projection. Orthographic cameras keep
their unused FOV sentinel.

### Auto exposure and 3D LUT authoring

Exposure is a Camera-owned closed union. Manual exposure is a finite
non-negative multiplier. Auto exposure carries a positive fallback, EV
compensation, bounded EV range, and non-negative adaptation rates. The renderer owns the GPU receipt,
but the author owns the Camera input. `perspective()` / `orthographic()` project
the exposure union into the Camera's numeric SoA columns; `world.set` consumes
that POD, not the authoring union directly.

Use `exposure: { kind: 'manual', multiplier: 1 }` for a fixed comparison camera
when judging material colors or character appearances. Auto exposure meters the
whole image with center weighting. A small subject on a dark stage can get
brighter as adaptation settles. Compare completed frames at fixed exposure
before changing light intensity, material colors, or tone mapping.

| Live device capability | Auto-exposure behavior | Inspection |
| --- | --- | --- |
| Compute and storage buffers | GPU metering and adaptation | Committed GPU receipt after submit |
| Either capability unavailable, including `wgpu-webgl2` | Render with the authored `fallback`; no metering buffers or compute passes | `actualState: 'fallback'`, zero metering cost and a structured capability failure; no committed GPU measurement |
| Resource allocation or recording fails on a capable device | Preserve the ordinary structured render failure | Inspect the original cause; capability fallback does not suppress operational errors |

The renderer evaluates admission for the live device generation without changing
the Camera or saved preferences. Device recovery can therefore resume metering
when the replacement device supports it.

For example:

```ts
world.set(camera, Camera, perspective({
  fov: Math.PI / 3, aspect: 16 / 9,
  exposure: { kind: 'auto', fallback: 1, compensationEv: 0,
    rangeEv: [-4, 4], rates: [2, 1] },
})).unwrap();

const output = renderer.inspect().output;
if (output.autoExposure?.receipt.committed !== true) {
  throw new Error(output.error?.hint ?? 'auto exposure is not committed');
}
```

Color grading consumes an ordinary managed 3D `TextureAsset`. Create it through
`assets.create` or load it from Pack/Catalog, then bind its handle to the Camera.
Asset edits use the existing texture change and residency path. LUT bindings
reuse the accepted native texture; a replacement keeps any in-flight version alive.
Both standalone and fused tone/LUT passes read the current frame's accepted binding.
Changing texels reuses the graph and pipeline layout; changing LUT dimensions rebuilds
the graph's imported texture descriptor.
The LUT is a display LUT, as in UE's LDR grading (`PostProcessCombineLUTs.usf`): the
tone-mapped colour is sRGB-encoded, indexed at texel centres (`c * (N - 1) / N + 0.5 / N`),
and the texels are read as sRGB-encoded output. A standard `.cube` identity is therefore a
no-op, and the strength blend happens in linear.

> [!NOTE]
> Render Workers resolve the LUT through the accepted asset publication.
> A source GUID is optional. Inspection reports its source key when supplied,
> otherwise the resource scope and handle identify the runtime-created LUT.

```ts
world.set(camera, Camera, {
  colorLut: lutHandle,
  colorLutStrength: 0.75,
}).unwrap();
const lut = renderer.inspect().output.standardLut;
// Match lut.sourceKey and lut.receipt.frameId to the submitted FrameReceipt.
```

`output.autoExposure`, `output.standardLut`, and `output.error` are detached
facts. A fallback or last-known-good row is a recovery observation, not proof
that a physical Browser/Dawn workload or timing gate completed.

`renderer.inspect()` and `renderer.observe()` never carry ROI pixels, scanlines,
brightness or level metrics. The hello-fxaa `hello-fxaa/dark-gradient/v1`
fixture report owns those fields and records the fixed camera, low-light scene,
800x600 resolution, 60-frame schedule, ROI, scanline, backend/lane, surface
formats, pixel hash, validation errors and mutation falsifiers.

The report gates are explicit: unique-color ratio $r_U \ge 0.75$, level ratio
$\ge 0.70$, mean absolute channel delta $\le 2/255$, parity $\ge 0.95$, and
non-black pixels with zero validation errors. The three local-only falsifiers
(coarse 16-code quantization, missing OETF, and duplicate OETF) each exercise
their original pixel-quality gate. Missing Browser, Dawn or WebGL2 evidence remains
`insufficient-evidence`; a screenshot, RhiNull topology result or M3 surface
contract is not a pixel proof.

## Direct-light parity contract

The direct-light proposition is: one public `DirectionalLight`/`PointLight`/
`SpotLight` semantic snapshot must produce the same analytic result in every
Standard capability lane. The authority is the revision-pinned
[`three-r184-finite-range-authority.json`](../../apps/parity/color-lighting/cases/direct-light/calibration/three-r184-finite-range-authority.json).
It is `ready` only when its Three revision, source hash, config, and expected
samples are present. Missing authority or paired GPU captures is `blocked`; do
not repair that state with a multiplier, a backend profile, or a demo asset.

Run the focused contract checks with:

```sh
pnpm exec vitest run apps/parity/color-lighting/src/analytic/__tests__/three-r184-finite-range.test.ts
pnpm exec vitest run apps/parity/color-lighting/src/integration/__tests__/light-snapshot.test.ts
```

The public mapping is deliberately small:

| Fact | Contract | Owner or evidence |
|:--|:--|:--|
| World scale | `1` world unit is `1` meter | Light components and glTF bridge |
| Exposure | `1` by default; applied after lighting at tone/output | Camera tone contract and paired capture |
| Intensity | Directional uses lux; point and spot use candela | `DirectionalLight`, `PointLight`, `SpotLight` |
| Color | Linear RGB; no hidden global multiplier | Light snapshot and buffer layout |
| Range and decay | Positive range is meters; `Infinity` means no cutoff; Point and Spot `decay` are finite non-negative f32 exponents, default `2` | Three r184 authority |
| Cone | KHR radians import to component degrees; snapshot stores `cosInner` and `cosOuter` | glTF bridge and extract |
| Direction | KHR local `-Z` after world rotation; extract normalizes once; downstream shaders consume the result | Extract snapshot and Standard shaders |

`PointLight.decay` and `SpotLight.decay` control the distance power independently
of intensity, range, and cone. `0` keeps the finite-range window, `2` gives the
inverse-square response, and fractional values such as `1.4` are supported.
World extraction validates before f32 projection. Publication admission rejects
invalid exponents. Forward, Deferred, flat receivers, scene captures, volumes,
and ray reference consume the projected exponent. Changing decay invalidates selected
volume-light history. Default `2` retains the existing division path and each
consumer's safety floor (`1e-4` squared distance for surfaces, `1e-5` for local
volume integration); these near-light clamps are not Three's `0.01` denominator.

The runtime finite-range factor is the Three r184 squared window:
`clamp(1 - (d / c)^4, 0, 1)^2`. The KHR
[`three-r184-khr-calibration.json`](../../apps/parity/color-lighting/cases/direct-light/calibration/three-r184-khr-calibration.json)
curve is an explicit unsquared import/reference curve only; it is not a
substitute for the runtime authority. The squared and unsquared samples are
kept separate so a replacement remains a visible falsification.

For a blocked case, inspect the authority fixture first, then the normalized
light snapshot and the independent Forge/Three captures. The parity report
must retain `provenance`, `captures`, `raw hash`, `analyticMax`, `roiMax`, and
`verdict` for each backend x pipeline x case. A same-canvas self-comparison or
analytic-only green result is not direct-light parity evidence.

## Transmission and refraction route

Standard material transmission is consumed through the existing renderer path. Ordinary transparency
and transmission share one sorted sequence: draw the prefix before its first transmitting material,
copy the backdrop (with optional rough mips), then draw the suffix. Explicit depth-write and blend
state remain authoritative; native transmission still defaults to depthWrite=false. An authored
`LightMode: TransmissionBack` pass requests a separate backdrop and all back draws before this
sequence, allowing double-sided transmission fronts to see their backs. Weighted OIT and single-layer
medium retain their existing composition. `renderer.inspect().transmission` describes the primary
front backdrop; the graph capture exposes additional back work and resources.
Use the returned `extent`, `format`, `mipCount`, `bytes`, capability, lifecycle, and recovery fields as
the evidence source; do not create an app-local backdrop or parse diagnostic messages.

Smooth and rough refraction share the same Standard material contract. Roughness selects the renderer
owned mip path, while edge/TIR fallback resolves to environment and then unrefracted color. The direct
and clustered lanes consume the same topology and one submit.

## Layered texture mip generation

Generated mips of an authored `2d-array` texture cover every array layer in
eager upload, synchronous residency, and recovery preparation. Each layer keeps
its own mip chain and sRGB conversion. Residency uploads and managed texture
region edits record pending mip work before scene commands in the Renderer’s
single submission. Repeated edits coalesce per texture; a rejected submission
keeps that work for retry. Recovery retains its explicit submission boundary.
Packed mip uploads and `3d` mip-policy validation retain their existing paths.

## Standard sampled-texture budget

WebGPU guarantees 16 `maxSampledTexturesPerShaderStage`, counted per stage across
every bind group. An opaque Standard draw uses exactly that: 13 material textures
plus 3 View textures. The dedicated transmission layout adds transmission,
thickness, and backdrop textures and needs 21; the renderer selects it whenever the
device admits 21.

On a 16-texture device a transmissive Standard material compiles the
`TRANSMISSION_SHARED_SLOTS` variant instead. Transmission rebinds into the
`metallicTexture` pair, thickness into the `roughnessTexture` pair, and the
backdrop into the `alphaTexture` slot, so the layout and variant count stay the
same. A transmissive material that also authors one of those split scalar maps
cannot share them: it renders without refraction and the renderer reports
`MaterialSampledTextureBudgetExceededError` once per material per renderer, with
`detail.limit`, `detail.required`, and `detail.conflicts` naming the blocking
maps. Remove the named maps (packed metallic-roughness and base-color alpha still
work) or run on a device with 21 sampled textures.

`materialSampledTextureBudget(world, assets, handle, limit = 16)` resolves the
authored material passes and values with the recorder's texture-mask and transmission
admission kernels. This read-only query needs no Renderer, shader program selection
or compiler context, including for published cooked materials. It returns `{ limit, required,
transmission: 'none' | 'dedicated' | 'shared' | 'exceeded', conflicts }`, or
`undefined` for custom shaders, which own their layout. `asset.material.preview`
publishes the portable-limit result as `sampledTextureBudget` next to its oracle.

Known limitation: the shared-slot variant covers the runtime
`forgeax::default-standard-pbr` program only. A cooked Standard root with its own
program identity keeps its declared layout (the complete physical root needs 26)
and stays fail-closed at material pipeline admission below that limit.

The limit is a per-stage sum, so moving the backdrop into the View group would not
free a slot; the shared-slot variant is the whole low-limit answer.

## Preintegrated Skin

Select `shadingModel: 'preintegrated-skin'` through `Materials.surface`. Each direct light adds a preintegrated RGB scattering response controlled by linear `subsurfaceColor` and `subsurfaceOpacity` in [0, 1] (default 0.35). Higher opacity narrows scattering. RGB zero gives an exact Default Lit control. Both mesh and skinned Surface programs use the same `surface.subsurface` multiplier. The compact Deferred base attachments stay at 24 B/pixel. Full Deferred widens the lighting context from one word to two while a colored subsurface writer is present. The skin model alone schedules no screen-space diffusion. [Scanned head comparison](../../apps/preview/research-head/README.md)

## Subsurface Profile

Use this opaque Surface shading model for skin in single-sample Deferred views.
The built-in profile is sufficient for a first material. A shared
`subsurface-profile` asset can supply linear RGB surface albedo and RGB mean
free path in millimetres. A material instance can override the profile GUID.
The optional linear red-channel `scatterMaskTexture` multiplies `scatterMask`.
Values at or below 0.10 select ordinary surface lighting at that pixel.

```ts
Materials.surface({
  shadingModel: 'subsurface-profile',
  baseColor: [1, 1, 1, 1],
  baseColorTexture: faceAlbedoGuid,
  normalTexture: faceNormalGuid,
  roughness: 0.43,
  profile: skinProfileGuid,
});
```

The renderer evaluates direct and indirect diffuse lighting without pigment,
integrates normalized Burley diffusion in screen space, multiplies the result by
the center pixel's linear pigment, and adds it to the unfiltered specular and
emission. Projection uses physical depth, camera lens and render extent. Low
and high quality use 24 and 48 deterministic radial taps respectively. Both
run at render resolution. The active view uses a full-size RGBA16F separated
lighting target and a small uniform buffer. With the default GBuffer, the lighting
pass stores the validated Profile row in the alpha channel of that target.
The diffusion kernel reuses it when checking neighboring taps. The default GBuffer remains
24 bytes per sample. Up to 16 distinct quantized spectral shapes are admitted
per view. Scene units are metres. Supported shape distances are quantized to
12/255 mm. Forward, MSAA and blended surfaces have no screen-space profile
path. The separate `subsurface` model supplies ordinary per-light transmission.

## Diffuse transmission (thin foliage)

`diffuseTransmission`, `diffuseTransmissionColor`, and their two optional textures are a Standard
physical layer following `KHR_materials_diffuse_transmission` on ordinary Standard materials. For
UE-style leaf lighting, select `Materials.surface({ shadingModel: 'two-sided-foliage', ... })`.
The glTF layer implements the thin-surface model of the Three.js
diffuse-transmission ports. Light arriving at the back face
(`N·L < 0`) contributes `tint · max(-N·L, 0) / π` times the light radiance, and the environment adds
irradiance sampled along `-N`. Energy is split, not added: the front diffuse lobe keeps
`1 - factor` and the transmitted albedo is `factor · (1 - metallic) · tint`, so a leaf never outputs
more than its incident light. No backdrop copy, refraction, or extra pass is involved; the lobe runs
inline in the Forward and clustered Standard evaluators for directional, point, spot, rect-area, and
IBL lighting, and each light's shadow visibility scales the transmitted term too; the directional
shadow receiver flips to the lit face for a back-lit pixel.

The scalar pair is evaluated by every Standard root, including the engine-owned
`forgeax::default-standard-pbr` that `Materials.standard({ diffuseTransmission, diffuseTransmissionColor })`
selects: its fixed row always carries both scalars, so the root compiles `DIFFUSE_TRANSMISSION_AVAILABLE`
and branches on the factor (no shadow or lobe work for factor zero). It is not an optional static
switch; authored values are kept unless `staticSwitches.diffuseTransmission` is explicitly `false`.
Author foliage with `renderState.cullMode: 'none'` so both sides rasterize.

Deferred uses Unreal's Two-Sided Foliage encoding and keeps the material on the G-buffer. A scalar-only
layer keeps its `deferred` pass. The full layout stores the factor in `normal_roughness.y` bits
24..31 (decals preserve them) and the square-root-coded tint in the custom-data word
(`lighting_context.y`, subsurface weight byte zero). The word exists only while a bound Deferred
material transmits or subsurface is active (`RenderPipelineTopology.deferredDiffuseTransmission`, the
lighting context widens from `r32uint` to `rg32uint`, 4 bytes per pixel); other frames keep the
24-byte layout. The compact Default GBuffer writes model 6 (Two-Sided Foliage) with tint and factor in
D. The Deferred light pass decodes the same split and lobe as Forward, including the shadowed back-lit
sun and local lights, and agrees with Forward to 8-bit quantization. One custom-data word exists per
pixel, as in Unreal: a material with both active subsurface and diffuse transmission keeps subsurface
on Deferred.

### Occlusion of the transmitted environment

The environment light transmitted along `-N` is occluded exactly like the front indirect diffuse:
both are multiplied by the material occlusion (`occlusionTexture` with `occlusionStrength`) and the
screen AO (SSAO/GTAO) on Forward and Deferred, as Unreal's `SkyLightDiffuse` scales its Two-Sided
Foliage `SubsurfaceLighting` by the same `AmbientOcclusion`. Godot's `backlight` transmits only
direct lights, and Three.js has no diffuse transmission. There is no volumetric sky visibility (no
distance-field AO), and screen AO only sees occluders inside its screen radius, so a tree crown does
not shade its own interior on its own: under a strong `Skylight`, every card transmits the full sky
behind it and a crown reads flat. Vertex colours tint `baseColor` only (glTF `COLOR_0`), never the
transmission tint, so occlusion baked into vertex colours leaves the transmitted lobe unoccluded.
Author crown occlusion as occlusion instead (`occlusionTexture`; `coordinates.set` selects
another UV set per slot), so both lobes receive it.

The browser gate `runtime/src/__tests__/diffuse-transmission-output.browser.test.ts` checks that the
transmitted sky scales with material occlusion on both paths.

Layers the selected program cannot evaluate are never silent. Extraction routes one
`material-layer-unsupported` warning per World and material publication
(`RenderSystem.extract (material-layer-unsupported)`): `layer-free-root` names clearcoat, sheen,
anisotropy, iridescence and physical textures (including `diffuseTransmissionTexture` and
`diffuseTransmissionColorTexture`) on the engine-owned root, and `custom-data-owned-by-subsurface`
names Deferred transmission dropped for an active subsurface profile. Textured or multi-layer roots
use a cooked Standard alias whose module id contains `::standard-` and whose parameters declare
the canonical five user-region textures plus the layer names; its authored physical textures take
the compacted bindings from 68 upward, and such a physical root stays Forward-only.

Authored physical Standard roots use the canonical material cooker. Storage variants
publish direct and scene-index programs with reflected artifact receipts; skin roots
retain the Skin task ABI (binding 1 task output, binding 2 task address). Clustered lighting, Rect LTC and probe bindings follow the
selected program's contract. Opaque and MASK materials can use the GPU lane when
geometry, bounds and device limits admit it. Blend, backdrop transmission and
unsupported custom contracts retain their documented CPU paths. Color aliases may
compact their texture bindings; the default shadow writer uses the canonical Standard
material layout. Inspect lane admission and `shadowRaster` rather than inferring a lane
from the logical shader id.

### Factor semantics: a split, not an extra term

For a white-ish, non-metallic surface the factor partitions the diffuse energy that passes the specular
interface: reflected `(1 - factor) · baseColor`, transmitted `factor · tint`, absorbed the rest. In a
uniform white environment every side of a white leaf therefore returns the same radiance for any
factor. `factor = 1` is an ideal lossless diffuser (frosted paper, a lamp shade), not glass: it keeps no
image of what is behind it. See-through surfaces use the specular `transmission` layer
(`KHR_materials_transmission`) instead. Real leaves sit around `factor` 0.3-0.6 with a saturated tint.

Unreal's raster two-sided foliage (`TwoSidedBxDF`) and Subsurface models are additive instead: the full
front diffuse lobe stays and `SubsurfaceColor` transmission is added on top, so a white leaf under a
white sky outputs about twice its incident light. Unreal's path tracer corrects this by renormalizing
front and back albedo when their sum exceeds 1 (`AdjustPathTracingTwoSidedColorBalance`). To migrate an
Unreal foliage material to that balanced result, with `|c|` the largest channel of `c`:

```text
S         = max(1, |Base| + |Sub|)
factor    = |Sub| / (|Base| + |Sub|)
baseColor = Base / (S · (1 - factor))
tint      = Sub / (S · factor)
```

so that `(1 - factor) · baseColor = Base / S` and `factor · tint = Sub / S`. Unreal normalizes by the
largest channel of `Base + Sub`, which equals `S` whenever both colours peak in the same channel (green
leaves); otherwise clamp `baseColor` and `tint` to 1. Do not port its GGX back-scatter peak (`D_GGX(0.36, ·)`, about 2.46 at the
peak): it concentrates transmitted energy without a matching front-lobe loss. The directional term
stays Lambertian.

Evidence: `apps/hello/foliage-transmission` runs an opaque control, a uniform leaf, and a
texture-masked leaf with both lights behind them, then a white furnace: white panels at factors 0, 0.5,
and 1 under a uniform Skylight must match an opaque white control. Its Dawn smoke is falsified by
`FALSIFY=no-transmission` and by `FALSIFY=additive` (the Unreal composite), and its browser smoke checks from the RHI Debug tape that the bound pipeline
uses the diffuse-transmission module and the 68/69 layout, then compares live pixels with a fresh Dawn
replay. `pnpm --filter @forgeax/hello-foliage-transmission perf` pairs the factor-0 and factor-1 lanes
on the same alias against canonical Standard.

## Particle feature boundary

Particle rendering is provided by
[`@forgeax/engine-vfx-render`](../vfx-render/README.md). This package owns the
generic RenderFeature host, prepared graphics resolver, pipeline readiness
contract, and structured renderer errors; it does not own VFX simulation or
particle asset authoring.

The compiled feature graph retains topology and graph-imported buffers.
Material bind groups with frame-owned uniform buffers resolve from the accepted
plan at record time; their queue-fenced leases do not require a new graph.
Frame-owned vertex and index uploads are graph imports and still replace the
graph before the old allocation can retire.

## Deferred lighting evidence

`gbufferFormat: 'default'` explicitly selects the Default GBuffer Format for
Standard Deferred, with a fixed 24-byte color attachment layout. It uses the UE 5.8.1 legacy Default Lit channels
for dynamic lighting. Four packed integer targets retain the A–D channel
widths, and SceneColor retains RGBA16F. Non-default receiver masks enable a
separate R32Uint lighting-channel target. The shader derives neutral dielectric
F0 from the eight-bit Specular field. The configured layout stays fixed when
the channel target is added or removed.

This profile currently admits Default Lit writers and automatically biased
directional Vogel PCF with `deferredDirectionalShadowReceiver: 'projected'`.
Requests that require other GBuffer payloads or readers report a view error.
Deferred SSR uses A for the shading normal and B for roughness. Its trace,
temporal, and composition sources must publish the Default GBuffer contract.
The existing Standard Deferred profile retains its versioned full layout.

Deferred lighting validation is consumer evidence, not a Render production
subsystem. The learn-render smoke exercises the Standard clustered path and
the profiler captures bounded CPU ownership evidence; the WebKit fallback
gate exercises the browser delivery path. Runtime inspection uses the public
`inspect` and `observe` projections. Render does
not expose a timing controller or a second membership-specific API.

## Temporal super resolution

`ANTIALIAS_TSR` selects the separate 1x-history TSR resolver. Compute/storage-texture
devices retain cooperative workgroup caches; HDR devices with at least three color
attachments use the fragment/MRT lane, including WebGL2. Both lanes share the same
analysis, reconstruction and successful-submit history contract. TAA remains available; TAA at reduced input size is
TAAU. TSR shares temporal view, jitter, scene data and successful-submit history
ownership, and adds opaque Guide, input-domain shading/flicker analysis and
output-domain reconstruction. It never silently falls back to TAA.
Under TAA or TSR the display View carries UE's automatic material texture mip bias
(`-0.3` plus `log2(internal/output)`, floored at `-2`; `View.surfaceMipBias.x`), and the
jitter sequence is sized for the resolution fraction (TSR rounds up to a prime).

TSR writes `rgba16float` history color. The current write also supplies the
resolved HDR image to downstream post passes. Reprojection samples its RGB
and this frame's output carries scene alpha. Two four-byte RGB histories plus
one eight-byte resolved RGBA image would still use 16 bytes per pixel and add
a full-resolution write with separate storage-texture support.
See the TSR guide
for the API, selected formats, memory formula, support boundaries and validation.

## TAA accumulation and private stability

Motion weighting follows Three r184 TRAA/TAAU: UV velocity converts to input
pixels, and 128 pixels of movement selects current color fully. Subpixel motion
uses the same fractional-pixel correction. Default current weights are 0.05
(TAA) and 0.025 (TAAU). The depth threshold remains in this engine's linear
view-distance units; Three's normalized-depth constant is not interchangeable.

TAA reconstructs unjittered current color, validates reprojected depth, and
accumulates HDR using luminance-preserving compressed-domain weights. Nine-tap
Catmull-Rom history reconstruction avoids repeated bilinear blur during camera
motion; accepted history still passes the current YCoCg neighborhood bounds. History
depth validation recognizes mixed current-depth coverage, following Three's
TRAA edge exception: background/geometry and depth-discontinuous 3x3 edges
may retain clipped history instead of alternating between accumulated and
raw current color. Uniform-depth disocclusion, absent current geometry,
out-of-bounds reprojection, invalid global history, motion and reactivity
retain their rejection or weighting behavior. The GPU coverage regression
executes the complete resolve, including the non-edge negative cases.
History clipping uses YCoCg bounds. After eight accepted stationary frames, its bounds
cover the texels supporting the reconstructed neighborhood; motion, rejection,
or reactivity resets that private age. The history still updates every frame:
this is not a frozen screenshot or an appearance acceptance claim.

At reduced internal resolution, Standard's existing output-domain coverage pass
writes `SceneTemporalV1` (`rgba16float`) instead of a binary mask. TAAU validates
geometry and reprojects motion/depth at output size, while radiance stays at
internal size. Its nearest-geometry footprint follows the actual aligned scale
and is bounded to radius three; unsupported output pixels reject history.
At every scale, the current radiance load selects the actual jittered sample
before temporal integration. Filtering current again adds another tent footprint
that broadens thin lines and attenuates textured detail. History remains filtered
for reprojection. Stability always addresses its output-sized texture. During the
first eight stationary samples after a TAA or TAAU stop, local age caps accumulation
weight, retaining one accepted prior sample on the first frame; an old global
frame index cannot retain 95% of the moving reconstruction. Moving and reactive
samples keep their existing weighting.

This changes the existing transient coverage color attachment from one to
eight bytes per output pixel, adding `7WH` descriptor bytes when TAAU is active
(55.371 MiB at 4K). It adds no pass or persistent history surface. The maturity
carrier compares all four scales against an independent 4x4 spatial HDR
integration, with local flicker, line energy, gradients and recovery gates:
`node apps/hello/taa/scripts/smoke-maturity.mjs quality|texture|motion|capture`.
Physical timing and overlap diagnostics use its `performance`, `hotspot` and
`resources` modes; prepare the canonical shared shader inputs first. Timing
results are workload dependent: an output-sized geometry gather costs more
than native TAA even when reduced scene work lowers the complete frame interval.

The private age continues to 128 accepted stationary frames without another
surface. History weight starts at 0.95 for TAA and 0.975 for TAAU through frame 64, then smoothly rises to
0.99 by frame 128 to reduce residual phase response. The eight-frame clipping
footprint remains unchanged. Clipping relaxation runs earlier, from accepted
frame 8 through frame 64, while the initial history weight still permits responsive
accumulation. Releasing it only after increasing history weight preserves a
biased clipped mean and causes prolonged static drift. Once settled, a single phase's unsupported
color does not erase accumulated subpixel coverage: clipping resumes only
after eight consecutive unsupported samples in the same signed dominant RGB
direction. Finding support or reversing direction breaks that streak.
Persistent unmarked color changes therefore restore color clipping within one
complete jitter cycle. This color correction preserves the accepted stationary
age and its reconstruction footprint; it must not collapse the next frame's
neighborhood from 5x5 to 3x3. Motion,
reactivity or rejection immediately reset
the age and restore fast recovery; this delay is necessary because zero
velocity alone does not establish settled radiance.

An optional secondary-source reactivity texture joins the scene reactive lane
before history weighting and stability counting. Standard forwards SSR's
existing hit-source mask through a typed sampled read; TAA takes a conservative
7x7 maximum at that texture's resolution. This covers the measured vacated
reflection edge missed by the former radius-one footprint; it is a bounded
dilation, not an arbitrary-speed reflected-motion guarantee. Reflected source motion can therefore
reset a stationary receiver without changing the receiver's velocity or depth.
The disabled path binds existing temporal data but does not sample it as a mask;
no extra texture or pass is allocated. The 658-frame Browser and Dawn feedback
variant checks secondary-motion reset and recovery; Dawn additionally verifies
a failing control that ignores the mask. Each cyclic input step checks the
Karis recurrence from the actual stored history against its adjacent FP16
values; an independent infinite-precision tail detects accumulated bias.
The premature high-weight counterexample must also fail. This does not establish visual
convergence or ghost-free SSR.

Color writeback stochastically selects adjacent representable FP16 values before
attachment conversion. This prevents consistently downward conversion from
accumulating a dark history bias without widening the history textures. Its
deterministic pixel/frame hash shares one RGB threshold, leaves alpha and
temporal metadata unchanged, and does not freeze the jitter sequence. Browser
and Dawn run the same 528-frame raster-feedback regression against an analytic
compressed-HDR recurrence; this precision gate is not visual acceptance.

| Ping-pong history | Format | Consumer |
|:--|:--|:--|
| Color | `rgba16float` | TAA and downstream HDR processing |
| Motion, depth, reactivity | `rgba16float` | Unchanged `temporal-v1` metadata, including Motion Blur |
| Stationary age and settled clipping streak | `r8unorm` | TAA only; never stored in the reactive lane |

The private byte uses codes 0–128 for stationary age and 129–170 for one
through seven unsupported samples in six signed RGB directions. The eighth
matching sample restores clipping while preserving stationary age. This is one encoded state,
not an additional attachment or a change to downstream temporal metadata.
Browser and Dawn raster-feedback tests cover phase-local coverage, unmarked
color steps, and a falsifier that permanently disables clipping.

These six surfaces share the existing successful-submit, abort, replacement,
and retirement lifecycle. Texture accounting is 34 bytes per output pixel;
`inspect().temporal.resources` includes active, candidate, and retiring states.
Fullscreen pipeline targets come from the declared attachment format list,
not from inspecting shader source text for a particular output structure.

## Motion Blur temporal consumer

The Standard camera enables Motion Blur by carrying the presence-enabled
component. Authoring stays bounded and validated at the component boundary:

```ts
import { MotionBlur } from '@forgeax/engine-render';

const result = world.addComponent(cameraEntity, {
  component: MotionBlur,
  data: { shutterAngle: 180, maxRadiusPixels: 32, sampleCount: 8, targetFps: 60 },
});
if (!result.ok) throw result.error;
```

| Input / state | Contract |
|:--|:--|
| Parameters | `shutterAngle ∈ [0, 360]`, `maxRadiusPixels ∈ [0, 64]`, integer `sampleCount ∈ [4, 16]`, integer `targetFps ∈ [0, 240]`; zero shutter/radius is zero work. |
| Temporal source | One renderer-owned `scene-data-temporal` sampled target. Motion validity and color reactivity are separate fields. |
| Post order | TAA resolve → Motion Blur → auto exposure/Bloom/tone output. Motion Blur never writes TAA history. |
| WebGPU/native lane | One 16×16 tile-summary dispatch plus one reconstruction dispatch. Each reconstruction workgroup classifies motion from the local and overlapping summaries. Stationary regions copy current color, short motion uses the depth-aware full-resolution gather, and complex motion uses the depth-guided half-resolution cache for long vectors. |
| Bounded work | Effective color tiers are exactly `0|4|8|16`; metadata probes are fixed and color work is linear in the tier. There is no radius-squared neighborhood, per-pixel scatter, or atomic accumulation. |
| WebGL2 fallback | One directional raster gather, explicitly reported as `raster-limited`; it does not claim compute quality or timing parity. |

Under native Forward MSAA, the screen depth resolve selects the nearest covered
sample and its motion. The four-sample scene color/depth pair is still used for
raster coverage. When main AA runs, Motion Blur uses its output-domain color
and temporal metadata together.

The authored integer sample count maps to one of the four execution tiers:
`4..7 → 4`, `8..15 → 8`, and `16 → 16`; a zero-work bypass is `0`. The
selected tier is the total color budget for every direction, including a
bounded fallback when all candidates are rejected. There is no implicit
center tap added to the budget.

For an uncovered moving support, accepted foreground coverage reconstructs a
bounded portion of an opaque silhouette edge rather than averaging rejected
support as black. The matching empty-background trail is attenuated by the
same fixed factor, so the correction redistributes energy and does not add
another sample. If no source is accepted, the receiver's center color remains
the conservative fallback. A recovered midpoint anchor is still only partial
evidence. Compute and raster-limited lanes share the rule without an extra
pass or radius-sized neighborhood.

Reset and recovery remain observable through the existing temporal owner:

```ts
const inspection = renderer.inspect();
if (
  inspection.motionBlur?.status === 'reset' &&
  inspection.motionBlur.resetReason === 'time-discontinuity' &&
  inspection.temporal.resetReason === 'time-discontinuity'
) {
  // The next successful draw commits the new baseline; retry the same renderer.
  renderer.draw(frameInput());
}
```

After a rejected graph or queue submit, `motionBlur.lastFailure` is
`'submit-failure'` while the previous successful temporal view remains the
baseline. A `'scene-data-unavailable'` failure means the shared
`standard-scene-data` producer or its `rgba16float` capability was not
admitted; repair that producer/capability and retry the same frame. It never
creates a private Motion Blur history target.

The renderer carries the raw host render sample timestamp through App/Worker
and accepts it only after a successful submit. A gap greater than `100 ms`
creates a `time-discontinuity` reset; a normal `30 Hz` interval remains valid,
and a failed submit cannot advance the accepted temporal clock. Pause/resume
also marks the next frame as a new baseline. Instance pose updates preserve
the last submitted transform. Collection replacement mints new identity
generations by default; a producer that keeps an instance through compaction
or reorder can pass its prior generation tokens in the new order, allowing the
record stage to pair each current transform with the real prior transform.

`renderer.inspect().motionBlur` exposes detached POD facts: status (`off`,
`active`, `reset`, `limited`, or `invalid`), selected lane, effective tier,
pass count, reset reason, last failure, and `historyWrites: 0`. Invalid public
parameters return `MotionBlurValidationError` with code
`motion-blur-invalid-params`; repair the named component field or capability
and retry the same frame. The typed cause is preserved by the public draw
result, so a caller can repair the named field without parsing `Error.message`:

```ts
const result = renderer.draw(frameInput);
if (!result.ok && result.error.code === 'motion-blur-invalid-params') {
  console.error(result.error.detail.field, result.error.detail.value);
  // Repair the component field, then retry the same frame.
}
```

The hello-taa carrier contains the Dawn, Browser, WebGL2, RhiNull, performance,
and source-level falsifier paths.

## Multiscale HDR Bloom

Bloom is a Camera-owned Standard post feature. `bloom` selects the enabled
path, while `bloomIntensity` is bounded to `[0, 8]`, `bloomThreshold` to
`[-1, 65504]`, `bloomSmoothWidth` to `[0, 1]`, and `bloomRadius` to `[0, 1]`.
The defaults are threshold `-1`, intensity `0.5`, smooth width `0.01` and
radius `0`. Bloom is off by default. Disabled Bloom and zero intensity omit
the graph work. Enabling Bloom creates the HDR chain even with `TONEMAP_NONE`.
`bloomIntensity` is the fraction of filtered light added back in HDR.
`bloomRadius` shifts weight from fine levels to coarse levels. The level
weights and the truncated Gaussian taps are normalized, so a uniform input
above the threshold has the same gain across quality and radius settings.

| Camera `bloomQuality` | Levels |
|:--|--:|
| `BLOOM_QUALITY_LOW` | 3 |
| `BLOOM_QUALITY_MEDIUM` | 4 |
| `BLOOM_QUALITY_HIGH` (default) | 5 |

A negative `bloomThreshold` disables the luminance threshold entirely (the whole
frame blooms, weighted only by `bloomIntensity`), exactly like Unreal's
`BloomThreshold = -1`, which skips PostProcessBloom.usf BloomSetup. This is the
default; scenes authored against the old default `1` set it explicitly.

Migration: `bloomSoftKnee` becomes the absolute `bloomSmoothWidth`, and
`bloomScatter` becomes `bloomRadius`. Their meanings changed with the filter;
retune explicitly authored effects rather than copying the old numbers.

Game authors import this contract through the public umbrella facade:

```ts
import {
  BLOOM_ENABLED,
  Camera,
  TONEMAP_REINHARD_EXTENDED,
} from '@forgeax/engine/render';
```

The physical `@forgeax/engine-render` package remains the repository ownership
unit; it is not the recommended consumer import path.

An enabled frame stays in linear HDR. The first level starts from a shared
half-resolution scene color made by a 2×2 box filter. Odd extents round up and
repeat the edge texel. The UE
histogram exposure mode reads this same color when both effects start from
the same stage. Native compute TSR can write the half-resolution image
directly when its resolved output feeds the consumers without a scene writer
or Motion Blur between them. Other routes use one raster downsample per
eligible scene color. The shared texture is accounted for in the frame graph.

Thresholding applies `smoothstep(threshold, threshold + smoothWidth, luminance)`
once at half resolution, before the rest of the 2×2 source pyramid. A zero
smooth width selects a hard cutoff. The graph omits this prefilter when the
threshold is negative.

The Gaussian filters run from coarse to fine, with radii 6/10/14/18/22 from
fine to coarse and sigma equal to radius/3. Bilinear sampling pairs neighboring
Gaussian taps. Each vertical pass weights its own filtered color and samples
the accumulated coarser level once when present. Grade samples the finest
result once. With Lens Flare, the half-resolution image holds the combined
contribution for Grade or the portable exposure/tone stage. The portable
Bloom-only path uses its explicit HDR composite. Scene alpha comes from the
scene-color input.
For `N` levels the shared seed feeds `N - 1` reductions and `2N` filter draws.
Native WebGPU dispatches the reductions together using aligned tiles. WebGL2
runs one raster pass per reduction. An active threshold and an explicit HDR
composite each add one pass and target. Measured prefilter fusion on Apple M4 Pro
improved some 1080p cases and regressed at odd 4K. The separate seed and threshold
stages retain their RGBA16F precision boundary.

| Bloom resource | Format and access |
|:--|:--|
| Shared half-resolution SceneColor, prefilter and reductions | `rgba16float`. The shared image carries scene alpha and signed RGB. Native reductions use storage writes. |
| Horizontal and vertical filters | `rg11b10ufloat` on devices that admit it for raster attachment and sampling. Other devices use `rgba16float`. |
| Portable full-resolution composite | `rgba16float` with alpha from SceneColor. |

Packed vertical levels store a normalized weighted average of their own and
coarser levels. Level zero evaluates the original whole-pyramid weighted sum.
The shaders round to the nearest packed value and clamp to the finite per-channel
limit before storing.

The maintained comparison at `apps/parity/color-lighting/render-defaults.html`
checks the progressive filter against an independent integer-tap reference
and records its spatial differences from pinned Three r184 WebGPU.

`renderer.inspect().bloom` is detached POD evidence from the compiled graph.
Its level dimensions, `targetBytes`, pass topology, and
`residentChildBytes` come from validated descriptors and active resource
ownership, not from an expected-size calculation. A missing, forged, or
invalid descriptor graph reports `invalid`; an off camera reports `empty` and
zero target/resident bytes. Candidate generations remain behind the existing
LKG fence and are released only after the submit fence; device recovery
rehydrates the same Bloom bundle before a new receipt is accepted.

## Camera lens flare

Add `LensFlare` to the active camera for an image-based flare: bright linear
HDR pixels are re-imaged as eight tinted, disc-blurred ghosts on the line
through the view center. The model and defaults follow Unreal Engine
`PostProcessLensFlares`; the mirrored placement matches Three.js `Lensflare`.
It needs no light entity or occlusion query, because every visible HDR pixel is
its own source.

| Field | Default | Contract |
|:--|--:|:--|
| `intensity` | 1 | Finite `[0, 64]`; 0 is the exact zero-work path |
| `threshold` | 8 | Finite `[0, 65504]` linear `r + g + b`; subtractive, so contribution fades in |
| `bokehSize` | 3 | Finite `[0.1, 10]`; disc diameter in percent of twice the view width (Unreal units) |
| `tint` | `[1, 1, 1]` | Three finite `[0, 64]` channels multiplying every ghost |
| `ghostTints` | Unreal tints | 24 finite `[0, 64]` values, one RGB triple per ghost |
| `ghostScales` | `7a - 3.5` for Unreal alphas | 8 finite `[-8, 8]`; a source at screen offset X images at `scale * X`, 0 disables the ghost |

```ts
import { Camera, LensFlare } from '@forgeax/engine/render';

world.addComponent(camera, { component: LensFlare, data: {} }).unwrap();
world.set(camera, LensFlare, { tint: [1, 0.6, 0.3], threshold: 20 }).unwrap();
```

Lens Flare and Bloom share the half-resolution linear scene color. Each effect
applies its own luminance threshold. Changing Bloom intensity or its threshold
does not change the bokeh input. The camera keeps independent enable and
intensity controls for the two effects. Unreal's composition also targets the
Bloom resolution, with flare admission and intensity coupled to Bloom.

| Pass | Input and output |
|:--|:--|
| `standard-lens-flare-prefilter` | Four bilinear taps of the shared half-resolution image. The thresholded result covers 1.25 times the view at 1/8 density. |
| `standard-lens-flare-bokeh` | A 64-tap Vogel disc over the guard band. |
| `standard-lens-flare` | The border-masked ghosts plus the independently weighted Bloom image when active. The output holds RGB contribution at ceil-half resolution. |
| `standard-grade` | Samples scene color and the combined optical contribution. Chromatic aberration affects the scene sample. Alpha comes from the scene. |
| Portable exposure or tone | Samples the combined image in the first existing HDR-to-output stage and keeps the established output transfer. |

The gather uses a guard band of 1.25. Its two guard-band passes each touch
about 2.4% of the output pixels. The ghost shader interpolates four clamped
bokeh texels in f32 to preserve the energy of small HDR sources. The combined
route needs no full-resolution HDR composite for Bloom or Lens Flare.

The component requires the HDR chain and `rgba16floatRenderable`. Absent
components, zero intensity, zero tint, or no live ghost declare no Flare work.
Invalid fields fail before graph admission with `lens-flare-invalid-parameter`
and structured field/value/bounds detail. The shared Lens Flare Browser/Dawn
regression captures the actual Grade binding and checks ghost placement and
HDR contribution against a scalar reference on fresh-device replay. Removing
the bokeh draw must remove the ghosts while retaining Bloom. The paired
intensity cases compare the bokeh image byte-for-byte. PNGs, the bokeh and
Bloom Float32 inputs, tape, and work descriptions are saved under
`artifacts/lens-flare/`.

## Camera light shafts

Add `LightShafts` to a camera for screen-space sun shafts (god rays): the low
sun streams through foliage, past terrain silhouettes and around cloud edges.
The model follows Unreal Engine's directional-light light shaft bloom and GPU
Gems 3 "Volumetric Light Scattering as a Post-Process". The source is the
view's elected directional light, the same light the View UBO publishes, so
the component lives on the camera with the other post effects: per-view
admission, parameters and cost stay with the view that pays for them, and no
second sun authority exists. `VolumetricFog` remains the physical option for
shadowed scattering inside a fog volume; `LensFlare` adds lens ghosts only.

| Field | Default | Contract |
|:--|--:|:--|
| `intensity` | 2 | Finite `[0, 64]`; scales the added radiance. 0 is the exact zero-work path |
| `threshold` | 0.1 | Finite `[0, 65504]` linear HDR scene luminance (Rec. 709) where an unoccluded pixel starts to emit; subtractive |
| `maxBrightness` | 1 | Finite `[0, 65504]` cap of one mask pixel above the threshold. Near the sky level it keeps the sun disc from outshining the occluded sky around it; 0 declares no work |
| `falloffRadius` | 0.6 | Finite `[0.05, 4]` screen heights from the projected sun (aspect-corrected) where the added radiance reaches zero, falling off as `(1 - distance / falloffRadius)²`. Pixels past it are unchanged and skip the radial taps |
| `occlusionDepthRange` | 1000 | Finite `[1, 1e7]` meters. Sky (reverse-Z depth 0) always emits; geometry ramps from occluder to source between half this range and the full range |
| `samples` | 16 | Integer `[4, 64]` taps per radial pass; two cascaded passes place `samples²` taps on each ray |
| `tint` | `[1, 1, 1]` | Three finite `[0, 64]` linear channels multiplying the shafts |

```ts
import { Camera, LightShafts } from '@forgeax/engine/render';

world.addComponent(camera, { component: LightShafts, data: {} }).unwrap();
world.set(camera, LightShafts, { intensity: 3, tint: [1, 0.85, 0.6] }).unwrap();
```

The thresholds are scene-linear luminance before exposure, as for Bloom and
`LensFlare`. Atmosphere skies near a low sun are typically 0.2 to 2 while the
sun disc is thousands; raise `threshold` and `maxBrightness` together for
scenes authored at a higher absolute scale.

Each ray is the mean of the mask along its pixel-to-sun segment, so every
pixel would otherwise receive about `sourceRadius / distance` of the bright
sky around the sun: with a low sun in open sky that is a veil over the whole
frame rather than rays. `falloffRadius` bounds the effect on screen, after
Unreal's blur-origin distance mask `(1 - saturate(distance / radius))²`.
GPU Gems' per-sample `decay` also attenuates along the ray, but
exponentially, so it never leaves the far frame exactly unchanged. Inside the
radius an open sky still receives a bloom halo around the sun; rays are the
contrast that occluders cut into it. Raise the radius for longer rays, and
`threshold` to shrink the halo.

| Pass | Input and output |
|:--|:--|
| `standard-light-shafts-mask` | Scene color and visible depth at the internal extent. One bilinear color tap and the 2x2 depth footprint per ceil-half texel (all four samples under 4x MSAA). Pixels emit only within 0.2 screen heights (or `falloffRadius`, if smaller) of the projected sun; other texels write zero without taps. |
| `standard-light-shafts-fine` | Radial mean toward the sun over one coarse step: `samples` taps spanning `1/samples` of the coarse pass's log-distance range. Texels past `falloffRadius` write zero without taps. |
| `standard-light-shafts-blur` | Radial mean over the whole pixel-to-sun segment, times the radial falloff. Taps are spaced geometrically, so the fine windows tile the segment and the sun end is sampled densely; distance weights keep the plain linear mean. Texels past `falloffRadius` write zero without taps. |
| `standard-light-shafts` | Adds the bilinear upsampled shafts, times `tint * intensity * fade`, to scene color at the internal extent and keeps alpha. |

The stage runs in linear HDR after depth of field and before TAA/TSR, motion
blur, Bloom, exposure and tone mapping, on Forward and Deferred alike. The
temporal resolve integrates a per-pixel ray jitter that rotates with the
temporal frame; without TAA/TSR the jitter is static. The mask variant follows
the depth target: a 4-sample depth selects the multisampled program. Mask and
both radial passes run at ceil-half internal resolution. The graph adds four
fullscreen draws: three at a quarter of the internal pixels with `samples`
taps each, and one composite at the internal extent.

Each frame the renderer projects the light into the view with the unjittered
view-projection and packs one 64-byte block shared by all programs into a
buffer retained per frame state. A sun inside the screen has full strength.
Past the screen edge the shafts fade out over one NDC unit. The angle between
the view forward and the sun fades them below a cosine of 0.34. A sun behind
the camera, an orthographic camera and a frame without a directional light
have fade 0; the mask and radial passes then early-out per texel. Absent components, zero
intensity, zero `maxBrightness`, a black tint, `postProcessing: false` or an
LDR camera (no tone mapping, temporal AA or Bloom) declare no passes or
targets. The stage requires `rgba16floatRenderable`. Invalid fields fail
before graph admission with `light-shafts-invalid-parameter` and structured
field/value/bounds detail. Capture views drop the component.

Screen-space shafts need the light near the frame: occluders off-screen cast
no shafts, and shafts weaken as the sun leaves the view. Shafts are additive
bloom; Unreal's light shaft occlusion term is not implemented.

> [!IMPORTANT]
> Render consumes the effective MaterialAsset snapshot produced by extract. Each texture slot carries its own coordinate set and transform into the built-in PBR binding layout; render records do not reinterpret authoring fields or manufacture shader artifacts. The effective `passes` are already validated.

## MaterialAsset render contract

`MaterialAsset` render input is an effective `passes` + `values` snapshot:
`parent` inheritance and texture `coordinates` resolve before `cook`; render
consumes validated cook output and returns structured `recovery` to its owner.

Material parameter slots are uploaded before graph execution so depth and color
passes consume the same frame's root storage. Each shadow submesh selects its
program entries, pipeline, material bind group, and slot offset together;
interleaving a canonical caster restores its canonical binding. Pending authored
pipelines do not fall back to a different caster, and an incomplete directional
shadow render is not admitted to the persistent shadow cache. Pipeline cache
identity includes authored entry selection while shader modules remain reusable.

Render owns this consumption route:

| Input | Render responsibility |
|:--|:--|
| `passes` and `values` | Consume the effective snapshot; do not reinterpret authoring data. |
| `parent` | Consume the already-resolved inheritance result. |
| texture `coordinates` | Bind the selected coordinate set and transform. |
| `cook` output | Record only validated shader artifacts. |
| `recovery` | Preserve the structured failure so the source contract or cooked module can be repaired. |

## Surface shading models

Use `Materials.surface` from `@forgeax/engine/render` to choose a root lighting model. The choices follow Unreal’s conventional material shading models in `EngineTypes.h`. Unreal selects `DefaultLitBxDF` and `ClearCoatBxDF` in `ShadingModels.ush`. ForgeAX uses its own lighting programs.

| `shadingModel` | Lighting and inputs |
| --- | --- |
| `unlit` | Displays the authored color independently of scene lights. |
| `eye` | Opaque forward eye with a GGX cornea and independently lit, refracted iris. Use a +Z-facing mesh with the iris on UV0. `irisRegion` is [center U, center V, radius] (default [0.5, 0.5, 0.14]). `irisDepth` is central depth in iris radii (default 0.35, range 0 to 1). Roughness defaults to 0.16 and IOR to 1.336. Custom Surfaces set `SurfaceData.iris` to the world-space iris plane normal and mask. [U2Eyes comparison](../../apps/preview/research-eye/README.md) |
| `default-lit` | Standard metallic/roughness PBR, including diffuse light and base specular reflections. |
| `clear-coat` | Adds a dielectric reflection over the base. Coverage defaults to 1 and coat roughness to 0.1. Zero coverage preserves the selected program for animation. |
| `two-sided-foliage` | Draws both faces with full front reflection, wrapped backlighting and view-dependent scatter. Defaults to a 0.55 transmission factor and a green tint. Use `diffuseTransmissionColor` for a different tint and the alpha channel of `diffuseTransmissionTexture` for veins. |
| `subsurface` | Opaque wax, stone and similar scattering solids. `subsurfaceColor` is the transmitted light color (default white). `subsurfaceOpacity` runs from 0 for strong backlighting to 1 for dense material (default 1). |
| `hair` | Double-sided opaque or alpha-tested hair cards. Author root-to-tip tangents or unwrap roots to tips along increasing U. Base color is the fiber pigment, roughness sets the highlight width (default 0.35), and `backlit` controls transmission (0–1, default 1). Custom Surfaces may supply `hairTangentWS`. Hair uses the forward pass, including with a deferred camera. |
| `thin-translucent` | Tinted single-sheet glass. `transmittanceColor` is linear RGB at normal incidence. `surfaceCoverage` controls the fraction covered, and `coatingOpacity` controls diffuse coating over the sheet. Both range from 0 to 1 and default to 1 and 0 respectively. |
| `cloth` | Blends ordinary specular with a tinted fiber response. `clothWeight` controls coverage from 0 to 1 (default 1), `sheenColor` controls tint (default neutral [0.4, 0.4, 0.4]), and `sheenRoughness` controls fiber width (default 0.65). |

```ts
const paint = Materials.surface({
  shadingModel: 'clear-coat', baseColor: [0.27, 0.012, 0.022, 1],
  metallic: 0.3, roughness: 0.5, clearcoatRoughness: 0.06,
});
```

For an amber cabinet door, assign one material to a single plane. The renderer filters the background and adds reflection at the plane's transparent sort position. The model preserves destination alpha and uses two forward draws per submesh. Custom WGSL can assign `surface.thinSheet = vec4f(tintMultiplier, coverageMultiplier)` in `evaluate_surface`. Initialize it to `vec4f(1.0)` for a uniform pane. An optional `finish_surface` modifies the additive sheet radiance before coverage and fog. Crossing transparent surfaces share the renderer's object-sorting limits.

```ts
const amberGlass = Materials.surface({
  shadingModel: 'thin-translucent', transmittanceColor: [0.9, 0.51, 0.14],
  roughness: 0.14, ior: 1.5,
});
```

All lit models accept a custom `surfaceModule` with its own `parameters` and `values`. For custom Clear Coat, the factory supplies the two coat scalar parameters and defaults. Override their values through `values`. Features such as anisotropy remain composable. The factory projects the choice into existing MaterialAsset passes, parameters and static switches before cooking. A value-only child can animate coat coverage.

Start the procedural reflection-card studio with `pnpm --filter @forgeax/preview dev:shading-models`. Use the two controls to change the material or lighting. Run `node apps/preview/scripts/check-shading-model-studio.mjs http://localhost:5173 /tmp/shading-models` against that server for the full comparisons, or append `--specimens` for the leaf and folded velvet swatch. The sphere, studio panorama, and paint stripe are generated in code. The lighting controls exercise the behavior of Unreal’s Unlit and Default Lit models. The sharp reflection above rough paint and the zero-coverage control exercise the layered response of Unreal’s Clear Coat model. [Epic shading models](https://dev.epicgames.com/documentation/unreal-engine/shading-models-in-unreal-engine) · [Khronos ClearCoatTest](https://github.com/KhronosGroup/glTF-Sample-Assets/blob/main/Models/ClearCoatTest/README.md)

Ordinary Subsurface adds the Unreal `SubsurfaceBxDF` wrap and view-dependent inscatter to each directional, point and spot light. Move a white lamp behind the object to see its transmitted color. Keep scene units in meters for projected shadow thickness. The stock Surface uses material values directly. A custom `evaluate_surface` sets `SurfaceData.subsurface` under `#ifdef SUBSURFACE_SHADING_MODEL`, with linear RGB and opacity multipliers. Use `vec4f(1.0)` to use the material values as authored. Material instances override `subsurfaceColor` and `subsurfaceOpacity`. Surface coverage has its own `opacity` channel.

The compact Deferred layout keeps SceneColor and four 32-bit words (24 bytes per sample). The B alpha low nibble stores model 2. D stores square-root-encoded linear RGB and scattering opacity as UNORM8. Screen-space diffusion reads model 5 and its profile table. The ordinary model runs without a diffusion pass. In the procedural studio, compare `wax` or `jade` with its `-base` control under the same light. Use `--subsurface` with `apps/preview/scripts/check-shading-model-studio.mjs` to capture both specimens.

The reference is Unreal’s conventional raster path in `ShadingModels.ush` and `BRDF.ush` at revision `71fe36aac5a8df5ccd66c763ffc902b29b6a9c43`. The foliage model follows `TwoSidedBxDF` for directional, point and spot lights. Its wrapped incidence and GGX scatter term add tinted light to full front reflection. Standard and imported glTF diffuse transmission keep the energy split described in the thin-foliage section. Cloth uses the inverse-GGX distribution, cloth visibility and independently weighted fuzz tint from `ClothBxDF`. ForgeAX keeps its separate fiber roughness, direct energy approximation, broad environment term and rectangle-light LTC response. Set `clothWeight: 0` to recover the base specular under the same lighting.

```ts
const leaf = Materials.surface({ shadingModel: 'two-sided-foliage', baseColor: '#507d28' });
const wax = Materials.surface({
  shadingModel: 'subsurface', baseColor: '#e0ac69', roughness: 0.41,
  subsurfaceColor: '#f89145', subsurfaceOpacity: 0.52,
});
const velvet = Materials.surface({ shadingModel: 'cloth', baseColor: '#592233', sheenColor: '#db8797' });
```

## Standard physical material authoring

`Materials.standard` is the public authoring entry point for the Standard
root. It emits one `MaterialAsset.parameters` contract; values and texture
coordinates are projections of that contract, not a second feature mask. A
base-only root keeps `forward + deferred + shadow`, while declaring any
second-stage layer or physical texture selects `forward + shadow`.

```ts
import { Materials } from '@forgeax/engine/render';

const material = Materials.standard({
  baseColor: [0.72, 0.48, 0.22, 1],
  metallic: 0,
  roughness: 0.34,
  clearcoat: 0.7,
  clearcoatRoughness: 0.18,
  anisotropyStrength: 0.35,
  anisotropyRotation: Math.PI / 2,
  sheenColor: [0.08, 0.03, 0.02],
  sheenRoughness: 0.25,
  iridescence: 0.5,
  iridescenceIor: 1.4,
  iridescenceThicknessMinimum: 120,
  iridescenceThicknessMaximum: 380,
  specular: 0.9,
  specularColor: [1, 0.92, 0.8],
  ior: 1.5,
});
```

The layer contract and texture semantics are fixed at the root:

| Layer / slot | Defaults | Texture facts | Pass / frame rule |
|:--|:--|:--|:--|
| `clearcoat`, `clearcoatRoughness` | `0`, `0` | `clearcoatTexture.R`, `clearcoatRoughnessTexture.G`, `clearcoatNormalTexture.RG` | coat normal needs `NORMAL + UV + tangent`; coat energy attenuates the base |
| `anisotropyStrength`, `anisotropyRotation` | `0`, `0` radians | linear `anisotropyTexture.RG` direction in tangent space, `.B` strength multiplier | always needs a tangent frame; rotation adds to the map direction |
| `sheenColor`, `sheenRoughness` | `[0,0,0]`, `0` | color RGB is sRGB; roughness A is linear | Charlie/Neubelt direct sheen for Standard, glTF and Three.js physical materials. Black sheen leaves base lighting intact. Named Cloth blends inverse-GGX fuzz using explicit coverage. Environment sheen uses existing irradiance and stays below clearcoat |
| `iridescence`, `iridescenceIor`, `iridescenceThickness*` | `0`, `1.3`, `100..400 nm` | strength R, thickness G; min may exceed max | bounded thin-film Fresnel modifies base reflection |
| `specular`, `specularColor`, `ior` | `1`, `[1,1,1]`, `1.5` | `specularTexture.A` and `specularColorTexture.RGB` (sRGB for color) | dielectric F0 uses valid IOR; metallic uses the base metal response |

> [!CAUTION]
> A missing or conflicting anisotropy tangent input returns the structured
> `material-tangent-required` error. Repair the mesh producer by supplying a
> finite `TANGENT : vec4` (including `.w` handedness), or by supplying
> `NORMAL`, the selected UV set, and triangle topology so the importer can
> generate and persist the frame. Do not substitute an identity or derivative
> fallback.

Positive strength widens the base GGX lobe along the authored axis. Negative
Standard strength widens it along the perpendicular axis. Strength magnitude
is clamped to one. glTF uses nonnegative strength and the same RG/B texture
layout. With no map, zero rotation uses the mesh tangent. For brushed metal,
the positive-strength axis is perpendicular to the micro-grooves.

Directional, point, and spot lighting use two GGX widths with height-correlated
Smith visibility. The narrow width is the existing anti-aliased roughness
squared. The wide width interpolates from that value to one by strength
squared. Directional lights with an active anisotropic lobe use the central
light direction. Rectangular LTC and multiple scattering retain their
isotropic response.

Skylight and local reflection captures bend the base specular sampling normal
towards the view projected perpendicular to the narrow axis. Diffuse irradiance, Fresnel, and
shadow bias use the ordinary surface/receiver normals. This uses one
prefiltered lookup at the existing roughness. Standard Forward materials that
declare anisotropy, clearcoat, or iridescence opt out of screen-space
reflections. The deferred material buffer carries no anisotropy frame.

`Materials.standard({ normalScale: [x, y], bumpTexture, bumpScale })` uses
one default Surface for rigid/skinned Forward and Deferred rendering. Normal
scale defaults to `[1, 1]`; a negative Y accepts opposite green-channel
conventions. The existing tangent normal encoding uses RG and reconstructs
positive Z before scaling XY, preserving Z like Three r184's packed-normal
path. Supply linear textures and a valid tangent frame for normal mapping.

Bump samples the height texture's red channel with screen-space forward
differences and the Three r184/Mikkelsen surface gradient. Its finite signed
scale defaults to `1`; zero scale and constant height preserve the geometric
normal. Bump needs no tangent frame. Both maps retain independent UV sets,
transforms, sampler policy and physical texture extent. Normal takes priority
if both are authored, even when normal strength is zero. Back faces orient
the resulting normal consistently; vertex positions and silhouette do not change.

The glTF producer maps scalar `normalTexture.scale = s` to `[s, s]`.
`clearcoatNormalScale` remains the independent scalar coat control. Old scalar
Standard normal values migrate to two components and must be recooked. Only
authored texture slots enter an exact cooked Surface contract, so a missing
normal map cannot suppress an authored bump map. The canonical built-in shader
shares one GPU texture/sampler pair between normal and bump; their authored
presence bits and coordinate records remain independent. This preserves the
existing device resource budgets, including the 16-sampler limit.

For a texture, pass a `MaterialTextureValue` when the slot needs a sampler or
non-default coordinates; `coordinates.set` and `coordinates.transform` stay
with that slot. glTF authors use the same fields through the importer, which
preserves the chain `parse → MaterialAsset → cook → Pack refs → load`.

The public recovery path is:

```mermaid
flowchart LR
  A["inspect root and receipt"] --> B["branch on error.code"]
  B --> C["repair source, mesh, or root"]
  C --> D["re-import / re-cook"]
  D --> E["load the new generation and draw"]
```

### Standard vertex displacement

```ts
const material = Materials.standard({
  baseColor: [0.4, 0.3, 0.2, 1],
  displacementTexture: { texture: heightGuid, sampler: samplerGuid },
  displacementScale: 0.4,
  displacementBias: -0.2,
});
```

| Input | Meaning |
|:--|:--|
| `displacementTexture` | Linear red height, clamped to `[0, 1]`; sampled at mip zero with the slot's sampler, UV set, transform and physical extent. |
| `displacementScale` | Finite signed object-space amplitude; default `1`. |
| `displacementBias` | Finite signed object-space offset; default `0`. |

The shared vertex kernel applies `position + normalize(normal) * (height * scale + bias)`
before instance/world or skin transforms. This follows the
[Three.js r184 displacement formula](https://github.com/mrdoob/three.js/blob/r184/src/renderers/shaders/ShaderChunk/displacementmap_vertex.glsl.js)
for normalized heights. Color, GBuffer/depth, temporal coverage and
shadow casters sample the same level and use the same material specialization.
An absent map leaves geometry unchanged. Dynamic material changes follow the
ordinary material publication and snapshot lifetime.

Lighting normals are reconstructed from the actual displaced triangles before
normal/bump mapping. This deliberately follows mesh density, including on
curved and non-uniformly scaled meshes: it does not invent a smooth height
surface between sparse vertices. Provide enough mesh subdivisions for the
intended silhouette; a four-vertex plane cannot express an interior peak.
This feature does not tessellate meshes or move CPU mesh/picking vertices.

Directional caster VS slope bias uses the mesh vertex normal before material
vertex displacement, transformed by the instance or skin inverse transpose.
This matches UE's WPO ordering; fragment-reconstructed displaced triangle normals
are lighting inputs, not an unavailable VS derivative. Independent displacement
depth references must therefore retain the source vertex normals as well as the
CPU-displaced positions. The separate CPU face-normal oracle still validates
lighting; both forward and deferred paths keep their original pixel thresholds.

The extracted local AABB expands by `max(abs(bias), abs(scale + bias))` across
all materials before world/instance transforms. CPU visibility, GPU candidates
and shadow visibility consume that same detached bound; the shared MeshAsset
is never mutated. Unknown or unbounded inputs remain conservatively visible.
Displaced skins also remain conservatively visible because bind-pose bounds
cannot enclose arbitrary animated joint scale. Temporal history does not retain
previous height payloads. A material with nonzero displacement scale and a
runtime GPU/canvas/video displacement source therefore seeds current geometry
and marks motion invalid/reactive every frame, for both rigid and skinned
meshes. Mutating the source in place cannot silently claim zero deformation
velocity. A zero scale or an unrelated runtime color source keeps normal motion
admission. Static Pack heights retain ordinary transform motion; material
scale/bias changes use the existing material-revision rejection.

`displacement-temporal.dawn.test.ts` captures height, scale and bias mutations
after 60 completed frames each. It records the analytic expected height motion,
actual temporal rejection and final-image fresh-device replay together.

The regression journey is
`packages/runtime/src/__tests__/standard-displacement.{browser,dawn}.test.ts`.
It uses the production renderer, a CPU-displaced Three-formula oracle, 60
completed frames per case, and `.rhitape` capture/fresh-device pixel replay.
Artifacts are written under `artifacts/standard-displacement/{browser,dawn}`.

### Standard parallax displacement

`displacementMode` is a closed author union, `'vertex'` (default) or
`'parallax'`; the material ABI carries it as the u32 `displacementMode`
(`0` / `1`), and any other value fails `material-authoring-contract-invalid` or
`material-value-type-mismatch`; a violated parallax constraint fails
`material-parallax-contract-invalid` at value admission (`detail.field` names
`normalTexture` or `metallicTexture`). Parallax ray-marches the same height owner,
`d(uv) = h * displacementScale + displacementBias` in object units along the
normal, with `displacementTexture` and its own coordinate record.
`displacementTexture`, `displacementScale` and `displacementBias` remain the
only height author facts; the fragment binding below is derived.

```ts
const material = Materials.standard({
  baseColor: [0.4, 0.3, 0.2, 1],
  normalTexture: { texture: normalGuid, sampler: samplerGuid },
  displacementTexture: { texture: heightGuid, sampler: samplerGuid },
  displacementScale: 0.008, // a trim bake: scale = 2 * distance, bias = -distance
  displacementBias: -0.004,
  displacementMode: 'parallax',
});
```

The parallax constraints are the one list in the `displacementMode` JSDoc of
`StandardOptions` (`src/materials.ts`), mirrored by the material skill row and
the feature-catalogue row; this contract does not restate them.

| Fact | Behavior |
|:--|:--|
| Selection | A `standardTextureMask` projection bit (bit 31) on canonical pipelines: one variant, no extra batches. Sparse cooked roots without the override resolve parallax at cook time from their own `displacementMode` value (compile-time constant, keeping fragment `textureSampleBias` in uniform control flow on both direct and scene-indexed GPU lanes); roots that do not declare `displacementMode` stay on the vertex path. |
| Derived layout projection | `STANDARD_DERIVED_LAYOUT_PROJECTIONS` (`@forgeax/engine-shader`) is the one table of split scalar-map pairs that host another author fact per mode; shared transmission and parallax both derive from it. In `parallax` mode the fragment height (the `displacementTexture` view and its sampler) binds at the `metallicTexture` pair (bindings 17/18). The canonical layout keeps all 16 fragment textures, the vertex displacement pair stays vertex-only, and there is no extra bind-group layout, so the physical budget tiers are unchanged. A sparse cooked root hosts the height only when it declares `normalTexture`, `displacementTexture`, `displacementMode` and `metallicTexture` (`standardParallaxSelectable`); otherwise parallax mode skips the vertex kernel and renders plain normal mapping. |
| Transmission fallback | Below the dedicated transmission budget the shared-transmission projection owns the metallic pair, so parallax falls back to plain normal mapping. `materialSampledTextureBudget` reports `parallax: 'normal-mapping'`, and the material preview readiness facts carry a warning naming parallax, transmission and the selected tier. |
| March | Tangent-space view ray in the `applyTBN` frame, metric UV-per-unit lengths from the screen Jacobian, object height scaled by `\|M^T n\|`. The slab `[min(bias, scale + bias), max(...)]` is entered from the face toward the camera; `clamp(reliefPixels, 4, 32)` linear steps plus 5 bisections, sampled with `textureSampleGrad`. |
| Fade | The offset fades to plain normal mapping as the projected relief drops to one pixel; there are no step or fade parameters. |
| Shift | The hit offset is mapped back through the height slot's scale, rotation and physical extent onto its source UV set, so every slot on that set shifts; slots on other sets do not. |
| Geometry | The vertex kernel and displaced-triangle normals are skipped. Depth, shadows, temporal, picking and bounds stay at the base polygon (no pixel-depth offset); shadow and temporal alpha coverage use unshifted UVs. No self-shadowing. |
| Paths | Forward (`fs_main`, `fs_opaque`, `fs_oit*`) and Deferred (`fs_gbuffer`) for rigid and skinned Standard. Ray-hit surfaces have no derivatives and evaluate plain normal mapping. |

Surface slots still choose their mip from implicit derivatives of the shifted
UVs, so mipmapped slots can select a coarser level along relief walls.

`standard-displacement.dawn.test.ts` and `standard-parallax.browser.test.ts`
render a grazing square recess through the production Renderer: parallax off
versus on, zero height as a byte-identical identity, the GPU-driven lane and the
skinned template (both proven by captured pipeline entries), a doubled
normal-axis object scale, a half-turn slot transform, and a height on UV1 that
leaves UV0 colour unshifted. The measured recess edge shift must match
`depth * sin(theta)` (orthographic) within 10% in Forward and Deferred, and the
two paths must agree (edges within 1 px, mean colour delta at most 0.01). A lit
pair (raking light, normal map derived from the same height) is look evidence.
The Dawn suite also renders a tiled pit grid (half-width pits, depth 0.2 tile):
at 30 degrees the visible-floor fraction must give the pit depth within 5%, and
past the critical angle every floor must hide. The march samples the entry face
first, so rays do not tunnel under near pit edges.
Artifacts are written under `artifacts/standard-parallax/{dawn,browser}`.

A heightfield cannot represent overhangs: a perforated sheet over a deep cavity
encoded as one height becomes solid walls of the cavity depth, hiding hole floors
below `atan(depth / width)` elevation. Encode the first occluder (the sheet
underside) in the height instead.

### Mesh material binding resolution

Render resolves one effective material table per logical mesh slot before
recording submesh draws. `MeshRenderer.materials[]` is a sparse per-instance
override vector: a missing entry or `0` inherits the corresponding
`MeshAsset.materialSlots[]` default. Renderer admission owns an immutable copy
of these slot facts. Geometry-only revisions reuse equal slot facts and their
prepared material bindings; changes to slot names, source keys or defaults
produce a new version. Later source-array edits cannot change a captured frame. A slot without a declared mesh default
uses the neutral engine material.

A binding update resolves every selected slot. The accepted material references
and their binding sources have separate immutable columns, so changing a material
can retain the slot provenance. A reserved GPU Scene row resolves handles from
its extracted materials in row order, with the primary material taking precedence.
An issued composite override stays shared while a scene row or an in-flight frame
holds it. Releasing the last such row also releases the composite and its resolved
mesh bindings, even when the individual material assets remain loaded.

> [!IMPORTANT]
> A declared mesh default is a required asset dependency. If it is unavailable,
> extract fails closed with the mesh GUID, slot index, and material GUID instead
> of silently painting the mesh gray. Invalid instance overrides fall back with
> a structured diagnostic; entries beyond the slot table are ignored and
> diagnosed.

The render path is `MaterialAsset` -> extract snapshot -> prepare resources -> record the per-slot `coordinates` and values. The effective `parent` is already resolved before extract. If a material contract or reflection binding fails, preserve the structured error and repair the source contract or cooked module before drawing again; that is the recovery route. The render package owns consumption, not material import or cook policy.

### Materials factory color inputs

The high-level `Materials.standard` and `Materials.unlit` factories normalize
authored colors at their boundary. Numeric RGB/RGBA tuples are linear-sRGB and
are copied unchanged; CSS/Hex strings and `0xRRGGBB` integers are sRGB inputs
and are decoded once. Use `Materials.srgb(tuple)` when a numeric tuple is known
to be sRGB. Generated assets carry `colorSpace: 'linear'`, so extraction does
not decode them a second time. The low-level `MaterialAsset` contract remains
authored-sRGB by default for serialized `type: 'color'` values; mark those
values `colorSpace: 'linear'` when they are already linear. Texture color space
continues to come from each texture asset and is not overridden by material
array metadata.

```ts
const linear = Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1] });
const css = Materials.standard({ baseColor: '#808080' });
const explicitSrgb = Materials.unlit(Materials.srgb([0.5, 0.5, 0.5, 1]));
```

### Projection and the non-PBR material family

`Materials.standard` projects its texture slots without UVs through
`triplanar: { space: 'world' | 'object', scale?, sharpness? }`: three planar
taps blended by `|n|^sharpness` (Unreal `WorldAlignedTexture`, Three.js TSL
`triplanarTexture`), with explicit position gradients per tap and whiteout
normal blending. `normalMapSpace: 'object'` decodes the normal map as an
object-space direction through `cofactor(objectToWorld)` (Three.js
`ObjectSpaceNormalMap`), exact under non-uniform scale and without tangents.
It needs an RGB normal texture; RG-only sources fail readiness (see texture residency).

```ts
const rock = Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture, normalTexture,
  triplanar: { space: 'world', scale: 0.5, sharpness: 4 } });
const baked = Materials.standard({ baseColor: [1, 1, 1, 1], normalTexture, normalMapSpace: 'object' });
const diffuse = Materials.lambert({ baseColor: '#c05a38' });
const clay = Materials.matcap({ texture: matcapImage, sampler });
const debug = Materials.normal();
```

| Factory | Program | Reference |
|:--|:--|:--|
| `Materials.lambert` | Standard with metallic 0, roughness 1, specular 0 (lights, shadows, IBL diffuse unchanged) | `MeshLambertMaterial` |
| `Materials.matcap` | Unlit `shading = 2`: the texture is indexed by the view normal in a view-aligned basis | `MeshMatcapMaterial` |
| `Materials.normal` | Unlit `shading = 1`: `0.5 * n_view + 0.5`, back faces flipped | `MeshNormalMaterial` |

Triplanar and object-space normals are pipeline specializations: override bits
`STANDARD_TRIPLANAR_PROJECTION_BIT` (29) and `STANDARD_OBJECT_SPACE_NORMAL_BIT`
(30) of `standardTextureMask`, so every other material keeps its UV program.
Triplanar refuses, with `material-authoring-contract-invalid` and `detail.parameter
'triplanar'`, alpha masking and the slots it cannot project (depth, shadow and
temporal coverage sample by UV); object-space normals refuse `bumpTexture`. The
ray reference refuses both with `ray-material-unsupported` rather than tracing
them by UV. Verify with `apps/hello/material-projection` (Dawn pixel gates with
five falsifiers, and an RHI Debug browser smoke that reads bits 29/30 from the
captured pipelines' fragment constants).

### Resident material observation

`renderer.inspect().meshMaterialBindings[]` is the detached observation of the
binding that the renderer actually consumed. Its `residency` projection records
`ready`, `pending`, `failed`, or `last-known-good`, plus the resolved sampler
handles, texture handles, mip counts, and the nearest structured preparation
failure when one exists. The observation is recomputed from the asset/runtime
owner during preparation; render does not keep a second readiness ledger,
infer state from URLs, or repair a producer failure. Aggregate counts are
derived from the observations, so an AI can inspect first, repair or recook the
producer, and retry without guessing at hidden renderer state.

Use `renderer.inspect({ fields: ['state', 'frame'] })` for a status read. The
result contains only those fields; Scene, instance, material-binding and LOD
inventories are not produced unless selected. `execution.inspectRenderer` passes
the same selection to the Render owner before cloning across Workers. An omitted
selection retains the complete detached snapshot of the staged view;
an empty selection returns an empty object. Explicit pipeline-library collection
and export options keep their existing effects independently of selection.

### World-owned Instances and CPU bounds

`Instances.transforms` holds packed column-major mat4 values in World-managed
storage. Author the same field in keyed Scene assets, glTF imports, or ECS;
neither creation nor saving requires a Renderer.

```ts
const transforms = new Float32Array(20_000 * 16);
for (let index = 0; index < 20_000; index++) {
  const offset = index * 16;
  transforms[offset] = transforms[offset + 5] =
    transforms[offset + 10] = transforms[offset + 15] = 1;
  transforms[offset + 12] = (index % 100) * 2;
  transforms[offset + 14] = Math.floor(index / 100) * 2;
}
const entity = world.spawn(
  { component: Transform, data: {} },
  { component: MeshFilter, data: { assetHandle: cube } },
  { component: MeshRenderer, data: {} },
  { component: Instances, data: { transforms } },
).unwrap();

// Move one instance: O(1) through projection, bounds and GPU Scene.
const matrix = transforms.subarray(0, 16).slice();
matrix[12] = 4;
world.setArrayRange(entity, Instances, 'transforms', 0, matrix).unwrap();

// Replace or resize the whole column: O(N).
world.set(entity, Instances, { transforms }).unwrap();
```

World copies external input and publishes changes through its normal component
write path. Mutating the input array after spawn/set does not edit the World.
Use `world.setArrayRange`, `world.set` or a declared writable query; do not
mutate inspection snapshots.

A row write keeps the per-frame cost proportional to the rows changed, not to
the collection size. The renderer reads the World's range evidence
(`readArrayRangesChangedSince`) and, for a proven window, validates and copies
only those rows into a detached revision that names its `dirtyRanges`. The
renderer keeps two alternating buffers per collection, so a holder must not
read revision `r` after `r + 2` has been projected. Instance CPU bounds live
in a 16-ary row-box hierarchy that refreshes only the dirty rows and their
ancestor chain; the result equals a full fold. GPU Scene visits only the
dirty transform rows, and the instance buffer uploads the dirty rows plus the
rows whose previous matrix is still stale from the prior revision. Anything
the evidence cannot prove (`world.set`, a resize, a revision gap, a new
device, a history overflow) takes the full path, whose output is identical.

| Boundary | Owner and invariant |
|:--|:--|
| Authoring and Scene save | World/Scene retains matrices, not renderer-local IDs. Saving and reopening preserves the layout. |
| Renderer projection | Current World change evidence drives the existing persistent RenderScene. Independent Renderers accept independently; stable matrices reuse the detached snapshot and revision. |
| CPU bounds and drawing | Mesh bounds, holder world transform and instance-local matrices feed one projection shared by direct, GPU-driven and capability fallback lanes. |
| Temporal identity | Ordinals retain identity across pose edits. Count changes seed new identities; previous matrices come from the last successful submission. |
| GPU lifetime | Record owns buffer capacity, upload revisions, internal chunks and device generation. No game-side collection manager is required. |
| Change evidence | An instance-only row update reports the moved rows' old and new world boxes in `GpuScene.changedSince`, so retained shadow/view caches invalidate only regions the rows crossed. Any other change reports the collection's union boxes. |

Render derives CPU union bounds from the mesh AABB and instance-local matrices,
then applies the holder's world transform. Bounds are not a second authored
field. A missing or invalid mesh AABB yields a conservative no-cull result;
repair the mesh producer and reload the same asset instead of inventing a
game-side bounds override.

Shadow cascades and Forward use the same renderer-owned instance buffer cache,
including capacity admission, dirty uploads, generation matching, and previous
transforms. A changed revision uploads once for those views; zero-count and
allocation-failure paths remain explicit.

An empty array means zero instances. Invalid stride reports
`instance-transforms-stride-mismatch`; non-finite values report
`instance-transforms-invalid` before rendering that entity. Repair the World or
source Scene data and retry. All-zero matrices are finite but have zero
homogeneous `w`; initialize valid transforms for visible geometry.

#### Instance inspection and recovery

`renderer.inspect().instanceCollections` reports detached runtime evidence.
Its `collectionId` is a private projection identity, not a Scene field or an
authoring handle. There is no public `renderer.instances` mutation API.

| Field | Meaning |
|:--|:--|
| `collectionId`, `count`, `revision` | Renderer-local projection identity, matrix count and accepted content revision. |
| `residentGeneration`, `lane` | Device generation and direct/chunked storage/uniform residency, or unresident/unavailable state. |
| `uploadRanges`, `uploadedBytes` | Upload work observed in the latest rendered frame; stable frames report zero. |
| `requestedBytes`, `supportedBytes`, `backend`, `owner` | Admission facts. The diagnostic owner label `renderer.instances` names internal residency, not a public API. |
| `error` | Structured record failure with `code`, `expected`, `hint` and `detail`. |

After `device-lost`, call `await renderer.recover()` and retry the same draw.
Recovery prepares new device resources from the retained CPU projection, without
rescanning World or reusing old GPU handles. Failed candidates release their
instance buffers. Writes made while the device is lost remain World-owned and
are observed on the next draw. Disposing the Renderer never deletes author data.

The large-instance smoke exercises the real Dawn path for all admitted sizes:

```bash
for count in 1500 10000 20000; do
  INSTANCE_COUNT=$count SMOKE_MIN_FRAMES=600 SMOKE_DURATION_MS=0 \
    pnpm --filter @forgeax/parity-instancing-static smoke
done
```

Each run must retain one logical collection, submit real work, upload on its
first resident frame, and report zero transform-upload bytes on unchanged
frames. Browser WebGPU acceptance additionally uses the browser/dev-server
transport through the same production fixture and parameterizes the same three
populations:

```bash
pnpm exec vitest run --config config/vitest.browser.config.ts --project=browser \
  apps/parity/instancing-static/src/__tests__/instances.browser.test.ts
```

The Browser test submits 600 frames for each population, asserts a real
`webgpu` backend, captures the first and stable `instanceCollections` upload
witnesses, reads the presented canvas through the browser compositor, and
requires visible spread at three or more grid samples with zero renderer/RHI
error events. Dawn structural evidence alone is not a browser validation.

## Points and Lines authoring

Points and Lines are first-class render components. Their geometry remains a
normal `MeshAsset`, and their material remains the engine-owned
`Materials.unlit` asset. The renderer validates the complete candidate before
any render publication; it does not add a second mesh, material, CLI, RPC, or
manifest authority.

```ts
import { Lines, Materials, PointShapeValue, Points, admitPointsLines } from '@forgeax/engine-render';
import { World } from '@forgeax/engine-ecs';
import type { MeshAsset } from '@forgeax/engine-types';

const positions = new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]);
const pointMesh = {
  kind: 'mesh',
  vertices: positions,
  attributes: { position: positions },
  submeshes: [{
    indexOffset: 0,
    indexCount: 0,
    vertexCount: 3,
    topology: 'point-list',
    materialSlot: 0,
  }],
  materialSlots: [{ slotName: 'default' }],
} satisfies MeshAsset;
const material = Materials.unlit([1, 0.5, 0.25, 1]);
const world = new World();
const entity = world.spawn({
  component: Points,
  data: { size: 4, shape: PointShapeValue.circle },
}).unwrap();
const admitted = admitPointsLines({
  entity,
  points: { size: 4, shape: PointShapeValue.circle },
  mesh: pointMesh,
  material,
});
if (!admitted.ok) throw new Error(admitted.error.hint);

world.spawn({ component: Lines, data: { width: 2 } }).unwrap();
```

`Points.size` and `Lines.width` are measured in physical pixels by default. With
`sizeUnits: PointSizeUnitsValue.world` a point's size is its world-space diameter
(Three.js `PointsMaterial.sizeAttenuation`). `Points.minPixelSize` optionally clamps
the raster diameter in physical pixels and defaults to zero. Point sprites also take per-point data from
the mesh: the optional `color` stream (linear RGBA) multiplies the material colour, so
its alpha fades a point; the optional `uv1` stream's `u` scales the point's size; the
material's base-colour texture maps across each sprite (Three.js `PointsMaterial.map`).
Shape `soft` is a round sprite whose alpha falls to zero at the rim. The material's
render state supplies blending and depth writes, so an additive, non-depth-writing
unlit material gives Three.js `AdditiveBlending, depthWrite: false` points. Writing the
position/colour/`uv1` streams with `AssetRegistry.writeRange` moves points every frame:
a same-sized generation rewrites the expanded buffers in place and supersedes the old
expansion instead of allocating a new pair. Expansion runs on the CPU, so a few thousand
points per entity is the intended scale; GPU particle systems belong to VFX.

For Lines, with
`widthUnits: LineWidthUnitsValue.world` it is a world-space distance: each
endpoint's pixel radius derives from the camera projection and that endpoint's
depth, so perspective lines taper with distance and orthographic lines keep a
constant world width. Object scale never changes the width. Dash lengths and
offset use mesh-local units, so object scaling scales the pattern:

| Component | Field | Default | Accepted values |
|:--|:--|--:|:--|
| `Points` | `size` | `4` | finite number greater than `0` |
| `Points` | `sizeUnits` | `pixels` | `pixels` or `world` (diameter, attenuates with depth) |
| `Points` | `shape` | `square` | `square`, `circle` or `soft` (alpha fades to the rim) |
| `Lines` | `width` | `1` | finite number greater than `0` |
| `Lines` | `widthUnits` | `pixels` | `pixels` or `world` |
| `Lines` | `cap` | `butt` | `butt` or `round` |
| `Lines` | `dashSize` | `1` | finite number greater than `0` |
| `Lines` | `gapSize` | `0` | finite number at least `0`; zero renders solid |
| `Lines` | `dashOffset` | `0` | finite signed local distance; animatable |

Admission consumes one style component, one ordinary mesh topology, and one
unlit forward material. Indexed and non-indexed `point-list` meshes are valid
for `Points`; indexed and non-indexed `line-list` and `line-strip` meshes are valid
for `Lines`. A strip connects consecutive vertices in index order (or vertex order
without indices). Repeat the first vertex/index to close a boundary. Each submesh
starts a separate path; consecutive repeated positions are ignored. Native strip
primitive-restart indices are not part of this expanded mesh contract.

```ts
import { Transform } from '@forgeax/engine/scene';
import { MeshFilter, MeshRenderer } from '@forgeax/engine/render';

const pathMesh: MeshAsset = {
  ...pointMesh,
  submeshes: pointMesh.submeshes.map(submesh => ({ ...submesh, topology: 'line-strip' })),
};
world.spawn(
  { component: Transform, data: {} },
  { component: MeshFilter, data: { assetHandle: assets.create(pathMesh).unwrap() } },
  { component: MeshRenderer, data: { materials: [assets.create(material).unwrap()] } },
  { component: Lines, data: { width: 3, dashSize: 0.4, gapSize: 0.2, dashOffset: 0 } },
).unwrap();
// A 0.05-world-unit path with round ends and joins, as Three.js LineMaterial worldUnits.
world.spawn(
  { component: Transform, data: {} },
  { component: MeshFilter, data: { assetHandle: assets.create(pathMesh).unwrap() } },
  { component: MeshRenderer, data: { materials: [assets.create(material).unwrap()] } },
  {
    component: Lines,
    data: { width: 0.05, widthUnits: LineWidthUnitsValue.world, cap: LineCapValue.round },
  },
).unwrap();
```

Import `Transform` from `@forgeax/engine/scene` and `MeshFilter`, `MeshRenderer`,
`Lines`, `LineWidthUnitsValue`, `LineCapValue`, and `Materials` from
`@forgeax/engine/render`. Use an unlit material;
points and lines never cast shadows, so admission ignores its ShadowCaster pass.
No application shader or custom render feature is needed.
Dashes accumulate local arc length across every corner of a strip and across
line-list pairs; spatial gaps between independent pairs do not add distance.
Each submesh resets the accumulation. This follows Three.js line-distance semantics. A closed path retains the authored period, so its closure may fall
inside a dash or gap. Changing style only updates the draw uniform; it does not
rebuild the mesh. Dash plus gap must fit finite f32.

With the default `butt` cap, open paths and independent pairs end flush at their
endpoints and strip corners share a miter bounded to four half-widths; extreme
turns shorten that miter rather than emitting unbounded spikes. With `round`,
open ends extend by half the width and every segment end beyond its
perpendicular is trimmed to the endpoint's circle, so ends are semicircles and
the same shared miter geometry becomes a round join without overlapping
fragments (translucent paths blend each pixel once). The end test lives in a
separate `fs_round` pipeline entry, so butt lines and points pay nothing for
it. Dashes stay butt; a round open end is drawn only where that end falls
inside a dash. A near-plane-clipped end receives no cap. Near-plane crossings clip before screen-space expansion. The
same canonical vertex layout carries endpoint, neighbor, corner and cumulative
distance through preparation, draw, capture and replay.

| Candidate | Result | Reason |
|:--|:--:|:--|
| `Points` + `point-list` + finite positive `size` + unlit forward material | supported | `square`, `circle` and `soft` shapes; optional `color` and `uv1` streams |
| `Lines` + paired `line-list` + finite positive `width` + unlit forward material | supported | each pair is one line segment |
| `Lines` with `widthUnits` `world` and/or `cap` `round` | supported | same expanded mesh; `round` selects the `fs_round` fragment entry, so butt draws never run the end test |
| `Lines` with an unknown `widthUnits` or `cap` label | refused | `points-lines-invalid-style` names the field |
| `Lines` + `line-strip` with at least two vertices | supported | joins and dash phase follow consecutive vertices |
| triangle topology, point/line mixtures, a one-vertex strip, or an odd line-list tail | refused | complete candidate admission is atomic |
| both `Points` and `Lines` on one candidate | refused | one entity has one style lane |
| `Materials.standard`, shadow-caster, deferred, or another shader module | refused for this Points/Lines lane | one engine-owned unlit forward pass is required here |
| candidate count over `maxPoints` or `maxSegments` | refused | bounded admission prevents partial publication |

When admission refuses a candidate, consume the structured result rather than
parsing its message. The result exposes `.code`, `.expected`, `.hint`, and a
code-specific `.detail` containing the relevant entity, component, mesh,
material, submesh, lane, generation, or stage facts:

```ts
const result = admitPointsLines({ entity, points: {}, mesh: pointMesh, material });
if (!result.ok) {
  console.error(result.error.code);
  console.error(result.error.expected);
  console.error(result.error.hint);
  console.error(result.error.detail);
}
```

## Standard lighting contract

Standard Deferred uses single-sample geometry. Explicit Deferred plus `msaa` or
`msaa-fxaa` returns `resource-descriptor-invalid` at view admission and direct
graph construction. An `auto` request selects native Forward for either MSAA
mode; SSR and single-layer Water retain that selection. Deferred-only visible
surfaces, diffuse GI and probe placement refuse MSAA instead of dropping work.

`Renderer.inspect().profile` remains the device default. Inspect
`viewConfiguration` for the last submitted view's requested/effective path and
AA plus the real scene attachment `geometrySampleCount`. Clear-only graphs have
one sample. Rejected requests retain the previous submitted receipt; device loss
withdraws it. This receipt is configuration evidence, not a GPU execution claim.

`forgeax::standard` is the only built-in lighting identity. Every finite point
and spot light enters the shared Cluster membership path. The first
`DirectionalLight` remains global (View sun lane, CSM shadows, atmosphere sun)
and does not consume local-light membership. Every later `DirectionalLight` is
packed as an unshadowed `DIRECTIONAL` (kind 3) light slot appended after the
point, spot, and rect lights, so their slot indices stay stable. These slots
stay out of the light grid: the cluster uniform carries the binned count in
`grid.w` and the directional count in `cluster_layout.w`, and the shader shades
slots `[grid.w, grid.w + cluster_layout.w)` in their own loop after the
per-cluster list. They do not count toward `lightCount`; they only take slots
from the 1024-slot table, so the local-light limit is
`min(lightCount, 1024 - directionals)`. This matches
[Three.js r184 DirectionalLight](https://github.com/mrdoob/three.js/blob/r184/src/lights/DirectionalLight.js):
any number of lights, each with an optional shadow map. Extra lights receive no
atmosphere transmittance, cloud shadow, or contact shadow. `renderPath` only
selects Forward or Deferred graph topology. The derivation chain is
`LightFrame -> PreparedStandardLighting -> StandardClusterTransportPlan`, with
`packages/render/src/pipeline/standard-lighting/layout.ts` as the storage-size
and light-index budget SSOT.

Transport capability is explicit: compute/storage, CPU/storage, or CPU/integer-texture.
Standard custom display-space effects sample encoded color. With active
effects, Grade, FXAA, or the portable Output Transform writes a sampleable
`standard-post-effects-input` attachment. Each fullscreen effect samples
the previous output directly. The last effect writes the final display
target or the target requested by an observation or an after-tonemap
consumer. The encoded chain uses the final target format throughout, including
on raw-only SDR surfaces. A float current-color consumer retains a float chain.
With no custom display-space effects, this chain declares no attachments.

An `after-tonemap` feature that only overlays the encoded output can load
and store its view's `swapchain` attachment using the format advertised
in the plan's target roster. It may still sample scene depth. Standard
runs those endpoint overlays after any work writing the sampleable `color`
target, and before final-display capture. Endpoint overlays may sample
`color`; their output attachment is `swapchain`. A feature that samples or
requires the float `color` target, such as the cooked underwater material,
keeps the encoded float intermediate. With attachment-only compatible
work, the last color writer and the overlays share the endpoint and
there is no current-output present pass. For composited views, the
endpoint is the owned per-view output that feeds the compositor.

After-tonemap depth has two named input ports.

| Port | Signal and use |
|:--|:--|
| `depth` | The scene's current depth attachment, paired with the raster View. Use `sceneTemporalRasterUv` to add raster jitter to the normalized output coordinate and `sceneTemporalDepthTexel` to address the sampled depth extent. The built-in underwater material uses this port. |
| `output-depth` | Single-sample coverage at output size with an unjittered View. The graph reuses already aligned single-sample depth or draws opaque, Water and single-layer medium coverage on demand. Sample this port explicitly when the effect requires an exact silhouette. |

`sceneDepth: 'before-pass'` specifies the read/write ordering of a pass.
Use `output-depth` if an existing after-tonemap pass relies on exact
output-pixel coverage. Ordinary reads of `depth` add no geometry draw.

Raw-only surfaces retain receipt-bound `final-display` observations in a graph-owned
encoded texture and present those same pixels without a second color transform;
unobserved frames write directly to the surface.
Observation requests preserve the authored post-processing order and FXAA color
domain. When the ordinary combined output path has no linear-LDR target, a
`linear-ldr` request adds a separate tone-only readback branch; it does not replace
the displayed image's producer. Final-display capture follows the final output
and debug overlay.
Without storage buffers, one baseline `rgba32uint` texture retains the complete
96-byte light slots, cluster grid, and membership indices. It supports the same
256-light and index budgets; unsigned channel masks retain their original bits.
When AO is enabled, a row-aligned, disjoint visibility region follows the full
Cluster payload in the same texture. The 64-byte group-2 Cluster uniform carries
its base word, logical extent, packed row stride, and selected direct AO strength.
Texture extent admission covers both regions; writes preserve the other owner's
data, and queue-fenced retirement replaces the complete generation. Sharing
this sampled binding keeps every authored Standard map within WebGL2's 16
sampled-texture budget. Missing a usable transport or complete integer-texture
extent returns `standard-cluster-transport-unavailable` with `requested` and
`admitted` counts.

All transports consume the same complete CPU canonical corpus; the compute
lane materializes the GPU index list, while CPU lanes upload that list unchanged.
A Dawn readback that compares the GPU list with the canonical
corpus is the proof of GPU membership; until that readback runs, evidence is
`not-proven`, never a synthetic completion state.

Points/Lines use the existing main geometry pass with portable triangle expansion.
Native line rasterization, lit/shadow line materials, configurable cap/join styles,
and line-specific picking are outside this route.

Reference behavior is pinned to [Three.js r184 Line](https://github.com/mrdoob/three.js/blob/r184/src/objects/Line.js),
[LineSegments2](https://github.com/mrdoob/three.js/blob/r184/examples/jsm/lines/LineSegments2.js),
and [LineMaterial](https://github.com/mrdoob/three.js/blob/r184/examples/jsm/lines/LineMaterial.js).
Local cumulative distance, signed dash offset, positive-modulo periods,
perspective near-plane clipping and viewport-aware width follow those routes.
Engine computes distance during mesh preparation (including indexed geometry),
so authors do not call `computeLineDistances`. Solid strips use bounded miters
and butt ends rather than Line2's overlapping round caps. `gapSize: 0` selects
solid rendering without a separate dashed material or shader variant.

The shared `continuous-lines.fixture.ts` runs through Browser WebGPU and Dawn:
60 completed frames, solid and dashed paths, indexed closure, diagonal width,
negative phase updates, near-plane clipping, perspective distance, resize,
legacy points/lists, live pixels, RHI Debug v7 capture,
fresh-device replay equality and a missing-draw falsifier. Evidence is written to
`artifacts/continuous-lines/{browser,dawn}/`.

## Standard Surface authoring

`Materials.standard` is the import-first material entry for lit content. A
default call uses the built-in Surface; a custom call names one imported WGSL
Surface and provides only its root parameter contract:

```ts
import { Materials } from '@forgeax/engine-render';

const material = Materials.standard({
  surfaceModule: 'game_3d::rusted_iron_surface',
  parameters: [
    { name: 'ironColor', type: 'color' },
    { name: 'rustDark', type: 'color' },
    { name: 'rustBright', type: 'color' },
    { name: 'noiseScale', type: 'f32', default: 1.85 },
  ],
  values: {
    ironColor: [0.4, 0.45, 0.47, 1],
    rustDark: [0.42, 0.085, 0.018, 1],
    rustBright: [0.95, 0.34, 0.055, 1],
    noiseScale: 1.85,
  },
});
```

The helper publishes the complete Standard base declarations together with
the custom parameters on the returned root MaterialAsset. Compiler and loader
project that published contract without adding fields based on a Pass module.
Physical layer declarations remain sparse. A custom full-shader material does
not acquire Standard semantics by adding a shadow Pass or a `surface` slot.
When a producer also publishes `vs_main` and `vs_scene_index` for a controlled
full-custom program, the same prepared material can use the GPU-driven indirect
lane; ordinary custom WGSL without that ABI remains on its direct/specialized
lane.

The custom WGSL implements only `evaluate_surface`; it does not declare
stages, bindings, lighting, or output code. The Engine composes the result
with its Standard shader and derives the pass family: opaque base-only
materials receive Forward, Deferred, and ShadowCaster; a physical second
layer or transmission receives Forward and ShadowCaster; blending follows the
same forward-only policy. This section is about the Standard lane, not the
separate Points/Lines admission rule above. See the
[`shader Surface contract`](../shader/README.md#standard-surface-contract) and
the [`game-3d` import example](../../templates/game-3d/docs/guide.md#import-first-surface-material-example)
for the source and Pack route. Water and other participating media use the
separate [Single-layer medium Surface](#single-layer-medium-surface) ABI and
runtime route.

The compiler and renderer share one pure `StandardLayerPlan`:
`deriveStandardLayerPlan(effectiveParameters)`. It is the only derivation used
for the composed source closure, pass projection, and program identity, so a
consumer never re-infers physical layers from `SurfaceData`.

| Root contract | `StandardLayerPlan` result | Render projection |
|:--|:--|:--|
| base-only Standard | no second physical layer | Deferred plus Forward and ShadowCaster |
| Standard with a physical layer | physical layer present | Forward plus ShadowCaster |
| full-custom escape hatch | no Standard plan | authored custom pass contract; GPU-driven only with a published direct/scene-index ABI |

## Points and Lines runtime contract

The complete public closure is `MeshAsset` topology, one `Points` or `Lines`
component, `Materials.unlit`, and the Standard renderer. The owner retains the
source view, derives expanded geometry during prepare, and records the dedicated
points-lines pipeline in the active main geometry pass. Applications do not
create a second mesh, GPU buffer, shader module, cache, recovery ledger, or
backend branch.

`MeshRenderer.preparePipelines` uses the expanded triangle stream and the same
point/line material request as visible recording, including round-cap entry
selection. It prepares no extra geometry or draw. Hidden noncasters and
Points/Lines do not request ShadowCaster pipelines.

| Surface | Supported contract | Refused or not claimed |
|:--|:--|:--|
| topology | indexed or non-indexed `point-list` and paired `line-list` | strips, triangles, mixed topology, and odd line tails |
| style | finite positive `Points.size` and `Lines.width`; square, circle or soft points; known `sizeUnits`/`widthUnits`/`cap` labels | negative, non-finite, or lane-conflicting values |
| material | engine-owned `Materials.unlit` forward material | standard/PBR, deferred, shadow-only, or custom runtime shader |
| capability lane | direct WebGPU runtime; clustered unlit preserves the same authoring contract | CPU and WebGL2 require their declared capability route; no pixel result is inferred from RhiNull |
| structural lane | RhiNull records retained projection, preparation, bindings, and draw shape | RhiNull is never hardware or pixel evidence |

Prepare and record remain one lifecycle. A failed result is an owner fact, not a
request to fall back to a generic mesh draw. Inspect the structured error and
repair the source or producer, then retry the same renderer:

```ts
const inspection = renderer.inspect();
const pointsLines = inspection.renderScene.pointsLines;
// Repair the named source or producer, then retry inspection and draw.
report(pointsLines);
```

Inspection reports source bytes, derived bytes, vertex/index counts, cache
state, upload state, draw count, lane, and the retained `lastKnownGood` state.
Recovery is `inspect -> producer rebuild or cold-cook -> prepare -> record`.
It never publishes a partial expansion and never hides a stale-generation or
missing-resource error.

For visual evidence, use the topology probe and retain its raw screenshot,
readback, source/derived byte counts, draw count, and validation errors. A
focused direct-WebGPU probe is evidence for that lane only. The repository-wide
`pnpm test:browser` gate was explicitly skipped by human override in this
milestone and must not be reported as passed; the controlled Dawn attempt
timed out during environment build before Dawn Vitest ran.

The M5 boundary does not include strip joins, caps, dashes, picking, a new CLI
or RPC operation, application-local WGSL, a second Geometry factory, or a
separate cache/recovery authority.

> [!IMPORTANT]
> Owner: render vocabulary and the extract → prepare → record frame boundary. Runtime selects concrete services and calls this package; it does not re-own these tokens.

```ts
import { Camera, MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { createRenderer } from '@forgeax/engine/runtime';

const renderer = await createRenderer(canvas);
const attached = renderer.attach(world);
if (attached.ok) {
  world.update(1 / 60).unwrap();
  renderer.draw({
    source: attached.value,
  });
}
```

`attach` installs renderer-required derived-state systems once. Hosts built
with `createApp` get this wiring automatically. A custom loop attaches each
World before its first update, then keeps `draw` as a read-only consumer of the
state published by `World.update()`.

## Persistent render scene

Every attached World composition bootstraps one renderer-owned CPU projection,
then consumes each World's indexed membership and component write evidence without inspecting clean tables or blocks. One identity-based update
publication merges content, root transforms, and instance changes, including
when all occur in the same frame. Its GPU projection compares affected matrix
and metadata rows before uploading them. Shared material rows are packed once per
GPU synchronization; Primitive, DrawTemplate, and Material rows upload only when
their packed bytes change. Failed uploads retain their dirty rows for retry. An unchanged frame retains its existing
snapshot; unrelated gameplay component writes do not invalidate render state.
There is no exclusive transform/instance scene admission followed by a separate
rebuild implementation. Missing producer evidence causes conservative source
extraction into the same retained projection. World reordering and catalog
reconciliation preserve surviving slots and their submitted temporal history.

The Renderer owns one `SceneComposition`: local World extraction, publication
adoption, source rows, topology, material dispatch, Skin inputs and GPU Scene
preparation run once per Renderer frame or accepted publication. `SceneSlots`
is the unique row owner, with numeric pages over interned contents and a persistent
identity lookup; there is no write-only ECS row mirror. Identity/content pages retain
64 rows, while immutable pose storage is split into eight-row chunks. A pose write
copies only its affected chunks and versions; unchanged chunks and row identities
remain shared. Public matrix windows retain at most one pose chunk rather than a
complete old page. Repeated writes protect already returned windows, including
windows returned before capture. Removing a row clears its copied page's cached
observation without changing held old roots. Clearing the Scene returns its row/
box journal to cold capacity without reusing cursor positions. Bulk row disposal
also drops grown bounds columns, instance hierarchies, Skin scratch and per-slot
staging capacity; held captures keep their values independently. Each view holds a
`PersistentRenderScene` over those shared rows and retains its own camera admission,
residual roster, draw addresses, Skin recordings and successfully submitted history.
A view-specific pipeline change retires only that view's derived state. Held views
observe source changes without advancing their picture history; a new or lapsed
view catches up from the shared rows.

Live view asset consumers subscribe to the shared adoption owner for the view's
lifetime, so same-handle texture edits invalidate a sleeping view's private GI state
without waiting for it to catch up through row advances. Retirement unregisters the
consumer; reset and recovery preserve the live subscription. Changes have no replay
history, and consumer failures remain observable after sibling consumers are notified.
GPU completion still controls physical retirement. One accepted submission advances the shared GPU stamp once, independently
of how many views recorded it.

The ordinary `@forgeax/engine-ecs` Render World manages retained views, lights and
shadow views. Each Renderer frame runs its domain schedules once, in phase order:
`RenderExtract → RenderPrepare → RenderQueue → RenderRecord → RenderCommit → RenderCleanup`.
Physical source, native and folded draw addresses follow their Scene generation.
Native roster reconciliation applies actual membership differences to existing
physical slots. Its quiet output ledgers retain their backing and reference only
the current root's detached numeric identity records; no borrowed row/snapshot is
held. Changes and failures clear the retired or candidate ledger, and clear/shrink
release their entries. A quiet roster creates no per-row membership Map/Set. Retiring keys, source-to-native
replacement and folded work preserve the existing address and retirement order.
This allocation bound does not remove the roster's CPU traversal.

The numeric submission summary and camera membership probes use packed spans.
View phase queries resolve managed unique owner states before callbacks and retain
their semantic row path, documented at each `ecs-row-iteration` call site. Raw
managed slot identifiers are not substitutes for resolved owner state. These
bounded view/control traversals are separate from source-entity locality costs.
Queue stages every view's attempt, sorted phases, prepared graph facts and temporal
resources. Record encodes the ordered graphs and presentation, then submits one
shared command buffer. They never advance simulation
time. A domain registers its systems on the phase that owns its product, reads frame
inputs from World resources, and orders inside a phase by system name. The
`render-views` RenderExtract system reconciles the frame's `RenderViewInput` cameras
into `RenderView` entities, plus one `primary` view for the Renderer's own recorder: the
display while no display CameraView is declared, otherwise the shared capture view
(`capture`) recorded from the first enabled composed view's camera. The role switches in
place, so every record attempt has a view entity. After it, `render-view-cameras`
writes each enabled view's `ViewCamera`: its recording extent (canvas, scaled CameraView
rectangle or physical RenderTarget size), canvas rectangle and final camera with the
extent's aspect and stereo eye applied. RenderPrepare systems and the view's extraction
read that state; nothing re-derives a view camera during recording. Each record attempt writes
its view's `ViewSubmission` (`accepted`, `attempt` frame, `scene`, `temporal`); the
shared submission publishes the frame-level `RenderSubmission` (`accepted` and the GPU
`completion`). Submission rejection retains the named stale input or queue cause through
`render-frame-submit`; diagnostics cannot replace the original rejection. Progressive
cube capture commits only when every recorded view has a ready picture, so an
accepted preparation barrier does not advance captured faces. Commit systems commit a view's state only for its accepted attempt of
the current frame, so a failed submission advances no history: `render-view-history`
advances CameraView cadence this way, and `render-scene-commit` advances the shared GPU
Scene stamp (plus canonical history when a submitting view staged temporal data) once
per accepted Renderer submission. The `render-scene` RenderExtract system adopts
the frame's staged source Worlds or publication into the Renderer's one shared
`SceneComposition` once and publishes `RenderSceneDelta` (the advance every recording
view follows) and `RenderLightInput` (the camera-independent light roster); an
adoption failure is stored there and rethrown by each view's extraction, never
poisoning the Render World. The composition's rows, material dispatch and batch
topology are one `RenderSceneRows` resource with a journal of applied steps:
`render-scene` appends each step, and `render-material-adopt`,
`render-material-passes`, `render-batch-plan` and `render-scene-publish` each
consume it once through their own cursor. The frame's one failure gates every
later step and leaves the observation unaccepted; a cursor that missed a step
drops the composition, which re-derives from its sources. The rows' one
`RowChangeLog` also carries the GPU Scene's content entries (changed slot, old/new
world box or an unbounded mark); `GpuScene.contentCursor` is a position in that
journal, and shadow, cache and irradiance consumers ask `changedSince`,
`changedSlotsSince` and `slotBoundsSince` from their retained cursor. A cursor of
another journal or one the ring overwrote answers unbounded. Standalone rendering fixtures run the same phases through their explicit
test-only World driver, with a primary display view entity; production uses the
Renderer frame entry.
Each view stages its culled dispatch, cameras and sort rows on its `ViewPhases`
component through `render-view-record-start`; `render-phase-sort` (RenderQueue) orders
queue-selected or blended work through the view's retained transparent-sort cache
(profile phase `sort`), and the view records that order. A GPU-driven view stages
nothing because its Scene Passes order their own work.
GPU-driven views also stage producer facts on `ViewGpuDrivenPrepareInput` before
that barrier. The capture owner's `recordsViewWork` admission is shared by Queue
staging and recording: held views without capture work stage no GPU Scene query
or prepare input. `render-gpu-driven-prepare` (RenderQueue, after
`render-ssr-admission`) queries the resident Scene, resolves resident geometry
and producer artifacts, and prepares the GPU owner once. Its frame-stamped
`ViewGpuDriven` outcome carries the inputs and prepared frame recording reads;
preparation failures are closed `unavailable`, `rejected` or `failed` data.
Successful preparation immediately belongs to `render-gpu-driven-abort`, even
if no recording resumes. `render-gpu-driven-raster` runs after
`render-skin-demand` and `render-opaque-plan`, stages the view's raster lane on
its scene owner, and refines late-HZB admission against the actual prepared
raster. Skin therefore reads the previous staged lane before the new lane is
published. Shadow-view updates retain their recording-time graph generation;
GPU resource commit and abort remain in RenderCommit and RenderCleanup.
Direct recorders without a view entity retain the positional preparation path.

GPU Skin preparation is demand-local: a Scene containing Skin inputs does not
activate a rigid view's Skin pipelines or task tail. Active candidates use the
prepared deformation, or the source geometry contract in selector-only plans.
A retained view may keep capacity after Skin demand disappears; it clears the
Skin constant/address windows and skips physical Skin passes, including when
its graph is reused. Shared Scene inputs and recording-scoped CPU tasks retain
their existing owners; GPU candidate maps remain view-local.

Each recording view stages its camera post candidate; `render-post-commit`
(RenderCommit) adopts its antialias observation, depth of field and bloom only for
that view's accepted attempt, and `render-post-cleanup` (RenderCleanup) records the
failed submission and discards bloom for every candidate left. Each recording
view's Feature frame input (scope identity, targets, cloud frame, skylight and
published-Feature admission) is derived by `render-feature-views` (RenderPrepare,
after `render-standard-lighting`) into its `ViewFeatureInput`, and
`render-motion-blur-plan` plans its motion blur into the same component.
Prepared graphics material bindings use the resource scopes of that current view frame
during Prepare; they do not read a later Queue recording attempt or a prior frame.
Recording reads the input and never re-derives it, so a view without one reports
`render-feature-input-unavailable` and records no Features. Each display view's temporal frame candidate (TAA/CloudLayer
frame transaction, view projection, extent) is staged by `render-temporal-stage` (RenderPrepare, after
`render-standard-lighting`), and its Standard output resources plus auto-exposure/LUT
candidates by `render-standard-output-stage`; both store a frame-stamped outcome on
the view (`ViewTemporalStage`, `ViewStandardOutputStage`) and never throw. Recording
reads only that outcome (a rejected preparation is reported by the recording), and
the temporal commit and discard systems promote or drop the candidates as before.
The Renderer's Feature frame is prepared in RenderPrepare too: `render-feature-open` opens it over
every view's input, each installed RenderFeature extracts, plans and prepares as its
own `render-feature:<identity>` system (chained in installation order), and
`render-feature-batch` seals it. Recording reads the sealed batch and never
prepares a Feature; a batch an installed Feature did not join is
`render-feature-batch-incomplete` and records no Features. Each recording view's
composite/post plan (the Feature graph candidate: plans, fullscreen effects, post
identities and their parameter buffers) is written by `render-feature-plan`
(RenderQueue) into its `ViewFeaturePlans`; graph compile reads only that plan, so a
view it did not plan fails naming the system, a recorder outside a Render World view
reads the empty plan, and `render-feature-plan-release` (RenderCleanup) abandons a
plan no recording took. Each compiler produces a frame/device-generation/view receipt. The actual graph
encoder records that receipt; Commit derives plan acknowledgments from current
accepted receipts, including the shared frame graph. The frame settles in the Render World: `render-feature-commit`
(RenderCommit) acknowledges exactly those plans of an accepted `RenderSubmission`
(`onFrameSubmitted` and source acknowledgment) and retires prepared graphics on its
completion; `render-feature-abort` (RenderCleanup) aborts a frame no submission
accepted (`onFrameAborted`). Settlement failures are reported to Renderer error
listeners as one `internal-error` (`detail.error.code` `render-feature-settlement-failed`),
never thrown. A view's adopted graph settles first in RenderCommit:
`render-graph-settle` promotes the graph candidate only when `viewAccepted` and
`ViewSubmission.scene` both hold, and keeps the Feature state it committed; any other view that recorded this frame
(including one whose queue submit succeeded while Feature scene inputs were pending)
reinstalls its previous graph, generations and Feature plans, stashing a graph that
waits on pipeline preparation. It advances the view's `frameNumber` once per recorded
attempt and forwards settlement errors to the Renderer's error registry.
Shared Feature work prepares in `render-feature-graph-compile` (RenderRecord)
from the sealed Feature frame. Recording executes only that frame's receipt,
after scene-input captures; the receipt supplies its submitted plans. An
encode failure is `render-feature-stage-failed` with `stage: 'record'`, kept as
data without poisoning the World.

| Feature work | Preparation and lifetime | Current execution |
|:--|:--|:--|
| Native frame compute/copy using external prepared buffers | A zero-resource command graph belongs to the device scope; each frame keeps its own receipt and leases, including passless fullscreen registrations | Read the current sealed passes, buffers, dispatches and copy barriers, including changing emitter rosters |
| Shared scene inputs, raw work or unsupported resource contracts | Compile the complete shared graph for that frame | Preserve ordinary graph validation, target dependencies and recording failures |
| Eligible Standard transient view work | Keep its original `scene` or `post` contribution and parent color/depth ports; named cloud stages use the ordinary dependency path | Resolve current commands at that same stage; scene radiance remains before TAA and unrelated empty cloud segments acquire no scene-target reads |

`render-feature-graph-retire` transfers an encoded frame-owned graph to the
submission retirement queue before its completion fence settles; an unused
frame-owned graph retires immediately. Native command graphs retire with their
device scope. `featureGraph.sharedFrame` reports preparation routes separately
from submitted plans and GPU completion. The frame must already be open
before its recording coordinator starts, as in the Renderer frame entry.
`render-graph-seal` starts after encoder open and capture and shared Feature
preparation. It validates the current capture result and reads Standard lighting,
topology, SSR, GI, GPU raster, Feature and Pass plans from their view components.
The recording provides its resolved camera, capture class and recording mode.
The standalone graph harness supplies explicit facts to the same compiler.
A missing component produces `graph-build-failed` with its owning system.
Pass plans remain borrowed until `render-pass-plan-release` in Cleanup.
The compiler result goes directly into adoption and resource sealing in the
same system. It stages temporal resources, writes view uniforms, resolves
bindings and prepares native pipelines before any view encodes. Its
`ViewGraphSeal` stores prepared facts and sealed/rejected/failed outcomes;
removing the system produces a structured missing-product failure. Cleanup
clears the staged facts. `render-capture-graph-encode` executes ready capture graphs
in composition order, then `render-feature-graph-encode` executes the shared
compiler receipt, then `render-view-graph-encode` encodes each sealed view graph.
All three consume current products; a removed owner never triggers manual
fallback. Scene-input PSO preparation defers the shared graph and admits only a
preparation barrier; missing encoding or a thrown owner becomes closed failure
data. `recordCompiledFrameGraph` is an ordinary encode kernel returning work and
generation fences, with separate physical-submission settlement; it no longer
suspends a graph transaction. `render-composite-encode` consumes view outputs and
composition, `render-surface-ui-encode` consumes `RenderSurfaceUi`, and
`render-frame-submit` owns the one finish/submit. `render-surface-ui-prepare`
performs actual paint/layout and resource preparation from immutable
`RenderSurfaceUiInput` in Prepare. Scene-free frames prepare their UI in
`render-surface-ui-present-prepare` before the Record encoder opens; it never
substitutes for a missing scene Prepare owner. A stale UI outcome cannot encode. Removing a required owner leaves
no accepted frame; there is no assembly fallback. Submitted-work observers all
receive the same physical fence, including when a sibling observer throws.
`render-view-record-settle` stages each view's physical result and capture completion;
Commit advances only accepted history and Cleanup releases the attempt. An
unencoded preparation barrier never completes reflection probe tickets. The
Prepare temporal stage publishes its view projection for Queue to consume;
a missing stage cannot be replaced by a second matrix calculation. An encoded
view whose physical submit fails still rejects its fallback candidate and retains
only a source-compatible LKG; graph encoding and physical completion are distinct facts.
`ViewRecordAttempt` holds one attempt per entity and frame. Production contains no
per-view recording generator or `FrameSubmission` coordinator. The shared encoder
uses the stable `render-frame` owner label: native validation messages must not
turn one repeated rejected submit into distinct warnings merely because the frame
advanced. Current frame identity stays in World products and UI preparation. The frame driver may
yield once after Queue, before any Record work, while preserving material-version
pins and completion holds. Cancellation at that checkpoint runs Cleanup and
releases all attempts without submitting. Direct low-level fixtures use a test-only
adapter over the same compiler, encoder and physical submission kernels.
`render-graph-submission-commit` publishes accepted timing and GI products after
graph promotion; `render-graph-submission-abort` releases unaccepted timing in
Cleanup. Physical queue completion observers remain fenced to the submitted work,
even when Feature scene inputs prevent accepted history. `render-display-commit`
promotes the encoded display's target receipts, dynamic-resolution state and exact
barrel mapping before record history; Cleanup drops its staged products. The old
ordered frame-graph settlement step table and record-time display commit are gone.
Per-view record kernels read `ViewSettlementOwner` explicitly. Its
`ViewRecordingState` is the one owner of input scopes, direct profile identity,
dispatch counters and transient Feature error cooldowns; constructor closures
hold none of those record helpers. `ViewRecordContext` owns each composed or capture
view's child scope, writable pipeline bindings, capture identity, timing view id and
target color space. Recording selects that component authority explicitly; shared
renderer services remain live on the renderer port. View initialization creates an
owner bag without constructing a standalone RenderSystem facade. The primary device owner (`RendererState`) exposes initialization, post-process
registration, detachment and recovery. It has no drawing or frame-preparation
method. Standalone private-world drawing exists only in the test adapter and
uses the same World schedules and frame driver.
`render-temporal-resolve` resolves and uploads temporal/SSR/GI reprojection inputs
in Queue after graph facts are prepared. Record seal consumes that result and
stages only graph-dependent volume history. A missing resolve product fails closed.
Motion blur installs at
Renderer construction on a device with compute, storage and `rgba16float` targets.
The publisher shrinks a column's storage once demand falls below 1/8 of a capacity
above 64 KiB, so steady deltas cross the Worker with change-sized buffers.
View transparency, Forward selection and OIT eligibility classify per Pass of
the shared material query and skip opaque Pass work unvisited.

`render-capture-graph-compile` reads each requested view's current capture faces,
fitted lights, reflection probes, admitted lighting and topology in RenderRecord,
before its display graph compiles. A missing producer is structured failure data.
Capture graph resources belong to `render-capture-graph-retire`: unused graphs
release immediately; actual encoded work pins them to physical queue completion.
View Feature acknowledgment consumes the graph compiler's frame, device-generation
and view receipt after actual encoding. A preparation-only submission neither
acknowledges the view plan nor promotes its candidate graph.

Lights are Render World entities too. `RenderLights.sync` reconciles each
recording view's extracted lights into one `RenderLight` entity per
source light: a new light spawns, a vanished one despawns, a changed one is
rewritten, and a steady frame compares in place and writes nothing. A
shadow-capable light holds its atlas layer (point cube or spot tile) for its
whole lifetime; each point face or spot view is a `ShadowView` entity linked by
`ShadowViewOf`, retaining its light-space matrix and culling planes, and
despawns with its light. Shadow view identities are `kind:layer:face`, so
another light's arrival or removal never moves or invalidates a retained
shadow. Record consumers read the retained roster (`RenderLights.current`),
whose arrays keep their identity until a light changes; each view adds only its
own directional cascade fit. A light beyond atlas capacity stays unshadowed
until a layer frees.

Shared material parameters and mesh buffers are edited through their owning
`AssetRegistry.update`, `writeRange`, or `replace`. Each write records its own
change evidence. The Renderer adopts shared resource roots without rewriting
their entity bindings; actual Pass and draw execution use fixed frame versions.
Each Renderer independently accepts changes and retains resources until its
submission completes. See the [asset contract](../assets-runtime/README.md).

Persistent CPU records use stable slot addresses, immutable 64-slot pages and
indexed identity/rank lookup. Known writes coalesce within each touched page;
removing or reusing one address never shifts surviving records. Capturing a
`SceneSlotFrame` or its raw/temporal `FrameList` does not expand all records.
Engine-owned consumers use `.at(index)` or iteration for actual queried work;
a transient view rank never becomes a source identity. Native arrays implement
the same readonly consumption interface for cold extraction and actual view
outputs.

A temporal frame captures its scene, submitted-scene, visibility, Mesh and
Material roots. Previous matrices borrow submitted immutable records. Lazy
material reads require an explicit accepted MaterialFrame; an absent accepted
version fails instead of reading a later live resource. Turning temporal work
off or resetting its baseline replaces the current memo root, while explicit
old frame readers retain their own roots and caches. Availability and probe
attachment likewise read captured roots. Diagnostic Mesh/material observations
are expanded only when inspection requests them and release their borrowed
roots on renderer disposal.

Source presence for Terrain, Glyph and Tilemap is maintained at known record
writes, rather than rediscovered by a whole-scene presence query. Ordinary
source-material selections retain their native dispatch owner/revision and Mesh
root; profile-only edits use changed shared materials. Culling may enumerate
actual visibility candidates and build a compact view output, but that work is
separate from persistent storage or change discovery. It compares/reuses
queried output during culling rather than expanding the source roster first.

These mechanisms do not establish a net performance or GC improvement. The
change-driven audit
records the rejected source-only comparison and remaining rendering,
fragmentation, retirement and matched performance gates.

Camera, light, and environment facts refresh independently of geometry.
Initial attachment admits a complete baseline; later updates resolve only recorded changed identities through current entity storage. GPU dirty row addresses use fixed-width radix ordering before
adjacent ranges are coalesced. A failed GPU upload retires that resident; source
acceptance and submitted temporal history remain separate boundaries.

Instance collection revisions refresh only their consumers. Visibility and
parent changes refresh the affected subtree, and joint changes refresh the
retained skin consumers. Shadow pass facts belong to each retained renderable;
frame ownership is derived before camera culling so offscreen casters remain
available. CPU visibility and LOD consume this same projection on
every frame, including frames submitted through GPU-driven raster. No scene
classification enables a second extraction or visibility implementation.

When `RhiCaps.storageBuffer` is available, the same projection owns persistent
Primitive, Instance, Transform, and Material GPU tables. Independent stable
ranges retain instance-local transforms and prepared material records. Actual
draw and LOD inputs belong to the shared execution owner; no per-primitive
draw-template table duplicates them. The schema in `src/gpu-scene-schema.ts` derives byte offsets, signed
and unsigned scalar forms, strides, and WGSL declarations; dirty ranges become
coalesced `queue.writeBuffer` writes and no-change frames upload zero scene
bytes. Device recovery discards only device-owned tables and rebuilds them from
the retained CPU projection.

The typed render-graph evidence path imports those persistent tables without
transferring ownership, runs compute cull → compact → indirect args, and consumes
the result through a graph-owned raster pass. Companion Dawn and Chromium gates
also cover storage-buffer ping-pong, compute-generated indirect dispatch and draw
arguments, storage-texture sampling in raster, and per-mip HZB reduction. These
are real driver/pixel proofs for the GPU-driven boundary; they do not make
RhiNull a pixel backend or make the CPU projection cease to be the scene
authority.

Inspect the current path through `renderer.inspect()`. Its detached CPU snapshot exposes
full rebuilds, no-change and delta frames, transform/material/instance updates,
removals, the consumer-owned read version, projection cardinality, and the last resync
reason. The nested `gpu` status is one of `inactive`, `unsupported`, `resident`,
`rebuild-pending`, or `error`; resident state additionally reports capacity,
upload ranges and bytes, grows, clears, rebuilds, and no-change frames. The
`gpuDriven` inspection reports whether stable frames materialized or validated
GPU-owned rows and whether candidate or batch topology bytes were uploaded. Its
lifetime `residencyValidationScans` and `residencyValidationCacheHits` counters
make the CPU residency boundary auditable: an unchanged persistent frame should
reuse the producer rows, while mesh, device, pipeline, or catalog generations
force a new validation.

When the primary view has the same sources, order and renderable indices as
the retained validation projection, it reuses that producer array directly.
Frame setup reads the current GPU resource generation from its existing owner;
it does not construct the detached inspection snapshot to read that one value.

CPU culling reuses an immutable remapped dispatch entry when its source entry
at the same array position and its visible renderable index are unchanged.
Partial publications can replace the aggregate dispatch array without replacing
every draw. Changed material facts, source order or visible indices generate
new entries, so earlier in-flight frames keep their addresses. Private remapping
storage is bounded by the current source dispatch length and clears rejected
draws; it adds no global object pool or retired-source index.

`renderer.inspect().renderScene.frameCaches` exposes the lifetime hit/miss
counters of the other per-frame plan caches, each keyed on its real inputs rather
than the frame epoch. Rates come from deltas over a window; the lookup unit
differs per cache:

| Field | One lookup | Misses on |
|:--|:--|:--|
| `visibilityProjection` | one main-camera projection per frame | a changed stable-slot or draw revision, World sequence, camera view generation, or renderable/dispatch array (a new visible set or structure) |
| `temporalSnapshots` | one visible renderable's temporal snapshot per frame | a changed slot, source, submitted history or previous-visibility structure; transform-only motion rewrites the retained buffers and hits |
| `transparentSort` | one frame with at least two transparent entries | any adjacent pair of the previous order failing under this frame's keys; layer modes are camera-independent, `TransparentSort.distance` is camera-dependent and misses whenever an orbit swaps a pair |
| `renderBundles` | one drawing bundle segment per compiled scene pass per frame | a changed command in that segment, or its first bundle creation |

Resource-cache cleanup disposes transient buffers first. With no per-entity bind
or instance resource owners, it consumes no row roster and builds no entity Set;
active caches retain the same cross-World, collection and retirement checks.

GPU main and shadow encoders retain each bound group across pipeline transitions.
Physical group identity and the full dynamic-offset shape still control replacement;
changing the pipeline alone does not reset logical RHI binding state. Bundle execution
retains its existing explicit state reset and self-contained segment preludes.

A static or orbiting camera over unchanged meshes should hit the visibility
projection and temporal snapshots; a persistently missing cache names the input
that keeps changing. Only transparent entries are sorted; opaque dispatch order is
never touched.

The retained direct phase qualifies camera-only DISTANCE motion against the
adjacent pairs of its existing sorted order. Their distance differences are
affine along each camera axis. Inside the qualified interval, later motion on
that same axis reuses the order and output without reading rows or evaluating
sort values. All values, including edited rows, keep one common reference eye
until that interval is left; switching axes, order crossings, invalid numeric
inputs and general multi-axis motion use the ordinary exact repair. Qualification
reads the sorted adjacent constraints once after their facts change; the
internal `DirectDrawPhase.work.orderConstraints` counter keeps that O(T) work
visible alongside `evaluated`. This reduces repeated maintenance for coherent
motion; it does not establish an O(changes) bound for arbitrary moving-camera
transparency. Global sorting across different geometry/pipeline bindings and
actual residual draw recording remain on the CPU path.

GPU and renderer contract errors arrive through the single `renderer.subscribe`
event stream (`event.kind === 'error'`); the renderer does not expose a second
error listener registry.

## Order-independent transparency

`Camera.transparency` selects how a view composites its transparent set. The
default `TRANSPARENCY_SORTED` (`0`) keeps the back-to-front `transparent` pass.
`TRANSPARENCY_WEIGHTED_BLENDED` (`1`) opts the view into weighted blended OIT
(McGuire-Bavoil 2013). Any other value throws `CameraError` with code
`camera-transparency-invalid` and `detail.field: 'transparency'`.

```ts
world.set(camera, Camera, { transparency: TRANSPARENCY_WEIGHTED_BLENDED }).unwrap();
// after a draw:
renderer.inspect().transparency;
// { requested, resolved, reason?, capability?, accumulatedDrawCount,
//   sortedDrawCount, ineligible: Record<OitIneligibleReason, number> }
```

### Method

- `oit-accumulate` draws every eligible transparent draw into two targets:
  - accum is `rgba16float`, cleared to `(0, 0, 0, 1)`;
  - weight is `r16float`, cleared to `0`.
- Both targets share one blend:
  - color `one + one` accumulates `rgb·a·w` and `a·w`;
  - alpha `zero + one-minus-src-alpha` accumulates revealage `∏(1 − a)`.
- Accumulation loads scene depth for testing and leaves it unchanged. Zero-opacity fragments
  are discarded.
- `oit-composite` is a full-screen pass. It writes
  `(accum.rgb / max(sum(a*w), 1.25e-6), 1 − revealage)`
  over scene color with straight-alpha over, and discards pixels whose revealage is `1`.
- The three.js r187 weight is `a * clamp(0.03 / ((z/200)^4 + 1e-5), 0.01, 3000)`, where
  `z` is linear view depth. Both stored sums and the composite denominator floor use
  a common factor of `1/8` to leave FP16 accumulation headroom.
  - The CPU reference is `packages/render/src/oit/weight.ts`.
  - The WGSL constants in `packages/shader/src/oit.wgsl` are parity-tested against it.
- The built-in Standard PBR and Unlit programs expose the `fs_oit` (straight alpha) and
  `fs_oit_premultiplied` accumulation entries. Materials do not opt in.

### Approximation

| Contract | Result |
|:--|:--|
| Coverage `1 − ∏(1 − a)` | Exact, and independent of draw order. |
| Color | A depth-weighted average, not the exact over-operator. A single layer is exact; overlapping layers differ from sorted-over by content. |
| Draw order | No effect. The fixture's reversed-order delta is `0`. |

The cyclic three-layer fixture checks the weighted result within `0.05` of its CPU
reference and within `0.01` after reversing the draw order. It also checks that an
additive residual is attenuated by the combined revealage.

Use sorted transparency when exact layered color matters more than order independence.

### Eligibility

A transparent draw accumulates only if it satisfies all of the following. Otherwise it stays
in the sorted pass with one closed `OitIneligibleReason`:

| Reason | Kept sorted when |
|:--|:--|
| `blend-not-eligible` | Blend is neither straight over (`src-alpha / one-minus-src-alpha`) nor premultiplied over (`one / one-minus-src-alpha`). Additive and custom blends stay sorted because they have no transmittance. |
| `depth-write-enabled` | `renderState.depthWriteEnabled === true`. |
| `program-without-oit-output` | The draw is skinned, uses a non-built-in program, uses a `fragmentEntry` other than `fs_main`, or declares `renderState.outputs`. |

`classifyOitDraw` is the single classifier. Recording and inspection both call it.
View resolution looks up the validation producer's ascending renderable indices
directly (binary search for sparse rows). Camera projection and CPU LOD selection
preserve this ordering; dispatch ordering and repeated material passes are independent.

Transmission and single-layer-medium materials are not in the transparent set, so they keep
their own paths.

### Pass order and lane policy

When the view resolves to `weighted-blended` and at least one draw is eligible, the pass order is:
1. `transparent` draws the ineligible residual when present.
2. `oit-accumulate` draws the eligible geometry.
3. `oit-composite` blends the accumulated color over the existing scene.

Additive mesh draws in the residual contribute to the background attenuated by OIT.
With no eligible draw, or under a sorted view, the graph has no OIT pass, pipeline or target.

The sorted `transparent` pass also skips execution when its current CPU material selection is
empty. This removes an otherwise empty full-size color/depth load/store pass without changing
the compiled topology. The existing recorder selector owns that decision; adding a transparent
material resumes the pass on the next frame. A GPU-driven projection or attachment resolve
keeps the pass active, including an empty MSAA resolve. Clear-producing passes retain their
existing behavior. The Dawn gate `empty-transparency.dawn.test.ts` captures those transitions
and compares the restored pixels through Forward, Deferred and MSAA.

| Surface | Policy |
|:--|:--|
| Forward and Deferred | Both lanes share `addStandardTransparentPasses`, which runs after the opaque/deferred lighting result. |
| MSAA 4x | Accum and weight are 4x targets with 1x resolves. The last scene color writer resolves before the composite, which blends onto 1x scene color. Scene-stage features can still need the 4x scene color, so their views retain the multisampled composite. |
| Memory | 10 B/px at 1x; 50 B/px under MSAA 4x (40 B/px multisampled plus 10 B/px resolve). The targets are render-graph leases and are counted in `renderGraphResourceAllocation.liveBytes`. |
| TAA | The composite is a transparent contributor with the same treatment as the `transparent` pass. |
| Fog, DoF, outline, post | Unchanged: they consume the composited scene color. DoF keeps `opaque-depth-approximation`. Outline keeps depth-write-off transparents as non-occluders. |
| Target captures (cube faces, planar reflection) | Stay sorted. |
| GPU-driven lane | Carries no transparent draws, so it is unaffected. |

### Capability and fallback

| Backend | Result |
|:--|:--|
| WebGPU (browser) | Forward, forward MSAA and deferred are pixel-tested. |
| Dawn | Forward, forward MSAA and deferred are pixel-tested, plus capture and replay. |
| rhi-wgpu (WebGL2) | Forward and forward MSAA are pixel-tested (`oit-webgl2.browser.test.ts`). Deferred is independently not admitted on WebGL2. |
| Any device with `caps.rgba16floatRenderable === false` | Resolves `sorted` with `reason: 'capability-absent'` and `capability: 'rgba16floatRenderable'`. |

The gate is capability data, never `backendKind`. The only view-level reason is
`capability-absent`. The shared-blend layout needs no independent-blend capability.

### Inspection and evidence route

- `renderer.inspect().transparency` gives the requested and resolved mode, any fallback
  reason, and draw counts per reason.
- `perFramePassNames` shows `oit-accumulate` and `oit-composite` only when they run.
- In an RHI Debug tape:
  - the accumulate works have fragment entry `fs_oit` (or `fs_oit_premultiplied`) and target
    formats `['rgba16float', 'r16float']`;
  - the composite work is `fs_oit_composite` and binds both accumulation views.
- Under MSAA, `WorkEntry.attachments.colorResolveViewHandleIds` names the resolved views.
  `readResourceAtWork` then reads accum, weight and scene color before and after the composite.

Permanent gates:
- `oit.dawn.test.ts`: pixel reference, order independence and the
  sorted falsifier.
- `oit-capture.dawn.test.ts`: capture, fresh-device replay and target readback.
- `oit-transparency.integration.test.ts`: fallback, reasons, lifecycle and device loss.
- `oit-weight.unit.test.ts`: weight parity and the classifier.
- `oit-webgl2.browser.test.ts`: the same pixel gates on rhi-wgpu WebGL2 (forward, 1x and MSAA).
- `apps/hello/oit`: 60-frame Dawn smoke.

### Grounding

- **Unreal Engine.** Unreal ships SortedTriangles and SortedPixels (MLAB), not WBOIT.
  SortedPixels needs rasterizer-ordered views for deterministic results. WebGPU has none,
  so an MLAB or k-buffer port would depend on atomic order and break order independence.
  The forgeax design takes Unreal's view-level switch (`r.OIT.SortedPixels` is a project/view
  setting), its blend-mode eligibility table, and its front-to-back composite equation.
- **three.js r187.** [OITPassNode](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/tsl/display/OITPassNode.js)
  provides the weight and compositing order. ForgeaX stores revealage in the accumulation
  texture's alpha and weight in a separate R16F target. The shared blend state carries
  WebGL2 MSAA without requiring independent attachment blending.

## Alpha Hash

`Materials.standard({ baseColor: [0.2, 0.7, 0.1, 0.5], alphaHash: true })`
and `Materials.unlit([1, 1, 1, 0.5], { alphaHash: true })` enable stochastic
coverage for foliage, fences and object fades. The default is `false`.
Base-color texture alpha, vertex alpha and material alpha multiply before the
hash comparison; `alphaCutoff` remains an additional hard mask when authored.
Keep the ordinary opaque queue, blending disabled and depth writes enabled.
Surviving fragments write ordinary depth, so submission order does not require
transparent back-to-front sorting. This is a noisy coverage approximation.

| Path | Coverage contract |
|:--|:--|
| Standard Forward / Deferred / depth | Shared default Surface evaluates the hash before committing coverage. |
| Standard rigid / skin / GPU Scene shadow | The same Surface consumes object-space position and the selected material row. |
| Unlit color / shadow / temporal | One hash helper consumes the same position and effective alpha. |
| Temporal metadata | Hash discard precedes motion output; fractional stochastic opacity alone does not mark surviving samples reactive. |

Without a temporal filter the algorithm follows [Three.js r184 Alpha Hash](https://github.com/mrdoob/three.js/blob/r184/src/renderers/shaders/ShaderChunk/alphahash_pars_fragment.glsl.js):
object-space noise, derivative-selected adjacent logarithmic scales, CDF
correction and scale `0.05`. Degenerate derivatives and exact octave boundaries
remain finite, and the mask stays fixed on the surface, so nothing flickers.

Under `Camera.antialias` TAA (`3`) or TSR (`5`) the display View selects the
temporal regime, as Unreal's dithered opacity does: the threshold is
interleaved gradient noise of the raster pixel, rotated every frame by a
golden-ratio step (`View.surfaceMipBias.y`, flag `.z`). Each pixel walks a
non-repeating, low-discrepancy threshold sequence and every 3x3 neighborhood
stays stratified, so the resolver integrates fractional coverage within a few
frames on a held camera. The former object-space hash repeated with the 8 TAA
or 11 TSR jitter phases and left a fixed grain. Forward color, the depth
prepass, the Deferred G-buffer and temporal coverage share the View sample;
shadow, capture and ray evaluation keep the fixed object-space mask.

> [!NOTE]
> Color and shadow cameras generally have different projections and texel
> footprints. They share the coverage rule and opacity, not an identical
> pixel mask at different resolutions. Coincident object-space surfaces can
> share noise; Alpha Hash is not exact order-independent alpha compositing.

The permanent `alpha-hash.dawn.test.ts` fixture
measures coverage, TAA and Deferred TSR convergence through the Renderer. Dawn retains the v7 tape,
work indices, fresh-device replay inspection and raw readbacks under
`artifacts/alpha-hash/`. These targeted checks supplement the required core
Browser, Dawn and 60-frame hello/learn smoke gates.

## GPU-driven PBR / shadow / skin navigation

Static shadow depth is an opt-in resource per view. `staticShadowBudgetBytes` defaults to 64 MiB and accepts zero. Half is available for the current depth arrays so the previous generation can retire during replacement. Admission accounts for actual depth32 layer spans, including six faces per cube, sparse atlas slots and the two-layer minimum for array sampling. Directional cascades have priority, followed by point and spot lights in atlas-slot order. Lights outside the allowance draw their casters together at their requested shadow resolution.

The shortest public declaration uses the same `Materials.standard` producer as
the runtime and imported-skin carriers. `alphaCutoff` is the Alpha Mask
contract, and the factory always publishes the matching ShadowCaster pass;
per-entity casting belongs to `ShadowParticipation`.

Visible CPU residual authored casters validate their shader modules and prepare
shadow PSOs before graph recording. Pending work defers the picture through the
existing preparation barrier; declared light views and the residual roster bound
the demand. Engine-owned program origins preserve synchronous direct readiness
even when their cooked keys are hashes. Equal accepted material, Pass and layout
requests share the existing selection owner within one preparation.
Candidate preparation owns only its candidate materials and keeps the
current visible caster roster outside that isolated context.

Frame preparation and device recovery share the material-artifact collector.
It indexes ShadowCaster dispatch once by renderable index and material handle;
the selected last matching dispatch owns both the program identity and its
vertex/fragment entries. Per-draw lookup does not rescan the dispatch roster,
and the index is rebuilt for each collection so replacement publications are
observed without a persistent cache.
Within a collection, the selected program request and entry projection are
resolved once across the visible and shadow receiver lists. Pass, skin,
vertex-color, logical material, scene-index program and entry selection remain
distinct; receipt and vertex-input admission still run for every receiver.
ProbeBlend binding decisions are reused only while their published source
matches the selected WGSL. Direct rendering, GPU Scene and recovery use this
same source check.

Fullscreen graph and pipeline signatures retain a content digest for each
unchanged source instead of serializing WGSL every frame. Parameters, default
bytes, resource reads, storage bindings and entry selection remain part of the
declaration identity. Source edits, including same-length replacements, rebuild
the digest. The weak cache retires with the declaration.

For real CPU submission and completed-frame measurements, use the
repeated Dawn comparison. It covers
both Standard render paths without treating software GPU FPS as hardware FPS.

```ts
import { Materials } from '@forgeax/engine/render';

const material = Materials.standard({
  baseColor: [1, 1, 1, 1],
  alphaCutoff: 0.5,
});
const materialHandle = assets.create(material).unwrap();
void materialHandle;
```

| Candidate | Main GPU lane | Shadow GPU lane | Closed result |
|:--|:--:|:--:|:--|
| Standard opaque or Alpha Mask, finite resources | supported | supported | `gpu` |
| Standard skin with finite current-pose bounds derived from Mesh joint envelopes and the current shared joints | supported | supported | `gpu` |
| Active morph (`MorphWeights` over Mesh `morphTargets`), program whose scene-index vertex entry reads the GPU Scene morph inputs | supported (Mesh batch) | supported (Mesh batch) | `gpu` |
| Skin pose bounds unavailable (missing CPU attributes, non-finite inputs, or singular mesh transform) | refused | refused | `cpu-deformation` |
| Capable resource/pipeline not ready | refused | refused | `blocked` (`resource-not-ready`) |
| Blend, transmission, custom without a published ABI, or unsupported topology | refused | refused | `cpu-semantic` |
| ABI-backed custom Surface/full-custom row within the producer page | supported | supported when a ShadowCaster ABI is published | `gpu` |
| Engine Unlit, rigid, opaque queue (`< RenderQueue.Transparent`), declared material program | supported | supported (`vs_shadow` light projection) | `gpu` |
| Engine Unlit skinned, blended, `Transparent`/`Overlay` queue, or the program-less fallback snapshot | refused | refused | `cpu-semantic` |

Unlit admission is the producer receipt: only the rigid
`GPU_DRIVEN_SCENE_INDEX_AVAILABLE=true` Unlit variant publishes a scene-index
entry, and its row is the schema-derived Unlit uniform layout. GPU batches encode
before the CPU list, so a later-queue pass such as an x-ray overlay keeps its
direct order.

Each shadow-caster parameter buffer receives its fixed cascade indices and
directional/spot modes at creation, including view and recovery replacements.
Frame recording uploads only current spot matrices. Captures retain the fixed
bytes through their ordinary resource bootstrap; they do not require per-frame
header uploads.

Morph weights are GPU Scene row inputs. Each Mesh version's target deltas live
once in the shared input arena (`MeshGeometry.morph`); each morphed row owns a
`(vertexCount, targetCount, deltas, channelMask, weights...)` descriptor named by
its instance row's `customDataStart` (0 = no morph). A weight edit uploads only
the weight suffix under the full allocation's retirement identity; the immutable
Mesh header stays resident, and steady frames upload nothing. Standard,
Standard skin and shadow-caster scene-index vertex stages add the weighted deltas
to the position before skinning and transforms (`sceneIndexMorphPosition`, group 3
binding 8). Morphed rows therefore share one batch per Mesh, material and pass
(`morph` in the batch key and binding) and draw LOD0. A morph batch takes the GPU
route only when the selected program's reflected vertex reads include that
binding; otherwise it records directly. Direct draws (CPU lane, captures, direct
batches) bind a per-entity deformed stream from `GpuResidencyCache.morphGeometry`
(compute when available, else CPU). Extraction expands the authored bounds by the
weighted per-axis target deltas. Motion vectors follow the rigid transform only;
morph weights carry no previous-frame state.

Skin publishes one static ordered joint Binding and shared presentation matrices.
A joint edit changes one shared row without revisiting its Skin consumers. Actual
pre-cull work derives current-pose bounds from shared Mesh influence envelopes;
it does not retain a per-character vertex copy or synchronized palette. The
mesh-node transform is not applied a second time to world-space Skin results.

Cook certifies `MaterialProgramAbi.positionBounds: 'standard-input'` only for
trusted Engine vertex templates with their validated input/displacement and
linear Skin contract. Every selected Pass must carry that proof. A Surface with
its own `deform_vertex` publishes `'standard-surface'` instead: it stays in the
depth prepass, whose entry runs the same vertex function, and is uncullable. Paired Skin
vertex inputs establish layout capability alone. Unknown custom vertex programs,
missing poses, active morphs and unsupported weights or arithmetic remain
uncullable; bind-pose bounds never substitute for missing proof. The former
`MeshRenderer.conservativeSkinBounds` option is removed with the exact/per-Skin
bounds owner.

This policy can admit extra invisible geometry. It preserves the original mesh, pose,
materials, shadows and animation; evaluate the extra culling admissions against the
saved CPU work for the target scene.

Authored bind-pose bounds cannot replace this current-pose enclosure. Each palette
receipt retains a detached bounds snapshot, including when its GPU allocation is reused.
When this projection is unavailable, the Skin remains conservatively visible on the
CPU admission path rather than falling back to the static Mesh envelope.

The custom row is deliberately about the published producer contract, not a
shader-name allowlist. A custom program is eligible only when its cooked receipt
contains matching direct/scene-index entries, reflected resources, vertex inputs,
and a schema-derived row no larger than the canonical Standard GPU Scene row. Custom
storage-buffer resources, renderer-local/video sources, and pass attachments that
have no corresponding prepared owner remain on their specialized lane until that
owner publishes the missing binding and recovery contract. The legacy
[`custom-shader` demo](../../apps/hello/custom-shader) is direct-only by design;
it does not publish `vs_scene_index`, so it is not evidence for the indirect lane.

Clustered local lights and AO use the same group-2 lighting bindings in direct
and scene-index programs, including custom Surface programs. These switches do
not disable GPU-driven admission. AO input can use a compatible Deferred
producer or the selected Forward material-input pass; AO alone does not require
`renderPath: 'deferred'`. SSR's fallback MRT selects the corresponding
scene-index fragment variant; background probe capture preserves the display
view's GPU submission. Each pass selects its own material slots and color
attachments. Shared materials at different local probes retain separate binding
classes so deduplication cannot substitute one object's reflection environment.

On devices without storage buffers, Standard Forward projects the complete prepared
Cluster membership and 96-byte local-light records through `rgba32uint` textures.
Point, Spot and Rect lights retain the same BRDF, shadows, modifiers and unsigned
lighting-channel predicate. Texture extent admission and the author-selected light
budget fail before upload when the complete payload cannot be represented; no light
is silently dropped and there is no separate four-point policy.

### Static TextureAsset admission

Static PBR and Alpha Mask resources are admitted only from registered shared
`TextureAsset` and `SamplerAsset` payloads. The resource-class identity is the
sorted handle-pair projection used by the prepared material; it is not an
array-position guess. Dynamic `RenderTargetTextureSource` and video sources
remain their own CPU semantic boundary and are never coerced into a static
GPU texture candidate.

The focused topology fixture allocates and resolves real static shared refs for
resource classes `1`, `16`, and `256`, then builds `100,000` candidates for each
class. It is structural admission evidence, not a physical-GPU benchmark:

```sh
FORGEAX_SKIP_HARNESS_SYNC=1 pnpm exec vitest run --project=@forgeax/engine-render \
  packages/render/src/__tests__/gpu-driven-batch-topology-pbr.unit.test.ts \
  --no-file-parallelism --reporter=dot
```

### Point and Spot shadow authoring → view inspection

`PointLight` and `SpotLight` shadow views are public light facts, not a hidden
GPU slot API. A Spot author declares a companion `Transform`, outgoing
`direction`, cone angles in degrees, and the embedded shadow policy:

```ts
import { SpotLight } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';

world.spawn(
  { component: Transform, data: { pos: [0, 5, 0] } },
  {
    component: SpotLight,
    data: {
      direction: [0, -1, 0],
      range: 20,
      innerConeDeg: 15,
      outerConeDeg: 35,
      castShadow: true,
      mapSize: 1024,
      pcfKernelSize: 3,
    },
  },
);
```

| Author fact | Contract |
|:--|:--|
| `direction` / `Transform` | Outgoing direction plus the light position; both are required for a useful view |
| `range` | World units; default `Infinity` (no distance cutoff). Finite ranges bound cluster membership. |
| `innerConeDeg` / `outerConeDeg` | Degrees; `0 ≤ inner ≤ outer ≤ 90`, outer > 0, defaults `0` / `60` (KHR inner default: falloff spans the cone, so setting only `outerConeDeg` is always valid). Equal angles give Three's penumbra-0 hard cone. |
| `castShadow` | Defaults `false`; set `true` to request shadow maps |
| `nearPlane`, `farPlane` | Shadow projection defaults `0.5` / `500` for PointLightShadow and SpotLight. Positive finite light range replaces far; unlimited range uses far. Effective far must exceed near. |
| `mapSize`, `pcfKernelSize` | Shadow map resolution and odd PCF width; defaults `1024` / `3` |
| `cookie` / `projector` | Optional GUID-backed static texture facts; dynamic target/video sources stay outside GPU admission |

Spot `depthBias`, `normalBias` and `pcfKernelSize` are live per-frame values
with normalized reverse-Z depth bias (default 0.00001) and world-space
normal bias (default 0.05). Generated Unlit/Standard shadow passes preserve
the material's culling (`back` by default), following UE's traditional CSM
policy. The light-facing entry surface must remain an occluder when receiver
bias and filter taps reach inside a solid near contact. Reversing single-sided
culling to store the exit surface, as Three's non-VSM path does, can classify
those samples as lit in this receiver/filter implementation. Double-sided
materials retain both faces; explicit custom ShadowCaster passes retain their
authored raster state. Point-face projection winding is corrected separately.

The shared `cube-plane-shadow-contact` Browser/Dawn regression uses a touching
cube and plane with the default light settings in Forward and Deferred. It
checks every pixel of the analytic central contact band against a shadow-disabled
image, with screen-space contact shadows disabled, and
independently checks exposed ground and the lit cube top for self-shadow stripes.
Camera height/distance, sun elevation/yaw, double-sided materials and rotated
scenes exercise both contact and receiver-plane behavior. A darker contact pixel
alone is insufficient evidence: reducing bias can trade a bright gap for acne.

RectAreaLight defaults to a 10 by 10 emitter with unlimited range (`Infinity`),
matching Three's unbounded area light. A finite positive range is an explicit
ForgeAX cutoff; color and intensity remain white and 1.

Bare-engine Directional and Spot lights default to `castShadow: false`; the
`game-3d` template explicitly enables its sun. Point lights still require the
`PointLightShadow` companion. No renderer-wide switch is needed. Meshes without
`ShadowParticipation` cast and receive once a light requests shadows; add the
component with `cast: false` / `receive: false` to opt out per mesh. This retains
a simpler participation contract than Three's renderer/light/mesh switches,
while matching its default absence of shadow-map work. Existing examples and
shadow fixtures explicitly enable their lights to preserve their scenes.

#### Surface direct-light channels

`MeshRenderer.lightingChannels` and `DirectionalLight` / `PointLight` /
`SpotLight` / `RectAreaLight.lightingChannels` author independent 32-bit masks.
A surface receives a light's direct diffuse/specular radiance exactly when
`(receiverMask & lightMask) !== 0`. The default is `LIGHTING_CHANNELS_DEFAULT`
(`0xffffffff`) on both sides; zero receives/emits no surface direct light.
Use `0x80000000` for channel 31: JavaScript's `1 << 31` is negative and invalid.
Camera visibility is independent. Each entity's mask applies to all its material
sections and authored `Instances`; separate entities sharing one GPU batch retain
separate masks. Standard opaque, alpha-clipped, physical, blended and skinned
writers and custom **Surface** programs composed into Standard use that same
matching predicate. A fully custom MaterialPass must consume the public shader
carrier and predicate explicitly; its lighting code remains the author's owner.

```ts
// Character fill and character receiver share channel 1.
world.set(fill, PointLight, { lightingChannels: 2 }).unwrap();
world.set(character, MeshRenderer, { lightingChannels: 2 }).unwrap();
world.set(environmentMesh, MeshRenderer, { lightingChannels: 1 }).unwrap();
```

Author fields use `f64` ECS storage to retain every u32 bit **and** invalid inputs
until validation. Render rejects NaN, fractional, negative,
infinite and overflowing values with `resource-invalid-value`, `detail.receivedKey: 'lightingChannels'`;
no signed wrapping, clamping or float rounding can turn an invalid input into a
valid channel. GPU storage is integer: directional View byte 76, local-light
96-byte slot byte 80, direct Mesh surface row byte 152 (uniform fallback byte 72),
and the unchanged 64-byte GPU Scene primitive byte 44. Runtime writes follow the
existing World change evidence and native publication; captures and independent
CameraViews read the same accepted scene projection.

Deferred location 5 is `rg32uint`: R retains the packed raster normal and Terrain
shadow-family bits, G stores the receiver mask without normalization. This adds
4 bytes/pixel to the prior G-buffer (24 bytes/pixel surface, 32 including SceneColor).
Forward keeps the existing 256-byte aligned Mesh slots; the shader storage row
now includes its 16-byte integer surface tail. There is no extra scene, light list,
render pass or queue submission per channel.

Channels change **receiving direct light**, not casting shadows. Every admitted
caster still enters its existing directional/spot/point producer regardless of
its receiver mask; `ShadowParticipation.cast` remains the independent author
switch. A matching light's direct term retains its ordinary shadow visibility;
`ShadowParticipation.receive: false` still skips that sampling. RectArea has no
shadow producer. Emissive, Skylight/IBL, baked lighting, GI, atmosphere/fog volume
scattering and the opt-in ray reference do not inherit channels. Sprite-lit and
VFX lighting do not consume the MeshRenderer receiver mask. Comparisons with the
ray reference must use all-match surface lighting.

#### Per-entity shadow participation

`ShadowParticipation { cast, receive }` is the single per-entity switch:
`Materials.standard` / `Materials.unlit` always emit a ShadowCaster pass and have
no casting option. It maps to Bevy `NotShadowCaster` / `NotShadowReceiver`. An
entity without it receives, and casts unless every material on it blends
(transparent or additive `renderState.blend`): blended-only meshes such as light
beams, glows and glass cast nothing by default, as with Three.js
`castShadow = false`; author `ShadowParticipation { cast: true }` to make one cast. `cast: false` removes the entity
from every directional, spot and point shadow map while it stays visible.
`receive: false` stops its own surface from sampling directional, contact,
capsule, spot and point shadows, and it keeps casting. Deferred carries the
receive flag in the GBuffer. WebGL2 carries the same no-receive bit in the existing uniform Mesh surface tail; rigid and skinned Forward use it without enlarging the binding. Toggles are
ordinary `world.set` writes and apply on the next extracted frame.

After a successful `draw`, inspect the same renderer projection:

```ts
const channels = renderer.inspect().renderScene.gpuDriven.channels;
const spotViews = channels.filter((channel) => channel.viewPass === 'spot-shadow');
const pointFaces = channels.filter((channel) => channel.viewPass === 'point-shadow');
void spotViews; // lane, reason, drawCount, and viewIndex are bounded facts.
void pointFaces; // point views additionally expose the cube `face`.
```

The per-view cache is keyed by light identity and view parameters. A cache hit
does not dispatch or record a duplicate shadow view. The inspection labels and
identity helpers are anchored in
[`spot-light.ts`](src/components/spot-light.ts),
[`shadow-views.ts`](src/gpu-driven/shadow-views.ts), and
[`frame.ts`](src/record/frame.ts); repair the producer named by a structured
`failure.detail` before retrying the unchanged frame.

For offline recovery, read `renderer.inspect().renderScene.gpuDriven.channels`.
A blocked channel carries one bounded `failure` projection with the same
closed `code`, `detail.owner`, `detail.reason`, and `detail.recovery` that the
renderer error stream emits. Repair that owner, recook or republish its
producer artifact, and retry the identical frame; `hint` is explanatory text,
not a value to parse. A blocked capable candidate is not permission to issue a
duplicate CPU draw.

## GPU-driven view kernel

`BatchTopology` groups eligible rigid draw items by immutable geometry,
material, render-state, and command compatibility. One primitive can contribute
multiple submesh draw items, and each draw item uses a closed indexed or
non-indexed five-word indirect command. A per-view typed graph records
`reset -> frustum/compact -> finalize` over persistent candidate and batch
buffers. The compute path validates generation and active flags, composes the
primitive world transform with each ordinary instance-local transform, writes a
compact `(meshProjectionRow, materialOrPaletteRow)` stream, sets explicit
overflow flags, and emits indirect arguments with `firstInstance = 0`. The low
bit of the candidate admission word controls submission; its upper bits carry
the batch-local projected mesh row. Rigid rows address the generated material
table, while skin rows address the persistent palette through
`Instance.customDataStart`.

The Standard frame activates the production raster lane only when compute,
storage buffers, indirect drawing, and producer-owned Standard PBR artifacts
are all ready. It covers opaque and Alpha Mask rigid/skin candidates whose
geometry, resource class, reflection, palette address, and (for skin) finite
producer-authored bounds satisfy the prepared contract. Main and directional,
spot, or point shadow views consume the same scene and topology, but keep
view-local visibility and projection bindings. Ownership is per draw item and
view pass, so one draw can be GPU-owned in the main/shadow channels while an
unrelated semantic pass remains CPU-owned.

Indirect encode never classifies a batch against the camera: every live batch
keeps its commands and the GPU cull rejects its instances. Stock recording groups
live batches into stable-ID runs of 32; a run whose batches, physical buffers and
resolved material/pipeline/mesh groups are unchanged replays its retained bundle,
so a steady frame re-encodes only runs holding an edited batch. Only the Surface
`nearest-layer`/`color` passes, whose draws feed the in-order submission
observation, record directly.

Each pass encode resolves a distinct material or raster class at most once.
After a recorded run's entire owner map matches, that immutable map witnesses
those resolutions for the rest of the encode. New keys and partial failures use
a lazy memo; successful prefix resolutions survive a throw or callback reentry.
Every frame still rechecks physical buffers, material slots and selected pass
membership. Those facts compare directly in their production order, including
after a mismatch; only a newly recorded run captures a detached fact array.
Failed encodes publish no partial retained runs.

Shadow content retains selected texture/sampler versions and scope membership.
When a shader reads no resource bindings and the selected immutable snapshot
is the exact member of the fixed material frame, that frame already witnesses
its numeric values; shadow preparation does not copy the same material state
again. Raw or overridden snapshots retain their independent content capture.

View uniform uploads borrow bounded numeric staging storage, clearing optional
lanes per invocation. Getter or queue callback reentry uses independent storage;
failed writes restore the invocation guard. Queue writes consume their bytes
before returning, and public snapshots never retain the staging array. Matrix
helpers accept explicit output while preserving fresh default and overlapping
capture-input behavior.

Material cook capability projections retain two immutable scalar domains for
ordinary and visible-surface work. Device capabilities and limits are read on
each call; a backend/capability change replaces the corresponding projection.
Standard feature attachment rosters retain only the latest format/sample/history
combination and its immutable logical projection. Borrowed target arrays keep
the original getter-reading projection path and are never admitted by freezing
or by a public marker.

Reflection fallback tickets share only complete unchanged immutable projection
and signature evidence. The existing latest-ticket owner retains that evidence;
probe generations, selection, extents and Skylight/environment inputs are rechecked
by value before reuse. No second per-consumer cache is introduced.
Tickets, frame/device generations, retirement and
completion admission remain independent. Empty consumers share the fixed neutral
projection and skip unused environment lookup/signature work. Camera frusta borrow
bounded numeric intermediates while returning detached plane arrays; nested getter
calls acquire independent scratch and exceptions restore the guard.

The stock recorder retains one complete detached frame-graph key witness and
reuses its canonical diagnostic string when every fact matches. Borrowed pipeline
config remains natively serialized on every call. A profile can bypass repeated
serialization only after deep-frozen plain-JSON qualification. Custom/opaque nodes
refuse witness reuse; raw/custom recording keeps the original key path. Graph
recovery/disposal drops the witness with the installed graph generation.

The private recorder transfers its newly created shadow-view requests into the
current pool read domain, filling the existing request rather than making rest
and update copies. Static/final layers still own separate requests; lazy camera
reads retain their frame lifetime. Borrowed updateShadowViews callers omit the
internal ownership argument and keep the original copy/getter path. Transferred
requests must be fresh and must not be reused by the producer.

Prepared GPU frames expose internal topology and shadow-publication reads as
explicit functions; assembly invokes them at the original consumption boundary.
Published shadow maps have a frozen capability wrapper with no mutation methods.
An unchanged ordered key/value roster reuses that wrapper, while changed or
reordered entries publish a new one without mutating old frames. Shadow topology
serialization retains one complete active-key/resource-generation witness per
pool; each read checks the current values before reusing its string.

The topology contributes each `(primitive, source draw, instance ordinal)` once.
Prepared draw facts prove resource admission once per source draw; ownership
combines these facts with the complete authored draw count times instance count.
Incomplete admission cannot claim all draws. This uses no candidate array copies,
per-instance eligibility strings, or repeated source draw resolution.

Transparent/blend, transmission, unsupported prepared variants, and
skin without a producer-authored conservative bound stay on an explicit CPU
semantic or CPU deformation lane. A producer-published custom Surface or
full-custom ABI follows the same GPU lane when its selected Pass passes the
prepared contract; an ordinary custom WGSL artifact without that ABI remains
CPU/specialized. WebGL2 selects capability
fallback from the same persistent projection; it does not emulate compute.
Missing capable-path artifacts and failed resource publication are structured
errors that block graph promotion rather than silently drawing the same item a
second time through CPU semantics.

Buffer capacities follow actual membership and the device's real limits.
Visible windows are sized in 64-entry units from each batch's members and grow
by 1.5x on relocation; a view's visible stream allocates its aligned
requirement plus 25% headroom and grows by 1.5x, with slack clamped to
`maxStorageBufferBindingSize`. Only views given an occlusion camera reserve
the late-phase mirror. The Skin demand hash/roster scale with
`min(candidates, joints)`; only the per-candidate reference column scales with
the task. GPU Scene row tables double up to the bindable row count. Device
admission requests the adapter's `maxBufferSize` and
`maxStorageBufferBindingSize` when they exceed the defaults. A requirement
beyond the bound is a structured `limit-exceeded` error; tables are not split
into multiple bindings (the 128-byte transform table is the first ceiling:
1,048,576 rows at the 128 MiB default).

> [!WARNING]
> A GPU selector overflow is fail-closed: `finalize` emits zero indirect
> instances for the affected batch and inspection reports `overflow=true`.
> The last-known-good resource generation remains authoritative until the
> producer can rebuild with sufficient capacity. Missing skin bounds are also
> intentionally conservative: they remain CPU deformation work; bind-pose
> bounds are never invented as animation bounds.

The bounded `gpuDriven.channels` inspection reports the selected lane and
closed reason for each view pass. Blocked promotion additionally exposes the
producer-owned `failure` (`code`, `expected`, `hint`, and typed `detail`) so an
AI caller can branch on owner/recovery without decoding an error string. The
same `GpuDrivenPreparationError` is delivered through the renderer error
stream. The inspection also reports topology revision, candidates,
batches, visible capacity, buffer capacities, update count, upload bytes,
rebuild count, overflow, retry count, and last-known-good generation. RhiNull
verifies graph dependency order and stable-frame zero work; local Dawn verifies
the command, binding, palette, shadow-view, and readback contracts. The
renderer-level integration also proves that the built-in Standard graph
contains the compute chain before `main`, with no GPU plus CPU duplicate draws.
The renderer retains one graph, one compile owner, one encoder, and one submit
route.

> [!NOTE]
> Skinned lanes, visibility/hierarchy
> changes, and unsupported render-relevant structural changes currently take
> an explicit reconcile path. The projection and GPU tables already define
> stable slot, generation, create, update, remove, grow, clear, and rebuild
> semantics; later coverage can make those changes entity-local without adding
> another scene authority.

### Two-phase HZB occlusion

The Standard Deferred camera adds two-phase HZB occlusion to its GPU instance
frustum cull:

```text
early scene pass (last frame's visible items)
  -> occlusion-hzb-seed / -reduce-chain (furthest)
  -> gpu-driven.occlusion-cull -> gpu-driven.occlusion-finalize-indirect
  -> g-buffer-late (newly revealed items only)
```

The early phase draws only items whose per-instance visibility bit was set the
previous frame. The late cull tests every other frustum-visible item's
projected bounds against the pyramid level whose texels cover the footprint;
an item is hidden only when its nearest point lies behind the farthest depth
of every covered texel. A degenerate or non-finite footprint stays visible.
The late cull records this frame's bits and mirrors newly visible items into a
second region of the visible buffer, so late draws keep `firstInstance` 0 and
disocclusion never costs a frame. Under MSAA the pyramid seed takes the
farthest of every sample and treats a texel as empty when any sample is. The history is
keyed by camera identity, history version, and aspect; the first frame,
recovery, or a key change invalidates it, and the early phase then draws
everything. View buffer growth (a World joining the view) carries the bits
into the new counters; rows new to the bitmap take the late test.

> [!NOTE]
> This deliberately deviates from reprojecting last frame's pyramid: the
> previous visible set is exact for the current camera, so no reprojection
> error margin or history depth target exists.
> Forward uses the GPU view's single-phase instance selection and shades over
> the completed prepass. `RenderPipelineAsset.config.gpuOcclusion` (or
> `StandardProfile.gpuOcclusion`) controls Deferred occlusion, which defaults
> to enabled. AO, SSR and GI build their pyramids according to their own demand.

#### Shadow casters against the camera pyramid

Under Deferred, shadow passes run after `g-buffer-late`, so each directional
cascade's and spot light's final-layer caster cull also tests the camera
pyramid. A shadow map only darkens receivers inside the caster's light-space
rectangle between depth 0 and the caster's nearest light depth (reversed Z). That
prism, widened by the receiver filter footprint (PCF/PCSS radius plus two
texels) and the normal offset, is split into eight depth slabs. Each slab is
unprojected through the inverse light view-projection, clipped at the camera
near plane, and tested against the pyramid. The test uses the main cull's
margin, but it reads a 4x4 texel footprint one level finer than the main cull's
2x2. A low camera sees slabs hugging the horizon, where the coarser level would
reach the sky above the occluders. A caster is skipped when every slab is
off-screen, beyond the far plane or behind the pyramid. No receiver it could
shadow is visible, so the final image is unchanged. The caster's own box lies
inside its prism, so a box the same 4x4 test cannot hide keeps the caster
before any slab is built, and the walk starts at the caster's own slab. A view
that sees most casters therefore pays about one pyramid test per caster.

The cull is off whenever anything other than the main camera reads the shadow maps. The graph binds the
pyramid only when there is no ray-diffuse, enabled volumetric fog, cube capture,
reflection probe work, planar reflection or feature scene input. Forward
lanes never bind it, because their main pass samples the maps before a
pyramid exists. It is also off for point lights, for static layers (whose
cache must stay camera-independent), and for a light matrix without a usable
inverse. Depth rastered under the cull is never reused. A view whose content
changes keeps culling every frame, and once it rests, the frame that would hit
the cache re-rasters every caster once without the cull
(`invalidationReason: 'camera-culled'`).
`renderer.inspect().shadowRaster.views[].cameraCulled` counts the skipped
casters. The count reaches the view's current record even when a re-culled
view has been replaced before its readback lands. The Dawn and browser gate `gpu-driven-view.*.test.ts` proves that hidden casters
are skipped, that a caster whose receivers sweep into view is kept, and that the
filter dilation keeps an edge caster. Its FALSIFY cases cull without dilation and cull
the side light once a wall hides every receiver.

`readLodSelection()` reports `occlusion: { culled, late }` for the late
phase, and `renderer.inspect().lodOcclusion`
(`forgeax::lod-occlusion-inspection::v4`) derives its `occluded` and
`visible` counts from that same GPU selection. The Dawn gate `gpu-driven-view.dawn.test.ts` proves a hidden item skips
both phases, returns through the late phase in the frame its occluder
disappears, and keeps a partially visible item; its FALSIFY case shrinks the
footprint and must wrongly cull that partial item.

### Offline inspect → repair owner → retry

Use the detached channel to identify the next owner without opening a browser
or reading live GPU objects:

```mermaid
flowchart LR
  A["inspect gpuDriven.channels"] --> B{"lane / reason"}
  B -->|"gpu / none"| C["record the same graph"]
  B -->|"blocked / resource-not-ready"| D["repair failure.detail.owner"]
  D --> E["recook or publish the receipt"]
  E --> F["retry the identical frame request"]
```

The three public navigation entries are [`shader`](../shader/README.md#gpu-driven-pbr--shadow--skin-navigation),
[`runtime`](../runtime/README.md#gpu-driven-pbr--shadow--skin-navigation), and
this render owner. The two executable carriers are
[`hello-skin`](../../apps/hello/skin/README.md#gpu-driven-skin-carrier) and
[`hello-fbx-skin`](../../apps/hello/fbx-skin/README.md#gpu-driven-fbx-carrier).
Their Dawn smoke commands remain independent evidence; RhiNull proves graph
ownership and deterministic lane facts only.

Features are supplied through the construction options (`features: [...]`) and
enter the same host-owned extract → plan → graph projection path. The public
`Renderer` intentionally has no install/uninstall methods: optional capability
lifetime belongs to the App host, while recovery re-runs the plan against the
replacement device generation.

| This package owns | Excluded concepts |
|:--|:--|
| Camera/light/mesh vocabulary, `Renderer`, render errors, documented pipeline operations | Backend selection, asset import, ECS scheduling, animation playback, optional text/tile/sprite authoring |

The stable surface is [`src/index.ts`](src/index.ts). `RenderError` is closed and carries actionable detail. Runtime alone owns host assembly and its `EngineEnvironmentError` rejection contract; render's construction seam is internal to that dependency path.

## Tone mapping output contract

The public mode names are the same names used by the Three r184 oracle:

| Mode | Public constant | Output behavior |
|:--|:--|:--|
| `linear` | `TONEMAP_LINEAR` | Exposure, then clamp to LDR |
| `reinhard` | `TONEMAP_REINHARD` | Per-channel Reinhard |
| `cineon` | `TONEMAP_CINEON` | Cineon filmic curve |
| `aces-filmic` | `TONEMAP_ACES_FILMIC` | ACES filmic curve |
| `agx` | `TONEMAP_AGX` | AgX curve |
| `neutral` | `TONEMAP_NEUTRAL` | Khronos neutral curve |

`TONEMAP_UE_FILMIC` (`ue-filmic`) has no Three counterpart: it is Unreal's default
Filmic tone curve with Unreal's default post-process settings (slope 0.88, toe
0.55, shoulder 0.26, black clip 0, white clip 0.04, blue correction 0.6, expand
gamut 1), including the ACES glow and red modifiers.

`TONEMAP_REINHARD_EXTENDED` is the existing ForgeAX luminance-domain curve. Its
separate `reinhard-extended` name is intentional: it is not a second formula
hidden behind the Three `reinhard` name.

Tone-enabled cameras use one output contract:

```text
linearHdr -- exposure + named tone curve --> linearLdr --> displayEncoded
```

The final capture is the encoded surface result. A linear capture, when a
parity adapter exposes one, remains a separate `linearHdr` or `linearLdr`
sample and must not be compared as if it were the final display capture. The
contract is available as `resolveToneOutputContract(camera.tonemap)` from the
render package. The camera remains the runtime entry point:

```ts
import { Camera, TONEMAP_AGX, perspective } from '@forgeax/engine-render';

world.spawn({
  component: Camera,
  data: {
    ...perspective({ fov: Math.PI / 4, aspect: 1 }),
    tonemap: TONEMAP_AGX,
    exposure: 1,
  },
}).unwrap();
```

`Camera.exposure` is Three's `renderer.toneMappingExposure`: a linear multiplier
applied before every curve in the table above, ACES Filmic included. Only
`TONEMAP_NONE` ignores it, as Three's `NoToneMapping` does. Port a Three scene by
copying its exposure, not by rescaling light intensities. `whitePoint` applies only
to `reinhard-extended`.

#### Three `material.toneMapped = false`

Only Three's `WebGLRenderer` reads `material.toneMapped`. The r185 WebGPU
renderer and its node materials never read it. A `RenderPipeline` renders
`pass(scene, camera)` with `currentToneMapping === NoToneMapping`, then tone-maps
the whole composite once in `outputColorTransform`. That means
`toneMapped: false` materials are tone-mapped like everything else. The Standard
post chain has the same behaviour, so a port of a WebGPU Three scene needs no
per-material flag.

To get WebGL's direct-output semantics, where one material bypasses the curve that
other materials apply, use the encoded Forward route described below:

- Tone-mapped materials declare `fragmentOutput = [mode, exposure, 1, gamut]`.
- Opted-out materials declare `[0, 1, 1, gamut]`.

Limits:

- The HDR Standard post chain (bloom, auto exposure, TAA, Output Transform) has
  no per-material bypass, because every material shares one linear scene target
  before the curve.
- To keep an element out of exposure and the curve, draw it in a separate view
  or an encoded-output graph.

The built-in Output Transform samples the linear scene target and writes the
display-encoded result before FXAA, post effects, and present. Shader source authority is
[`packages/shader/src/tonemap.wgsl`](../shader/src/tonemap.wgsl); the render
package does not duplicate those formulas.

`Camera.clearColor` is written into the linear scene target, so an opaque clear
goes through exposure and the tone curve like any surface. This differs from
Three.js, whose `scene.background` colour is display-referred. The default
`[0, 0, 0, 0]` is transparent: on a premultiplied surface (the WebGPU canvas)
the page behind the canvas shows through tone mapping, FXAA, TAA and bloom.
Without an `Atmosphere`, analytic fog skips background pixels and tints geometry
only. A surface without
premultiplied alpha presents opaque, where a transparent clear shows black.

For a procedural sky, generate an ordinary linear HDR `EquirectAsset` in a Pack
and bind the same asset to `SkyboxBackground` and `Skylight`. This reuses the
existing background, irradiance and prefiltered reflection route.
Use `Atmosphere` when the scene needs the physical atmosphere model.

### Material output and Forward graph composition

`createStandardForwardPipeline(output)` from `render/authoring` retains the native
Forward scene, light, shadow, transparent-draw and MSAA owners. The construction-time
contribution supplies the scene color `format` and `domain`, then declares its
finishing work through `build(context, topology, color, depth, surface)`. The callback
replaces the Standard post chain; it does not acquire a device, submit, or retain GPU
resources outside the graph. Its material writes and any contributed scene effects
must agree with the selected domain. Default Standard keeps linear scene blending.

An encoded-output producer can use the ordinary optional material parameter
`fragmentOutput` described in the [Shader contract](../shader/README.md#fragment-color-output),
choose `rgba8unorm` / `display-encoded`, and present through
`addTypedOutputTransformPass(..., { outputOnly: true, fragmentEntryPoint: 'fs_present' })`.
`addObservationCapturePass(graph, color, 'final-display')` captures the resolved,
graph-owned endpoint when the context requests that domain, including surfaces
whose native canvas cannot be copied. A normal visualization uses identity output;
ordinary colors apply their tone and transfer operation before attachment blending.

## Canvas composition

`surfaceAlphaMode` is chosen at construction: `'opaque'` (default) makes the
page ignore canvas alpha and admits packed `rg11b10ufloat` HDR when supported,
and `'premultiplied'` blends the canvas over the page with the alpha the frame
wrote. A premultiplied request keeps its fallback to the one mode a surface
advertises; an opaque request is never widened to a blending mode and fails
surface configuration instead.

```ts
const renderer = await createRenderer(canvas, { surfaceAlphaMode: 'premultiplied' });
```

## Display-P3 output colour space

The working space stays linear Rec.709. The canvas output colour space is a closed
union `OutputColorSpace = 'srgb' | 'display-p3'` chosen at construction and
reconfigurable at runtime:

```ts
import { createRenderer } from '@forgeax/engine-runtime';
import { displayP3, Materials } from '@forgeax/engine-render';

const renderer = await createRenderer(canvas, { outputColorSpace: 'display-p3' });
const red = Materials.unlit(displayP3([1, 0, 0, 1])); // P3 red, outside Rec.709
const switched = renderer.setOutputColorSpace('srgb'); // takes effect at the next draw
if (!switched.ok) throw switched.error; // invalid value or disposed renderer
const report = renderer.inspect().output.colorSpace;
// { status: 'applied', requested, effective } | { status: 'fallback', ..., fallback }
```

- **Surface.** `'display-p3'` configures the canvas with `colorSpace: 'display-p3'`
  and then reads `getConfiguration()` back. Only an echoed `'display-p3'` counts as
  applied; `'srgb'` configures exactly as before (no `colorSpace` field).
- **Transform.** The Output Transform (the single OETF writer in `tonemap.wgsl`)
  converts linear Rec.709 → linear Display P3 with the D65 matrix derived from the
  primaries, then applies the shared sRGB transfer curve. This happens after tone
  mapping and before dithering. `TonemapParams.outputGamut` (offset 16 of the 32-byte
  layout `TONEMAP_PARAMS_LAYOUT`) is stamped at record time from `report.effective`,
  so a fallback always encodes sRGB.
  Sampling uses fragment pixel centers normalized by the graph-resolved destination
  view extent, including scaled and mip targets. FXAA uses its equal-size input
  pixel grid and pairs negative/positive edge neighbours with the signed step.
- **Exactness.** sRGB output is byte-identical to the previous path, and neutral
  greys encode the same in both spaces. Colours authored through `displayP3()`
  keep their negative Rec.709 components and re-encode to their authored P3 bytes
  (Dawn and Chrome evidence: within 1 LSB).
- **Out-of-range handling.** Linear-LDR is bounded in the *output* gamut: each P3
  channel clips to [0, 1] independently (per-channel clip, no gamut mapping). The
  sRGB output clips each Rec.709 channel instead, so a P3-only colour shifts hue on an
  sRGB surface.
- **Fallback is data.** `fallback.code` is `'canvas-color-space-unsupported'`.
  `fallback.detail.observed` is one of `'configure-rejected'`,
  `'configuration-absent'`, `'color-space-absent'` or `'color-space-mismatch'`, with
  `reported` carrying the backend error code or observed space. The renderer then
  reconfigures an sRGB surface and keeps drawing. Backend behaviour:
  - rhi-wgpu never forwards `colorSpace`.
  - rhi-null reports no configuration.
  - Offscreen hosts without `getConfiguration` report `'configuration-absent'`.
- **Observation.** The final-surface domain is `'final-display'`, and its observation carries `colorSpace: OutputColorSpace`, so
  readback bytes are never misread as sRGB.
- **SSOT.** Primaries live once in `@forgeax/engine-math` `color.RGB_PRIMARIES`.
  `color.LINEAR_SRGB_TO_LINEAR_DISPLAY_P3` is derived from them, and the WGSL block
  in `packages/shader/src/output-encoding.wgsl` is generated by
  `bun scripts/forgeax/generate-output-gamut-wgsl.ts`. A render unit test fails when
  the checked-in block drifts from the primaries.

Limits:
- `RenderTarget` views and the ray reference display always encode sRGB; only the
  canvas surface is widened.
- A Standard LUT samples a Rec.709 [0, 1] cube, so P3-only colours on that path are
  bounded by the LUT domain.
- Filmic tone curves produce Rec.709 output. P3 widens only colours that stay outside
  Rec.709 through `none`/`linear`.
- Wide-gamut content through the FXAA intermediate has not been verified.
- There is no automatic `matchMedia('(color-gamut: p3)')` selection; the caller
  chooses.
- After `setOutputColorSpace`, `inspect().output.colorSpace` stays stale until the
  next draw reconfigures the surface.
- The report lives in the realm that owns the Renderer (under App worker execution,
  that is the render worker).

## Optional CPU profiling

Render accepts the host-owned `Profiler` capability through App assembly. It writes bounded CPU
phase evidence only while a capture is active; it does not add GPU timestamps, ECS spans, a UI, or
a remote method. The artifact and its owner-declared catalog are documented by
[`@forgeax/engine-profiler`](../profiler/README.md).

```ts
import { createProfiler, type Profiler } from '@forgeax/engine-profiler';
import { createRenderer } from '@forgeax/engine-runtime';

const profiler: Profiler = createProfiler();
const renderer = await createRenderer(canvas, { profiler });
```

Use the package's `validateProfileCapture` and `buildProfileModel` entries for offline analysis.

At every capture detail level, Render records `prepare` around the complete `RenderPrepare`
schedule. This coarse owner phase includes feature-host open, per-feature preparation and sealing,
along with the other preparation systems. The existing `extract` phase keeps its narrower meaning:
it measures a view following the accepted scene adoption, not all source extraction work. The
prepare wrapper runs only for an active profiler session and does not add per-system or per-row
timers.

When a persistent scene candidate requests the resource-only frame (`renderables: 'none'`),
Render records `extract/resource-frame` around that candidate callback's `extractFrames` and
capture-view projection. It is nested under the active parent phase, so the scene-owner production
and per-view adoption paths remain distinguishable. Full and changed-entity candidates are not
included. Without an active profiler session, the candidate callback runs directly.

The shared submission barrier records three synchronous CPU phases at every
capture detail level. Each reached phase runs once for the entire view roster:

| Phase | Covers |
|:--|:--|
| `submission/presentation` | Final presentation encoding, including configured screen UI and final-display observation |
| `submission/finish` | Optional timing-tail encoding and the shared command encoder's `finish()` |
| `submission/submit` | Pre-submit hook, generation guards, queue submission, synchronous completion registration and submitted-work callbacks |

These phases sit between the active segments of `record`; they belong to the
currently open outer frame phase, never to a suspended view's `record` span.
They retain the original queue and resource-fence ordering, close on failure,
and do not await completion Promises. Their elapsed times are CPU observations,
not GPU duration or receipt latency. UI preparation before scene extraction
remains outside these phases. Without an active capture, the same backend calls
run without profiler event records.

At `passes` detail and above, GPU-driven production preparation records
`record/gpu-driven-prepare` once per frame, nested under `record`, with three
children:

| Phase | Covers |
|:--|:--|
| `record/gpu-driven-prepare/plan` | Prepared-plan cache miss: material-artifact check and `prepareProductionPlan`; absent on a cache hit |
| `record/gpu-driven-prepare/filter` | LOD projection, main-view filtered plan and shadow ownership/filtered plan |
| `record/gpu-driven-prepare/shadow-views` | `ShadowCasterClassifier` and shadow-view projection update |

`BatchTopology.plan()` runs while the composition state is built, before the
record phase, so its cost is outside `record/gpu-driven-prepare/plan`. The
remainder of `record/gpu-driven-prepare` (uploads and bind-group work after the
children) is not split further. Without an attached profiler these wrappers
call the action directly.
The render package remains the owner of render vocabulary and extract/plan/record execution.

## RenderFeature: the producer seam

### Shared fixed Gerstner input

`waterGerstnerSurfaceBindings({ name, program, viewIdentity, source, contract })`
returns an ordinary `graphics-bindings` declaration. Obtain `source` from
Water's `waterGerstnerSurfaceSource` and `contract` from the plan context's
`materialShaderBindingContract` for the selected cooked graphics program.
The program imports the Engine Water shader rather than declaring private
binding slots. The receiving renderer verifies the visible native fixed
Gerstner branch and uses its accepted Body/WaveSet buffers and current time.
Stale generations/digests or mapped/advanced/custom branches never bind.
A receiving surface branch not yet admitted is retryable preparation.
A fixed Body upload may retain the original material WaterInfo switch and
flat-body LOD mapping switches; the uploaded geometry model remains authoritative.
Programs using this helper reserve group 2 for their certified Water reads,
without scene-geometry bindings below slot 16. Unread graphics groups remain empty.
There is no second wave upload, texture residency owner or submission API.

Use the existing graph texture `materialSource` and
`renderFeatureTextureSource` to consume a produced field. Static and
asset-revision-driven patterns retain ordinary Texture/GpuTexture generation.
Their channel encoding, receiver mapping and material response are effect
contracts; sampling a concentration field does not add selected-light irradiance.

Register one producer-owned feature at the renderer assembly boundary. The
same `FrameData` type flows through `extract` and the mandatory `plan`; the
host derives preparation, graph access, recording, and lifecycle isolation
from that one plan. Both paths execute inside the active RenderGraph and the
frame's single execute/submit boundary.

WaterInfo work and persistent history for every view belong to the shared frame
graph, including frames with disabled fluid or constant-depth simulations.
World, view, Zone and device identities remain distinct. Physical pass names
include the stable view scope; producer acknowledgments retain logical names.
Each view imports its own shared outputs, while fluid simulation runs once per
renderer frame. View order or fluid demand cannot transfer history to another
graph owner or trigger recapture of an unchanged view.

Fluid submitted CPU history and physical targets use `World.identity` plus the
Scene-local simulation identity. Composition indices route current-frame assets
and Body rows only, so World reorder/removal cannot transfer another World's
history. Source acknowledgments advance strictly by source frame number within
each device generation, including equal-time frames with zero solver steps.

The builtin Fluid feature reads readiness from its actual WaterInfo producer
before planning a `water-info` terrain simulation. Only an exact same-frame,
device, view, World and Body generation row admits work. A missing row with a
live dependency request returns `pendingSource` and retains queued impulses;
missing, failed or incompatible sources return their original structured
diagnostic. Retained history from another frame does not authorize a new plan.
Shared graph compilation still validates the physical texture closure and
reports graph errors. Constant-depth simulations retain their independent path.

Declared capabilities gate each nonempty work plan. Recovery retires prepared
resources and allows a fresh plan to be evaluated against the replacement
device; an empty optional feature cannot fail recovery merely because it
declares compute or another unused capability. A later active plan still
returns `render-feature-capability-missing` before admitting unsupported work.

An in-flight source dependency returns
`ok({ pendingSource: { resource, reason }, work: [] })`. This closed plan branch
keeps presentation pending and aborts the extracted frame's ownership once;
it prepares no GPU resources, publishes no graph work and acknowledges no source
intents. Dependent view graphs wait before compilation until the shared source
exports exist. A later extract retries the dependency. Missing, failed or incompatible
sources still return their structured error; only a live request is pending.

The smallest feature returns a closed plan with named resources and passes.
Graph access is derived from those declarations; there is no staging object or
second contribution API:

```ts
plan: (frame, context) => ok({
  work: [{
    scope: 'frame',
    resources: [
      { kind: 'compute-program', name: 'compact.program', program },
      { kind: 'compute-bindings', name: 'compact.bindings', program: 'compact.program', entries },
    ],
    passes: [{
      kind: 'compute', name: 'compact', program: 'compact.program',
      bindings: 'compact.bindings', dispatches,
    }],
  }],
})
```

The plan contains cooked program descriptors, named buffers and bindings, logical
targets, and draw/dispatch commands. Graph buffer and texture access is derived
from those roles; producers never author a second `reads`/`writes` ledger and
never receive an encoder or submit authority. A view's signature and physical
imports include only the shared resources reached from its own declarations;
unrelated frame-only simulation inputs remain with the shared frame graph.

The host compares declarations while capturing a detached structural signature
snapshot, reusing the prior root and its resource array when unchanged. It does
not precede capture with another whole-plan comparison. Graph admission still
rechecks the producer's nested declarations against that snapshot. Immutable strings retain
their canonical tokens across equal-value observations, including rebuilt WGSL
descriptors. Inside a Host clone, a long immutable string may also reuse a token
that the original native JSON formatter has already produced earlier in that
same call. This table ends with the call and retains at most 64 values and 4 Mi
UTF-16 code units of value/token references. Unique strings and budget misses
keep the original serializer; there is no name lookup, prior-snapshot scan or
cross-frame token authority. Custom or replaced formatters use the original
path. This optimization assumes standard platform descriptor introspection.
The generic snapshot entry retains its original getter/Proxy observation and
failure order; Host admission performs one such capture. Resource declarations
are compared at their observed ordinals; the generic
checker does not speculatively read names from author getters or Proxies. Native
VFX keeps its own private resource declarations stable across queued/retained
churn without changing ordered passes. Declaration and pass order still belong
to topology. Mutable containers and inline bytes are inspected on
every admission; changed shader text, bindings, capacities, entry points, command order
and indirect offsets invalidate the snapshot. Buffer upload data, pass/draw `enabled` and
direct dispatch workgroup counts remain outside topology identity. Direct counts
are unsigned frame data; zero in any X/Y/Z dimension is legal. Preparation validates
the complete declaration before omitting a zero-work command, retaining its checked
resources and graph accesses so ordinary count changes reuse the compiled graph.
A disabled pass keeps its checked resources and ordering but performs no execution;
submission feedback lists only enabled passes and draws. A disabled draw retains
its binding and buffer accesses without encoding a command, including nonzero
indirect commands left by an earlier frame. Passes retain draw ordinals across
visibility changes. The next enabled frame reads the
current accepted execution projection, including current compute work.

Prepared feature materials resolve the same World content as ordinary materials,
and published readers consume that accepted projection. Feature publication uses
canonical material/mesh handles and preserves the base payload's GUID when
runtime content creates a new value object. Numeric World overrides preserve
the shared source's cooked Forward, ShadowCaster and scene-index program
selection, including when the Catalogue later replaces the same GUID. User material textures and samplers
are visible to both vertex and fragment stages, including displacement through
`textureSampleLevel` and parallax through `textureSampleGrad`; engine-injected lighting bindings retain their own scopes.
Terminal DeviceScope children detach from their parent after cleanup; retiring
children remain owned until their in-flight work can release them.

Catalog changes refresh published material snapshots and GUID dependencies.
Already published World payloads without Catalog provenance are resent only
after explicit runtime-content or derived-mesh invalidation; an unrelated asset
load does not clone every retained hidden mesh again. First baselines and new
handles still carry their complete payload, and Catalog-owned assets retain
their existing reload behavior.
Runtime content observes per-component writes, changed owner handles and removal.
An unrelated component migration preserves the published mesh payload; sources
without runtime content allocate no temporary handle roster during this check.

Prepared material-input layouts accept `particleInputLanes` from 1 through 4
(omission selects the canonical one-lane layout). The count is valid only for a
material-input vertex layout. Render derives its instance stride and attributes
from the base layout and uses the same complete multi-stream descriptor in the
PipelineSpec cache identity. Invalid counts fail during resource preparation.

A prepared pipeline with empty `colorFormats` uses the depth-only route and
preserves its declared `depthFormat`, depth state and complete vertex streams.
A vertex-only shader needs no fragment entry. For a vertex-index-generated draw,
declare `vertexLayout: 'none'` on the draw and supply the prepared empty group
when the shader has no resources. This is depth-target rendering, not automatic
registration as a Standard light-view shadow caster.

For light-view participation, declare a `shadow-caster` plan pass with the same
draw vocabulary and a depth32float, zero-color graphics program. Standard owns
the light-view binding, atlas, viewport and pass replication; the feature owns
only geometry and instance inputs. It reuses the normal prepared draw encoder
and the same graph buffer imports. Active GPU casters disable static directional
atlas reuse because ECS mesh epochs do not describe GPU buffer contents.

The graph projects a feature's leading compute prefix before shadow views until
the first scene-target dependency or ordinary raster. Remaining work stays at
the normal scene contribution boundary. A caster whose projection is late reads
the prior submitted instance data (initially empty); it must not be described as
current-frame simulation. Owner-local pipeline implementations use
`contributeShadowFeatures` with `addTypedShadowPasses`; graph construction and
these helpers are not added to the public Render root.

### Five render terms

| Term | Meaning | Owner |
|:--|:--|:--|
| `RenderFeature` | Producer-owned extract/plan callbacks and frame data | Feature producer |
| `Standard Pipeline` | The single frame policy containing the supported capability/profile lanes | Render host |
| RenderGraph pass | One declared graph execution node in the active Standard Pipeline | Graph host |
| Material pass | One shader-facing pass in a `MaterialAsset` | Material asset |
| RenderFeaturePlan | One frame declaration containing scoped work and optional source feedback | Feature producer |
| RenderFeatureWorkPlan | Resources and commands inside one frame or view scope | Feature producer |

### Prepared compute resources

`RenderFeature` producers declare cooked compute pipelines, reflected name-based bindings,
uniform/storage buffers, and dispatches. The renderer prepares those declarations,
imports the persistent buffers into the render graph, and derives `uniform-read`,
`storage-read`, or `storage-read-write` access. Producers do not repeat a string `reads/writes`
ledger and do not receive an encoder.

A native `copy` pass declares buffer pairs with source/destination names,
byte size and optional byte offsets. The host resolves the existing owned buffer
references, checks four-byte alignment, bounds, distinct physical buffers and
copy usage, then derives `copy-src`/`copy-dst` graph accesses. Owned feature
buffers already allow upload destinations; sources declare `copy-src` usage.
Copies use the frame encoder through RenderGraph and require no shader or bind group.

Compute, copy and graphics passes use the same plan projection and submission boundary. The graph
owns `beginComputePass` / `end`; the plan records only named pipeline, bind group, and dispatch
commands. Persistent buffers retain device identity across frames,
rebuild with the feature-host generation, and retire only after queue completion. A storage buffer
may also be consumed as renderer-declared vertex data.

Persistent graph textures belong to the view recorder's allocation domain.
`view.graphResources` exposes its equality-only owner identity and whether an
installed graph remains available for reuse. A camera moving to another recorder,
or a recorder losing its graph, must produce its texture contents again before reading.

A prepared material that samples its own depth attachment while writing depth
receives a graph-owned single-sample snapshot taken immediately before its draw
pass. The snapshot retains the source allocation extent/format and retires with
the graph; the original attachment remains writable. Read-only depth consumers
retain their existing zero-copy path. Multisampled sampled-depth writers fail
with `resource-descriptor-invalid` before GPU recording until a separate MSAA
snapshot producer is available; material depth writes are never silently disabled.

The typed graph coalesces literally adjacent buffer-only compute passes from one
feature and prepared program when their physical buffer access roles agree. Copy,
raster, texture dependencies, selector gaps and shadow-hoist boundaries end a chain.
Every logical pass still reads its own current enabled state, bindings and dispatches;
errors identify the failing logical pass and submission feedback retains the logical
roster with resolved command counts. The physical graph pass uses the first logical
name. This removes repeated native compute-pass setup without reordering kernels,
collapsing tick uniforms or adding a second cache.

Feature contexts never expose raw GPU graphics state, a complete pipeline
context, submit authority, or a command encoder. They expose immutable
capabilities and logical targets for plan construction. The active RenderGraph
owns the frame boundary; do not cast a plan context to a backend object or
encoder. The executable contract examples live in the plan-focused tests under
`src/record/__tests__` and `src/features`.

The receiving material program domain selects from 30 immutable definitions:
three normalized backends, five capability tiers and ordinary/visible-Surface
forms. Selection rereads current capability and limit inputs; it retains no
foreign device object or previous-frame observation. Null selects the WebGPU
material domain for structural recording without claiming GPU validation.

### Failure and recovery

`RenderError` is a closed union. Switch on `error.code`, then read
`error.expected`, `error.hint`, and the code-specific `error.detail`.

Feature capability checks are based on `Readonly<RhiCaps>`, and recovery actions
consume the structured `error.detail` context.

| Diagnostic state or code | Recovery action |
|:--|:--|
| `active` | Continue the next frame |
| `failed` / `render-feature-stage-failed` | Correct producer data and retry on the next frame |
| `disabled` / `render-feature-capability-missing` | Provide the capability on a replacement device; after device-loss recovery call `await renderer.recover()`. On a live renderer, the public recovery boundary returns a structured renderer-state-invalid result, so rebuild on a capable device instead. |
| `render-feature-registration-conflict` | Fix identity/order at registration |
| `render-feature-pass-order-conflict` | Reorder the declared dependency and re-plan on the next frame |
| `render-feature-preparation-failed` | Repair the named prepared resource and retry on the action in `error.detail.recovery`; after device loss, verify that the feature's declared shader was included in the recovery prewarm set |
| `render-feature-prepared-state-mismatch` | Read the discriminated `error.detail.reason`, repair the generation/layout/format mismatch, and retry |
| `render-feature-draw-recording-failed` | Read `error.detail.backendReason`, then retry after the host reports renderer recovery |
| `render-feature-batch-incomplete` | Every installed Feature joins the frame through its `render-feature:<id>` RenderPrepare system; restore the removed system or install the Feature through the Renderer (`error.detail.missing`) |
| `render-feature-input-unavailable` | Read `error.detail.reason`: register `render-feature-views` (`not-prepared`), recover the reported view-frame failure, repair the camera Standard configuration, or install the published Feature (`error.detail.featureIdentity`) on the receiver |
| `disposed` | Terminal; create a new renderer/feature registration |

Use `renderer.inspect()` for a read-only snapshot. Call `renderer.dispose()`
once or repeatedly; disposal is idempotent. Feature plans are assembled once
and the Standard host owns graph replacement and last-known-good recovery.
Repeated recoverable preparation errors are reported at most once per 60 frames.
A changed stage exception name/message is reported immediately, retaining one
report record per feature/error owner. Normal asynchronous resource warm-up
remains silent.

For a temporary presentation-owner handoff, call `renderer.releaseSurface()`.
It unconfigures the canvas and makes `draw()` fail closed without disposing the
Renderer, AssetRegistry, or GPU declarations. After the temporary owner is
gone, `renderer.restoreSurface()` re-enables lazy surface configuration on the
next draw. Both calls are idempotent; `dispose()` remains the terminal path.

For the complete declaration shape, read
[`features/types.ts`](src/features/types.ts) and
[`features/plan.ts`](src/features/plan.ts). For Standard profile and lane
selection, read the internal pipeline implementation through the host seam;
there is no public full-pipeline registration API. The producer
asset contract is [`@forgeax/engine-vfx`](../vfx/README.md), while graph
ownership is [`@forgeax/engine-render-graph`](../render-graph/README.md).

> [!WARNING]
> Wave 2 delivered this generic prepared public seam. A downstream Wave 3 VFX
> integration owns visible particle draws; render must not gain a
> particle-kind switch or VFX production dependency. See the
> VFX Wave 3 handoff.

Dynamic consumers use the same boundary explicitly:

```ts
const { Camera, MeshFilter, MeshRenderer } = await import('@forgeax/engine/render');
```

`@forgeax/engine/runtime` remains the host assembly entry for `createRenderer` and backend policy. Import `Materials` from `@forgeax/engine/render`. Runtime is not a compatibility barrel for render components.

Optional text, tilemap, and sprite authoring is intentionally isolated from the
base vocabulary:

```ts
import {
  GlyphText,
  SpriteAnimation,
  Tilemap,
  TransparentSort,
} from '@forgeax/engine-render/authoring';
```

A `Tilemap` is one grid layer with `tileset: AssetHandle<'tileset'>`, `cols`,
`rows`, `tiles`, `tileSize` (default `[1, 1]`), `chunkSize` (default 16),
`layerOrder`, and `sortScope: TilemapSort.layer | TilemapSort.perCell`.
Compose multiple layers with ordinary `Transform` / `ChildOf` entities.
`world.set(entity, Tilemap, { tiles })` publishes author edits; asset edits use
`assets.update(tileset, patch)`. Neither path needs a dirty flag or derived World entities.

The Renderer accepts changed author rows once and partitions occupied cells into
chunks. Asset adoption replaces only the changed shared Tileset content; it never
walks maps or cells to propagate an update. Visible chunks resolve the selected
content and cache ordinary unlit meshes with half-texel atlas UVs. Whole layers
batch by chunk and atlas; per-cell layers retain transparent Y interleaving.
Exact post-flip bounds include custom pivots and multi-cell overhang. Generated
chunk caches are bounded to 32 MiB per Tileset content, and unchanged meshes
reuse GPU residency. Worker publications carry author cells and asset closure;
the receiver runs the same native source path without a receiver World.

`authoring` also owns the grouped transparent-bucket configuration values. A
consumer that composes sprites with an existing 3D game can call
`TransparentSort.configure(world, { mode: TransparentSort.layerY, yzAlpha: 1 })`;
it should not reach into `/internal`.

A submitted sprite fold attributes draw evidence to every validated source member,
so instancing does not leave non-head entities permanently pending. Rejected heads
publish no member evidence.

Eligible sprite buckets share one fold instance buffer across the typed transparent
geometry pass and the legacy sprite pass. Both consume the same head/skip plan;
Storage-capable backends keep 10,000 equal-depth sprites in one instanced draw.
Uniform-only backends split each compatible run into consecutive pages of at most
128 instances: 10,000 sprites use 79 draws. A final singleton stays direct.
Material, layer, sort, parameter and atlas-region boundaries preserve their order;
explicit `Instances` and `SpriteInstances` collections never enter automatic folding.
Region changes rebuild the actual compatible runs instead of applying a head's
region to unrelated members. Every page retains its own physical Mesh and instance
binding, shared across typed geometry and linear-LDR recording.

Explicit Sprite `Instances` reuse geometry's renderer-owned uniform pages.
`SpriteInstances` pages interleave each original transform with its atlas rectangle
(80 bytes per uniform instance); native storage retains its current/previous lane.
Empty collections draw nothing, failed uploads remain unpresented, and shrinking or
retiring a collection releases its obsolete pages. Native `Tilemap` keeps its
chunk/atlas geometry batching; it does not lower to Sprite instance collections.
The 512-element Browser regression checks every cell through 60 completed WebGL2
frames, atlas edits, deletion and collection shrink. The sprite-atlas Dawn smoke
retains its 60-frame storage draw and payload checks.

The root barrel does not expose frame stores or extract/plan/record owners.
Applications contribute work through `RenderFeature` plans; the Standard
renderer owns graph compilation and submission.

The render package has one narrow construction seam owned by the host. It is
not an application API or a compatibility route. Standard profile and
capability lanes own MSAA target selection and resolve; applications do not
replace the frame topology.

```mermaid
flowchart LR
  World["World data"] --> Extract["extract"]
  Extract --> Prepare["prepare"]
  Prepare --> Record["record"]
Record --> Rhi["RHI submission"]
```

## Visibility contract

Quick start:

```ts
import { Visibility, VisibilityStateValue, resolveVisibility } from '@forgeax/engine-render';

world.spawn({
  component: Visibility,
  data: { state: VisibilityStateValue.hidden },
}).unwrap();
const snapshot = resolveVisibility(world);
```

| Stage | Truth | Diagnostic |
|:--|:--|:--|
| Author intent | `Visibility.state` is `inherited`, `hidden`, or `visible` | Read the ECS field or reflected `labels` |
| Effective state | `resolveVisibility(world).effective(entity)` applies valid scene parents | Inspect `snapshot.diagnostics` and `VisibilityResolution.source` |
| Render result | Render producers skip hidden candidates before material work | Read `renderer.inspect().visibilityStats`; it is not a frustum or picking metric |

If the state write returns an error, preserve `code`, `expected`, `hint`, and
`detail`, correct the enum value, and retry through `world.set`. If hierarchy
diagnostics are present, repair the scene relation and resolve again. Do not
hide the issue with a custom mesh, camera workaround, or material substitute.

Out of scope: camera frustum policy, picking, app lifecycle, asset import, and
VFX shadow behavior. `@forgeax/engine-vfx-render` remains the producer-owned
particle bridge and consumes the same effective visibility boundary.

## Semantic scene data

Forward features use the Standard surface depth token for geometry inputs.
The legacy material normal token remains recognized and reports
`producer-missing`. Depth consumers reconstruct geometric normals when
needed. Deferred features request their GBuffer normal schema.

Temporal consumers request the producer-owned `forgeax::scene-data::temporal-v1`
schema through `createSceneDataCatalog`. The catalog returns an opaque,
sampled-read-only `SceneDataTarget`; consumers place that token in
the corresponding scoped work's `sampledTargets` and never author an attachment, raw GPU
handle, private velocity buffer, or parallel graph ledger.

```ts
const catalog = createSceneDataCatalog({
  featureIdentity: 'taa',
  generation: 1,
  planIdentity: 'taa:1',
  rgba16floatRenderable: true,
});
const temporal = catalog.require('forgeax::scene-data::temporal-v1');
```

`catalog.inspect()` is the bounded inspection surface. If the schema is not
available, `SceneDataUnavailableError` exposes the closed `reason`, missing
producer IDs (at most 32 plus an omission count), and explicit `recovery`.
Repair capability or producer coverage at its owner, then retry the next frame.

Standard camera views publish `forgeax::scene-data::standard-surface-depth-v1`
when they can cover the requested surface. A Deferred view can also publish
`forgeax::scene-data::standard-gbuffer-normal-v2`. A RenderFeature requests
these tokens on the rendered view and binds them through its prepared graph
resources. The retired Forward material-normal token reports `producer-missing`.

```ts
import {
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
  type RenderFeaturePlanContext,
} from '@forgeax/engine/render';

function deferredSurfaceInputs(view: RenderFeaturePlanContext['views'][number]) {
  return {
    normal: view.sceneData.require(SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA),
    depth: view.sceneData.require(SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA),
  };
}
```

The normal token resolves the packed world-space material normal and roughness;
the depth token resolves camera device depth for the same view, frame plan, and
generation. Standard Forward/Deferred admission derives availability from the
selected camera/profile and the visible material, geometry, and deformation
contributors. A view with no eligible producer reports `producer-missing` from its
view and device identity. Only an eligible producer reads the current geometry
and material rows to establish its coverage. Do not seed producer flags in a manually created catalog or
replace a missing material normal with a depth-reconstructed normal. A consumer
that needs both tokens should request both and let the graph bind their exact
schema owners.

Plans with SceneData reads retain surface admission and exact bound owners as
graph dependencies. Other plans reuse their graph across contributor membership
changes; resource replacement still invalidates its own dependencies.

Surface requests fail closed through `scene-data-unavailable`. For this
surface-input route, the supported material paths are Standard and qualified
Skin, including Morph before skinning. Canonical Morph position/normal XYZ and
tangent XYZW deltas feed both color and surface inputs; UVs remain unchanged.
Imported glTF tangent deltas have zero W and preserve handedness. CPU-only devices update the prepared vertex stream;
GPU Scene consumes the same compact selected-channel target records in its
vertex stage. Zero weights retain the original stream. A Deferred GBuffer does not cover visible Forward-only
opaque work, so that work remains required scene coverage and is rejected when
the selected Deferred producer cannot supply it.

| `detail.missingContributors[].reason` | `rejectedField` | Meaning |
|:--|:--|:--|
| `material-snapshot-missing` | `material-snapshot` | The material snapshot needed for admission is unavailable. |
| `selected-pass-missing` | `selected-pass` | The selected Forward or Deferred material pass is absent. |
| `authored-program-not-standard-pbr` | `authored-shader-id` | The authored material does not use the Standard PBR route. |
| `unsupported-geometry` | `geometry` | The material program geometry context is outside this surface route. |
| `unsupported-deformation` | `deformation` | The contribution uses Morph or an unqualified deformation route. |
| `missing-fragment-entry` | `fragment-entry-point` | The selected published pass does not expose the expected surface entry point. |

`producer-missing` means the selected view has no eligible Standard surface
producer. `coverage-incomplete` means a required visible contributor cannot
provide the selected producer's declared normal and coverage semantics.
`detail.missingContributorIds` and the optional `detail.missingContributors`
contain at most 32 entries; `omittedMissingContributorCount` reports rejected
contributors beyond that bound. Each detailed record includes its closed
rejection reason, rejected field, and the bounded facts used by the same
admission decision; `sourceTuple` is present when the source row is available.
Use those facts to repair or remove the visible input; a retry alone cannot
make an unsupported contribution eligible.

### Look up one rejected contributor

`sourceTuple` is JSON `[renderSourceIndex, entityKey, materialHandle, passIndex]`.
`renderSourceIndex` is the slot in the `World[]` passed to the draw that planned
the surface input, usually `0`; it is not `World.id`. `entityKey` is the full
packed ECS handle. `materialHandle` resolves in that source World's asset
domain, and `passIndex` selects the authored material pass. For diagnosis, use
the same source-world array as the rejected frame:

> [!IMPORTANT]
> Resolve `materialHandle` through the selected source World's asset domain.
> Do not use `renderSourceIndex` as a `World.id` or query another World's asset
> registry.

```ts
import type { EntityHandle } from '@forgeax/engine/ecs';
import { MeshRenderer } from '@forgeax/engine/render';
import type { MaterialAsset } from '@forgeax/engine/assets-runtime';
import type { AssetHandle } from '@forgeax/engine/types';

const contributor = sceneDataError.detail.missingContributors?.[0];
const tuple = contributor?.sourceTuple;
if (tuple !== undefined) {
  const [renderSourceIndex, entityKey, materialHandle, passIndex] = tuple;
  const sourceWorld = renderWorlds[renderSourceIndex]; // the World[] passed to this draw
  if (sourceWorld !== undefined && sourceWorld.assets !== undefined) {
    const entity = sourceWorld.get(entityKey as EntityHandle, MeshRenderer);
    const material = sourceWorld.assets.read<'material', MaterialAsset>(
      materialHandle as AssetHandle<'material'>,
    );
    if (entity.ok && material.ok) {
      const selectedPass = material.value.passes?.[passIndex];
      // Inspect entity.value, selectedPass, and contributor's rejectedField/reason.
    }
  }
}
```

If the entity or pass no longer exists, the scene changed after the rejected
frame; diagnose the current contributor and request new inputs instead of
editing from stale identifiers.

```mermaid
flowchart TD
  A["scene-data-unavailable"] --> B{"detail.reason"}
  B -->|"producer-missing"| C["Choose a supported Standard view and producer"]
  B -->|"coverage-incomplete"| D["Locate the rejected visible contributor"]
  D --> E["Repair or remove unsupported input"]
  C --> F["Plan the next frame"]
  E --> F
  F --> G["Request fresh normal and depth tokens"]
  B -->|"renderer-recovering"| H["Wait for renderer recovery"]
  H --> F
```

Surface tokens are bound to their feature, view, plan, admission identity and
revision, frame generation, and device generation. Request tokens from the
active view's `sceneData` for each new plan; do not retain them across a replan,
producer change, or device recovery. Existing
`render-feature-prepared-state-mismatch` details classify plan/admission
ownership as `foreign-feature`, a different view as `foreign-view`, a replaced
frame as `generation-mismatch`, and device replacement as
`device-generation-mismatch`; follow that error's existing recovery field.
`coverage-incomplete` and `producer-missing` use next-frame recovery and do not
call for device recovery. For other SceneData reasons such as
`capability-missing`, follow that error's own `hint` and `recovery`.
Temporal-only consumers remain independent of these surface inputs.

## Portable Hi-Z, SSR and histogram exposure

### WebGL2 effect boundaries

Physical display sky is available with explicit `Atmosphere.backgroundOnly: true`;
see [Atmosphere and aerial perspective](#atmosphere-and-aerial-perspective) for
the preserved full-mode limits and background-only scope.

| Feature | WebGL2 execution | Required input or boundary |
|:--|:--|:--|
| Auto exposure | GPU fragment classification, integer histogram reductions and adaptation | HDR/integer render attachments and the bounded fragment exposure extent; no CPU metering |
| SSR | GPU fragment depth pyramid, trace, temporal resolve and composition | Single-sampled Forward with complete built-in Standard material inputs and admitted format/texture budgets |
| SSAO | GPU depth input, one AO raster pass and Cluster packing | Opaque/Alpha Mask Standard and Unlit input coverage; Unlit contributes geometry without receiving lighting attenuation |
| Physical sky background | GPU raster medium/Sky View tables and background | Explicit `backgroundOnly: true`; optional Skylight IBL; no AP, surface solar attenuation or auxiliary captures |
| Full `Atmosphere` (`backgroundOnly: false`) | Unavailable | Its compute, storage texture, 3D and full material binding requirements remain mandatory |
| Cooked GPU VFX | Unavailable | The VFX owner still requires compute and indirect drawing; `Points` is the separate CPU-updated raster route |

The public World/Camera Browser gate `standard-effects-webgl2.browser.test.ts`
checks auto exposure, SSR and their SSAO combination through 60 completed frames,
records the actual fragment entry points and pixels, then disables the effects
and requires the original output to return. Kernel qualification additionally
compares every histogram bin and depth level with independent references. The
`unlit-ao.browser.test.ts` gate checks real rigid/masked Unlit and posed PBR-Skin
normal inputs on both Browser WebGPU and WebGL2. These are correctness gates;
they do not establish large-scene performance or device-wide support.

The Standard pipeline selects compute when its required capabilities are admitted;
otherwise the package-owned fragment plan uses the same numerical WGSL functions.
There is no CPU metering path, runtime Kernel DSL or second renderer. Utility
programs are cooked into distinct manifest entries, including their execution
identity; publishing one plan must never replace another plan's entry.

| Consumer | Compute plan | Fragment plan | Admission boundary |
|:--|:--|:--|:--|
| Depth pyramid | Existing seed and ordered mip dispatches | Independent R32F attachments and copies into the complete sampled mip chain | Real raster/sample/copy/readback profile; single-sampled input |
| SSR | Spatial trace dispatch and composition | Spatial trace raster and composition | Standard inputs, HDR/MRT/texture limits and the actual depth format receipt |
| Auto exposure V1 | Fixed atomic histogram cohort and adaptation | One classification, 16x16 integer tile counts, bounded reductions and adaptation | Integer/float attachment and copy support; dimensions <=4096 and <=8,847,360 pixels |

Nearest and furthest Hi-Z preserve positive view-distance units, normalized odd
footprints and the EMPTY sentinel. The conservative multisampled occlusion seed
remains compute-only. A portable pyramid does not enable indirect GPU culling.
Fragment code never requires `textureNumLevels`: the full depth chain derives its
level count from level-zero extent; composition receives its actual reflection
mip count, including the one-mip spatial-only case, through graph-owned metadata.

Portable Forward SSR writes environment fallback, unit-radiance response
and material normal/roughness in the built-in Standard Base Pass. A screen
pass packs the resolved material data for the shared SSR readers. Native
Forward evaluates SSR with its material values inside the Base Pass when
the extended-lighting bindings fit. Geometry predepth serves both routes
with depth and coverage.

The spatial descriptor estimate counts the depth hierarchy, trace outputs,
fallback inputs, and any portable scratch and Forward surface inputs before
aliasing.

Exposure leases up to nine buffer slots in its per-view GPU owner for one
accepted result and four in-flight reads and writes. Queue completion promotes
the matching candidate under the camera, graph and device identities. Reset,
failed submission and device retirement fence older candidates.

The portable exposure plan preserves V1's 4x4 block-center sampling, center weights,
256 log bins, 5/95 percentiles, EV bounds and adaptation. Counts use `u32` attachments
and exact additions. Boundary-sensitive floating classification is tested separately
from integer accumulation; average luminance is not a substitute. At 1080p the
fragment plan performs one HDR classification per block, followed by repeated
integer gathers. Its temporary bytes derive from `planFragmentExposure`; its cost
is not claimed equal to native atomics. `inspect().output.autoExposure.cost` reports
the actual physical pass count, including publication copies.

The portable-kernel-expansion Browser/Dawn fixtures compare every depth level and
all histogram bins to independent references. SSR runs 60 completed frames and
checks the analytic mirror/wall coordinates plus compute/raster equivalence. A
RhiNull result proves lifecycle/graph structure only; target-device pixel and
performance evidence remain separate.

## AI-readable SSR fallback route

For the reflection fallback dependency evidence, call `renderer.inspect()` first
and run the paired fixture. The fixture writes the current Browser/Dawn manifests;
the collector then seals a fresh joint M0 guard for the current checkout:

```bash
pnpm --filter @forgeax/app-learn-render-6-pbr-4-render-target-reflection smoke:ssr-fallback
pnpm --filter @forgeax/app-learn-render-6-pbr-4-render-target-reflection smoke:browser
node scripts/forgeax/collect-ssr-dependency-report.mjs \
  --input artifacts/ssr-fallback/dawn/ssr-dependencies-input.json \
  --build-summary packages/render/dist/index.mjs \
  --output artifacts/ssr-fallback/ssr-dependency-report.json
```

Each smoke writes its own detached `ssr-dependencies-input.json` beside the lane
manifest; the command above uses the just-completed Dawn input (use the Browser
path when inspecting that lane separately). The collector signs the output with
the current source/tree/lock/build identity; it never promotes a stale
sibling-loop report or an authored manifest. Read identity, generation, evidence
level, and closed failure fields before following the named owner recovery action.
Submit the same consumer request and reinspect after recovery. The route returns
detached facts only: no live GPU handle, second owner, or second ledger is exposed.
Missing or mismatched receipts remain `fallback-only` with zero SSR work. The
current renderer may expose admitted structural depth-pyramid, trace, temporal, compose,
and history facts, but no single backend snapshot or non-black canvas is an SSR
v1 acceptance result; use paired Browser/Dawn readback and the closed-loop gates
before promoting that status.

The canonical paired carrier is `apps/hello/ssr`. It runs the same fixture at
`http://127.0.0.1:4173/?forgeax-evidence=ssr` and
`dawn://hello/ssr?forgeax-evidence=ssr`, records 60-frame identity-bound
readbacks, and keeps visual rows in the form `observed` / `verdict` /
`confidence`. Its performance lane derives the 1920x1080 descriptor and checks
it against `estimateSsrSpatialMemory`; timestamp or paired-lane absence remains
blocked.

## Standard dynamic MeshAsset candidates

The Renderer owns one bounded candidate lifecycle for geometry produced by an
external consumer. The payload is the existing `MeshAsset` contract, not a
voxel-specific asset kind. The consumer remains the World shared-reference
owner and publishes `MeshFilter` / `MeshRenderer` through the ordinary ECS
write barrier; the Renderer owns GPU residency, device generation, frame
receipt, and delayed retirement.

```ts
import type { MeshAsset } from '@forgeax/engine-types';
import { FixedTime, type World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import type { FrameCamera, Renderer } from '@forgeax/engine-render';

declare const renderer: Renderer;
declare const world: World;
declare const mesh: MeshAsset;
declare const camera: FrameCamera;

// Attach first: the Renderer owns the lease/generation boundary, while the
// asset owner retains Mesh content and World owns scene bindings.
const attached = renderer.attach(world);
if (!attached.ok) throw attached.error;
const meshHandle = assets.create(mesh).unwrap();
const entity = world
  .spawn(
    { component: Transform, data: {} },
    { component: MeshFilter, data: { assetHandle: meshHandle } },
    { component: MeshRenderer, data: { materials: [] } },
  )
  .unwrap();
const fixedStep = world.getResource(FixedTime).tick;
const prepared = renderer.prepareDynamicGeometry({
  world,
  entity,
  meshHandle,
  // Must match a live material handle/source slot; this mesh uses its default.
  materialIdentity: 'default',
  revision: 4,
  topologyRevision: 2,
  // For paired physics use the admission example below, not this draw-only path.
});
if (!prepared.ok) {
  // Branch on prepared.error.code; the previous visible mesh is retained.
} else {
  // ECS FixedTime is the ordering proof for this render-only revision.
  const accepted = renderer.acceptDynamicGeometry(prepared.value, {
    world,
    fixedStep,
  });
  if (accepted.ok) {
    const frame = renderer.draw({
      source: attached.value,
      camera,
      fixedStep,
    });
    if (frame.ok) {
      const geometryReceipt = renderer.dynamicGeometryReceipt(accepted.value);
      // geometryReceipt.frame.frameId === frame.value.frameId for this
      // generation; geometryReceipt.frame.completed fences GPU retirement.
      void geometryReceipt;
    }
  }
}
```

The entity must already carry `Transform`, a live `MeshFilter`, and a
`MeshRenderer` when the candidate is prepared and accepted; these are the same
ECS prerequisites used by the render extraction query. Preparation records the
old `MeshFilter.assetHandle` and stages the new standard handle without changing
the visible ECS binding. Acceptance is the one ECS write-barrier that swaps in
the candidate. If acceptance or GPU preparation fails, the old binding remains;
cancelling an accepted candidate swaps that old handle back, and refuses to
overwrite a newer external binding. The Renderer host reads
`World.FixedTime.tick` itself; a caller-supplied `{ world, fixedStep }` object
cannot bind an unrelated World or step. Preparation may precede acceptance by
multiple fixed steps; acceptance records the actual current tick. If
`physicsEntity` is supplied, acceptance requires that entity's active paired
`PhysicsWorld` admission to match the revision and current step. An already
published physics result is deliberately insufficient: it cannot roll back if
geometry now fails. A
candidate that is not present in the ECS render snapshot at the successful draw
is left accepted without a receipt; the receipt is issued only after the
submitted record stage consumed the live binding.

### Paired physics admission

Prepare both domain candidates invisibly, with matching revision and the geometry
candidate's `physicsEntity` naming the physical parent. Queue the physical candidate
with one synchronous geometry commit. The existing Physics fixed-step owner runs it
after native staging and before step/writeback/publication; no second clock or queue
is created. A refused geometry commit restores the old native state. Physics queries,
mutations and Renderer draw are refused during this borrowed admission interval.

```ts
import { err, ok } from '@forgeax/engine-types';
import { FixedTime } from '@forgeax/engine-ecs';

physics.admitDerivedShapeCandidate(physicsCandidate, () => {
  const admitted = renderer.acceptDynamicGeometry(geometryCandidate, {
    world,
    fixedStep: world.getResource(FixedTime).tick,
  });
  if (!admitted.ok) return err(admitted.error);
  acceptedGeometry = admitted.value;
  return ok(undefined);
}).unwrap();
// Normal World FixedUpdate performs admission, physics step and writeback.
// After World.update succeeds, inspect Physics publication/failure and draw.
```

For a group of physical bodies, pair `physics.admitDerivedShapeCandidates`
with `renderer.acceptDynamicGeometryCandidates`. The latter accepts one prepared
candidate per distinct render entity, all in the same attached World and fixed
step, using the existing candidate budget. It retains previous unpublished
credentials and GPU leases until every MeshFilter swap succeeds. A later-member
refusal restores earlier bindings; if restoration cannot be proven it throws so
the paired physics owner requires reconstruction. Topology history is invalidated
once after the whole successful group. Retain every returned accepted credential
and inspect its normal FrameReceipt; callback success alone is not a draw receipt.

```ts
physics.admitDerivedShapeCandidates(physicsCandidates, () => {
  const admitted = renderer.acceptDynamicGeometryCandidates(geometryCandidates, {
    world,
    fixedStep: world.getResource(FixedTime).tick,
  });
  if (!admitted.ok) return err(admitted.error);
  acceptedGeometries = admitted.value;
  return ok(undefined);
}).unwrap();
```

The commit must return immediately after its complete binding change, without
additional fallible work. On physical preparation/native failure it is not called;
cancel the still-prepared geometry using its normal owner. On a refused commit,
inspect `getDerivedFailure` and cancel that prepared geometry. Success publication
remains after physics writeback and the real Renderer submission, not callback return.

### CPU Batch Admission

`DynamicGeometryLifecycle.acceptCandidates(candidates, ordering)` is the only synchronous whole-batch admission entry for the GPU-free CPU lifecycle. It accepts only tokens prepared by the same lifecycle with count/byte budgets reserved. Batches must be nonempty, belong to one World and contain each render-entity slot at most once. `ordering` must identify that World with a nonnegative integer `fixedStep`. A `fixedStep` recorded during preparation cannot exceed the admission step.

Before writing, admission validates token scalars, duplicates, generations, input/record state, history expiry, revision/topology watermarks and existing budget reservations. Structured rejection consumes no tokens, releases no budget and changes neither `inspect()`, existing records nor history. New candidates stay prepared; the owner holding original tokens can cancel them individually. Success commits all records at once, returning accepted tokens in input order: `prepared` decreases and `accepted` increases by batch size, while `meshBytes` stays unchanged. Topology changes update history under existing per-entity-slot rules.

```ts
const preparedCandidates = [candidateA, candidateB] as const;
const admitted = lifecycle.acceptCandidates(preparedCandidates, { world, fixedStep });
if (admitted.ok) {
  const acceptedCandidates = admitted.value;
  // The paired owner continues publication using the complete accepted tokens.
} else {
  // Rejection leaves original prepared tokens available to release new reservations.
  for (const candidate of preparedCandidates) lifecycle.cancel(candidate);
}
```

The existing `accept(candidate, ordering?)` remains a single-item operation. Repeated calls provide no batch atomicity and do not implement this entry. This API creates no transaction token or second budget; it checks neither the caller World's current tick nor Physics admission. Paired callers perform those owner checks first. Returned evidence proves CPU lifecycle admission only, not ECS publication, Renderer draw, GPU completion or Physics fixed-step publication, and creates no `DynamicGeometryReceipt`. CPU tests must not call `publishFrame` to manufacture GPU evidence.

Admission converts a prepared transaction into a World-resident resource. Neither accepted nor published entries occupy transient slots; invisible resident meshes without draw receipts cannot block later preparation. Both states retain their mesh-byte allocation until resource release. Terminal records awaiting cancel/retire fences occupy transient slots again, without borrowing future reclaim capacity.

`meshHandle` is mandatory on the public Renderer path. The pure
`createDynamicGeometryLifecycle` helper may omit it for CPU-only validation, in
which case `gpuReady` is false and no Renderer receipt can be produced. The
attached Renderer uses the existing `GpuResidencyCache.ensureResident` path
before acceptance; its failure is `dynamic-geometry-gpu-failed`, while a
missing handle is the distinct `dynamic-geometry-gpu-not-ready` error. The
handle is never minted by the Renderer and no RHI buffer or queue escapes the
host. A supplied `materialIdentity` must match a live MeshRenderer slot or the
MeshAsset material-slot source key; otherwise the host returns structured
`dynamic-geometry-invalid`. The normal draw path consumes the accepted standard
handle from `MeshFilter`, so main, depth, shadow, and motion/history share one
committed geometry identity. The lifecycle also bounds aggregate typed-geometry
bytes (`inspect().meshBytes` / `maxMeshBytes`) in addition to candidate count.

```mermaid
stateDiagram-v2
  [*] --> prepared: prepare
  prepared --> accepted: accept
  prepared --> cancelled: cancel / generation loss
  accepted --> published: successful draw FrameReceipt
  published --> retired: receipt-safe retirement
  accepted --> cancelled: detach / World teardown
```

`DynamicGeometryCandidate` is a short-lived credential bound to the attached
World object, live ECS entity, lifecycle owner identity, candidate revision,
MeshAsset handle, material identity, and active device generation. It contains
no mesh payload or mutable geometry arrays. The physical preparation host keeps
one private MeshAsset snapshot per candidate, captured synchronously before
upload or any asynchronous capacity wait. Caller changes to the source arrays
therefore cannot alter the prepared upload. Acceptance returns only the frozen
credential and performs no geometry copies. The pure CPU lifecycle validates
inputs and reserves their existing typed-geometry byte charge without retaining
a duplicate mesh payload. Count or byte budget refusal precedes snapshot
allocation. A Renderer acceptance records the attached World's `FixedTime` ordering and performs the
binding swap; a candidate with `physicsEntity` also records that entity's
PhysicsWorld admission step. A frame publishes only candidates for the
drawn lease Worlds whose candidate step is no newer than the actual World
`FixedTime.tick`, and whose PhysicsWorld publication has the exact candidate
revision. The optional frame `fixedStep` is checked against that World tick; it
is an assertion, not a second clock. Thus a multi-fixed-step host frame can
issue one receipt for the latest submitted frame without dropping an accepted
candidate, while a successful draw for another World cannot publish an
arbitrary credential. The public attached-Renderer receipt carries
`recordStageConsumed: true` and the embedded `frame.completed` fence, making it
a real record/submit proof, not a non-empty handle or counter. The detached
`createDynamicGeometryLifecycle` helper may intentionally publish a CPU-only
receipt with `recordStageConsumed: false`; that helper is not a Renderer draw
path and must not be used as GPU evidence.

`dynamicGeometryReceipt(candidate)` is present only after the accepted candidate
is published by a successful `FrameReceipt`; it carries the same `frameId`,
`deviceGeneration`, preparation fixed step, and actual publication fixed step.
A topology revision invalidates lower-revision prepared/accepted candidates for the same entity and
marks older published history invalid, but retains each published receipt's
completion fence; an already-published credential remains until an explicit
retire can release its GPU owner after that fence resolves. Each later
record-stage consumption emits a refreshed receipt and adds its
`FrameReceipt.frame.completed` fence, so retirement waits for every observed
in-flight frame (resolved or rejected), not only the latest receipt. The
immutable candidate changes only on lifecycle transitions; repeated publication
retains its identity in both the lifecycle and attached host. The
attached host revalidates the live `(World, entity, MeshFilter)` binding for
each candidate, so a topology change on entity B does not suppress a real
record-stage use of still-live entity A; only the candidate/entity whose
binding changed is refused.
The shared `GpuResidencyCache` owns allocation leases and submission fences.
A lease captures the concrete GPU allocation, not a reusable World handle slot;
cancelling B cannot invalidate a resource still used by A. Every submitted
frame conservatively fences all resident meshes, including ordinary, shadow-only
and cached GPU-driven uses, independently of publication or history validity.
In-place mesh invalidation immediately allows a new upload while old submitted
buffers retire behind their own completion. An accepted topology change resets
the existing temporal history owner before the next draw. The candidate's World
reference is also retained through completion so its handle slot cannot be reused.
The detached inspection reports both history invalidation and concrete
candidate invalidation. Stale revisions, cross-World/lifecycle candidates, old
generations, invalid GPU readiness, invalid ordering, duplicate acceptance,
unknown retirement, and bounded transient count/total mesh byte overflow are structured
`DynamicGeometryError` results. Cancelling or invalidating work leaves the last
published candidate untouched, cleans candidate-only residency when no other
ECS entity or candidate shares the handle, and never releases a caller-owned
shared reference. Call `retireDynamicGeometry` only after the receipt-bound
consumer no longer needs the old geometry, then release the asset handle through its Registry. Retirement is a logical state transition
first: the attached host keeps the retired candidate in the transient count and
its typed mesh bytes in the total byte budget until all receipt fences resolve and the candidate's shared GPU
lease is released. If the candidate is still the live `MeshFilter`, retirement
returns `dynamic-geometry-invalid` without deleting its receipt or GPU owner;
swap the binding through ECS first so the completion fence can safely retire it.
The pure lifecycle exposes `finalizeRetirement` for its owner to release that
deferred count/byte reservation after cleanup. Published meshes do not consume
the 32 transient slots, but their bytes remain charged to the 64 MiB budget.

This seam intentionally does not add a second asset registry, Pack kind,
RenderFeature, worker, or frame clock. Asset ownership is SSOT: the producer
owns sourceKey/GUID and Cooked Pack payloads, Catalog is only the projection,
the runtime `AssetRegistry` resolves GUIDs and owns each `MeshAsset` handle.
ECS retains references through `asset<mesh>` columns. Renderer never mints assets. Provider/Catalog/GUID cold
loading therefore continues through the existing route; a producer that needs
a custom voxel artifact owns that schema and loader outside the Engine, while
its projected standard mesh enters this candidate path.

### Residency resource retirement

Scope-owned `GpuBuffer` and `GpuTexture` registrations end when their explicit
`destroy()` succeeds. Failed destruction keeps scope ownership for cleanup;
scope termination still cleans remaining resources in reverse adoption order.
Mesh retirement waits for outstanding submission and candidate leases before
releasing that registration, so repeated mesh replacement does not retain all
destroyed handles in the renderer generation. Caller-held handles retain their
existing observable state; resource disposal is distinct from JavaScript GC.

A released residency lease waits for submissions already registered at release.
Later frames reusing a live mesh binding do not prolong that candidate's cleanup
or retain its capacity reservation. The allocation itself remains protected by
all active leases and submissions, including those later frames. Once the last
evicting lease's release fence completes, its cache mapping retires so unrelated
future frames cannot keep it resident. A new lease cancels that eviction; native
destruction still waits for the complete allocation lifetime.

### Targeted spatial inspection

`renderer.bounds(world, entity)` returns a detached world-space AABB from the last extracted composition, including the existing instance-bound projection. It returns `undefined` for an absent World/entity or unknown/invalid producer bounds. This is renderer geometry evidence, not collision geometry or a synchronous update of authored World changes. A subsequent draw refreshes the projection; callers must not substitute an origin for an unavailable mesh bound. The query reuses culling ownership and retains no additional bounds cache.

### Volumetric density coordinates

`VolumetricFog.density` is a producer-owned linear 3D source tile. In the default
`noise` mode the integrator samples repeated world-space coordinates, combines the
same three scales used by the approved fog fixture, and uses World time for the
continuous advection term. The renderer keeps the source texture resident; it
does not rebuild noise data for each frame. Its source expression is mapped to a
signed density and clamped only at the optical-depth boundary so Beer-Lambert
extinction remains non-negative.

The local `density` mode samples normalized owner bounds directly. Each owner
retains its own texture and optics; overlap sums coefficients before integration.
For a spatially varying scattering color, use authoring `sampling: 'density-albedo'`
or component `VolumetricFogSamplingValue.densityAlbedo`. The same linear 3D
source is `rgba8unorm` or `rgba16float`, with **RGB = albedo × density, A = density**.
Density is non-negative and field albedo is in [0, 1]; empty texels store zero
in all channels. The sampler interpolates these premultiplied coefficients,
so a boundary with empty space retains its color without multiplying density
twice. This optical field clamps at its own edge texel centers, so the opposite
edge never wraps into its boundary. The component's `albedo` multiplies the field albedo; extinction and
emission use the alpha density. Set component albedo to [1, 1, 1] for the field's
authored colors. Other formats fail authoring validation with
`volume-invalid-parameters`, `detail.field: 'density.format'`.

Both local modes use the existing source residency, publication and retirement;
color adds no texture binding or extra volume owner. Replace the ordinary source
payload to update the field and remove its component to retire the volume.
Changing the sampling mode invalidates temporal history. Noise and scalar
`density` continue to consume the source's red channel.

Density integration partitions at owner entry/exit boundaries and uses 96
fixed midpoint steps per interval, including the clipped final segment.
Segments near a selected PointLight or SpotLight
receive four local midpoints to resolve the inverse-square peak without making
the whole ray uniformly expensive. Frame identity does not rotate density
samples. Shadow visibility uses matching froxel centers without per-frame XY
jitter or stochastic byte dithering; shared PCF shadow filtering remains in
effect.

## Camera Depth of Field

`DepthOfField` is the built-in Standard camera effect for ordinary meshes. Add it
only to the active perspective camera; component removal or
`maxRadiusPixels: 0` declares the exact zero-work path. The side and quality
fields use the closed numeric values exported by this package:

```ts
import {
  DepthOfField,
  DepthOfFieldQualityValue,
  DepthOfFieldSideValue,
} from '@forgeax/engine-render';

world.addComponent(camera, {
  component: DepthOfField,
  data: {
    focusDistance: 8,
    fStop: 1.4,
    sensorHeight: 0.024,
    maxRadiusPixels: 16,
    quality: DepthOfFieldQualityValue.medium,
    blurSide: DepthOfFieldSideValue.both,
  },
});
```

The near, far and both presets share one signed thin-lens CoC. `quality` changes
sampling density only, so it does not change the optical radius. The graph uses
the internal Standard `RenderExtent` before temporal antialiasing.
Half-resolution targets use `max(1, ceil(axis / 2))`. The current visible depth
and multisample coverage determine CoC and its coverage; the optical radius
stays in output pixels.

CoC stores signed radius and coverage in RG16F on devices with verified
support, with the same two channels in RGBA16F elsewhere. Each enabled side
writes its filtered color and conservative radius, depth range and coverage in
one raster pass. A 16×16 CoC reduction and bounded expansion mark where near
and far blur can contribute, including foreground circles crossing into a
focused tile and the neighboring filter footprints. Prefilter and Gather
skip the inactive sides. Compute-capable devices run the two tile dispatches
in one pass. The raster lane uses two small passes with the same bounds. Near
and far retain independent raster MRT prefilters. A joint prefilter saved some
CoC reads in GPU trials. The complete filter and composite interval varied
with blur coverage and extent.

Uncovered background (reverse-Z depth 0) is depth at the far plane, so a
defocused far silhouette spreads over the sky. Far acceptance is asymmetric: a
nearer far-field circle covers the background behind it, while a farther source
reaches a destination only inside that destination's own circle, so sharp
layers never gain a background halo.

After a real `draw()` submission, read `renderer.inspect().depthOfField` for the
requested component values, effective submitted values, graph/device
generations, extents, pass count and descriptor-derived bytes. `lastKnownGood`
and `effective` stay bound to the accepted submission; a failed candidate keeps
the prior accepted projection and reports its failure reason for recovery.
When the active camera has no `DepthOfField` component, the inspection remains
available with `status: 'off'` and zero DoF graph facts. Invalid fields and an
orthographic camera stay on the normal camera snapshot path with structured
`error.code`, `error.expected`, `error.hint`, and `error.detail`; they report
`status: 'invalid'` or `status: 'unsupported'` without admitting a DoF graph.
The Engine Preview/game capability lab uses this same component on its ordinary
mesh camera, and its settings control toggles component presence through the
normal World path.

## Standard camera lens effects

Add `LensEffects` to the active camera for vignette, radial chromatic aberration
and animated monochrome grain. The fringe is a linear-HDR `chromatic-aberration`
pass before Bloom and tone mapping; vignette and grain share one output-resolution
`lens-effects` pass. Each
intensity is independently adjustable through ordinary World writes; gameplay
systems own hit pulses, sprint ramps and fade timing.

| Field | Default | Contract |
|:--|--:|:--|
| `vignetteIntensity` | 0 | Finite `[0, 1]`; blend toward the tint at the viewport edge |
| `vignetteRadius` | 0.5 | Finite `[0, 1]`; unaffected inner radius, center 0 and corners 1 |
| `vignetteSoftness` | 0.5 | Finite `[0.001, 1]`; smooth transition width in normalized viewport radius |
| `vignetteColor` | `[0, 0, 0]` | Three finite linear RGB channels in `[0, 1]`; red supports hit feedback |
| `chromaticAberration` | 0 | Finite `[0, 5]` percent, as UE `SceneFringeIntensity`; radial fringe growing toward the corners |
| `chromaticAberrationStartOffset` | 0 | Finite `[0, 1]` normalized distance from the centre where the fringe starts, as UE `ChromaticAberrationStartOffset` |
| `grainIntensity` | 0 | Finite `[0, 1]`; Three.js FilmShader multiplicative noise mix |
| `grainSize` | 1 | Finite `[1, 8]` output pixels per grain cell |

```ts
import { LensEffects } from '@forgeax/engine/render';

world.addComponent(camera, {
  component: LensEffects,
  data: { vignetteIntensity: 0.25, grainIntensity: 0.04 },
}).unwrap();

// Hit feedback; an ordinary gameplay system fades these values back down.
world.set(camera, LensEffects, {
  vignetteColor: [0.6, 0, 0], vignetteIntensity: 0.8,
  chromaticAberration: 3,
}).unwrap();

// Exact zero-work path, including after previously enabling the effect.
world.set(camera, LensEffects, {
  vignetteIntensity: 0, chromaticAberration: 0, grainIntensity: 0,
}).unwrap();
```

The Standard order is temporal, DoF, `chromatic-aberration`, Bloom, tone/LUT,
outline, barrel distortion, FXAA, `lens-effects`, then the single output encoding.
Grain is added after antialiasing, so temporal history and FXAA do not smear it.
Chromatic aberration follows UE's scene color fringe (`PostProcessTonemap.usf:318-341`,
`PostProcessTonemap.cpp:709-733` `ChromaticAberrationParams`). UE fringes the linear scene
color before Bloom is added (`:525-526`) and before tone mapping, so bright HDR edges split
before the curve compresses them; here the fringed image also feeds Bloom's downsample chain,
whereas UE samples Bloom from its own unfringed input. In the `[-1, 1]` lens viewport, red and green sample at
`lens - sign(lens) * max(|lens| - start, 0) * scale`, with scales proportional to the primary
wavelength distance from blue (611.3 / 549.1 / 464.3 nm) and divided by `1 - start`; blue and alpha
stay at the pixel centre, so the image centre is untouched and fringes grow toward the corners.
This does not replace the displayed geometry/picking mapping or transform DOM HUDs.
The reference is Three.js at [`b745e6c`](https://github.com/mrdoob/three.js/tree/b745e6cb7b098e4b56bb9a3dbb1ab0b480f35aa2/examples/jsm/shaders):

| Three.js reference | Engine adaptation |
|:--|:--|
| `VignetteShader` | Centered RGB tint blend; explicit radius/softness replace offset/darkness for hit feedback |
| `FilmShader` | Same `mix(base, base + base * clamp(0.1 + noise, 0, 1), intensity)`; black stays black and increasing intensity also brightens the image |

Grain uses output pixels and the captured renderer frame number, so a fresh-device
RHI Debug replay reproduces the same pattern without a wall clock or random texture. Its integer hash replaces Three.js's time-driven floating-point random function; grayscale conversion is outside this effect.

Absent components and three zero intensities declare no lens pass, intermediate
texture or GPU upload; a zero fringe drops only `chromatic-aberration`, and zero
vignette and grain drop only `lens-effects`. Invalid fields fail before graph admission with
`lens-effects-invalid-parameter` and structured field/value/bounds. The existing
Renderer owns capability admission, graph replacement, in-flight retirement and
recovery; this effect needs `rgba16floatRenderable` just like the other Standard
linear-LDR companions.

Inspect `renderer.inspect().perFramePassNames` for the `chromatic-aberration`
and `lens-effects` passes. The shared `lens-effects.fixture.ts` Browser/Dawn regression captures live
frames, inspects the effect's bindings/work item, compares fresh replay pixels,
and rejects a tape with its draw removed. Evidence is saved under
`artifacts/lens-effects/{browser,dawn}/`.

## Standard camera barrel distortion

`BarrelDistortion` is the bounded output-space camera companion. Its
`strength` is finite in `[0, 0.35]`; `centerX` and `centerY` are finite fractions
in `[0, 1]` with a top-left origin. The Standard stage samples linear-LDR color
after LUT and before FXAA and the single output encoding. Positive strength uses
the automatic crop rule, so the fixed-FOV camera sees a narrower region. Missing
or zero strength preserves the exact zero-work path.

If a DOM or `OffscreenCanvas` drawing buffer is temporarily zero-sized (for
example while hidden or detached), `renderer.draw()` stops before configuring
or submitting a zero-sized swapchain texture. The public result is a structured
`device-operation-failed` whose nested cause is `rhi-not-available`; the last
accepted `FrameReceipt` remains the LKG and a later positive-size draw resumes
the same camera mapping without a GPU validation cascade.

```ts
import { BarrelDistortion } from '@forgeax/engine-render';

world.addComponent(camera, {
  component: BarrelDistortion,
  data: { strength: 0.2, centerX: 0.5, centerY: 0.5 },
});
```

Invalid authoring is a closed error-code path. Narrow on `error.code` and read
the structured fields; do not parse `error.message`:

```ts
import { createBarrelDistortionMapping } from '@forgeax/engine-render';

const mapping = createBarrelDistortionMapping(1920, 1080, { strength: 0.4 });
if (!mapping.ok && mapping.error.code === 'barrel-distortion-invalid-parameter') {
  const error = mapping.error;
  const field = error.detail.field;
  const value = error.detail.value;
  const detailExpected = error.detail.expected;
  const expected = error.expected;
  const hint = error.hint;
  console.error({ field, value, detailExpected, expected, hint });
}
```

In the design language, `actual` and `bound` map to the public Barrel members
`error.detail.value` and `error.detail.expected`. Barrel errors do not expose
`error.detail.actual` or `error.detail.bound`; those member names remain owned by
`shadow-invalid-config` only.

`createBarrelDistortionMapping(outputWidth, outputHeight, data)` derives the
immutable effective mapping. Reuse the mapping attached to the submitted
`FrameReceipt` or the serialized worker frame signal. Queue submission can keep
its previous owned mapping when every viewport, warp and unjittered camera
value matches; a changed camera, extent or effective warp publishes a detached
replacement. Receipt frame identity remains independent of mapping identity. `mapDisplayToScene` and
`mapSceneToDisplay` write continuous output-viewport physical pixels through
out-parameters; inverse points cropped outside the display rectangle return
`false`. The public `@forgeax/engine-picking` display entrypoints use this
mapping once, while legacy picking continues to accept unwarped viewport
coordinates. DOM/ShadowRoot HUD layout remains unchanged; world labels and
vertex radius sorting must use the inverse mapping in display pixels.

## Render publication

`Renderer.bounds(source, entity)` reads detached culling bounds from the last
extracted projection. `source` is an attached World or the configured
`RenderPublicationIdentity`; unknown identities, old epochs, and unavailable
records return `undefined`. This permits on-demand Worker observation without
copying the render scene back into the source World.

`createRenderPublisher(world, assets, identity, capabilities, features, targets)` projects native
StateProjection and GlobalTransform change evidence. `prepare()` returns a
candidate: call `accept()` synchronously after successful `postMessage`, or
`discard()` if sending fails. The candidate's `message` (`RenderPublicationMessage`,
protocol 4) is the only form that crosses a realm and that `Renderer.draw({ publication })`
accepts: `{ source, epoch, revision, record, side? }`. `record` is one ArrayBuffer per
publication slot holding a 128-byte Float64 header (protocol, base, flags, time,
sample time, transparent sort, column counts) followed by the upsert, removed,
transform-identity and retired-joint u32 columns and the f32 transforms (16 per
identity). `side` exists only for non-empty low-frequency rows (materials, templates,
programs, features, targets, canvas/video frames, assets and patches) and for the
top-level frame metadata entries that differ from the receiver's last accepted
publication (`retiredMetadata` lists removed entries); an unchanged frame is a
header-only record with no `side`. A baseline, or a message encoded without accepted
metadata, carries complete metadata; recovery starts a new epoch and therefore a
complete baseline. Send `renderPublicationTransfers(message)` (exactly the record) with
`renderPublicationAssetTransfers(message)`. Return the record through `recycle()`
after the receiver's FrameReceipt completes. The asset transfers own independent mesh
copies, including aliased attribute buffers; these stay with receiver asset residency
and never return with frame storage. ECS and original asset storage remain owned by
the source. `renderPublicationBytes(message)` reports `{ columns, assets }`: the
record and draw-parameter columns' logical bytes and the transferred asset buffers. The publisher packs changed draw parameters into one owned backing and transfers it with the record. Its accepted ECS rows have independent lifetimes. Worker sends also charge cooked shader artifacts to the transfer budget. Each received program owns its exact byte range even when the sender stored it in a shared library backing. The Render Worker attaches it
to every `frame-submitted` as `publicationBytes`. SharedArrayBuffer is deliberately not
used: Engine and Render Workers do not require cross-origin isolation, and one
transferred record per slot measures within noise of a SAB ring (see
`reports/unified-render-ecs-20261024/design.md` §10).

Programs are published once per accepted source key. On receipt, unknown programs
undergo full validation once; the consuming ShaderRegistry adopts those validated
facts after the complete batch passes. Already installed keys still compare source,
complete schema and receipt content, and runtime artifacts still compare actual
bytes regardless of digest. Program or target admission failure leaves the accepted
asset namespace, time and revision unchanged so a corrected packet can retry the
same revision. This is a publication admission optimization, not per-frame shader work.

`await renderer.preparePublishedMeshResidency({ source, epoch, meshHandle, mesh })`
prepares a standard Mesh in that same receiver resource namespace before its
first scene publication. The internal `pipelinePreparation` payload carries the
source candidate's real entity, transform, material template and unpublished
program closure; the receiver installs that closure through ordinary publication
admission and awaits the same candidate pipeline stage. Native cloning rebinds
material schemas to their admitted program owner. The optional third argument
`{ signal }` cancels outstanding preparation while still awaiting submitted upload
fences before releasing physical ownership. It resolves only after physical queue completion and
returns a device-generation lease with `isCurrent()`, fence-aware `release()`,
`recordStageLane(frame, entity)`, and `consumeRecordStage(frame, entity)`.
The explicit consumption operation releases the preparation-only pipeline proof
only when an actual current draw used that exact entity and mesh. Subsequent
draws retain physical, source and device validity checks and ordinary per-frame
pipeline admission. Asset namespace adoption or a hidden mesh alone does not
transfer this proof. The read-only lane query never transfers ownership.
Typed scene passes may declare the renderer-owned `selection: 'camera-outline'`
recipe. Ordinary recording and candidate pipeline demand read the same current
camera selection; preparation rechecks it before accepting its lease. An opaque
`selectEntities` callback takes precedence and keeps the ordinary Record route,
as do unsupported capture graphs. The declaration does not bypass upload fences.
Preparation does not admit a scene row or
make an unpublished asset a valid dependency. The next packet must publish the
same Mesh content under the same source handle; a conflict rejects the entire
packet before accepted state changes. Receiver-owned bytes include copies of
shared source buffers. World mutation, candidate budgets and fixed-step geometry
admission remain source responsibilities.

Lane queries accept only the exact current submitted FrameReceipt in the same
device generation. An old or copied receipt rejects structurally; a current
frame that did not draw the mesh returns `undefined`. Upload readiness alone
never produces draw evidence. Cancellation, retirement and receiver disposal
fence physical allocations against submitted GPU work, and late upload
completion cannot revive a retired lease. Direct World Renderer preparation
retains its existing synchronous contract.

`release(false)` transfers a prepared allocation to the accepted scene. If the
source World has bound the Mesh but its packet has not arrived, the receiver
retains the allocation and Mesh identity until actual packet acceptance.
`release(true)` upgrades a pending transfer to cancellation; receiver retirement
does the same, so shutdown never depends on a future source publication.

A prepare input may set `renderAttributes: 'packed-rows'`. For a static
raster-only triangle mesh (only float32 visual channels; no skin, morph, LODs,
surface cards or distance field), the Render realm then receives only the packed
interleaved `vertices`, `indices`, `aabb` and an empty layout key per channel,
marked `renderAttributeStorage: 'packed-rows'`. The layout, stride and digest
are unchanged, and the packed rows are still retained for re-upload after eviction.
The World MeshAsset keeps every channel, so picking, patches and recovery are
unaffected. Candidate `meshBytes` charges only the bytes held. Cold Render
readers (transport projection, probe cards, mesh particles) rebuild the exact
channels from the rows on first use. A patch that writes a channel without its
`vertices` rows fails loudly. The receiver validates the marker form explicitly.
Managed asset admission still requires complete channels and never accepts this
form. Ineligible meshes silently keep full channels.

`Renderer.prepareDynamicGeometry` and `prepareDynamicGeometryCandidates` retain
synchronous mesh-buffer preparation. A caller that also needs raster readiness
awaits `prepareDynamicGeometryPipelines(candidates, { signal })` on those same
prepared credentials before FixedUpdate acceptance. This stage extracts each
candidate's real rigid or Skin mesh layout, material bindings and selected programs without
changing its `MeshFilter`. It requests only the CPU/GPU color, depth/temporal and
shadow lanes selected by the current compiled view graphs, using the ordinary PSO
owner. Typed scene passes retain their declared GPU material lane even when the
current scene has no GPU batches; the existing scene owner's geometry-lane policy
still controls whether that lane is available. Shadow preparation uses the current
light projection roster, including a light with no visible caster yet.
GPU-selected submeshes do not also compile unused direct PSOs. Stable
candidate projections survive compilation waits; no temporary scene entity, GPU
Scene row, draw command or second pipeline cache is created.

Candidate compilation has a separate pending state, so current scene frames keep
submitting while native compilation is outstanding. A native PSO rejection returns
its original cause with `dynamic-geometry-gpu-not-ready`. No current view or no
applicable raster lane fails explicitly; stalled preparation is bounded to 30 seconds.
Morph, terrain, sprite and expanded point/line candidates require their own
specialized preparation and remain rejected by this candidate path. Readiness
covers the captured current raster demand, not future camera or graph changes.
Changing the candidate mesh, generation or material binding invalidates preparation.
Supported numeric material changes that alter raster selection (including alpha
coverage, transmission lane or texture specialization) invalidate it; ordinary
uniform changes retain the compiled PSOs. Collective source currentness checks only
pending candidates, never the retained published terrain roster.

Skin candidates use their real entity's `Skin`, complete ordered live joint handles,
validated Skeleton revision and Skin-input material programs. Local synchronous
preparation captures and retains that source but cannot be accepted until
`prepareDynamicGeometryPipelines` completes. The asynchronous Host already waits
for that stage, including across a Render Worker. Static membership and Skeleton
changes invalidate the candidate; numeric joint motion does not. Skeleton holding
ends only with the candidate's existing physical cleanup fence. Collective source
currentness includes Skin edits and World structure changes.

> [!IMPORTANT]
> Skin PSO preparation does not fabricate joint matrices, palette buffers or a
> scene row. The ordinary publication and recording owners still supply the
> source namespace, current/previous Skin inputs and actual task bindings.
> A published/consumed candidate receipt requires that actual submitted draw;
> mesh-buffer or pipeline readiness alone is not a consumed Skin receipt.

`AsyncDynamicGeometryHost` separates asynchronous physical preparation from
synchronous World admission. `createAsyncDynamicGeometryHost(renderer)` adapts
an actual local Renderer and awaits both mesh buffers and candidate pipelines;
App supplies the same contract for a split Render Worker. `currentGeneration()` is undefined before Render readiness. Consumers
use `isDynamicGeometryCurrent(candidate)` to query the original candidate and
physical owner, including source-session invalidation when a replacement
device reports the same numeric generation. Preparation
accepts an optional AbortSignal and holds the existing candidate byte budget
and World shared references while upload or pipeline compilation is pending. Cancellation and recovery
retain those references until physical release completes. Neither upload
completion nor a Promise continuation mutates ECS. Expected refusals use the
existing structured error unions; uncertain physical failures fault the paired
World owner and require recovery.

`prepareDynamicGeometryCandidates(inputs, options?)` declares a complete roster
of 1–4096 distinct entities in one World. It returns the existing candidate array;
only that exact complete group may be admitted together. Subsets, combined groups,
and singular admission of a multi-member group refuse before any binding changes.
The group occupies one retained preparation slot, while every member retains its
full mesh-byte charge. The source host prepares physical residency in bounded
concurrent windows; the residency port arbitrates shared credits across rosters
and standalone leases. Every started member settles before a failed roster is
cancelled; a held standalone lease never becomes an unbounded capacity wait.
A typed preparation refusal, abort,
detach or generation replacement cancels the entire preparation; native fences
still control when its bytes and World references can be released. After successful
preparation, consumers cancel or retire each returned candidate through the existing
methods. Publication still requires each member's actual consumed FrameReceipt.

The internal `createDynamicGeometrySourceHost` reuses the native candidate,
atomic batch acceptance, rollback and publication owner with a physical
residency port. All members of a declared roster capture their protected
mesh and material/program snapshots before its first upload window starts. A later snapshot-copy failure
cancels the staged roster and releases its references and byte reservations.
The port receives the private snapshot; consumer credentials carry no payload.
Worker transport still clones Mesh POD into receiver-owned bytes and never
transfers the caller or source owner buffers. Source FixedUpdate remains the
only admission boundary. Remote draw receipts require captured record-stage lanes, the native FrameReceipt
identity and the consumed source FixedTime tick; a missing tick cannot borrow
the newer simulation time. Standalone `prepareMeshResidency` uses the same
physical port and transfers residency only after a live World MeshFilter owns
the source handle.

Template deduplication compares material values. During one `prepare()`, shared
materials and their parameter snapshots serialize once, including parameters
referenced by multiple dispatch entries. Entity-owned skin, instance, sprite-instance
and points/lines payloads already carry unique source identities and skip template
deduplication. Equal templates share one dependency traversal, and each source
asset is resolved once for the packet. Meshes with only one changed row skip key
generation because no other template can share their mesh handle. The packet
retains the original snapshots; temporary value identifiers and serialized keys never cross preparations.

A Renderer constructed with `publicationSource: { source, epoch }` consumes
`draw({ publication })` through its existing PersistentRenderScene and full
prepare/record/submit path. It refuses local World leases. Source identity,
epoch, baseline, base revision, and numeric columns are checked before CPU
acceptance. CPU acceptance advances the publication revision; it is distinct
from successful GPU submission/completion. A failed consumer is replaced with
a fresh identity epoch and baseline by the App Render Worker owner.
Numeric validation scans the received Float32 columns and each skin matrix in
place before acceptance. It retains finite-value, shape and atomic rejection
checks without callback boxing or concatenating the two skin matrix arrays.

Temporal visibility belongs to the submitted scene slot and its generation.
Submission captures own a slot-to-generation map; commit copies that membership,
so a later capture, slot reuse or reset cannot mutate an earlier capture. Failed
submissions retain the previously committed visibility and transforms.

| Surface | Publication contract |
|:--|:--|
| Standard mesh/material/texture, camera and light facts | Baseline plus structural, resource, and transform deltas |
| Cooked material programs | Immutable shader metadata/artifacts installed in existing receiver registries |
| Managed Material / Mesh edits | Shared resource changes reach receiver residency without entity upserts |
| Source assets | Handle dependencies are published before use and retired after the last consumer |
| Skin, morph, instances, points/lines, sprites, LOD | CPU source facts cross; receiver allocates palettes and retains instance/history identity |
| Glyph text and tilemaps | Renderer native sources read shared Font/Tileset content during actual draw work; asset updates do not revisit entities |
| Video | `VideoSourceProvider` supplies native frames; publication clones the decoded backing and receiver releases its owned frame after synchronous upload |
| Environment, fog/cloud, camera LUT, light texture modifiers | Frame resource closure is published alongside metadata |
| Auxiliary/cube views and probes | Logical target descriptors/references remap to the receiver target owner; resize and recovery preserve logical identity |
| Declarative RenderFeatures | Source `extract`, cloneable frame data, receiver `plan`, receiver-local `onFrameSubmitted`, source `onSourceFrameSubmitted` acknowledgment and `onSourceFrameCompleted` after actual receipt completion |
| `createFullscreenRenderFeature` | Game-owned installation publishes its immutable declaration once; source `enabled(context)` selects an empty or active plan per frame, including late installation and plugin retirement |

The source retains identity and dependency indexes. The receiver owns the only
persistent RenderScene for this path and resolves assets through `AssetReader`.
Same-realm Renderer consumers keep their synchronous World path.

A fixed Mesh version can reference the receiver's prepared content when the
source Asset Registry proves the fixed value captured that exact revision.
The receiver keeps the same backing charged to the preparation budget until
the fixed version retires and outstanding preparation leases and grace end.
Without a ready preparation, the fixed row carries its own payload.

A publisher admits at most two outstanding revisions: one consuming frame and
one sealed successor. Feedback and returned storage are revision-scoped; recycling
is ordered, and returned buffers remain available across a drained pipeline.
`prepare()` refuses a third frame until capacity returns. Call `accept()` synchronously
after successful transfer so source change evidence cannot cross an asynchronous write.

Feature frame data, structured failure details and feedback must be structured-cloneable. Source extract failures cross the publication boundary as diagnostics and enter the same optional Feature failure policy; they do not reject the scene candidate or fabricate submission/discard callbacks for missing data. The source keeps
its extracted facts immutable until completion and storage return. The existing
publisher flight pairs source completion with its original data and accepted
submission feedback, in publication order. Completion carries the actual Renderer
receipt's frame/device/graph identity; the App's source credit frame ID is separate.
A receiver-owned
`inspection` projection may be replaced after planning and submission; the host
publishes that detached diagnostic value without changing source authoring facts. A feature's
`assetDependencies(data)` declares GUID roots or exact shared asset handles. GUID
closures, material programs and handle-selected immutable definitions use the same
accepted resource namespace as scene assets. `plan` reads exact definitions through
`context.resolveAsset(handle, revision?)` on either the local World or the
accepted publication. Stable dependencies are omitted from subsequent packets;
retirement and replacement epochs follow the existing publication lifecycle.
Local planning without a supplied resource resolver retains the current asset
version through the Feature owner and the prepared frame lease. An unused or
replaced version retires after planning; an in-flight frame retains its original
snapshot until settlement. Captured source versions and an accepted publication
resolver remain authoritative and do not become persistent local Feature pins.
At extraction, the optional `context.referenceAsset(identity, captured)`
admits a captured payload only when it is the exact current World asset projection.
A feature may replace that inline value with the returned handle, declare the
handle in `assetDependencies`, and resolve it during planning. An absent callback
or an undefined result keeps the inline value authoritative, including distinct
custom provider payloads. Admission reuses the existing GUID/handle owner and
includes managed runtime-content projections; it introduces no second resource cache.
The receiver must construct matching feature implementations before drawing.
Unknown feature identities, stale/duplicate acknowledgments and foreign GPU
skin receipts are rejected. VFX uses this seam to preserve ordered fixed-tick
intents and reconstruct retained emitter state after receiver replacement. Device
recovery seeds the feature host with the last submitted publication data and the
accepted resource resolver; preparing a candidate never acknowledges source ticks.

`RenderPublicationTargetOwner.authoring` reuses target descriptor validation
without allocating a GPU object. Its receiver creates physical targets through
the normal Renderer target host. Direct publication users supply that owner to
the publisher; App assembles it automatically for the Render Worker tier.

### Extraction and graph transaction ownership

`extract/world-environment.ts` owns camera, light and environment facts before
renderable projection. Material and mesh traversal consume those facts instead
of sharing their local light validation and shadow construction state. The
shared snapshot contracts live in `render-system-extract.ts`; frame orchestration lives in `render-system-extract-tail.ts` and is imported directly. The facts and contract modules never import the orchestrator.

Every compiled graph replacement has one candidate and one complete previous
projection. Volume, DoF, barrel mapping, resize and ordinary topology changes
settle at the same frame submission barrier. Failure restores graph identity,
lookup projection, both generation counters and lighting signature together;
retirement remains fenced by in-flight GPU work.
## Public clipping planes

`ClippingPlanes` is an optional Camera companion. `withClipping(material,
options)` declares clipping on a Standard or Unlit root material before Pack
cooking. Both use world-space `[nx, ny, nz, constant]` coefficients and discard
where `dot(normal, positionWS) + constant < 0`. Coefficients are normalized
together; object transforms do not move these world-space planes.

```ts
const material = withClipping(Materials.standard({ baseColor: [1, 1, 1, 1] }), {
  planes: [[1, 0, 0, 0]],
  clipShadows: true,
});
// Publish/cook/load this material through the ordinary asset route.
world.addComponent(camera, {
  component: ClippingPlanes,
  data: clippingPlanesData({ planes: [[0, 1, 0, -2]], clipShadows: true }),
}).unwrap();
```

| Option | Semantics |
|:--|:--|
| `planes` | Zero to six finite nonzero-normal planes; an empty list disables clipping. |
| `intersection` | Default false discards any negative half-space; true discards only points negative to every plane. |
| `clipShadows` | Default false, matching Three.js local clipping. True applies the same predicate to directional, spot and point shadow writers. |
| `caps` | Camera only, default false. Opaque rigid Standard draws (direct and GPU Scene lanes) also rasterize back faces; a back face seen through the cut shades as the cut plane at the point where the camera ray leaves the kept region, with the plane normal facing the camera, in Forward and Deferred. |
| Camera plus material | A fragment must survive both independently configured groups. |

Color, GBuffer/depth and temporal coverage share the world-position predicate.
Rigid, instanced, skinned and GPU Scene Standard geometry use their transformed
world positions. Plane clipping does not modify CPU mesh bounds/picking. Caps
need closed meshes: an open sheet has no inside and caps wherever its back side
shows. Cap depth stays at the back face, blended, skinned, Unlit and custom
materials keep the open cut, and caps generate no geometry. Expanded Points/Lines support camera planes and refuse local
material clipping with `points-lines-material-unsupported`. Custom shaders must
explicitly consume the public clipping shader module; custom RenderFeatures remain responsible for their coverage.

`CameraSnapshot.clipping` is the detached per-view contract for auxiliary target
captures. Planar reflection mirrors the display view, preserves its public
clipping planes in a separate snapshot, and sets `clipShadows: false` for the
capture. Its oblique near plane remains owned by the reflection camera. Future
refraction captures can use the same per-view boundary.
Shared shadow maps use the selected display camera's shadow policy plus each
material's policy. Auxiliary/cube/probe captures reuse those maps; their view
planes do not regenerate shadows. Capture-specific boundary planes therefore
use `clipShadows: false`.
No reflection-specific plane registry, global mutable renderer state, or second
capture graph is introduced.

The convention and opt-in shadow policy follow
[Three.js Material clipping](https://threejs.org/docs/pages/Material.html#clippingPlanes).

## Selection outline

`Outline` is an active-camera companion. Its `entities` are exact entity handles
in that camera's World; descendants are explicit members, and duplicate handles
collapse to one member. It renders the union silhouette (no internal seam between
selected objects). Selection is frame data and never changes the scene's visibility
or materials. The ordinary geometry coverage variants retain skinning, instancing
and alpha-cutout behavior.

```ts
import { Outline, OutlineOcclusionValue } from '@forgeax/engine/render';

world.addComponent(camera, {
  component: Outline,
  data: {
    entities: [target, pickup],
    visibleColor: [1, 0.5, 0],
    hiddenColor: [0.15, 0.05, 0.02],
    width: 2,
    occlusion: OutlineOcclusionValue.all,
  },
}).unwrap();
```

| Field | Contract |
|:--|:--|
| `entities` | Camera-World entity set; exact handles, no implicit hierarchy expansion |
| `visibleColor`, `hiddenColor` | Linear RGB in `[0, 1]`; defaults orange and dark brown |
| `width` | Integer output pixels in `[0, 8]`, default 2; square separable dilation |
| `occlusion` | `visible` (default), `hidden`, or `all` from `OutlineOcclusionValue` |

```mermaid
flowchart LR
  S["Selected material coverage"] --> D["Selected depth"]
  D --> M["Visible / hidden mask"]
  Z["Existing scene depth"] --> M
  M --> H["Horizontal dilation"] --> C["Vertical dilation + composite"]
  T["Tone + LUT"] --> C --> B["Barrel / FXAA / output encoding"]
```

The scene depth decides occlusion. Transparent surfaces with depth writes disabled
do not become occluders. Selected objects use their material coverage, not the
bounding box or an inflated copy. Width is measured before any authored barrel
warp. The effect adds no work when the component is absent, the set is empty, or
width is zero. Destroyed/hidden/non-renderable members contribute no coverage.
Colors and membership are read from the submitted frame, including Render Worker
publications. All targets retire through the existing RenderGraph lifecycle.
Installed feature shader readiness survives an empty frame plan; uninstall or
device-generation retirement releases the module. Re-enabling a selection is
therefore effective on its first submitted frame.

`outline-invalid-parameter` identifies invalid width, policy or color through
`detail.field` and `detail.value`. `renderer.inspect().perFramePassNames` exposes the five
`outline-*` passes for graph inspection. RHI Debug sees the same selection draw,
shared-depth classification, dilation and composition as normal rendering.
The permanent Dawn/browser acceptance captures v7 tapes, inspects composition
bindings and pixels on a fresh device, and removes the composite draw as a falsifier.

The reference is [Three.js OutlinePass](https://threejs.org/docs/pages/OutlinePass.html):
selection mask, depth visibility classification, edge expansion, then composition.
ForgeAX uses its existing depth and output chain. Glow, animated pulses and pattern
textures are separate effects and are not part of this component.

## Public material MRT

A root `MaterialAsset.passes[].outputs` declares an ordered fragment interface.
Array index is WGSL `@location(index)`; each output has a diagnostic `name`,
`format`, optional `blend`, and optional `writeMask`. Omitted per-output blend
means replacement, including integer IDs. It does not inherit pass-wide blend.
Materials without `outputs` retain their existing single-color or built-in pass contract.

```mermaid
flowchart LR
  A["MaterialPass.outputs + WGSL locations"] --> B["Cook: Naga selected-stage validation"]
  B --> C["Pack / GUID load / material dispatch"]
  C --> D["RenderGraph attachments / pipeline admission"]
  D --> E["One renderer submission / FrameReceipt.completed"]
  E --> F["RHI Debug capture / fresh-device replay / all attachment pixels"]
```

| Output | Example format | Use |
|:--|:--|:--|
| `color` | `rgba16float` | Linear color, optionally blended |
| `objectId` | `r32uint` | Exact integer identity; no blending |
| `mask` | `rgba8unorm` | Effect selection and channel write masks |
| `screenData` | `rgba16float` | Signed or HDR per-fragment data |

```ts
const outputs = [
  { name: 'color', format: 'rgba16float' },
  { name: 'objectId', format: 'r32uint' },
  { name: 'mask', format: 'rgba8unorm' },
] as const;
const material = {
  kind: 'material',
  passes: [{ name: 'Forward', program: { module: 'game::mrt' }, outputs,
    renderState: { tags: { LightMode: 'Forward' } } }],
};
```

```wgsl
struct Outputs {
  @location(0) color: vec4<f32>,
  @location(1) objectId: u32,
  @location(2) mask: vec4<f32>,
}
@fragment fn fs_main() -> Outputs {
  return Outputs(vec4<f32>(0.2, 0.4, 0.8, 1.0), 123456789u, vec4<f32>(1.0));
}
```

The application cooks and loads the material through the ordinary asset route.
Custom multi-target graph compositions use `KernelRenderPipeline` and
`compileKernelRenderPipeline` from `@forgeax/engine/render-kernel`. Its `build`
callback declares resources and passes in the kernel render graph and installs
stage-ordered `KernelRenderFeature` hooks without owning a second frame loop.

```ts
import {
  compileKernelRenderPipeline,
  createPipelineTargets,
  ok,
  type KernelRenderPipeline,
  type ShaderProgramId,
} from '@forgeax/engine/render-kernel';

interface MrtFrame {
  readonly outputShader: ShaderProgramId;
}

const pipeline: KernelRenderPipeline<MrtFrame> = {
  name: 'mrt-custom-pipeline',
  build(builder, features) {
    const targets = outputs.map((output) =>
      builder.createTexture(output.name, { format: output.format }).unwrap(),
    );
    const depth = builder
      .createTexture('depth', { format: 'depth24plus-stencil8' })
      .unwrap();
    const scene = builder.addRasterPass('mrt', {
      colorAttachments: targets.map((target) => ({
        target,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 0],
      })),
      depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store' },
      encode: () => undefined,
    });
    if (!scene.ok) return scene;
    // Additional passes sample targets[1] / targets[2] via `reads`.
    // Integer ID consumers use textureLoad with texture_2d<u32>.
    const surface = builder.importSurface('surface', { format: 'bgra8unorm' });
    if (!surface.ok) return surface;
    const pipelineTargets = createPipelineTargets({
      sceneColor: targets[0]!,
      sceneDepth: depth,
      outputTarget: surface.value,
    });
    const installed = builder.installFeatures('before-present', features, pipelineTargets);
    if (!installed.ok) return installed;
    return ok(undefined);
  },
};
// compileKernelRenderPipeline(pipeline, features, { surfaceSize }) compiles this graph once.
```

Attachments are matched by location and format, not by resource label. Keep all
shader outputs and attachment formats in the same order. `colorClearValues` and
`colorLoadOp` are per attachment; `RenderPipelineTarget.resolveTarget` projects an
explicit per-attachment MSAA resolve through normal graph accesses. Integer
attachments require a supported sample count; the device validates format-specific
limits. Graph compilation refuses more targets than `caps.maxColorAttachments`.
Downlevel hardware is not given a silent multipass substitute.

> [!IMPORTANT]
> RHI Debug evidence is per work item and per attachment. A color screenshot alone
> does not prove an ID or mask output. The MRT fixture loads an authored Pack over
> Vite HTTP, checks live pixels after the receipt, reads each replay attachment on
> a fresh device, resizes, and falsifies the result by removing the recorded draw.

Run `material-mrt.browser.test.ts` in its normal
Vitest projects. Artifacts are written to `artifacts/material-mrt/{dawn,browser}`.
Each report binds its tape digest, work index, event anchor and attachment IDs.
The focused gates supplement the full hello/learn-render 60-frame roster,
`pnpm test:browser`, and `pnpm test:dawn`.

Reference: Three.js [MRTNode](https://threejs.org/docs/pages/MRTNode.html) names
outputs and permits individual blend/clear policy; its
[post-processing guide](https://threejs.org/manual/pages/webgpu-postprocessing.html)
shows attachment format selection and downstream sampling. ForgeAX preserves
those result capabilities through MaterialAsset and RenderGraph instead of adding
a separate material node system.

## Material color writes and polygon depth offset

Author these values on the existing `renderState`; no additional material or
renderer mode is required. All pipeline builders use the same material-to-RHI
projection, and these fields participate in existing pipeline cache identities.

| Intent | `renderState` |
|:--|:--|
| Invisible depth occluder | `{ colorWriteMask: 0, depthWriteEnabled: true }` |
| Write red and blue only | `{ colorWriteMask: 5 }` |
| Coplanar overlay pulled toward the camera | `{ depthBias: -1, depthBiasSlopeScale: -1, depthWriteEnabled: false }` |
| Default behavior | Omit fields: RGBA writes enabled, all depth offsets zero |

For an occluder, submit it before the geometry it should hide (for example use
`queue: 1999` before the default opaque queue). A write mask preserves the
existing attachment contents; it cannot erase color already drawn. Polygon bias
changes fragment depth before comparison and depth writing, not vertex positions
or CPU bounds. Negative values pull forward with the engine's conventional
`less` depth convention. The units are format/backend dependent; do not assume
an identical metric offset across depth formats. Offsets require a depth
attachment and triangle rasterization; WebGPU requires zero bias for point and
line primitives.

| Pass | Color write mask | Polygon offset |
|:--|:--|:--|
| Forward, transparent, deferred/MRT, prepared color, GPU-driven | Intersected with each attachment's `outputs[].writeMask` when authored | Same authored depth bias |
| Explicit depth-only pass | No color attachment to mask | Same authored depth bias and depth-write/compare settings |
| Automatically generated Standard/Unlit shadow | No color output; independent depth-write/compare defaults | Shares culling, winding and polygon offset |
| Derived temporal/coverage | Writes all scene-data channels independently of material color mask | Preserves offset to match visible depth |

A partial mask in a deferred/MRT pass applies to its encoded attachments, not
only albedo. `outputs[].writeMask` may further restrict an individual target;
the material mask cannot re-enable a channel disabled there. Color-write suppression does not disable shadow casting: use
`ShadowParticipation { cast: false }` on the entity for that intent. Explicitly authored shadow passes retain
control of their own full `renderState`.

The [Three.js Material contract](https://threejs.org/docs/pages/Material.html)
provides the reference behavior: `colorWrite: false` maps to `colorWriteMask: 0`,
`polygonOffsetUnits` maps to `depthBias`, and `polygonOffsetFactor` maps to
`depthBiasSlopeScale`. The optional clamp follows WebGPU. Zero offsets disable
bias, so there is no duplicate enable switch. Constant units are an integer in
WebGPU; unlike WebGL, fractional constant units are not supported.

Verification lives in `material-raster-state.unit.test.ts` and the matching
Browser/Dawn tests under `src/__tests__`. Both GPU tests capture the actual
material pipeline, decode v7, inspect state, replay on a fresh device, and compare
live/replay pixels exactly. The Dawn test writes `.rhitape` and JSON receipts to
`artifacts/material-raster-state/`, including work/event indices, digest and
initial-content diagnostics. Run:

```bash
pnpm exec vitest run --project dawn packages/render/src/__tests__/material-raster-state.dawn.test.ts
```
## Planar reflection capture

`PlanarReflection` belongs to a display `Camera` and captures into a sampled 2D
reflection target: the game's distinct `target`, or, when `target` is left unset,
one the Renderer owns. The owning camera supplies perspective/orthographic optics;
the renderer reflects its eye, forward and up, then applies an oblique near plane
in the RHI zero-to-one depth convention. Capture and water sampling share the
ordinary frame graph, encoder and submission.

| Field | Meaning | Default |
|:--|:--|:--|
| `normal`, `distance` | World plane `dot(normal, position) + distance = 0`; normal faces the retained half space | `[0, 1, 0]`, `0` |
| `clipBias` | Meters trimmed from the retained half space at its boundary | `0.001` |
| `distortion` | Normal distortion radius in world units (Unreal `NormalDistortionStrength`): the view ray reflects off the receiving shading normal (normal map or Surface ripples) and the mirror is sampled where it meets a sphere of this radius around the pixel. `0` or a flat normal is an undistorted mirror. Finite and nonnegative. | `0` |
| `updateIntervalFrames` | Minimum renderer frame interval between captures | `1` |
| `requestVersion` | Increment to refresh before the next scheduled interval | `0` |
| `PlanarReflection.target` | Distinct sampled 2D reflection output (`3d`/`2d-array` targets are rejected); width/height control capture resolution. Unset (`0`): the Renderer owns the target | Renderer-owned |
| `resolutionScale` | Renderer-owned target size: `round(display drawing-buffer size × scale)`, at least 1×1, `rgba16float`; recreated on display resize or scale change and released with the component. Ignored with a game `target`. Finite and > 0 | `1` |
| `generateMipmaps` | Build the mirror's GPU mip chain after each capture (frame-graph passes before any receiver samples it); receivers then sample trilinearly at `lod = roughness × (levels − 1)`. Renderer-owned target: full chain; game target: its own `mipLevels`, only when > 1 | `false` |

**Fog in a planar capture.** The capture renders from the mirrored eye under
the plane, but each capture pixel holds the light arriving at the mirror. The
display view fogs the mirror surface itself (eye to mirror), so the capture
fogs only the segment from the mirror to the reflected surface: its height
fog starts where the mirrored eye's ray crosses the plane (the capture's
oblique near plane, flagged by `View.surfaceMipBias.w = 1`), and `exp2` /
`linear` laws measure depth along that segment. The two segments together are
the real reflected path; the exponential law composes exactly, the Three.js
`exp2` and `linear` laws approximately. Before, the medium on the far side of
the plane (several times denser under height fog) veiled the mirror. Aerial
perspective from an `Atmosphere` still comes from the capture's own view.
Gate: `runtime/src/__tests__/planar-reflection-fog.dawn.test.ts`.

Planar mip production retains the same linear-light bilinear filter and complete
chain. Each pass declares exactly one preceding mip read and one next mip write;
receivers depend on all generated levels before sampling the full-chain view.

| Backend | Mip destination | Intermediate storage and copies |
|:--|:--|:--|
| WebGPU / native wgpu | Next disjoint mip of the capture texture | None |
| WebGL2 | Separate scratch texture, copied to the next capture mip | Retained to avoid physical-texture feedback |

```ts
// Renderer-owned: drawing-buffer resolution (resolutionScale 1), roughness-blurred mirror.
world.addComponent(displayCamera, {
  component: PlanarReflection,
  data: { generateMipmaps: true },
}).unwrap();
```

```ts
// Game-owned target: full control of size and format; resolutionScale is ignored.
const descriptor = {
  shape: '2d', width: 512, height: 512, format: 'rgba16float',
  mipLevels: 1, sampleCount: 1, sampled: true, readback: true,
} as const;
const created = renderer.createRenderTarget(descriptor);
if (!created.ok) throw created.error;
const target = created.value;
world.addComponent(displayCamera, {
  component: PlanarReflection,
  data: { target: world.allocSharedRef('RenderTarget', target), updateIntervalFrames: 2 },
}).unwrap();
// Keep the logical identity when changing quality.
renderer.resizeRenderTarget(target, { ...descriptor, width: 256, height: 256 }).unwrap();
```

```mermaid
flowchart LR
  A["Display camera and world plane"] --> B["Mirrored camera with oblique clipping"]
  B --> C["Forward capture into RenderTarget"]
  C --> D["Single-layer medium and mirroring Standard sampling"]
  C --> E["Completed frame receipt"]
  E --> F["Retained texture and capture matrix"]
  F --> D
```

The built-in `single-layer-medium` template automatically samples the capture
for a matching planar surface, preserving its Fresnel energy split and existing
transmission. Misses use the existing environment reflection. Capture includes
retained offscreen opaque geometry and excludes media, UI and debug draws;
there is no recursive water capture. The public target texture source remains
available to authored mirror/floor materials.

A Standard floor opts in with `Materials.standard({ ..., planarReflection: true })`
in a Pack: the cooked program declares the capture texture and projection at
group 1 bindings 73/74, which counts one more sampled texture. Where a fragment
lies on the plane (within 1 mm) and faces along its normal, the capture
replaces the environment specular radiance under the same split-sum response
(Fresnel, metalness, SSR composition). Capture coverage (alpha) blends with the
environment only where it has holes (alpha below 1). Without mips the
roughness fades the sharp image into the prefiltered environment by 0.5; with
`generateMipmaps` the receiver keeps the mirror at every roughness and blurs it
by sampling `lod = roughness × (levels − 1)` with a trilinear sampler, as
Three.js `reflector({ generateMipmaps })` + `textureBicubic(reflection, roughness)`.
The level count rides in the projection's spare lanes. Mip generation reuses the
transmission backdrop's scratch-and-copy chain and the renderer-prewarmed mipmap
pipeline; a renderer readied without a material manifest has no prewarmed pipeline,
warns once and samples mip 0. The material renders forward in both paths; GPU Scene rows
carry no extra value. Captures and passes without a current capture bind a
never-written (disabled) projection, so no draw samples its own target. A
code-created material cannot carry the capability: `assets.create` returns
`material-specialization-not-cooked` with `parameter:planarReflection`.

A custom Standard Surface opts in the same way:
`Materials.standard({ surfaceModule, parameters, values, planarReflection: true })`
adds the engine-owned field (do not declare it yourself) and keeps the Surface
forward-only. The Surface drives the wet look per pixel: `normalWS` ripples
from `SurfaceInput.frameTime` distort the lookup by `PlanarReflection.distortion`
(Unreal's virtual-sphere normal distortion), and `roughness` fades the mirror
into the prefiltered environment (or, with `generateMipmaps`, blurs it), so dry
patches stay matte while puddles reflect. Standard and Single Layer Medium share
the same capture sample and coverage blend. Receiver controls apply to eligible
materials in the display view.

| PlanarReflection fields | Effect |
| --- | --- |
| `distanceFadeStartM`, `distanceFadeEndM` | Fade by absolute world-space distance to the plane. Defaults are 0.6 and 1 metre. |
| `angleFadeStartDegrees`, `angleFadeEndDegrees` | Fade by shading-normal angle from the plane normal. Defaults are 20 and 30 degrees. |
| `clipBias`, `captureCullMask` | Offset the mirror's oblique clip plane in metres and further restrict its visible layers. |
| `captureExtraFovDegrees` | Add this vertical half-angle to a perspective capture before oblique clipping. |

A single-level capture fades between roughness 0.2 and 0.3. A mipped capture
uses roughness to choose its blur level. The capture and its projection are
published together.

```wgsl
#define_import_path game::wet_ground
#import forgeax_material::parameters::{material}
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn evaluate_surface(input : SurfaceInput) -> SurfaceData {
  let rings = rainRipples(input.positionWS.xz * 1.6, input.frameTime * 3.0) * material.wetness;
  let normal = normalize(input.vertexNormalWS + vec3<f32>(rings.x, 0.0, rings.y) * 0.6);
  let roughness = mix(0.7, 0.04, material.wetness);
  return SurfaceData(vec3<f32>(0.3), normal, 0.0, roughness, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}
```

Limits: the Surface ABI is fragment-only. Vertex displacement uses Standard's
`displacementTexture` / `displacementScale` (a height map, animatable through
a runtime or video texture source), not an authored vertex function, and a
custom Surface cannot add it. The mirror is not blended into emissive as the
Three.js sample does; it replaces environment specular under the material's
Fresnel response.

The reflected camera keeps the display camera's public clipping coverage;
its copied plane data is detached and does not request a second shadow-map
render. The oblique water plane and public object-section planes compose in
the capture view.

Each display camera owns at most one planar capture, independent of the ordinary
auxiliary-camera budget. Multiple displays use distinct reflection targets; duplicate
writers, including a shared display/reflection output, are rejected before view
recording in both World and publication paths. The capture writes the public target
physical directly, so material sampling and target readback refer to the same image.
A resized target remains unpublished until its owning capture actually submits;
other views cannot promote an unwritten candidate or retire the retained image.
A camera on or behind
the plane, or looking away so its reflected frustum misses the retained half
space, does not capture. Component removal, a captured resize and device-generation replacement
invalidate the retained pairing; failed submission does not advance cadence.
The texture and projection used between updates come from the same capture
submission; completion receipts gate the next scheduled update.
Capture work is Render World data: `render-capture-schedule` (RenderPrepare, after the
Feature batch seals) schedules the Renderer's progressive cube faces and Feature scene
inputs once, routes them to one shared recorder (the exclusive capture view, else the
first display view) and prepares each view's auxiliary cameras and planar selection
into its `ViewCaptureWork`; recording reads that component and never re-runs the
scheduler. `render-view-capture-commit` (RenderCommit) promotes a planar selection
only when the `RenderSubmission` was accepted and the view recorded it; a rejected
frame, or a recording that failed before submit, rolls the selection back. `planar-reflection-invalid`
identifies invalid planes, bias, interval or target admission. Keep targets linear (`rgba16float` or `rgba8unorm`).

Reference: [Three.js Reflector](https://threejs.org/docs/pages/Reflector.html).
The reflected camera construction follows its eye/forward/up method; the
oblique projection is adapted for WebGPU depth rather than copying GL's row
replacement. The Preview shoreline at `apps/preview/water.html` exposes capture
resolution and update interval. RHI Debug identifies capture work by
`planar-reflection-face.*`; inspect its color target and the water material's
bindings 15 (sampled reflection) and 16 (capture projection/plane).

The regression `packages/runtime/src/__tests__/planar-reflection.dawn.test.ts`
renders 60 completed frames, proves offscreen red geometry and half-space
clipping with a moved-object falsifier, compares capture and water pixels with
a fresh-device RHI Debug replay, and checks cadence, resize and removal.
`pnpm --filter @forgeax/preview smoke:planar-reflection` exercises the real
browser Pack transport and all quality controls, then saves the screenshot,
RHI tape and producer-to-water resource evidence under
`artifacts/planar-reflection/`. Prepare shared shader inputs first when using
`FORGEAX_SHARED_APP_INPUTS_MANIFEST`. These focused checks supplement the full
Engine smoke, browser and Dawn gates.

## Material domains

Import `Materials` from `@forgeax/engine/render`. The consumer determines which outputs can be used.

| Factory | Consumer | Authored data |
| --- | --- | --- |
| `Materials.surface({ shadingModel, ... })` | Mesh material slot | Surface response, shading model and its parameters |
| `Materials.decal({ roughness: 0.08 })` | `ProjectedDecal.material` | Writes only roughness. Color, normal and roughness can also use textures. |
| `Materials.lightFunction({ module, parameters, values })` | `LightFunction.material` | A cooked Light Function shader module evaluated into the 2D Light Function Atlas to modulate direct light radiance |
| `Materials.volume.cloud({ model, parameters })` | Cloud Pack cooker and `VolumetricCloudLayer.material` | A uniform participating medium or a programmable medium sample in meters |
| `Materials.postProcess({ module })` | `Camera.postEffects` | A cooked fullscreen shader that samples the current color after tone mapping |

```ts
// In a Pack build, publish a shader module with a fullscreen vertex entry and a fragment entry.
const edges = Materials.postProcess({ module: 'filters::depth_edges', reads: ['color', 'depth'] });
const grade = Materials.postProcess({ module: 'filters::grade' });

// After loading the two material handles, run them in order for this camera.
world.set(camera, Camera, { postEffects: [edgesHandle, gradeHandle] }).unwrap();
```

Each filter receives the preceding filter's output. A camera with an empty list skips this chain.
The after-tonemap input is display-encoded RGBA16float. A color-only module binds View, current color
and pass inputs at group 0 bindings 0, 1 and 3. Declaring depth adds the single-sample output-depth
texture at binding 2. Material parameters use group 1. Use `Camera.postProcessing` to bypass optional camera effects.
The existing pipeline configuration accepts registered renderer effect IDs. Camera material handles can be loaded
and replaced by the World in both local and Worker rendering.

For an existing projector, convert its Standard material to `Materials.decal` and retain the same
color, normal and roughness values, textures and sampler references. Write explicit defaults for
channels the old projector affected. Keep shared mesh materials in their mesh slots and assign a
separate decal to the projector. Rebuild the Pack to publish the changed declarations. Existing cloud
Pack declarations use the same cooker and payload format as the cloud factory.

## Projected decals

`ProjectedDecal` is an optional render component installed by `renderPlugin`.
Its Transform maps the unit box `[-0.5, 0.5]` into world space; +Z faces the
receiving surface normal. It projects onto opaque Standard Forward and Deferred
receivers using their visible depth, before SSAO and lighting. It needs neither a
receiver mesh scan nor a coplanar overlay mesh.

```ts
import { ProjectedDecal, Materials } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const paint = assets.create(Materials.decal({
  baseColor: [0.8, 0.05, 0.02, 1],
  roughness: 0.7,
})).unwrap();
world.spawn(
  { component: Transform, data: { pos: [0, 1, 0], scale: [2, 1, 0.2] } },
  { component: ProjectedDecal, data: { material: paint } },
).unwrap();
renderer.setProfile({ ...renderer.inspect().profile, renderPath: 'deferred' }).unwrap();
```

| Field | Contract |
|:--|:--|
| `material` | Loaded decal-domain MaterialAsset; omitted output channels keep the receiver intact. Ordinary asset parent/texture/sampler resolution applies. |
| `order` | Ascending integer; later decals cover earlier ones. Equal order sorts by attached World order, then entity identity. |
| `opacity` | Global blend weight `[0,1]`, default `1`; multiplied by base-color alpha. |
| `colorOpacity`, `normalOpacity`, `roughnessOpacity` | Independent channel weights `[0,1]`, default `1`; set unused channels to `0`. Normal has no effect without a normal texture. |
| `normalThreshold` | Receiver normal cosine against projector +Z, `[-1,1]`, default `0`. |

Supported inputs are baseColor/baseColorTexture, normalTexture/normalScale,
roughness/roughnessTexture/roughnessChannel and alphaCutoff. Static filterable
2D TextureAssets, authored SamplerAssets and per-slot UV transforms use the
existing asset contract. Projection supplies UV set 0; authored other UV sets,
scrolling transforms (`transform.scroll`), video/render-target sources, alphaHash and other texture slots are rejected.
The receiver retains metallic fraction, dielectric reflectance, occlusion and
emissive. Custom Surface programs and physical layered receivers are outside
this projected decal contract. This lane currently applies to display
cameras; auxiliary render-target and cube captures do not include projected
decals. Mesh decals participate as ordinary geometry in those captures.
For tangent-space normal projection, author an orientation-preserving box
(positive scale on each axis); mirrored projector normal frames are outside
this initial contract.

The GPU draws each box's projected screen rectangle, reconstructs the world
position from the current (including jitter) inverse camera matrix, and rejects
pixels outside the box, behind the angle threshold or on the background. Three
`rgba16float` buffers accumulate color/normal/roughness. Deferred composes them
into the packed G-buffer. Forward shares the existing sampled screen transport,
modifies the material surface before BRDF evaluation, and publishes the modified
normal/roughness surface to SSAO/SSR. Texture gradients are evaluated before rejection for mip filtering.
A box crossing the near plane conservatively covers the viewport. Overlap and
screen coverage determine GPU cost; this is not a promise of universal speedup.

Forward decals consume independent single-sample surface depth while the main
camera may use MSAA. Deferred still requires single-sample Standard scene depth;
its MSAA requests report `projected-decal-invalid`. Up to 64 visible, nonzero decals are accepted across attached
Worlds. Visibility and zero opacity remove work. With none, the graph allocates
no decal targets or passes. Transforms, order and weights update frame values;
only count/texture shape changes require different decal topology. Textures use
scoped GPU residency and graph resources follow normal fence retirement.

A depth projection follows the currently visible surface within its volume;
it is not an attachment to a particular mesh or a permanent paint bake. Keep
volumes shallow to avoid affecting nearby objects. For persistent static or
rigid-object markings, use [mesh decals](../geometry/README.md#mesh-decals).

Verification owners: `packages/geometry/src/__tests__/decal.unit.test.ts`,
`packages/render/src/__tests__/projected-decals.unit.test.ts`, and the shared
Runtime `decals.fixture.ts` through Browser/Dawn. The latter saves real frame
tapes, work inspections and live/replay evidence under `artifacts/decals/`.

Rendered software-backend evidence is generated under `artifacts/decals/`.
The tiles show no decal, GPU color, GPU texture, occlusion, overlap order,
normal-only, roughness-only, and mesh texture.

Renderer generation defaults (builtin mesh buffers, view/mesh/material uniforms,
and fallback textures) are owned by the existing DeviceScope. Disposing a renderer
retires those defaults along with its frame graph and asset residency resources;
independent preview renderers must return native Buffer/Texture ownership counts
to baseline after close. Failed initialization also disposes its partial renderer.

### Canvas textures

Render target, external texture and canvas source owners use UUIDv7 identities.
Their copyable string tokens retain producer isolation in native realms without
Web Crypto; native resource lifetime stays with the original producer.

Interactive example: [Canvas in the world](../../apps/showcase/canvas-texture/README.md)
compares an editable 2D canvas with a real model, including live signs and telemetry.

`CanvasTexture` binds a caller-owned `HTMLCanvasElement` or `OffscreenCanvas` to
an ordinary 2D material texture slot. It uses the video upload store, with a
version per explicit update and a separate GPU texture per Renderer.

```ts
import { CanvasTexture, Materials } from '@forgeax/engine/render';

const canvas = document.createElement('canvas');
canvas.width = 512;
canvas.height = 256;
const ink = canvas.getContext('2d')!;
ink.fillStyle = '#18334a';
ink.fillRect(0, 0, canvas.width, canvas.height);
ink.fillStyle = 'white';
ink.font = '36px sans-serif';
ink.fillText('LIVE 42', 24, 64);

const display = new CanvasTexture(canvas);
const materialHandle = assets.create(Materials.unlit([1, 1, 1, 1], {
  baseColorTexture: { source: display.source },
})).unwrap();
// Put materialHandle in MeshRenderer.materials on the model.

ink.fillText('updated', 24, 120);
display.update();
// When the display is no longer needed:
// display.dispose();
// Release the material asset after removing its consumers.
```

Use `new CanvasTexture(canvas, { snapshot: true })` when each update must seal
the painted pixels before recording or device recovery. The producer owns one
native `VideoFrame` snapshot and closes it on replacement or disposal. This mode
requires a browser with `VideoFrame` and a drawable Canvas at creation and on
each update. A rejected snapshot leaves the previous version in place.

The same source works in `Materials.standard` texture values and named 2D
texture fields of cooked custom materials. Samplers and UV transforms use the
explicit source binding (`{ source: display.source, sampler, coordinates }`).
The copied token preserves producer identity through asset reads, edits and Worker
publication; resolving a slot is one producer lookup, independent of consumer count.
The source is runtime content; do not serialize it into a Pack or treat it as a
TextureAsset GUID. Canvas objects stay in their authoring realm. The ordinary
Render Worker publication sends a live Canvas frame on each publication. For
an immutable snapshot it sends pixels on first use and on each new version.
Later publications reference that accepted version. The receiver holds one
frame per active snapshot for delayed draws and device recovery, and closes
it on replacement, last-consumer removal or disposal. A new source epoch sends
the current pixels again.

| Event | Behavior |
|:--|:--|
| First use | Upload automatically; zero-sized canvases wait for drawable dimensions. |
| Painting | Call `update()` after drawing. Unchanged versions reuse one upload across models, slots and frames. |
| Resize | Redraw the resized canvas and call `update()`; commit a replacement texture only after allocation, view creation and copy succeed. |
| Color and UVs | sRGB RGBA with straight alpha. `flipY` defaults to `true`; use `new CanvasTexture(canvas, { flipY: false })` for top-left UVs such as `HANDLE_QUAD` or glTF. Orientation is immutable and survives publication/recovery; complete linear-light mip chains, with the existing trilinear material sampler policy. Canvas data maps requiring linear storage are outside this color-texture entry. |
| Failure | Publish the structured RHI error; failed allocation/copy retains the prior view. A failed frame leaves mip generation dirty and retries before any later consuming draw. |
| Device recovery | Discard old GPU state and upload the current canvas on the next consuming frame, without rebinding the material. Workers can read an accepted immutable snapshot again or consume the next live frame. |
| Disposal | Idempotently release uploads; never clear or destroy the caller's canvas. `update()` after disposal does not resurrect it. Worker copies retire on the next accepted publication. |
| Renderer teardown | Release that Renderer's uploads and lifetime listeners even when the Canvas source remains alive; other Renderers retain their own uploads. |

The API follows [Three.js r184 CanvasTexture](https://github.com/mrdoob/three.js/blob/r184/src/textures/CanvasTexture.js):
first use is dirty and later author edits explicitly advance the texture version.
Actual material binding uploads enqueue mip work; no material or source scan
discovers changes. After recording, queued mip chains submit before scene consumers
in the same Renderer submission; only success acknowledges the encoded upload.
Idle mip preparation allocates nothing. Video uploads keep one level.
The browser checkerboard regression verifies linear-light minification (white/black
averages to sRGB 188), with a base-level-only sampling falsifier.
ForgeAX uses `update()` and managed material assets;
it does not add a second asset catalogue or mimic Three's entire Texture hierarchy.

Verification lives in `canvas-texture.browser.test.ts`,
`publication/__tests__/canvas.browser.test.ts`, and the dynamic store unit gate.
The browser test paints two models, checks sRGB, straight alpha and top/bottom orientation,
explicit update, resize, 60 completed frames, disposal, and host-signalled device
recovery on real WebGPU. Recovery injection proves the renderer lifecycle, not a
physical driver reset. RHI Debug retains both the external upload event and a
subsequent seeded consuming frame. v7 cannot replay an external-image event;
replay the seeded frame to inspect the actual Canvas texture and model draw on a
fresh device. Artifacts are under `artifacts/canvas-texture/`.

### External textures

`renderer.importTexture(input)` is the single external-source entry. The input
kind is the only difference between a caller GPU texture and a video:

```ts
type ExternalTextureInput =
  | { kind: 'gpu-texture'; texture: GPUTexture } // created on renderer.nativeDevice()
  | { kind: 'video'; source: HTMLVideoElement | VideoFrame };

const imported = await renderer.importTexture({ kind: 'video', source: video });
if (!imported.ok) throw imported.error; // structured: branch on imported.error.detail.reason
const handle = imported.value;
const source = { source: handle.source };
// Zero-copy slot: a cooked material whose paramSchema declares
// { name: 'videoTexture', type: 'texture_external' } (WGSL texture_external +
// textureSampleBaseClampToEdge). Update the loaded asset to retain its cooked program:
const material = (await assets.load(cookedGuid, 'material')).unwrap();
assets.update(material, { values: { videoTexture: source } }).unwrap();
// Ordinary 2D slots also accept the source (copied):
Materials.unlit([1, 1, 1, 1], { baseColorTexture: source });
await handle.replace({ kind: 'video', source: nextFrame }); // same source, rebinds next frame
handle.release(); // terminal; never destroys the caller's texture, element or frame
```

| Concern | Behavior |
|:--|:--|
| Admission | `gpu-texture`: filterable color format, single-sampled 2D with one layer, `TEXTURE_BINDING`, same device. `video`: an `HTMLVideoElement` or `VideoFrame`. Failures return `ExternalTextureInvalidError` (`external-texture-invalid`, `detail.reason` in `format`, `dimension`, `usage`, `device-mismatch`, `device-lost`, `source-unsupported`, `capability-absent`). |
| Binding | `texture_external` slots derive an `externalTexture` BGL entry from the one `paramSchema`. A video binds a fresh `GPUExternalTexture` each frame (memoized across slots within the frame); only bind groups containing such a slot are rebuilt per frame. A `gpu-texture` binds its view into either slot kind. |
| Capability absent | `caps.externalTexture === false` (Dawn node, rhi-wgpu) keeps the same layout and shader and binds a copied view. Every slot kind samples the copy in the source's top-left orientation, as image textures do (UE flips only bottom-up BMP samples, `MediaShaders.usf:48`). |
| State failures | `ExternalTextureStateInvalidError` (`external-texture-state-invalid`) is reported once on the error channel per state and the slot keeps its default: `released`, `stale-generation` (a `gpu-texture` after device recovery; `replace` with a texture from the new `nativeDevice()`), `source-expired` (closed `VideoFrame` or undecoded element), `foreign-renderer`. `replace`/`release` return the same error synchronously. |
| Ownership | The source is a copyable runtime token owned by the importing Renderer. Asset copies preserve it; another Renderer rejects it. Pack output rejects source bindings, and Worker publication rejects external imports as `unsupported`. |
| RHI Debug | The recorder CPU-snapshots each imported video frame into a recorded `rgba8unorm` texture and records its view in place of the external binding, so a tape replays the exact frame on a fresh device with no media object. Bind groups cached before capture with an external slot are patched to the snapshot view and replayed inside the frame. A borrowed `gpu-texture` enters the tape as `createTexture`; its bytes are seeded only when the caller granted `COPY_SRC`. |

Verification: `assembly/__tests__/external-texture-host.rhi-null.unit.test.ts`
(lifecycle, falsifiers, copy fallback), `runtime/src/__tests__/external-texture.browser.test.ts`
(real HTMLVideoElement and VideoFrame, 60 frames, pixel ε≤0.05, device loss,
expired frame, live-vs-replay pixels), `external-texture.dawn.test.ts` (GPUTexture
into `texture_external` with caps absent) and `external-texture-perf.browser.test.ts`.
The tests write evidence to the ignored `artifacts/pr-evidence/external-texture-video/`.

## Scene command recording

The main geometry pass sends CPU draws directly to the active render pass. Camera and shadow
passes read the current Scene rows and material bindings. With recording profiling enabled,
inspection reports direct draw counts by view and pass.

For GPU-driven draws, each live raster batch owns its prepared native bundles. Reuse depends
on the pass attachment layout, device, pipeline, bind groups, dynamic offsets, vertex and
index ranges, and indirect buffer address. Updating bytes in a bound buffer preserves the
command and exposes the new data on execution. Changing a physical binding requires a new
recording. Shadow views resolve their indirect bundles through the same batch owner.
RHI Debug records bundle execution and its state-reset boundaries for capture and replay.

## Multi-camera viewports and composition

Add `CameraView` to each camera that should contribute simultaneously. One World
and one Renderer share model/material residency; each view owns its visibility,
mutable GPU bindings, depth, post-processing graph and temporal history. Shared
Feature simulation and source acknowledgment remain Renderer-owned. Renderer
encodes shared work, all views and the final composition into one scene encoder.
When lazy uploads require mips, one setup command buffer precedes it in the same submission.
A failed encode, finish or submit publishes none of the candidate histories.

| CameraView field | Meaning | Default |
|:--|:--|:--|
| `viewport` | Normalized `[x, y, width, height]`, with origin at the top left | Full screen |
| `order` | Ascending composition order; entity identity breaks ties | `0` |
| `resolutionScale` | Render resolution relative to the viewport; `(0, 1]` | `1` |
| `maxRenderShortSide` | Cap the shorter render axis in pixels, preserving the viewport aspect ratio; `0` disables the cap | `0` |
| `updateInterval` | Render once per this many draw calls; reuse the complete picture between updates | `1` |
| `enabled` | Participate in output | `true` |

```ts
import { Camera, CameraView, ANTIALIAS_TAA } from '@forgeax/engine/render';

// Add Transform with a different position/orientation to each entity.
world.addComponent(leftCamera, { component: CameraView,
  data: { viewport: [0, 0, 0.5, 1], order: 0 } }).unwrap();
world.addComponent(rightCamera, { component: CameraView,
  data: { viewport: [0.5, 0, 0.5, 1], order: 1 } }).unwrap();
world.set(leftCamera, Camera, { antialias: ANTIALIAS_TAA }).unwrap();
world.set(rightCamera, Camera, { antialias: ANTIALIAS_TAA }).unwrap();

// A top-down orthographic Camera can overlay a cheaper minimap.
world.addComponent(mapCamera, { component: CameraView,
  data: { viewport: [0.75, 0, 0.25, 0.25], order: 10,
    resolutionScale: 0.5, updateInterval: 4 } }).unwrap();
```

When `Camera.autoAspect` is true, the view's physical extent determines perspective
aspect before frustum extraction. Orthographic bounds remain authored camera data.
The output rectangles replace their covered pixels in order; uncovered pixels are
opaque black. Every view clears its private color/depth before rendering, so one
camera cannot erase or depth-test against another. Resize forces a fresh render;
`Camera.historyVersion` cuts only that camera's history, while frame `temporalReset`
cuts all views. Removing or disabling a view retires its resources after GPU work.

`CameraView.resolutionScale` also supplies fixed spatial upscaling for a single
full-screen camera, including FXAA or no AA. The view renders and post-processes
at its scaled extent; `camera-view-composite` samples the completed picture with
linear minification/magnification into the output-sized presentation target.
The shared submission then encodes screen UI once at the canvas dimensions.
Canvas size, UI layout and input coordinates do not follow this scale. This uses
ordinary GPU texture filtering; no dedicated display upscaler is required.

For an output-independent spatial budget, set `maxRenderShortSide: 720` on that
full-screen view. The effective scale is the smaller of `resolutionScale` and
`720 / min(viewportWidth, viewportHeight)`, capped at one; both axes use that scale
and round to whole pixels. A 3203×1440 output therefore renders 1602×720, portrait
1440×3203 renders 720×1602, and 800×600 stays 800×600. A resize recomputes the
extent from the viewport; frame timing never changes this fixed budget. The
generic schema default stays uncapped; the game chooses its quality budget.
An explicit Camera RenderTarget still owns its descriptor dimensions.

`setActiveCamera(world, viewpointEntity, viewEntity)` borrows one camera's view
and companion effects while extracting the selected viewpoint's pose and lens.
It replaces the source's composition slot without changing authored components
or adding another draw of that view. Other declared views remain independent;
`setActiveCamera(world, entity)` clears this optional handoff. Camera memoization
includes the source selection and continues observing its current effect inputs.

Hosts can select the same spatial budget with `RendererOptions.maxRenderShortSide`
(default `0`, uncapped), independently of the scene's camera components. A capped
implicit camera uses the established ActiveCamera/FrameCamera selection and gains
a Renderer-owned display view; source World components and published camera facts
are not modified. Authored CameraViews retain the stricter positive cap. Explicit
RenderTargets retain their descriptor sizes. When the full output already fits
the Host budget, an implicit camera keeps the primary recording path. Canvas,
screen UI and input coordinates remain native. The WeChat Host selects its own
default through [DevKit's target configuration](../devkit/README.md#wechat-mini-game).

For temporal upscaling, use the TAA or TSR camera's
[DynamicResolution](#adaptive-dynamic-resolution) instead. Equal bounds select a
fixed internal scale with output-sized temporal history/resolve. Adding a scaled
`CameraView` would also reduce that view's output/history dimensions, followed by
spatial composition; it is not equivalent to TAAU resolving to the canvas size.
The final GLES surface presentation copy is a separate backend operation; lowering
the scene resolution does not remove that output-sized copy.

A `CameraView` camera with `Camera.target` renders into the existing Renderer-owned
`RenderTarget` instead of a screen rectangle (2D, one mip, single-sample target;
the camera itself may use MSAA). Its target descriptor determines the
resolution; its update interval still applies. Create a material source with
`renderer.createRenderTargetTextureSource` and bind it through the ordinary runtime
material texture route. The target's completed publication remains the material's
picture authority. The compositor decodes the completed camera picture into linear
material values; an sRGB target re-encodes through its attachment format.
Other views sample the preceding completed target picture; a target update becomes
visible to those views on the next draw. This also bounds feedback between monitors.
Model/material assets are shared with the display cameras.

> [!NOTE]
> World extraction and Render Worker publication carry the same CameraSnapshot
> view configuration into one Renderer orchestration and Standard pipeline.
> The source owns World and asset identities; the receiver retains accepted scene
> facts, seeds newly enabled views, and applies every delta even when a view holds
> its picture for a later update. The single feature host plans shared simulation
> and per-view projection from the complete roster, then commits them together. CameraView selects views in the camera World. Without any
> CameraView components, the established ActiveCamera/FrameCamera path remains.
> With CameraView components present, disabled views contribute no work; disabling
> all of them clears the display. `inspect().views` reports each view's extent,
> rendered-frame count, pass roster, frustum counts and temporal identity.
> Single-camera display picking is unavailable for a composite receipt.
> `requestObservation(['final-display'])` reads the completed composite. Linear HDR/LDR
> are per-view domains and are inspected through their RHI Debug work items.

A camera with `Camera.target` and no `CameraView` is a capture view: a `RenderView`
entity (`capture: true`) with its own recorder, culling, phases and GPU-driven
indirect draws over the shared prepared scene. Its capture camera drops display-only
stages (temporal, post-processing, lens, outline, projected decals) and writes the
raw linear scene into the target; layers, clipping planes, shadows and atmosphere
are retained. Capture views encode before display views in the same submission, and
the target is promoted only after that submission is accepted. Removing the camera
or its target retires the view. Materials sampling a RenderTarget stay on the
direct lane so a capture never samples its own write.

Planar reflection keeps a separate physical reflection texture, projection and
completion receipt for each display view, including held views. Cube captures
use one Renderer scheduler per logical target; view order, cadence and removal
do not restart six-face progress. Optional GPU timing belongs to the outer
FrameReceipt and covers shared work, view passes and composition. View pass
facts carry `viewId`; DynamicResolution consumes only its own view interval.

The reference is [Three.js r184 multiple views](https://github.com/mrdoob/three.js/blob/r184/examples/webgl_multiple_views.html)
for viewport/scissor and per-region aspect, and [EffectComposer](https://github.com/mrdoob/three.js/blob/r184/examples/jsm/postprocessing/EffectComposer.js)
for independent post-processing targets. ForgeAX's ECS CameraView declaration owns
these choices instead of mutable global viewport state. Rendering cost remains
proportional to repeated visible geometry and post-processing; reducing minimap
resolution and cadence reduces that work without changing shared asset identity.

The multi-camera Browser/Dawn fixtures exercise both World and transferred
publication inputs. The App browser fixture also replaces the actual Render Worker
while retaining the source World, then checks rebuilt camera targets and composition.
They exercise the production Renderer, retain v7
RHI tapes, compare live and fresh-device replay pixels, and falsify composition by
removing its draw. See `src/__tests__/multi-camera-submission.unit.test.ts` and
`../runtime/src/__tests__/multi-camera.fixture.ts`.

## Camera lens offsets

`Camera.projectionOffset` is a two-float additive NDC offset, default `[0, 0]`:
positive X moves the image right and positive Y moves it up; one unit is half
the viewport extent. Both `perspective` and `orthographic` factories accept it.
Non-finite or Float32-overflowing offsets fail with `CameraError`, code
`camera-projection-invalid`, field `projectionOffset`.

The native CameraSnapshot carries the same detached value through World and
Worker publication. The common lens projection supplies culling, draw matrices,
CSM fitting, temporal/volume/GI history and atmospheric view caches. Stereo eyes
add their derived convergence shift to this ordinary lens offset; eye identity
contains only the eye side. Auxiliary captures retain their selected lens.

## Stereo output (non-XR)

`StereoCamera` on a perspective `Camera` renders two eye views into the camera's
CameraView rectangle (full screen when the camera has no `CameraView`). Each eye is
an ordinary CameraView row: its own visibility, depth, post-processing graph, TAA
history and GPU bindings; both eyes share residency, the encoder and the single submit.

| StereoCamera field | Meaning | Default |
|:--|:--|:--|
| `eyeSeparation` | Interocular distance in world units, `>= 0` | `0.064` |
| `convergence` | Zero-parallax distance in front of the camera, `> Camera.near` | `10` |
| `layout` | `StereoLayoutValue`: `'side-by-side'`, `'top-bottom'` or `'anaglyph'` | side-by-side |
| `swapEyes` | Exchange eye placement (cross-eyed viewing; cyan-left anaglyph) | `false` |

```ts
import { Camera, StereoCamera, StereoLayoutValue } from '@forgeax/engine/render';

world.addComponent(camera, { component: StereoCamera, data: {
  eyeSeparation: 0.064, convergence: 5, layout: StereoLayoutValue['side-by-side'] } }).unwrap();
```

Each eye sits at `-/+ eyeSeparation / 2` along the camera's local X axis and uses the
Three.js r184 `StereoCamera` off-axis frustum: projection element `[8]` is
`+/- (eyeSeparation / 2) / (convergence * tan(fov / 2) * aspect)`, with `aspect` the
eye's physical aspect. A point at `convergence` has zero screen disparity; nearer
points have crossed (left image to the right) and farther points uncrossed disparity.
Side-by-side splits the rectangle horizontally (left eye in the left half), top-bottom
vertically (left eye on top). Anaglyph renders both eyes over the whole rectangle and
composites the left eye into red and the right eye into green and blue with
colour write masks; it costs no extra pass.

World extraction and Render Worker publication carry the same validated
`CameraSnapshot.stereo`; the receiver derives the eyes, so both paths render the same
pixels. Per-view work derives from the extracted eye camera through the shared lens
projection (`cameraLensProjection`): frustum culling, CSM cascade fitting, temporal
reprojection, debug draw and GPU-driven raster each see the eye's sheared frustum. Feature views are identified as
`camera:<entity>:<eye>`. The source-side publication feature projection derives both
eyes from the canvas aspect; the receiver's physical eye aspect governs rendering.

`inspect().views` reports one row per eye with `eye: 'left' | 'right'`, its physical
viewport and its temporal history. Validation throws `StereoCameraInvalidError`
(`code: 'stereo-camera-invalid'`, `detail.field`) for a negative or non-finite
`eyeSeparation`, `convergence <= Camera.near`, an unknown layout, an orthographic
Camera, a `Camera.target` camera or a Camera with `PlanarReflection`.

Picking: a stereo receipt is a composite receipt, so single-camera display picking is
unavailable, exactly as for other multi-view output. Cast rays from the mono Camera
(`screenToRay` with the full-screen aspect) for interaction; that ray passes between the
eyes and agrees with both images at the convergence distance.

DynamicResolution on a StereoCamera: each eye's controller consumes the combined GPU
interval of both eyes, because the eyes share the camera's timing `viewId`.

Evidence: `src/__tests__/stereo-camera.unit.test.ts` compares the projection with a
transcription of Three.js `StereoCamera.update`;
`../runtime/src/__tests__/stereo.fixture.ts` (Dawn and Browser, World and publication)
measures near/convergence/far disparity against the analytic value, falsifies with zero
separation and swapped eyes, inspects per-eye viewports and view uniforms in the RHI
tape and compares live against fresh-device replay pixels.

## Baked lighting identity and staleness

A baked lighting record is keyed by `BakeDataKey`, which is the persistent
`SceneEntityRef` (`sceneSourceKey`, `address`) plus `lod`. `lod` is a level
index, or `'shared'` for the LOD0 lightmap that all levels sample. Runtime-spawned
entities have no persistent address and are never baked.

`bakeFingerprint(input)` is a SHA-256 hex digest over mesh content (including
the lightmap UVs), the world transform, the diffuse and emissive material hash,
the baked light hashes (order-insensitive), the bake settings hash, and the
engine algorithm version. `resolveBakeData(records, current)` re-derives these
inputs and keeps only records whose fingerprint matches. A mismatched record,
or one whose inputs can no longer be derived, is dropped, and its entity is lit
in realtime. Stale data is never sampled. Dropped records are reported once
per scene as one `bake-data-stale` diagnostic that lists every stale key.

Material injections cover `shadow`, `ibl`, and `transmission`. The name
`lightmap` is reserved for this baked data.

## Reverse-Z depth

All camera, shadow and capture projections use WebGPU `[0,1]` Reverse-Z: near
is `1`, far and clear are `0`. Scene depth uses `depth32float-stencil8`; shadow
maps use `depth32float`. Device creation requires `depth32float-stencil8`, and
reports the existing structured device error if the capability is unavailable.

| Boundary | Contract |
| --- | --- |
| Material `depthCompare` | Remains a forward-distance comparison; pipeline creation reverses ordered comparisons once. |
| Material depth bias | Positive still pushes away; pipeline creation negates the native constant, slope and clamp. |
| Raw RHI/custom WGSL | Uses native Reverse-Z: clear `0`, nearer comparison `greater` or `greater-equal`. |
| Depth reconstruction | Perspective distance is `near / (depth + (1-depth) * near/far)`; orthographic distance is `far - depth * (far-near)`. |
| Empty and MSAA depth | Empty is exactly `0`; the nearest covered sample is the maximum raw depth. |
| SSR hierarchy | Seeds from maximum covered raw depth, then stores positive view distance for existing metre-based traversal. |
| RHI Debug | Captures native state and derives required floating-depth/stencil capability from replay descriptors. |

Custom shaders must preserve small positive depths; calculating `1 - forwardDepth`
after float32 storage loses the precision this convention provides. World-position
float precision remains independent. The Browser/Dawn fixture runs 60 production
frames with two surfaces 100 km away and 1 m apart, reads native depth, replays
on a fresh device, and falsifies the recorded clear value.

### Empty instance presentation

Zero-count `Instances` and `SpriteInstances` holders contribute no display work
and do not gate startup material residency or presented-submesh coverage. Changing
the count back to a positive value restores the ordinary presentation checks.

### Opaque ray reference foundation (experimental internal surface)

The ray tracing continuation report preserves the implementation, failed acceptance evidence and reproduction commands for PR #3561. Its design index routes the research documents. The takeover checkpoint retains the final-head native captures; the [delivery relay](https://github.com/ForgeAX/forgeax-engine/pull/3561#issuecomment-5959950959) records the subsequent merge and remaining evidence requests.

`@forgeax/engine-render/internal` exports `buildRayReferenceScene`,
`createRayReferenceQuery`, `packReferenceRays`, and `traceReferenceRay`. This opt-in
correctness path is not installed in `Renderer` and does not imply a public
hardware ray-tracing RHI. The caller supplies indexed mesh instances, a shader
factory, the published query kernel, a device, and ray batches; the caller owns
command submission. Query and transport import the same build-owned traversal
module; runtime never assembles its source. The query entry is `queryTriangles`.

| Contract | Initial envelope |
|:--|:--|
| Scene | At most Portable: 1,024 instances / 327,680 triangles (zero-area primitives retain identity with mask zero); one geometry and material per instance; stable u32 instance, geometry, primitive and material IDs |
| Transform | Finite nonsingular affine column-major mat4; snapshot bakes vertices to world-space f32, including mirrored winding |
| Query | 1–65,536 finite nonzero rays, u8 masks, nonnegative ordered t interval; direction need not be normalized, so t is a ray parameter |
| Result | Closest triangle, original identities, t, barycentrics of vertices 1/2, front face; miss has all IDs `0xffffffff` and t `-1`; instance ID reserves that sentinel |
| Lifetime | Snapshot owns its arrays; query copies data into device-owned buffers. Replace the batch after scene changes; dispose only after submitted work completes. No retained-scene revision/cache is invented here |
| Algorithms | Portable binned-SAH BVH with ordered stack traversal (any-hit early exit for shadow/visibility) and triangle intersection; independent f64 plane/Gram-matrix CPU oracle; native wgpu re-executes the same world-space input using BLAS/TLAS |

The native query-only carrier retains its separate 65,536-triangle limit.

The named `ray-reference.*` storage buffers are ordinary RHI resources captured
in one v7 `.rhitape`. `rhi-debug.inspectBufferRecords` interprets mixed u32/f32
records at a selected `workIndex`; [the reproduction guide](../../scripts/raytracing/README.md)
provides record layouts and native comparison commands.

> [!IMPORTANT]
> This is a bounded reference profile, not production Lumen or a PT integrator.
> Exact edge/coincident tie identity, watertight intersection at extreme scales,
> alpha filtering, material evaluation, deformation, SDF, and GI are not qualified.
> A full snapshot rebuild deliberately precedes incremental scene integration.

### Shared-material path reference (experimental internal surface)

`buildRaySurfaceScene` and `createRayPathTracer` extend the opaque reference with
indexed UV0–7, linear vertex color, shared Standard Surface evaluation and a
bounded wavefront path integrator. They are opt-in internal APIs; the ordinary
Renderer allocates no PT resources. Supply build-cooked WGSL and the resolved
MaterialAsset snapshot, then encode `recordSample` and submit through the caller's
RHI device. `reset(encoder)` clears accumulation in command order. Replace the
batch after camera, geometry, light, texture or material edits; dispose after
submitted work completes. Texture views/samplers are borrowed.

Direct recording and RenderGraph recording derive the same compatible compute
batches once when the tracer is constructed. Every dispatch remains in its
original order; storage-to-indirect and uniform usage conflicts start a new
pass. This avoids one native compute encoder per dispatch in deep MASK paths
without changing samples, materials, coverage rounds or bounce count.
The offline irradiance bake submits one complete path sample at a time and awaits
its completion before the next sample. A smaller pass roster alone does not make
a large multi-sample native command reliable; the full Sponza reference retains
that negative control. Submission cadence never reduces the sampling budget.

`settings.receiver` selects the first-surface response: `'full'` (default)
evaluates the complete BSDF; `'diffuse'` replaces it with the raster diffuse-GI
composite term (`standardDiffuseWeight · albedo · AO` as a Lambert lobe), so a
reference indirect estimate is directly comparable with the diffuse GI lane. The
full receiver also counts receiver specular reflections of sky and walls, which
the diffuse lane never composites (Sponza: 0.67x vs 1.05x lane/reference).

`addSampleToGraph(graph, { label, buffers, textures, reset })` installs that same
sample sequence as named graph-owned compute passes and returns its accumulation
`GraphBuffer`. Only the optional reset is a copy pass. Supply the existing
producer graph handles for every borrowed ray buffer and material texture view;
missing inputs fail admission. Owned buffers are imported from their actual
allocation descriptors. Bound kernel resources have conservative accesses;
RHI Debug provides shader-entry and per-dispatch detail. Execution checks that
resolved handles still match the frozen bind groups and preserves a structured
cause when a buffer or texture generation changes. Retire the compiled graph
before disposing its transport. This primitive does not install GI in the
ordinary Renderer or implement retained scene replacement.

| Contract | Current reference profile |
|:--|:--|
| Materials | At most 32 rigid opaque or MASK Standard materials; separate geometric/vertex/shading normals, authored tangent-space normal maps; 2D textures with explicit conservative ray-cone LOD. Same asset/schema/Surface as raster; no RT-authored material export |
| Initial source | Exactly one `settings.camera`, CPU `settings.rays`, or borrowed GPU `settings.rayBuffer`. CPU rays are snapshotted. GPU input contains `width * height` 80-byte PathState rows and stays owned by its producer; encode producer work before each sample and retire the tracer before its source. Both external routes carry unit directions, cone footprints and activity, then reuse the same coverage/material/light transport. The GPU producer owns row validity; RHI owns handle/range validation |
| Integration | Additive Standard Lambert/GGX, full cosine/GGX-NDF mixture PDF including null events, analytic directional/point/spot visibility, uniform environment NEE/BSDF MIS, BSDF-only emissive hits, roulette after bounce 3 |
| Bounds | 1–262,144 rays per batch, 1–8 surface bounces, at most 32 analytic lights; existing scene bounds remain. Finite trace distance and scale-relative origin offset are explicit reference approximations |
| Output | Per-pixel raw HDR mean, count, Welford M2, error flag; last-sample primary albedo, normal/depth and instance/geometry/primitive/material IDs |
| Refusals | Blending, stochastic alpha, bump maps, physical layers, area lights and spot modifiers; missing material, required normal/tangent frame, UV or texture binding; changed cooked contract. GPU Surface admission flags nonfinite/unsupported outputs and excludes those samples |

The internal `raytracing/raster-source` producer records cosine-weighted diffuse
receivers from single-sample Standard depth/normal/identity attachments.
Use that frame's View and the exact 64-byte row range, excluding spare capacity.
The caller owns resources, ordering and submission; no readback supplies rays.
Unit-Lambert throughput produces receiver-independent `D = E/pi`; apply the
receiver material response once in the later composite, after any D filtering.
Albedo is not a ray-generator input, so black/metal receivers still have defined
incident D. Geometric-hemisphere null events and invalid-input rejection survive
the common transport. `PathState.state.w` records the producer
reason for inspection. The ordinary Renderer reference lane installs this producer;
[diagnostic reproduction](../../scripts/raytracing/README.md#gpu-raster-receiver-diagnostics)
retains real raster inputs, deliberate faults, raw bytes and fresh-device replay.

The published `forgeax_ray::diffuse_composite` consumes the matching raw D and
Standard G-buffer in a caller-owned linear HDR pass. `createRayDiffuseComposite`
uses additive RGB blending and preserves destination alpha. Its receiver weight
is shared with Standard environment lighting; material AO applies only to the
indirect contribution. Missing/error samples and mismatched extents add no light
and retain their producer diagnostics. This record-only consumer does not itself
install Renderer GI or introduce a second submission.

`raytracing/scene-projection` derives a frozen query scene from complete retained
RenderScene slots and their World/resource scopes. Draw ranges, base vertices,
instance transforms and the matching surface-row identities stay together;
material handles are scoped by World. Offscreen contributors remain present,
and absent geometry is rejected instead of becoming a miss. The existing reference bounds apply.
The ordinary Renderer retains this CPU projection through `RaySceneProjection`.
The existing `RowProjection` change evidence selects dirty rows; unchanged layouts
and primitive identities patch only those world-space triangle/attribute rows and
refit their BVH leaves and ancestors. Every candidate row is validated before any
accepted buffer changes. Membership, primitive-count, material-snapshot or surface
address changes retain the complete cold builder; a failed projection discards
derived cursors so the next preparation recovers from source.

> [!NOTE]
> Stable-shape edits retain transport buffers, pipelines and current texture
> leases, upload changed triangle/attribute rows and refitted nodes, and publish a
> new frame generation. Stale graph commits are fenced; diffuse and reflection
> histories restart at the new content. Changed device/profile/light inputs,
> stale texture leases and cold projection changes keep the complete preparation
> path. Shared Mesh-local BVHs, an instance-level top structure and local
> membership/material changes remain work. Repeated motion can also reduce the
> quality of the fixed SAH topology. These CPU refits and bounded uploads are not
> evidence of native/GPU acceleration-structure updates.

`raytracing/scene-field-projection.projectSceneFields` is a separate CPU-only
projection of those complete slots into whole-Mesh SDF instances. It preserves
Mesh local units and composes `world * instance`; every visible-by-author slot
contributes all instances, including offscreen sources. Multiple sections never
duplicate a field. GPU draw availability does not decide membership; present
draw ranges only check consistency with the actual Mesh sections.

| Boundary | Contract |
|:--|:--|
| Admission | All actual Mesh sections and their effective native Standard materials qualify together. Transparent/stochastic alpha, custom Surface, local clipping, displacement, deformation, LOD and shear are refused. Missing fields or unsupported contributors reject the complete result. |
| Budget | Caller supplies `maxInstances` (1–1,024) and `maxFieldBytes`. Each unique field's CPU brick table and values count once, before copying; no contributors are truncated. |
| Snapshot | Instances share one owned copy per actual field payload. Policy, artifact Integrity/Codec, transforms and coverage facts are copied; source Mesh/field/material/scope references remain identity witnesses for later caller fences. No geometry key substitutes for artifact identity, and this consumer does not rehash or recook admitted data. |
| Material proof | Ordinary World cooked/inherited materials and native receiver materials use existing owner provenance. A cooked receiver lacking the payload-to-native-material projection is explicitly unsupported even when shader artifacts arrived. `alphaCoverageOmitted` marks native MASK's geometry-only approximation; it grants no alpha visibility or Card/radiance qualification. |

Runtime vertex content removes the stale field and fails admission until a valid
base attachment is restored. This block installs no Renderer/GPU work, cache,
frame publication or GI. Camera clipping and submission-time source fences
remain the later frame caller's responsibility. A local Sponza CPU diagnostic
(103 sections, three instances) measured 26–49 ms per complete projection,
median 28 ms across ten samples. This is not a real-time frame budget. A future
caller must reuse existing retained-scene/content change evidence to rebuild
field snapshots and qualification only for relevant source changes, without
introducing another cache owner or validating and copying everything each frame.

Material extraction carries one optional `materialSurfacePrograms` mapping in
`MaterialSnapshot`. `ray-hit` selects `{ programKey, evaluateCoverage }`, while
`card-capture` selects `{ programKey }`; Card geometry coverage does not consume
the ray coverage flag. Both follow the accepted payload's publication through
World value edits and newer Catalog publications. RenderPublication forwards all
selected immutable artifacts through its existing program channel. An absent
context leaves the published raster and other derivative usable; its consumer
must report the missing context. Canonical Standard publishes both derivatives;
custom Surface qualification can publish ray alone. This product route does not
schedule native Card capture or allocate an atlas.
The GPU publication regression packs that submitted snapshot with the shared
material-row function, evaluates the published Surface entry, and replays every
parameter/output generation after the original resources retire.
`createSurfaceMaterialBindings` consumes that linear snapshot and reflected schema;
its caller resolves named textures to borrowed views/samplers. Reference material
inputs lower to the same binding path. Failed preparation releases its owned uniform
buffer; successful callers retire it after consuming work. The Renderer reference
lane supplies this lifecycle for its accepted snapshot.

`createSubmittedRayPathTracer` prepares the same frozen transport from accepted
snapshots and their immutable ShaderRegistry entries. Its required `generationFence`
uses the existing Renderer candidate-owner generation: check it before allocating
and after asynchronous preparation. A changed owner returns `ray-reference-stale`
and destroys candidate buffers without publication. The caller releases borrowed
texture leases and retries current inputs; the frame transaction must check the
same owner again before submission. This preparation fence does not implement
ordinary Renderer scheduling. The caller supplies dense material IDs and resolves
texture slots from its accepted resource scope; no author asset is reconstructed
or queried by GUID. Value edits recheck finite
inputs and unsupported alpha hash. Custom Surface coverage remains evaluated
even at zero Standard alpha cutoff. Culling, normal-frame/UV admission, material
binding, query, shading, accumulation and graph resource accesses share the
reference transport core. The publication regression checks every submitted
parameter row, Surface output and accumulated radiance through fresh-device
replay. The Renderer reference lane owns scheduling, texture leases and generation
replacement; standalone callers retain those responsibilities.

`prepareSurfaceMaterialTextures` consumes the selected artifact's parameter schema
and resolves the snapshot's static texture and sampler handles through its accepted resource scope and the existing `GpuResidencyCache`.
It returns `textures`, `track(completed)` and `release()`. The existing residency
lease keeps each concrete texture alive across async preparation, cache replacement
and tracked GPU submissions. Call `track` before `release`; release on cancellation,
replacement or disposal, and await its completion before retiring the device.
Failed preparation releases any partial leases. Eviction skips retained allocations;
replacement publishes a new entry immediately and retires the old allocation after
its last lease and GPU use end. Device teardown remains the final authority.
Missing authored resources and unqualified dynamic sources fail before tracing;
asset/residency errors are preserved. The GPU fixture replaces residency during
async shader preparation, exercises eviction and partial failure, toggles MASK,
and compares fresh-device replay after texture retirement. The Renderer lane also
checks this generation at its shared submission barrier.

### Ordinary Renderer raster probe placement

`renderer.setProfile({ ...profile, renderPath: 'deferred', probePlacement: { seeds: [
{ id: 1, generation: 1, position: [0, 0, -3], cellSize: 2, traced: true }
] } })` enables the existing 64-lane raster placement primitive and derives
`visibleSurface: true`. Omission performs no placement allocation or work.

> [!IMPORTANT]
> Seeds alone produce offsets and placement status. `traced` is caller-supplied
> eligibility. The optional `global` settings append fresh candidate rays, frozen-region
> Global SDF queries and origin/support diagnostics. Both modes preserve direct
> lighting and final color; neither gathers radiance or provides GI lighting.

| Boundary | Contract |
|:--|:--|
| Inputs | 1..4096 seeds, unique nonzero u32 IDs and generations, finite positions, cell size strictly between 1e-20 and 1e20; actual native Standard GBuffer, current View and the same 64-byte visible-surface rows used by raster |
| Admission | One perspective display view, rigid native Standard rows proven by the matching accepted material publication or native built-in source passes, with the built-in Standard Surface; multiple enabled CameraViews, Cube/reflection/auxiliary and scene-input capture views are rejected |
| State | RenderSystem owns accepted/candidate storage; each attempted graph execution resolves its current A/B roles; only successfully encoded, submitted and current work publishes |
| Reset | Seed identity/generation/geometry or camera identity changes stage a fresh zero-offset pair; failed replacements preserve published history. Extent/graph changes invalidate old attempts and retain offsets. Disable and device recovery retire the owner |
| Retirement | Physical queue completion is tracked before publication callbacks or generation rejection can retire storage; all allocations wait for their last submission |
| Diagnostics | `renderer.inspect().probePlacement` exposes preparation state, accepted generation, submitted frame count and requested seed count; `ready` requires the current pair to have published. RHI Debug sees `probe-placement.update` and native offsets/status buffers |

### Ordinary Renderer Global probe diagnostics

`probePlacement: { seeds, global: { grid, maxInstances, maxFieldBytes,
rayResolution, tMax, maxSteps?, minStepFactor?, cards? } }` adds one bounded diagnostic
chain to the same Renderer transaction:

```mermaid
flowchart LR
  F[Complete retained fields] --> C[One frozen Global region]
  G[Actual Standard GBuffer] --> P[Raster candidate]
  P --> E[Fresh rays]
  C --> Q[Global SDF query]
  E --> Q
  Q --> D[Raw origin and support diagnostics]
  P --> D
```

| Boundary | Contract |
|:--|:--|
| Region | `grid.maxDistance` bounds composition influence; `tMax` bounds each ray. No clipmaps or radiance gather. Rigid native Standard meshes need complete retained distance fields, including offscreen geometry; unsupported source content rejects the whole region |
| Reuse | Retained content plus mesh/field/material/publication identities key region preparation. Time/camera updates alone do not rebuild it. An explicit `setProfile` installs a new pipeline epoch and re-prepares the retained region. Producer-owned payload or field replacement invalidates it; arbitrary in-place array edits are not a publication contract |
| Freshness | Extracted World lease versions or the receiver's accepted revision fence each attempt. A mutation after extraction cannot bless stale geometry merely by capturing a newer lease before preparation |
| Publication | Placement, optional composition, emission, query and diagnostics must all encode, submit and remain current. Failed replacement preserves the accepted region; physically submitted allocations retire only after completion, even if publication rejects |
| Inspection | `renderer.inspect().probePlacement.global` reports source revision/count, voxel count, composition builds and physical composition state. RHI Debug exposes each pass and exact borrowed ranges |
| Output | Each 96-byte support row stores origin/raw distance; coverage/spacing/spacing-quarter/clearance; identity/emission; sample availability/safe-region flag; six separate query counts, masked count and unknown count. Unavailable zero distance is not a usable sample. Clearance is sampled SWRT evidence, never solid-exterior truth |

The same candidate GraphBuffer feeds emission and diagnostics. The query and
origin sampling share one WGSL sampling rule. Regression evidence includes
raster-first writers, cold/retained/reset frames, exact live/replay buffer equality
after device destruction, publication failures and unchanged direct HDR.

### Native Card support for Global probe hits

Card direct-light visibility shares the world traversal's `worldSurfaceOrigin` policy. Ray Query uses exact receiver precision rather than the field voxel clearance, preserving nearby blockers; Global SDF keeps its authored field bias within a single receiver volume. When the offset segment enters another instance bound or crosses overlapping bounds, it uses the shorter precision offset to preserve nearby occluders. Point-light endpoint clearance derives from the actual origin displacement. Both ordinary probe lanes consume this same Card producer.

Global SDF Card radiance admits an associated instance only when the traced ray
enters its retained local mesh bounds within `[tMin, tMax]`. The inverse instance
transform preserves rotated and nonuniformly scaled bounds, including parallel
rays. Conservative field expansion may occlude space outside a silhouette; it
cannot assign that space the radiance of an instance the ray never enters. Such
rejected candidates also cannot retain history as a pending Card. Ray Query
already supplies the exact intersected instance. This necessary bounds test
retains the remaining sampled-field, Card and probe approximation limits.
If an expanded Global SDF hit's finite ray misses every active mesh bound in the
retained scene roster, world traversal reports a miss so environment transport
is not replaced by black. A different intersected bound, unavailable field,
negative start or exhausted query does not establish that exclusion. Thin-wall
retrace and Card admission consume the same actual shifted ray.
The retained instance/bounds rows are the complete population used for Global
SDF composition, including instances without resident Cards; a nonempty field
paired with an empty or partial population is not a valid world-trace input.

Set `global.cards: { resolution, maxCaptureBytes, budget }` to append unlit material
capture, bounded object association, Card sampling and support diagnostics. Resolution
is 8..512; the complete capture budget is positive and at most 256 MiB; `budget` is the
positive number of atlas tiles captured per frame. The setting is opt-in and leaves
scene color unchanged.

| Boundary | Contract |
|:--|:--|
| Sources | The complete retained whole-Mesh roster supplies cooked `cardLayout`, original triangle sections, actual material slots, UV/normal/tangent attributes and every instance transform, including offscreen contributors. Missing layouts or accepted `materialSurfacePrograms['card-capture']` reject region preparation |
| Material | The accepted Card artifact schema and linear `MaterialSnapshot` feed the same capture preparation and draw loop as the reference path. Static 2D texture and authored sampler payloads must remain current. Dynamic Canvas/video/target textures, unsupported shading and mismatched geometry/sidedness fail admission |
| Capture | Four rgba16float material attachments, depth32float and an independent r32uint original-Mesh primitive plane. The integer phase rebuilds only the selected tiles' depth with the same invariant vertex, coverage and draw order; both phases share one submission before publication. Complete texture accounting is 40 bytes/texel plus owned buffers, within the unchanged byte budget. Actual section draws and local clear quads across both phases share the 65536 draw ceiling; `budget` still counts complete logical tiles. Graph declares the borrowed geometry/material resources. Cold generated texture mips remain graph raster writers |
| Progress | The atlas is captured progressively by the same `CardCaptureScheduler` the irradiance field uses: the first frame clears the atlas and captures tiles `[0, budget)`, later frames load it and capture the next slice. Probes publish every frame; tiles not yet captured stay cleared (no support). `inspect().probePlacement.global.cards.captured` turns true once every tile is submitted |
| Reuse | A retained region reuses its physically captured atlas. Mesh, publication, material, texture or sampler payload replacement invalidates its source fence. Capture keys include geometry/pose, attribute content, accepted program/values/UVs and residency/sampler facts |
| Transaction | Capture, selection, sampling and support must all encode, physically submit and remain current before the candidate publishes. Failed finish/submit, source mutation and missing writers preserve accepted state; old atlases and texture leases wait for their last GPU use |
| Tooling | Graph names include `probe-card.capture`, `probe-card.capture-identity`, optional `probe-card.material.*.mip-*`, selection, sampling and support. `vs_card` feeds both `fs_card` and `fs_card_identity`. Identity is paired with the selected tile's instance, never stored in f16; `0xffffffff` remains unavailable for clear, unsupported or alpha-proxy texels. Card context v4 requires recooking older v3 publications. Integer identity alone does not certify contact or physical visibility |

Selection and sampling borrow the original Global hit buffers and retained field
inputs. The final 32-byte per-ray support record stores
`[kind, originalQueryStatus, candidateFlags, mappedCandidateMask]` followed by
`[hitT, TMin, TMax, firstSampleDistance]`. Masked rays stay masked; negative-start
and hits at/before TMin stay blocked; other hits require a mapped sample and no
association refusal flags. Unmapped opaque hits remain unsupported, true misses
remain environment-eligible, and budget/missing/outside outcomes remain unresolved.
Support does not inspect RGB: a valid black Surface is supported. This stage
neither evaluates environment radiance nor lights the Surface Cache.

### Rays from current probe candidates

`render/internal.createProbeRayRecorder(device, module)` records `PROBE_RAYS_WGSL`
into a caller-owned compute pass. It borrows exact 32-byte probe/current-candidate
rows, a 16-byte settings range (`tMax`, three reserved zeros), 48-byte ray output
rows and 16-byte emission diagnostics. It reads no accepted-history buffer and
owns no allocation, submission or Renderer publication.

Each probe emits a fixed row-major square of texel-center directions using the
Clarberg equal-area sphere mapping also used by UE Lumen. Resolution is 1..256;
`probeCount * resolution²` must fit 65,536 rays. Origins are base plus this attempt's
candidate offset, with zero TMin and mask 255. Reserved mask words stay zero.

Invalid identity, generation or numerical input and untraced eligibility overwrite
the whole probe interval with safe mask-zero rays. Diagnostics retain ID, generation,
emission status and count; these lanes must not be interpreted as traced misses.
No Global-field clearance or inside/coverage test prefilters rays: downstream query
keeps `negativeStart`, `missingField`, `outsideRegion` and step-budget results distinct.

The caller must order placement before emission and emission before query, using
the same candidate graph resource. The standalone recorder and its real GPU replay
tests do not yet connect this chain to ordinary Renderer or produce indirect light.

### Ordinary Renderer diffuse GI reference lane

Opt in through `renderer.setProfile({ ...profile, renderPath: 'deferred',
ibl: false, diffuseGi: { gather: 'exact', maxBounces: 1, maxDistance: 100,
environment: [0.25, 0.3, 0.4], seed: 47 } })`. Deferred PBR is required;
`visibleSurface` is derived on. Omit `diffuseGi` to disable and retire its resources.
This is an exact compute-query reference, not Lumen gather or a qualified hardware
Ray Query implementation. Its explicit constant environment does not consume or
replace Skylight/probe lighting. IBL must stay disabled to avoid double counting.

| Boundary | Contract |
|:--|:--|
| Inputs | Complete retained rigid scene and accepted material publication/texture residency; current view supplies G-buffer, surface identities and View uniform |
| Per frame | One cosine sample per internal texel, reset raw D, shared receiver response, additive RGB to existing direct/emissive HDR; destination alpha preserved |
| Lifetime | Preparation keyed by scene/material/resource/device/profile/extents; async and pre-submit fences reject stale content; failed submits do not advance sample count; old buffers/textures wait for GPU completion |
| Limits | 1..262144 internal texels; 1..8 bounces; positive finite f32 distance; nonnegative linear RGB; u32 seed; existing rigid/material/MASK/scene bounds apply |
| Diagnostics | `renderer.inspect().diffuseGi`: preparation state, generation, submitted frame count, pixel count and structured producer error; RHI Debug sees generate/transport/composite work and exact inputs |

The optional `diffuseGi.reconstruction` selects `spatial`, `temporal` or `combined`;
omission preserves raw output. Reconstruction consumes linear receiver-independent
D and existing visible-surface/motion/View inputs. Per-tap stable identity, normal,
plane and previous-view depth admission precedes bilinear weight normalization.
The temporal result alone enters next-frame history; spatial output is display-only.
Effective history weight (bounded to 16) never changes raw ray counts or errors.
Current invalid transport remains invalid and supplies no filter support.
Valid zero estimates participate normally. Static history is not clamped to a
noisy current neighborhood; known lighting/content changes reset its generation.

Reconstruction owns two 96-byte-per-texel histories, a 16-byte signal, 16-byte
diagnostics and one 48-byte uniform. The existing accepted-sample counter selects
ping-pong allocations. Content replacement, view/projection changes, cuts and
recovery reset history; only accepted submission publishes reuse/reset inspection.
RHI Debug reads raw/temporal/spatial values, moments, weights and rejection bits at
their actual work indices. This is a minimal pixel reconstruction reference, not
Screen Probe filtering or a claim of UE denoiser parity; quality and hardware cost
qualification remain in the iteration report.

A pending or failed preparation submits the normal direct frame without GI and exposes its state;
missing scene representation never becomes sky radiance. Runtime source textures,
shape deformation and LOD changes require their separately qualified representation.
A preparation rebuilds the frozen query scene; it is not a performance guarantee
for full-resolution production content. The [ordinary-frame tests and diagnostic
commands](../../scripts/raytracing/README.md#ordinary-renderer-diffuse-gi) distinguish
software GPU checks, actual hardware measurements and remaining limits.

### Irradiance-field diffuse GI (Lumen-Lite)

`diffuseGi.gather` is a closed union: `'exact'` (the reference lane above),
`'irradiance-field'`, the production lane, `'screen-probe'` and `'baked'` (a cooked volume, see
[Baked irradiance volume](#baked-irradiance-volume-build-time-light-bake)). Both feed the same additive
`fs_ray_diffuse_reconstructed` composite (`D * albedo * ao`, D = E/π), so the two lanes
never double count and never coexist.

```ts
renderer.setProfile({ ...profile, renderPath: 'deferred', ibl: false, diffuseGi: {
  gather: 'irradiance-field', maxDistance: 100, environment: [0.25, 0.3, 0.4],
  field: {
    region: { grid: { origin, dimensions, spacing, maxDistance, coverageDistance },
              maxInstances: 64, maxFieldBytes: 16 << 20 },
    probeSpacing: 1, raysPerProbe: 64, probeBudget: 64, hysteresis: 0.9,
    cards: { resolution: 32, maxCaptureBytes: 8 << 20, budget: 64 },
    resolution: 'half', radiosity: true,
  } } });
```

Meshes need the cooked distance field and Card layout (`MeshAsset.distanceField`,
`cardLayout`); the region and Cards reuse the probe-placement Global SDF owner.

| Graph pass (label) | Work |
|:--|:--|
| `irradiance-field.compose` | Global SDF composition: the whole grid once per generation, then only the voxel box an in-place edit touches |
| `irradiance-field.visibility` | Derive an `rg32float` 3D sampling texture from the composed distance/status buffer before live-field consumers; runs after each composition, including edits and failed-submit recovery |
| `irradiance-field.card.*` | Progressive Card atlas capture (albedo, normals, emission, validity, depth): up to `cards.budget` tiles per accepted frame into the retained atlas; material mips are built once on the first slice |
| `irradiance-field.card-surface` | Stale Card tiles only (a capture slice, or every tile after a light change or edit): texel world position plus world-traversal shadow mask for up to 32 lights. Skipped while captures, lights and scene are unchanged |
| `irradiance-field.card-lighting` | `albedo/π · Σ visible lights + emission` per texel, on the same frames as `card-surface` |
| `irradiance-field.place-probes` | Expands the scheduled probe list (exposed clipmap slabs, edit sweeps, per-level round-robin) into one trace origin per entry: lattice point plus the probe's relocation offset (zero for a FRESH clipmap slot). A separate pass keeps the trace kernel within WebGPU's 8 storage buffers per stage |
| `irradiance-field.trace-probes` | Traces `raysPerProbe` rotated spherical-Fibonacci rays from each placed origin through the world traversal; hits read Card radiance, misses read `environment`, backfaces record distance only, and a Global SDF negative start records its escape displacement (distance × gradient). The Global SDF trace's self-hit expansion shrinks with the start distance, so an origin closer than one SDF voxel to a surface steps through a sub-voxel wall behind it; a ray into that surface whose hit lies beyond the planar estimate plus one voxel (or misses) is retraced once from one voxel off the surface along the SDF gradient, with its distance referred back to the probe |
| `irradiance-field.update-probes` | `updateProbes`: one 8-thread workgroup per probe, each thread owning 8 texels, splats rays branch-free into the 8x8 octahedral radiance level (hysteresis authority) and distance moments; relocation and classification (see Probe placement). `deriveProbes` (same pass, same thread layout): the solid-angle-weighted cosine convolution of that radiance into the irradiance level, and the 4x4 radiance prefilter |
| `irradiance-field.radiosity` | Card texels add `albedo · field(n)` (one more bounce per frame) over the frame's tile range, one invocation per texel. With static lights and scene it re-gathers `1 / irradianceFieldRadiosityPeriod(plan)` of the tiles per frame (UE Lumen's radiosity fraction): 4, shortened so every tile re-gathers at least once per probe sweep; for four probe sweeps after any Card relight (capture, light change or edit) it re-gathers every budgeted tile, so multi-bounce light settles at full rate and a removed source leaves no ghost. Sharing one field sample across a 2x2 texel block was rejected: coplanar floor texels on both sides of a thin divider share the sample and leak light (hello-gi dark room 1.24 → 1.34 of the reference) |
| `irradiance-field.gather` / `.upsample` | Full or half-resolution field sample per pixel; half uses a depth/normal-aware upsample |
| `irradiance-field.composite` | The shared additive diffuse composite |

| Boundary | Contract |
|:--|:--|
| Lifetime | Generation keyed by device, catalog/material residency, World identities and the profile; a new generation allocates zeroed history (reset), lights and extent never discard the field. Scene content revisions are diffed against the field's owned rows instead (see Dynamic content) |
| Schedule | While capturing, card-surface/lighting/radiosity process exactly the fresh slice; after the last slice every tile is relit once. Afterwards Card direct light is a pure function of unchanged captures, lights and scene, so it is skipped until the next slice, light change or edit relights every tile in one frame, while radiosity keeps rotating over `min(cards.budget, ceil(tiles / period))` tiles per frame (every budgeted tile for four probe sweeps after a relight). Probe, tile, capture and frame offsets advance only after an accepted physical submit; any Card relight (capture, light change or edit) restarts the shared settling counter and blends the next four lattice sweeps with hysteresis `min(hysteresis, h)` for `h` in `IRRADIANCE_FIELD_RELIGHT_SWEEPS` (`[0.25, 0.25, 0.5, 0.5]`), so stale indirect light halves in about one sweep instead of two and reaches 90 % in about four instead of seven; steady-state hysteresis and noise are unchanged; a continuously relit Card keeps restarting the first sweep |
| Probe placement | DDGI-style relocation from the probe's own rays, bounded per update: inside (more than 25 % backface rays) with a Global SDF escape steps out along it plus `clearance`; inside with a measured backface steps through the closest one plus `clearance`; open-space probes keep their lattice point. The offset stays within `limit` per axis of the lattice point (`IRRADIANCE_FIELD_RELOCATION`: clearance 0.25, limit 0.45, restart 0.1 spacings, so a probe never crosses into a neighbor's cell). A move beyond `restart` restarts the probe's history from the new origin. Geometry thinner than a Global SDF voxel has no negative interior, so a probe centered inside it is not detected (Ray Query traversal sees its backfaces) |
| Angular sampling | D, 8x8 radiance, 4x4 prefilter and depth moments share four bilinear taps. Taps outside the interior reflect across octahedral edges, providing seam-continuous filtering without a stored border. Unsupported radiance taps provide neither color nor denominator; supported black taps participate normally. The mapping changes no probe allocation or trace/update budget |
| Validity | `IrradianceFieldProbeState` in meta: `untraced`, `active`, `inside` (still more than 25 % backfaces after relocation reached `limit`) and `relocated` (moved this update; history restarts). Only `active` probes contribute; probes behind the receiver plane never contribute; the side test and Chebyshev visibility (cubed) use the relocated position while trilinear weights stay on the lattice |
| Distance moments | The depth clamp encloses the biased receiver's cell corners including each probe's per-axis relocation: `ceil(sqrt(3) · (1 + limit))` spacings, scaled by the clipmap level. With the current relocation limit it is 3 spacings; a 2-spacing clamp wrongly rejects an open-space far corner. Diffuse and radiance-cache consumers share these moments and geometric weighting, admitting their queried angular support |
| Diagnostics | `renderer.inspect().diffuseGi` (`gather: 'irradiance-field'`): state, generation, submitted frames, pixel count, probe lattice/budget, Card `tiles`/`captured`/`perFrame` plus the last submitted frame's `relit` (direct-lit) and `radiated` tiles, `edits` (`IrradianceFieldEditStats`), `residency` (`resident`/`pending`/`evicted`, only when the scene exceeds the Card ceilings), `share` (this frame's `views`, `probes`, `captureTiles`, `relightTiles`), structured error; with CameraViews each view reports its own field under `inspect().views[i].diffuseGi`; GPU pass timings use the labels above |
| Recovery | Device loss rebuilds the field from zero history; disable retires buffers after submitted work completes |
| Diffuse pipeline demand | Full-resolution fields omit the upsample pipeline. With radiosity off, Card direct light still copies to lit radiance through a closed entry that reads no field; its alpha remains `f32(surface.valid)`, independent of direct-light alpha. Half resolution and radiosity on retain their upsample and feedback paths. These profile changes keep the existing field generation/reset contract |
| Pipeline completion | Field/Screen compute preparation and their composites await advertised RHI async pipeline APIs; backends without them retain the synchronous fallback. Pending pipelines are never graph-ready. A demanded gather pair publishes atomically for its current generation; a failed optional gather stays isolated from Screen's shared probe/Card state and does not retry each frame |
| Optional reflections | The field prepares reflection trace, view and composite pipelines only when requested. They share the field's sample layout and generation fence. Turning reflections off leaves diffuse probe history intact; a pending or failed optional preparation does not replace that history. Reflections publish only after their current-generation pipelines are ready |
| Sizing | Size `probeSpacing` from the region's geometric-mean extent (hello-gi: `cbrt(x·y·z) / 12`), not its longest axis: a longest-axis rule leaves flat rooms and tall atria only a few probe layers thick, which leaks light through thin dividers and under-represents bounce light (Sponza 0.82 → 0.96 of the path-traced indirect). Card texels must stay well below wall thickness plus the surface bias; 16-texel Cards bleed lit texels across a 4 cm divider, 32-texel Cards do not. `cards.maxCaptureBytes` is a ceiling, not an allocation (the tier default is the 256 MiB maximum); above it the field streams Card residency on either world traversal (see Card residency) |

Deliberate deviations from UE5 Lumen: an 8x8 interior octahedral map per probe
without the 1-texel border (bilinear fetch clamps at the edge), a single regular
world lattice instead of screen probes plus clipmapped world probes, linear
hysteresis blending of irradiance instead of UE's perceptual sqrt-space blend, Card
radiosity reads the probe field instead of tracing per-texel hemispheres, and a strict
backface rejection instead of a smooth normal bias weight. Probe relocation and
classification follow DDGI (per-probe offset from its own ray hits) rather than UE's
screen-probe placement, which has no persistent world probes to move. The world radiance
cache shares the probe lattice (and its clipmap) instead of UE's separate
clipmapped radiance-cache probes.

#### Dynamic content

A scene content revision does not rebuild the field. `SceneFieldRows` re-admits only
rows named by retained slot, Mesh, Material and asset evidence. Changed admitted
sources assemble a delta; `diffFieldEdit` compares only those sources against owned
rows, and adoption updates their exact identities without enumerating clean rows.
Identity is World, entity, slot, slot generation and instance generation; geometry
content is scope, mesh handle and asset revision, while material bindings retain
the accepted material resource/handle facts. Shared material values stay in their
existing root owner.

A source remains pending until its edit actually applies: asynchronous Card
preparation cannot discard an earlier move, removal or replacement. Slot reuse
removes the old identities and adds the new generation. Instance totals and unique
field-byte charges update from the same before/after receipt, and detached field
snapshots remain shared per asset version. Unchanged sources neither assemble nor
rebuild the adopted instance index. The SDF exterior proof counts adopted bounds
outside the region and updates only edited rows after its initial cold check.
Cold construction, recovery, unavailable row history and invalid/over-budget input
retain a complete projection; the original ordered validation failures still apply.
The explicit 1024-instance budget bounds admission, independently of incremental
maintenance. `edits.skippedProjections` reports revisions with no admitted change.

| Delta | Field response |
|:--|:--|
| Move of an owned instance | Preflight the complete 144-byte instance, bounds and independent 20-word surface header; invalidate before physical writes and publish ready after Card/adoption/edit-box work. Re-project and recapture **only its tiles**, recompose the old + new voxel box plus `maxDistance + spacing`, relight every tile once, then sweep nearby probes three times with `min(hysteresis, 0.5)` |
| Removal of an owned instance | Preflight its identity and pose, then retain its canonical row as a zero-mask tombstone, disable its surface header and clear its Card projections and tiles. Surviving rows and probe history keep their generation; the old bounds trigger the existing composition, relight and probe edit sweep. A removal keeps the spatial index as a safe superset; a simultaneous move still invalidates it. Row and Mesh addresses remain reserved until a cold rebuild; a later addition still rebuilds |
| Addition (new identity), mesh or distance-field change, LOD | Rebuild before mutation; spare allocation does not qualify the old append layout for the versioned surface pool |
| Material-only change | Require prior Card admission and an unchanged pose (or a matching explicit move), replace its Card draws and per-instance coverage qualification, then recapture. Unavailable coverage remains unknown; it cannot borrow another instance's opaque qualification |
| Flip of handedness, capacity overflow, a texture or scope not yet resident | New generation (reset + progressive full capture) |
| Light change | Never touches Cards or the SDF; every tile relights on the next frame |
| Skinned / morph source (`skin`, `skinPose`, `morph`, morph targets) | Excluded from the field: no SDF, no Cards, so it never occludes or bounces GI; it still receives GI and screen traces. Its animation is a no-op edit. Its deferred draw writes visible-surface row 0 (uncovered) through the skinned `fs_gbuffer_uncovered` entry, so the forced visible-surface target never invalidates its pipeline |

The field reserves spare capacity when it is built: atlas tiles `max(64, cardCount)`
(at most half the capture byte budget, 4096 tiles and an 8192-texel extent), Global SDF
rows `min(1024, maxInstances)`, field words up to `maxFieldBytes / 4` and Card
projection rows for every spare tile. Canonical Mesh regions share one geometry
payload; each instance retains its own transform certificate and coverage header.
The Region owns a copy-on-write current image: at most `16 + 80 * capacity` CPU
header bytes and `144 * capacity` instance bytes, plus row/Map metadata. It does not
retain another complete geometry pool; held cold-pack/current snapshots stay unchanged.
Preparing a new Card program is asynchronous: the edit reports
`'deferred'` and keeps the current field until it is ready. Overflow or a failed
preparation rebuilds before anything is written. Any failure after invalidation,
including adoption or final ready publication, retires the generation and cold-rebuilds.
The Ray Query lane applies admitted moves to its TLAS; membership changes rebuild
the complete field, and a material-only change performs no acceleration work.

Card capture is one progressive scheduler (`CardCaptureScheduler`) shared with the
exact lane: each frame captures at most `cards.budget` tiles, the never-captured
frontier first and then edited tile runs, which clear their slice before recapture.
It advances only once the slice is submitted.

Admitted moves and material edits preserve the probe field; the old lighting fades with fast
hysteresis while the edited Cards are relit. `edits` reports `applied`,
`movedInstances`, `removedInstances`, `addedInstances`, `rematerializedInstances`,
cumulative `recapturedTiles`, `pendingTiles`, `composedVoxels` of the last edit,
`priorityProbes` / `pendingPriorityUpdates` and `skippedProjections`.

#### Camera-following probe clipmap

`field.clipmap: { levels: 1..4, dimensions: [x, y, z] }` replaces the fixed lattice
with nested probe windows centred on the view camera (UE Lumen radiance-cache
clipmaps). Level `l` spaces probes `probeSpacing * 2^l` on a lattice anchored at
`region.origin + region.spacing`; each window snaps to its own spacing.

| Concern | Contract |
|:--|:--|
| Addressing | Toroidal: probe slot = `level * dims³ + (cell mod dims)`. A scroll never moves a still-covered probe; only the newly exposed slabs (at most two per axis) re-trace, flagged FRESH so their history restarts (meta count 1) |
| Schedule | One `ProbeClipmapScheduler` per field writes the per-frame probe list (`probe-list` storage buffer, flags in bits 31 FRESH / 30 FAST): exposed slab heads first, then one edit sweep at `min(hysteresis, 0.5)`, then per-level round-robin. Entries are unique per dispatch; the list advances only on an accepted submit |
| Budget | `probeBudget` is the frame total and splits over levels by `2^-l` (`levelBudgets`, each level at least 1); exposed slabs borrow it first, so a large jump spreads over several frames. Quality tiers own the level count (medium 2, high 3, epic 4) when the scene passes `clipmapDimensions` |
| Sampling | The finest level whose traced box holds the receiver, cross-faded over 2 cells at the box edge to the next coarser level (16 corners, shared by irradiance and radiance-cache lookups). Corners outside the traced (valid) box never contribute, so an untraced slab is invisible until it completes |
| Diagnostics | `inspect().diffuseGi.probes.clipmap`: `levels`, `levelBudgets`, `windows`, `valid` boxes, per-level `scrolls`, cumulative `exposedProbes`, `pendingExposedProbes` |

The Global SDF region and Cards stay fixed while the probes scroll: probes outside
the region trace only `environment`. Without `clipmap` the lattice is the single fixed
region and the output is unchanged.

#### Card residency

A field whose Cards exceed the atlas tiles or `cards.maxCaptureBytes` keeps the
highest-priority instances resident instead of failing. One `CardResidency` owner per
field serves both world traversals: residency writes only the Card lookup rows and the
`settings.z` pending flag that `worldCardRadiance` reads, so a Global SDF hit (instances
associated by distance) and a Ray Query hit (the committed triangle's instance, the only
candidate) shade pending instances identically. Non-resident instances stay in the Global
SDF and the TLAS, so they still occlude:

| Concern | Contract |
|:--|:--|
| Priority | `radius / max(distance, radius)` of the instance's world bounds from the nearest active view focus (every CameraView running a field); ties by ascending Global row, so the resident set is a pure function of the scene and the views |
| Streaming | Up to the frame's capture share of new tiles installs per frame; a resident is evicted only for a candidate that outranks it by `CARD_RESIDENCY_HYSTERESIS` (1.5), at most 8 per frame. Evicted lookup rows invalidate immediately and their buffers retire after the next tracked submission |
| No flicker | Installed rows stay pending until the scheduler covers their tiles with a submitted capture. While anything is pending, a probe ray hitting an instance without captured Cards returns ray status `unlit` (4) on either traversal: it shapes depth moments but adds no radiance, so probes keep their radiance history instead of reading black |
| Diagnostics | `diffuseGi.residency`: `resident`, `pending` (`resident + pending` = every Card instance), cumulative `evicted` |
| Evidence | `renderer-irradiance-field-residency.dawn.test.ts` streams under a byte ceiling on Dawn (Global SDF) and, under `FORGEAX_WEBGPU_NODE=wgpu-native`, on Ray Query; `world_traversal_parity.rs` (`pending_cards_are_unlit_on_ray_query_and_global_sdf`) proves pending hits read unlit on both traversals natively, with a black-without-flag falsifier |
| Limits | An instance whose own Cards exceed the atlas never installs |

#### Multi-view budgets

CameraViews that enable `diffuseGi` share one Renderer budget (`DiffuseGiBudget`).
Each view's field claims the Renderer frame before scheduling; the active roster is
every field that claimed this or the previous frame. `probeBudget`, the Card capture
budget and the Card relight budget each split as `floor(B / N)` per view, the
remainder rotating by frame, never below 1, so the frame total stays `B` (up to one per
view for a tiny budget) and no view starves. Residency ranks against every view's
focus. Each view still owns its field memory (probes, atlas, Global SDF); sharing one
field across views is not implemented.

Probe ray rotations advance with the existing per-probe accepted-update count,
not the Renderer frame number. A reduced budget therefore preserves each probe's
ray sequence instead of sampling a different subsequence. Fresh clipmap cells and
relocated probes restart that count with their lighting history.
The rotation parameters use a base-2/3/5 Halton sequence indexed by that count,
with a stable hashed shift per probe. This spreads early updates across rotation
space and avoids synchronizing neighbouring probes with equal update counts.
Placement carries the derived count beside the origin in one 32-byte transient
record; tracing retains the default eight-storage-buffer limit without another
metadata binding.

The two-room GPU regression records a 480-frame solo baseline first, then measures both
views through the entire permitted sharing deadline: at most 2.5 times the solo
settling frame, or 32 extra frames, whichever is larger. Both use the same solo
steady-energy target with 10% relative tolerance; their independent future means
must also agree within the original absolute tolerance. The test retains the
96-probe/32-Card budget checks and RHI Debug dispatch evidence.

#### Quality tiers

`resolveDiffuseGiTier(tier, scene, caps)` maps the closed ladder
`'low' | 'medium' | 'high' | 'epic'` (`DIFFUSE_GI_TIERS`, `parseDiffuseGiTier`) to the
profile fields a tier owns (`renderPath`, `pbr`, `ibl`, `ssao`, `diffuseGi`); the
caller owns the region framing (`DiffuseGiTierScene`). Budgets are the data in
`DIFFUSE_GI_TIER_BUDGETS`:

| Tier | Lane | Field rays / probes per frame / Card budget / resolution | Screen probes |
|:--|:--|:--|:--|
| `low` | `direct-ibl-ssao` (GI off) | - | - |
| `medium` | `irradiance-field` | 32 / 100 / 128 / half; 2 clipmap levels | - |
| `high` | `screen-probe` | 64 / 100 / 256 / half; 3 clipmap levels | 32 px, 8 × 8 ray slots, 3 filter passes, octahedral irradiance |
| `epic` | `screen-probe` | 128 / 150 / 512 / full; 4 clipmap levels | 16 px, 8 × 8 ray slots, 3 filter passes |

Card radiosity uses spacing / hemisphere resolution / update factor of
`4 / 3 / 128` at Medium, `8 / 3 / 128` at High and `4 / 4 / 64` at Epic.
The scene may supply its authored per-Card capture resolution independently.
The probe update caps follow the corresponding UE 5.8.1 gather settings.
The field uses ForgeaX's fixed Fibonacci ray counts and lattice.

Without compute storage buffers or on the WebGL2 backend a GI tier resolves to
`lane: 'direct-ibl'` with `fallback: { reason, hint }`
(`'compute-unavailable' | 'storage-buffer-unavailable' | 'webgl2-backend'`); capability
absence is data, never an exception. Measured per-tier GPU time is produced by
`apps/hello/gi/scripts/gi-budget.mjs` (see the hello-gi README).

Other consumers sample the field through the WGSL module
`forgeax_ray::irradiance_field_sample`: bind `@group(1)` b0 `IrradianceField` uniform
(256 bytes: origin+spacing, dimensions+count, biases+blend band, levels+per-level
count, then per level the window and traced `[validMin, validMax)` cell boxes), b1
probe block `array<vec4f>`,
b2 moments `array<vec2f>`, b3 probe meta `array<vec4u>` (x update count, y
`IrradianceFieldProbeState`, zw relocation offset divided by the probe level's
spacing, packed as f16 xyz). Decoders multiply by that same level spacing. The
internal meta encoding identity participates in the field generation key: an
encoding change retires the old buffers and allocates zero history. Old words
must never enter a new decoder; a captured tape retains its matching shader
bytes and may still replay its original encoding. Each probe owns one
144-texel (2304-byte) block in b1:

> [!IMPORTANT]
> Live-field utility artifacts enable the private `IRRADIANCE_FIELD_VISIBILITY`
> definition and additionally bind b4 (the existing 48-byte Global SDF grid uniform)
> and b5 (its derived, unfilterable `rg32float` 3D distance/status texture). Every
> positive-weight candidate must pass a bounded receiver-to-relocated-probe segment
> query after the existing bias. Occluded corners contribute exactly zero. Missing
> coverage, an unproven region exit, or exhausted traversal returns `w = -1` for the whole
> query; known corners cannot normalize an incomplete subset into valid cache or
> Screen Probe history. `w = 0` remains absent support and `w = 1` includes resolved
> black. Numeric f32 status avoids subnormal flushing. This projection adds no
> storage-buffer binding and is retired with the field generation. Baked-volume
> artifacts compile the same source without live visibility and keep four bindings;
> their entry points are `gatherBakedField` / `upsampleBakedField`.

Live sampling uses the full stored SDF sample box: distance interpolation needs no
gradient border. Each frame derives `IrradianceField.levels.w` from the adopted
scene's transformed trace bounds, including sources without field data. Only
when all those bounds fit the sample box may a segment clip to that box and treat
its exterior as empty. Moves, adds and removals change the proof through the
existing edit authority; there is no separate coverage history. Missing voxels
inside the box still invalidate the query. Screen Probe reuses the field's sample
bind group directly, so both consumers share the live binding contract.

| Texels | Level | Content |
|:--|:--|:--|
| `[0, 64)` | Irradiance 8x8 | `D = E/π`: the normalized cosine convolution of the written radiance texels, each weighted by its octahedral solid angle (∝ `1/|v|³`); derived every update, never blended |
| `[64, 128)` | Radiance 8x8 | Incident radiance `L`; the only hysteresis-blended level, `w = 1` once a ray wrote the texel |
| `[128, 144)` | Radiance 4x4 | Solid-angle-weighted 2x2 prefilter of the radiance level |

Moments stay 512 bytes and meta 16 bytes per probe (2832 bytes per probe in total,
previously 1552). Two entry points share one geometric weighting rule (trilinear,
normal-side test and Chebyshev visibility cubed at the relocated probe position,
active-state only), admitting only probes with support for the queried angular level:

- `sampleIrradianceField(position, normal, viewDir) -> vec4f`: rgb = D.
- `sampleRadianceCache(position, direction, coneAngle) -> vec4f`: rgb = radiance
  arriving along `direction`, prefiltered to a cone of half-angle `coneAngle` by
  interpolating the 8x8 level (≤ 0.25 rad), the 4x4 level (0.5 rad) and the
  cosine lobe (≥ 1.05 rad; irradiance level, `E/π`). `sampleRadianceCacheAt` adds the
  receiver normal/view for the same receiver-side weights;
  `radianceCacheConeAngle(roughness)` maps GGX roughness to a cone.

Both return w = 0 when no supported probe contributes or the current native
scene still has pending instances. A classified active probe
can still lack lit radiance directions while its non-resident Card hits have
updated depth moments. Bilinear taps exclude `w = 0` color and denominator,
renormalize the supported taps, and retain a physically resolved zero. Angular
interpolation requires every endpoint with positive blend weight to have support;
an endpoint with zero weight needs no data. If the finer neighborhood has no
support for that query, sampling falls back to the supported coarser level rather
than promoting unwritten or stale bytes to radiance. Diffuse and a wide-cone cache
lookup retain identical values and support for the same receiver.

A pending relocation never contributes old-position lighting. When the ordinary
live-field stencil is empty, a normal-clearance alternative may contribute only
after the biased receiver-to-anchor segment is proven clear and all positive
geometric candidates have known classification and angular support. Each accepted
candidate also needs clear receiver-to-probe and anchor-to-probe segments. Known
occlusion excludes a candidate; unavailable transport invalidates the query.
Untraced or pending candidates in the alternative cannot be normalized away.
This path adds no probe trace budget and is absent from baked sampling.

The real-GPU `irradiance-field-sampling.dawn.test.ts` gate uses one retained
fine/coarse buffer set. It checks absent support, coarse fallback, resolved black,
individual angular-level absence, endpoint weights and partially supported taps
at seven cone half-angles, alongside the original convex seam, classification and
relocated-corner controls. These support checks do not establish segment visibility
through geometry or close the separate native wall-leak gate.

Live receiver-to-probe visibility samples the final covered point before
publishing a clear segment, including its distance and availability status.
A march step that crosses the endpoint clamps to it; it cannot infer transport
from the preceding sample. Otherwise a near-surface probe's admission alternates
with receiver position and creates ring artifacts. The real GPU
`irradiance-field-segment.dawn.test.ts` varies 33 receiver positions around one
endpoint, retains clear free-space controls and rejects unavailable endpoint
coverage. The bounded step count and conservative distance expansion remain
the same; the separate wall and whole-scene leak gates still apply.

MASK uses the shared Standard opacity/cutoff rule for primary, secondary and shadow rays.
A bounded 64-candidate `(distance, triangle)` cursor preserves coplanar and close-layer
hits; exhaustion flags an invalid sample. The exact lane resolves those candidates
in `RAY_COVERAGE_ROUNDS` (3) GPU-driven rounds per primary or shadow query, so its
dispatch count is independent of candidate depth: each round gathers the ordered
masked candidates of every pending ray (a cumulative window of 16/32/64) into one
shared pool of `rayCoveragePoolCapacity(pixels)` slots, runs only the masked
Surface programs over the pooled range, and resolves each chain nearest first.
Single-thread producers write the pooled and deferred counts into
`ray-path.dispatch-args`, and later rounds use `dispatchWorkgroupsIndirect`
(direct full-size dispatches when `caps.indirectDrawing` is false). A ray the full
pool turned away retries next round; one still pending after the last round is an
invalid sample counted in the coverage header `overflow` (u32 at byte 12), never an
unoccluded approximation. Exact `kind: 'view'` captures use the
same MASK discard. Material `kind: 'cards'` captures retain valid geometric proxy
texels, including cutout regions, from that same evaluated Surface; their validity
is cache data availability, not exact opacity. SDF geometry retains its separate
signed-solid/two-sided surface policy and does not evaluate MASK opacity.
The shared Surface preserves finite
unit shading normals even across the geometric hemisphere; BSDF direction tests
retain null events instead of rejecting those materials.

Geometric normals own culling, ray offsets and card matching; interpolated vertex
normals/tangents supply the Standard shading basis. The opaque radiance estimator
uses shading cosine and rejects either direction below either hemisphere. Rejected
samples remain null mass, without PDF renormalization. Adjoint/importance transport
and transmission are not qualified.

The existing Standard additive diffuse/specular energy convention is preserved;
this is not a new energy-conserving raster model. No denoiser, emitter NEE,
production retained-scene integration, native AS command consumer or Lumen gather
is delivered by this path reference. Eligible Standard ray programs use ordinary
Pack publication, but Renderer transport-scene preparation remains unfinished. This compute
reference running on a physical GPU is **not hardware Ray Query**.

RHI Debug uses ordinary named buffers in the existing v7 tape. Each sample has
`generate → trace/material(s)/shade per bounce → accumulate` works. Inspect an
explicit workIndex; later bounces overwrite hit/Surface buffers. See the
[reproduction and buffer layouts](../../scripts/raytracing/README.md#shared-material-and-path-reference).

### Baked irradiance volume (build-time light bake)

`diffuseGi: { gather: 'baked', volume: '<guid>', resolution: 'full' | 'half' }` gathers
a cooked `irradiance-volume` Catalog asset through the irradiance-field sampler, and
the frame traces nothing: no Card capture, Global SDF, probe trace or probe update ever
runs. Every receiver, static or dynamic (skinned, moving), samples the same baked
`D = E/π` through the shared `fs_ray_diffuse_reconstructed` composite, so `'baked'`,
`'exact'` and `'irradiance-field'` are mutually exclusive lanes of one closed union. The
equivalent UE feature is the precomputed volumetric lightmap gathered like
`r.Lumen.IrradianceFieldGather`; live-field blending is not part of this lane.

```ts
renderer.setProfile({ ...profile, renderPath: 'deferred', ibl: false,
  diffuseGi: { gather: 'baked', volume: '5b0e7c2a-9d14-4f3b-8a61-2c7e0d9f4b18', resolution: 'half' } });
```

**Bake (build time only).** `createIrradianceVolumeCooker()` (`@forgeax/engine-render/internal`)
is an explicit `NativeCooker` keyed `IRRADIANCE_VOLUME_KIND`. Its input is the exact ray
scene (`buildRaySurfaceScene`), its `RayPathMaterial`s, light snapshots, the probe
lattice and `{ raysPerProbe, samples, maxBounces = 7, seed, environment, maxDistance }`.
`bakeIrradianceVolume` traces each probe's spherical-Fibonacci directions through the
reference path integrator (`samples` converged paths, material face culling, the given
environment), then a two-sided first-hit pass for distance and backface status, and
integrates them on the CPU into the field layout: 8x8 octahedral `D` levels, a cos^16
distance-moment splat clamped at `2·spacing`, and per-probe meta
`[updates, valid, backfaces, traced]` (valid when `backfaces · 4 <= traced`). The
volume owner's render-meta projection preserves these format-1 diagnostic counts
in the asset and supplies validity with zero relocation to sampling, because the
bake traced the fixed lattice. Use
the live field's lattice (`origin = grid.origin + grid.spacing`, `probeSpacing`) so baked
and live lanes sample one grid; bake `maxBounces` equals the reference's bounces after
the receiver's first vertex.

| Boundary | Contract |
|:--|:--|
| Identity | The GUID is caller-owned author identity; every rebake publishes under it (`runTransaction` generation advances), and a failed rebake keeps the last-known-good volume |
| Determinism | Equal inputs give byte-identical `.fxiv` bytes and digest; `irradianceBakeFingerprint` (geometry bytes, material contracts and values, lights, lattice, settings, kernel, format) is the cook's `inputFingerprint` |
| Artifact | One `volume` artifact, media type `IRRADIANCE_VOLUME_MEDIA_TYPE`, format `FXIV` v1 (64 B header, `D` levels, moments, meta); payload `{ artifact, digest, dimensions }`. Corrupt or truncated bytes fail with `irradiance-volume-corrupt` |
| Errors | `IrradianceVolumeErrorCode`: `irradiance-volume-invalid-lattice`, `-invalid-rays`, `-corrupt`; renderer preparation failures surface as `rhi-not-available` with `detail.error.code: 'baked-field-preparation'` |
| Residency | Runtime assembly installs `irradianceVolumeContribution`; the renderer holds the selected typed runtime handle and fixed content, uploads 2832 B per probe (field-stride `D` blocks, moments, meta), and retires them after submitted work. The generation follows device, selected volume content, GUID and resolution |
| Passes | `baked-field.gather`, `baked-field.upsample` (half), `baked-field.composite` |
| Diagnostics | `renderer.inspect().diffuseGi` (`gather: 'baked'`): state, generation, submitted frames, pixel count, `volume` `{ guid, digest, dimensions, probes, bytes }`, structured error |

Measured on hello-gi at 128 px against the 7-bounce, 1024-sample path-traced reference
(lavapipe; bake 128 rays x 256 paths per probe, 7 bounces):

| Scene | Probes | Bake | Artifact | Resident | Baked indirect ratio (relRMSE) | Live field ratio (relRMSE) | Baked GI GPU | Live field GI GPU |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|
| cornell | 2197 | 180 s | 3.25 MiB | 5.9 MiB | 0.998 (0.209) | 1.008 (0.191) | 3.25 ms | 30.9 ms |
| leak | 2496 | 204 s | 3.69 MiB | 6.7 MiB | 1.005 (0.148) | 0.938 (0.231) | 2.12 ms | 35.6 ms |
| leak dark room | | | | | 1.019 | 1.118 | | |
| courtyard | 2527 | 198 s | 3.74 MiB | 6.8 MiB | 1.015 (0.071) | 0.963 (0.099) | 3.37 ms | 34.6 ms |

The baked GI GPU time is the half-resolution gather, upsample and composite only; the
lavapipe figures are relative, not hardware budgets. The [hello-gi smoke](../../apps/hello/gi/README.md#smoke)
gates bake determinism, Catalog-by-GUID loading, the absence of trace passes and the leak
accuracy band.

### Screen-probe diffuse GI

`gather: 'screen-probe'` is the screen-space probe final gather. It places probes on the
G-buffer and traces each probe through the previous frame's lit scene first and
the world second. It feeds the same additive `fs_ray_diffuse_reconstructed`
composite as the other lanes, so it never stacks with them. It consumes the
Renderer's single shared irradiance field (`field`, same contract as
`gather: 'irradiance-field'`) through `forgeax_ray::irradiance_field_sample`;
switching between the two lanes with an identical `field`, `maxDistance` and
`environment` keeps the field generation and its probe history. That field lights the Cards world rays read, and it is the fallback for every
direction and pixel the probes cannot resolve. Deferred PBR, IBL off and
compute are required. WebGL2 reports a structured `screen-probe-preparation`
failure and renders the direct frame.

```ts
diffuseGi: { gather: 'screen-probe', maxDistance: 100, environment, field,
  probes: { downsample: 16, adaptiveFraction: 0.5, importance: 'brdf',
    screenTrace: { maxSteps: 32, thickness: 0.02 }, filterPasses: 2,
    shortRangeAo: 0.5, maxFrames: 10 } }
```

Software canonical receivers currently keep the requested Screen quality configuration but upload `control.steps=0`: an unqualified biased HZB endpoint cannot finish a ray before exact World tracing. All 64 rays and their original World budget remain. Hardware tracing retains its existing Screen shortcut. Restoring qualified software screen radiance requires a canonical endpoint and certified segment; this transition does not qualify that acceleration path.

| Pass (`screen-probe.*`) | Work |
|:--|:--|
| `place-uniform` / `place-adaptive` / `compact-adaptive` | One per-frame jittered probe per `downsample` tile on valid depth; half-tile candidates retain the original plane/normal agreement below 0.25. Per-workgroup counts and a bounded compaction pass assign pixel-order slots, admitting the earliest eligible receivers when the unchanged `adaptiveFraction` capacity is exhausted. GPU scheduling cannot change the admitted set or physical order |
| `generate-rays` | 8×8 world-space octahedron per probe; jitter is keyed by packed receiver pixel and frame, so adaptive allocation order cannot change the receiver's samples. `brdf` retains one ray for every positive-cosine texel, including small contributions from decoded normals, and spends the back-facing capacity on the highest cosine-times-luminance estimate from the covered shared radiance cache within the same 64-ray budget. Missing cache coverage keeps the original cosine rank. Supported black still retains its actual base ray; cached light guides refinement rather than replacing traced radiance |
| `trace-screen` | Closest-depth HZB march on the shared view pyramid; a hit returns the previous frame's lit HDR scene, reprojected through the previous view. A cell is free only when the whole ray segment is in front of its closest depth, and once the ray passes behind a surface the depth buffer proves nothing further: the march stops and rejects a later screen hit. A surface with no depth sample (thinner than a pixel, or edge-on to the view) is invisible to this march, so reuse also requires a fully covered clear segment from the shared live field between normal-biased endpoints. A blocked or unavailable segment leaves the original ray for world tracing |
| `prepare-receivers` | Software Screen reads the actual same-frame visible-surface row and original primitive. The accepted receiver projection transports the independently admitted source tuple, revision and forward matrix in one derived `rgba32uint` texture. The existing jittered View matrix and exact canonical triangle construct one enclosure per probe, not per ray. Unsupported material/geometry, missing lineage, non-interior or singular reconstruction remains unavailable |
| `trace-world` | Software rays start at the canonical constructed point. The complete origin enclosure flows through candidate bounds, local transforms, prefix tests and triangle traversal. Only the selected original primitive with a proven unique nonparallel t=0 contact is excluded; other faces of the same instance and thin blockers remain charged and queried. Missing proof is incomplete, never MISS. This is canonical construction, not a certificate enclosing the old depth point (`rasterQualified` remains zero). Ray Query retains its existing receiver precision bias and is not qualified by this software change. Shared field visibility retains its own clearance |
| `resolve` | Retains up to four actual refined-ray directions and radiances per texel, with angular-area weights and the closest used, resolved endpoint. Identical directions keep an exact f32 point packet. A texel with no resolved ray queries the directional world cache with an unknown endpoint; incomplete world transport does not become available cache light |
| `probe-temporal` | Reprojects each receiver into four previous uniform probes before filtering, including a bounded one-tile border outside the old viewport through the same geometry, covered visibility and endpoint checks. Plane/normal agreement, covered live-field visibility and directional hit parallax reject incompatible transport; supported unfiltered radiance is normalized and accumulated within its share of `maxFrames`. Each directional texel keeps its effective age; black radiance remains supported and missing current transport clears its retained age. Adaptive receivers read geometry-compatible uniform history instead of assuming adaptive slot identity |
| `filter-N` | `filterPasses` probe-space passes gather the same texel from neighbour probes, weighted by plane/normal agreement, covered live-field visibility and directional hit parallax. The neighbor hit distance is clamped to the receiver's closest resolved hit; its angular shift must fit the octahedral texel's solid-angle cone. Eight lanes evaluate geometry and visibility once per probe; all lanes consume the resolve-owned endpoint records without reading or reducing rays again. Neighbour visibility queries stay bounded at eight per pass; physical timing is measured separately |
| `integrate` | Per pixel: solid-angle-weighted cosine convolution of filtered radiance at the actual short-range bent normal, then bilinear uniform probes plus the tile's adaptive probe, multiplied once by short-range AO; with no admissible probe the irradiance field is sampled. Reuses the filtered radiance binding without a converted octahedron allocation or pass |
| `temporal` | Reprojects the previous accumulation through the last accepted view geometry; each of four bilinear taps is rejected on absent support, view-distance (2%) or normal (45°) disagreement, then valid tap weights are normalized. No valid tap cold-starts from the current estimate. The youngest contributing tap bounds effective history age; its share of `maxFrames` caps the count |
| `composite` | The shared additive diffuse composite |
| `scene-history` | Copies the lit HDR scene, including this frame's GI, as the next frame's screen-trace radiance, giving multi-bounce |

| Boundary | Contract |
|:--|:--|
| Lifetime | Probe/pixel history resets on device, profile, field generation and extent, and reprojection rejects every pixel and every screen-trace hit after a geometric temporal reset (camera cut, view switch, history version); a Transform teleport without a `Camera.historyVersion` bump is continuous motion and reprojects whatever the old view estimated. Probe and pixel history also restart while an in-place field edit (Card recapture or probe sweeps) is pending, so world lighting changes are not smeared over `maxFrames`; a sun, environment or fog change keeps the reprojection and converges through `maxFrames` instead of restarting. Resize replaces only per-extent buffers and keeps the field. A rejected submit neither flips ping-pong parity nor counts a frame. Disable retires the field after its submitted work completes. |
| Support | A resolved zero has directional support; an unresolved direction without an admissible retained cache does not. Probe filtering excludes missing neighbors and never fills a missing center. Cosine convolution rejects the actual receiver direction if any positively weighted input lacks support; directions outside that cosine lobe do not participate. Spatial probe interpolation retains that validity. Pixel integration falls back to the field, and without either source it clears pixel history and effective weight. Ray status retains the distinction between actual resolved rays and retained-cache reconstruction; the temporal count is an effective frame weight, not a ray sample count |
| Spatial transport | Normal/plane agreement cannot connect coplanar surfaces across a partition. Live-field spatial filtering and pixel interpolation also require a fully covered clear segment between normal-biased endpoints through the shared scene visibility projection. Occluded or unavailable segments contribute no interpolation weight; an unsupported pixel uses the existing field fallback. Placement remains a geometric decision. |
| Directional hit geometry | The existing 32-byte ray record carries resolved hit distance in its final 4 bytes. Screen hits measure their accepted world endpoint from the receiver; world hits measure the traced endpoint, misses use `maxDistance`, and an immediate blocker is zero. Negative means unavailable, including unresolved, incomplete or cache-only transport. Resolve reduces only used, resolved rays and keeps the minimum across sub-rays. Its private 40-byte directional record carries a closed point/sample/moment payload, exact f32 support/age and exact f32 hit distance; the two radiance buffers and two probe histories use this record. History keeps effective age in place of support and retains the current resolved endpoint. Temporal reuse scales the youngest retained effective count by the fraction of geometrically supported weight surviving directional parallax before adding the one current resolved sample; RGB normalization cannot turn a small transport overlap into full historical confidence. Coincident or unknown endpoints retain the original age, support and cap. Both temporal reuse and spatial filtering share one parallax kernel. A known distance on either receiver constrains parallax; two unknown distances retain the existing geometric/support test. Supported black remains valid and unknown endpoints are never invented. The filter stage removes its ray-buffer read and 1,280-byte atomic workgroup reduction. No additional storage binding, buffer or author parameter is introduced, but the four existing radiance/history buffers now hold 40 bytes per directional texel (2,656 bytes per probe history including its 96-byte receiver record), adding 2,048 bytes per probe over the previous 32-byte directional layout; allocation still checks every buffer against the device limit. Temporal still uses at most eight storage buffers with the complete field group, and filtering uses seven. |
| Probe interpolation | One shared eight-phase Hammersley offset places interior probes. Outermost rows and columns anchor to valid viewport-edge pixel centers, including partial final tiles, so jitter does not leave a screen border uncovered. Tap selection inverts these boundary intervals and uses the previous phase for history. Nominal tiles select the same four taps; supported, compatible taps use their actual placed world positions to derive nonnegative bilinear weights. A bounded six-step inverse solves a four-position patch; one-row/column grids project onto their edge. Incompatible, degenerate or unconverged patches retain covered nominal weights. Probe history uses the same position reconstruction before directional support and live visibility rejection. No missing support or dark radiance is invented. |
| Limits | `downsample` 4/8/16/32; `adaptiveFraction` and `shortRangeAo ≥ 0` finite; `screenTrace.maxSteps` 0..128 (0 = world only), `thickness` (0, 1]; `filterPasses` 0..4; `maxFrames ≥ 1`; every per-extent buffer within `maxStorageBufferBindingSize` |
| Reconstruction response | `maxFrames` is one response budget across probe and pixel history. With both enabled, probe cap is `max(1, floor(maxFrames / 2))` and pixel cap is `maxFrames - probeCap + 1`; their steady EMA mean ages sum to `maxFrames - 1`. A single enabled lane uses the full cap. Effective ages may be younger when geometric support is rejected; this bounds mean delay rather than promising a particular whole-scene convergence rate or counting ray samples |
| Independent controls | `probes.history` accepts optional `probe`, `pixel`, and `screen` booleans, each defaulting to true. Disable a lane to measure it independently; switching the profile retires and resets its histories. `maxFrames: 1` disables probe/pixel accumulation while leaving screen feedback independently selectable |
| Diagnostics | `renderer.inspect().diffuseGi` (`gather: 'screen-probe'`): state, generation, submitted frames, probe tiles/uniform/adaptive capacity and the shared field inspection; RHI Debug sees every kernel by entry point |

Screen feedback follows the field's authored `radiosity` contract: false keeps
one-bounce diffuse transport and copies the current direct scene after all old
scene reads, before the diffuse composite. True retains the existing post-GI
scene feedback. Both paths use one history dispatch and the same buffers;
profile changes retire histories, and retained graph identity includes this
ordering choice. High and epic continue to enable radiosity. This transport
order is separate from convergence, missing support and physical GI acceptance.

Deviations from UE: radiance is RGB octahedra in storage buffers, not atlases.
The shared field's radiance level stands in for UE's world probe radiance cache
and the Lumen scene fallback. Adaptive placement is one pass with four sub-tile
slots per uniform tile. Probe radiance history is retained before spatial filtering,
then per-pixel history follows integration; both use the same submission transaction. In this lane the shared field allocates no per-pixel diffuse gather; its
view extent holds only the Lite reflection records when `reflections` is set.

Angular jitter uses an eight-phase Hammersley sequence seeded by the receiver's
screen tile. Uniform rays apply a digital shift per angular cell. BRDF-guided
rays use a shared subcell offset on triangle Ray Query and mirror adjacent cells
when tracing the software distance field's voxel lattice. Generation and scatter
derive the same offset from the ray's angular cell. The ray budget stays at 64
and each angular coordinate visits all eight strata per aligned cycle.
`screen-probe-ray-sequence.dawn.test.ts` checks the eight-frame repeat and
adaptive slot invariance. The complete renderer compares motion recovery and
compact-source energy against its reference images.

Card radiosity places probes on captured texels. For an even-sized cell the
point-sampled Global SDF path uses the texel containing its midpoint. Exact
triangle traversal rounds midpoint ties toward opposite edges on mirrored
halves of the Card, avoiding a systematic shift of compact light sources.
Both paths derive interpolation weights and visibility links from the selected
texels, including partial edge cells.

Software world tracing retains the authored field-clearance origin for both
Cards and G-buffer receivers. A positive coarse interpolated distance does not
certify a precision receiver start: ordinary minimum steps can still cross
nearby triangles. Hardware Ray Query retains its separate precision-origin
policy. Origin-policy controls do not establish general thin-geometry accuracy
for the approximate software field.

The Field retains signed corrected angular samples through its cosine convolution
and angular, spatial and clipmap reconstruction. They are intermediate values;
public diffuse and radiance-cache queries clamp the completed result to
nonnegative radiance. Clamping each intermediate texel injects energy and breaks
constant-shift invariance. The owning convolution and sampling GPU gates cover
that invariant, signed fine/coarse blends and supported black independently.

Directional records are 40 bytes: a 32-byte closed point/refined/residual payload,
followed by full f32 support (or effective history age) and closest hit distance.
A point retains weighted RGB and angular measure as f32; a refined cell retains
up to four RGBE/weighted-direction samples. Temporal and spatial mixtures retain
four linear moment vectors and one sample selected in proportion to angular
mass. The mass remains a convex mean, independent of reservoir reuse count.
Support is independent of
radiance, so black remains available and unknown RGB cannot become supported light.

A first moment alone cannot answer a clipped cosine query. For each channel,
a nonnegative linear projection receives the sampled negative-half correction;
a negative projection uses the sampled positive half. Both choices are
nonnegative and preserve the clipped expectation up to the encoded vector and
direction errors. Never clamp a signed stochastic estimate to zero. The GPU
proof checks explicit HDR vector-codec bounds, an independent PPS phase integral,
a biased fixed-phase mutation, full-f32 metadata and exact self reuse. A weighted
expectation proof does not establish an unbiased normalized ratio or an exact
per-frame mixture. No whole-cell corner scan is required for this estimator.
The finite-source curved-receiver and complete motion scenes remain required.

Software world traversal continues a Global SDF `outsideRegion` suffix through
the complete Mesh SDF roster when expanded bounds cannot certify that suffix
empty. Missing fields and exhausted budgets remain incomplete. A zero-distance
sample is contact even before clearance expansion has accumulated; closed ray
endpoints cannot turn such a contact into a miss. `world-mesh-suffix.dawn.test.ts`
checks real produced fields beyond the grid, finite endpoints and nonunit rays.

Refinement reads the field group already supplied to every probe kernel. Its
0.25-radian radiance query uses the same directional cache contract as unresolved
transport. `screen-probe-support.dawn.test.ts` checks real emitted rays with
untraced, constant, black and bright off-axis cache controls: every positive-cosine
direction survives, constant light preserves the original rank, and the bright
lobe receives four actual sub-rays. This allocation regression does not qualify
whole-scene motion, Sponza quality or physical cost.

The controlled production-kernel gate
`screen-probe-radiance-history.dawn.test.ts` covers supported bilinear history,
plane/normal/empty-tap rejection, black and constant radiance, missing and incomplete
current transport, youngest age, disabled history, shared response budget, geometric reset, out-of-view, four-edge/corner border reuse, beyond-border rejection,
one-frame accumulation, cross-wall visibility, unavailable coverage, near/far endpoint parallax, supported black, zero-distance blockers and coincident receivers. The support suite independently verifies closest-endpoint reduction from actual packed/refined, unused, unresolved, unknown and incomplete rays. It requests
no elevated device limits. `screen-probe-reconstruction.dawn.test.ts` independently checks affine pixel and prior-probe reconstruction over all jitter phases, flat and tilted planes, the full viewport and non-square partial final tiles. Full-scene motion, thin-wall, Sponza and physical
performance acceptance are separate and remain required.

Dawn/lavapipe evidence at 32×32, downsample 8, 64 rays per probe
(`packages/runtime/src/__tests__/renderer-screen-probe.dawn.test.ts`,
artifacts in `artifacts/screen-probe/dawn/`):

| Check | Result |
|:--|:--|
| Lights off | Bit-identical to GI disabled |
| White furnace (albedo 1, L = 0.5) | mean 0.4977 (99.5%), max 0.4995; world-only trace 0.4992, screen vs world mean abs 0.0015 |
| Leak falsifier (emitter behind a wall) | field max 4.0 behind the wall; visible face 0.0024 = 0.19% of the unblocked 1.292, a flat radiance-cache floor (max = center) |
| Temporal | frame-to-frame change 0.0019 without history, 0.00024 converged, 0.00019 while the sun changes every frame |
| Camera motion | stale image error 0.062; first moved frame 0.031 on reprojected pixels (ideal warp of the old image 0.035) and 0.030 on disoccluded ones (stale 0.102); 0.014 after 8 frames |
| vs 4-bounce exact lane (indirect term) | mean abs 0.020 (6.7% relative), bias -0.014, max 0.16 |
| Emitter energy (sun off, emissive only) | 1.21× the 4-bounce exact lane; the irradiance-field lane reads 1.10× through the same world trace |
| Irradiance-field lane vs 1-bounce exact | mean abs 0.043 (18%) |
| hello-gi `leak` (128 px, vs 7-bounce path tracer, lavapipe) | lit-room indirect 0.94× (was 0.24× while the march extended free space behind occluders), whole-image indirect 1.01× (was 0.29×), relRMSE 0.48 (was 1.24); the dark room measures 0.0838 against a 0.0076 reference (11.1×; it was 4.06× while the broken march resolved almost nothing on screen). That excess is screen hits: the camera sits in the separator's plane, so the 4 cm wall covers about 0.4 px and has no depth sample, and screen rays from the dark room reach the lit room's pixels. With the screen trace off (`maxSteps: 0`) the same view measures 4.1×. With the camera moved 1.5 m sideways the wall rasterizes and the dark room measures 1.95× (2.97× while hits behind a surface were accepted; world only 1.72×). The hello-gi smoke gates the 64 px lit room in [0.7, 1.3] (measured 0.87, 0.30 before), the edge-on dark room below 0.22× of the lit room (measured 0.17–0.18×), and the sideways dark room at most 4.4× its reference (measured 3.84–3.95×, 4.99× with hits behind a surface accepted) |
| hello-gi `leak` camera cut into the dark room (128 px, mean over converged, lavapipe) | with `historyVersion` bumped: 0.98× on the first frame and 0.98× at frame 8 (cornell 0.98×, courtyard 0.996×). Teleported without it: 1.37× first, 1.19× at frame 8, 1.02× at frame 30, because the old view over-lights the dark room through the edge-on separator and that history passes the distance/normal test. The hello-gi smoke gates the cut at 128 px: first frame and frame 8 within 10% (measured 0.99× and 1.00×; the same move without the bump measures 1.40× and 1.22×). UE would not auto-cut this move either: `bIsLargeCameraMovement` needs 75° or 100 m, and the move turns about 4° over 5.6 m |
| RHI Debug | composite replayed on a fresh device is byte-equal, 29 works |

Median lavapipe GPU time per pass (microseconds, software rasterizer, not a hardware budget):
place 144+144, generate-rays 743, trace-screen 284, trace-world 916, resolve 488,
filter 181+188, convert 391, integrate 216, temporal 181, composite 223,
scene-history 173; the shared field adds trace-probes 22935 and update-probes 6508
(the pre-derivation kernel; see the reflection section for the current update cost)
at the test's `probeBudget: 512` (every probe every frame). Field cost scales
linearly with `probeBudget`: probes update round-robin, so `probeBudget: 64` on
the same 512-probe lattice dispatches one eighth of those rays per frame and
refreshes every probe each 8 submitted frames.

### Lite reflections (world-traced specular indirect)

Opt in on the same GI profile: `diffuseGi: { gather: 'exact', ..., reflections:
{ maxRoughnessToTrace: 0.4, roughnessFadeLength: 0.1 } }`. The field lives on the GI
lane because it consumes that lane's world radiance and lifetime (one profile field,
no second component). Defaults are UE `r.Lumen.Reflections.MaxRoughnessToTrace` /
`RoughnessFadeLength`. Omission keeps diffuse-only output. Every gather accepts
`reflections`; the lane is chosen by the gather:

| Gather | Rough (`alpha = 0`) | Traced (`alpha > 0`) | Smooth |
|:--|:--|:--|:--|
| `'exact'` | Cosine lobe through the exact transport | GGX lobe through the exact transport | SSR first, exact transport fills misses |
| `'irradiance-field'` / `'screen-probe'` | Radiance cache cosine lobe at the dominant direction (`E/π`, the same quantity the exact rough lobe estimates) | One GGX lobe sample per pixel and frame (`frameIndex`-seeded) through the Global SDF to lit Card radiance; misses/region exits read `environment`, backfaces/unmapped hits/step exhaustion read the cache at `radianceCacheConeAngle(r)` | SSR first, the traced field value fills misses; no exact transport |

`alpha = saturate((maxRoughnessToTrace - r) / roughnessFadeLength)` blends the two
columns, so each pixel's signal is `(1 - alpha)·rough + alpha·traced` once. The field
lanes add passes `irradiance-field.reflection-generate` (`generateFieldReflections`),
`.reflection-trace` (`traceReflections`) and `.reflection-composite`
(`fs_ray_reflection_field`), with the denoiser passes `.reflection-temporal`
(`accumulateFieldReflections`) and `.reflection-denoise` (`filterFieldReflections`)
between trace and composite. The composite reads the denoised signal and writes the
same `L × response` into scene color and the SSR fallback, as below.

| Denoiser stage | Contract |
|:--|:--|
| Hit distance | `traceReflections` returns the ray's hit distance in the ray record (`fallback.w`: > 0 hit, -1 miss/region exit, 0 unresolved) |
| Reprojection | Traced lobe (UE hit-distance reprojection): the virtual point `position + viewRay · d` with `d` the closest hit in the 3x3 neighborhood (UE ClosestHitDistance; a lone 1 spp miss beside a reflected object would otherwise reproject at infinity onto its stale image), or the view direction at infinity when the neighborhood only misses, through `temporalPreviousViewProj`. Rough lobe: the G-buffer motion vector. The two uvs blend by `alpha` |
| History rejection | Bilinear taps are admitted only on the same reflector: plane distance below `max(1e-3, 0.02 · viewDistance)`, normal dot > 0.9, roughness within 0.1. Rejected or off-screen pixels restart at 1 frame |
| Variance clamp | Admitted history is clamped to the current 3x3 `mean ± 1.5σ` |
| Accumulation | Running mean, at most 8 frames; near-mirror receivers (`r < 0.15`, smooth step from 0.05) keep the raw ray, as the exact lane does. The history limit and the spatial filter are scaled by `alpha`, so only the traced share is denoised and the deterministic rough column passes through unfiltered |
| Spatial filter | Edge-stopping tent on the same reflector test: 3x3, widened to 5x5 while history is younger than 4 frames |
| Memory | 48 B ray record + 16 B signal + 2 × 48 B history (ping-pong: radiance + age, normal + roughness, position + valid) + 16 B denoised = 176 B per pixel |

Moving reflectors and moving reflected objects reproject only through the static
virtual point; the clamp bounds the resulting lag.

Dawn/lavapipe evidence at 32×32 with `{ maxRoughnessToTrace: 0.4, roughnessFadeLength:
0.1 }`, IBL off (`packages/runtime/src/__tests__/renderer-radiance-cache.dawn.test.ts`,
`artifacts/radiance-cache/dawn/result.json`):

| Check | Result |
|:--|:--|
| Furnace, `environment` 0.5, metal r = 0.7 | GI without `reflections` adds exactly 0; field center 0.485 vs exact 0.500 (single-scatter GGX would be 0.349), no block above `L` |
| Metal wall facing a 4-intensity emissive slab, mean relative 8×8-block error vs exact (48 frames) | rough r = 0.7 cache 0.075 (gate 0.25); glossy r = 0.3 trace 0.246 after the test's 16-frame settle (gate 0.35) |
| Screen Probes vs irradiance field directional reflections | identical denoised radiance (gate 0.02); broad multiple scattering follows each gather's diffuse signal |
| Emitter moved behind the 0.25 m wall, probes behind it lit (max 4.0) | worst front block 0 for both roughnesses (gate 0.02 × visible mean) |
| RHI Debug | replayed `fs_ray_reflection_field` equals the captured frame bytes; scene equals the broad term plus directional fallback within 0.002; omitting both composites reproduces the unreflected frame |
| Historical GPU time (median, 16 frames, before separating GI multiple scattering) | generate 253 µs, trace 150 µs, composite 161 µs (exact lane `ray-reflection.*` ≈ 2.0 ms); not a measurement of the updated diffuse composite |
| Denoiser (`renderer-reflection-denoise.dawn.test.ts`, `artifacts/radiance-cache/denoise/result.json`) | per-pixel temporal stddev of the glossy traced lane over 16 static frames 1.103 raw vs 0.102 denoised (10.9x; means 1.328 / 1.294); a 1 m camera move gives a first-frame error of 0.107 against the converged view vs 0.440 for blending stale history without reprojection (9 restarted, 1015 reused pixels) |
| RHI Debug (denoiser) | replayed `.reflection-denoise` output equals the captured bytes, history age 8; replay timePasses (single sample, lavapipe) temporal 293 µs, denoise 1157 µs, trace 804 µs |
| Memory | probe block 1,179,648 B for 512 probes (was 524,288); reflection 176 B/px with the denoiser (64 B/px without) |

`update-probes` also derives the irradiance level and the prefilter (`deriveProbes`). With
8-thread workgroups owning 8 texels each, the pass costs a median 4.6 ms vs 28.0 ms for the
previous 64-thread splat + 64x64 convolution kernel (lavapipe, 512 probes per frame, 5
interleaved runs per arm on a shared host; the pre-derivation kernel was 6.5 ms; no hardware
measurement). The exact solid-angle convolution is kept: an order-2 SH projection was equally
fast but raised the rough block error from 0.113 to 0.139.

| Boundary | Contract |
|:--|:--|
| Rays | One dedicated ray per internal texel. With `alpha = saturate((maxRoughnessToTrace - r) / roughnessFadeLength)` it samples the GGX-reflected lobe, otherwise a cosine lobe around the dominant specular direction (rough fallback). Up to 4 attempts stay above the geometric hemisphere. |
| Transport | A second ordinary exact path transport (seed `seed ^ 0x9e3779b9`) traces the world scene, so off-screen and occluded emitters are resolved; there is no screen-space or probe interpolation leak. |
| Denoise | `diffuseGi.reconstruction` also reconstructs the reflection signal (`ray-reflection.temporal/spatial`, separate history). Near-mirror receivers (`r < 0.15`, smooth step from 0.05) keep the raw dedicated ray. |
| Composite | `ray-reflection.composite` adds directional single scattering times world radiance; the diffuse composite independently adds multiple scattering times cosine-weighted GI and removes the corresponding diffuse energy. Both share Deferred's DFG response and material AO. IBL stays disabled under GI, so no IBL specular is counted twice. |
| SSR | The same value is written to `reflection-fallback-linear-hdr`. SSR composition then replaces it by confidence (`c·ssr + (1-c)·world`), so a hit is used first and a miss keeps the world specular exactly once. Deferred SSR keeps the GPU-driven G-buffer lane, since only the lighting pass writes the fallback, and its scene-input admission accepts any opaque deferred-pass row (including cooked Standard programs, which exact GI requires). Forward SSR still requires the built-in Standard MRT program. |
| Diagnostics | `renderer.inspect().diffuseGi.reflectionReconstruction`; passes `ray-reflection.generate`, `ray-reflection.transport.*`, `ray-reflection.composite`; RHI Debug entry points `fs_ray_reflection` / `fs_ray_reflection_reconstructed`. |

Limits (exact gather): full internal resolution at 1 spp; the second transport duplicates the
frozen BVH/material buffers; temporal reprojection uses surface motion, not hit
parallax. Limits (field gathers): the traced lane is 1 spp; its denoiser trades
up to 8 frames of lag on moving reflectors for the noise drop above, and
near-mirror receivers stay raw; the cache resolves direction
only to its 8x8 octahedral texel per 1 m-class probe, so rough reflections of small
emitters are blurred; Card radiance is diffuse-only, so glossy-in-glossy
interreflection is missing.

### World traversal seam (Global SDF or hardware Ray Query)

The world-trace kernels (`irradiance-field.trace-probes`, the lite reflection trace
`.trace-reflections`, and the screen-probe `trace-world` pass) compose one traversal
module from `worldTraversalWgsl(traversal)` (`raytracing/world-traversal.ts`) and never
branch on the backend. Both kinds define the same WGSL seam in group-0 slots 0..4:
`traceWorld(ray, maxSteps, minStepFactor) -> Hit` (Global SDF `Hit` layout and
`GlobalSdfQueryStatus` codes) and `worldHitCandidates(hit) -> Candidates`; hit shading
is always `worldCardRadiance` (Card radiance only). `WORLD_TRAVERSAL_ROSTER` names the
slots each kind binds. Irradiance Field and Screen Probe world rays point-sample the lookup: they read only
the nearest supported texel, not the bilinear blend. A Card captures one instance, so a
bilinear footprint at a wall foot can straddle the wall and blend a sunlit texel behind it
into a shadowed hit; exact ray-query hits at the foot turned that into a measurable leak
(leak-scene excess 0.0025 -> -0.0004 against the 7-bounce reference). Probes integrate many
rotated rays over time, so the per-hit filter adds no quality there. Direct ray lookup and reflection, which view the hit directly, keep the bilinear filter.

| `WorldTraversal` | Slots | Hit |
|:--|:--|:--|
| `'global-sdf'` | voxels, grid, instances, fields, bounds | Sphere-traced Global SDF; instances associated by distance (approximate) |
| `'ray-query'` | `tlas`, `traversalInstances`, `faceNormals` | Closest known opaque triangle; an intersecting unknown before or tied with it reports `missingField`; pending geometry also reports `missingField` |

`'ray-query'` requires `caps.rayQuery.supported`: `createIrradianceFieldKernel` /
`createScreenProbeWorldKernel` and `createWorldAcceleration` return
`feature-not-enabled` otherwise (capability absence is data). `createWorldAcceleration(device,
{ maxInstances, maxTriangles, maxBlasBuildsPerFrame })` owns the TLAS, one BLAS per
`geometryId` built once (at most `maxBlasBuildsPerFrame` per `update`; instances of
pending geometry stay out of the TLAS and are counted in `pending`), the object-space
per-triangle `faceNormals` table, and rebuilds the TLAS only when the instance roster or a
transform changes (wgpu 30 has no true refit).

The fourth `faceNormals` word marks triangles that have exactly coincident
opposite windings in the same geometry. Their geometric coverage is two-sided;
the world-space normal faces the incoming ray independently of which tied
triangle the backend commits. This keeps triangle and AS identities intact and
uses no extra GPU table. Ordinary one-sided backs, same-winding duplicates,
degenerate triangles and any nonzero plane separation retain their original
normal semantics. No epsilon welding or global backface flip applies.

Lane selection is automatic and has no user knob. When a field generation is built, the
renderer derives one BLAS geometry per projected `geometryId` (static float32 triangle
meshes) and selects `'ray-query'` iff `caps.rayQuery.supported` and the scene fits
`maxTlasInstanceCount` / `maxBlasPrimitiveCount`; otherwise `'global-sdf'` with a closed
`traversalFallback` (`backend-has-no-ray-query`, `adapter-lacks-feature` or
`scene-exceeds-ray-query-limits`). The irradiance field then owns that generation's
`createWorldAcceleration`, sized from the projection plus the field's edit headroom
(TLAS instances up to the Global SDF row capacity, clamped to `maxTlasInstanceCount`;
`WORLD_ACCELERATION_TRIANGLE_HEADROOM` spare `faceNormals` rows). Its graph imports the TLAS
(`irradiance-field.world.tlas`) plus the `traversal-instances` / `face-normals` tables and
adds the copy pass `irradiance-field.world-acceleration` (an
`acceleration-structure-build`), so every trace (`card-surface`, `trace-probes`,
`trace-reflections`, screen-probe `trace-world`) orders after it. The pass builds at most
`WORLD_ACCELERATION_BLAS_BUILDS_PER_FRAME` (4) BLASes per frame and stops (`executeIf`)
once a physically submitted update left nothing pending. An encoded update whose submit
failed recreates the acceleration and retires the old one after in-flight work.
The owner recovers during frame-import resolution, before the Graph freezes the
TLAS and traversal-table handles; recovery during pass encoding is too late.
Screen-probe world kernels follow the field's traversal.

Row 0 of `traversalInstances` carries the encoded roster's pending instance count;
TLAS custom indices address instance rows starting at 1. Incomplete coverage
rejects both hit and miss estimates. The Graph's `world-coverage` copy derives
`IrradianceField.levels.z` from that same row before any field sample, so retained
bright probes cannot replace absent geometry. No extra binding or CPU coverage
ledger is added. Screen Probe rays keep an explicit `incomplete` status distinct
from cache fallback: any such required ray rejects the texel rather than
normalizing the successful subset. Scratch support carries missing geometry as
`-1` through directional filtering, convolution and spatial integration; this
rejects even an otherwise valid retained-cache fallback. Missing radiance remains
`0`, and complete transport (including resolved black) remains `1`. Without
complete probe or field support, pixel history is cleared. The real-native `world-acceleration-support` gate
checks budgeted cold builds, moves, additions, removal and failed-submit recovery
through the production Graph and traversal seam. Its real-GPU FALSIFY removes
only the coverage guard and must expose partial-world hits/misses on the same
scene. This coverage gate does not
prove receiver-to-probe segment visibility or close the native wall-leak gate.

Hardware BLAS geometry remains shared by Mesh payload version and is declared
non-opaque. When every placement is opaque, a `FORCE_OPAQUE` query retains the
native closest-hit path. An auto-commit outside the original range restarts once
without that flag, so only in-range candidates can confirm and an outer near face
cannot hide an inner surface. Otherwise the first query confirms only admitted opaque
primitives; a second non-committing query checks unknown candidates in its closed
prefix. Both consume the same `maxSteps`; exhaustion remains unavailable. Positive
endpoints use one representable broadphase step and an original-range filter.
The native open-zero endpoint is not a canonical contact certificate, and MASK
texture alpha is not evaluated by this conservative coverage gate.

Placement records retain count/mode and a word offset into the same buffer's
bitmap tail. Same-Mesh equal patterns share immutable payloads; opaque and unknown
constants require none. The tail capacity is `maxTriangles` u32 words, aligned to
16 bytes, in addition to the `(maxInstances + 1) * 16` record bytes. Its full CPU
image has the same size; only changed records and fresh payloads upload.
`traversalTableBytes`, `coverageWords` and `coverageBytesUploaded` report that cost.

Scene edits apply in place on both lanes (same generation, same Card capture schedule,
dirty SDF box and probe sweep; see Dynamic content). On the Ray Query lane the field also
  hands each applied edit to `PreparedWorldAcceleration.edit({ moved, removed, added, coverage })`: a
move or removal replaces the roster and rebuilds only the TLAS, reusing every BLAS; an add
builds a BLAS only for a mesh not yet resident (BLASes are cached by mesh identity for the
generation, also across removals) and rebuilds the TLAS; a material-only change does no
  BLAS/TLAS work; a qualification change updates only placement records and shared
  bitmaps. An edit past the instance/triangle/coverage headroom or `maxBlasPrimitiveCount`
returns `ray-reference-limit` and the field rebuilds.

`inspect().diffuseGi` reports `traversal`, `traversalFallback`, and on the Ray Query lane
`acceleration: { instances, geometries, pending, settled, blasBuilt, tlasBuilt, bytesBuilt }`
(Screen Probe GI nests it under `diffuseGi.field`). The build counters accumulate over the
generation and count only physically submitted builds; `bytesBuilt` is build input bytes
(positions + uint32 indices per BLAS, 64 B per TLAS instance), not driver AS memory, which
wgpu 30 does not expose. Card light visibility (`irradiance-field.card-surface`) traces the
same `traceWorld` seam.

Status: browser and Dawn devices report `backend-has-no-ray-query`, so they always run
`'global-sdf'`. The Ray Query lane is exercised structurally on RhiNull
(`world-acceleration-lane.unit.test.ts`: selection, budget/settle, failed-submit
recovery, graph ordering) and on GPU natively: `packages/rhi-wgpu-native` runs the
generated kernels, including `card-surface` (fixtures kept in sync by
`world-traversal.unit.test.ts`; regenerate with
`FORGEAX_UPDATE_WORLD_TRAVERSAL_FIXTURES=1`), against a CPU oracle and the Global SDF on
Lavapipe Vulkan. Under `FORGEAX_WEBGPU_NODE=wgpu-native` the irradiance-field Dawn tests
(`renderer-irradiance-field{,-edit,-add,-residency}.dawn.test.ts`) select `'ray-query'` and assert
the in-place edit counters and Card residency streaming, including a bit-exact RHI Debug replay of the move frame
(its TLAS build in-frame, the reused BLASes as bootstrap builds);
`renderer-gi-coverage.dawn.test.ts` holds the in-place material edit (same generation,
one rematerialized instance, Card-only recapture) on the same lane. Remaining gaps: on the Ray Query lane the Global SDF compose still runs
(Cards and fallback queries consume it); Ray Query reports only `miss`/`hit` (a
backface start is a hit); wgpu 30 implements neither TLAS nor BLAS refit
(`PreferUpdate` rebuilds) and uploads TLAS instances from the CPU on every build, so a
move costs one full TLAS build of the roster; the exact `RayDiffuse` lane is not routed through the seam.

## Bounded SDF queries and unlit material cards

The opt-in `render/internal` snapshot APIs are `createSdfQuery`,
`createSurfaceCapture` and `createSdfCardLookup`. They own RHI buffers/textures and
consume cooked geometry/material programs. Ordinary Renderer allocation and
frame execution are unchanged; this is not retained-scene GI integration.

| Contract | Current snapshot behavior |
|:--|:--|
| SDF query | Up to 64 affine instances, 16 MiB of shared local samples and 1–1,024 steps. Non-unit rays and mirrored/nonuniform transforms preserve ray t. Error-aware stepping returns an approximate surface band, proven miss, inside start, exhausted budget or missing field separately. Only the surface-band state has a normal; other states store zero. Explicit two-sided fields admit zero-thickness bounds, return no inside-start state, and derive a gradient facing the approached side. Their band is an unsigned-distance approximation, not opacity or thickness. |
| Card capture | Consumes a checked offline `MeshCardLayout` per whole-mesh source, independent of SDF availability. Its contiguous `sections` cover all indexed triangles and supply their material/texture bindings. Every section draws into each shared card viewport/depth; material slots do not own separate card instances. Up to 1,024 sources, 1,024 sections per source, 4,096 cards and 65,536 section/card draws, 8–512 pixels per card (default 16), 256 MiB total resource budget. Resolution is explicit and uniform; attachment overflow rejects before texture allocation and owned buffers are admitted against the remaining byte budget. This is bounded capture, not adaptive residency. Rasterizes the actual indexed mesh through the same MaterialAsset and its qualified static Surface closure and bindings. Requires four renderable rgba16float targets. |
| Atlas | Flattened card order is the entry/projection order; columns are `ceil(sqrt(cardCount))`. Padding stays invalid. Local card bounds enclose sampled occupied depth cells with half-cell near/far margins; no fixed six-view indexing. |
| Planes | Albedo/roughness, oct-encoded shading and geometric normals, emission/metallic, F0/validity; depth uses the existing depth32float attachment. They contain unlit properties, never cached irradiance or final diffuse lighting. |
| Coverage | `cards` retain geometry-backed material texels through MASK holes; `view` applies authored cutout. F0/validity 1 means valid material data, 2 remains invalid material, and clear 0 means no geometry. Cache sampling does not prove opacity, visibility or correct thin-surface transport. No material values are rewritten. |
| Lookup | Within the best qualifying card, four bilinear texels pass validity, geometric-normal and depth checks independently. Valid weights normalize at f32 precision and stay inside that tile. The result retains their atlas indices and weights; diffuse cache lighting consumes that same support and remains incomplete if any contributing lighting texel is incomplete. Missing inner/concave coverage returns unmapped; changed source/material returns stale. Neither outcome is sky or black lighting. |
| Invalidation | Geometry/transform/material/UV/color/normal/tangent keys are frozen per batch. Textured captures additionally require a producer `textureContentKey`; changing borrowed texture bytes requires a new revision and capture. Material IDs are absent from SDF geometry/pose identity: the SDF hit carries instance/geometry, with its fourth state word reserved as `0xffffffff`. Capture keys additionally include ordered section ranges, material programs/values and texture revisions. Local SDFs survive rigid motion; world-space cards do not. |
| Lifetime | Caller keeps inputs stable during preparation, submits/completes work, disposes dependents before their query/card sources and retains borrowed textures until completion. Dispose is idempotent; partial preparation releases allocations. |

Card capture admits the existing opaque/MASK Standard subset with distinct geometric and
shading normals, normal maps, UV0–7 and vertex color. Normal maps require valid
authored vertex normals and xyzw tangents; missing frames are refused. It rejects absent required UVs, mismatched contexts,
view/time-dependent Surface closures and front-face culling. Static custom Surfaces require the current typed reachable-context facts and Card-v3 publication; older Card contexts require recooking. The cooked per-triangle sidedness digest
must match all section material back/none culling; a changed policy requires recooking.
Multiple depth layers cover enclosed room interiors, while sampled coverage and
card budgets can still leave holes. No global SDF/clipmap, streaming,
screen tracing, denoising or production GI is claimed by the capture API. The M4 experiment below adds surface lighting.
See [reproduction and layouts](../../scripts/raytracing/README.md#sdf-and-material-cards).

### Sampled-visibility query policy

`createSdfQuery` also accepts Geometry's explicit sampled-visibility fields.
A `visibilityHit` has status 5 and `metrics.y = 0`: it supplies no geometric
proximity bound. `metrics.w = 1` marks a negative first sample at the original
ray start; this is a sign heuristic, not a proved inside-solid state.
Geometric fields retain their `surfaceBand`/`insideStart` semantics. Missing
fields and exhausted steps remain distinct incomplete outcomes.

At upload, sampled-visibility values are rounded to signed 16-bit normalized
codes across their `distanceBand`, with exact zero. A 4³ brick table addresses
32-word payloads; identical payloads share storage after a complete code comparison,
including hash collisions. Every brick uses the same decode path. Edge padding
repeats the last valid sample without changing the lattice or interpolation weights.
Geometric fields retain
their exact f32 bits in the same pool. Shared fields are stored once, and the
16 MiB query limit counts the actual packed bytes. CPU samples retain exact f32
precision within the combined 32 MiB brick-table/payload storage budget.
The CPU producer now supplies a shared f32 brick table directly. Upload quantizes
each referenced payload and deduplicates equal SNORM16 blocks without rebuilding
a dense volume. Geometric fields project their exact f32 samples into the existing
linear GPU layout. The same-lattice GPU byte format and both shader decoders remain
unchanged; the new artifact version requires a producer rebuild.

The added scalar quantization error is at most `distanceBand / (2 * 32767)`, plus GPU
arithmetic roundoff. It is not a bound on first-hit position or normal: a small
sample change can alter traversal. RHI capture retains the encoded pool and each
instance's decode band; offline composition inspection evaluates those captured
samples. Negative starts, thin geometry and SDF/Card correspondence still need
their separate quality checks.

Its fifth argument is `SdfQueryOptions`: `maxSteps` defaults to 128 and
`visibilityExpansion` defaults to `'clearance'`. `'clearance'` grows expansion
from the maximum sampled distance to geometry; `'ray-distance'` grows it from
distance traveled since the supplied ray origin, including `tMin`. Ray length
and the instance inverse transform convert this distance into field units.
The diffuse shader selects ray distance; standalone queries choose explicitly
when they require that more conservative occlusion policy. It can preserve a
near thin blocker while increasing grazing or neighboring occlusion. It neither
repairs negative receiver starts nor qualifies sampled fields for GI.

The isotropic-lattice consumer uses this caller-owned surface expansion, a positive
minimum step, hit pullback and half-voxel normal differences. Its maximum
expansion is the voxel half-diagonal; applying UE's sparse-layout default
alone missed a sheet midway between samples in a captured GPU regression.
This explicit difference requires measured extra-occlusion and hit-position
errors. It is not numerical parity with UE's sparse representation.

Card lookup accepts these approximate hits through existing image/depth
checks. Points inside a card projection bypass edge-distance arithmetic, keeping
zero-allowance hits valid; outside points retain the geometric allowance test.
Material validity, geometric orientation and depth still gate every mapping. The bounded diffuse GI experiment currently refuses sampled-visibility
fields; the visibility query and composition do not qualify GI transport or
ordinary Renderer publication. They retain the existing RHI capture, bindings
and fresh-device replay surfaces.

Card lookup keeps the 80-byte physical projection row and existing bindings.
`render/internal.rebuildCardOwnerIndex(bytes, cardCount)` owns its in-place index:

| Word | Contract |
|:--|:--|
| `ids.x` | Instance owner; `0xffffffff` explicitly marks a free slot. Owner zero is legal. |
| `ids.y` | Existing valid, pending or stale state; indexing never filters it. |
| `ids.z` | Owner-sorted directory of one-based first physical tiles, then zero padding. |
| `ids.w` | Same owner's next physical tile, one-based; zero ends the chain. |

Lookup binary-searches the directory and visits that owner's tiles in original
physical order, preserving score ties and stale-state order. Editable captures
retain their single producer projection image (`capacity * 80` CPU bytes).
Membership batches rebuild the index and upload the complete `capacity * 80`
image once, preserving surviving rows' first 72 bytes. Geometry, material and
validity writes preserve both index words and retain their small update ranges.
Scene measurements include this retained CPU image and the full membership
upload cost. The index adds no GPU storage or binding.

## Bounded world distance-field composition

`render/internal.createGlobalSdfComposition` composes admitted mesh fields into
one frozen world grid. It preserves the existing 64-instance query/transport
limits; this separate composition accepts up to 1,024 instances and 16 MiB of
shared local samples. Each grid axis has 1–128 sample centers with a positive
uniform spacing and distinct finite f32 positions. It does not publish to the
Renderer or trace rays.

| Contract | Behavior |
|:--|:--|
| Coordinates | Orthogonal affine axes, including nonuniform and mirrored scale. Shear is refused. Distance uses the minimum axis scale; outside-box distance extends the clamped sample, and the box bounds negative distance. |
| Coverage | Separate from minimum distance: only two-sided influences within `coverageDistance` yield 0; any one-sided influence yields 1. This is coarse geometry coverage, not material opacity. |
| Missing source | A missing field, including a flat bound, marks every sample within its `maxDistance` influence as `missingField`. The known distance remains diagnostic and cannot imply usable visibility. Mask 0 removes an input; other masks are included without per-ray filtering. |
| Output | Binding 4, 16 bytes per voxel: f32 distance, f32 coverage, u32 status (`unwritten=0`, `complete=1`, `missingField=2`), u32 nearest known instance (`0xffffffff` when absent). X is contiguous. The nearest ID is diagnostic, not a Card/material association. |
| Lifetime | Input buffers, grid and source keys are copied before asynchronous compilation. The caller submits/completes work and disposes the five owned buffers. A partial expected preparation failure releases them. |

For caller-owned GPU resources, `render/internal.createGlobalSdfCompositionRecorder`
records `GLOBAL_SDF_COMPOSE_WGSL` into a borrowed compute pass. The reference helper
uses the same recorder and kernel. Exact buffer ranges carry the existing packed
instance/sample/grid ABI and a distinct voxel output; the recorder checks byte
alignment, aliases and device limits but cannot validate GPU-written contents.
The caller owns packing, initialization, dependencies, submission and retirement.
It opens no pass, uploads no data and publishes no Renderer state.

Sampled-visibility fields use their trace bounds and mostly-two-sided hint for
composition. The distance and coverage arithmetic follows UE's mesh-to-global composition;
this bounded version has no clipmap, sparse page/mip storage, quantization,
residency, dirty-region scheduler, page object grid or GI consumer. `complete`
means input availability for composition, not exact distance/opacity or a
qualified ray hit. See [reproduction and inspection](../../scripts/raytracing/README.md#world-distance-field-composition).

### Querying the composed region

`render/internal.createGlobalSdfQuery(device, compile, composition, rays, options)`
borrows that composition's voxel/grid buffers. Record composition before query,
complete submission, then dispose the query before the composition. The query
owns only its ray, hit and settings buffers; inputs are packed before asynchronous
compilation. It accepts 1–65,536 ordinary `ReferenceRay`s, masks 255 (the whole
composed union) or 0, and `maxSteps` in 1–1,024 (default 256).
`minStepFactor` selects a fraction in `(0, 1]` of half spacing (default 1).
Its world advance must remain normal f32. Reducing it samples narrow field
minima more densely; it does not improve the stored representation or guarantee
exact geometry hits. The same step budget and incomplete states still apply.

For GPU-generated rays, `render/internal.createGlobalSdfQueryRecorder(device, module)`
records the same `GLOBAL_SDF_QUERY_WGSL` into a caller-owned compute pass using exact
borrowed buffer ranges. The CPU factory delegates to this recorder. It checks range,
alignment, output alias and device limits; `record` may return an RHI error. The caller
owns initialization, ordering, submission and retirement; the recorder owns no buffers.

> [!IMPORTANT]
> The GPU producer must obey the [ray/grid/settings byte contract](src/raytracing/global-sdf-query.ts)
> and run before query. Validating CPU placeholder rays cannot validate later GPU writes.
> This seam does not yet connect ordinary Renderer placement, field validity or GI lighting.

The grid needs 4–128 centers per axis. One stored-sample border is reserved for
normal differences. The query refuses nonfinite f32 endpoints and zero/subnormal
direction lengths. A start outside the remaining region is immediately incomplete;
the query does not skip that unrepresented prefix. Leaving it before `tMax` is
also incomplete. Full requested intervals can return an **approximate** miss.

| Result | Meaning |
|:--|:--|
| `miss` | Disabled ray, or no sampled hit within the fully covered interval. No exact geometry/opacity guarantee. |
| `hit` | Approximate expanded surface; position and gradient normal, without triangle, instance or Card identity. A zero gradient yields a zero normal. |
| `negativeStart` | Negative first signed sample; neither proof of solid interior nor valid lighting. |
| `stepBudget` | Step limit or numerical stagnation prevented completion. |
| `missingField` | A contributing interpolation or normal sample is unavailable; the original voxel status is retained. |
| `outsideRegion` | The requested interval includes space outside this frozen region. Never an environment-light result. |

With half spacing `h`, clearance expansion is
`h * clamp(maxSampledDistance / (2*h), 0, 1)` and minimum world advance is
`h * minStepFactor`. Expansion and normal sampling still use `h`; the factor
changes only minimum advance. A different sample history can change expansion.
Non-unit directions preserve ray t. Every positive-weight trilinear contributor
must be available; normal differences use six half-spacing offsets and follow
the same rule. This is the bounded Global SDF part of the IF route, without
clipmaps, probe relocation, material evaluation, surface-cache lighting or Renderer
integration.

RHI Debug captures ordinary composition/query dispatches and their shared buffers.
Query binding 3 has a 64-byte result: u32x4 status/unavailable-voxel-status/steps/reserved,
f32x4 t/expansion/first-distance/coarse-coverage, f32x4 position and f32x4 normal.
`GlobalSdfQueryStatus` and `GLOBAL_SDF_HIT_STRIDE` define the internal layout.
The shared Dawn/Browser regression checks unwritten, missing and empty fields,
non-unit/boundary rays, interpolation/normal dependencies, zero-before outputs
and byte-exact fresh-device replay.

### Near-field traversal and Global continuation

`render/internal.createSoftwareSdfQuery(device, compile, composition, sources, rays,
{ detailDistance, detail?, global? })` records local mesh traversal, a GPU continuation
pass, then Global traversal. It borrows the composition and owns its two query stages;
record composition first, record the combined query, and retire the query before the
composition after submission. Its `detail` and `global` members expose the existing
buffers/results for inspection and downstream sampling, not separate lifecycle owners.

The entire frozen source roster must match the composition, including fields, pose,
mask and identity; omitted or changed sources reject. The existing detail limit is
64 sources. This initial complete-roster path does not claim culled candidate lists,
clipmaps, residency, or a new public Renderer GI mode.

`detailDistance` is positive finite normal f32 world distance after each original
`tMin`. The detail endpoint is rounded to f32 and clamped to the original `tMax`;
a distance too small to advance rejects. Origins, directions and full endpoints are
unchanged. No implicit normal offset or minimum distance skips a near segment.

| Detail outcome | Global behavior |
|:--|:--|
| Executed approximate miss, enabled ray, remaining interval | Resume at the exact detail endpoint; retain the full original `tMax`. |
| Hit, inside start, sampled negative-start heuristic, exhausted budget or missing field | Keep the detail result and disable Global work for that ray. |
| Disabled ray or detail covers the complete interval | No Global work; retain the original detail outcome. |
| Unwritten zero-filled result | No continuation: a real miss also carries the producer's sentinel identity. |

The Global ray buffer's mask identifies which result is applicable. A masked Global
`miss` is **not** a final scene miss. Detail results retain their geometric/sample
policy and inside-start metadata; a continuation miss is still approximate, not
proof of exact geometry or opacity clearance. This path does not qualify Card
correspondence, lighting, or near-surface self-intersection handling.

The continuation pass adds no buffer or result format: bindings 0/1 read detail
rays/hits, binding 2 writes the existing Global ray buffer. Repeated recording restores
the same intervals from immutable detail inputs while preserving full Global endpoints.
RHI Debug verifies these shared resources and can independently disable detail,
continuation or composition work. The formal inspector is documented in the
[raytracing guide](../../scripts/raytracing/README.md#near-field-and-global-continuation).

### Associating Global hits with captured Cards

`render/internal.createGlobalSdfCardLookup` takes the exact composition/query pair,
an offline Card capture and frozen expected material sources. It records two
ordinary compute passes and borrows those owners until submission completes.
Geometry/pose keys match the Card capture independently of SDF resolution.

| Stage | Contract |
|:--|:--|
| Candidate selection | Query the bounded object roster at hit position plus normal times half the global spacing. Admit local-field distances within three half-spacings, ordered by signed distance then instance ID. Retain four; record the full admitted count. No diagnostic voxel ID becomes material identity. |
| Refusal | Non-hit query states retain their original status. Missing local fields within the search influence, candidate overflow and zero normal are explicit flags; any flag prevents all material samples for that ray. |
| Card sampling | Four independent `CARD_LOOKUP_STRIDE` entries per ray use the original hit position, the shared material/depth/normal sampler and three half-spacings of projection margin. Each candidate can be mapped, unmapped or stale. Unused slots are unmapped for hits, notSurface otherwise. |
| Debug output | Binding 5 is 32 bytes per ray: retained count, refusal flags, original query status, admitted count, then four instance IDs. Binding 7 contains four 112-byte Card samples including selected Card, texels and normalized weights. Both outputs start at zero and replay on a fresh device. |

The search/projection margin is association support, **not geometric accuracy**.
This stage does not choose or blend a final material, invent a fallback across
stale candidates, or supply Surface Cache lighting. It scans at most the existing
1,024-object roster; it is not UE's spatial object grid or a production clipmap.
The caller must inspect every candidate/refusal before any future lighting resolve.

## Raster-driven probe placement

`render/internal.createRasterProbePlacement` records a perspective-camera
placement dispatch from borrowed native Standard depth, packed shading normals,
visible identities, exact row range and the matching View buffer range. The
caller must qualify the rows as lit Standard surfaces; coverage identity is not
a generic material eligibility test. No ordinary Renderer profile installs this
primitive yet.

Each identified probe supplies a base position, cell size and selected-for-update
flag. One 64-lane group samples a 16-pixel neighborhood, rejects invalid rows and
out-of-range candidates, then averages individually quantized offsets. The
viewport is explicit and can occupy a subrectangle of the attachments.

| Buffer | Ownership and result |
|:--|:--|
| Accepted offsets | Borrowed read-only state. The primitive never modifies it. The caller initializes or resets identities and offsets. |
| Candidate offsets | Separate borrowed output. Successful placement replaces the offset relative to the base; absent samples or rejected inputs copy the accepted bytes. |
| Diagnostics | One 16-byte record per probe retains identity, outcome and sample count. Inspect rejected outcomes before publishing a candidate. This is placement evidence, not field or lighting validity. |

The caller records graph dependencies, submits work, and publishes candidates
only after its submission transaction succeeds. Discarding recorded work leaves
accepted state unchanged. Field availability, destination revalidation, new
probe rays, persistent scene residency and GI gathering remain separate owners.
Source layouts and the closed diagnostic values are documented alongside
`RasterProbePlacementInputs`; the actual GPU tests cover raster attachment
lineage, nonzero View offsets, exact row bounds and fresh-device replay.

## Bounded diffuse GI experiment

`render/internal.createDiffuseGi` explicitly allocates one frozen GI generation;
ordinary Renderer construction does not install it. It rasterizes real primary
geometry through shared Standard Surface, seeds analytic/emissive surface lighting,
optionally applies 0–2 finite feedback iterations, traces world probes through the
shared mesh SDF, and writes IF and per-pixel cosine-gather outputs. Caller owns
record/submit/completion and destroys the batch only after its final GPU use.

| Signal | Contract |
|:--|:--|
| Surface lighting | Outgoing linear radiance; a hit never multiplies reflectance again. A bounded quadrature of the shared BSDF supplies the transport proxy, including metals. |
| Gather | Unit-reflectance `D=E/pi`; constant incident radiance remains constant. Visible Standard applies `Rd` once and excludes its analytic direct connection and own emission from D. |
| IF support | Fixed 2–4 probes per axis; cosine convolution, directional depth moments and strict local SDF segment rejection. Unavailable support falls back to local cosine tracing. Unresolved SDF/card/material data remains incomplete. |
| Outputs | Raw direct, D, receiver response, beauty and closed status per pixel; surface generation, directional probe distances and status remain inspectable. |
| Updates | New geometry/material/texture-key/light/view inputs require a new frozen generation. No temporal reuse, incremental scheduler, default-frame allocation or compiler enters the runtime. |

The initial limit is eight closed instances, 8–32 card pixels per side, an
8–512 square orthographic or perspective view, 16–256 directional samples and four analytic
lights. `diagnostics.bytes` counts owned buffers and textures, including capture
and double lighting buffers; borrowed textures and driver/pipeline storage are excluded.
The scene-derived SDF bias and trace interval are reported. Thin/contact geometry
and enclosed feedback can remain incomplete and require representation work.

This is an IF foundation with a per-pixel scene-gather diagnostic, not ordinary
Screen Probe Gather or UE Medium. Screen/HZB reuse, dedicated reflections,
hardware GI dispatch, persistent Renderer/RenderGraph integration and general
production content remain open. See [commands and AOV layouts](../../scripts/raytracing/README.md#diffuse-gi).

`render/internal.createGlobalSdfCardLookupRecorder(device, module)` records the
same `GLOBAL_SDF_CARD_LOOKUP_WGSL` kernels into caller-owned compute passes.
Call `record(pass, inputs, rayCount, 'selectCandidates')` after query, then
`record(pass, inputs, rayCount, 'sampleCards')` after selection and Card capture.
The producer supplies the existing packed ABI, matching texture views and source
validity; it owns dependencies, initialization, submission and retirement. The
recorder opens or ends no pass and allocates, uploads or releases no buffer/view.

`GlobalSdfCardLookupInputs` requires exact ranges for eight buffers. The existing
composition exposes its field pool as an opaque buffer, so `fields.size` alone may
be omitted for native whole-buffer binding; RHI then validates its actual tail
capacity and binding limit. Explicit ranges retain offset/alignment/device-limit
checks. Candidate and sample output allocations must not alias any other binding,
including a field pool with an unknown tail. GPU-written contents remain the
producer's responsibility. Recording preserves native `RhiError` failures; the
reference helper's `record` returns `RayReferenceError | RhiError` and closes its
passes on failure. It delegates both stages to this recorder while retaining its
existing four owned buffers, output bytes and disposal behavior. This seam does
not connect Cards to ordinary Renderer execution or accept GI transport.

### Runnable diffuse GI scene

The [scene lab](../../scripts/raytracing/README.md#runnable-gi-scene) presents
direct-only, GI and independent two-bounce PT under one camera, exposure and
Reinhard/sRGB transform. `createRayDisplay` records the shared display pass over
raw buffers; its target is a same-size `rgba8unorm` attachment. Coverage has its
own view and never changes beauty colors. This opt-in snapshot lab rebuilds a
complete generation for light/material/camera edits; it does not install a
retained Renderer feature or qualify Sponza, hardware tracing or performance.

Perspective capture accepts `{ camera: RayPathCamera, near, far }`; orthographic
cards keep their existing projection. Both capture and reconstruction derive
from one matrix, with per-pixel outgoing direction for perspective shading.
`field.state.y` reports the actual gather: 1 uses probes, 0 traces locally. A
successful local fallback is complete only when its own required data is valid;
failed cache RGB is not mixed in or promoted. This fallback can be expensive.

### Shadow configuration authority

Light components own shadow casting and filtering. `StandardProfile` has no
`shadows` field: the removed field never controlled rendering and is rejected by
`Renderer.setProfile`. Use `DirectionalLight.castShadow` / `SpotLight.castShadow`,
and remove `PointLightShadow` to disable their writers. Directional filtering uses
`DirectionalLight.shadowFilter`; it stays with the same light-owned quality
contract rather than a second profile policy.

## Landscape terrain submission

Render extracts one `Terrain` root and projects its subsection draws per view. Integer LODs share immutable grid vertex bytes with separate index buffers. Continuous screen-size LOD, coarser-neighbor edge morph and packed raw-f32 height atlas mips and seam-aware neighboring height normals use one vertex kernel across Standard color, GBuffer, depth, temporal and CSM writers. Terrain uses the direct scene lane; it does not claim GPU Scene, ray-reference or card support.

Layer Material and Texture changes enter their own renderer records. No reverse Terrain-root, section or instance list participates. Material rows reference stable image IDs; image versions own immutable RGBA8 CPU blocks and native RGBA8 GPU rectangles with repeated borders. Actual selected frame inputs derive four RGBA16F texture arrays at the largest selected source dimensions, with sRGB neighbors decoded before filtering. The fragment path uses four direct bilinear samples. Identical selections share only active arrays; changed selections GPU-copy their previous arrays and rebake changed layers when dimensions match. There is no per-fragment metadata table or CPU atlas mirror. Frame references retain exact inputs and GPU arrays, preserving mixed old/new submissions, eviction replay and recovery. Unchanged selected versions reuse the same frame even when an unrelated image changes. A source pixel edit uploads only changed pixels and affected repeated borders. The per-Terrain 128 MiB budget counts distinct active source bytes, independently of other Terrain roots. GPU preparation uses compute and RGBA16F storage textures when available, or four RGBA16F raster attachments on WebGL2. Both entries share standalone WGSL arithmetic; raster output binds one selected array layer per attachment. The shared image-page pool keeps at least two physical layers on WebGL2, whose GLES texture target is chosen at allocation; its logical cells and source identities remain unchanged, and allocated-byte inspection includes the spare physical layer. Encoded images enter through the existing decoder before preparation and recovery publication.

`querySubmittedTerrainHeight(receipt, {entity, x, z, view?, expectedAsset?, expectedVersion?})` reconstructs canonical sampled triangles using the bytes, LOD, neighbors and pose retained by that completed submission. It does not promise bit-identical GPU floating point arithmetic. Multiple composed views require a view key; held views retain their actual surface. Eight receipts retain owned CPU height bytes. Pending, failed, unissued, stale-generation or expired receipts fail structurally. `expectedAsset` and `expectedVersion` fence the exact Terrain root and captured source version, so a held old view cannot release a replacement gameplay gate.

A normal Catalog replacement isolates incoherent terrain source extraction until the scene binds a complete candidate. `frame-submit-rejected` carries `accepted:false` only for a failed submission stage; accepted-work and completion errors keep their existing failure behavior. LOD/root changes reject deformation history and mark reactive coverage. See [Terrain](../terrain/README.md).

## Dynamic Geometry Candidate CPU Capacity

`createDynamicGeometryLifecycle(maxCandidates = 32, maxMeshBytes = 64 * 1024 * 1024, options?)` limits independent-candidate batch size for `acceptCandidates`, retained transaction count and mesh bytes separately. Omitted `options.maxRetainedCandidates` equals `maxCandidates`, preserving defaults of 32 transient transactions and 64 MiB. Each `prepare` occupies one slot; an entire group declared by `prepareCandidates` occupies one slot, while every member's mesh bytes still count toward the existing total budget and admission is whole-group only.

`prepared` entries and terminal records awaiting cancellation/retirement fences share transient capacity. After admission, `accepted` and `published` are World-resident resources and occupy no transient slots. CPU-culled or offscreen meshes need no fabricated draw receipt and do not block later fracture preparation. Resident mesh bytes, World shared references, GPU residency and existing fences remain until actual owner cleanup. Replacing the same entity cancels the old unpublished candidate; departure cancels or retires through its owner. Capacity never rejects cleanup. If many resident entries enter terminal cleanup together, new preparation waits for them to finish and release slots.

For example, default capacity allows 33 accepted candidates alongside 32 independently prepared candidates. A 33rd independent preparation rejects with `dynamic-geometry-budget-exceeded`, without changing existing records. `maxRetainedCandidates: 65` allows 65 transient transactions while independent-candidate admission still caps each batch at 32. All resident and transient entries share the mesh-byte limit; admission releases no bytes. Count limits must be positive safe integers up to 4096; complete declared groups also cap membership at 4096, and mesh bytes cap at 512 MiB. Public `validateDynamicGeometryMeshBudget(bytes)` shares byte validation with the lifecycle and Renderer construction so build tools can validate project configuration before GPU allocation. Count/byte rejection uses `detail.reason` values `batch-count`, `retained-count` or `mesh-bytes` and includes the request, used capacity, limit and candidates awaiting fences.

The mesh-byte budget bounds exclusive upload copies of candidate geometry. Source Host additionally retains only asset/dependency version credentials until candidate retirement or cancellation; it neither retains complete asset-content snapshots for each resident terrain body indefinitely nor occupies the default 128 ordinary `assets.snapshot` slots. Mesh writes, dependency replacement and release still invalidate old credentials. Upload moves only the exclusive copy, never transferring the original asset store.

`createRenderer(canvas, { dynamicGeometryMeshBudgetBytes })` forwards an explicit byte budget to the same lifecycle; omission retains 64 MiB. `renderer.inspect().dynamicGeometry.maxMeshBytes` reports the effective budget and `meshBytes` includes records awaiting retirement fences. Increasing byte capacity does not change the 32-item independent-preparation batch/transient limit, rejection conditions, retirement or device recovery semantics, and promises no frame rate. Complete declared groups retain their existing 4096-member hard limit.

These are CPU lifecycle limits, not proof of GPU residency, FrameReceipt completion or physics submission. Callers must still verify cross-owner replacement, recovery and release through actual composed paths.

## Ordinary MeshAsset / LOD Composition

The root mesh is LOD0. Each `lods` entry references a prepared lower-detail mesh
through a managed Mesh handle; `screenSize` is the absolute screen size
(sphere diameter over view height, Unreal `ScreenSize`, may exceed 1) below
which the level is drawn, strictly decreasing from near to far. Levels must share vertex layout,
index mode, submesh count and each submesh's `materialSlot`/`topology`. Producers create these ordinary MeshAssets; Renderer does not interpret their source data or generation strategy.

```ts
import type { MeshAsset } from '@forgeax/engine/types';

const lod1Handle = assets.create(lod1).unwrap();
const lod2Handle = assets.create(lod2).unwrap();
const mesh: MeshAsset = {
  ...rootLod0,
  lods: [
    { mesh: lod1Handle, screenSize: 0.25 },
    { mesh: lod2Handle, screenSize: 0.1 },
  ],
  lodHysteresis: 0.08,
};
```

Here `assets` is the AssetRegistry bound to the current World; callers supply
each MeshAsset and create the root handle with `assets.create(mesh)`. Reuse the
Renderer already attached to that World, existing MeshRenderer material handles and ordinary MeshFilter bindings. Replacement uses the dynamic geometry preparation, admission, cancellation and retirement flow above.

Each view chooses a level using its camera and `LodViewConstants`. The same entity
can use different levels in different views. Lower-detail meshes must resolve
through that Renderer's AssetRegistry and become ready. An unready level falls
back to a finer ready level, with LOD0 as the baseline. `Visibility.hidden` only controls rendering participation; it releases neither managed asset handles nor GPU residency.

When replacement also generates new lower-detail meshes, create their handles
first and reference them from the root candidate. After cancellation, invalidate
only exclusively owned assets no longer referenced by active roots. Old GUIDs
can be invalidated only after the old root leaves and relevant Renderer frames complete or retire. Entity `revision` strictly increases; `topologyRevision` cannot decrease and increases for submesh/index topology changes. Rejected admission preserves the existing MeshFilter binding.

The [LOD example](../../apps/hello/lod-occlusion/src/main.ts) uses ordinary glTF MeshAssets
with two Cameras, delayed lower-detail admission, visibility and out-of-order revisions.
[Browser](../../apps/hello/lod-occlusion/scripts/smoke-browser.mjs) and
[Dawn](../../apps/hello/lod-occlusion/scripts/smoke-dawn.mjs) verify per-view selection
from the same submission and completed frames at every stage. Actual passing evidence belongs to reports for the corresponding source revision.
Incremental inputs describes ordinary
Pack producer / Catalog preparation.

## Material Draw Observation for Completed Frames

`Renderer.observe(issuedReceipt, { include: ['draws'] })` returns actual direct
material draws from that completed frame: World, entity, submesh, admitted material
publication, pass/context/program and pipeline references from RHI capture.
Evidence comes from actual record callbacks, never inferred from WGSL names or replaced by current extraction.

Only complete provenance and capture from the same submission return `complete`.
Incomplete presentation, held views, invalid lease/view/graph, missing provenance
or capture, unsupported draw paths and limits above 64 entries or 16 KiB UTF-8
return explicit `unavailable` reasons. Direct material raster draws are supported; partial lists cannot masquerade as complete observations for other paths.

RHI Null recording proves structure and lifecycle only. GPU pixels require capture and readback on a real backend.

## Static Standard material switches

> [!IMPORTANT]
> `MaterialAsset.staticSwitches` selects a cooked feature graph. It is not a
> uniform value or a runtime shader branch. Root and child assets may author it;
> children inherit the parent choices and override only the specified keys.
> The root retains pass and pipeline-state authority; switches select feature
> code and resources within that contract. Physical layers require a compatible
> forward root when a child enables them.

```ts
const material = Materials.standard({
  baseColor: [0.8, 0.7, 0.6, 1],
  baseColorTexture: 'authored-map',
  clearcoat: 0.5,
  staticSwitches: { textures: false, clearcoat: false },
});
```

| Choice | Selected compilation |
| --- | --- |
| Optional physical layer omitted or `false` | remove its parameters, maps and evaluation code |
| Optional physical layer `true` | retain eligible authored declarations, including a zero runtime weight |
| Other switch omitted or `true` | retain the feature supported by the effective declarations |
| Other switch `false` | remove that feature's parameters and resource bindings before compilation |

Clearcoat, sheen, anisotropy, iridescence, and diffuse transmission require explicit `true` in `staticSwitches`. Authored
weights alone do not enable them. glTF import emits these choices from the
source extensions; hand-authored material sources must opt in before cooking.

The closed names are exported as `MATERIAL_STATIC_SWITCH_NAMES` from
`@forgeax/engine/types`. They cover textures, normal mapping, displacement,
clearcoat, sheen, anisotropy, iridescence, diffuse transmission, transmission,
subsurface diffusion, alpha clipping, alpha hash, triplanar projection, object-space normals,
and direct multiscattering LUT selection. `textures: false` removes authored
material maps, including their UV records, transforms, sampling and decoding.
Engine lighting resources such as shadows and IBL retain their own contracts.

For a known default Standard Surface, explicitly setting `alphaClipping: false`,
`alphaHash: false`, and `displacement: false` selects opaque shadow
coverage with position and vertex-normal bias inputs (plus skin inputs for skinned geometry). `alphaClipping: false` removes
`alphaCutoff` from the selected material ABI and gives Standard/temporal coverage
a zero cutoff. The color pass keeps its authored textures and normal mapping.
Shadow LOD, view clipping and local clipping remain active. Custom Surfaces and
explicit shadow overrides retain their own coverage; runtime zero values never
authorize this specialization.

`selectMaterialStaticContract` is the shared graph projection. Raster and ray
cooking consume its selected declarations; the existing schema and layer plan
then derive macros, layouts and program identities. The same selected contract
is published for forward, deferred, shadow and ray consumers. Authored values
remain in the source asset so another child can re-enable a feature. Disabled
maps are omitted from the variant's published texture and sampler references. A custom Surface must guard
any optional parameter access with the corresponding derived feature macro.

Stock Surfaces omit map-dependent scalar/channel fields when their maps are
absent; custom Surfaces retain their declarations. Flat color passes publish
only position/normal inputs (and color/skin inputs when selected). Their
standalone temporal helper omits disabled alpha-hash derivatives.

GPU Scene material selectors carry addresses in 16-byte units. Each selected
schema publishes its own aligned row stride. The allocator aligns each range
to that stride, and compiler lowering converts the address to the typed row.
CPU packing, reflection and the receipt derive the same ABI. Material capacity
grows independently; updates upload only changed 16-byte units. Renderer code
must consume the scene's actual material buffer size rather than multiplying
instance capacity by the canonical maximum row size.

Changing choices requires recooking and publishing the material. Unpublished
static materials fail with `material-specialization-not-cooked`, and a cooked
record that still contains disabled parameters is refused. Program artifacts
remain reusable when two choices produce identical compiled code; the material
contract receipt retains the authored static selection.

## Native GlyphText assets

`GlyphText` retains Font/text/size/color facts in the persistent scene. Font edits replace one shared fixed content root; publication and adoption never enumerate labels. View layout generates immutable geometry only when consumed, with equal Font/text/size reuse and tint-only material projection. No derived Mesh/Material asset identity or World component is created. Font atlas/sampler references remain in the existing asset closure across Workers. Picking consumes the same metric/layout kernel.

Generated layout buffers use the normal GPU residency owner with a bounded current cache and submission-fenced retirement. A previous fixed layout remains renderable after Font adoption or cache eviction. The renderer's internal `generatedMesh` input is mutually exclusive with an authored `assetHandle`; generated geometry never crosses publication as an asset.

Encoded Texture assets retain their Basis/KTX2 source bytes. Texture residency
lazily derives BC7, ASTC, ETC2, BC6H or the native fallback from device capabilities
and the source's KTX2 DFD channels (`ktx2ChannelLanes`): a two-channel `RRRG` normal
map derives BC5, EAC RG11 or RG8, a one-channel `RRR` source BC4, EAC R11 or R8;
a non-Basis BC5 KTX2 (`format: 'bc5-rg-unorm'`, `encoding: 'ktx2'`) keeps its blocks
on BC devices and otherwise derives their RG8 decode (`ktx2NativeTexture`);
material readiness reports pending during initialization/transcode. A native
(unencoded) block-compressed texture whose BC/ETC2/ASTC feature the device lacks
fails residency with `AssetError` `device-unsupported` (`detail.reason`
`texture-compression-<family>-unavailable`) instead of a device validation error.
`normalMapSpace: 'object'` reads the normal's blue channel, so a normal texture
whose resident format has none (`rg8unorm`, `bc5-rg-unorm`, `eac-rg11unorm`, or
the R-only formats, including Basis RG/R derivations) fails material readiness
with `asset-invalid-value`, `detail: { field: 'normalMapSpace', reason:
'normal-texture-lacks-blue' }`; tangent space reconstructs Z from RG. Immutable
private source captures are selected by scope, handle and content revision, never
by a mutable borrowed object. The derivative cache retains at most 256 sources
and 256 MiB, and actual GPU allocations use the existing submission lifetime.
Old/new versions can be sampled in one submission. Source admission never visits
texture consumers. Recovery prepares only the textures in the previous submitted
draw work before publishing its device generation.
Surface dynamic-input field types and byte footprints have one Types authority.
The derived layout supplies CPU write widths and generated WGSL word loads;
vec3 alignment remains 16 bytes with 12 bytes of values, and u32 stays an integer
load. Page budgets, identities, atomic writes and GPU retirement keep their existing owners.

`MATERIAL_NUMERIC_LAYOUT` supplies numeric material byte size, alignment and WGSL
type for ABI derivation, parameter modules, reflection checks and GPU Scene rows.
The distinct color alias and vec3 payload/alignment rules remain explicit.

Material residency owns texture/sampler enumeration for both ordinary frame
readiness and device recovery. Reading a material resource list never imports
recovery construction or frame recording. These queries retain the texture
missing sentinel and sampler-zero semantics independently.

### Three r184 post-processing comparison

The [same-input browser comparison](../../apps/parity/color-lighting/README.md#render-defaults-comparison)
runs production FXAA/Bloom shaders against the pinned Three WebGPU nodes. FXAA
uses linear RGB luma `(0.3, 0.59, 0.11)`, thresholds `0.0312` / `0.063`, six
search steps and subpixel blend `1`; each existing graph still owns its color domain.

Bloom remains opt-in, with threshold `1`, soft knee `0.5`, scatter `0.7` and
intensity `1`. Its extraction subtracts the threshold and its tent pyramid is
normalized. Three WebGPU uses smoothstep extraction over `threshold..threshold+0.01`,
separable Gaussian kernels and five weighted mip contributions. At threshold `0`,
strength `1`, radius `0`, the r184 truncated kernels yield uniform gain about
`2.936`; ForgeAX yields `1`. Neither `scatter` nor `softKnee` is an alias for
Three's `radius` or `smoothWidth`. These are deliberate retained differences:
copying the threshold default or multiplying intensity cannot align the spatial
response and would change ordinary scene brightness.

## Constant ambient irradiance

`Skylight.ambientIrradiance` is an additive, linear RGB irradiance value, default
zero. It is independent of `color`, `intensity`, the image source and local
reflection probes. Standard Forward and Deferred apply the Lambert `1 / pi`
conversion to the surface's diffuse response before material/screen occlusion;
it supplies no specular environment. Physical layers retain their ordinary
composition after that response. Unlit/data materials do not consume it.

The native environment snapshot and 96-byte environment uniform carry this
value through retained frames and probe selection. Removing a Skylight clears
all uniform lanes. Pending image preparation cannot suppress this independent
irradiance. The Three adapter sums camera-visible AmbientLight author values
into this existing environment owner; it does not synthesize image assets.

## Hemisphere ambient

`Skylight.groundColor` makes the diffuse environment a hemisphere, like Three.js
`HemisphereLight`: the diffuse scale is `mix(groundColor, color, n.y * 0.5 + 0.5) *
intensity` for the world-space normal `n`, multiplied by the image or Atmosphere
irradiance when one is bound. Diffuse transmission samples the opposite
hemisphere with `-n`. The all-zero default writes a disabled lane, so shading is
exactly the uniform `color` path. The uniform's last lane carries
`groundColor * intensity` and an enable flag for the material, Deferred and local
reflection-probe environments; an unavailable diffuse source zeroes it with the
sky term. Specular environment and `ambientIrradiance` are unchanged. A Three
hemisphere of intensity `I` maps to `intensity = I / pi` (solid-colour Skylight
has no Lambert `1 / pi`).

### Affine model winding

Scene transforms can contain nonuniform scale, shear and reflection. Raster pipeline
selection derives front-face parity from the model matrix without changing the authored
material. Direct color/depth/temporal draws, prepared GPU batches and shadow casters
share that rule. Shadow-view reflection composes with model reflection. A transform-only
update that changes parity invalidates the raster batch; ordinary translation retains it.
This describes entity model transforms, not independently reflected matrices inside one
instance collection.

`ShadowInvalidConfigError` takes a structured `ShadowInvalidConfigBound`
(`range`, `lower-bound` or `allowed-values`) and an optional reason. Light
validation and extracted shadow projections use the same bound vocabulary.

Renderer lifecycle listeners dispatch against the roster present at the start of the event. A listener added during a callback receives the latest event once through immediate replay; removing the current listener does not skip the next listener. The retained event is also the replay-availability fact.

## Material output and shadow projection

Unlit and Standard accept `alphaMode` (`preserve`, `opaque`, `premultiplied`) and
`renderState.alphaToCoverageEnabled`. Coverage and hashing run before output
alpha conversion. A numeric vector value shorter than its schema slot keeps the
declared default for the omitted trailing components in every material row and
UBO writer, so an RGB `baseColor` keeps alpha 1 (Three's default `opacity`)
instead of presenting transparent on a premultiplied canvas. Alpha test discards
at equality; smooth coverage uses fragment derivatives. Independent Unlit `alphaTexture` uses `alphaChannel` (green/1 by
default); the Three r184 WebGPU adapter selects red/0, matching MaterialNode.
Unlit's declared schema owns its material layout, including boot, skin and shadow
pipelines. Normal visualization retains its raw-data default; `encoding: 'display'`
opts into inverse sRGB before the camera's display encoding.

`shadowAlphaMode: 'texture'` selects texture-only shadow coverage independently
of surface opacity, vertex alpha, alpha hashing and alpha-to-coverage. The native
default remains material coverage. Standard IBL evaluates dielectric and metallic
multiple scattering separately, then mixes the responses; diffuse energy
conservation and Physical specular F0/F90 use the same data in Forward and Deferred.

Directional/spot shadow projection can use an authored matrix instead of the
native fit. Point shadows retain their submitted origin when frozen. Per-light
caster masks intersect `ShadowParticipation.channels`; display-camera visibility
can be independent from casting. The renderer retains final depth and VSM moment
layers across graph rebuilds and captures, committing updates only with the
submission. Frozen captures import retained content and issue no caster draws.
VSM adds two separable RG16F blur passes for updated directional/spot views;
unused VSM allocates no moment targets. Native CSM fit, geometric receiver bias
and default shadow filter are unchanged.

The private presented-draw recorder exposes its live GPU selection through an
explicit reader consumed at record completion. Published draw records retain a
detached selection value; internal callback identity is not a selection key.

### Instance upload workspace

Geometry storage-instance ranges, transparent fold uploads, sprite Instances
and interleaved SpriteInstances pack into Render World frame scratch. Their
last CPU reader is synchronous `queue.writeBuffer`; GPU buffers, accepted frame
snapshots and previous-instance identity columns keep their existing lifetimes.
Packers require exact caller-provided output windows, including nonzero byte
offsets, and initialize every lane. Low-level standalone record calls open a
synchronous scope; ordinary recording joins its existing Render World scope.

The ECS arena budget covers the cumulative scratch requested in that scope,
including multiple views/passes; it is not an unbounded allocation bypass. A
failed admission publishes no successful upload revision and can be retried.
GPU completion never reads these CPU staging bytes. Test queues retaining an
upload must copy its exact view window before returning.

## Features in capture faces

`RenderFeature.capture` (`'display-only'` default, `'all'`, or `{ faces }`)
decides whether a Feature plans work for capture faces. The planar mirror face is
a Feature view (`renderer:capture:planar:<display>`) whose plans are projected
into the face graph after its scene passes (`record/capture-face-features.ts`).
Probe and cube faces are not yet wired. Faces with `sampleCount != 1` record no
Feature work.

## Runtime GPU texture generation

Ordinary material texture bindings accept the independent `GpuTextureAsset` (`gpu-texture`) alongside byte-backed `TextureAsset` (`texture`), through the existing
residency cache. Its generator sub-owner prepares pipelines, records finite raster
graphs and GPU mips before scene consumers in the physical frame's normal submit.
Inputs are explicit graph ports. Related outputs share one generation lifetime;
updates preserve the accepted group while preparing a candidate. Invalidating sibling material bindings releases only their leases; the generator state owns group replacement and retirement. Queue completion
accepts the whole group, stale work cannot publish, and unused resources retire
after their last GPU use. `Renderer.inspect().textureGeneration` exposes group
status, accepted/candidate generation, error and reserved bytes on request.
2D generators can read an intermediate `r32float` field with unfilterable
texture bindings when float32 filtering is unavailable. The generator uses a
256 MiB reservation budget per Renderer; unsupported graphs fail explicitly without CPU generation.

GPU normal/roughness mip filtering uses the [assets-runtime filter contract](../assets-runtime/README.md#gpu-mip-generation). Its temporary GPU images join the same 256 MiB old/candidate/setup reservation and retire at the submission fence; admission requires two MRTs, 12 bytes/sample and renderable half-float. It adds no recurring scene pass.

## Source-template feature readiness

A source-template material declared by an optional Render Feature is validated
as a declaration at boot. The existing material readiness path prepares its
actual selected draw lane; the feature roster alone does not precompile every
unused particle/geometry family. Precompiled publications retain their existing
module prewarm route.

Native TAA, motion-blur and depth-of-field programs register renderer-owned
immutable post-process declarations whose source prepares on consumption. Empty
frames, parameter-buffer recovery and retirement do not read an unused source.
Prepared sources reuse the same ShaderRegistry CPU facts and device module
readiness path as ordinary post-processes. This does not defer currently used
fog or reflection dependencies, and does not claim every global utility bundle
has migrated to demand-driven preparation.
### Camera distance-field outlines

Set `Outline.distanceField` for HDR distance-field compositing before bloom.
The camera owns separate coverage, focused, accent and large-object entity
collections. Native coverage passes preserve material cutout/deformation and
classify each channel against scene depth. JFA+1 propagates exact pixel seeds
(byte-packed integer coordinates avoid half-float coordinate loss at 4K/8K).

Named distance-field settings control fractional pixel width, opacity, exterior
glow, accent breathing, focus/large scaling, distance reduction and linear-depth
occlusion tolerance. Supply world AABBs in `objectBounds` to restrict the
processing region; up to sixteen `fadeBounds`/`fadeValues` pairs fade objects
at the nearest seed. Overlapping fade rectangles use their minimum fade.
The caller supplies the presentation clock in `time`; this does not change
simulation time. The existing integer-width Outline path remains the default.

### Camera-depth custom Standard Surfaces

`Materials.standard({ surfaceModule, parameters, values, sceneDepth: 'before-pass', ... })` explicitly selects the native view/depth binding contract (`View` at group 0 binding 0, depth at binding 1). `sceneDepth: 'read-only'` selects the read-only attachment version instead. The Surface retains Standard lighting and material inputs. Depth-dependent Surfaces produce only the forward color pass; deferred and shadow derivatives must not sample a camera depth snapshot. Conflicting declared passes are rejected. This declaration travels through normal material cooking and ABI publication; it does not expose a device or private render host.

### Explicit CPU texture residency

`renderer.prepareTextureResidency(world, textureHandle)` prepares a live
CPU-backed `TextureAsset` from a World already attached to that renderer. Call it
on an alive renderer outside frame preparation. It returns a structured
`TextureResidencyError` on invalid ownership, source content or upload failure.
It does not discover a scene, compile its pipelines, draw, or wait for a frame.
The current GPU cache and source revision govern reuse and updates; old borrowed
allocations drain through their existing leases. Generated mip chains submit
only that texture's cache-owned blits, retaining its allocation through physical
queue completion. Sibling projection/generator/mip work remains queued for its
own consumer. Rejected submits leave mip work available for retry. The caller
retains the asset; detachment, asset
retirement and device generation keep their normal ownership boundaries.

### Opaque receiver composition before media

`RenderFeature.placement: 'before-medium'` and the corresponding scoped work
placement run after opaque lighting in the Standard Forward/Deferred lanes,
before Single Layer Water and ordinary transparency. This scene work remains
active when optional camera post-processing is disabled. The host supplies the
current lit scene color/depth and existing receiver visibility inputs. An effect
can write an intermediate graph texture then copy it back to the declared scene
color, preserving distinct sampled and attachment roles.

Fullscreen `additionalTextures` may contain exact SceneData tokens and
`RenderFeatureTextureReference` values, declared in the pass `sampledTargets`.
Integer normal inputs use `reads: [{ key: 'normal', sampleType: 'uint' }]`.
Prepared binding snapshots retain immutable SceneData token authority and include
its view/plan/device/surface owner in equality. A selected Deferred
`standard-gbuffer/2` writer receipt qualifies actual normal/depth coverage,
including canonical Terrain; missing or incompatible writers still fail closed.
Forward consumers retain their separate supported surface producer contract.
No receiver selection, illumination algorithm or caustics policy belongs here.

With temporal AA, `before-medium` also exposes the optional
`temporal-reactivity` logical attachment. It aliases the current renderer-owned
`temporal-v1` texture; it allocates no additional texture or history. An animated
color producer can include it as an MRT attachment with `loadOp: 'load'`,
`writeMask: 8` and alpha `max` blending. Only alpha is writable through this
contract: preserve geometry-owned velocity/depth RGB and existing stronger
reactivity. Mark the complete bounded animated receiver domain, including dark
samples that must clear old highlights; leave unrelated pixels at zero. Later
nearest-medium geometry owns its covered pixels. No-AA/MSAA rosters omit this
alias, so the producer must retain its ordinary single-color entry.

For animated fullscreen uniforms, keep `params.defaultValue` fixed and supply
`frameParams` on the fullscreen program, including explicit raster passes.
Those bytes are validated against `params.byteSize`, uploaded from the current
accepted frame and excluded from graph/shader identity. Changing defaults to
carry a clock would instead change program topology every frame.
