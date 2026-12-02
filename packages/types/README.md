<!-- LANG-SWITCH -->
**Language**: **English** · [简体中文](README.zh-CN.md)

# @forgeax/engine-types

`ImporterCapabilities.sourceFormats` declares producer-owned single-output source extensions, output kind, semantic sourceKey and default settings. Tool adapters consume these facts without maintaining a second format registry. `PackSchemaDiagnostic` preserves optional AJV keyword, schemaPath and params alongside its path/message.

`AssetError` and `ImageErrorImpl` construct the shared asset error envelopes.
`imageError(detail, expected?)` preserves correlated code/detail types; consumers
can state their own precondition while sharing the error identity and hints.

`AssetEnvelope.refs` preserves reference-table presence: absent means a native
payload, while a supplied table (including `[]`) belongs to indexed wire values.
The Pack v2 wire envelope still requires its `refs` array. Catalog retains this
producer fact so Scene binding can distinguish World handles from reference
indexes using the destination World's component schema.

`stripWgslComments` is the shared scanner for schema and compiler directive
consumers. It blanks nested comments while preserving quoted import paths,
UTF-16 offsets and CR/LF boundaries. Comment-free spans remain intact.

Shared shader reflections retain validated facts by identity only after the
complete plain JSON tree is frozen. Mutable descendants and accessors are always
rechecked; cyclic metadata cannot establish immutable reuse. Weak identities do
not extend the publication's lifetime or change reflection validation rules.

`ShaderSource` retains immutable source text without runtime fragmentation.
`matches(text)` compares exact UTF-16 content across supplied fragments without
joining or hashing, but can scan the complete text. The device reuses its source
owner for unchanged labeled raw-string requests; unlabeled strings still require
content hashing. Prefer `source.descriptor(label)` when an admitted owner already
exists: it bypasses text matching and reuses the owner's lazy identity. Changed
content invalidates the module and pending completion. `read()` returns full text.
Synchronous contract SHA-256 uses Node native crypto when its builtin loader is
available; browsers and other carriers retain portable SHA-256. Both hash the
same full UTF-8 text, including replacement of unpaired surrogates. Native
hashing avoids a full encoded copy and JavaScript compression rounds.

Material programs declare their resource interface with `program.bindings`.
Omission selects `render-material`; WGSL identifiers never select an interface.
The same declaration travels in `MaterialProgramAbi` across Pack and Worker publication.

