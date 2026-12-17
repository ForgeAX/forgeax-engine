# @forgeax/engine-assets-runtime

## Private generated content

`adoptPreparedContent(pack, fields, beforeCommit)` consumes a single-use preparation from
`preparePublication`. It checks the captured source and runtime revisions,
validates the complete candidate closure (including keyed Scenes), and atomically
replaces runtime content under its managed identities. Optional field patches
carry current live author values into that candidate. Scene reference indices resolve
against the candidate Pack table. Optional synchronous acceptance can spawn a new
consumer before commit; rejection rolls back every sibling asset. Failure leaves the previous
content intact; source Catalog/publication evidence remains unchanged and
`sourceOf` reports modified runtime content. Ordinary Runtime Pack admission keeps
its existing collision and publication rules. App owns author preview lifetime;
this capability does not introduce editor state into game registries.

Acceptance may read candidate content and retain/release consumer references.
It cannot change content, publish another transaction, capture versions or read
an observer batch after dependency validation. A rejected callback leaves cleanup
of its external consumers to the caller; restoring content does not undo World
side effects or consume caller-owned consumer references.

`AssetRegistry` owns runtime asset identity, content, revisions and lifetime.
Games create or load one asset, bind its handle, and edit that same asset. A
Renderer, physics world or player adopts changes at its own execution boundary.
View uses these engine operations; editing requires no tool, override component
or caller-maintained version.

## Runtime entry

Use the asset owner supplied by Engine/App. A standalone World can supply one:

```ts
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { World } from '@forgeax/engine/ecs';
import { createBoxGeometry } from '@forgeax/engine/geometry';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const assets = new AssetRegistry();
const world = new World({ assets });
const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
const material = assets.create(Materials.standard({
  baseColor: [1, 1, 1, 1], roughness: 0.5,
})).unwrap();
world.spawn(
  { component: Transform, data: {} },
  { component: MeshFilter, data: { assetHandle: mesh } },
  { component: MeshRenderer, data: { materials: [material] } },
).unwrap();
assets.update(material, { values: { roughness: 0.2 } }).unwrap();

// ECS bindings hold their own references after spawn succeeds.
assets.release(mesh).unwrap();
assets.release(material).unwrap();
```

| Operation | Contract |
|:--|:--|
| `create(content)` | Capture and validate independent runtime content; return a caller-owned handle |
| `load(guid, kind, { signal }?)` | Read the verified source closure, or retain the already loaded runtime identity |
| `read(handle)` | Return detached content, including copied arrays and buffers |
| `read(handle, fields)` | Return only the named top-level fields as detached content from the current revision |
| `update(handle, patch)` | Commit a validated patch; material `values` merge named parameters |
| `replace(handle, content)` | Replace complete same-kind content under the existing handle |
| `writeRange(handle, range)` | Commit a mesh attribute, texture pixel or Terrain height range |
| `copy(handle)` | Create independently editable content and preserve its admitted domain contracts |
| `snapshot(handle)` | Retain exact content and dependency versions; dispose when finished |
| `unload(guid)` | Release the Registry's cached runtime identity if it is the sole holder. Returns `false` when unloaded or still held. A later load can adopt a fresh identity. |
| `reload(handle, { conflict })` | Explicitly adopt a current source closure without silently discarding gameplay edits |
| `source(handle)` / `sourceOf(handle)` | Read adopted provenance / adopted provenance with the modified flag |
| `retain(handle)` / `release(handle)` | Transfer reference ownership independently of rendering |

Full signatures live in [AssetRegistry](src/asset-registry.ts). Mesh geometry
factories belong to [Geometry](../geometry/README.md); there are no reserved
built-in mesh handles or additional World payload registrations.

`load(guid, 'mesh', { usage: 'render' })` allows a verified static Mesh to keep its
draw metadata in Engine and its geometry in a split Render Worker. If preparation
or exact recovery cannot be provided, the load keeps complete CPU content.
The split Render Worker reserves bytes before handoff. A first load can take
the built-in Mesh decoder's original, exclusively held backing. Other eligible
loads use a private copy. A normal load can take precedence before handoff or
restore the same revision after handoff.

Pass the same usage to a Scene load to prefer Render residency for its
draw-only Mesh references. A direct MeshFilter reference qualifies when no
other reference in the closure needs that Mesh. Nested scenes and unknown
component schemas use the ordinary CPU path. During Engine Worker bootstrap,
the staged split receiver prepares requested geometry after its device becomes
ready and before it accepts its first World publication.
A second split Render receiver restores that revision into shared Engine CPU storage before
it publishes its first scene. Each receiver then owns its own render resources.
`meshCpuResidency(handle)` reports the current mode, the Registry bytes and the
recovery artifact bytes, and whether the handoff transferred original storage
or copied it. For CPU residents, `cpuRetentionReason` reports the
ordinary CPU requirement, the receiver topology or the reason the current Mesh
revision could not move to Render. Recovery artifact capacity and Render
preparation have distinct budget reasons. The Render budget charges prepared
Mesh content until its leases and release grace have ended. The storage field
distinguishes a lease on the original publication from an independent copy.
Producer caches and GPU allocations have separate owners.

Select fields when gameplay only needs retained asset data.

```ts
const { materialSlots } = assets.read(meshHandle, ['materialSlots']).unwrap();
const { shape, format } = assets.read(textureHandle, ['shape', 'format']).unwrap();
```

The handle's payload type determines the accepted keys and result type. Field
reads work for built-in and custom assets, including GPU texture descriptors.
They copy only the selected values and perform no I/O, readback or residency
changes. A missing optional field returns `undefined`. A render-resident Mesh
can return its material slots, bounds, submeshes and layout declarations. A
selection that includes transferred geometry fails with
`asset-cpu-data-unavailable` and lists the unavailable fields in `detail.fields`.

