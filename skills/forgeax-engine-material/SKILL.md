---
name: forgeax-engine-material
description: ForgeAX MaterialAsset authoring and visibility route. Use when creating, loading, or debugging materials, textures, lighting response, or material readiness.
---

# forgeax-engine-material

[Simplified Chinese](SKILL.zh-CN.md)

Optional River `transitionContinuity` uses the accepted end-spline position and
actual current-generation Ocean coverage adjacency. Author finite meter reach
and blend width; the complete shared triangle is closed inside the inner reach
and upstream height is retained outside support. The derived support includes
adjacent ordinary patches of the same River and shares its target wave row,
without changing their material. Source flow/depth remain
native/query-owned. WaterMesh v8 keeps a 96-byte record and adds a `WCN1` numeric
support offset in byte 92; vertex and fragment share its original-grid policy.
Use `material-pack-cooker/7` to recook. Compiled publications use `material-cook/5`.
GPU traversal, independent Baked depth, custom deformation and independent
advanced displacement are outside this initial continuity contract. See the
[owning Water contract](../../packages/water/README.md#optional-terminal-surface-continuity)
and execute the nearest production Dawn gate before claiming pixels accepted.

## Contract index

## Water Material Entry

For a new open ocean, choose Engine Content's `ocean-surf` and
`ocean-surf-lod` materials for the Ocean and Ocean LOD slots. The preset
uses the runtime-generated `surf-foam` texture and analytic crest foam
persistence. Existing Ocean materials retain their established asset identities.

For coast integration, use the [R8 entry](../../apps/water/r8-integration-acceptance/README.md).
For missing water after Mesh storage changes, inspect actual WaterInfo work and
the accepted immutable dependency. Runtime attribute arrays are layout declarations;
Water consumers read canonical position/color windows from the Water snapshot
owner. Keep the R8 Browser surface gate in ordinary CI: real Pack publication,
sixty completed frames, current WaterInfo/draw receipts and ocean pixels.
For shared material publication programs, preserve the complete Pack-owned
compiler context key; identical artifact bytes do not identify a pipeline selection.
Capability support does not establish an assembled branch or reference parity.
Keep Q0, appearance replacements and optional R6 simulation independent; missing
contact foam does not authorize a replacement mesh or enabling another branch.
For WaterMesh source revisions, an unchanged Body can appear in both retained
and current WaterInfo targets. Material binding must resolve its accepted draw
key to the complete cohort; Body identity alone does not select an instance range.
Accept a mode only when completed receipts agree with its current Body/Zone,
WaterInfo, mesh and graph generations. Read current Renderer state separately
from the last submitted inspection, and preserve failed recovery attempts.
River spline edits require a complete re-cooked geometry closure; replace the
accepted payload through Assets rather than patching cooked spline fields.
For a mounted source-owned River, a saved collision disable or re-enable must
commit with its matching Native receipt; a failed empty retirement preserves the
accepted Water source and collision so the same saved change can retry. A
material/source-version rebind retains the existing Bake and Native receipt
when collision geometry and the full Scene matrix are unchanged. Replacing the
River with another Water Body kind requires unmounting it, waiting for Native
source retirement, then mounting the replacement.

For shallow and spectral simulation work, start with the
[Water owner entry](../../packages/water/README.md#advanced-simulation-entry).
The opt-in `mode-projected-gravity/1` World OceanPatch uses its `materialGrid`,
`materialNormal`, `foam` and `mapping` through the additive shallow material
slots. Its mapping marks residual-only input: preserve Terrain depth and Body
flow. Its uniform linear-wave depth is not a Terrain sample. Qualify the actual
domain, grid, slabs, depth, velocity and time configuration.
Select the saved `WaterShallowCollider.dispersiveMotion` source role explicitly:
full displacement for entry objects, surface transport for floating hull motion.
Surface transport exports water from the current submerged union's facing boundary
using native horizontal velocity. Its conservative flux drives bow and side waves;
stern retreat and passive buoyancy heave are not entry waves. Prove source location,
two-sided propagation and stopped decay, not merely nonzero height or foam. Native receiver identity excludes
only its own source from buoyancy; preserve the complete visual field and external
entry waves. Read the Scene source contract and prove actual default-scene idle,
entry and sailing behavior; source-off controls cannot establish that acceptance.
For an exaggerated entry diagnostic, author the finite nonnegative recipe
`entryWaveMultiplier` (default 1). It scales the full-displacement source in both
visible waves and external buoyancy fields, independently of sailing transport.
Do not replace it with a material-only height or normal gain when testing forces.
For stronger sailing waves, author the independent finite nonnegative recipe
`surfaceTransportMultiplier` (default 1). It scales conservative bow/side transport
in visible and external receiver fields before evolution. Preserve source velocity,
geometry and stopped decay when comparing gains; foam is a separate emitted history.
Local free waves dissipate in the owning Engine solver, including receiver fields.
For a localized momentum input, use `OceanPatch.enqueueWaveImpulse` with world
XZ, cell-resolved radius, signed vertical velocity and native time. The same
gravity field owns displacement, normal and foam; the impulse has zero net
volume. The author owns incident-energy calibration. A `sourceReceiver` keeps
that input out of its own buoyancy while preserving other receivers. Complete
submission consumes queued inputs; discard/pause retains them and reset clears
them. Read the Water contract and validate actual propagation with background
waves present. This linear input does not imply a nonlinear impact solver.
The optional positive `waveDampingPerSecond` defaults to 0.35/s; scene recipes
may tune the rate. It attenuates nonzero Fourier modes by elapsed time while
conserving mean displaced water. Foam has separate coverage decay, and surviving
slopes may emit fresh foam; diagnose both wave energy and emission before tuning
lifetimes. Background Gerstner crest foam is independent: inspect the submitted
compression minimum/range against the actual wave distribution before changing
material power/boost or local-wave foam.
Cold GPU preparation must retain the latest visual-probe contact state, not
accumulate every stationary native step into the pending foam queue. Preserve
held-frame samples, source acknowledgements and discrete Physics entry events.
An enabled explicit hull contact-probe source takes precedence over implicit
pontoon foam for the same native root/generation. Preserve pontoon forces and
the geometry-driven wave field; roots without probes retain their foam fallback.
Shared contact and residual-wave foam supply bounded coverage. Their material
response retains the authored foam texture's gaps and stays bounded by that
coverage before material amount/depth fade. Legacy height power and boost belong
only to the legacy response; do not tune a demo to compensate for mixed semantics.
Use ordinary loaded `water-advanced` recipes: a mounted Body owns shallow
simulation and one World owns OceanPatch. Bind their output names through
`renderFeatureTextureSource` in material texture values, with independent
`waterShallowSimulation`/`waterOceanPatch` static switches. River Bake publishes
ordinary Pack recipe/texture outputs before the current Body accepts its query
grid. A texture preview or stage name does not prove completed GPU bytes;
use the [R7 project](../../apps/water/r7-advanced-shallow-bake-fft/README.md) for
the built-in defaults, authored configuration and supported simulation inputs.
Bind shallow `materialGrid`/`materialNormal` frame atlases and 2x2 Mapping
(current row 0, previous row 1). Atlas halves contain current then previous;
canonical RTs and stage captures retain their original dimensions. Deformation
clamps within each frame before its atlas offset. Render owns GPU history
copies and reset seeding. WaterBody Fade uses explicit `startFadeSeconds` in
the depth solver; it is not a material fade or a River stage.

For geometry-driven visual detail, use only the `configurationVersion: 2`
`mode-projected-gravity/1` recipe with its required closed
`visualNormalDetailFft` block; include that block's noise GUID in the ordinary
recipe `textureGuids` closure. Bind the same-World `visualNormal` output to the
visible River material's `NormalDetailTex`, using world XZ projection with its
authored `WPOWaveScale` and `BakedWaterSimSize` mapping. RGB is signed +Y-up
normal data and A is raw visual height. Keep both channels out of CPU queries,
WaterInfo, foam, collision and buoyancy. Follow the [Water owner contract](../../packages/water/README.md#advanced-simulation-entry), and require a submitted visible-draw receipt and paired pixels for runtime acceptance.

For R4 foam, inspect actual `meshMaterialBindings[].waterFoamInputs` to pair
accepted static-map GUID/versions and effective material switches with the
view graph's reflected FoamRT consumer and initializer. Static BeachFoam maps,
optional fluid RT and Baked refs are independent inputs. Disabling an R6
producer retains the default no-simulation semantic target and static maps.
Use `foamVelocityMPerSec` for authored foam-detail advection; keep simulation
coverage and history coordinates anchored to their producer. For local Shallow
fluid over terrain, configuration version `2` emits free-surface displacement
and retains signed compression. Version `1` preserves legacy kernel semantics.

Use the mounted Engine Content `EngineContent.water.materials` GUIDs or author
ordinary root/child assets with `buildWaterMaterialFamily`; Body slots and the
independent deformation/system-input contracts are in the
[Water README](../../packages/water/README.md#material-family). Standard,
single-layer-medium and single-layer-water Forward Surfaces are compatible
Body routes. Deformation is optional and never inferred from a shader name.
Keep shared-root and one-Body child edits in the existing Asset publication
owner; a failed replacement must retain its complete accepted closure.
Generated River/Lake/Ocean static meshes consume the Body LOD slot through
ordinary mesh defaults. WaterMesh and Custom overrides consume surface routes;
Body fixed fallback depth belongs to the Body payload, not material values.
Water data-source switches are static material choices: Baked data availability
never enables `waterBakedSimulation`. Fixed velocity, height and depth have
independent switches; a no-Info surface velocity otherwise consumes its real
vertex flow. Generated River LOD meshes carry that flow through the ordinary
color stream and material color variant.
`waterVertexMapping` independently selects vertex height mapping; it defaults
to true and does not disable fragment WaterInfo/Baked reads or waves. Stock
Custom/LODs/far/HLOD disable mapping. `waterDynamicBoundsClip` defaults to false
for arbitrary roots; the stock root/three native LODs enable it while
Custom/far/HLOD bypass it. Keep these authored choices independent and re-cook
with the current producer; never infer them from a family name.
River flow normals use `riverNormalTilingM`; Ocean BeachFoam uses independent
`foamTilingM`. Preserve both fields on River-to-Ocean materials.
Transition masking uses the ordinary inherited
`waveVelocityMaskThresholdMPerSec` value, default `1 m/s`; the selected default
deformation requires its `f32` declaration. Vertex-flow fallback additionally
requires `maximumFlowVelocityMPerSec: f32` unless fixed/Baked velocity wins.
Repair the named field on a structured cook rejection and re-cook.
Stock Water recomputes complete Gerstner normals per fragment. The source Body
owns height/depth/velocity; a transition target owns wave phase/time/range.
Far Ocean tiles retain the owning Ocean's original baseHeightM - maxWaveHeightM
placement. Keep explicit saved levels and conservative culling bounds independent;
view-window selection must not introduce automatic mean-plane placement.
Phase and depth exclude WPO, while pixel transition velocity uses post-WPO
position. Custom deformation normals remain authoritative.
Custom defaults select fixed height/depth and vertex velocity; fullscreen
underwater's vertex fallback decodes the actual white post-process VertexColor.
Ocean foam uses the Content 3D volume and a RenderGraph-owned FoamRT, never a
static replacement texture. See the Water README for no-simulation target
initialization, channel values and resource lifetime.

## Lighting asset entry points

Use these entry points:

1. Declare a one-sided rectangular light with `RectAreaLight`; `width` and `height` own its dimensions, and the optional `sourceTexture` (a 2D `TextureAsset` of any size: rgba8/bgra8 sRGB or linear, r8 grayscale, rgba16float/rgba32float clipped to [0, 1] take the CPU projection; KTX2 BC/ETC2/ASTC block formats are resampled from level 0 on the GPU, which needs compute and the device compression feature, otherwise one `feature-not-enabled` error and a white slice) tints diffuse and specular like Unreal's SourceTexture. u follows the light's local +X; an absent handle is uniform emission. Show the same image on an emitter quad yourself; the light does not draw its surface.
2. Bind `iesProfile` on `PointLight`, `SpotLight`, or `RectAreaLight`. Point/Rect use Transform orientation (+Z polar axis, +X toward +Y azimuth); Rect modulates its existing LTC result by the center-to-receiver direction. Spot retains `direction`, `rollDeg`, and its optional `cookie` (`TextureAsset`). IES shapes emission independently of occluder shadows; a pedestal lamp can set downward emission to zero. See [IES directional emission](../../packages/render/README.md#ies-directional-emission) for source format, capacity, and consumer limits.
3. Declare 27 `irradiance` values and `radius` through `LightProbe`; GPU slots, LTC, and the probe registry are not public API.

author -> publish -> admit -> accept -> verify are evidence stages. The IES producer creates cooked `IesProfileAsset` at build time; runtime loads it by GUID. Follow `.code`/`.detail`/`.hint` back to the producer for rebuild; fallback is not verification.

Keep one MaterialAsset subject and one Pack publication. Runtime bool/value
data, composed module slots, and a closed compiler context are inputs; macros,
feature defines, runtime cooking, and app-local fallbacks are not. Trace
`materialContractDigest`, `sourceClosureDigest`, `layoutIdentity`,
`programIdentity`, `cookIdentity`, and `materialPublicationIdentity` from
`current` to `generation`, repair the first producer divergence, cold-cook the
same GUID, and verify receipt, artifact, and provenance.

> [!IMPORTANT]
> The visible-object recipe is `MeshFilter` + `MeshRenderer` + `MaterialAsset`. Author one material payload, cook its effective contract, load it by GUID, and allocate the World handle. The recovery route is structured error inspection. Do not create an app-local shader artifact or bypass an engine resource defect in a demo.

## Three source authoring

The root `UniformsUtils.clone/merge` export retains the original r187 CPU semantics
and constructor family. It does not enable GPU addons. Custom
`Material.onBeforeCompile` hooks fail with `three-migration-required` and a material
UUID: migrate their surface logic to cooked WGSL/MaterialAsset authoring and
lighting/pass logic to the native owner. Ordinary default hooks remain admitted.

Use `@forgeax/engine/three` and its public addon subpaths together so CPU geometry,
skeleton cloning and surface sampling retain one constructor family. The 88 CPU
addon subpaths also include rounded/parametric/convex/text geometry, Font/STL/PLY/
XYZ parsing, OBB/Octree/hulls/capsules, noise/curves and SceneUtils; modifiers,
Decal/Teapot/ParametricFunctions, OBJ/MTL/HDR loaders, OBJ/STL/PLY exporters,
clip/CCD IK tools, camera/color/geometry utilities, Lut and geometry helpers. They import no
native renderer or cooked programs. Parsed geometry retains normal material and
topology admission; Points consume RGB/RGBA colors through the existing native tint stream,
including normalized attributes and published color edits; Lines still reject
vertex colors. Lines/Points UV and point-coordinate texture paths remain rejected.
OBJ/MTL retain CPU Phong materials: choose a supported native material explicitly.
HDR parse does not install environment/PMREM; modifiers, exporters, IK and clips
need explicit calls. SimplifyModifier initializes its original embedded CPU WASM
module on import; await modify(). PLYExporter can return data without a callback. CPU OBB/Octree queries do not create native physics bodies.
Additional paths include FBX/SVG/BVH/PCD/VTK/MDD/PDB/NRRD, TGA/DDS/KTX/EXR/IES,
Cube/3DL LUT loaders, NURBS, LoftGeometry, ConvexObjectBreaker, color-space/HSV
and radix-sort utilities. Convex cut outputs are nullable Mesh references; radix
sort accepts Uint32Array and caller-owned matching scratch. VTK/NRRD parse byte buffers; VTK needs no path argument
and retains its deprecated r187 sniff limit. NRRD segmentation is an explicit void
setter, and parser helpers are private. HSV output uses h/s/v and retains its
caller-owned target. SVG parsing needs DOMParser. Select supported materials on
FBX meshes; CPU volume/LUT/IES/BVH data do not install native systems, and convex
fragments do not create physics bodies. Compression keeps existing device gates. The
[Three package contract](../../packages/three/README.md) owns the supported
material inputs and shared-World lifetime; source-backed objects retain their
source authoring authority. Matcap alpha coverage uses ordinary UVs independently
of its sphere lookup, through existing native alpha bindings.

Controls also include Arcball/Drag/FirstPerson/Fly/Map/PointerLock/Trackball/Transform;
Fly/FirstPerson update requires caller delta, and controls must be disposed. Original
DOM listeners and optional Arcball inertia remain; no Engine frame driver is added.
Transform gizmos retain native rejection for nonfinite renderOrder; CPU attach/mode
state does not establish editable native gizmo support. SelectionHelper accepts a
DOM canvas host; SelectionBox is a CPU query. Collada/AMF/3MF parsing needs DOMParser,
VOX parse can be undefined with a nullable scene, and AMF converts units to millimeters.
AnimationPathHelper uses UUID position tracks with optional line/points. GLTFExporter
texture-free JSON/GLB round trips are verified, not compressed texture export.
SceneOptimizer explicitly rewrites/disposes source meshes and uses existing CPU
BatchedMesh expansion; do not infer a GPU batching or FPS improvement.

For r187 canvas state, use `renderer.getCanvasTarget()` as the size/DPR and
viewport/scissor authority; `setCanvasTarget` accepts another target for that same
canvas. Keep a full viewport and full or disabled scissor. setRenderTarget(null,
face, mip) preserves default-framebuffer metadata for state save/restore (face
0..5, mip nonnegative safe integer); omitted selectors reset to zero. Non-null
render targets remain unsupported. Framebuffer texture
objects need a native attachment lease and are rejected as ordinary images.
StorageTexture/StorageArrayTexture/Storage3DTexture are CPU descriptors only and
are rejected before pending-image allocation. Explicit NodeLoader registries
load original node identities; loaded scenes use the same material admission.
Node/material registries accept constructors without a cast; NodeLoader loads a
single Node. Preserve IOR through an explicit iorNode for serialized node scenes:
r187 omits ordinary IOR. The existing IOR=1.5 native transmission pixel gap stays
unqualified; do not infer general refraction equivalence from the IOR=1 fixtures.
CPU node authoring preserves original data and identity. Import TSL functions
from `@forgeax/engine/three/tsl` or the main facade's TSL namespace to keep one
constructor family. Basic, Lambert, Standard, Physical, line, point and Sprite
NodeMaterial models project colorNode/opacityNode from original UniformNode or
ordinary 2D TextureNode leaves through existing native values and bindings.
Uniform colors accept Color/vec3/vec4, opacity accepts a bounded float; selected
node inputs replace the corresponding color/map or opacity/alphaMap. Caller value
updates are read on the next draw. Lambert/Standard/Physical also project uniform
emissiveNode; Standard/Physical project uniform roughnessNode and metalnessNode.
Physical additionally projects uniform clearcoat, clearcoat roughness, sheen,
sheen roughness, specular intensity/color and IOR node inputs. They replace the
ordinary values and maps, using the same native parameters; see the README for
numeric bounds. Physical also projects uniform iridescence amount/IOR/absolute
thickness, transmission, thickness, attenuation distance/color. Transmission
node presence, including value zero, selects sorted transparency and double
passes; ordinary values/maps are replaced by the selected inputs.
SpriteNodeMaterial also accepts uniform positionNode (Vector3), rotationNode
(finite float) and scaleNode (positive finite Vector2). Source positionNode is
inherited into scene overrides; override rotation and scale stay selected.
LineDashedNodeMaterial accepts uniform offsetNode, dashScaleNode, dashSizeNode
and gapSizeNode through existing lineDistance projection; dashSize > 0 and
gapSize >= 0, with signed/zero scale. Transform-only edits reuse material assets.
`anisotropyNode` remains outside the admitted uniform-node surface. Use the
ordinary Physical `anisotropy` and `anisotropyRotation` inputs for brushed metal.
Normal/Matcap and unlisted graph fields retain null inputs. No node callbacks, operators, ConstNode, Fn, custom UV/LOD,
precision override, attachment sampling or runtime graph compilation is supplied.
Use ordinary color for fixed values. Existing topology and material boundaries
remain; Physical texture recipes use the effective input selection and may need
an explicit build-only cook. Reject unsupported inputs before publication.

Exact MaterialReferenceNode / TSL.materialReference leaves can read one direct
material property with an ASCII identifier name as float, Color/vec3 or vec4, through the same supported surface
fields, model restrictions, bounds and map replacement as uniforms. With no
explicit target, the current selected material or instance owns the value; an
explicit material target replaces that selection. Replace instance properties for
independent values. Source node caches and NodeFrame are never updated. Sprite
pose remains UniformNode-only. Paths, arrays, textures, arbitrary reference
graphs, custom hooks and missing/incompatible values fail before publication.
Reference JSON hydration is not supplied. CPU Phong/Toon/SSS/Shadow/Volume/Line2
models, Basic/StandardNodeLibrary, Lighting and NodeMaterialObserver are original
CPU APIs; they add no native model or renderer subsystem. Unmatched library
fromMaterial returns null.

Exact ReferenceNode, ReferenceBaseNode and UserDataNode leaves can also read an
explicit object or userData store with the same direct-property value contract.
Object/Base read object; UserData reads userData. Replacing the selector or value
is observed without updating stale node/reference caches. Shared stores share
parameters; separate material bindings can use separate stores. Native systems
may maintain these ordinary objects; projection adds no entity mirror or per-object
material variants. Implicit frame.object / frame.object.userData references remain
rejected, as do Sprite pose, paths, arrays/buffers/textures and custom hooks.
GLSLNodeParser, RTTNode, ReflectorNode and ToonOutlinePassNode are original CPU
parser/descriptor APIs. Their target/view/cache/dispose behavior adds no native
RTT, reflection or outline execution; the three pass/texture leaves are rejected.

NodeMaterialInstance retains an original shared NodeMaterial definition and
independent ordinary instance values. Assign a new Color for independent colors;
initial object values are shared. Edit node inputs on the definition, then mark
its needsUpdate when changing graph shape; uniform value edits need no new graph.
Basic/Standard/Sprite/dashed instances use existing native projection and handles.
Sprite sizeAttenuation is definition-owned; the original instance omits its
prototype accessor. A distinct instance used as scene override is rejected before coverage projection.
Physical instances, nested/custom definitions, shader-hook
changes and arbitrary materialReference graphs remain rejected. CPU environment,
viewport, pass, shadow and velocity descriptors do not supply their GPU execution.

## Shadow receiver bias

For a bright patch on a shaded surface, first capture the failing frame through
RHI Debug. Inspect the receiver, shadow-map depth and actual light UBO before
changing roughness, emission or shader code. Directional/Spot `depthBias` is a
normalized light-depth offset (default `0.00001`); it is not the Point shadow's
world-meter bias. A large normalized offset grows with the cascade depth span
and can erase an overhead occluder. Start from the component defaults, then
verify both the occluded surface and a directly lit control for self-shadow acne.
See [directional shadow units](../../packages/render/README.md#directional-shadow-quality-author--inspect--recover).

Generated Standard/Unlit casters preserve authored culling (`back` by default),
so their maps retain the light-facing entry depth. Exit-face-only maps can
misclassify receiver/filter samples inside a touching solid as lit. Keep
double-sided materials and explicit custom ShadowCaster state as authored;
point-face projection winding has a separate correction. Run the shared
`cube-plane-shadow-contact` Browser/Dawn regression for a contact-gap change: it
checks the central contact band and exposed ground/top controls in both render
paths, rather than accepting a single dark pixel or zero bias.

## Color-lighting parity handoff

For a direct-light material issue, use the [color-lighting parity entry](../../apps/parity/color-lighting/README.md), then follow its status recovery map. The `SceneCase` and `CaseReport` schemas are the report contract; repair the named material or producer owner and rerun the same case. Record a missing producer capture as missing, not as a material pass.

## Direct-light parity entry

When a visible material is used by a direct-light parity case, start with the
revision-pinned
[`three-r184-finite-range-authority.json`](../../apps/parity/color-lighting/cases/direct-light/calibration/three-r184-finite-range-authority.json)
and its executable authority test. The entry is `ready` only with a matching
Three revision/source hash, fixed config, and complete expected samples;
missing fields mean `blocked` and require evidence recovery.

The shared light vocabulary is:

| Field | Public meaning |
|:--|:--|
| `DirectionalLight.intensity` | Lux in a one-world-unit-per-meter scene |
| `PointLight.intensity` | Candela with positive meter range or no cutoff |
| `PointLight.decay` | Finite nonnegative f32 distance exponent; default `2`, `0` keeps only the range window, fractional values such as `1.4` are supported |
| `SpotLight.intensity` | Candela with meter range and KHR cone mapping |
| `color` | Linear RGB, without a global compensation factor |
| `cosInner` / `cosOuter` | Snapshot fields derived from imported cone radians |
| `direction` | Extract-normalized world direction consumed by both pipelines |

The runtime range factor is the Three r184 squared window
`clamp(1 - (d / c)^4, 0, 1)^2`; KHR's unsquared curve remains an import/reference
falsification and must not be used as the Forge runtime curve. Exposure belongs
to the camera tone/output stage after lighting, so material authoring and light
intensity do not receive an exposure multiplier.

Point decay reaches surface lighting, scene captures, volumes, and ray reference
through the same light slot. Existing consumer near-light safety floors remain;
this is not full-distance Three parity. See the [Render contract](../../packages/render/README.md#direct-light-parity-contract)
for validation and attenuation details.

For diagnosis, run the authority and light-snapshot tests, inspect the
normalized snapshot and its buffer projection, then compare independent
browser WebGPU and Dawn captures. Preserve the case `provenance`, named
`captures`, raw hash, analytic/ROI metrics, and `CaseReport.verdict`. Do not
replace a missing engine path with a custom mesh, fallback shader, or app-local
light profile.

## Optional physical features

Choose the material factory by consumer. Meshes take `Materials.surface(...)`; a `ProjectedDecal` takes `Materials.decal(...)` and projects only its declared color, normal and roughness channels. Publish a cloud with `Materials.volume.cloud(...)` in a Pack and assign its handle to the cloud layer. Publish a fullscreen shader with `Materials.postProcess({ module, reads: ['color', 'depth'] })`; omit `reads` for a color-only module. Assign loaded handles in order with `world.set(camera, Camera, { postEffects: [grade] })`. See the [material domain contracts](../../packages/render/README.md#material-domains).

Select native root lighting with `Materials.surface({ shadingModel, ... })`. Use `unlit` for light-independent color, `default-lit` for Standard PBR and `clear-coat` for lacquer. The clear-coat model selects its own compiled layer. Use `clearcoat` and `clearcoatRoughness` for coverage and width. Use `two-sided-foliage` for a two-sided leaf with backlighting and `cloth` for fabric with directional fuzz. Foliage accepts `diffuseTransmission`, its tint and vein mask. Cloth accepts independent `clothWeight` (0 to 1), `sheenColor` and `sheenRoughness`. Named foliage keeps front reflection and adds wrapped, view-dependent backlighting. Standard glTF diffuse transmission splits the diffuse energy. The model selects its own switch and all lit models accept custom Surface modules.

For hair cards use `Materials.surface({ shadingModel: 'hair', baseColor, baseColorTexture, alphaCutoff: 0.48, roughness: 0.35, backlit: 1 })`. Provide root-to-tip mesh tangents or map this direction to increasing U. Compare the procedural ponytail at `?shadingModel=hair&lights=back` with `hair-base` or `hair-no-backlit` under the same light.

For tinted glass panes use `Materials.surface({ shadingModel: 'thin-translucent', transmittanceColor: [0.94, 0.4, 0.068] })`. Assign one material to each single-sheet mesh. Linear RGB controls the transmitted light, `surfaceCoverage` fades the whole sheet, and `coatingOpacity` adds diffuse coating. Compare the procedural cabinet at `?shadingModel=glass-thin` and `?shadingModel=glass-alpha`.

For opaque wax and jade, choose `shadingModel: 'subsurface'`. Set the transmitted hue with `subsurfaceColor` and density with `subsurfaceOpacity` (0 to 1). A white backlight makes the model easy to inspect. For screen-space diffusion, use the separate Deferred radius/weight profile. The procedural `wax` and `jade` studio samples each include a matched Default Lit control.

For low-level assets and existing Standard authoring, enable clearcoat, sheen, anisotropy, iridescence, or diffuse transmission through `staticSwitches: { feature: true }`
in the authored root or child, then cook and load that selection. Omitted
choices disable these layers; a scalar weight is runtime data. An explicitly
enabled zero weight keeps code available for animation. glTF import derives
these choices from the source extensions.

For brushed Standard materials, use `anisotropyStrength` and
`anisotropyRotation` in radians. Use a linear `anisotropyTexture` for varying
direction in RG and strength modulation in B. Supply a mesh tangent frame.
Check a 90-degree rotation under direct light, then disable direct lights to
inspect the environment specular response separately. The forward reflection
boundary is in the [Standard physical material contract](../../packages/render/README.md#standard-physical-material-authoring).

## Transmission/refraction

Use the existing `Materials.standard` entry with transmission, IOR, thickness, attenuation, and named
texture values. Smooth/rough refraction, edge fallback, and transparent ordering are renderer-owned;
inspect `renderer.inspect().transmission` for detached capability/resource/lifecycle facts. GLTF
transmission is producer-owned and must be repaired through source -> Pack -> GUID load, including the
structured BLEND rejection path.

On a 16-sampled-texture device, transmission shares the `metallicTexture` / `roughnessTexture` /
`alphaTexture` slots. Authoring one of those split maps on a transmissive material there drops
refraction and reports `MaterialSampledTextureBudgetExceededError` (`detail.conflicts` names the
maps); remove them or target a 21-texture device. Check before rendering with
`materialSampledTextureBudget(world, assets, handle)` or the `asset.material.preview` result's
`sampledTextureBudget`. Contract: `packages/render/README.md` §Standard sampled-texture budget.

## Diffuse transmission (foliage, paper, thin cloth)

Back-lit thin surfaces use `diffuseTransmission` (0..1) and `diffuseTransmissionColor`, with optional
`diffuseTransmissionTexture` (alpha, linear) and `diffuseTransmissionColorTexture` (RGB, sRGB), the
`KHR_materials_diffuse_transmission` model. It is opaque light passing through, not refraction: no
`transmission`, no depth-write change, no backdrop copy.

The factor is a split, not an extra term: reflected `(1 - factor) · baseColor`, transmitted
`factor · tint`, so a white leaf in a white sky stays at 1 on both sides. `factor = 1` is a lossless
frosted diffuser (glass is not this); use `transmission` for see-through. Leaves sit near 0.3-0.6. Unreal
two-sided foliage adds `SubsurfaceColor` on top of full diffuse (about 2x in a white furnace); convert
with `S = max(1, |Base| + |Sub|)`, `factor = |Sub| / (|Base| + |Sub|)`,
`baseColor = Base / (S · (1 - factor))`, `tint = Sub / (S · factor)` (`|c|` = largest channel), which
matches Unreal's path-traced balance, and leave out its GGX back-scatter peak (render README
§Factor semantics).

1. Author values with `Materials.standard({ diffuseTransmission, diffuseTransmissionColor, ... })` and
   `renderState.cullMode: 'none'` so the back face rasterizes.
2. Bind it to a cooked Standard alias root: module id containing `::standard-`, the five canonical
   user-region textures, and the diffuse-transmission parameter names. The built-in
   `forgeax::default-standard-pbr` root is layer-free, so values alone stay inert.
3. The layer is Forward-only; expect it in Forward only, absent from a Deferred GBuffer. Authored alias roots currently
   draw on the per-entity CPU lane and compile out clustered and rect-area lights (render README
   §Diffuse transmission); budget dense foliage accordingly.
4. Verify with the back-lit falsifier pattern in `apps/hello/foliage-transmission` (opaque control
   stays dark, factor 0 must fail), its white furnace (factors 0, 0.5, 1 match the opaque white
   control; `FALSIFY=additive` must fail), and its RHI Debug browser smoke, which checks the bound pipeline's
   module and 68/69 bindings.

A glTF source carrying the extension imports through the same fields; out-of-range values fail as
`gltf-material-physical-invalid`.

## Preintegrated skin

Use `Materials.surface({ shadingModel: 'preintegrated-skin', baseColorTexture, normalTexture, baseColor: [1, 1, 1, 1], subsurfaceColor: [0.8, 0.32, 0.18], subsurfaceOpacity: 0.35 })` for local colored scattering at the light terminator. Forward and Deferred evaluate each direct light. A linear zero scattering color restores Default Lit. Opacity of 1 selects the flat row of the transfer table. A custom Surface can paint both inputs through its `subsurface` RGBA multiplier. Run `pnpm --dir apps/preview dev:skin-study` for the matched-light scan and in-place model selector.

## Subsurface Profile skin

Use `Materials.surface({ shadingModel: 'subsurface-profile', baseColor: [1, 1, 1, 1], baseColorTexture, normalTexture })` for opaque skin. Select a single-sample Deferred camera. The default tissue profile uses scene metres and RGB mean free paths in millimetres. A shared `subsurface-profile` asset supplies `surfaceAlbedo` and `meanFreePathMm`; bind its GUID through `profile`. Instances can override the GUID. A linear red-channel `scatterMaskTexture` multiplies `scatterMask`. Pixels at or below 0.10 use ordinary lighting.

Run `pnpm --dir apps/preview dev:shading-models` and open `/?shadingModel=head-profile` or `/?shadingModel=head-off`. Use identical `distance=near|far` and `quality=low|high` for matched comparisons. Inspect the material's resolved tissue parameters, the GBuffer model and mask, the separated diffuse target, and `fs_subsurface` in a frame capture. [Render contract](../../packages/render/README.md#subsurface-profile)

## Projection and non-PBR materials

| Need | Entry |
|:--|:--|
| Texture without usable UVs (rocks, terrain, kitbash) | `Materials.standard({ ..., triplanar: { space: 'world' \| 'object', scale, sharpness } })` |
| Baked object-space normal map | `Materials.standard({ normalTexture, normalMapSpace: 'object' })` |
| Height relief on a flat polygon (trim bakes, grout, panel lines) | `Materials.standard({ normalTexture, displacementTexture, displacementScale, displacementBias, displacementMode: 'parallax' })`; geometry, shadows and bounds stay at the base mesh. Parallax constraints: needs `normalTexture` (`bumpTexture` ignored); no independent `metallicTexture` (use `metallicRoughnessTexture`); with transmission below the dedicated budget it falls back to normal mapping, reported in the material sampled-texture budget |
| Mirror/polished floor reflecting the scene | Pack-cooked `Materials.standard({ ..., planarReflection: true })` plus Camera `PlanarReflection` on the same plane; leave `target` unset for a Renderer-owned mirror sized by `resolutionScale` (render README §Planar reflection capture) |
| Code-authored skinned mesh (non-glTF `Skin` + `SkeletonAsset`) | Pass `skinned: true` to `Materials.standard({ ..., skinned: true })` or `Materials.surface({ ..., skinned: true })` so non-shadow passes route to `forgeax::pbr-skin` (distinct from the `preintegrated-skin` subsurface shading model); never work around `skin-receipt-mismatch` by forcing direct-lane rendering on an unskinned shader |
| Glossy / brushed floor with a blurred reflection | Same, with `PlanarReflection.generateMipmaps: true`: roughness picks the mirror mip (`roughness × (levels − 1)`) instead of fading it out |
| Wet ground / rain puddles (ripple-distorted reflection) | Custom Standard Surface with `planarReflection: true`: ripple `normalWS` from `frameTime`, per-pixel `roughness` for wetness; set `PlanarReflection.distortion` (normal distortion radius in world units) on the camera |
| Diffuse only, no highlight | `Materials.lambert({ baseColor, ... })` |
| Lit look without lights (sculpt, preview) | `Materials.matcap({ texture, sampler })` |
| Debug the shading normal | `Materials.normal()` |

`space: 'object'` keeps the texture on a moving mesh; `'world'` keeps it in the
world. Triplanar refuses alpha masking and the slots it cannot project, and
object-space normals refuse `bumpTexture`, with `material-authoring-contract-invalid`
(`detail.parameter` names the option). Object-space normals also need a blue
channel: an RG-only normal texture (`rg8unorm`, `bc5-rg-unorm`, `eac-rg11unorm`,
Basis RG) fails readiness with `asset-invalid-value`
(`detail.reason: 'normal-texture-lacks-blue'`); keep RG normals in tangent space. Neither reaches the ray reference
(`ray-material-unsupported`). Matcap and Normal are unlit: no lights, no
shadow receipt. Evidence and falsifiers live in `apps/hello/material-projection`
(render README §Projection and the non-PBR material family).

## Order-independent transparency

Transparent draws composite in back-to-front sorted order by default. For
interpenetrating or cyclic transparent layers, set the view's
`Camera.transparency` to `TRANSPARENCY_WEIGHTED_BLENDED`. Leave entity order and meshes as authored. There is no per-material opt-in.

A draw accumulates only when all of these hold:
- its blend is straight over (`src-alpha / one-minus-src-alpha`) or
  premultiplied over (`one / one-minus-src-alpha`);
- depth writes are off;
- it is an unskinned built-in Standard or Unlit `fs_main` draw without `outputs`.

Every other transparent draw stays in the sorted pass after the composite.
Read `renderer.inspect().transparency.ineligible` for its reason:
`blend-not-eligible`, `depth-write-enabled` or `program-without-oit-output`.
Repair the material's render state, or accept sorted, rather than parsing
messages.

The result has exact coverage and a depth-weighted average color. It is not
the exact over-operator for overlapping layers. See the
[OIT section](../../packages/render/README.md#order-independent-transparency).

## Mental model

The recovery route is structured error inspection followed by source or cook
repair; it keeps one material surface.

`MaterialAsset` owns `passes`, `parameters`, `values`, and optional `parent`.
The root owns the effective contract. A child inherits the root and supplies
only its changed values. A texture value is structured:

```ts
{
  texture: textureGuid,
  sampler: samplerGuid,
  coordinates: {
    set: 1,
    transform: { offset: [0.1, 0.2], scale: [2, 2], rotation: 0.25 },
  },
}
```

The coordinate set and transform remain attached to the named texture slot.
The glTF bridge, pack cook, runtime extract, and built-in PBR shader consume
that same data.

For a render target or reflection probe, the material consumes the public
`RenderTargetTextureSource` projection produced by the Renderer. The source is
bound to the named texture slot with its exact dimension and mip view; it is not
an asset handle or an app-local texture registry. A `3d` or `2d-array` target
binds to a `texture_3d` or `texture_2d_array` param (source `dimension: '3d'` /
`'2d-array'`); a material sampling a target is excluded from that target's own
capture. Probe sampling uses the
renderer-owned selected probe, roughness mip, local box projection, and
Skylight irradiance fallback. Read pixels only after the matching
`FrameReceipt.completed` promise resolves.

A Three `VideoTexture` on a mesh maps to a `VideoAsset` bound as the material
texture (`baseColorTexture`, emissive or a `texture_external` root param) on a
renderable that also carries `VideoPlayer` (`playing`, `loop`). Import the clip
with `forgeax asset add assets/clip.mp4` (`.mp4`/`.m4v`/`.webm`/`.ogv`; the
container is streamed, never inlined) or create `{ kind: 'video', url }` at
runtime. In a DOM realm call `installDomVideoSourceProvider(world)` from
`@forgeax/engine/graphics-extras`; it creates the muted inline `<video>` and
follows `VideoPlayer`. In the default Engine Worker App already installed
`installWorkerVideoSourceProvider`: the page owns the `<video>` (the Three
`VideoTexture` element) and transfers each new frame as a `VideoFrame`, one in
flight per consumer. Do not call the DOM installer there (it returns
`video-dom-unavailable`); read `provider.status(entity, clip)` for
`video-autoplay-blocked` / `video-load-failed` and call `provider.resume()` from
a gesture.

A caller `GPUTexture` or a video uses `renderer.importTexture({ kind:
'gpu-texture' | 'video', ... })`. Bind `{ source: importedHandle.source }`
through `assets.update(materialHandle, { values: { slot: source } })`;
ordinary slots copy video frames. Zero-copy video uses a root parameter of
type `texture_external`. Update the loaded material handle or use
`assets.copy` to preserve its admitted program contract; constructing a fresh
material from a detached payload does not transfer a cooked projection.
Branch on `external-texture-invalid` / `external-texture-state-invalid`
`detail.reason` ([Render external textures](../../packages/render/README.md#external-textures)).

Standard PBR always applies geometric specular anti-aliasing: roughness widens
by the screen-space normal spread in Forward, Deferred, IBL, and clearcoat.
Do not raise authored roughness or add a custom shader to hide sparkling
highlights on curved low-roughness surfaces. The contract lives in
`packages/shader/README.md` under Standard lit shader contract.

Specular IBL also compensates multiple scattering, so rough metal keeps its
energy: in a uniform environment a white metal matches the sky at every
roughness. Do not brighten rough metals with a higher `baseColor`, `intensity`,
or an emissive term to offset split-sum darkening; that loss no longer exists.

## Author, cook, load

```ts
const material: MaterialAsset = {
  kind: 'material',
  parent: parentGuid,
  values: { baseColor: [0.2, 0.55, 0.95, 1] },
};

assets.configurePackIndex('/pack-index.json');
const loaded = await assets.load(materialGuid, 'material');
if (!loaded.ok) {
  report(loaded.error.code, loaded.error.detail, loaded.error.hint);
  return;
}
const handle = loaded.value;
// Bind directly to MeshRenderer.materials; release the caller reference after binding.
```

For a quick visible surface, a project that mounts Engine Content
(`assetLibraries`) can load `EngineContent.materials.default` — a Standard
material with a mipmapped checker base color — or any `EngineContent.meshes.*`
mesh, whose `Default` slot already defaults to that material. Author a project
material with `parent` set to it to override values.

For a custom module, put `passes[].program.module` in the root contract. The
shader build publishes the module; the material cook publishes the record and
artifact. The application only performs the catalog load and readiness check.

## Points and Lines route

For first-class point or line authoring, route the request through the existing
asset and material owners:

1. Confirm the `MeshAsset` has `point-list`, `line-list` or `line-strip` topology.
2. Admit exactly one `Points` or `Lines` component with finite positive
   `size` or `width`. `Points.sizeUnits` / `Lines.widthUnits` select `pixels`
   (default) or `world`; `Points.shape` is `square`, `circle` or `soft`;
   `Lines.cap` selects `butt` (default) or `round` ends and joins. Points read
   the mesh `color` stream as a per-point tint and `uv1.x` as a size scale.
3. Select `Materials.unlit`; its render state supplies blending and depth
   writes and its base-colour texture maps across each point sprite. Use it as-is
   with no replacement shader or mesh.
4. Let Standard extract, prepare, and record the retained expansion.
5. Use `renderer.inspect` and the RHI debug capture when source, derived,
   binding, or draw evidence is needed.

Admission is atomic. Unsupported topology, invalid style, lane conflicts, or a
missing unlit forward material return a structured refusal. Read `.code`,
`.expected`, `.hint`, and narrowed `.detail`; never infer support from a
message or silently substitute a generic mesh draw.

The direct WebGPU probe is runtime evidence. Clustered unlit, WebGL2 capability
restrictions, and RhiNull structural-only records are separate evidence rows;
RhiNull does not prove pixels or hardware timing. Recovery is inspect, repair
the named source or producer, rebuild or cold-cook, then retry the same
retained/prepared renderer owner. There is no new CLI, RPC, registry, cache, or
recovery ledger for this route.

## Built-in PBR slots

Built-in PBR names its coordinate records by texture slot: base color,
metallic roughness, normal, specular tint, emissive, and occlusion. Each record
contains offset, scale, rotation, coordinate set, and physical extent data.
The vertex input selects the requested coordinate set and clamps only when the
primitive has fewer sets than the material requires.

## Recovery checklist

| Symptom | Inspect | Recovery |
|:--|:--|:--|
| Black standard material | `DirectionalLight`, effective pass, render error | Add the required light or repair the pass, then draw again |
| `material-parent-not-found` | `detail.missingParent`, `detail.chain` | Fix the GUID and re-cook the child |
| `material-circular-inheritance` | `detail.chain` | Remove the repeated parent and re-cook |
| `material-value-unknown` | `detail.parameter` | Declare the parameter in the root contract or remove the value |
| `material-value-type-mismatch` | `detail.expectedType`, `detail.actualType` | Change the value and re-cook |
| `material-specialization-not-cooked` | requested material and selection | Run the cook path and publish the record and artifact |
| `material-specialization-stale-generation` | `detail.dependencies` | Re-cook after dependent sources settle |
| `gltf-material-uv-set-missing` | slot and available sets | Add the source UV set and re-import |

Read `.code`, `.expected`, `.hint`, and the narrowed `.detail`; this is the
recovery route, and it reads the structured fields and keeps the
engine resource.

## Routing

- Material shape and error union: [`packages/types/README.md`](../../packages/types/README.md)
- Pack/cook record: [`packages/pack/README.md`](../../packages/pack/README.md)
- Shader module and reflection: [`packages/shader/README.md`](../../packages/shader/README.md)
- Runtime catalog: [`packages/assets-runtime/README.md`](../../packages/assets-runtime/README.md)
- Migration: `docs/material-asset-migration.md`

## Visibility is a render boundary, not a material field

Quick start: author `Visibility` through ECS, inspect its effective state from
the render package, and leave `MaterialAsset` unchanged:

```ts
import { Visibility, VisibilityStateValue, resolveVisibility } from '@forgeax/engine/render';

world.spawn({ component: Visibility, data: { state: VisibilityStateValue.hidden } }).unwrap();
const snapshot = resolveVisibility(world);
```

| Question | Authority | Recovery |
|:--|:--|:--|
| Why is an entity hidden? | `Visibility` intent plus `resolveVisibility` | Inspect `source` and hierarchy diagnostics |
| Why did a material fail? | Material/shader structured errors | Repair the cooked contract and retry |
| Why is the count unexpected? | `renderer.inspect().visibilityStats` | Inspect the renderer candidate path |

Fix a missing material, mesh, camera, or visibility path at its owner instead of a
demo-side stand-in. Visibility does not own camera, picking, lifecycle, assets,
or VFX shadow behavior. Those are out of scope for this material skill.
## Custom multiple outputs

`passes[].outputs` declares ordered named color outputs with format, optional
blend and writeMask. WGSL `@location(n)` selects index n. Cook validates the
selected fragment interface; load through the ordinary GUID route. Bind matching
RenderGraph targets through [public MRT](../../packages/render/README.md#public-material-mrt),
then inspect all attachments through RHI Debug rather than accepting color alone.

## Color writes and coplanar overlays

Use `renderState.colorWriteMask` (RGBA bits 1/2/4/8, default 15) for per-channel
writes. Mask 0 with depth writes enabled makes an invisible occluder; place it
before affected opaque geometry with the existing queue. Use `depthBias` (signed
32-bit constant units), `depthBiasSlopeScale`, and optional `depthBiasClamp` for
polygon offset. Zero defaults need no enable flag. Negative bias pulls forward
under conventional less-depth; an overlay usually disables depth writes.
With multiple outputs, this mask intersects each output's `writeMask`.

Generated shadow passes retain polygon offset and culling but own depth writes;
color suppression does not disable shadows. Derived temporal attachments write
all scene-data channels. See the [pass table and RHI Debug regression commands](../../packages/render/README.md#material-color-writes-and-polygon-depth-offset)
before interpreting masks on deferred/MRT attachments. Inspect both pipeline
state and live/fresh-replay pixels, including the zero-bias and write-off controls.

## Lane admission for Unlit and morph

An opaque rigid `Materials.unlit` draw (queue below `RenderQueue.Transparent`, declared program) takes the GPU-driven color and shadow lanes like Standard; skinned, blended, `Transparent`/`Overlay` queue or program-less Unlit stays on the CPU lane and keeps its direct order. A `MorphWeights` entity over Mesh `morphTargets` deforms through a renderer-owned compute stream under any material program and owns its batch; authors add no morph variant or shader code. Read the admitted lane and reason from `renderer.inspect()` `gpuDriven` rather than inferring it (render README §GPU-driven PBR / shadow / skin navigation).

## Material and punctual default behavior

Standard `roughness`, `emissiveIntensity`, and `sheenRoughness` default to 1.
Black emissive/sheen colors still disable their contribution; physical sheen
still needs its static switch. Explicit zero intensity remains zero.
Emissive is scene-linear and passes through exposure and the tone curve: under
ACES, large emissive surfaces above about 1.5 clip toward white and lose hue;
use 0.8-1.5 for panels and windows and 3-10 only for small bloom sources.
Glow meshes (beams, light pillars) add light: emission-only Surface (`return surfaceEmissionOnly(input, color, opacity)` from `forgeax_material::surface_v1`: the template still lights an additive Surface, the helper zeroes sun Fresnel glare and sky reflection), `one / one`
colour blend, `zero / one` alpha (`ADDITIVE_BLEND` from `@forgeax/engine-render/authoring`, UE `BLEND_Additive`; `Materials.unlit(color, { blendMode: 'additive' })` also turns off depth writes, uses the Transparent queue and premultiplies colour by opacity), peak under the bloom threshold, `renderState.fog: false` to skip scene fog (any forward draw; deferred opaque still fogs), alpha fading with
height on an open tapered mesh.

A Surface defines material properties only; it gets no sun, sky or camera. For a sea use the stock `model: 'single-layer-medium'` (sun glint, Skylight environment reflection, fog; render README "Sea sun and sky").

Point and spot lights default to no distance cutoff. Use an explicit finite
`range` to bound cluster membership and shading cost in many-light scenes.
A no-cutoff light reaches all camera clusters, including when its source is
outside the frustum. The default spot has a 60-degree outer and 0-degree inner
half-angle (falloff across the whole cone); `outerConeDeg` alone narrows it.
Equal angles give a hard cone; they are valid with shadows on or off and use a defined hard step in
surface and volume shaders. Spot shadow farPlane remains its own range.

## Capture faces

Which Features record into capture faces (planar mirror now; probe and cube are
a follow-up) is set per Feature by `RenderFeature.capture`: `'display-only'`
(default), `'all'`, or `{ faces: ['planar' | 'probe' | 'cube'] }`. GPU particles
declare `'all'`: they draw again in each recorded face, costing one extra
particle draw per face at the face resolution. Opt out with
`createGpuParticleFeature({ capture: 'display-only' })`. Post effects stay
display-only. See `packages/vfx-render/README.md`.

## Water caustics

Use `@forgeax/engine/water/caustics` for the optional shared field/producer and
receiver implementation. Keep source selection, light selection and scene-specific
projection in the consumer; keep field storage, accumulation, numerical policy
and stock receiving in Water. Declare relative versus light-scaled irradiance
explicitly. Register Water's shipped shader directory through normal shader and
material-cooker source roots; see [Water caustics](../../packages/water/README.md#optional-caustics).