Water's closed static vocabulary separates `waterVertexMapping` from
`waterInfo`, Baked/fixed field choices and waves. Mapping defaults to true and
controls vertex height mapping only; disabling it preserves fragment reads.
`waterDynamicBoundsClip` is an independent Boolean choice, defaulting to false
for arbitrary roots. Stock family choices and same-view descriptor requirements
are owned by the [Water material contract](../water/README.md#material-family).

| `bindings` | Group 0 | Standard material group 1 |
|:--|:--|:--|
| `group-0` | No resources | No |
| `group-0-resource` | Scene depth at binding 0 | No |
| `view-only` | View | No |
| `view-and-scene-depth` | View and scene depth at binding 1 | No |
| `render-material` | View | Yes |
| `render-material-with-scene-depth` | Scene depth at binding 0 | Yes |
| `render-material-and-scene-depth` | View and scene depth at binding 1 | Yes |

An interface without the Standard material groups ends at group 0 on every
capability. Its uniform-fallback programs never select the packed cluster and
atmosphere records of group 2: View fog keeps its height law and omits the
physical-atmosphere terms, as the packaged particle programs do.

Depth interfaces also require `program.sceneDepth`: `read-only` samples the
current depth attachment without writing it; `before-pass` requests the logical
depth immediately before this pass. When that pass writes depth, Render copies
the single-sample attachment into an independent sampled resource first. A
sampled writer without `before-pass` fails explicitly. The declaration survives
resource-name changes; compiler reflection validates its physical binding slots.
Re-cook custom materials when migrating from inferred resource contracts.

`ParamSchemaProjectionOwner.admit` retains one projection per owner and revision.
A schema already admitted by an owner shares its immutable schema and derived
interface with a new owner; arbitrary arrays and Worker clones still require
admission. Reusing a revision with different content fails. `stats().derivations`
counts actual derivations, so shared admission increments admissions and
projections without incrementing derivations.

`UiPaintSource` is the Host-to-Renderer data boundary for CPU RGBA or prepared
GPU UI. Its closed `UiGpuPass` union and versioned `UiGpuFrame` carry owned bytes,
image identities and raster order, without device handles or cross-WASM pointers.
Producers retain HTML/CSS semantics; Renderer owns GPU execution and retirement.
See the [Renderer UI contract](../render/README.md) for adoption and recovery.

`PackageFetcher` consumes the realm-neutral `PackageRequest` (`method`, `signal`,
and `cache`) and returns `PackageResponse`. The supported cache policies are
`default`, `reload` and `no-store`; browser `fetch` satisfies this narrower resource
contract. Native hosts do not need DOM Request/Response constructors or the full
HTTP request vocabulary. Catalog and Pack owners retain artifact verification.

Standard material normal inputs share the root parameter contract:

| Value | Meaning |
|:--|:--|
| `normalScale: [x, y]` | Finite independent tangent-axis strengths; default `[1, 1]`, `[0, 0]` is flat, a negative axis flips that channel. |
| `bumpTexture` | Ordinary linear height texture; red is height. Uses the existing sampler and per-slot coordinates. |
| `bumpScale` | Finite signed height strength; default `1`, `0` is flat. |

Normal mapping takes priority when both textures are authored, including at
zero normal strength. The default Surface evaluates the chosen normal once
for Forward and Deferred. No vertex displacement is performed. Clearcoat's
independent `clearcoatNormalScale` remains scalar. Texture values carry no
nested strength. Migrate old scalar normal strengths `s` to `[s, s]` and
recook from source; old cooked layouts are not compatible.

Mesh LOD author facts are part of the root `MeshAsset`: `lods` contains ordered
ordinary mesh GUIDs and absolute `screenSize` thresholds (Unreal `ScreenSize`), while
`lodHysteresis` is an optional fractional band. There is no `LodAsset` or ECS
threshold component; importers validate and materialize these facts from their
source sidecars.

## Volumetric fog MVD contract

Public volume texture data retains only `shape.extent`, `shape.viewDimension`
and `mips`. Pass the same GUID along the following single path; `generation`,
`digest` and `sourceKey` are producer/Pack receipt evidence, not parallel
dimension fields on TextureAsset.

```mermaid
flowchart LR
  A["Meta authoring"] --> B["import / cook"] --> C["Pack v2"] --> D["assets.load(guid, kind) → AssetHandle"]
  D --> E["World shared handle"] --> F["VolumetricFog"] --> G["inspect / verify"]
```

For structured errors, first read `code`, `detail` and `hint`; repair source
or the producer, recook with the original GUID and verify the new receipt.

### `texture2d_array` / `texture3d` literal recipe

`paramSchema` names the sampled resource once. [`derive`](./src/derive-paramschema.ts)
then owns the sampler-first bindings and the WebGPU view dimension; the WGSL
declaration and the loaded `TextureAsset.shape` must agree with that projection.

| `paramSchema.type` | WGSL view | `TextureAsset.shape.viewDimension` / derived BGL |
|:--|:--|:--|
| `texture2d_array` | `texture_2d_array<f32>` | `2d-array` |
| `texture3d` | `texture_3d<f32>` | `3d` |

```ts
import type { ParamSchemaEntry } from './src/index.js';

const fogTextures = [
  { name: 'layers', type: 'texture2d_array' },
  { name: 'volume', type: 'texture3d' },
] satisfies readonly ParamSchemaEntry[];
```

For that schema, the material group keeps the derived uniform/coordinate entry
at binding `0`, then emits each filtering sampler before its texture view:

```wgsl
@group(1) @binding(1) var layers_sampler: sampler;
@group(1) @binding(2) var layers: texture_2d_array<f32>;
@group(1) @binding(3) var volume_sampler: sampler;
@group(1) @binding(4) var volume: texture_3d<f32>;
```

The build gate [`compareMaterialBindings`](../shader-compiler/src/compare-param-schema.ts)
returns a structured `material-shader-binding-mismatch` when a reflected view
dimension or binding differs. Read `error.code`, `error.detail`, and
`error.hint`, repair the WGSL or producer shape, and recook the same GUID; do
not infer a layer or slice from a URL.

## Texture mip skip opt-in

`TextureAsset.skippableMips?: boolean` declares that a packed 2D or 2D-array
chain still means the same texture when the Renderer's `textureMipSkip`
starts it below the authored base level. Set it for colour, normal and
roughness atlases. Leave it unset for lookup tables, height or other
texel-addressed data and any texture whose texel extent is part of its meaning.
Omitted means every authored level is uploaded.

## Material contract index

## Lighting and Asset Entry Points

Three direct entry points:

1. `RectAreaLight` declares `color`, `intensity`, `width`, `height` and `range` through `@forgeax/engine-render`.
2. `SpotLight` binds `IesProfileAsset` through `iesProfile`, an existing `TextureAsset` through `cookie`, and orientation through `rollDeg`.
3. `LightProbe` declares only `irradiance` and `radius`; runtime reads verified assets from the same GUID Catalog.

These fields are authored POD. Pack/producers emit published records, Catalog supplies locations, and runtime accepts only admitted/accepted read-only projections. `current`, `stale`, `lastKnownGood` and `verified` represent distinct evidence levels and are not interchangeable.

### Extended-lighting evidence layers

`authored -> published -> admitted -> accepted/LKG -> recovered -> verified` is
an evidence sequence, not a compatibility union. A missing capability remains
`not-run` or `unavailable`; it never becomes `verified` because a schema or
Null-RHI check passed. The four parity carriers use one fixture identity and
the same `linearHdr` numeric ROI contract.

`MaterialAsset` is one authored subject. `types` owns its closed vocabulary;
Pack owns publication; `shader-compiler` owns composition, reflection, and
WASM provenance; `assets-runtime` and render consume read-only projections.
The identity layers are `materialContractDigest`, `sourceClosureDigest`,
`layoutIdentity`, `programIdentity`, `cookIdentity`, and
`materialPublicationIdentity`. On failure inspect `current` against
`generation`, repair the first producer divergence, cold-cook the same GUID,
then verify receipt, artifact, and provenance before retrying.

## Canonical MaterialAsset Path

`paramSchema -> derive -> compile/reflect -> cook/load -> extract/record`
is the single path from authored declarations to GPU draws. Each texture slot
carries `coordinateSet` and `physicalUvScale` into derived records;
`layoutIdentity` binds the cook receipt. Source, schema or WGSL changes require
repairing the producer and recooking.

```mermaid
flowchart LR
  A["paramSchema"] --> B["derive"] --> C["compile / reflect"]
  C --> D["cook / load"] --> E["extract / record"]
```

> [!CAUTION]
> Diagnostics consume structured `code`, `detail` and `hint` only. Inspect first,
> repair producer or cook inputs and rerun; never infer material identity from URLs,
> array positions or unstructured text.

> [!IMPORTANT]
> MaterialAsset is the one authored material entry point. Author `passes`, `parameters`, `values`, `parent`, and structured texture `coordinates`; the build cooks the resolved contract and runtime loads that record by GUID. Shader source identity, pack identity, and runtime handles remain derived or injected facts.

## MaterialAsset route

Use [`MaterialAsset`](./src/index.ts) for both built-in and custom materials. A root declares `passes` and the effective parameter contract; a child changes only the values it owns through `parent`. `MaterialTextureValue.coordinates` carries the glTF texture set and transform per slot. The recovery route is: validate the payload, cook the specialization, publish the record and artifact, then call `assets.load(guid, 'material')` and bind the returned owner-scoped asset handle directly. Read detached content with `assets.read(handle)`; write through the owner.

Float data textures read with `textureLoad` can declare
`{ name: 'lookup', type: 'texture', sampleType: 'unfilterable-float' }`.
This admits formats such as `rgba32float` without requiring the optional
`float32-filterable` GPU feature. The compiler rejects filtering shader use
against that contract. Ordinary textures default to `sampleType: 'float'`.
Cooking and runtime loading preserve the same declaration, and the derived
layout identity includes the resource binding types.

> **Single source of truth for pure literal types and enums shared across RHI / shader / future render packages.** POD types / zero runtime constants / single-source strategy -- `export type` only, never redefine `@webgpu/types` runtime constant values (decision S-6 / research F-2 option (b)).

> **Material types: `MaterialAsset` only.** Author a root contract in `parameters` and `passes[].program.module`; a child keeps only `parent` and changed `values`. The build validates and cooks this payload, while runtime loads the cooked record by GUID. See [`packages/shader/README.md`](../shader/README.md) for module composition and [`packages/pack/README.md`](../pack/README.md) for the pack shape.

## Mesh vertex color contract

The public runtime identity for per-vertex color is the optional
`MeshAsset.attributes.color` field. It is a linear RGBA `Float32Array` with
exactly four finite values per vertex; there is no `colors0` alias,
`hasColor` ledger, or material switch. glTF `COLOR_0` and procedural mesh
authors converge on this field before rendering.

Geometry owns the immutable `VertexLayoutProjection` consumed by packing and
rendering. Its canonical host input is color `@location(13)` with
`float32x4`/16-byte storage, and existing host locations `0..12` remain
stable. Start at [`packages/geometry/README.md`](../geometry/README.md) for
the authoring example and projection/packer entry points; downstream asset
cook and runtime loaders should carry that projection rather than hand-coding
offsets or stride. Malformed or non-finite color is an expected failure and
must be fixed at its producer; absent color is the only white/no-stream path.

## AssetEvidence schema

`Asset` is the closed durable payload union. Public consumers use the
existing names `AssetGuid`, `sourceKey`, `refs`, `artifacts`, `mediaType`, and
`programFingerprint`. `assets.load(guid, kind)` returns `AssetHandle<K, P>`;
built-in kind literals and custom `AssetKind<P>` tokens select the payload type
read by `assets.read(handle)`. Errors retain `code`,
`expected`, `hint`, and discriminated `detail` so recovery remains executable.

`AssetEvidence` is the derived, read-only join for one GUID. Its source of truth remains the producer source declaration, the catalog locator (`packageUrl` and optional `cookReceiptUrl`), the producer-owned `CookReceipt`, and Pack v2 artifact verification. This package owns the TypeScript vocabulary and closed error union; it does not infer facts from a catalog row alone.

The ScriptablePack consumer matrix follows `SCRIPTABLE_PACK_ASSET_KINDS`:
`plugin`, `mesh`, `material`, `scene`, `texture`, `texture-generator`,
`gpu-texture`, `equirect`, `sampler`, `font`, `render-pipeline`, `tileset`,
`video`, `skeleton`, `skin`, `animation-clip`, `animation-graph`, `audio`,
`cloth`, `soft-body`, `particle-effect`, `ies-profile`, `subsurface-profile`, `terrain`, `navigation-mesh`, `water-body`,
`water-zone`, `water-wave-set`, `water-brush-recipe`, and
`water-simulation-recipe`. The source list is authoritative; this paragraph is a discovery index.

The Water payload contracts live in [water-contracts.ts](./src/water-contracts.ts).
`water-body` retains River/Lake/Ocean/custom source facts and Pack-published mesh
and geometry references. `water-zone` declares the WaterInfo extent, resolution
and body membership. `water-wave-set` publishes generated or predefined waves
with their input digest, bounds and time source. `water-brush-recipe` declares
the base terrain, source bodies and ordered brush actors. `water-simulation-recipe`
selects the fluid or versioned advanced simulation configuration. Pack owns
cooking and publication; the Water subsystem owns runtime execution.

`TextureAsset` retains its existing byte-texture contract. Independent
`GpuTextureAsset` (`gpu-texture`) references a `texture-generator` and one output;
its generated pixels, mip chain and GPU objects are renderer-owned. See
[GPU declarations](../pack/README.md#runtime-gpu-texture-declarations).

`PluginAsset` stores a portable program key and JSON configuration. Reading it
does not evaluate a module or activate behavior; the Plugin package mounts the
definition as a native Cordis Fiber. Publication and bootstrap evidence share
the contracts in [plugin-asset.ts](./src/plugin-asset.ts).

Use the explicit states when presenting diagnostics: `notRequired`, `notCooked`, `failed`, `ready` with `current` or `stale` freshness, and `unknown`; artifact/package verification is separately `notChecked`, `passed`, or `failed`. `unknown` means the required evidence capability was unavailable, not that a check passed.

The schema is the SSOT in [`src/asset-evidence.ts`](./src/asset-evidence.ts). Producers and consumers should link to it instead of copying member tables. Offline callers can exercise the same chain with `forgeax asset inspect|verify --root <project> --json`. For catalog-scoped GUID evidence, use `lookup/verify --guid --project --catalog --json` through the unified CLI so the project and catalog remain explicit authorities.

> [!CAUTION]
> The built-in standard module is selected by the cooked `program.module`. Runtime lighting remains a render concern; it is not a second material discriminant.

## Shape invariants

- **POD types** -- only `type` declarations (numeric aliases / unions / pass-through alias), no `class` / `function` / `const` literal values.
- **`AssetErrorCode` 19-member closed union** -- SSOT at [`src/index.ts:993-1017`](./src/index.ts). Three codes added in feat-20260608-mesh-multi-section-primitive-multi-material-slot: `'mesh-renderer-material-count-mismatch'` (materials.length != submeshes.length), `'mesh-asset-submeshes-empty'` (submeshes array is empty), `'mesh-submesh-index-range-out-of-bounds'` (submesh index range exceeds parent index buffer). Each carries a structured `.detail` narrowed per code via the `AssetErrorDetail` discriminated union. See [AGENTS.md](../../AGENTS.md) Error model table for the full 19-member roster.
- **Zero runtime constants** -- never redefine `BufferUsage.MAP_READ` etc.; upstream callers directly consume `@webgpu/types` injected global `GPUBufferUsage.MAP_READ`.
- **Single-source strategy** -- fields exported by `@webgpu/types` (e.g. `GPUTextureFormat`) are pass-through aliased in this package, never redefined. `RhiErrorCode` and other forgeax-owned closed unions are closed within their owning packages (zero cyclic dependency with this package).

## Entry points

| Entry | Surface | Browser-safe? |
|:--|:--|:--|
| `@forgeax/engine-types` (main) | POD types + closed-union aliases (math-free, zero `ws`) | yes |
| `@forgeax/engine-types/inspector-client` | `defaultConnect` / `InspectorClient` plus `INSPECTOR_DEFAULT_PORT` — JSON-RPC 2.0 WS client and its CLI connection default | **Node-only** (`exports['./inspector-client']` carries `node` condition + `default: null`; `ws` is a `peerDependencies` + `peerDependenciesMeta.ws.optional=true` — consumers must install `ws` themselves to use this sub-export) |

## API index

Main entry: types plus pure functions over them (e.g. `Result` helpers, `isTriangleTopology` / `isStripTopology` over `PrimitiveTopology`), zero runtime constants. Full main-entry export list at [`src/index.ts`](./src/index.ts).

| Category | Exports | Description |
|:--|:--|:--|
| Enum alias pass-through | `TextureFormat` / `AddressMode` / `FilterMode` / `CompareFunction` / `PrimitiveTopology` | `@webgpu/types` namespace literal union pass-through |
| Pass-based material types | `ParamSchemaEntry` / `MaterialAsset` / `MaterialPass` | ParamSchema entry shape + MaterialAsset with passes[] + pass descriptor; see MaterialAsset section below |
| Managed asset contracts | `AssetHandle` / `AssetKind` / `AssetDecoderContribution` / `AssetError` | Runtime identity, kind-owned source admission and structured failures; see [`assets-runtime`](../assets-runtime/README.md) |
| Load timeline | `markLoadTimeline` / `beginLoadTimeline` / `recordLoadTimeline` / `collectLoadTimeline` / `snapshotLoadTimeline` / `LoadTimelineRecord` | Default-on bounded per-realm load records collected across realms; see load timeline |
| Remote error model | `RemoteErrorCode` / `RemoteError` | 5-member closed union (script-syntax-error / script-runtime-error / server-startup-failed / server-not-running / eval-result-not-serializable) + structured interface/detail; runtime class lives in `@forgeax/engine-remote/errors` (`implements RemoteError`); see [`@forgeax/engine-remote` README](../remote/README.md) for the full error model |

### Asset producer contract

> [!IMPORTANT]
> Producer facts are the canonical published truth. Consumers read the fields
> below and never infer identity, provenance, or topology from a URL, filename,
> DDC location, or array position.

`AssetSubjectRef`, `ProviderProvenance`, `ResourceRevision`, `AssetRelation`,
`CatalogDiagnostic`, and `TopologyDiff` are neutral producer-owned PODs.
`CatalogEntry` carries them through one stable shape:

| Field | Role | Optional behavior |
|:--|:--|:--|
| `guid` | Asset identity | Required and stable across locator changes |
| `packageId` | Producer package identity | Omit when the producer cannot prove it |
| `provenance` | Provider and version evidence | Omit when no evidence was published |
| `revision` | Revision continuity evidence | Omit when no revision was published |
| `sourceKey` | Stable imported-output identity | Required for keyed multi-output matching |
| `sourceIndex` | Producer output position | Locator evidence only; never an identity fallback |
| `relativeUrl` / `sourcePath` | Payload locators | Replaceable; never used to reconstruct producer facts |
| `relations` / `diagnostics` | Typed edges and machine-readable signals | Preserve exactly when present |

The propagation contract is a one-way chain:

`meta declaration → DDC pack row → pack-index/delta → static or URL CatalogSource`

Each stage may add a derived legacy projection such as `relativeUrl`, but it
must not replace or reinterpret the producer-owned fields. Missing evidence
stays missing; a consumer must not synthesize a provider, package, relation,
or stable source key.

#### Structured recovery

`CatalogDiagnostic` fields are read by property, not by parsing `message`:

`validateCatalogDelta(...)` is the shared fail-closed boundary for incoming
Catalog changes. `catalogDeltaDigest(...)` canonicalizes row key order and
change ordering before deriving the semantic digest; consumers must compare
the digest rather than infer freshness from arrival order.

| Field | Meaning |
|:--|:--|
| `code` | Stable failure category |
| `subject` | Affected asset, package, or resource |
| `expected` / `actual` | Machine-readable mismatch context |
| `hint` | Executable recovery direction |
| `authority` | Whether producer, pack, or catalog owns the signal |

When a result is not authoritative, callers should reject the update or
return to the last verified revision. Legacy arrays are projections of a
canonical result; they are not a second source of truth.

## Particle effect asset identity

`ParticleEffectAsset` is the runtime-ready `particle-effect` arm of the closed
`Asset` union. Its payload is intentionally small and JSON-safe:

```ts
interface ParticleEffectAsset {
  readonly kind: 'particle-effect';
  readonly schemaVersion: 3;
  readonly programFingerprint: string;
  readonly emitters: readonly { readonly id: string; readonly capacity: number }[];
  readonly program: {
    readonly format: 'forgeax-vfx-program-5';
    readonly fingerprint: string;
    readonly emitters: readonly {
      readonly id: string;
      readonly module: string;
      readonly capacity: number;
      readonly backend: { readonly required: 'gpu' };
      readonly space: 'local' | 'world';
      readonly schedule: object;
      readonly bounds: object;
      readonly renderers: readonly object[];
      readonly simulationWhenCulled: 'continue' | 'pause' | 'restart-on-visible';
      readonly wgsl: string;
      readonly reflection: object;
    }[];
  };
}
```

The asset-local GPU program is part of this durable Pack payload; the focused
VFX packages own authoring, compilation, host attachment, and execution.
`AssetTagMap['particle-effect']`
is `'ParticleEffectAsset'`, so loading, shared ECS handles, and
`ParticleEffectPlayer.effect` use one identity.

| Need | Public owner | Recovery signal |
|:--|:--|:--|
| Author and validate source | `@forgeax/engine-vfx` | `vfx-source-invalid` with `detail.path` |
| Compose WGSL and cook | `@forgeax/engine-vfx-compiler` | `vfx-hook-*`, `vfx-module-missing`, or `vfx-shader-invalid` |
| Locate a package by GUID | Pack v2 catalog / `AssetRegistry` | catalog and package errors with `packageUrl` |
| Load a ready payload | `loadVfxGpuEffect` | v3 artifact/fingerprint errors; older payloads are rejected |
| Hand off author intent | `ParticleEffectPlayer` from `@forgeax/engine-vfx` | ECS `Result` and schema reflection |
| Simulate and render | `createVfxRuntimeHost` from `@forgeax/engine-vfx-render` | RenderFeature capability/readiness errors and runtime diagnostics |

See [`packages/vfx/README.md`](../vfx/README.md) for the short consumer path and
[`packages/pack/README.md`](../pack/README.md) for the Pack v2 envelope and
asset-local artifact contract.

### Particle runtime boundary

`@forgeax/engine-types` keeps the shared identity stable while the focused VFX
package owns runtime behavior:

| Boundary | Owner | Contract |
|:--|:--|:--|
| Asset readiness | `AssetRegistry` | Resolve GUIDs and expose validated payloads before the World receives a shared handle. |
| Clock | ECS `World` | `FixedUpdate` and `FixedTime` decide which particle ticks execute; Simulation does not privately replay dropped time. |
| Live intent | `@forgeax/engine-vfx` | Produce bounded ordered fixed-tick intents; never own RHI resources. |
| GPU state and output | `@forgeax/engine-vfx-render` | Persist simulation buffers and project directly into indirect billboard/mesh draws without readback. |
| Compiler boundary | `@forgeax/engine-vfx-compiler` | Produce the asset-local program at build time; never become a runtime dependency. |
| Rendering boundary | `@forgeax/engine-render` | Provide a kind-free compute/external-buffer/indirect RenderFeature seam. |

This package does not define a second particle program, player, runtime
resource, renderer feature, or registry.

## AssetHandle

`AssetHandle<K, P>` is a realm-local numeric identity owned by the asset service.
The kind literal determines the built-in payload type; a custom `AssetKind<P>`
token supplies its host payload type. `load` and `create` return caller-owned
references. A World constructed with that service retains schema `asset(kind)`
fields, and callers release their own references after binding.

```ts
const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
// mesh: AssetHandle<'mesh', MeshAsset>
const detached = assets.read(mesh).unwrap();
assets.update(mesh, { vertices: detached.vertices }).unwrap();
assets.release(mesh).unwrap();
```

`read` returns detached content. `update`, `replace` and `writeRange` validate
complete candidates and advance revisions automatically. `copy` creates an
independent identity; `snapshot` retains fixed content and dependency versions.
See the [asset service contract](../assets-runtime/README.md) for ownership,
source reload and failure semantics.

The lower-level `Handle<T, M>`, `UniqueHandle`, `SharedHandle`, `AssetTagMap`
and `TagOf` vocabulary remains defined in [`src/handle.ts`](./src/handle.ts)
for existing non-asset stores. It is separate from managed `AssetHandle`:
asset handles come from the service and must never be fabricated with
`toShared`, a numeric cast or an ECS reference store.

## MeshAsset material slots

`MeshAsset.materialSlots[]` is the authoritative material topology of a mesh.
Every `Submesh.materialSlot` indexes this table; multiple submeshes may share
one slot. A slot has a unique `slotName`, an optional producer-stable
`sourceKey`, and an optional `defaultMaterial` GUID.

| Layer | Stored fact | Meaning |
|:--|:--|:--|
| `MeshAsset.materialSlots[i]` | default GUID or no GUID | Imported/shared default owned by the mesh |
| `Submesh.materialSlot` | slot index | Which logical binding a draw section consumes |
| `MeshRenderer.materials[i]` | handle, `0`, or missing | Per-instance override; `0`/missing inherits |

> [!IMPORTANT]
> Effective binding order is `renderer override → mesh default → engine default`.
> Importers emit empty `MeshRenderer.materials` arrays for canonical scene
> instances. Copying imported defaults into every scene node would create a
> second source of truth and make reimported defaults stale.

## MaterialAsset

`MaterialAsset` is the only authored material shape. Its fields are defined in
[`src/material/asset.ts`](./src/material/asset.ts) and mirrored by
[`schema/material.schema.json`](./schema/material.schema.json).

```ts
const child = {
  kind: 'material',
  parent: parentGuid,
  values: { baseColor: [0.2, 0.55, 0.95, 1] },
} satisfies MaterialAsset;
```

`parent` is an `AssetGuid`, never a runtime handle. A root owns the complete
`parameters` contract and its `passes[].program.module`; a child overrides
whole named values or whole named passes. Texture coordinates stay with each
texture value. The build resolves and cooks this graph; runtime only loads the
result by GUID and allocates a World handle from the loaded payload.

### Standard scalar texture inputs

`STANDARD_MATERIAL_PARAM_SCHEMA` owns `metallicTexture`, `roughnessTexture`,
`alphaTexture` and their channel selectors. They are base Standard inputs and
do not select a physical layer. `MATERIAL_TEXTURE_SLOTS` admits their GUID
shorthand during Pack import, including inherited materials without a local
parameter list. See [evaluation and authoring](../render/README.md#independent-standard-scalar-maps).

### Standard direct-light DFG selection

The optional `directMultiscatteringLut: u32 = 1` declaration reserves the
engine-owned precomputed direct-light DFG texture. Zero selects the numerical
fit; nonzero selects texture sampling. It remains an ordinary numeric field,
including inheritance and value updates, and never a texture GUID parameter.
`STANDARD_MATERIAL_PARAM_SCHEMA` owns its type/default, while
`STANDARD_SURFACE_PARAM_SCHEMA` and canonical material projections exclude it.
See [authoring](../render/README.md#direct-light-multiscattering-quality).

### Standard physical root projection

The Standard root uses the same `MaterialAsset` shape for base and physical
materials. Declaring a layer group in `parameters` selects its transient
`StandardLayerPlan`; `values` only supplies authored facts. These groups are
complete-or-absent contracts, so a child cannot invent a missing field:

| Group | Required parameters | Texture supplements |
|:--|:--|:--|
| clearcoat | `clearcoat`, `clearcoatRoughness` | `clearcoatTexture`, `clearcoatRoughnessTexture`, `clearcoatNormalTexture`, `clearcoatNormalScale` |
| anisotropy | `anisotropyStrength`, `anisotropyRotation` | `anisotropyTexture`; tangent frame is required even without the map |
| sheen | `sheenColor`, `sheenRoughness` | `sheenColorTexture`, `sheenRoughnessTexture` |
| iridescence | `iridescence`, `iridescenceIor`, `iridescenceThicknessMinimum`, `iridescenceThicknessMaximum` | `iridescenceTexture`, `iridescenceThicknessTexture` |
| specular / IOR | `specular`, `specularColor`, `ior` | `specularTexture`, `specularColorTexture` |

`STANDARD_MATERIAL_PARAM_SCHEMA` in
[`src/material/standard-schema.ts`](./src/material/standard-schema.ts) is the
name/type/default authority for these fields. Base-only roots remain eligible
for Deferred; a declared physical group or physical texture is Forward-only.
The recovery route is always `inspect → repair the producer/root → recook →
load the new receipt`; no runtime mask or layout patch is valid.

When a parameter declares `type: 'texture'`, `values` accepts a texture GUID string
as shorthand. Default materials without `parameters` also enable this shorthand
for slots in `MATERIAL_TEXTURE_SLOTS`. Strings gain no texture semantics in color,
scalar, vector or other fields. Use structured `MaterialTextureValue` for samplers,
intensity or nondefault coordinates. Coordinates and their fields are optional;
runtime resolves them to `set=0`, `offset=[0,0]`, `scale=[1,1]`, `rotation=0`.
Cook/load preserves the compact string or structured representation, without
writing identity coordinates back into authored assets.

| Field | Type | Description |
|:--|:--|:--|
| `passes` | `MaterialPassList` | Root pass contract; each pass names a `program.module`. |
| `parameters` | `readonly MaterialParameter[]` | Root parameter contract and defaults. |
| `values` | `Record<string, MaterialValue \| null>` | Child-owned values; `null` explicitly clears an inherited value. |
| `parent` | `AssetGuid` | One serialized parent edge. |

### MaterialPass fields

Each entry in `MaterialAsset.passes[]` is a `MaterialPass` with a named `program.module`.

| Field | Type | Default | Description |
|:--|:--|:--|:--|
| `name` | `string` | required | Pass identifier for by-name inheritance override |
| `program.module` | `string` | required | Build-time module identity selected by the cooked material |
| `program.vertexEntry` | `string` | `'vs_main'` | Optional vertex entry point |
| `program.fragmentEntry` | `string` | `'fs_main'` | Optional fragment entry point |
| `program.moduleSlots` | `Record<string, string>` | `{}` | Optional module-slot assignments |
| `renderState` | `Record<string, unknown>` | `{}` | Optional cooked pipeline state |

### MaterialRenderState fields

`MaterialRenderState` is the optional per-pass pipeline overrides. All fields are optional -- engine defaults apply when omitted.

> [!NOTE]
> mask fields (`stencilReadMask` / `stencilWriteMask`) live at the `GPUDepthStencilState` top level, NOT inside `stencilFront` / `stencilBack`. `frontFace` lives in `GPUPrimitiveState`.

| Field | Type | Default | Description |
|:--|:--|:--|:--|
| `depthWriteEnabled` | `boolean` | `true` | Whether depth writes are enabled |
| `colorWriteMask` | `number` | `15` | RGBA bits: R=1, G=2, B=4, A=8; 0 disables color writes without disabling depth |
| `depthBias` | `number` | `0` | Signed 32-bit constant polygon offset in implementation-defined depth units |
| `depthBiasSlopeScale` | `number` | `0` | Finite slope-scaled polygon offset |
| `depthBiasClamp` | `number` | `0` | Finite signed clamp; 0 leaves offset unclamped |
| `depthCompare` | `string` | `'less'` | Depth comparison function |
| `stencilReadMask` | `number` | `0xFFFFFFFF` (WebGPU default) | Stencil read mask, top-level `GPUDepthStencilState` |
| `stencilWriteMask` | `number` | `0xFFFFFFFF` (WebGPU default) | Stencil write mask, top-level `GPUDepthStencilState` |
| `frontFace` | `'ccw' \| 'cw'` | `'ccw'` | Triangle front-face winding order |
| `cullMode` | `string` | `'back'` | Face culling mode |
| `blend` | `MaterialBlendState` | opaque | Blend state for alpha blending |
| `alphaToCoverageEnabled` | `boolean` | `false` | Enable MSAA alpha-to-coverage for cutout/partially covered materials |
| `stencil` | `MaterialStencilState` | no-op | Stencil test state (`StencilFaceState` per-face) |

`MaterialStencilState` (for the `stencil` field): `compare` / `failOp` / `depthFailOp` / `passOp` apply per-face (`stencilFront` / `stencilBack`). The mask fields are NOT on `StencilFaceState` -- they are top-level on `MaterialRenderState`.

Full interface source (SSOT): [`src/material/asset.ts`](./src/material/asset.ts).

### `DirectionalLight.direction` field semantics

> feat-20260518-pbr-direct-lighting-mvp / w17.5 -- `DirectionalLight.direction` (an `array<f32, 3>` column since feat-20260709 M2) is the **outgoing direction**: light from source pointing toward the illuminated point in world space; shader fragment internally `normalize(-view.lightDir)` reverses to get the BRDF L vector. Host (`render-system-record.ts`) verbatim uploads the host-provided `direction` components to the view UBO, shader holds the reverse semantic unilaterally (single SSOT, no double-negation risk).

| Default | Meaning |
|:--|:--|
| `direction = [-0.5, -1, -0.3]` | Sun-like from upper-right-behind shining down onto forward-facing objects (M0 spike-report locked value; shared across multiple demos in `populateDemoWorld`) |
| `color = [1, 1, 1], intensity = 1` | White light unit intensity (GGX direct light SSOT default case) |

**Shading**: Directional light data belongs to its ECS component; BRDF internally `nDotL = max(dot(n, l), 0.0)` naturally clamps back-face -> 0; `intensity = 0` is a legal case (feat-20260518 case C 0 light physically-correct black screen).

## Relationship with `@webgpu/types`

- **Dependency**: `@webgpu/types ^0.1.69` (version lock strategy detailed in repo root `AGENTS.md`).
- **Shape alignment**: Each alias is the `@webgpu/types` literal union it names; flag and size values stay the W3C globals (`GPUBufferUsage` etc.) with no forgeax alias.
- **No redefinition**: This package never writes `export const BufferUsage = { MAP_READ: 0x0001, ... }`.
- **Intentional differences**: None (this package only alias pass-through, zero shape divergence).

## Related packages

- [`@forgeax/engine-rhi`](../rhi) -- pure interface package, consumes POD types exported by this package.
- [`@forgeax/engine-rhi-webgpu`](../rhi-webgpu) -- WebGPU thin shim implementation (M2 introduced).
- [`@forgeax/engine-runtime`](../engine) -- async factory entry (M3 consumes this package indirectly via `@forgeax/engine-rhi-webgpu` injection).

### Name disambiguation (three layers)

The unqualified word "name" appears at three different semantic layers. Confusing them leads to silent bugs -- each layer has a distinct storage location, resolution rule, and consumer.

| Layer | What it is | Where it lives | How to read it | When to use it |
|:--|:--|:--|:--|:--|
| **Asset display `name`** | A producer-derived display label, separate from the source GUID and runtime handle; never stored on the POD | The producer applies `deriveAssetName` and publishes `CatalogEntry.name`; an authored name wins, followed by the package basename fallback | `assets.catalogEntry(guid)?.name` | Inspector display, error messages and debug logs |
| **Entity `Name` component** | An ECS component (`{ value: string }`) attached to spawned entities | ECS world storage (`world.get(entity, Name)`) | `world.get(e, Name).value` | Scene-graph debugging, joint-path resolution in skinning -- anything keyed off an entity's glTF node name. Unchanged by this feat (OOS-5) |
| **material module id** | Published identifier of a material shader (e.g. `'forgeax::default-standard-pbr'`) | Derived from the cooked pass program; not an authored asset field | `MaterialAsset.passes[].program.module` | Shader module lookup and pipeline selection |

> [!TIP]
> **How to choose**: when displaying a source asset, read its `CatalogEntry.name` (layer 1). When reading a spawned entity's original node name from glTF/FBX, use the `Name` ECS component (layer 2). When binding a custom material pass, use its cooked `program.module` identifier (layer 3).

**Example**: A `Hero.glb` file imports as a single-asset package (path `'hero.glb'`, 1 mesh asset) without an authored display name, so the producer publishes `'hero.glb'` as the Catalog name (the extension is kept). A single authored entry named `NewMaterial` in `Materials.pack.json` publishes `NewMaterial`. Entity `Name` components on nodes inside the scene read `'Helmet'`, `'Sword'`, etc. from the glTF node hierarchy. A custom PBR module published as `'forgeax::custom-stylized-pbr'` routes through the cooked pass.

**Identity types**: `AssetHandle` identifies runtime content; a GUID identifies source content; `CatalogEntry.name?` carries its producer-derived display label. See [`skills/forgeax-engine-assets/SKILL.md`](../../skills/forgeax-engine-assets/SKILL.md) for the full identity model.

### ShaderModule naming disambiguation

The unqualified name `ShaderModule` collides across two layers -- see [`packages/shader/README.md`](../shader/README.md) for the canonical disambiguation. In short: **wgsl ShaderModule** (from `engine-shader`, importable `.wgsl` file-level unit with `#define_import_path`) is distinct from the **RHI ShaderModule handle** (from `engine-rhi`, GPU-side compiled-shader opaque handle created by `rhi.createShaderModule`). The two are distinguished by module path only.

## FAQ

**Q: Why not directly `import type { GPUTextureFormat } from '@webgpu/types'`?**

A: Single-source strategy -- forgeax callers uniformly source from `@forgeax/engine-types`, making future spec version switches (`@webgpu/types v0.2.x` may introduce breaking changes) require adaptation only in this package.

**Q: Why not export runtime enum values (`BufferUsage.MAP_READ` etc.)?**

A: Decision S-6 / research F-2 option (b): spec at W3C CR 3.6 already defines `GPUBufferUsage.MAP_READ === 0x0001`; redefining would introduce dual-source silent breakage risk (charter proposition 4 explicit failure principle).

## Upgrade path

`@webgpu/types` upstream patches follow `.github/dependabot.yml` auto-PR + monthly human review fallback (decision S-4). v0.2.x major version switch requires a new closed loop (remove `ExplicitUndefined` mapped type and other migration steps).

## Mesh LOD contract

`MeshAsset.lods` is an ordered list of ordinary lower-detail MeshAsset GUIDs;
the owning MeshAsset is always LOD0. Each entry names the **screen size** below
which it is drawn: the world bounding sphere's diameter over the view height,
the same quantity as Unreal's `ScreenSize` (`r / (d tan(fovY / 2))` in
perspective, `2r / viewHeight` in orthographic views).

```ts
interface MeshLodLevel {
  mesh: AssetGuid;
  screenSize: number; // > 0, finite, strictly decreasing by level; may exceed 1
}
```

A value above 1 is legal and is how a large mesh near the camera switches: a
25 m tree (sphere radius about 15 m) seen with a 37 degree field of view has
screen size 1 at 45 m, so a LOD1 that should start 30 m out needs about 1.5.
To author by distance, convert once with `lodScreenSize({ radius, distance,
fovY })`; the stored value stays one metric, so zoom (a narrower field of
view) keeps detail farther out, as in Unreal. Godot visibility ranges and
Three.js `LOD.addLevel(object, distance)` are distance-based; their distance
`d` for a sphere of radius `r` maps to `r / (d tan(fovY / 2))`.

The optional `lodHysteresis` is a fractional band in `[0, 1)`. LOD data is
authoring metadata, not a new asset kind: every lower GUID must be present in
the same Pack closure and in the root mesh `refs[]`.

`screenSize` is absolute for every level. This keeps the glTF `MSFT_lod`, FBX
`FbxLODGroup`, sidecar, CPU selector and GPU row layout on one contract;
runtime never compares a level against a non-adjacent level.

> [!NOTE]
> `screenSize` replaced `screenCoverage` (diameter over *half* the view
> height, capped below 1). A `MeshAsset` that still carries `screenCoverage`
> is rejected; cooked mesh artifacts and import sidecars written before the
> change are read as `screenSize = screenCoverage / 2`, which keeps their
> perspective switch distances. Re-import or re-cook to rewrite them.

`ClippingPlane` and `ClippingOptions` describe up to six world-space Hessian
planes. `normalizeClippingPlanes` rejects invalid coefficients with
`ClippingContractError`; `withClipping` authors ordinary root parameters and
values, preserving the existing material inheritance and publication route.

### Standard stochastic coverage

`STANDARD_MATERIAL_PARAM_SCHEMA` declares `alphaHash: f32 = 0`. The render
authoring factory exposes it as a boolean and publishes the numeric value in
the existing material contract. It does not add another blend mode, render
queue, asset kind or shader variant axis. See the
[render contract](../render/README.md#alpha-hash) for pass behavior.

`MaterialStaticSwitches.alphaClipping` is an author-time Standard feature choice.
`false` removes `alphaCutoff` from the selected schema and values without changing
the source declarations or inheritance. Together with explicit `alphaHash: false`
and `displacement: false`, it permits the known Standard shadow Surface to use
opaque coverage. Live numeric values do not make this commitment.

## Material fragment outputs

`MaterialPass.outputs` is the root-owned ordered color-output contract. Index is
WGSL location; names are unique identifiers; formats are color formats; integer
outputs reject blending and write masks contain only RGBA bits. Children inherit
the root declaration. `validateMaterialOutputs` returns
`material-output-contract-invalid` with material, pass, location and reason.
`MaterialRenderState.outputs` is the selected pass projection used by pipeline
caching, not an additional authoring field. See [public MRT](../render/README.md#public-material-mrt).

`MeshAsset.distanceField` optionally retains validated offline `MeshDistanceField`
POD and source `sectionSidedness`. Geometry owns the algorithm/codec; Import owns
production and Assets Runtime owns publication admission. The field is local to
that Mesh identity and does not imply a renderer, instance placement, material
alpha coverage, or live deformation support.
Loaded attachments also retain `artifact.integrity` and `artifact.assetCodec`
from their verified publication. `artifact` is absent on generated field data
before admission; geometry/source digests cannot substitute for the encoded
artifact digest or its codec profile.

`MaterialProgramAbi.sceneIndexEntry` is optional: absence means a direct-only
program, rather than a synthetic GPU Scene entry. Row bytes and vertex/resource
facts remain producer-derived; consumers admit indirect work only when the
scene entry is present. `unlitMaterialParameters` shares one authored parameter
contract between format producers and rendering factories.

## Terrain asset vocabulary

`TerrainSource` is a finite metre-based XZ heightfield with ordered weight/height/alpha layers. `TerrainAsset` adds GUID-linked grids and sections without replacing author samples. The ordinary Asset union and shared handle vocabulary include `terrain` / `TerrainAsset`. Terrain validation failures use the closed `TerrainError` discriminant. Source constraints and producer/runtime boundaries are documented by [Terrain](../terrain/README.md).

The `navigation-mesh` Scriptable Pack kind carries portable baked navigation
polygons. Its explicit build-time producer is `@forgeax/engine/import/navigation-bake`;
ordinary Cook/Catalog delivery preserves the GUID and producer freshness digest.
Player loading carries no Recast compiler dependency.

## Audio source publication

`AudioClipAsset` is a closed buffered/streamed union: encoded `bytes` or a versioned PCM16 `stream` with HTTP locator. `ArtifactDescriptor.delivery: 'stream'` requests deferred body admission; loaders and decoders preserve the ordinary descriptor/GUID authority. Host streaming failures and counters follow [the audio contract](../audio-webaudio/README.md#long-audio-through-source-meta-and-guid).

## Texture layout validation

`deriveTextureLayout` validates canonical shape, format, mip policy, packing order
and byte length, then returns the complete per-mip layout. `validateTextureLayout`
uses the same checks and field observations when only validity is needed. It
retains no per-mip records: validation still takes O(mip count) work, with O(1)
scratch output. Neither entry retains a payload cache or assumes immutable
caller declarations.

`createMeshMaterialSlotTable` derives first-use slot identity and unique names
for source import and sidecar publication. Geometry projects these entries to
runtime GUIDs and applies the accepted reimport mapping and author defaults.

`isFiniteBounds3` admits the first six numeric min/max lanes only when every
axis is finite and ordered, including zero-volume boxes. Mesh and animated-import
entrypoints retain their own exact-array shape requirements. Animated bounds
also validate the copied float32 payload so finite source numbers cannot overflow
into infinite GPU culling bounds.

Surface dynamic-input field types and byte footprints have one Types authority.
The derived layout supplies CPU write widths and generated WGSL word loads;
vec3 alignment remains 16 bytes with 12 bytes of values, and u32 stays an integer
load. Page budgets, identities, atomic writes and GPU retirement keep their existing owners.

`srgbChannelToLinear` and `linearChannelToSrgb` own the CPU IEC transfer curve.
Material projection, cookie preparation and image display consume those functions;
negative channels follow the linear segment unless a calling API explicitly preserves them.

`MATERIAL_NUMERIC_LAYOUT` supplies numeric material byte size, alignment and WGSL
type for ABI derivation, parameter modules, reflection checks and GPU Scene rows.
The distinct color alias and vec3 payload/alignment rules remain explicit.

`MATERIAL_TEXTURE_LAYOUT` supplies sampled-view dimensions, default sample types
and WGSL declarations. Both layout tables are immutable. Explicit comparison
samplers emit `sampler_comparison`; automatic texture samplers stay filtering samplers.

Material layout identities hash their canonical UTF-8 JSON with `@noble/hashes`
SHA-256. The synchronous browser/Worker-safe digest retains the `sha256-` prefix.

`stripWgslComments` blanks nested WGSL comments while preserving token separation,
UTF-16 offsets and CR/LF boundaries. Material inspection, compiler admission, VFX
and replay use this compiler-free lexical operation. Comment spans are blanked as
whole runs between line boundaries, avoiding one replacement match per UTF-16
code unit for large generated comments. It does not validate WGSL.

`encodeBase64(bytes)` encodes exactly the selected `Uint8Array` view with the
standard alphabet and padding. It uses an available native byte codec, otherwise
a bounded-chunk JavaScript encoder that needs no DOM globals. Pack retains its
canonical blob validation and decoding; data-URI media types stay with callers.

Texture mip geometry is shared by layout, upload, rendering and readback.
`numMipLevels({ width, height }, depth?)` derives a full chain; only a 3D volume
passes depth, never an array's layer count. `mipDimension(size, level)` derives
one axis with unsigned arithmetic. Callers still own extent/level admission and
packed versus generated policy.

### Imported output declarations

`ImportSubAsset` owns the GUID, source locator, optional semantic `sourceKey`, kind,
and optional display `name` shared by persisted Meta and import consumers.
`ImportedOutputDeclaration` adds topology compatibility policy to that same
contract. Previous and proposed outputs use that type directly; their role is
expressed by the containing field, not duplicate aliases.

Catalog revision windows use Types’ `checkCatalogRevisionContinuity` for the same
root membership, monotonicity and single-step rules in Pack production and Runtime
replica admission. Shape validation and replica row/scope checks remain separate.

`fnv1a32` hashes numeric words; `fnv1aUtf16` hashes JavaScript code units. These
non-cryptographic helpers preserve existing cache identities. Byte streams, word
streams, UTF-16, and protocol-specific code-point encodings remain distinct.

Asset publication output-set digests, deterministic generations and complete receipt/locator tuples come from `createAssetPublication`. Both runtime Pack producers and DDC use this realm-neutral protocol construction; DDC alone owns staging and current/last-known-good lifecycle.

Compiled `ParamSchemaEntry` defaults belong only to numeric UBO fields. Texture,
sampler and storage entries declare bindings without a default payload. Admitted
numeric arrays are copied and frozen; resource values stay with the material
asset and resource binding owners. Admission rejects a resource `default` field
with a diagnostic naming the parameter and binding type, including dynamically
supplied schemas.

`WGSL_NUMERIC_LAYOUT` owns the byte size and alignment of host-shareable 32-bit
scalars and float vectors. Material parameters, dynamic records, GPU Scene and
VFX layouts project those facts; each consumer retains its field vocabulary,
member order, final struct padding and allocation limits.

`isValidAssetGuidString` admits UUID dash-form strings for both producer and
runtime boundaries. It accepts mixed case and any version bits; canonical
lowercase and identity generation remain Pack policies. Pack derives its
`AssetGuid` byte brand from this package.

Import and verified runtime envelopes derive their shared identity and payload
fields from AssetEnvelope. Each boundary retains its own reference table and
artifact representation.

## Runtime GPU texture assets

`TextureAsset` retains its byte-backed `data`/`encoding` contract. Independent
`GpuTextureAsset` holds a generator GUID/output reference and a derived descriptor;
reading it never reads GPU pixels. `SampledTextureAsset` is the consumer union.
`TextureGeneratorAsset` declares finite raster passes, numeric parameters, explicit
texture/sampler inputs, output descriptors and transient targets. Prepared program
artifacts carry WGSL, reflection, compiler provenance and selected target formats.
`validateTextureGenerator(value, true)` requires that prepared closure.

Generated outputs select built-in reductions through `mipFilter` on
`mips: { kind: 'generate' }`. Omission selects `box`. An output with
`mips: { kind: 'custom', levelCount }` is filled by the recipe's own raster
passes and cannot select a built-in filter. Custom transient chains use the
same policy. Raster destinations share the pass's `mipLevel`; each local
sampled read may select its own `mipLevel`. Both selectors default to zero.
The validator checks bounds, prior writes, attachment extent and layers,
non-overlapping reads and writes, and coverage of every published level.
See [GPU mip generation](../assets-runtime/README.md#gpu-mip-generation).