Use ordinary `load(guid, 'mesh')` before reading complete content, copying,
editing or building a collider. It restores complete CPU content for the same handle and revision.
Concurrent loads share the restore. If every waiting load is cancelled before
adoption, the Mesh keeps its visual residency.
Until then, synchronous geometry operations return `asset-cpu-data-unavailable`
and exact triangle picking can report `cpu-geometry-unavailable`.

## Content created during play

Debris, grown plants, per-wave ships or a town regenerated from a new seed need
no Pack declaration. A game plugin injects the realm's `assets` owner, creates
content with `create`, and registers each inverse in a generator effect, so
Fiber disposal (removal, hot replacement or failure) despawns before releasing:

```ts
import { createBoxGeometry } from '@forgeax/engine/geometry';
import type { Plugin } from '@forgeax/engine/plugin';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

export const debris: Plugin.Object = {
  name: 'game/debris',
  inject: ['world', 'assets'],
  apply(ctx) {
    const assets = ctx.assets!;
    ctx.effect(function* () {
      const mesh = assets.create(createBoxGeometry(0.5, 0.5, 0.5).unwrap()).unwrap();
      yield () => assets.release(mesh).unwrap();
      const material = assets.create(Materials.standard({ baseColor: '#ff6a1a' })).unwrap();
      yield () => assets.release(material).unwrap();
      const entity = ctx.world.spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      ).unwrap();
      yield () => ctx.world.despawn(entity).unwrap();
      assets.update(material, { values: { roughness: 0.2 } }).unwrap();
    });
  },
};
```

| Fact | Contract |
|:--|:--|
| Identity | Owner-local handle only: `guidOf` and `sourceOf` return `undefined`, `reload` fails with `asset-reference-invalid`, and nothing enters Catalog, source or DDC |
| Edits | `update`, `replace` and `writeRange` keep the handle and bound entities; create per wave or seed and edit existing handles per frame |
| Worker boundary | The Engine Worker's owner publishes rows for new content, field patches for material values, and retires handles after the last reference is released |
| Materials | Default program selections need no cook; authored `staticSwitches` require a published selection, otherwise `material-specialization-not-cooked`. `load` a Pack material that publishes the selection and `copy` it for per-instance values |
| Tangents | Geometry factories emit `TANGENT`. Normal-mapped surfaces read it, so custom meshes for them supply `computeTangentVec4(positions, normals, uvs, indices)` |
| Inspection and save | View target inspection reports these references as `unregistered`; exporting them to durable Scene source requires an explicit publication |

`packages/app/src/__tests__/runtime-procedural-content.integration.test.ts`
runs this plugin against a separate Renderer namespace through structured-clone
publication, including edit and retirement evidence.

`await assets.readMeshGeometry(guid, { signal })` reads independently owned
published base geometry for CPU processing. The `MeshGeometry` result contains
vertices, empty attribute layout declarations, `attributeStorage: 'interleaved'`, optional indices, submeshes and optional AABB, with no
Asset `kind`, runtime handle or render-readiness receipt. It uses the configured
source's verified Pack/artifact transport and Mesh decoder, checks canonical
geometry, and rejects cancellation, invalidation, decoder retirement, changed
publication or owner replacement before returning. Concurrent readers share
transport, while their returned buffers remain independent.

This operation does not load default materials or LOD Assets, install material
programs, retain a decoded source root, or adopt runtime content. Read it only
when the consumer separately owns its actual rendering materials and LOD policy.
Use ordinary `load(guid, 'mesh')` for the complete render dependency closure and
`read(handle)` for runtime-edited content; a source geometry read neither reads
nor overwrites those edits. Import, cooking and Catalog authority remain with
the existing producers.

## Source loading and Catalog

Source GUIDs identify authored outputs. Runtime handles identify admitted content
within their owner. Catalog is navigation and producer evidence; changing a
Catalog row does not overwrite game edits or rebind existing entities.
Publication generation belongs to the immutable content tuple; Runtime Pack
derives it from content, so its numeric order is not publication order.
Sequenced sources attach `revisions` to the successful `enumerate()` Result,
captured with those rows even when a root is empty, and send contiguous
`CatalogDelta.revisions` windows. The replica retains the accepted root revisions
and rejects gaps, replay and conflicting tuples. Sources without this sequence
evidence must advance their publication generations monotonically. Author
timestamps remain provenance: a dependency rebuild can leave them unchanged.

Sequence state costs one counter per producer root; incremental admission visits
only the delta's rows and roots. Enumeration and reconciliation are explicit
Catalog reads, never per-frame change detection. A composed source preserves the
captured revision metadata; a reconciliation gap requires its consumer to obtain
a fresh baseline before using subsequent deltas.
For a sequenced source, `get(guid)` returns rows already accepted through a complete
publication window, including first materialization. A partial demand response
cannot advance the root past updates to other assets: an unpublished result is
rejected while the accepted rows and stream remain unchanged and ready for later
valid windows. Sources without sequence evidence retain ordinary demand admission.

Material Cook records remain with the decoded publication and shader owners.
Mutable runtime content and its snapshots contain the material contract and
values, without another `cooked` program/ABI tree per material. Content budgets
therefore charge the accepted material data rather than duplicate publication
records. Program validation and static-selection admission still precede content
publication; numeric edits retain their accepted program projection.

```ts
assets.configurePackIndex('/pack-index.json');
const material = (await assets.load(materialGuid, 'material')).unwrap();
assets.update(material, { values: { roughness: 0.2 } }).unwrap();
const saved = assets.snapshot(material).unwrap();
try {
  const fixed = saved.read<import('@forgeax/engine/types').MaterialAsset>(material).unwrap();
  // Use fixed content while the live asset may continue changing.
} finally {
  saved.dispose();
  assets.release(material).unwrap();
}
```

