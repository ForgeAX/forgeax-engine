# `@forgeax/engine-ecs`

Archetype ECS for ForgeAX. The package owns the hot path shared by every
domain: entity identity, component storage, relationships, queries, structural
mutation, schedules, resources, time, and optional shared numeric kernels.

> [!IMPORTANT]
> A `World` is the state authority of its realm. Scene instances, physics
> backends, asset ownership, input collection, and application lifecycle stay
> in their owning packages. A domain that needs its own entity store (the
> renderer's Render World) instantiates another `World` with domain schedules;
> it never wraps the World in a second ECS facade.

`World` directly owns its graph, entity records, managed stores, relationship
indexes, row/block revisions, resources, and execution health. Hierarchy mutations
close at that owner; query, command, and schedule helpers use typed internal capabilities.

```mermaid
flowchart LR
  HOST["App host"] --> WORLD["World.update(delta)"]
  WORLD --> FIXED["FixedUpdate"]
  FIXED --> UPDATE["Update + command flush"]
  UPDATE --> PUBLISH["Scene / render projections"]
  WORLD --> QUERY["Query row / span"]
  WORLD --> VERSION["Component row versions"]
  VERSION --> QUERY
  WORLD --> STRUCTURE["Structure epoch + typed evidence"]
```

Scalar storage derives byte widths, column views and array element access from the
native constructor table in `component.ts`. Managed families keep their own
lifecycle flags while storing unsigned handles; fixed arrays and shared-memory
columns retain the same numeric conversion and transient-view rules.

Physical columns bind their typed view to the component's existing immutable
`FieldPlan`. Owner-package consumers use `column.view.buffer` for backing,
`column.view.length / column.layout.arity` for row capacity during a valid borrow,
and `column.layout.storage` for the native storage kind. The former `Column.buffer`,
`Column.capacity`, `Column.arity` and `Column.fieldType` metadata are removed under
the SDK major-version migration.

Managed storage retains one borrowed byte window for each live logical extent.
Successful extent changes replace that window; failed growth preserves it and
slot retirement drops it before reuse. This trades live view headers and a slot
index for fewer transient views. Pool numeric metadata statistics exclude JS
containers; qualify live and drained storage separately. Component `array<T>`
reads continue to materialize their transient typed windows.

## The smallest useful journey

```ts
import type { Result } from '@forgeax/engine-types';
import {
  type EcsError,
  FixedTime,
  Update,
  World,
  defineComponent,
  defineSystem,
} from '@forgeax/engine-ecs';

const Position = defineComponent('Position', {
  x: { type: 'f32', default: 0 },
  y: { type: 'f32', default: 0 },
});

const Move = defineSystem({
  name: 'move',
  queries: [{ write: [Position] }],
  fn: (_world, [positions]) => {
    for (const row of positions) {
      const position = row.mut(Position);
      position.x += 1;
    }
  },
});

const world = new World();
const spawned = world.spawn({ component: Position, data: { x: 0, y: 0 } });
if (!spawned.ok) throw spawned.error;
const registered = world.addSystem(Update, Move);
if (!registered.ok) throw registered.error;
const stepped: Result<void, EcsError> = world.update(1 / 60);
if (!stepped.ok) console.error(stepped.error.code, stepped.error.hint);
```

The normal data path is `world.query(descriptor)` with a row iterator or a
packed `QuerySpan`. Row traversal reuses a borrowed facade; `row.get` constructs
a component object and selected array views. Numeric columns avoid that
materialization. For an ordered sequence of known handles,
`query.forEachAt(handles, visit)` checks each live match using the same rules as
`query.at(handle)` and lends one row for the duration of each callback. Nested
traversals have independent rows. Expected boundary failures use the shared `Result` carrier
from `@forgeax/engine-types`.

Query spans retain one latest complete-table numeric window at each physical
column. Equal ranges reuse borrowed typed views and frozen managed readers;
each `get`/`mut` still returns its own shape record. Partial changed-row spans
keep ordinary transient windows and do not displace the complete range.
Size, backing or semantic-field changes produce another window. This does not
extend the transient-view lifetime across structural changes.

Scalar array codecs own one fixed eight-byte conversion buffer per realm and a
finite set of native constructor windows derived from type metadata. Only numbers
leave the synchronous codec; it retains no World, field backing or caller view.
This fixed codec metadata is separate from World allocator capacity. Shared or
foreign buffers and exceptional alignment/index/detachment paths keep ordinary
native typed access, including shared integer no-tear semantics. Public array
borrows retain their transient-view contract.

## Numeric memory services

| Need | Entry | Lifetime |
| --- | --- | --- |
| Temporary numeric workspace | `world.frameArena.alloc(Float32Array, count)` | Entire synchronous update or grouped domain execution |
| System-owned persistent buffer | `world.buffers.alloc(Float32Array, count)` | Explicit owner release |
| Retained reader | `world.buffers.borrow(handle)` | Explicit once-only lease return |
| Observation / reclamation | `world.memoryStats()` / `world.trimMemory()` | Cold, on-demand operations |

```ts
world.addSystem(Update, defineSystem({
  name: 'numeric-work', commands: 'none', queries: [],
  fn: (world) => {
    const scratch = world.frameArena.alloc(Float32Array, 256).unwrap();
    scratch.fill(0); // Reused arena bytes have unspecified contents.
  },
})).unwrap();

const retained = world.buffers.alloc(Uint32Array, 128).unwrap();
world.buffers.view(retained).unwrap()[0] = 17;
const reader = world.buffers.borrow(retained).unwrap();
world.buffers.release(retained).unwrap(); // Retires the owner; reader stays valid.
reader.release().unwrap(); // Last reader permits physical reuse.
```

World owns one segmented frame arena. Component arrays and owned system
buffers use the same physical extent implementation in independent backing
domains; owned-buffer admission never changes component budgets. Arena growth appends chunks without
moving earlier ranges. `update` includes every fixed catch-up tick and command
flush; reset runs after cleanup, including failures. A standalone `run` owns its
scope; recursive domain runs join the active scope. Use
`world.withFrameArena(() => world.run(domain))` to group synchronously contiguous
runs. No arena view may cross a Promise, timer, generator suspension, frame
boundary or transfer. The Render driver has yield boundaries: use phase-local
scratch there. Ordinary JS views cannot trap every expired access.
Returning a Promise or iterator from a system or explicit scope is rejected and
poisons the World before another frame can reuse scratch.

Owned buffers include a 2KiB class between 1KiB and 4KiB, so a retained 2KiB
buffer does not consume 4KiB of live capacity. Reader pins and budget accounting
use the same class through retirement.

Persistent grants are opaque, frozen, unique per allocation and World-checked.
Released grants never revive when an internal slot is reused. `view` is borrowed;
`resize` preserves the prefix and clears discarded/newly exposed elements, but
may replace backing, so fetch a fresh view afterward. Outstanding leases block
resize. Leases pin storage; immutable historical values still require the domain's copy-on-write/version rules. Release with readers pending defers reuse until the last once-only
return. A live allocation retains its current typed window, shared by view and
borrow calls; a successful resize invalidates it, and owner release drops the
cached window. Each borrow still has an independent once-only completion; a
saved completion never acquires authority over a later reader or allocation.
Do not transfer slab backing or retain raw views after their borrow
expires. Tie system-owned allocations to the existing plugin lifecycle. Component
arrays continue using schema writes and `setArrayRange`, preserving change
tracking; resource values remain non-owning.

`World({ memory: { arena: { maxBytes, retainBytes, maxScopeBytes },
buffers: { maxBytes, retainBytes } } })` configures safe-integer byte limits.
Defaults: Arena 64MiB committed / 64MiB scope / 8MiB idle retention; owned-buffer
admission 256MiB in its own backing domain / 4MiB idle retention. Growth uses
64KiB initial regular chunks, up to 1MiB, and separate oversized demand. These
are configurable admission/retention policies, not universal optimal sizes.
Recently used Arena capacity survives close; cold excess retires on subsequent
scopes or explicit trim. Idle pool maintenance has bounded backing/page visits.
Owned requests above 256KiB use exact dedicated backing, released without caching.
Opaque grants directly own their extents; there is no second numeric identity table.

Stats count unique allocator backing, logical bytes and capacity, backing
allocations, copy/zero/trim work and active/pending readers. Owned `liveBuffers`
includes zero-length grants and reader-pinned retirements. It replaces the old
`liveSlots` count; `slotCapacity` and `metadataBytes` were removed with the
second identity table. This return-shape migration is a breaking SDK API change. Detailed snapshots
may enumerate live grants; bounded maintenance visits only backing and slab pages. Table bytes are observed separately and are not hard
budgeted. Owned-buffer budgets do not change component admission; external
resources, JS heap/VM, native and GPU memory remain separate populations. A
smaller backing count is not a measured CPU or GC gain.

Memory failures carry closed `MemoryError.code` and discriminated `detail`
(request, budget, allocation, scope or handle). Validate count/layout/budget
before publication. Invalid configuration throws at World construction;
process-fatal OOM is not promised recoverable. Public use does not expose the
raw backing locations or internal allocator metadata.

## Components and schema

`defineComponent` accepts one closed storage vocabulary. The token exposes only
the schema facts needed by a consumer: `name`, frozen `fields`, and `storage`.
Authoring metadata, lifecycle callbacks, render policy, simulation policy, and
open-ended metadata do not belong on a component token.

| Shape | Use | Example |
|:--|:--|:--|
| scalar | numeric, boolean, or enum data | `{ type: 'f32', default: 0 }` |
| `string` | managed text value | `{ type: 'string', default: '' }` |
| `entity` | raw entity reference | `{ type: 'entity' }` |
| `asset<kind>` | reference retained by the World's asset owner | `{ type: 'asset<mesh>' }` |
| `shared<Tag>` | World-owned non-asset shared payload | `{ type: 'shared<RenderTarget>' }` |
| `array<T>` | variable array replaced as one value or written in place by range | `{ type: 'array<f32>' }` |
| `array<T,N>` | fixed-size inline array | `{ type: 'array<f32, 4>' }` |
| tag | presence-only marker; `{ storage: 'sparse' }` flips without moving the row | `defineComponent('Residual', {}, { storage: 'sparse' })` |

Byte sequences use the ordinary `array<u8>` and `array<u8, N>` vocabulary.
Pass a `Uint8Array` byte window explicitly when ingesting raw native bytes.
Fixed-array spawn and `set` copy the available prefix and zero the remaining
inline elements; oversized input is truncated. Authored Scene values retain
Scene's stricter exact-length validation. The former byte-field aliases and their
fixed-size patch error are retired; migrate declarations and writes together.
This breaking schema/API change requires the corresponding Engine/SDK version boundary.

Reference fields share u32 storage while retaining distinct lifetime owners:

| Schema | Owner | When the field is replaced or removed |
|:--|:--|:--|
| `unique<T>` | World's `UniqueRefStore` | Releases its slot and invokes optional cleanup |
| `shared<T>` | World's `SharedRefStore` | Releases one reference; the payload's owner handles disposal |
| `asset<T>` | Attached asset owner | Releases one asset reference through that owner |

Component definitions compile physical layout and reference ownership once.
Table construction, field reads/writes, and release consume that field plan.
Fixed arrays clear any unwritten tail, including after row reuse. Numeric arrays
accept plain arrays or the declared TypedArray; mismatched views and BigInt arrays
fail before storage changes. Raw bytes require an explicit Uint8Array window.

Structural admission captures component identity and declared field bindings before changing storage;
validation, row writes, and relationship mirrors consume those same bindings.
Fieldless components reuse a canonical immutable input.
Deferred commands capture each batch at flush, including commands staged by
callbacks. Array contents retain their existing borrowed lifetime.

`world.sharedRefs.acquire(target, payload)` returns one caller-owned reference
while preserving the interned handle for the same target and payload object.
Release once per acquisition, including repeated acquisitions of the same
handle. Component columns retain their own references through the normal write
barrier. `world.internSharedRef` remains an idempotent producer lookup and does
not retain on repeated discovery; `world.allocSharedRef` creates an independent
handle. Asset content belongs to `AssetRegistry`; obtain its handles with
`assets.create` or `assets.load` and place them in `asset<kind>` fields.

`world.allocUniqueRef(tag, payload, onRelease?)` stores the actual owned
payload. `world.resolveUniqueRef<T>(handle)` reads that same payload and returns
`unique-ref-released` or `unique-ref-stale` for invalid generations. Component
replacement, removal and despawn own release; the read API grants no independent
release or mutation of the store.
An engine producer whose component creation fails before adopting its newly
allocated handle cancels that unadopted allocation through
`releaseUnadoptedUniqueRef` from `@forgeax/engine-ecs/internal`. This owner-only
capability requires proof that no successful component write owns the handle;
ordinary component values and read borrows never grant an independent release.
It preserves generation checks and refuses to mutate a poisoned World.

Each live entry publishes one frozen success Result; payload replacement publishes
a new Result while older results keep their original payload. The payload itself
remains live and is not frozen or cloned.

The `fields` object is deeply frozen at definition time. A value replacement
uses the ordinary mutation path:

```ts
const Trail = defineComponent('Trail', { points: { type: 'array<f32>' } });
const entity = world.spawn({ component: Trail, data: { points: new Float32Array([0, 1]) } }).unwrap();
const current = world.get(entity, Trail).unwrap();
world.set(entity, Trail, { points: new Float32Array([...current.points, 2]) });
```

`world.setArrayRange(entity, component, field, offset, values)` overwrites
`values.length` elements of an array field in place, starting at element
`offset`; the array length never changes. It publishes the component through
the same changed-epoch barrier as `set`, and additionally records the element
range so projection consumers can refresh only what changed:

```ts
// Move instance row 42 (16 floats per mat4) without republishing the column.
world.setArrayRange(entity, Instances, 'transforms', 42 * 16, matrix).unwrap();
```

A window outside the array, or a field that is not an array, returns
`array-range-out-of-bounds` (`detail: { component, field, offset, length, size }`,
`size: -1` for a non-array field) and leaves the World unchanged. Use `set`
to resize.

`readArrayRangesChangedSince(world, entity, component, field, since)` from
`@forgeax/engine-ecs/projection` answers the merged element ranges written
after the mutation epoch `since` (read with `readMutationEpoch(world)`), or
`'whole'` when any other write replaced the field, the entity was despawned,
or the bounded per-field history (1024 writes) no longer covers `since`.
`'whole'` is always a safe answer; consumers then reproject the full array.
A range write covering the whole field (a per-frame pose) keeps no history:
`'whole'` is then the exact answer, so retained memory stays independent of
write count.

The Scene package may define a single-field `Name { value: 'string' }` token
for authoring. ECS stores the value through the same closed `string` schema
vocabulary, but does not own the Scene component or its authoring policy.

Scene and Render own their domain schemas, for example `Instances { transforms`
is a Render-owned projection whose array payload follows ECS replacement and
range-write semantics.

### Required components are resolved at structural boundaries

Use `requires` when a component is only valid with one or more other component
tokens. The ECS expands this declaration transitively during `spawn`,
`addComponent`, and deferred `Commands` materialization; it does not scan or
repair entities during a frame.

```ts
const GlobalTransform = defineComponent('GlobalTransform', { world: 'array<f32, 16>' });
const Transform = defineComponent(
  'Transform',
  { x: 'f32' },
  { requires: [GlobalTransform] },
);

// The archetype contains both columns. No scene-specific helper is required.
const entity = world.spawn({ component: Transform, data: { x: 0 } }).unwrap();
```

The declaration is generic: explicit data for a required component wins, and
missing requirements are appended once in dependency order. Removing a
required component is intentionally not a cascade; it is an explicit escape
hatch that lets an owner surface a structured invariant error instead of doing
hidden structural work.

There is no public `push`, `pop`, `capacity`, `reserveArrayCapacity`, view
class, or user-managed target-array mutation API. A replacement is one bounded
mutation, so an invalid value leaves the previous column and reference counts
unchanged.

Numeric writes are not scanned for `NaN`; the column stores what the caller
writes, and systems that need finite values validate at their own boundary.

## Relationships: one source, one materialized index

Relationships preserve the reverse index because lookup complexity is part of
the contract. Reading a parent's children is $O(1 + k)$ for $k$ direct children,
not an $O(N)$ scan of every entity. The source is the only writable fact; the
target is an engine-maintained, read-only materialized vector with a
source-to-slot backpointer for amortized $O(1)$ attach, detach, and reparent.

```ts
import { defineComponent, defineRelationship } from '@forgeax/engine-ecs';

const Spatial = defineComponent('Spatial', {});

const { source: ChildOf, target: Children } = defineRelationship({
  sourceName: 'ChildOf',
  sourceField: 'parent',
  targetName: 'Children',
  targetField: 'entities',
  sourceRequires: [Spatial],
  exclusive: true,
  linkedSpawn: true,
});

const parent = world.spawn().unwrap();
const child = world.spawn({ component: ChildOf, data: { parent } }).unwrap();
const children = world.get(parent, Children).unwrap().entities;

// Attach an existing entity: the parent argument is written into ChildOf.parent.
const later = world.spawn().unwrap();
world.addChild(parent, later, ChildOf, {}).unwrap();
```

`sourceRequires` applies the same structural-boundary rule to the writable
relationship source: adding `ChildOf` also materializes its required
components. The reverse `Children` projection does not gain a second write
path, and no frame system scans the world to repair the dependency.

`Children` and `AnimationTargets` are read projections, not a second write
authority. `Children { entities` is a materialized target owned by ECS; the
Scene package owns the `ChildOf` vocabulary and chooses where to use it. The
same rule applies to `AnimationTargets`. Direct target writes are rejected by
`World` at both the type and runtime boundaries.

Relationship policy shares the component token's realm-wide owner registry.
A World loaded through a separate bundle or development program session still
maintains mirrors, enforces target write protection, and follows linked despawn
for components declared by the canonical ECS entry.

## Queries and projections

The physical-row batch contract
includes the implemented read-only slice, examples and admission evidence.

Queries are the only public data-plane API. A row is the flexible path; a span
is the packed numeric path and includes entity handles for owner-side identity.
Engine owners select spans for numeric batches and identity-only scans, resolving
columns and entity windows outside the inner loop. Use the existing `world-read`
capability for a numeric field or fixed-array element. Managed strings and
complete authoring declarations retain semantic reads when the owner needs them. Sparse/optional read-only
queries can use physical batches; they cannot use spans.
`pnpm check:ecs-iteration` rejects component snapshot traversal and facade
escape in Engine implementation; comments and owner allowlists cannot waive it. Identity-only
`row.entity`/`row.has` loops are admitted, including sparse membership filtering;
they reuse one facade per traversal. Apps and templates keep the
ordinary gameplay API. See the [CI policy](../../scripts/ci/README.md).

### Physical numeric batches

`query.batches()` prepares a cached `Result<Iterable<QueryBatch>, QueryBatchUnavailableError>`.
This first slice accepts read-only, non-temporal descriptors, including sparse
`with`/`without` predicates and optional data. Write, changed and added descriptors
return explicit `write-access` / `temporal-filter` reasons; their existing rows,
spans and projection APIs retain their semantics.

```ts
const active = world.query({ read: [Position], optional: [Tint], with: [Active] }).unwrap();
const batches = active.batches().unwrap();
for (const batch of batches) {
  const x = batch.read(Position, 'x');
  if (batch.kind === 'indexed') {
    const { rows, count } = batch;
    for (let i = 0; i < count; i++) consume(x[rows[i] as number] as number);
  } else {
    for (let row = batch.start; row < batch.end; row++) consume(x[row] as number);
  }
}
```

| Fact | Access |
| --- | --- |
| Dense table range | Physical rows in `[start, end)` |
| Sparse selection | Physical `rows[0..count)`; trailing capacity is not selected |
| Required numeric field | `batch.read(Position, 'x')`, original column with no copy/subarray |
| Optional numeric field | `batch.read(Tint, 'alpha')`, column or `undefined` per batch; zero is present |
| Entity identity | `batch.entities[physicalRow]` |
| Fixed array element | `column[physicalRow * batch.stride(Component, field) + element]` |

Resolve columns, identities and row indices outside the entity loop. Inline
numeric scalars, booleans/enums as raw codes, entity references, fixed numeric
arrays and fixed buffers are eligible. Managed payload fields are rejected;
read columns and index arrays expose no mutation methods or backing buffer.

Batches borrow live storage until advance/close/structure change. Column access
rejects expired batches and structural invalidation; iteration fences poisoned
Worlds and active derived writes. A raw array access cannot run a per-entity
structure check: defer structural changes while a batch is borrowed. Nested
iteration on the same Query is rejected. Repeated close calls cannot invalidate
a later row, span or batch iterator.

The Query retains one reusable validation lease; iteration and batch objects
still have overhead proportional to traversal and batch count. This is low allocation, not a zero-allocation
promise. Dense spans or known-entity numeric probes may remain better for their
workload; benchmark the best eligible API instead of migrating every loop.

### Query storage and observation

Raw `Table`, `Archetype`, `Column`, and `FieldView` values are package-private.
Variable-array columns retain their count-column key from table creation and
carry it through growth. Semantic reads, writes and release still observe the
live sidecar column; they do not rebuild its string key for each element or
retain a count, entity row or buffer view across structural changes.
World repairs both entity and archetype row indexes after storage swap removal.
Dense migration, sparse-tag changes and despawn share those repair operations;
managed payload release remains with the originating mutation.

Each Query keeps its own iteration and observation state. Descriptor compilation borrows the component definition's field roster and
allocates diagnostic role lists only on conflicts; temporal sets are built only
for requested changed/added predicates. Dense queries match
only tables; queries with sparse predicates match only archetypes. A World's
storage rosters append without replacing their owners, so a retained Query
checks only newly appended owners and keeps empty matches for later repopulation.
Rows, spans and derived writers borrow the same matched table objects. Derived
bindings keep their identity across unrelated structure changes and refresh only
the accessed table's grown columns; row counts come directly from that table.
Structural mutation still invalidates active iterators; `changed` and `added` observations
remain independent between Query instances.

The storage matching allocation comparison
records a source-qualified environment extraction fixture and its raw profiles.

The row iterator reuses its borrowed row facade. Read each entity/value during
iteration; for an entity snapshot use `Array.from(query, row => row.entity)`.
Spreading row facades and reading them after iteration retains the same final
row rather than distinct entity snapshots.

For a retained Query, `query.forEach(visit)` synchronously borrows its own traversal
cursor and row facade. It keeps the same descriptor, structural checks and
temporal observations as row iteration without constructing another iterator
each call. Read rows inside the callback; do not suspend or retain them. Callback
failure releases the cursor without advancing its observation. Reentry into that
same Query is rejected; another Query has independent traversal state. Ordinary
iterators retain independent cursors, including after an early `return()`.
Span traversal also keeps independent cursors and detached `next`/`return`
callbacks. Prototype traversal creates its bound callbacks only when requested;
ordinary completion needs no early-close callback. Escaped span facades and
nonterminal result records are never pooled or revived by another traversal.

```ts
const query = world.query({ read: [Position] }).unwrap();
for (const row of query) console.log(row.entity, row.get(Position).x);
const writable = world.query({ write: [Position] }).unwrap();
for (const span of writable.spans().unwrap()) {
  const positions = span.mut(Position);
  for (let i = 0; i < span.length; i += 1) positions.x[i] += 1;
}
```

Incremental owners keep their own `changed` Query. Component row versions are
the value-change authority; `World.getStructureEpoch()` invalidates caches when
entity/component membership changes. There is no parallel value-event journal
or projection-change object vocabulary. A changed query uses the existing
component mutation epochs to skip row scans when any required changed input
has no unobserved write; row versions still select the exact result otherwise.

```ts
const structureEpoch = world.getStructureEpoch();
const changed = world.query({ changed: [Position] }).unwrap();
for (const span of changed.spans().unwrap()) {
  for (const entity of span.entities) console.log(entity);
}
// If world.getStructureEpoch() !== structureEpoch, reconcile membership from
// the owner's ordinary Query and then drain the changed Query once.
```

`added` is the matching first-observation filter for component membership. It
uses the same row-version cursor as `changed`, so each consumer drains its own
query independently:

```ts
const added = world.query({ read: [Position], added: [Position] }).unwrap();
for (const row of added) initializeProjection(row.entity, row.get(Position));
```

`World.set` advances change evidence only when a scalar's stored value changes,
including the actual f32/integer column conversion. Equal enum, boolean and
numeric writes leave projections current. Array, buffer and managed-field writes
remain explicit publications: a fixed-array view may already have been edited
through an alias before `set` is called.

State consumers use `createStateProjection` from the projection subpath. Construction captures its component vocabulary with its IDs. Full and empty `changedComponents` facts are shared immutable declarations. A projection also retains its last equal frozen partial roster; changed rosters leave held facts intact, while every candidate keeps independent commit authority. Its current candidate exposes `hasStructuralChange(index)` over the existing per-index evidence, so consumers can refresh that identity after component removal without treating a global structural change as a change to every row. Read this predicate before accepting or superseding the candidate; those actions expire it. World
records component writes with per-row epochs and conservative chunk bounds.
Queries and state projections use the same component change evidence.
Migration and swap-removal preserve both added and changed epochs.
Structural facts coalesce by World slot, retaining deletion and generation
replacement for independent slow consumers without an append history.

Changed row and span queries use the same write evidence. They resolve current
physical rows directly, restore physical ordering with fixed-width radix passes
(and bounded insertion for small cohorts), and commit their observation
cursor only on complete iteration. Each temporal iterator checks World health,
derived-write activity and structural validity before reading or committing.
If the source epoch still equals its captured upper bound, already validated
candidates need no repeated predicate lookup; a later value write restores the
original upper-bound checks, including Added-only semantics. Known-slot epoch
lookups reuse one current leaf reference inside the index; every set/delete
clears it before mutation, so no old leaf backing survives through that shortcut.
No clean table directory or block summary is
scanned to discover local changes. Declared range writes publish their actual
range; arbitrary writes through a borrowed mutable column remain conservative
at capability acquisition, not automatically observed property writes.

```ts
import { createStateProjection } from '@forgeax/engine-ecs/projection';

const projection = createStateProjection(world, [Position]);
const candidate = projection.read();
for (const index of candidate.indices) {
  reconcileCurrentEntity(index, projection.entity(index));
}
candidate.accept(); // Only after the consumer successfully applies its changes.
```

| Boundary | Contract |
|:--|:--|
| Discovery | Prunes unchanged max-epoch index paths; resolves only emitted stable identities. Explicit invalidation may rebuild the consumer baseline. |
| Acceptance | Synchronous, consumer-local; a new read, invalidation, observed/candidate component write or any structural mutation expires an outstanding candidate. Writes to other components and resources do not expire it. |
| Failure | Leave the batch unaccepted and read again; poisoned Worlds reject projection. |
| Scratch | `indices` is borrowed until the next `read`; do not retain it as a snapshot. |
| Invalidation | Preserves prior identities so deleted sources can still leave the consumer. |
| Fast check | `isCurrent()` checks the same component/structure fence without allocating a batch; unrelated component and resource writes leave it current. |
| Root facts | `membershipChanged` and `changedComponents` conservatively identify work domains; `changed(entity, component)` checks a surviving value against acceptance. Removed components require current-membership reconciliation. |

The observation declaration is the acceptance fence. A producer may read input
components, write separate derived output components in the same World, then
accept its inputs. Include every component whose value or membership the
consumer relies on; resource reads are outside this component projection's
fence. Structural edits remain conservative and must precede the read or follow
acceptance. The borrowed batch never becomes an asynchronous frame snapshot.

Derived numeric producers execute under one World-owned synchronous write
fence. The internal `writeRows` operation covers the producer's numeric writes,
its distinct `(bindingIndex, row)` staging and publication; no full changed-mask
scan is needed. Complete changed tables coalesce directly from the known row
count. Source projections and temporal Query cursors cannot observe or accept
pending evidence (`derived-write-active`); plain input/parent reads remain valid.
Nested writers reject before execution. Unexpected producer failures poison the
World; ordinary callback mutations/thenables are invalid numeric producers.

Projection candidates remain independent commit capabilities. Shared prototype
logic binds public callbacks only when requested; detached callbacks retain their
identity and original candidate.

The optional third argument selects candidate component membership (any listed
component); it defaults to the observed components. Sparse candidates conservatively
include current tables. Consumers still inspect final component membership and
values: the work set is conservative, never an event stream.

The `@forgeax/engine-ecs/world-read` seam is a read-only owner capability for
hot semantic scalar/array probes. `hasRelationshipEdge` validates one known
source, its existing backpointer and one current mirror element in constant time;
it does not enumerate the target's children. `World.getStructureEpoch()` remains the
public cache-invalidation primitive; the seam never returns tables, archetypes,
columns, or mutable views. Ordinary gameplay code should continue to use
`World.get` and queries.

The internal array-view reader reuses fixed inline row windows while their
column storage stays live. Growth replaces the storage; every access resolves
the entity's current row, including after migration or swap removal. Public
component reads keep fresh wrappers, and variable arrays resolve their current
pool slot and logical length. Borrowed windows remain transient.

Owners with existing numeric scratch can call
`world[worldRead].copyArray(entity, Component, field, target)`. It returns the
current logical element count, or `undefined` without writing when the field is
missing or the target is too small. Fixed inline arrays copy directly into the
target without creating a row view. Variable arrays retain their ordinary live
slot lookup. The target remains caller-owned; neither this read nor ordinary
overlapping typed-array conversion publishes a component mutation.

When an owner needs one scalar or one array element without materializing a row,
import the capability explicitly and keep the probe read-only. Entity fields
are returned as their stored u32, so narrow a non-null value to the existing
`EntityHandle` before passing it to another entity-typed probe:

```ts
import { ENTITY_NULL_RAW, type EntityHandle } from '@forgeax/engine-ecs';
import { ChildOf, Children } from '@forgeax/engine-scene';
import { worldRead } from '@forgeax/engine-ecs/world-read';

const parentRaw = world[worldRead].getFieldValue(child, ChildOf, 'parent');
const parent: EntityHandle | undefined =
  parentRaw === undefined || parentRaw === ENTITY_NULL_RAW
    ? undefined
    : (parentRaw as EntityHandle);
const count =
  parent === undefined ? undefined : world[worldRead].getArrayLength(parent, Children, 'entities');
const firstChild =
  parent === undefined
    ? undefined
    : world[worldRead].getArrayElement(parent, Children, 'entities', 0);
```

`undefined` means the entity, component, field, or element is unavailable; the
capability never hands out a storage view and cannot mutate the World.

Queries never expose table ids, rows, columns, or a duplicate snapshot data
plane.

### Steady-state cost at scale

Steady per-frame work allocates in proportion to changes, not entity count:

| Operation | Steady allocation |
|:--|:--|
| `set` on a numeric/bool/entity component, `setArrayRange`, `ok(undefined)` | none |
| `set` with an array payload | none beyond the caller's payload object |
| sparse tag add/remove | none (no row move); table tags copy the row |
| changed row iteration | none per row; `row.get` builds one snapshot object (and views) |
| spawn / despawn | payload validation records only; archetype rosters are memoized |

Small variable arrays (up to 256 bytes) share chunk cells instead of owning
an ArrayBuffer each; a fixed `array<T,N>` stays cheaper still.

## Schedules, time, and resources

`Update` and `FixedUpdate` are the simulation schedules driven by
`world.update(dt)`. A domain declares its own phases with `defineSchedule(name)`
and executes them explicitly with `world.run(token)`; a domain run never
advances World time. Running an empty domain succeeds without work; ordering across
schedules returns `schedule-scope-mismatch`. Registration is
token-first; there is no frame-end schedule, system-parameter DSL, terminal
render hook, or severity/error-handler registry.

```ts
world.addSystem(Update, Move).unwrap();
world.addSystem(FixedUpdate, defineSystem({
  name: 'fixed-step',
  queries: [],
  fn: (fixedWorld) => {
    const fixed = fixedWorld.getResource(FixedTime);
    void fixed.tick;
  },
})).unwrap();
```

`world.update(deltaSeconds)` advances the clock, runs zero or more fixed steps,
runs one update step, and flushes each system's command buffer. Clock readers
receive a stable read view; the scheduler owns writes.
A system may declare `commands: 'none'` when it does not enqueue deferred
structural work. The schedule retains that capability at registration and skips
its per-run transaction. The command argument is permanently closed: enqueue
and commit reject, while direct World writes retain ordinary structural fences.
The default still creates a fresh independently closed buffer per invocation;
`replaceSystem` publishes a changed capability.
Reverse system-set membership is rebuilt with the schedule graph after
registration, removal or replacement. Set conditions are still evaluated once
per execution segment and never cached across frames.
Catch-up step counts derive from the initial accumulated delta, so intermediate
remainder rounding does not discard an exact final step (including `3 / 60`).
An `Update` system ordered `after: [FixedUpdate]` observes the final
`FixedTime.overstep` and dropped-time counters for this update, including zero
fixed ticks, an empty fixed schedule, and capped catch-up. The remainder does
not wait until `world.update(deltaSeconds)` returns to become visible.
Referencing the registration token itself in `before` or `after` brackets every
execution of that schedule. For example, a FixedUpdate system with
`before: [FixedUpdate]` runs before every fixed tick, while `after: [FixedUpdate]`
runs after its ordinary systems and command flushes. Registration order does
not weaken these boundaries; contradictory ordering uses the ordinary cycle
failure. Update boundaries also enclose its intrinsic fixed block.

`deferFixedStep(world, completion)` lets a backend suspend the current fixed
substep after its system. It is valid only in `world.update`-driven
`FixedUpdate` with `catchUp: 'substeps'`, never in `World.run` or aggregate
catch-up. The completion must adopt the backend result before resolving.
The scheduler retains the remaining systems, pending commands and original
catch-up budget across continuations. Rejection or a poisoned World aborts
retained commands and prevents partial work from being retried. Systems still
return synchronously; no borrowed query row, span or frame-arena view may
survive the completion boundary.

Resources are non-owning values: Cordis/plugin owners dispose external payloads, not `World`.
Final shared-reference `release()` returns the payload to its caller.
The store retains no release journal or content-change versions. Runtime content
uses managed ECS components owned by `assets-runtime`; final release does not
retain the external payload.

## Failure and recovery

Branch on `error.code`, never on a message string. The closed ECS error union
preserves `code`, `expected`, `hint`, `detail`, and `cause` where applicable.

```ts
const result = world.update(1 / 60);
if (!result.ok) {
  switch (result.error.code) {
    case 'world-poisoned':
      // Stop the frame and ask the App execution owner to rebuild.
      break;
    default:
      console.error(result.error.code, result.error.hint);
  }
}
```

Recovery means constructing a fresh World and replaying the authoritative
game state; a poisoned identity is never reused. World identities include a
realm namespace so a replacement Worker cannot admit old World-scoped references
when its local counter restarts. Callers treat this identity as opaque:

```ts
function createWorld(): World {
  const next = new World();
  next.addSystem(Update, Move).unwrap();
  return next;
}

let liveWorld = createWorld();
const step = liveWorld.update(1 / 60);
if (!step.ok && liveWorld.execution.health === 'poisoned') {
  // The first failed frame can be `system-failed`; a later call is
  // `world-poisoned`. Health is the stable recovery boundary for both.
  liveWorld = createWorld();
  for (const saved of savedPositions) {
    liveWorld.spawn({ component: Position, data: saved }).unwrap();
  }
}
```

Expected command failures are reported before structural commit and leave the
World unchanged. A system throw or an unknown post-write failure cannot prove
that no row was mutated: the World becomes poisoned and must be rebuilt by the
App execution owner. Shared-kernel partial writes follow the same fail-closed
rule.

Empty command queues check any recorded staging error before returning from
preflight. They do not create a speculative structural shadow; the ordinary
flush still owns commit and abort status.

```mermaid
stateDiagram-v2
  [*] --> Healthy
  Healthy --> Healthy: expected failure / zero delta
  Healthy --> Poisoned: system throw or partial write
  Poisoned --> Rebuilt: App stops frame and replaces World
  Rebuilt --> Healthy
```

## Inspection

`world.inspect()` is an explicit, detached, deeply frozen POD snapshot for
diagnostics. It is not a live registry and is not a storage escape hatch.
Consumers should use entity counts, active component names, schedule summaries,
and resource keys; gameplay code should use queries.

`world.componentsOf(entity)` returns a detached array of the live entity's
component tokens, including sparse tags, or the normal stale-entity error.
Unlike `world.components.entries()`, it reflects actual archetype membership
without requiring a plugin catalog lease. Inspection plugins combine it with
public component reflection and `world.get`; it adds no inspection state or
per-frame work to the World.

## Public surface and subpaths

`componentDefinition(component).plan` owns compiled field classification and
lifetime. Array `element` metadata contains only `storage`, `viewCtor`, and
`byteSize`; consumers use the field's `kind` and `reference` for semantics.
The former element classification flags are removed. This is an observable
metadata API change and follows the SDK's major-version migration policy.

`EcsErrorCode` no longer includes `managed-buffer-shrink-not-supported`.
Owned buffers support shrinking through `resize`; no storage operation produces
that failure. Removing its internal factory and public code literal follows the
same SDK major-version migration policy; consumers drop that obsolete branch.

The SDK major-version migration also removes
`relationship-mirror-component-not-registered` and
`relationship-mirror-field-type-mismatch` from `EcsErrorCode`.
`defineRelationship` declares and registers the target alongside the source,
so callers no longer handle failures from separately declared mirror schemas.

The SDK major-version migration removes `Query.combinations()`. Collect entity
handles with a regular query and enumerate combinations in the calling system.
For a temporal query, completing the snapshot accepts the observation before
the caller processes combinations.

The SDK major-version migration also includes these changes.

- Use `Query.spans()` for numeric columns formerly read through
  `RenderReadLease.querySpans()`. Use the lease for version observation.
- Validate registered schemas with `validateProfileComponents()`. The
  standalone portability predicates are removed. Pass the caller's mapping
  function to `projectComponentData()` or `remapEntityFieldValue()` in place
  of `createEntityRemap()`.
- `World.getResourceChange()` is removed. Resource producers can store a
  revision in the resource value when readers need to observe writes.
- Use `World.set()` to change component fields. Use
  `markDerivedComponentChanged()` to publish an edit to a producer-owned
  payload that stays in the same component. These replace `setDerivedComponent()`.

The internal derived writer accepts contiguous ranges via `writeRange` and
producer-known row pairs via `writeRows`. A producer that identifies work
independently of earlier output writes can submit those rows in one call.

The root barrel is intentionally small. Advanced capabilities are named by
their owner instead of being forwarded through the root.

| Entry | Purpose |
|:--|:--|
| `@forgeax/engine-ecs` | World, components, relationships, queries, schedules, resources, errors |
| `@forgeax/engine-ecs/projection` | Write-indexed current-state projection, render read versions, numeric spans, and array range-change evidence |
| `@forgeax/engine-ecs/shared` | Shared numeric kernel contracts |
| `@forgeax/engine-ecs/world-read` | Safe semantic scalar/array reads for owner-package hot paths |
| `@forgeax/engine-ecs/externalization` | Generic component projection and entity remap |

`Result`, `ok`, `err`, and `Handle` come from `@forgeax/engine-types`; ECS does
not forward them. There is no ECS remote bin, simulation record/restore
protocol, scene-instance resolver, or compatibility alias for removed APIs.

## Contract invariants

The following are package-contract statements, not a claim that every
repository-wide browser, Dawn, or consumer gate is green. Gate results for a
specific change belong to its closed-loop verification report.

- [x] Entity and component mutation use one World authority.
- [x] Relationship targets remain materialized for $O(1 + k)$ reads.
- [x] Query row/span are the only public data plane.
- [x] `Update`/`FixedUpdate` drive simulation; domain schedules run only explicitly.
- [x] Expected failures are structured; unknown partial writes poison the World.
- [x] Advanced projection/shared/externalization APIs are named subpaths.

For the full migration rationale and acceptance matrix, see the canonical
ECS World ownership simplification design.

### Large managed arrays

Variable component arrays use 16/64/256-byte slab cells and power-of-two
backing from 1KiB upward. Released backing is reusable until trim; columns
retain their direct block/offset/count representation. Owned system buffers
instead retain their fixed capacity classes through 256KiB and use uncached,
exact dedicated backing above that bound. Both routes preserve content on growth
and initialize bytes according to their own lifecycle contract.

Variable component fields store block, offset and count in typed columns, so
small per-entity arrays need no live allocation object. Entity records likewise
use typed columns. Owned grants instead keep their own extent and cached typed
view; released grants cannot resize or regain ownership of reused backing.

Array element admission shares the scalar/reference vocabulary, including the same tag validation for `shared<Tag>` and `asset<Kind>`. Write types derive from the read value contract; only numeric-array inputs widen to plain number arrays.

Package history is maintained in the Harness changelog.

## Identity in schedules and resources

| Value | Create | Use |
|:--|:--|:--|
| System | `defineSystem({ name, queries, fn })` | Register, order, replace and remove by the original object |
| System group | `defineSystemSet({ name })` | `sets: [group]` or `addSystems(schedule, group, systems)` |
| Schedule | `defineSchedule(name)` | Register and run using that object |
| Resource | `defineResource<T>(name)` | Insert a `T`; `getResource(token)` infers `T` |

Names are non-empty diagnostic labels. Same-name objects have independent identities.
Export the original object from its owning module and import it at every consumer.
For per-World system factories, export an owner-defined group as the ordering contract.
Replacement changes the implementation while keeping the registered identity and groups.
Inspection graph IDs are detached numeric IDs, scoped to the schedule snapshot.
Shared-kernel Worker bindings use numeric query and component slots. The independently
loadable module exports its `queries` and `run` together; the producer reuses those
same declarations. Worker access resolves the module's actual component object,
so equal component labels neither collide nor grant undeclared access.

```ts
const Score = defineResource<number>('Score');
const Input = defineSystem({ name: 'input', queries: [], fn: () => {} });
const Move = defineSystem({ name: 'move', queries: [], after: [Input], fn: () => {} });
world.insertResource(Score, 0);
world.addSystem(Update, Input).unwrap();
world.addSystem(Update, Move).unwrap();
const score: number = world.getResource(Score);
world.removeSystem(Update, Move).unwrap();
```

### Owned global time scale

`world.acquireTimeScale(scale).unwrap()` returns a `TimeScaleLease`. Update it with
`lease.set(scale)` and release it on cancellation or owner disposal. Finite,
non-negative scales are accepted. The smallest active contribution wins; a World
with no contributions runs at 1. Released leases cannot be reactivated.

The scheduler samples contributions at the next `world.update()` boundary. Both
`Time.delta` and the fixed-step accumulator advance by scaled simulation time;
the existing simulation catch-up cap still applies. `Time.unscaledDelta` and
`Time.unscaledElapsed` expose raw host seconds for recovery effects that must
finish while simulation is slowed or stopped. `Time.scale` is the frame's sampled
scale. These clock resources remain read-only to callers.

### One owner for a lifetime

A game run, a phase or a level visit adds entities, systems, resources and outside
handles that must all leave together. `createWorldScope(world)` is that owner. The
World remains the authority; the scope remembers handles and releases them.

```ts
const run = createWorldScope(world);
const player = run.spawn({ component: Position, data: {} }).unwrap();
run.addSystem(Update, Move).unwrap();
run.insertResource(Score, 0).unwrap();
run.adopt(sceneRoot).unwrap();                       // an entity created elsewhere
const pause = world.acquireTimeScale(0).unwrap();
run.defer(() => pause.release()).unwrap();           // anything outside the World
run.close().unwrap();
```

| Call | Contract |
|:--|:--|
| `close()` | Runs deferred releases, system removals and resource removals newest first, then despawns owned entities newest first. Entities and systems the game already removed are skipped; an entity whose index was reused is never touched. Every release is attempted; failures arrive together as `world-scope-close-failed` with `detail.failures`. A second call is a no-op. |
| After `close()` | `spawn`, `addSystem`, `insertResource` and `defer` change nothing and return `world-scope-closed`. `adopt` despawns the entity before returning that error, so an asynchronous load that finishes after its lifetime ended cannot leak its result. |
| Retained size | One entry per live owned thing. Handles of entities that gameplay despawned are dropped as the list grows, so a long run that spawns and collects pickups stays bounded by what is alive. |

The scope carries no phase vocabulary. Which phase is current and when it changes
are game rules: keep a plain union in a resource and select systems with `runIf`,
as in [`state-machine.ts`](../engine/examples/state-machine.ts).