A URL Catalog source binds to the first verified authoritative snapshot's scope
and generation. An explicit `configureRuntimeBinding(binding)` or
`createCatalogSource({ expectedScope })` fences that identity before the first
read. Later foreign scopes, generations and unfenced arrays are rejected.
Relative package locators resolve against the Catalog URL. A raw source file
cannot masquerade as a cooked `packageUrl`.

`createCatalogSource`, `setCatalogSource`, `enumerateCatalog`, `listCatalog` and
`subscribeCatalog` expose the existing navigation surface. Enumeration is an
explicit caller operation; runtime change adoption does not enumerate Catalog.
Producer deltas update named rows; discontinuity requires explicit reconciliation.
An injected import transport can request a declared unpublished output. Runtime
writes do not invoke Import, Cook, DDC or a filesystem save.

A source read verifies the complete Pack tuple, artifact lengths and SHA-256,
then invokes installed domain decoders. The runtime graph follows the selected
output's declared references. Publication evidence records versions and digests
for the complete package. New dependencies and content become visible together.
A failed read, stale publication or decoder failure cannot replace the previously
accepted runtime closure.

## Domain preparation

Compiled Pack materials share validated immutable ABI facts. Scriptable Pack
materials admit the verified WGSL source library before rendering. The Asset
Registry resolves program requests in the renderer's context and shares the
selected artifacts across equal source and static contracts. Runtime edits and
decoded source data stay detached.

Engine/Runtime installs the default domain contributions. A bare Registry must
install the contributions used by source loading or custom content. For example,
a Terrain closure also requires its Material, Texture and Sampler owners.
Missing preparation produces a structured failure; it does not bypass validation.
Built-in source kinds follow the [ScriptablePack matrix](../pack/README.md#scriptablepack-in-30-seconds).

`defineAssetKind<P>('kind')` binds a custom payload type. Install its
`AssetDecoderContribution` with `assetDecoderPlugin(contribution)` in a Cordis
Fiber, or own the lease from `assets.installDecoder(kind, decoder)` directly.
`assetsPlugin(assets)` supplies the same runtime owner to a host context.
During source adoption, synchronous `prepare` may read detached content and
declare dependencies. Reentrant writes, lifecycle/source replacement and
fixed-version or observer creation/reads fail with `asset-write-conflict`; void
lifecycle operations throw that structured error before changing the owner.

A decoder with only `decode` can load read-only source content; runtime creation
and writes require its synchronous `prepare` contract.

| Content | Adoption policy and detailed owner |
|:--|:--|
| Material / Sampler | [Render](../render/README.md#materialasset-render-contract) shares one accepted material per context; value edits retain compatible programs, structural edits prepare a new contract |
| Mesh / Texture | Geometry layout and image shape validate before commit; Render owns selected uploads and resource retirement |
| Terrain | [Terrain](../terrain/README.md#runtime-editing-and-adoption) derives canonical sections and handles height ranges; Render and Physics retain exact accepted versions |
| Animation / Skeleton / Skin | [Animation](../animation/README.md) adopts at sampling boundaries; binding and playback time remain instance state |
| Audio / Video | Native playback owners consume admitted source versions; playback intent and cursor remain instance state |
| VFX | [VFX](../vfx/README.md) validates effect content; [VFX Render](../vfx/src/render/README.md) owns GPU replacement and ordered tick intents |
| Scene / Plugin | Definitions affect later instantiation or activation; changes do not broadcast over running entities or native Fibers |
| Navigation | [Navigation](../navigation/README.md) admits bounded topology and owns query workspaces; the producer owns bake freshness |

## Scene references and failure atomicity

Native Scene creation externalizes component references using the registered
schema. Source Scene payloads retain their owning Catalog `refs` table until
instantiation. Only `asset(kind)` fields and their arrays decode asset references;
ordinary numeric and string values keep their original meaning. Nested Scenes
use their own table; instance overrides use the parent table. Wire `null` is an
empty asset reference and wire `0` selects the first table entry.

Entity references resolve within the complete instance before spawning. A
malformed reference, publication-fence mismatch or post-spawn binding failure
releases partial entities and holds. Collecting an instance follows schema
references and admitted source provenance. Runtime-created referenced content
needs an explicit publication when exporting to durable GUID-based source.

## Concurrent load and cleanup contract

Each load observes its own AbortSignal. Cancellation ends that wait; admitted
shared I/O remains available to other consumers. Owner disposal aborts pending
reads and prevents late cache refill. `invalidate`, `invalidateAll` and Catalog
reconciliation affect source reads; accepted runtime content changes through
explicit reload. `trimReadCache` drops disposable completed reads.

Every load admits and reads the references of one asset together, for any
root kind. `maxConcurrentReads` (default 8) bounds the reads in flight and,
for each load, the on-demand productions that load has in flight. A production
may itself load through the same registry: that load has its own limit and
never waits for its caller. A row that two paths reach is admitted once and
both wait for that admission. A failed closure reports its
first failed reference in declared order; siblings already started finish their
own read. Complete-closure promotion still fences the decoded work, so no
member of a failed closure becomes Ready. Rendering scene loads additionally
start their known Packs before admission.

Publication reference checks index each shared output table once per check,
including deferred references. The index is discarded when the check returns;
subsequent reads still validate current dependency digests and generations.

`assets.loadMany(guids, kind, { signal })` loads a finite homogeneous roster
serially. Its closure reads share verified Pack documents and GUID indexes until
the operation settles, then release them. Ordinary independent loads retain only
in-flight Pack reads; there are no retention timers or weak document caches.
Each returned entry owns one grant, including duplicate GUIDs. Failure or
cancellation releases earlier grants and admits no later read. Existing runtime
handles keep their gameplay edits, and Catalog replacement cannot mix sources
within a batch. Decoded runtime content and shared immutable material facts stay
with their accepted consumers. Use this operation for a known startup roster,
rather than reopening the same large Pack for each asset or increasing decode
concurrency to hide repeated parsing. An optional awaited `onProgress(completed, total)`
callback can report progress or yield to the host without closing the shared
read scope. It receives no grants; handles stay batch-owned until success.
Cancellation, source replacement or a thrown callback rolls back admitted grants.

Transient network/body failures and HTTP 408/429/500/502/503/504 retry twice,
after 250 ms and 750 ms, with `cache: 'reload'`. Aborts and permanent errors fail
without retry. Cache reuse retains descriptor identity and integrity validation.
Capture uses the exact bound source transport, with bounded stored-byte caching;
a different source never borrows an unrelated URL-only cache.
Fixed capture and publication preparation decode identity or Zstd platform Response
documents through the ordinary document reader before validating publication tuples
and artifact integrity. Custom response `json()` readers retain their decoding authority.

## Material publication inspection

`MaterialReady` is `{ status: 'Ready', record }`. Its validated record owns
publication identity, source closure, parameter contract and verified program
bytes. `inspectMaterialRuntime(ready)` returns detached diagnostic facts.
`inspect(guid)` observes source evidence; `sourceOf(handle)` reports the accepted
publication and whether runtime content has changed since adoption. Runtime
consumers use the program projection attached to that owned content.

Adoption registers every cooked program's verified byte declaration and parameter
contract. It does not decode or analyze every WGSL variant. The first selected-program
lookup prepares that source in ShaderRegistry, and later users share its immutable
CPU facts. All program bytes, references and receipts still pass the existing loader
verification; asset readiness does not imply that every source has been analyzed.

View-clipping contexts project their already cooked program keys into the
ShaderRegistry's ordinary variant manifest. Families preserve pass, address and
vertex-color ABI; their referenced sources remain lazy. Worker publication carries
the complete key closure and rejects a missing program before adopting any row.

Runtime selects only prepared program contexts. Root and child source materials
preserve explicit static choices; parent inheritance is flattened at admission.
Ray-hit and Card-capture programs share the same complete artifact verification.
Missing bytes or a mismatched context reject preparation; no runtime shader
compiler or guessed module name repairs the publication.

### MaterialAsset runtime recovery

`MaterialAsset` sources keep `passes`, `values`, `parent` references and per-slot
`coordinates` in one closure. Source cook prepares the program contract; runtime
recovery repairs the owning input and retries the operation. Shader binding rules
belong to [Shader](../shader/README.md#materialasset-and-shader-route).

| Code | Recovery |
|:--|:--|
| `material-specialization-not-cooked` | Cook and publish the missing program selection |
| `material-parent-not-found` | Restore the parent in the source closure |
| `material-value-type-mismatch` | Correct the parameter value before retrying the write or load |
| `material-reflection-binding-mismatch` | Correct shader parameters and re-cook the binding contract |

## Runtime image bytes decoder

`decodeImageBytes(bytes, mime, { colorSpace?, mipmap? })` decodes PNG/JPEG bytes
with browser `createImageBitmap` and `OffscreenCanvas`, returning a
`Result<TextureAsset, ImageError>`. Feed the result to `assets.create` and bind its
handle. It performs neither network I/O nor GPU upload. Missing browser
capabilities, unsupported formats and decode failures remain structured errors.
Shipped source textures use the same ordinary Catalog/Pack loading path.

## AssetEvidence SDK boundary

`inspect(guid)` projects injected source, Catalog, Cook
receipt and package verification evidence. `configureAssetEvidence(source)`
provides that host capability. Missing evidence remains unknown, and source
readiness is distinct from actual runtime adoption or GPU completion.
Source and Cook audit vocabulary belongs to the [asset authority schema](../../schemas/asset-authority.schema.json).

## Error model and verification

Branch on the owning structured `code`, `expected`, `hint` and `detail`. Repair
invalid content, a missing decoder, source publication or native capability at
that boundary, then retry. Budget failures and write conflicts preserve the
previous content. Runtime edits, source publication, renderer adoption and GPU
completion are distinct facts.

The focused contracts are exercised by
[owned asset content](src/__tests__/asset-records.unit.test.ts),
[Catalog wire loading](src/__tests__/catalog-wire.integration.test.ts) and
[source reload](src/__tests__/asset-registry-recook.integration.test.ts).

## Runtime content

A mesh owns one vertex buffer in its admitted layout. Rigid meshes can keep
split streams for presentation. Fixed versions retain that layout for engine consumers. Detached public reads
from live assets or fixed snapshots receive interleaved rows. Both preserve the live stream storage,
and copying an asset preserves the original layout in the independent copy.
Full authoring channels are validated on admission and then discarded. The native binary decoder validates rows directly without
allocating duplicate channels. Read CPU lanes through geometry's
`meshAttributeWindow`; request explicit contiguous output with `copyMeshAttribute`
when needed. Attribute range edits write the corresponding strided row lanes;
complete row edits do not regenerate a channel mirror. `attributes` on reads
declares layout, so its empty array lengths are not vertex counts. Detached
authoring edits can use `meshAttributeChannels(read)` and pass the resulting
complete channels to `update`; ordinary `writeRange` avoids that conversion.

`update` merges owned fields, `replace` validates complete content, and `writeRange`
updates mesh attribute or texture pixel ranges. A successful operation commits
content and automatic change evidence together; a rejected operation changes
neither. No caller-managed version or `markChanged` is required.

Public reads copy their arrays and backing buffers. Mutating an input after a
write, or mutating a returned read, cannot change current content. `snapshot`
retains fixed content and its dependency closure until disposed; `copy` creates
an independent editable identity. Callers release their references explicitly;
ECS bindings retain and release their own grants at the ordinary write barrier.
A disposed Renderer does not dispose the gameplay owner.

Repeated `load(guid, kind)` calls retain the same live identity and preserve game
edits without consulting the source. `reload(handle, { conflict: 'reject' })`
asks the configured producer for that GUID and its eager dependencies, then
prepares and adopts the complete closure under existing identities. This works
without a hot subscription and never enumerates the full Catalog. A static or
push-only source without a producer lookup uses its accepted Catalog rows. It rejects gameplay edits in
that closure. `conflict: 'overwrite'` permits replacing edits that predate the
request; neither policy overwrites changes made while I/O is pending. Unchanged
source content reuses its identity and revision when domain preparation can retain
the current content. Terrain still validates its selected candidate dependencies
when its root is unchanged. Cancellation, invalid content,
dependency conflicts, source replacement and owner disposal leave the previous
committed closure intact. New dependencies and replacement content share the
owner's asset and byte budgets; failed preparation releases all candidate holds.

`sourceOf(handle)` returns the adopted publication and whether the runtime
content has since been edited. It never labels old runtime data with the latest
Catalog publication. Source removal makes explicit reload fail; current gameplay
assets and fixed snapshots retain their content and ordinary ownership. Reload
does not grant an additional reference or save runtime edits to source files.
Source preparation walks only its requested dependency closure, never asset
consumers or World entities.

Custom kinds use `create(kind, data)` and the same `update`, `replace`, `copy`,
`read` and `snapshot` methods. Their existing `AssetDecoder` contribution can
provide synchronous `prepare(value, context): Result<P, AssetError>`; no separate
kind registry or version callback is needed. Preparation receives a detached
complete candidate, validates it, and returns the accepted data. Its input and
result are captured so retained callback aliases cannot mutate current content.
`context.reference(guidOrHandle, kind)` validates and holds each reference in the
new content; omitted old references retire automatically. `context.read(handle)`
is an explicit detached dependency read. Custom field updates prepare the complete
candidate and therefore pay for complete validation and capture; domain range
operations remain the path for large binary content. Retiring the decoder lease
prevents new custom writes while accepted content and fixed snapshots stay readable.

The water kinds are built-in kinds whose payload validator belongs to the water package.
The Registry admits their content through `validate(value): Result<P, AssetError>` of the
installed water decoder, on `create`, `update`, `replace` and source adoption. Without that
decoder a water write fails with `asset-invalid-value` naming the kind; accepted content stays
readable. `waterScenePlugin` and `installWaterRenderWorld` from `@forgeax/engine/water/scene`
hold the lease.

Material source inheritance is expanded during preparation. Runtime consumers
read complete material content without revisiting the Catalog parent chain.
A program projection is retained for compatible value/state edits and withdrawn
when its compilation contract changes. Static choices must match a prepared
program; runtime does not invoke Cook. A shared material resource is adopted by
each Renderer independently, including skin, vertex-color and sprite-instance
program contexts.

Mesh writes derive conservative bounds and invalidate source-cooked collision,
distance-field and Card products when their geometry no longer matches. Range
writes carry explicit byte evidence so upload owners can prepare the changed
region. Structural validation and resource preparation remain separate from
ordinary numeric updates.

Asset changes are retained in a bounded journal with independent consumer
cursors. Repeated writes coalesce by identity; writing does not visit entity or
consumer lists. Empty reads reuse an empty batch. Default limits are 65,536
identities, 4 GiB of owned content, 128 snapshots, 64 ranges, 32 observer
channels and 1,024 dependencies per asset. Exceeding a limit returns a structured
failure before adoption.

### Internal readers across realms

`runtimeAssets(owner).beginAdoption(check?)` starts one private ingestion candidate.
Each `adopt` owns its captured payload; preparation uses the explicit candidate
reader while ordinary owner reads remain committed. Initial committed inputs get
protected holds and revision guards. Unrelated ordinary transactions can run
between steps; they share the candidate's byte and identity budget. Commit checks
the merged graph, exposes the synchronous acceptance view, rechecks inputs, then
publishes records without another payload copy. Consumer references on existing
targets use their current holder counts. Old dependency edges retire separately.

On rejection, new private identities lose read/validate/retain access but keep a
release-only settlement route for consumer cleanup after callback unwind. Such
consumers own their grants; cancellation never decrements them automatically.
`stepRetirement(maxWork)` bounds actual reference decrements and private record
removal. Outstanding consumers and capacity remain inspectable; `closed` denotes
owner termination, not proof that external consumers returned their grants.
Ordinary Registry load/reload now drive this same private preparation route with
one active ingestion and queued selection after concurrent source I/O. The default
driver yields host tasks at a 2 ms launch threshold; it does not preempt a running
item. Original reload conflict epochs and independent caller holds remain intact.
Source expectations retain metadata/entry identity, not payload versions. Each
step validates before and after synchronous source consumption, and extension
context reads plus extension exit recheck source facts. GUID/provenance publication
uses captured descriptors after record acceptance. Retired decoder cache entries
are invalidated before reuse, rather than relabelled with a new lease.

Final records retain their full logical byte charge. The known copy/take kernel
accounts additional mutable capture storage and proves exact same-capture object/
buffer transfer credit; it does not globally deduplicate equal record contents or
claim a physical JS heap limit. Source/Cook payloads remain with their source/shader
owners; ingestion generators do not keep their POD across yields.

The App-frame-driven Level route is not integrated. Source I/O/decode, each single
asset, initial metadata capture, graph/publication work and complete frames still
require measured bounds. Cooperative preparation alone is not proof of nonblocking
cold loading, GPU/native readiness or a supported Level size.

Domain tasks that suspend drive `runtimeAssets(owner).beginContentCapture(root)`
in bounded steps rather than retaining an ordinary borrowed value. Begin fixes
the exact closure and reserves real holds and snapshot capacity; the final seal
returns the engine-only fixed lease. Its `read` returns stable borrowed fixed
values; do not edit or retain them after retirement. Public reads still return
detached copies. Closure collection, each copy and `matchesCurrent` validation
remain measured preparation work.

Scene preparation additionally drives the internal
`createSceneContentPublicationTask(registry, lease, root)` against that same
Registry's sealed lease. It resolves nested GUIDs only within the captured
closure and checks root/nested adopted receipts against complete current Catalog
publications. Previously edited source Scenes cannot reuse an old producer
receipt. Every resume and the returned guard's final `validate()` recheck content
and publication facts; observed invalidation stays terminal. A healthy Catalog
revision can reuse a complete row proof for roots with the same output set.
Each root must match its accepted row, full output membership and publication
fence. No current payload borrow or public read supplies nested
content. Dispose the task before retiring its caller-owned lease to close suspended
fixed-value readers. These are source-publication facts, not Render or native
readiness; closure and publication scans remain measured work.

`lease.retire()` transfers those holds to one idempotent retirement cursor.
`deferRelease(handles)` similarly consumes already-owned references, without
creating new assets or changing ordinary `release`. Drain the cursor with
`step(maxReferences)`; the budget covers dependency decrements as well as roots.
Custody cannot be consumed by an unrelated release. Pending holds remain live
and charged until their owner processes them; another consumer may retain the
same asset while retirement proceeds. Owner disposal is sufficient CPU retirement
evidence, but does not replace a Render submission or receiver retirement proof.

Domain owners that already reserve bytes for an exclusive content copy can
capture a revision guard through the internal records owner. The guard retains
only the exact dependency revisions and their change cursor; it cannot read
historical content and consumes no fixed-content snapshot slot. Changes to a
dependency invalidate it even when the root revision is unchanged. Dispose the
guard with the domain transaction. Public `snapshot(handle)` keeps its existing
copy ownership, capacity limit and historical read contract.

The package's `internal` entry supplies borrowed reads for engine consumers.
Their content is valid only until the next adoption boundary. This is separate
from the public copying `read` contract. A render publication owns the receiver's
accepted asset namespace without constructing a World or another writable
AssetRegistry.

## Plugin definitions

The built-in plugin decoder returns a `PluginAsset` without evaluating its program or installing a Fiber. Its reference-consumption policy is deferred; references remain catalog/closure evidence until a plugin explicitly loads them. `readPluginDefinition(guid)` reads definition and publication evidence atomically for the compiled-program fence. Native activation belongs to `@forgeax/engine/plugin`.

`captureAssetPublication` fixes a Catalog row, its complete sibling set and the
source's `openPackage` transport before reading bytes. It preserves raw artifact
bodies, including zstd encoding, while `readArtifact` verifies decoded length and
integrity. Pack's shared `validateFixedPackPublication` checks the portable
envelope and program closure; capture never executes plugins. Domain readiness
still requires `validateAssetPublication` and the normal loaders. URL-backed
Catalog sources and capture share the ordinary Catalog locator resolution.
Artifact reads overlap in batches of at most eight, preserving descriptor error
order and checking every attachment. Shared paths join one byte request; failed
requests remain retryable through the existing transport policy.
During one fixed capture, immutable Bundle bytes share one verification per URL
and declared Bundle digest. Each artifact still validates its own window, decoded
length and digest. This avoids copying and hashing a whole Bundle for every
referencing material program; the verification cache retires with that capture.
When the Registry owns the exact selected Catalog source, capture reuses that
source's Pack reader and stored artifact cache, including zstd bodies. It verifies
the frozen descriptor's decoded length and digest again without repeating I/O.
The stored-byte cache is bounded to 64 MiB / 1024 entries, retires least recently
read bytes directly, and gives concurrent readers independent arrays. Cancellation
of one reader does not cancel another reader's source transfer. Source disposal
aborts transfers and prevents late refill. A different source uses its own bound
transport; capture does not create another persistent cache or load domain assets.
For plugin siblings, capture freezes each supplied target projection's program
export functions, pure tool contracts and definition evidence before awaiting
transport. After verifying the Pack it invokes only the required `exportSource()`
functions, once per program and target, and immediately clones each result.
Unrelated program exporters are not called.
Source or publication evidence must match the saved Pack. Every plugin requires
explicit execution coverage in at least one target, including an empty contract
when it has no tools; each declared executor needs an artifact in that same group.
The same GUID and program key may have different artifacts across targets.
Neither plugins nor executors are evaluated to fill missing archive content.

## Optional Mesh distance-field admission

An ordinary Mesh publication may pair a `distanceField.sectionSidedness`
descriptor with asset-local `distance-field.bin`. The existing artifact reader
checks its full digest, then the Mesh loader verifies the supported codec/profile,
current geometry digest, static triangle coverage and source sidedness digest
before exposing `MeshAsset.distanceField`. Both mesh-bin and JSON geometry use
this same admission path; JSON restores canonical typed attribute arrays first.
The loaded field retains copied `artifact.integrity` and `artifact.assetCodec`
facts, including the generation profile, through ordinary `assets.read`,
native publication, JSON restore and RenderPublication copying. Generated fields
may lack this identity before admission; runtime consumers must not treat a
geometry digest as evidence of an admitted artifact. Re-export derives fresh
descriptors from the encoded bytes, excluding the loaded identity from those bytes.

| Load case | Result |
|:--|:--|
| Descriptor and artifact omitted | Ordinary Mesh, without field decode or extra request |
| Complete valid attachment | Decoded field and verified artifact identity retained on the loaded Mesh |
| Missing, corrupt, old-policy or mismatched attachment | Structured asset failure with recook recovery |
| Supported Catalog replacement/invalidation | Fresh mesh and asset-local artifact generation |

A bare payload loader cannot assemble an attachment; submit a complete Mesh
product. There is no second field cache. This is asset preparation and loading,
not Renderer field placement, streaming, GPU lifetime management or GI acceptance.

## Native package transport

Shader delivery can share a compressed Bundle entry across complete programs.
`byteRange` selects stored group bytes and `decodedRange` selects one original
program after decompression; individual length and digest verification precede
asset admission. The existing Bundle store coalesces concurrent group decodes.
Selected artifacts own their bytes; decoded groups are weakly retained and can be
collected. Fixed capture preserves the original group and descriptors, while CLI
verification applies the same decoded-window validation. Other Bundle entries
retain their ordinary per-artifact transport.

`AssetRegistry.inspectSource()` includes `scopeId`, `generation`, the current
realm tag, and `bundleTransfers`. Take two snapshots and subtract their monotonic
counters to select one loading window in that source/realm. This is a low-frequency
inspection surface; no per-frame export or logging is installed.

| Counter | Meaning |
|:--|:--|
| `fullReads`, `rangeReads` | Completed Bundle response bodies for full or range requests |
| `requestedRangeBytes` | Sum of requested entry lengths for those range reads |
| `wholeBundleFallbacks` | A range request received HTTP 200 with more bytes than its entry |
| `responseEntityBytes` | Bytes exposed by `arrayBuffer()`, after HTTP content decoding |
| `decodedEntryBytes` | Decoded transport-entry bytes; a shared compression group is counted once, before individual program window verification |
| `declaredContentLengthBytes`, `declaredLengthResponses` | Sum and count of valid response `Content-Length` values |
| `verifiedReuse`, `coalescedReads`, `residentHits` | Verified extracted reuse, joined entry/Bundle reads and resident entry reads |
| `evictions`, `rereads` | Resident Bundle release by trim/budget and a released entry read after an earlier full fetch |

A re-read asks for one entry with `cache: 'no-store'`. A browser passes the requests for one URL
through its HTTP cache one at a time, so entries of one Bundle would otherwise arrive one round
trip after another.

The snapshot keeps at most 128 per-Bundle URL/digest rows; aggregate totals
remain exact and `omittedDetailUpdates` reports missing detail. The snapshot
copies counters and never retains response bodies or decoded assets. Its
`httpCache: 'not-observable'` is deliberate: native/fetch response contracts do
not prove browser cache hits, wire transfer sizes or HTTP header overhead. Use
browser Resource Timing/HAR alongside these counters for those questions.
Range-ignoring hosts keep their existing verified full-Bundle fallback;
diagnostics do not change cache budgets, cancellation, isolation or integrity.

`PackageFetcher` and `PackageResponse` in `@forgeax/engine/types` describe the
read operations actually consumed by Catalog, Pack, and binary artifact loaders.
Browser `fetch` satisfies the same contract. Native readers return package responses;
they do not install global Fetch or simulate a DOM `Response`. Locators are strings.
`createPackageResponse` in `@forgeax/engine/pack/runtime` owns a copy of retained
bytes, supports one body consumption, and preserves the declared media type.

Supply the reader through `AssetRegistry.setCatalogSource(source, fetcher)` or
`AssetRuntimeAssemblyOptions.fetcher`. A bound Catalog source can override reads
for one retained package. Publication validation, cancellation, bounded retries,
byte length and SHA-256 remain in their existing owners. Artifact integrity uses
WebCrypto when present and the maintained SHA-256 implementation otherwise;
absence of WebCrypto never disables verification.

## GPU mip generation

Mip chains requested with `mips: { kind: 'generate' }` are produced by the renderer's
executor on its own device (the `generateMips` command of `@forgeax/engine-render-kernel`).
This package holds no device code for it.

`GeneratedTextureDescriptor.mipFilter` values other than the default `box` (`gaussian`,
`sharpen`, `normal-roughness`) are declared in the texture contract but are not admitted
by the executor: a generated texture that selects one is not baked. GPU-authored custom
chains select their own filtering in the generator recipe and are unaffected.

## Runtime GPU texture assets

`GpuTextureAsset` has the independent `gpu-texture` kind and references a named
`texture-generator` output. Its decoder derives shape, format, color space and mip
policy from that generator, retaining the dependency through normal preparation.
Generator edits adopt all loaded output descriptors atomically. Neither pixels nor
RHI objects enter Registry content. `TextureAsset`, the `texture` kind and existing
CPU image consumers retain their byte-backed contract. Renderer owns generation,
mips, sampling, device recovery and the accepted GPU allocation lifetime.

### Cooked surface coverage selection

MaterialReady groups programs only when pass, base context, address and vertex-color
ABI match. Independent `lodCoverage` and `viewClipping` contexts become immutable
references in the existing ShaderRegistry manifest; ordinary lookup prepares only
the selected program. A non-fading draw does not request a LOD program. Worker
publication and device adoption retain the complete family closure without eagerly
decoding sibling source. Material-local clipping stays within the authored contract.

Retiring a publication source releases its Catalog replica directory and cached
snapshot. Runtime handles keep their accepted content and provenance; immutable
observations already returned to callers remain valid. A retired source refuses
new reads, and a replacement source builds its own current directory.

`beginContentCapture` reserves the initial exact closure, snapshot capacity and
real holds atomically before any copy. Each `step(maxAssets)` copies from
committed records after checking the original revisions; only the final seal
returns a readable lease. Staged adoption excludes begin, step, seal and custody
changes. A replaced dependency invalidates the whole candidate; expected versions
are never refreshed to mix sources. Pending cancellation/disposal clears its
partial copies, guards and reservation, then retires real holds through the owner.
The owner settles unfinished capture cleanup on close without a future frame or
caller step. Registry root/nested publication fences remain a separate authority.
Per-asset copying, initial closure collection and guards remain measured,
indivisible work.

Scene publication continuations recheck fixed content, adopted source identity
and modification, and the current root plus every required Catalog sibling.
Catalog admission captures and freezes its own publication graph; it does not
freeze the producer's observation. Source tuples share those immutable facts,
while privately prepared publications use the Registry's owned captured rows.
Unchanged inputs reuse successful normalization and complete-output checks.
Multiple roots with the same exact accepted outputs can use one complete proof,
including separately decoded wire envelopes. Changed rows rerun the full checker,
and failure or disposal drops the derived caches. Acquisition/copying and cache
misses remain real measured work; this is not native or streaming-budget proof.

## Video playback

| Symbol | Kind | Notes |
|:--|:--|:--|
| `VideoPlayer` | component | `defineComponent('VideoPlayer', ...)`; clip / playing / loop / `currentTime` (field-level `transient: true`, per-frame playback head derived from the `HTMLVideoElement`, excluded from scene collect/serialization) |
| `VIDEO_SOURCE_PROVIDER_KEY` | const | World Resource key for the host bridge |
| `VideoSourceProvider` | interface | `getSource(entity, clip)` returns an `HTMLVideoElement` or decoded `VideoFrame`; the provider retains the source lifetime |
| `videoContribution` | const | Runtime-owned Video decoder contribution; resolves a URL descriptor or an imported clip's streamed artifact URL |
| `installDomVideoSourceProvider(world, options?)` | function | DOM-realm provider: one muted inline `<video>` per (renderable, clip) from the VideoAsset URL, driven by that entity's `VideoPlayer` (`playing`/`loop`; absent means playing and looped); `release(entity)` / `dispose()`; refuses a Worker or DOM-less realm with `video-dom-unavailable` |
| `installWorkerVideoSourceProvider(world, endpoint)` | function | Engine Worker provider: announces each (renderable, clip) consumer to the page over `createVideoFrameEndpoint(port)`, follows `VideoPlayer`, keeps the newest transferred `VideoFrame`; `status(entity, clip)` / `resume()` / `release(entity)` / `dispose()`; refuses a realm without `VideoFrame` with `video-frame-unsupported` |
| `createVideoFrameHost(port, options?)` | function | Page half of the Worker bridge: one muted inline `<video>` per Worker consumer, paced by `requestVideoFrameCallback` (rAF fallback), one frame in flight per consumer, `resume()` on a user gesture; App wires it for you |
| `videoImporter` (`@forgeax/engine/assets-runtime/video-importer`) | importer | Build-time `.mp4`/`.m4v`/`.webm`/`.ogv` producer registered by DevKit; emits one `video` asset whose container is a `delivery: 'stream'` `source` artifact |
| `probeVideoHighPerfUpload(device)` | function | Zero-copy probe; reads only `caps.externalTexture` (RHI owns the media-realm and `importExternalTexture` detection) |

`videoContribution` accepts a non-empty browser-resolvable URL descriptor without
normalizing it: root-relative (`/cutscene.webm`), path-relative
(`cutscene.webm`), and absolute `http:` / `https:` URLs are preserved exactly.
The policy rejects whitespace, C0/DEL control characters, protocol-relative
URLs, non-string values, empty values, and every other URL scheme. Relative
values are checked with a sentinel `https:` origin only for browser URL
grammar; that origin is never published or fetched.

An imported clip carries `{ kind: 'video', mediaType }` and one streamed
`source` artifact. The decoder asks the artifact reader to `locate` that
artifact and returns `{ kind: 'video', url }` without reading the body, so the
material and provider see the same shape as a runtime URL descriptor. The
browser element downloads the body itself with `Range: bytes=N-` requests,
which the DevKit artifact server answers with `206`.

```ts
import { installDomVideoSourceProvider, VideoPlayer } from '@forgeax/engine/assets-runtime';

const provider = installDomVideoSourceProvider(world).unwrap();
const clip = (await assets.load(BILLBOARD_VIDEO_GUID, 'video')).unwrap();
world.spawn(
  { component: MeshFilter, data: { mesh: quad } },
  { component: MeshRenderer, data: { materials: [videoMaterial] } }, // emissive = clip
  { component: VideoPlayer, data: { clip, playing: true, loop: true } },
);
// later: provider.dispose();
```

The Engine Worker realm has no `HTMLVideoElement`, so App bridges page video
into it by default. `startEngineWorker` opens a dedicated `MessageChannel`: the
page end runs `createVideoFrameHost`, the Worker end installs
`installWorkerVideoSourceProvider` on every World. Game code is the same as in
a DOM realm minus the install call, which the Worker refuses with
`video-dom-unavailable`:

```ts
// Engine Worker: the provider is already installed; read it for status.
const provider = world.getResource(VIDEO_SOURCE_PROVIDER_KEY) as WorkerVideoSourceProvider;
const status = provider.status(screen, clip); // Result<{ hasFrame, received, dropped } | undefined>
if (!status.ok && status.error.code === 'video-autoplay-blocked') provider.resume();
```

The page plays one muted inline `<video>` per (renderable, clip) and follows
the Worker's `VideoPlayer.playing` / `loop`. Each presented frame
(`requestVideoFrameCallback`, rAF where that is missing) is captured as a
WebCodecs `VideoFrame` (`createImageBitmap` where `VideoFrame` is missing on the
page) and transferred. Only one frame is in flight per consumer: until the
Worker acknowledges it, newer presentations just mark the consumer dirty, so a
slow Worker samples the newest frame and nothing queues. The Worker keeps the
bound frame and at most one newer frame, closing each exactly once (replaced,
released, despawned, World disposed or Worker terminated).

Page failures arrive as `status` errors with `code`, `expected` and `hint`:
`video-autoplay-blocked` (the page retries on the next pointer, key or touch
gesture, or call `provider.resume()`), `video-load-failed`,
`video-frame-capture-failed` (usually a cross-origin clip without CORS) and
`video-frame-unsupported`. Without `MessageChannel` or `document` (tests, SSR)
App opens no bridge and the Worker keeps no provider.

A `VideoPlayer` frame bound to a material parameter declared `texture_external`
is imported zero-copy every frame when the probe is true; ordinary 2D slots and
devices with `caps.externalTexture === false` copy the frame instead. Arbitrary
caller video or GPU textures use the Renderer's `importTexture` external-source
entry (`packages/render/README.md` §External textures), not this component.
