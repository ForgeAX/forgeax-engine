<!-- LANG-SWITCH -->
**Language**: **English** · [简体中文](README.zh-CN.md)

# @forgeax/engine-devkit

Workspace project status optionally includes `preparation`: project and Vite
setup, Shader input/variant compilation, Pack stages, bounded active sources,
recent completed sources and host timestamps. Shader counts describe one source,
not a whole-project completion percentage.
It is available before project Vite readiness through the existing backend
status subscription and snapshot. Source changes are coalesced over 200 ms;
stage changes publish immediately. Closing a session retires its observer.
An asset task ends at readiness; scene attachment does not extend its clock.
New production after a terminal stage starts a fresh clock and recent-source list,
including work within the same producer generation. Reloading a presentation
does not restart an active backend task.
Pack readiness does not establish a rendered frame; the existing project
lifecycle remains the readiness authority.

Ordinary project build, development and packaging publish native shader source
templates by default. Pack remains the material program authority; selected
programs prepare on demand through the native portable compiler. Explicit
`package.json#forgeax.shaderPublication: "compiled"` retains the precompiled
route; `"source"` explicitly selects the default. Unknown values fail project
validation. Single-HTML browser and Worker process compatibility objects do not
advertise a Node version, so portable WASM loaders use embedded browser resources
rather than Node filesystem imports.

Resource and workspace previews publish Engine templates alongside their cooked
texture-view materials. Their host supplies these tool-owned material packages
for resource inspection. Ordinary Play and game builds use Pack to publish
project materials.

Custom build hosts use `readProjectFacts` from the package root and
`loadProjectCookers` from `@forgeax/engine-devkit/plugin-build` to execute the
selected project's declared build root. The returned session exposes cookers and
watched source files; its owner disposes it on shutdown or failed startup.

Official local Engine bindings select the public `@forgeax/engine` package for
authored source execution. Metadata scans, plugin bootstrap, lazy Pack builds,
interactive generators and Vite production receive that same explicit package
root. Without a local binding, source-relative npm resolution is unchanged.
Selected-package exports are authoritative; a missing export never falls back to
an older game installation. Pack workers do not read DevKit bindings themselves.

Detached backends reserve at most one quarter of admitted machine/container
memory for their V8 heap, capped at 8 GiB. Their build child inherits the same
budget, leaving room for browsers and native allocations. An explicit caller
heap limit remains authoritative.

Modeling render tools request only the Renderer capability inspection needed for
their backend facts. A complete inspection remains available to callers that need
all domains; backend selection does not scan unrelated shader diagnostics.
The shader reader serializes the publication when the Renderer requests it,
so the asynchronous render session retains only the admitted runtime facts.
The offscreen target drops its texture and device error listener when the
Renderer releases the surface. Target retirement also covers failed startup.

Workspace page retirement revokes that browser connection's result admission
at `pagehide`, before its socket disconnects. A refreshed document authenticates
independently and advances the browser generation on the same project session.
Late results from the retired realm cannot fail or re-admit its replacement.
An in-flight preview close interrupted by that retirement releases only its old
browser generation. Native cleanup failures and timeouts remain failures; a
transport retirement does not certify native cleanup.
Target dispatch retains a failed session's published document/target identity
so its original diagnostic remains readable. This does not publish a live target
or admit an unknown identity.

Build roots can select `devkitAppOptions.renderFeatures` as data-only records
`{ id, module: './assets/feature.ts', export: 'createContribution', config }`.
The named factory returns `{ features, plugin?, vfxProviders?, vfxProvidersForWorld? }`.
Host constructs a separate
contribution before Renderer in each local, execution Worker and Render realm;
the optional source plugin starts before the game root. Project-relative module
closures, WGSL and imported data participate in the source admission identity.
Factories must not return GPU objects shared across Renderers or hide resource
creation in a World. A source plugin may provide its exact typed installer through
Context, preserving resource-token identity across compiled Pack boundaries.
`vfxDependencies` declares selected feature identities whose managed outputs the
stock particle feature samples; omitted dependencies remain empty. Resource and
workspace previews do not implicitly install the project's scene features.
World-specific particle providers receive the attached World at the factory
boundary; their native data-interface registries remain separate across Worlds,
exit/reentry and execution realms. No World or GPU object enters frame snapshots.

Project shader hosts pass the containing Engine workspace to the shader plugin
for repository-relative shared inventory. Temporary project and generated Vite
roots retain their own source ownership without replacing that producer root.

Browser projects can publish `devkitAppOptions.canvasPixelRatio` from their build
root: a positive finite scale, `'device'` for the browser DPR, or
`{ mode: 'device', max: 2 }` to cap the device ratio explicitly. Omission preserves
App's 1x default. Both local and Worker execution use this value; canvas width and
height budgets continue to cap the result while preserving the display aspect.

Frame submission observes texture residency only when a prepared resource has a
texture binding to verify. That read requests the same frame and complete material
binding inventory together; ordinary game submissions do not construct unrelated
renderer diagnostics. Material build guards request device capabilities directly.

Interactive Material resource presentations expose App's native material-preview
Fiber through the existing workspace provider and browser command transport.
`engine.preview.material.get/set/rotate/reset` preserve authenticated caller and
exact preview ownership; reads do not enter the ordered mutation queue. Source
generation only composes the owner, never implements geometry or rotation math.
Transparent thumbnails retain their canonical sphere and existing cache policy.
The retained thumbnail carrier awaits Engine preparation and GPU completion.
Before retrying a pending picture, it consumes that receipt's actual observation
domains. Only ready pictures count toward the image or VFX window; pending
captures must not occupy the bounded unread-observation queue across retries.
Request reports use the live bridge's existing public-URL projection, removing
its owner token while retaining ordinary dependency version queries. This applies
to both notable requests and opt-in successful request timing; it does not change
the actual request URL or browser module identity.

Generated startup keeps an optional RenderFeature disabled when its device capability
is unavailable, logs the structured warning, and allows other features to present.
Other renderer failures remain fatal. Worker-wrapped errors use the same bounded
cause traversal as renderer diagnostics.

Workspace Pack authoring uses Pack's existing host build-timeout policy, including
its validated `FORGEAX_SCRIPTABLE_PACK_BUILD_TIMEOUT_MS` override and finite ceiling.

## Source-scoped diagnostics and platform HTML

`forgeax asset import` derives single-output image and audio formats from each importer. HDR declares an Equirect identity; LUT/container images and buffered audio use their producer-owned topology and defaults. Repeating the command preserves authored GUIDs and settings. Successful registration is not a cook or native decode receipt.

Source authoring gateways scan `forge.json#assetRoots`. Unrelated staging is outside that inventory; malformed active declarations and global identity collisions still reject mutations. Error envelopes preserve owner codes and schema fields through Pack and the bundler. Source operations advertise writes and only require revision CAS where the owner enforces it.

`forgeax asset shader check --path assets/example.wgsl --json` compiles that source and its imported module closure, reports its digest and dependency paths, and does not build game code. Omit `--path` for the whole project build check. A raw Surface requiring generated material parameters still needs its material cook; a named-source success is not material or GPU acceptance.

For browser/Tauri platform integrations, author an HTML head fragment and pass `forgeax project build --html-head platform-head.html --json`. Use inline content or absolute platform URLs; local relative files resolve from the generated host, not the fragment. DevKit includes it before Vite emits and `forgeax-dist.json` seals the output. Add scripts through the head fragment before Vite emits; a sealed `dist/index.html` stays as built. Integration tools must forward this build input; Engine does not rewrite their post-build hooks. WeChat has no HTML carrier and rejects this option.

Browser builds keep the `index.html` entry chunk named `assets/index-*.js`, including asynchronous startup. Internal host and Engine groups retain `engine-*` names and their existing module membership. Platform integrations identify the page entry from HTML; no post-build rename or forwarding module is needed.

`forgeax project check` also dry-cooks authored `*.pack.json` material, texture-generator, particle-effect, cloud-material and cloud-material-instance entries with the real producers, offline, so a mistake such as a `texture2d` parameter type fails with the pack, key and owner hint (`project-assets-invalid`) instead of after a full dev start. `*.pack.ts` packs are reported as skipped. `forgeax asset guid <packageId> <key> [--json]` prints the asset GUID derived for a pack key (UUIDv5 over the package id and key), the same value the cook assigns.

Dev and build provide cloud cookers by default. A cloud Pack supplies its authored
source and a sibling WGSL file for a program model; DevKit supplies compiler
identity, compilation and canonical renderer modules. Build reads captured source
bytes, and cook products retain WGSL dependencies for ordinary regeneration.
Explicit project cloud cookers replace these defaults, so specialized existing
build roots retain their producer. Protected built-in cooker collisions still fail.

Doctor validates the installed dependency closure, package-manager evidence and Engine binding without traversing mutable project output. Starting a run still captures and rechecks the complete project input tree.

## Pack authoring sessions

`forgeax asset inspect <source.pack.ts> --parameters-only --json` is the quick
authoring check. It reads and validates only that source, reports parameter
modes, bindings and default locations, and bypasses project inventory, old
output, module execution and generation. Use the Engine installation serving
the selected View and the same project root. This confirms editable declarations;
actual target validity and application require the owning preview.

`engine.asset.source.draft` accepts an explicit `projectId`, owning `targetId`,
optional `previewTargetId`, and a `request` (`open`, `get`, `edit`, `generate`,
`save`, `refresh`, `undo`, `redo`, `discard`, `close`). Open addresses `sourcePath`;
subsequent operations address the returned `draftId`. Pack owns editing semantics;
DevKit owns source access, captured Worker inputs and the exact preview binding.
No browser is required to edit, save or generate a draft. Preview attachment
replays only its current author fields.

Live requests use `engine.workspace.pack-draft.changed` field deltas instead of
workspace/Catalog publication. They do not parse source, compile, cook, enumerate
assets or query entities. Generation fixes dependency publication bytes, prepares
normal runtime content privately, then adopts current live values through App.
Draft generations never publish into the saved-source Catalog. Source events use
reverse dependency edges; only the explicitly bound author session suppresses
its generic restart. Ordinary builds, CLI and unrelated sessions retain their
existing hot-reload behavior. Closing the project cancels Workers and releases
documents and preview preparations.

Drafts containing build-only outputs use the serving project's existing NativeCooker
session and standard Pack producers before preview adoption. Cooked payloads, sibling
GUIDs, references and artifact bytes are retained together; cancellation prevents an
obsolete candidate from reaching commit. The runtime still rejects uncooked sources.
Mixed cooked drafts containing PluginAsset outputs fail explicitly until their
executable program closure can be prepared; they never silently omit plugin siblings.

Save waits for the serving producer's publication before replying. Saved source
events still rebuild the serving Catalog in place, including when
an attached draft consumes the preview update. Suppressing a document restart
must not suppress saved publication: subsequent scene opens and fresh browser
realms consume the saved defaults, while live draft edits remain private.

If a bound preview's first draft open rejects a legacy TS declaration, its next
source event retries declaration parsing. A repaired literal declaration opens
the draft and publishes its fields to the existing preview without generation
or page replacement. Still-unsupported source retains ordinary hot reload.

Engine capability admission compares canonical real paths and ignores Vite
`v` cache parameters. Actual resolved and served URLs retain those versions
so Vite preserves native module identity across Worker/bootstrap imports. Other
query parameters and different resolved files remain distinct; conflicting
Engine capabilities still fail instead of silently replacing a module.

## CLI producer lifetime

Doctor follows the pnpm installation that selected a verified `workspace:`
link. A linked checkout's nested workspace configuration does not replace that
installation's importer, installed project identity or terminal source proof.
Missing importers and mismatched installed identities still reject the closure.

Editor and asset-preview serving admit healthy Pack declarations even when a
sibling JSON/schema or ScriptablePack load fails. The Pack scanner reports the
original per-source failure; DevKit excludes only those failed declarations from
the same serving publication. View's source inventory retains their file cards
and diagnostics. Ordinary game serving and builds remain strict, as do global
identity conflicts and dependency failures.

The published `forgeax` CLI preserves operation-owned imports. Help and live
control queries do not activate Vite, Playwright or build cookers. Source-only
project tool discovery starts Vite only when a declared tool contract needs module
loading. Browser execution and build operations retain their existing owners;
Pack authoring activates one gateway per client and preserves request-id
deduplication. The package ships the CLI's dynamic chunks under `dist` together
with the public entry, so installed Engine consumers follow the same path. Generated Node program tables load the shipped internal `pack-program-host.mjs` artifact directly; restoring their module closure does not import the DevKit facade or activate Vite/Playwright.

Exact `dev start/status/stop/reload` commands dispatch directly to the built-in
live owner without a preliminary project tool inventory. Start and reload keep
the serving owner's complete source validation and publication. Help, including
`dev start --help`, and project extension paths retain command discovery.

The private generated Node loader reads its sealed program graph and tables as
JSON in the same disposable compiler directory. Graph data is not compiled a
second time as a large JavaScript literal. Producer identity, captured source
fences, module linking and archive bytes retain their existing owners; this is
not another persistent cache or a browser delivery format.

## Create behavior assets

```sh
forgeax asset plugin create --path assets/movement/movement.pack.ts --json
forgeax asset plugin create --path assets/physics.pack.json --module @forgeax/engine/physics-rapier3d --json
```

A `.pack.ts` path creates a native Cordis implementation and its asset definition in one file
unless `--module` selects an existing implementation. A `.pack.json` requires `--module`.
Use `--input` for structured configuration, `--export` for a named runtime export, and `--dry-run`
to inspect the returned `source` without writing. Creation never overwrites a source. Set the
returned GUID with `forgeax project root set` only when the asset is a project root; feature
assets can instead be referenced by another Pack.

Organize Packs by feature. Small behaviors belong in same-file named exports; complex implementations
may use ordinary TypeScript modules. Neither `plugin.ts` nor `.plugin.ts` is a special entrypoint.

DevKit is the Node-only external-project seam for ForgeAX. It derives project
commands, authoring-preview contributions, and one AI-facing RHI-debug path from
the existing project authorities. It owns orchestration and file access; Engine
owns rendering, RHI events, replay backends, and preview execution.

> [!IMPORTANT]
> Keep one artifact reference across the RHI-debug flow. `rhi.summary` and
> `rhi.inspect` never rediscover a tape, infer a file pair, or parse error text.

The generated development-server owner invalidates compiled module payloads
after server close, including the retired environment of a Vite restart.
Serving plugins release their own caches through Vite lifecycle hooks; this
cleanup does not change project, run, or browser ownership. The accepted compiler
input scope excludes that Host-owned generated directory. Retiring a failed Host
therefore preserves its original startup failure instead of triggering another
reload; edits to authored files and observed external dependencies still invalidate
the session.

Concurrent input checks share work only within the same compiler input scope.
When backend readiness adopts its observed scope, an older broad scan is
rechecked under that scope before its result or error can drive a reload.
Scope adoption alone therefore does not restart an unchanged project.

## Independent backend startup

The one-shot CLI disposes its command Host, drains stdout and stderr, then exits
with the terminal result's status. Timers retained by imported extensions cannot
keep a completed command alive. `project preview` returns startup status while
serving HTTP in its foreground process, so it stays alive until the caller stops
it. Resident backend and live daemon modes retain their own process lifetimes;
command completion does not stop those owners.

```sh
forgeax backend start --root /path/to/workspace --json
forgeax backend start --root /path/to/workspace --host-pack /path/to/view/host.pack.json --json
forgeax backend status --root /path/to/workspace --json
forgeax backend stop --root /path/to/workspace --json
```

`start` provides one resident BackendHost with Engine workspace tools and the
selected host PluginAsset. `--host-pack` selects one installed package's Pack
without copying it into the game or changing the game's `forge.json`. Omit it
to use the project's declared host root. A running backend rejects a different
explicit host Pack; stop it before changing the selection. The selected path is
reported by `backend status`. It does not launch a browser, create a project
session, initialize graphics or execute game Entries. A directory without
`forge.json` can host the Engine APIs with no project plugins. The returned
status exposes no transport credentials. Stop detaches its authenticated connections
and releases their native sockets without waiting for a browser close handshake;
independent runs keep their own `engine run stop` lifecycle.

The optional native Codex adapter acquires `retainBackendLifetime(H)` before startup and calls `ensureDevKitView(H, { hostPack, lifetime: 'clients' })`. Its process usage is keyed by OS process identity, shared across App/business MCP users, and released on exit. Only this explicit mode stops after the last user disappears and three seconds of grace. The daemon owns the watcher and graceful disposal, including startup cancellation; no extra keeper process is created. Manual startup remains caller-managed. The workspace persists its selected project directory or chooser under H for fresh-session restoration after process shutdown. Runtime handles and credentials do not persist.

The CLI waits up to 120 seconds for the backend to become ready by default.
`package.json#forgeax.frameTimeoutMs` configures subsequent Worker frame admissions
independently: omit for the Engine default of 2 seconds, use a positive timer-safe
integer for a bounded wait, or `null` to wait for completion or explicit disposal.
A project with its own progress/cancellation policy can avoid terminating a slow
loading frame. Actual execution faults remain terminal. Both development and
production Hosts use this policy. This does not change startup or GPU recovery deadlines.

`package.json#forgeax.startupTimeoutMs` overrides that wait for a project; set
it to `null` to wait until startup completes or the backend process exits.

`package.json#forgeax.pointShadows: true` builds the Standard shaders with the
point-shadow cube-array lane in dev, play and production builds, so
`PointLightShadow` casters render (a custom Vite build passes
`forgeaxShader({ engineEntries: { pointShadows: true } })`). It is off by default;
any other non-boolean value fails as `package-manifest-invalid`.

Live dev waits for source preparation within the same 30-minute default as its
server Host, then uses the generated development App's 120-second first-frame
budget. While its own detached owner starts, each status probe waits at most one
second and the remaining startup budget. A timed-out probe retains startup
ownership only when the recorded PID and endpoint still belong to that live
child. Ordinary `dev status` requests retain their five-second limit. The project startup override also reaches these waits; `null` disables
them. A visible Engine fatal ends first-frame waiting immediately and reports
failure even when page/console error lists are empty. It is never a waiting bridge.

With `FORGEAX_WORKSPACE_TIMING=1`, successful browser capture reports also retain
request entries with browser network phase offsets and accumulated source-fence
`freshnessMs`. A phase offset of `-1` remains unobserved. Pack emits actual
`forgeax.dev-watch.timing` snapshot spans with stat/directory-read counts. Join
these observations to the first-frame interval; concurrent request durations
overlap and must not be summed as elapsed startup time. Ordinary reports remain
compact, and diagnostics do not change startup or rendering acceptance.

Generated browser realms have no startup deadline by default. A positive
`package.json#forgeax.startupTimeoutMs` sets one shared deadline for frontend
preparation, the frontend Host, App, GameHost and Engine root activation; `null`
or omission leaves startup unbounded. The loading progress and slow-load hint
remain visible, and actual startup errors still surface immediately.

Native host plugins inject `devkitBackend`, `engineWorkspace` and `toolApi`.
`devkitBackend` exposes the exact Host, workspace root and optional
`hostPackageRoot`. A presentation plugin may
provide an optional `devkitWorkspaceFrontend { assembly, module }` through its Fiber; it is
sampled when a caller explicitly opens a workspace. Connection projections use
Host's existing `bindProjection` and `DevKitHostBinding.frontendAssembly` with an explicit immutable `frontendModule`, and their lifetime belongs to the connection
or owning plugin. Do not update the parent Loader during plugin disposal.
Generated serving files remain outside project hot updates. DevKit resolves
Vite's normalized file IDs before checking the serving directory, including on
Windows; sibling directories and external frontend source changes still reject
immutable frontend bindings.
An Editor-created Play target retains the sampled frontend module's optional
`prepare` plugin so realm capabilities remain available before game startup. It
does not inherit the Editor assembly or root: the project's game frontend remains
authoritative, and its lifecycle disposes the prepared platform with the target.
`callDevKitBackend(root, operation, args)` calls one active ToolApi provider over
the authenticated local transport; absent or ambiguous capabilities fail.

Start installed View with `forgeax project view --root G --json`. DevKit selects
the bundled Host Pack and owns backend startup at G. Open the returned URL for
the selected project. Use `forgeax backend status --root G` and
`forgeax backend stop --root G` for the process lifecycle. View contributors can
use the source checkout launcher to control an explicit workspace root H.

For example, an installed View host Pack contributes separate `view start`,
`view status` and `view stop` commands. `view start` requires this backend and
returns a plain UI URL; `--project` is admitted directly by Engine's resident
workspace owner before the result returns. The returned status can report a
preparing project session while its headed document continues startup. Opening
the URL attaches a Shell to that owner; the Shell never derives project
authority from query or stored intent. Its optional presentation mounts before
rendering, so a renderer failure does not remove the interface. The embedding
`devKitWorkspacePlugin` contract remains available for applications that
already own a Host.

A healthy browser refresh retains the project, session, target, Vite server and
accepted Catalog. The workspace reports `starting` while the old browser's
resource previews and presented Play retire through their existing owners. The
replacement becomes `running` only after actual cleanup and its authenticated
ready handshake; `browserGeneration` advances once per accepted browser realm.
Commands already sent to the old realm fail and are never replayed. New commands
and cancellation use the exact authenticated browser connection, so an old
connection cannot execute a replacement's writes.

A known terminal failure remains terminal. Presentation clients may request a
guarded replacement through Engine's
`project.open({ root, expectedTargetId, expectedTargetState: 'lost' })` contract.
The session projects its existing failure; no asset query or parallel health
monitor decides whether replacement is allowed. Cleanup failure retains the
original structured error and presented Play owner instead of admitting a new
browser or reporting successful native cleanup. Picking uses the existing `target.pick` request/result path, including
its authentication and exact target/preview-owner checks. The provider neither
interprets clicks nor forwards a dedicated selection or pick-error topic;
presentation clients decide how query results affect their selection.

## Navigation

- [CLI and catalog](#cli-and-catalog)
- [Browser compositor capture](#browser-compositor-capture)
- [Engine source binding](#engine-source-binding)
- [Platform SDK adaptation](#platform-sdk-adaptation)
- [Startup diagnostics](#startup-diagnostics)
- [Borrowed display carrier](#borrowed-display-carrier)
- [Engine workspace provider](#engine-workspace-provider)
- [RHI-debug operations](#rhi-debug-operations)
- [Authoring preview](#authoring-preview)
- [Project authority](#project-authority)
- [Carrier](#carrier)

## CLI and catalog

DevKit owns the durable known-project catalogue, selected by `FORGEAX_DATA_HOME`
or the platform data directory independently of backend/project roots. Public
`project list`, `project import --path G` and `project browse [--path D]` return
structured results without preparing a runtime. Recent order derives from stored
`lastOpenedAt`; canonical aliases deduplicate during locked registration. Missing
projects and changed identities remain visible with diagnostics. Explicit import
accepts a changed identity. Folder browsing is shallow and includes resolvable
directory symlinks.

Corrupt catalogue bytes are preserved. Concurrent writers serialize through an
exclusive lock and atomic publication; they never reclaim an observed lock.
Timeout diagnostics retain lock path and readable owner PID/liveness/nonce.
Recovery requires confirming that owner has stopped before explicitly removing
only its abandoned lock. A replaced acquired lock remains untouched and its
release reports failure, even if publication already completed. When catalogue
work and release both fail, `known-project-store-cleanup-failed` retains structured
`detail.primary` and `detail.cleanup` plus the store path. The initiating error
also remains the aggregate's internal cause; cleanup cannot overwrite it.

`ToolCatalogEntry` derives its identity and evidence fields from `ToolDescriptor`.
The catalog requires a normalized command path and keeps schemas as serialized
strings; descriptor parser objects remain with the runtime contribution.

`project check --detail --json` includes `value.uiAuthoringProfile`, the current
HTML/CSS support table used by UI validation. Read `css.nativeProperties` before
authoring portable styles; browser-only UI can declare its existing `browserExtensions`.

The `forgeax` process prints a compact presentation by default, because agents
re-read every result on later turns. Envelope fields (`ok`, `command`, `value`,
`artifacts`, `error`) are unchanged and failures are never compacted. A compacted
success adds `omitted: { fields, flag: "--detail" }`; repeat the call with
`--detail` for the owner's full value. `runUnifiedCli(argv)` returns full values;
`{ presentation: 'compact' }` selects the process form.

| Command | Compact `value` | `--detail` adds |
|:--|:--|:--|
| `project build` | Manifest identity, `manifestPath` (`<outDir>/forgeax-dist.json`), `entry`, `artifactCount`, `artifactBytes`, three `largestArtifacts` | `artifacts` (also in `manifestPath`) |
| `dev start/status/reload/stop` | Status plus `execution` health, world identity, render state, frames and p95 frame times; enabled Workers as `true` | `execution` report, Worker selections |
| `project check` | Toolchain facts and `uiAuthoringProfileVersion` | `uiAuthoringProfile` |
| `asset verify` | `summary`, scope counts, `attention` (assets not produced and available, such as `unproduced` before a build; at most 20, then `omittedAttentionCount`) | `assets`, `scope.sourcePaths`, `scope.scriptablePackSources` |
| `help --tree` | Group names and leaf `summary` | Node `path`, group summaries |

Text mode (no `--json`) prints the compact value and one stderr line naming the
summarized fields and `--detail`. `dev.log` records each project ready line as
`inputPathCount` plus the input paths added or removed since the previous
generation (a fixed-input snapshot run logs the count only).

The normal project commands remain available through the `forgeax` CLI:

```text
forgeax project new [directory] --template empty|game-3d
forgeax project init
forgeax project check --json
forgeax project skill install
forgeax project skill verify
forgeax project test
forgeax dev start
forgeax project build
forgeax project capture --backend auto --require-ui --output artifacts/capture/game-ui.png --json
forgeax project play scripts/playthrough.mjs --json
forgeax project preview [--dist directory]
forgeax project package [--format web-zip|single-html] [--output release/game-web.zip] [--compress=false]
forgeax help --tree --json
forgeax rhi summary --artifact .forgeax-debug/{runId}/frame.rhitape --json
forgeax rhi inspect --artifact .forgeax-debug/{runId}/frame.rhitape --work-index {workIndex} --json
forgeax rhi read --artifact .forgeax-debug/{runId}/frame.rhitape --reads '[{"resourceId":"buffer:7","workIndex":{workIndex}}]' --json
forgeax rhi timing --artifact .forgeax-debug/{runId}/frame.rhitape --json

# Pack authoring identity and recovery
forgeax asset resolve --package-id {packageId} --source-key {sourceKey} --require identity --json
forgeax asset resolve {assetGuid} --require ready --json
```

> [!IMPORTANT]
> `forgeax dev start` is a source-development server and `forgeax project preview` is a
> verified static server (`dist/` by default, or the explicit `--dist` directory). Their `--json` startup envelopes expose
> `mode`, `serves`, and the current `rhi.capture` capability. Neither command
> silently invents a live capture attachment.

Static preview prepares gzip level-1 representations of BIN files from the
verified dist manifest before listening. It rechecks those original bytes while
preparing, leaves dist files and SHA-256 unchanged, and uses the same Node HTTP
artifact owner as dev. Vite retains its static HEAD, Range, and conditional-request
handling and its existing text compression. The server owns these prepared
representations until close; an external HTTPS deployment controls its own HTTP
compression policy.

Web packaging retains the verified player directory under
`.forgeax/player/{manifest-sha256}/`. The ZIP's declared runtime artifacts and
that directory contain identical bytes; diagnostic `dist/` keeps its own role.
The receipt's `run.local` command previews the retained player directory, and
`run.localArgv` carries the same invocation without shell quoting. Removing
`.forgeax/player/` discards these derived local previews; it does not remove the ZIP.

| Receipt field | Identity |
|:--|:--|
| `delivery` | Player type, actual served directory and diagnostic directory |
| `source` | Git commit/tree, dirty flag and working-byte fingerprint; explicitly unversioned outside Git |
| `engine` | Exact resolved version and local runtime digest when available |
| `distManifestSha256`, `files`, `bundles` | Player closure and Bundle statistics |
| `run.local`, `run.localArgv` | Invocation of that same player directory |

Packaging rejects a source tree that changes during the build. Git fingerprints
exclude derived `.forgeax/` and `dist/` state and include untracked source bytes;
they do not describe the dirty tree as the clean commit. An existing retained
player directory is reverified before reuse, including all artifact hashes.

`project build` is a one-shot command: it awaits Vite, the isolated build-root
producers and the complete dist manifest before returning. Cooking is not a
backend startup plugin and does not consume a Host service-readiness deadline.
Producer startup, source-closure checks and cleanup retain their own contracts;
build and cleanup failures remain command failures. Dev and preview keep their
persistent Host startup and disposal owners.
For matched BIN URLs, HEAD, Range, and conditional requests require acceptable
identity bytes; an explicit rejection of identity returns 406 before delegation.

### Persistent live control

Run commands from a game project root, or pass `--root`. The live owner keeps
one actual game running between CLI calls. Use `help dev` for discovery.

The detached owner keeps its control endpoint in `.forgeax/dev-session.json`;
its project Vite child uses an OS-assigned loopback port rather than the
default strict `5173`. The ready result and `dev status` expose the actual
project URL, so another process may already own `5173` without changing the
owner PID, control endpoint, or revision contract. A source replacement starts
a new project child, which rebinds the previous generation's port so open tabs
and scripts keep the same URL for the life of the owner. Only when another
listener holds that port, either before the replacement starts or before its
Vite server binds (an address-in-use failure), does the child fall back once to
a fresh OS-assigned port instead of failing the generation; any other startup
failure is reported unchanged without a second start. Read the URL again from
the ready result or `dev status` after a fallback.

When the App bridge is connected, `dev status.execution` forwards its last sampled
Host-owned `ExecutionReport`, including Engine health, frame credits and Render
Worker completion. It samples the existing report without scheduling an eval in
the Engine Worker, so stalled frame progress remains directly diagnosable.

The App bridge belongs to the page the owner launched. The owner mints a
token per opened page and passes it only in that page's URL; `dev status.url`
omits it. Any other page served by the same Vite (a human tab, your own
Playwright script opening `dev status.url`) runs the game normally, but the
owner refuses its bridge connection with close code `4403`
(`live-bridge-not-owner`); that page logs one warning and does not reconnect.
If the owner page itself is reloaded, its newest instance takes over: the
displaced socket is closed with `4409` (`live-bridge-displaced`) and its pending
calls fail at once with `live-app-bridge-disconnected`. `dev reload` mints a new
token, so pages from an earlier generation are refused. `dev` commands therefore
keep targeting the owner page while other pages play.

```bash
forgeax dev start --headless false --json
forgeax dev find --name Player --json
forgeax dev focus --name Player --distance 6 --json
forgeax dev camera set --position '[8,6,8]' --target '[0,1,0]' --json
forgeax dev camera set --lens '{"projection":"perspective","fov":1.0472,"near":0.1,"far":1000}' --json
forgeax dev capture --json
forgeax dev camera release --json
forgeax dev stop --json
```

Observation commands default to the current runtime. Every successful
observation returns its `revision`; pass `--revision` to require that exact
runtime on the next command. Reload or World replacement invalidates old
revisions and entity refs. `find` returns refs usable with `focus --ref` when
names are ambiguous. `focus --name` uses an exact name and never chooses the
first duplicate. `find --limit` defaults to 20 (maximum 100).

Live commands absorb self-resolving readiness states instead of failing:
a runtime being replaced after an edit or reload, a startup generation
superseded by a save during its compilation, a replaced World, or another
eval or capture still running. `--ready-timeout-ms` bounds the wait (default
120000; `0` returns the original error immediately). A result after waiting
carries `waitedMs` beside the `revision` it ran against; a failure after
waiting adds `detail.waitedMs`. A failed runtime whose inputs did not change
or cannot be read, an evaluation past its caller wait (`live-eval-continuing`),
and invalid arguments fail without waiting; a stopped owner returns
`live-not-running`. A startup superseded by newer inputs reports
`live-startup-superseded: <cause>` in status `error` until its replacement is
ready. A caller that disconnects is never admitted later. Waiting never
re-targets a pinned identity: when the runtime of a `--revision` or `--ref`
is replaced, the command returns `live-revision-stale` with the current
revision. `eval`, `camera set`, `camera release` and `focus` are retried only
when rejected before execution; observations without a pinned revision re-run
against the replacement runtime. `dev start` against an owner that is still
starting, waiting or reloading waits within the project startup budget.

`dev eval --revision <revision> --code 'return simulation.execution.report()'`
requires a revision because arbitrary code can contain old entity handles.
Canceling its wait does not stop already-running code; reload/stop destroys
its execution environment. Camera control is temporary: set/focus acquires
an observation camera, get reports `control`, and release returns control to
the game. These operations do not save scene edits.

`dev look` is the look-dev loop over the same owner page. Its route admits like
`capture` (it waits for an edited revision), waits for the startup overlay and two
fresh submissions, and captures each `--viewports` x `--cameras` view, restoring the
viewport and releasing the observation camera afterwards. Each view returns its
PNG and pixel size and nothing about the picture; a look whose frame loop submits no new
frame fails with `live-look-frame-stalled`. `--samples '[[x,y],...]'` adds, per view, the
HDR value and frontmost surface under those pixels of that view's PNG, read while the
view's camera and size are still held; there is no separate pixel command, so a sample
cannot be taken through a different camera than its picture. The owner keeps
one retained browser across reloads (each runtime page gets a fresh context, because
development modules are bound to their program session) and serves its project
children from a stable `.forgeax/generated/dev` root with a `.forgeax/dev/vite`
dependency cache, so a reload neither relaunches Chromium nor re-optimizes
dependencies.

`dev capture` returns PNG and JSON report references with absolute paths and
digests. Default artifacts live in the user's data directory and survive
stop or temporary-project deletion. `--output` selects an explicit PNG path;
relative paths resolve against the project. `--checkpoint` waits for an exact
game-provided ready marker; it is not an image label and is unnecessary for
ordinary screenshots. The frame number confirms a submission before capture,
not the exact frame represented by the PNG.
Realm-owned observation failures retain their `code`, `expected`, `hint` and
`detail` through the live bridge and capture camera check. Read those fields
before changing lifecycle state; a ready status does not turn a failed observation
into an accepted image. Ordinary capture can preserve a loading or flat image;
use `dev verify` for strict runtime acceptance.

`dev verify --revision <revision> --json` is the runtime verification gate over
that same owner. `engine.run.verify` exposes it through the ordinary ToolApi.
It requires the current execution report, a healthy World and running Engine,
at least one completed Engine frame, a subsequent submitted frame, and strict
browser capture without a visible fatal, flat canvas or console/page errors.
`--require-ui`, `--checkpoint`, `--output`, and positive `--timeout-ms` select
the existing capture conditions. A blocked observer, unfinished evaluation,
stale revision or execution replacement returns failure, never a successful
verification. The PNG and report use the existing artifact/history route;
success returns `verified: "runtime"` bound to that revision, not a persistent
approval. Reverify after reload; start a new independent run to adopt changed source.
This gate qualifies runtime health;
task-specific interaction and visual acceptance remain separate evidence.

`dev camera set` accepts `--lens` and `--exposure` as JSON objects. These are
temporary observation values; `camera release` restores the authored game
camera. The same values can be passed through `--input` from a script when a
single request needs both fields.

## Persistent operation history

Engine CLI and SDK `ToolClient.run/runPath` calls automatically retain one
receipt per invocation, even when View is absent. It contains the operation ID,
bounded arguments/result or failure, timestamps, duration and producer artifact
references. A started receipt without completion does not establish that a
process is still alive. Help and history reads do not add records; rejected CLI
syntax before invocation is not a domain operation.

```sh
forgeax engine history list --root ./game --limit 50 --json
forgeax engine history get --root ./game --id ID --json
forgeax engine history artifact read --root ./game --id ID --index 0 --json
```

`list` returns summaries and `nextCursor`; pass that cursor as `--before` to
browse older records. `get` returns one receipt. `artifact read` returns a PNG
as base64 with its digest, without executing the original command. PNGs are
checked against producer digests and retained, so overwriting/deleting an
exported image does not change history. Missing or oversized images carry
explicit unavailable reasons. Diagnostic text is bounded, credentials are
redacted and image bytes are read separately from summaries.

Records live outside project source under `~/.local/share/ForgeaX/operations`,
partitioned by canonical project root. `FORGEAX_HISTORY_DIR` overrides the
storage root. Initial records and terminal updates publish atomically without
a second index or background game. The resident Engine workspace publishes the
same read operations; frontend callers can read only their admitted project.
Optional View history consumes these facts and never replays commands.

## Bounded asset discovery

The unified asset list always returns a bounded page envelope. The default
`--limit` is 100 (maximum 256); add `--type` and an opaque numeric `--cursor`
to continue a filtered query:

```bash
forgeax asset list --type mesh --limit 20 --root ./game --json
forgeax asset list --type mesh --limit 20 --cursor 20 --root ./game --json
```

The envelope contains `items` and `page` for imported assets, or `assets`,
`sources`, and `page` for Pack authoring sources. Pack uses one cursor for both
projections; `page.total` is the longer of the filtered output and source
collections, so a source-only `pack.ts` project remains fully discoverable.
`page.nextCursor` is omitted when both projections are complete.

When a project has a generated `dist/pack-index.json`, its current Pack rows
are included as materialized outputs. Their GUID, `packageId`, `sourceKey`,
kind, source path, readiness, and producer publication are therefore visible
to the same list, inspect, and verify commands; a malformed index fails closed
instead of silently hiding outputs. Inspecting a published output GUID resolves
that output identity, while inspecting a Pack source path still returns source
metadata.

`asset verify` returns one `asset-verification-v1` report. It separates the
author source (`meta.json`, `pack.json`, or `pack.ts`) from output status and
producer state; `unproduced` and `unknown` are explicit results. The report is
bounded to 256 assets and includes its scanned source scope, so a large result
cannot silently masquerade as an empty catalog.

The default `--backend auto` prefers hardware and allows software fallback;
status reports the requested policy, actual backend, and fallback reason.
Explicit `hardware` or `software` must match the selected adapter. Stop an
existing owner before changing its browser options. Headed live windows use
the native display density; fixed-size capture keeps its declared resolution.

Use `--headless true` for unattended operation and `--workers '{}'` for automatic
Engine + Render + eligible Kernel Workers. Each worker accepts `auto`, `true`
(require), or `false` (disable), for example `--workers '{"kernels":false}'`.
The status exposes actual `workers` decisions. An omitted `--workers` uses the
project default: automatic Engine, Render and eligible Kernel Workers.

Projects that combine animation with skeletal motion select the existing App
policy with `forgeax dev start --animation '{"cadence":"fixed"}'`. The public
`startLiveDev(root, { animation: { cadence: 'fixed' } })` option follows the same
path for detached and embedded owners. DevKit forwards it to the one App-owned
animation plugin in both main and Worker placements; authored engine plugins
consume that owner rather than installing another `animationPlugin`. The
default remains Update. Production builds select the same policy with
`forgeax project build --animation '{"cadence":"fixed"}'` or
`buildCommand({ animation: { cadence: 'fixed' } })`. Build identity includes
this choice; changing it requires a new runtime, preserving the old run.

`dev reload` rereads project inputs;
Live checks author file metadata in the background and before/after operations
and reloads; it does not depend on filesystem event delivery. Commands issued
during a change wait for the new runtime, as described above. Unreadable inputs report failure
and are retried; edits during reload trigger another reload. `revision` identifies
a runtime, not an atomic disk snapshot or content digest. The scan reads author
source bodies only to discover literal documentation dependencies; unrelated
prose remains metadata-only. The interval adapts to scan cost (at least one
second), while explicit operations check immediately. Checks include path, inode, size, mtime, ctime and mode, and
follow author symlinks. Installed dependencies, `.git`, `.forgeax`,
Use explicit reload after changing installed dependencies or Engine builds.
The contract assumes ordinary local filesystem metadata; it does not guarantee
network-filesystem consistency or atomic multi-file writes. The owner PID and
endpoint remain stable; internal project/browser/bridge instances are recreated.
`dev status`
reports stopped when no owner is registered, and unreachable when an existing
owner cannot be contacted; it never silently replaces that owner.

Static deployment is an Engine-owned build product. A publishing host supplies
the project root, public URL base, and dedicated output directory; DevKit owns
the generated host, asset cooking, shader compilation, Pack index, and
`forgeax-dist.json` closure.

### Native desktop development build

The desktop target compiles the ordinary project roots to Node ESM and includes
the matching native addon, audio runtime, Packs and Shader publications. Build
or install the addon for a source checkout. A Windows x64 SDK can supply an
admitted prebuilt addon through its artifact inventory.

```sh
pnpm --filter @forgeax/engine-rhi-wgpu-native build:native
forgeax project build --root templates/game-3d --target native --out-dir dist/native
node templates/game-3d/dist/native/game.mjs
```

`--platform windows|macos|linux` and `--arch x64|arm64` select the destination
addon when staging an explicit destination, and the build requires its
artifact. This development target runs with a compatible Node installation.
Its output includes the selected addon. It uses the existing RHI
and App frame receipts, local Catalog and Bundle files, native keyboard/pointer
input, Blitz UI, Host-owned audio and local quality preferences. Click the
scene to grab the cursor when the game allows it. <kbd>Esc</kbd> and loss of
focus release the grab. Device loss runs the Renderer recovery path before
the App resumes simulation. Windows uses XInput and macOS uses the system Game
Controller extended profile. Both publish up to four controllers through
`InputSnapshot.gamepad(index)` with the standard gamepad mapping. Text controls in
Blitz receive keyboard and system IME input while focused, with the candidate
window anchored to the control. The desktop build includes the native UI font
subsets used to render Latin and Simplified Chinese text.

`GameHost.audio` exposes `listOutputDevices()`, `getOutputDevice()` and
`setOutputDevice(id)` to game settings. An empty ID selects the system default.
The Host switches its active AudioContext in place. Cooked streaming WAVs use
bounded byte ranges from the installed game, including while seeking or looping.

Game plugins use `GameHost.saves` to persist versioned JSON in named slots. Web
uses origin and project-scoped IndexedDB. Windows uses atomic files in
`%LOCALAPPDATA%/ForgeaX/<projectKey>/saves`. macOS and Linux use
`~/.local/share/ForgeaX/<projectKey>/saves`. Each game owns schema interpretation
and migration. Game 3D demonstrates checkpoint save and resume.

The build emits authored Runtime
Pack programs as Node ESM files. On a cache miss the installed player's Task
Worker generates their assets, then the project disk cache stores the outputs.
WeChat bundles ordinary Runtime Pack generators as lazy local modules and runs
them in the game realm on demand. Its target rejects an explicit
`execution: 'task-worker'` requirement.

### Windows native installer

`forgeax project package --format native` builds the native game and creates a
Windows x64 MSI with a GUI launcher, a Start Menu shortcut, Node and the Visual C++
runtime libraries. Use a Windows x64 source checkout or SDK with its matching
native addon, the .NET Framework C# compiler and WiX 5 or later on PATH. Supply the extracted
official Windows x64 Node distribution, including its LICENSE, and the
`x64/Microsoft.VC143.CRT` redistributable directory from the Visual Studio toolchain.

```powershell
forgeax project package --format native --platform windows --arch x64 --publisher "Studio" --version 1.0.0 --node-dist $NodeDist --vc-runtime $VcRuntime --output release/Game.msi
```

The publisher, project ID and `--channel` identify an installation family. Keep them
stable and increase the three-part version for a major upgrade. The channel defaults
to `stable` and the version defaults to the project's package version. Launch logs
are written under `%LOCALAPPDATA%/ForgeaX/<installDirectory>/logs`.

To sign both the launcher and installer, add `--sign-thumbprint` and
`--timestamp-url` and put Windows SDK SignTool on PATH. The signer is selected from
`CurrentUser/My` unless `--sign-store machine` selects `LocalMachine/My`. The CLI
validates the MSI and verifies the timestamped signatures before publishing. The JSON
receipt identifies the resulting MSI by SHA-256 and includes its product and upgrade codes.

### macOS native disk image

On Apple Silicon, `forgeax project package --format native --platform macos`
builds a relocatable `.app` inside a DMG. The app carries Node, the Metal and
CoreAudio addons, and the game's sealed assets. Install the Apple command line
tools and supply the extracted official macOS arm64 Node distribution. Keep the
bundle ID stable across upgrades. Use a separate bundle ID for a release channel
that players should be able to install alongside the stable app.

```sh
forgeax project package --format native --platform macos --arch arm64 \
  --bundle-id com.example.game --version 1.0.0 --node-dist "$NodeDist" \
  --output release/Game.dmg
```

The default produces an ad hoc signed DMG for local testing. The launcher writes
logs to `~/Library/Logs/ForgeaX/<bundle-id>/launcher.log`.
For public distribution, pass a Developer ID Application identity available in
the signing keychain with `--sign-identity`. Add `--notary-keychain-profile` with
a configured `notarytool` profile to submit the DMG, staple its ticket and verify
it before publication. The JSON receipt records the signature type, notarization
status, deployment target and final SHA-256.

### Installed desktop acceptance

The native build resolves the destination's device profile before bundling.
Use a browser-specific profile for browser Workers or WebGL2 when the same
project targets the native desktop Host. Unsupported settings fail with
`configuration-domain-unavailable` and the setting path. The launch log reports
the selected profile, Renderer backend, native adapter and graphics API, Ray
Query capability, and the Renderer-reported diffuse GI traversal and fallback
when the game uses that feature.

> [!IMPORTANT]
> Run installed acceptance manually on a Windows x64 or Apple Silicon macOS
> test account. CI exercises the platform-independent checks on Linux.

1. Build two increasing versions of Game 3D with the same MSI upgrade family
   or macOS bundle ID. Capture each `forgeax project package --format native
   … --json` receipt to a separate file.
2. Install the baseline MSI or copy the `.app` from the baseline DMG to a
   writable installation location. Launch the installed app, move away from
   spawn, select **Save checkpoint**, observe **Checkpoint saved**, then quit.
3. Record baseline evidence using the corresponding launcher log.
4. Upgrade the same installation with the second MSI or replace the installed
   macOS app. Launch it, observe **Checkpoint restored** and the saved position,
   then quit. Record upgrade evidence with the baseline JSON and new log.

| Target | Launcher log |
| --- | --- |
| Windows x64 | `%LOCALAPPDATA%/ForgeaX/<installDirectory>/logs/` contains one file per launch |
| Apple Silicon | `~/Library/Logs/ForgeaX/<bundle-id>/launcher.log` contains successive launches |

Run the evidence tool with Node on the target. [Evidence tool](../../scripts/forgeax/accept-installed-desktop.mjs)

```sh
node accept-installed-desktop.mjs --receipt v1-package.json --artifact v1.dmg \
  --log launcher.log --observed saved --output baseline.json
node accept-installed-desktop.mjs --receipt v2-package.json --artifact v2.dmg \
  --log launcher.log --observed restored --baseline baseline.json --output upgrade.json
```

On Windows, substitute each MSI and its individual launch log. The tool
correlates the installer digest and sealed game manifest with the installed
launch's 60 completed frames and compares checkpoint bytes across versions.
`--observed` records the HUD observation. Add `--controller`, `--ime` or
`--audio` only after observing, respectively, a physical controller across a
disconnect and reconnect, system composition and candidate selection in a
focused text field, or continued sound after switching an output device during
play. Device observations omitted from the invocation remain unverified.
Use a package with a text field for the IME observation.

For a public macOS release, use Developer ID signing and notarization, then
repeat first launch with the downloaded package through Gatekeeper.

### WeChat mini-game

`forgeax project build --target wechat --appid wx…` selects the native WeChat
Host while retaining the same `forge.json` engine/frontend roots, producer
inventory, cooked assets and shader variants. The output opens directly as a
mini-game project in WeChat Developer Tools. Its main package loads one `payload`
subpackage; that package owns all CommonJS chunks and losslessly Brotli-compressed
resources. It reuses Player Asset Bundles with identity-encoded entries and plain
documents (`prepareDist` options `compressEntries: false` and
`compressDocuments: false`), then applies Brotli across each whole file. The Host
uses `WXWebAssembly` and package filesystem decompression, and
the build rejects an actual deployment larger than 4 MiB main / 20 MiB total.
The total budget follows the official preview service's observed 20 MB limit;
the broader code-package documentation does not establish preview admission.
It requires the platform's `readCompressedFile` support.
The WeChat bundle uses Vite's `chrome70` syntax capabilities, preserving native
BigInt while lowering optional chains, nullish coalescing, logical assignment and
class fields. This setting makes no claim about the device's browser version.
The generated common project config disables `es6`, `enhance` and `minified`:
Vite owns syntax lowering and minification, including native glue. Official
compilation and real native startup remain separate admission checks.

The WeChat Host defaults the scene's shorter render axis to at most 720 pixels,
preserving aspect ratio and never enlarging a smaller native viewport. Canvas,
screen UI and input stay native. This is a fixed target quality profile, not
frame-time-driven resolution adjustment. The build-plugin option
`wechat: { maxRenderShortSide: 0 }` selects native scene resolution; another
unsigned pixel value selects a different fixed budget. DevKit forwards this to
`RendererOptions.maxRenderShortSide`; it does not rewrite scene Packs or camera
components. Browser/desktop Hosts do not consume the WeChat option. Authored
CameraViews keep the stricter positive cap and explicit RenderTargets keep their
descriptor dimensions. See the [Renderer resolution contract](../render/README.md#multi-camera-viewports-and-composition).
The same Vite package resolution selects native glue, WASM and provenance, so
`project engine use-local` keeps each native publication together even when the
consumer still has an older SDK installed.
`forgeax-dist.json` declares `target: "wechat"` and the physical compressed
Pack/shader artifact URLs, so ordinary `verifyDist` checks the native entry,
configuration and complete published bytes. HTTP preview accepts browser output;
WeChat output opens in the official Developer Tools.
The generated Host installs App's shared canvas-aspect policy. Native display
changes update the drawing buffer, and the next World `Update` synchronizes
ordinary perspective cameras whose `autoAspect` is enabled before rendering.

This target currently assembles the main game realm. It does not emit WeChat
Worker/Worker V2 or open-data-domain entries, native audio/network adapters, or a
remote download/persistent-cache service. See the [platform execution scope](../platform-wechat/README.md#execution-scope).
Ordinary simulator acceptance and Android/iOS device acceptance remain separate.

Standalone browser entries assemble the ordinary FrontendPlatform without
whole-document navigation. Development workspaces select their own document
navigation when opening or recovering an Editor target; Play still loads its
Engine-created URL through the host-owned iframe. These are host assembly
choices, not game PluginAsset configuration or View-specific game code. The SDK
Project consumer checks emitted JavaScript for both the empty and game-3d
production builds, including the custom deployment-base build, so unused host
navigation cannot silently re-enter ordinary game output.

The shared startup document and game UI render through Blitz into the existing
Renderer submission. App starts before asynchronous scene activation; activation
errors keep the startup UI and its first failure. After entry, the shared startup
surface accepts only an App execution report with a terminal `fault`; recoverable
App errors leave the game running. The first terminal cause survives cleanup,
input is disabled, and Reload retires the current startup lifecycle once.
Native input transport failures, including a rejected keyboard request, keep the
scene and field value available for retry and log their structured cause.
Before Host assembly, native startup inspection includes `packageLoad` from the
actual `LoadSubpackageTask`: progress availability, event count/time, percentage
and written/expected bytes. Invalid fields and observer failures remain explicit;
late progress after the loading phase cannot mutate the retained facts. This
observes the existing native task and changes no download, timeout or retry policy.
Earlier initialization failures retire partial resources. With default failure
presentation they show a native modal with the most specific available cause
message, bounded to 160 characters, followed by Reload/reopen guidance. Custom
or disabled failure presentation suppresses that modal, including subpackage
transport failures.
Complete structured causes and cleanup failures remain JSON-safe in the current
`__forgeaxGameInspection.error`; the original error is also logged. Both Reload
controls use the same serialized Host replacement, retaining the first display
Canvas and immutable UI/wgpu WASM host leases. UI initialization remains
cancelable; a live document retires after its startup/game/input consumers, and
late canceled initialization cannot reactivate the Host. Native WASM finalization
failures remain terminal in that realm and require closing and reopening the game;
Reload preserves their original cause instead of replacing it with a lease error.

The native Host's same inspection owner exposes `plugins()` from its actual
Cordis registry through `inspectPluginFiber`: at most 128 Fiber identities,
states, asset origins and missing services, with explicit truncation. This is an
on-demand read of existing owners; it adds no plugin lifecycle or event ledger.
Correlate a loading Fiber with the startup diagnostic's pending package reads
before assigning a failure to Scene, assets or rendering.

The same ordinary inspection entry offers `__forgeaxGameInspection.ui(request)`
through the [UI-owned live inspection contract](../ui/README.md). It reads the
actual browser DOM or current Blitz document, including open shadows, passive
form values/validity, computed styles, rectangles, scroll, focus and point hits.
Mounted assets retain their GUID and author-relative source path in the result.
Requests and output are bounded with explicit truncation; a pending, retired or
replaced native document returns `inspection-failed`. No new tool transport or
UI registry is created. These observations complement real screenshots and do
not stand in for Renderer submission or completed frames.

Generated browser/desktop Hosts expose an asynchronous, no-argument
`__forgeaxGameInspection.inspectRenderer()` for public Play pages and other
diagnostic consumers. It returns a detached Renderer inspection Result with
exactly `state`, `frame`, `capabilities` and `deviceInfo`; it exposes no App,
World, native handle or arbitrary eval input. A local Renderer is read directly;
an independent Render Worker uses App's existing fixed inspection request.

```js
const result = await page.evaluate(() =>
  globalThis.__forgeaxGameInspection.inspectRenderer(),
);
```

The current inspection instance, App and page lifetime are checked before and
after the read. Retired or replaced owners, unavailable renderers and failed
reads or cloning return `app-renderer-inspection-unavailable` with its canonical
reason. Unknown device facts remain unknown. The existing synchronous
`renderer()` execution summary keeps its behavior; the asynchronous read creates
no adapter, device, frame or capture and does not change worker selection.

The native program
table admits packaged `.program.mjs` source with runtime parameters against the
normal RuntimePack identities. It does not compile new JavaScript in the player.

`forgeax project build --target tauri` embeds the ordinary browser distribution
under `web/` and generates the desktop/mobile project under `src-tauri/`. It keeps the
browser platform and WebView GPU backend. The native window waits for the existing
frontend Host to dispose before closing; its smoke reads App's actual completed
frame count. The distribution manifest verifies the WebView entry, native
configuration and the complete resource closure.

Use `forgeax project package --format tauri --platform windows|macos|linux|android|ios`
to build native installers into a new `release/<id>-tauri-<platform>/artifacts/` directory.
`--output` selects a new directory; existing output is preserved. `--prepare-only` exports
the sealed WebView project for another host without invoking npm, Rust or native tools.
Native packaging installs the pinned Tauri CLI in temporary project storage, preserves
Cargo.lock and removes compiler caches. The command reports `prepared` or `built`, with
runtime acceptance explicitly `not-run`. Tauri-only flags reject other formats.

| Platform | Generated script | Packages | Required build environment |
|:--|:--|:--|:--|
| Windows | `pnpm build:windows` | NSIS EXE, MSI | Windows/MSVC/WebView2 |
| macOS | `pnpm build:macos` | APP, DMG | macOS/Xcode |
| Linux | `pnpm build:linux` | AppImage, DEB, RPM | Linux/WebKitGTK 4.1 |
| Android | `pnpm build:android` | APK, AAB | JDK 17+, Android SDK/NDK |
| iOS | `pnpm build:ios` | IPA | macOS/Xcode/XcodeGen, signing/provisioning |

Packaging automates the web closure, native project generation, native-builder
invocation and artifact collection. System toolchains, account login, signing
identities and physical-device confirmations remain platform preparation. Agent
assistance with that setup, app installation or desktop shortcuts is separate
from the exporter. The generated README includes the platform responsibility
matrix and distinguishes local developer testing from ordinary app installation.

Android USB/ADB testing needs USB debugging and device authorization; ordinary
APK installation follows the device's installer and verification policy instead.
iOS development testing needs an Apple team/provisioning and phone Developer Mode;
App Store/TestFlight users do not need those developer settings. A free Personal
Team supports personal-device tests, with seven-day provisioning, rather than
store distribution. Read the platform setup and delivery guide
for the engine/toolchain/human boundary and acceptance steps.

Windows and Android reserve an OS-assigned IPv4 loopback port for Tauri's embedded
assets so nested Workers reach a real HTTP listener. Windows uses that listener
for the page too. Android uses `forgeax.localhost:<port>` with a registered native
protocol for the document;
this preserves one Tauri initialization while nested Workers reach the real
loopback listener. The native protocol validates the bound port and reads the
URI path independently of that port. The native Host
keeps the listener for its process lifetime and scopes IPC to the `main` WebView
and that exact origin. Android permits cleartext only for the loopback address/domain;
its native library is linked for 16 KB memory pages. Windows MSI localization
keeps Unicode application names. Generated application versions start at `0.0.1`.

Mobile projects share `src/lib.rs` with the desktop executable and expose Tauri's
mobile entry point. Mobile scripts initialize their target once; extra arguments
are forwarded to the pinned Tauri CLI. Run mobile builds through the generated
package-manager scripts so IDE callbacks retain their CLI entry. Set
`JAVA_HOME`, `ANDROID_HOME`, `NDK_HOME`
for Android; configure a Gradle release keystore for signed Android distribution.
iOS uses `APPLE_DEVELOPMENT_TEAM` and Xcode provisioning. Signing material stays
outside generated source. Desktop cross-host builds fail with the prepare-only
recovery. See [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) and
[distribution](https://v2.tauri.app/distribute/) for target toolchains and signing.

Run `pnpm install && pnpm build` in that generated output on the target desktop.
`pnpm smoke` launches the packaged macOS `.app`; other operating systems require
the actual installed executable in `FORGEAX_TAURI_EXECUTABLE` and separate
qualification. The smoke waits for the startup overlay to leave, then observes
60 additional completed frames, records command-permission rejection, and waits
for Host disposal before exit. A locked or hidden desktop is not a visual pass.
The native bridge is scoped to the packaged `main` WebView and has only three
application commands for close and opt-in evidence. No filesystem or shell
plugin is enabled. Runtime UiAsset styles use the declared inline-style policy;
only Tauri's automatic `style-src` nonce injection is disabled, so a nonce on the
static startup document cannot reject dynamically mounted component CSS. Fetch
also admits local `data:` resources, including bundled wgpu provenance metadata;
script, font, IPC and network-origin restrictions retain their declared policy.
Declared runtime `*.program.mjs` sources enter the same static module publication
used by WeChat. Both Host and Engine Worker load their packaged module graph with
the recorded source and import identities; Tauri does not require an HTTP
ServiceWorker to execute the ordinary vase generator. Unpublished source remains
an explicit program-admission failure.
This target does not assemble a native JavaScript runtime with
the TypeScript World/Renderer and a Rust presentation Surface. The contributor-only
[Tauri native host fixture](scripts/fixtures/tauri-native-host/README.md) validates
that composition separately on Linux: Node's ordinary TypeScript World/Renderer,
the existing native RHI Surface, Tauri's event loop and an HTML/CSS WebView in one
top-level window. It is not the generated `--target tauri` distribution.

## Generated asset host

DevKit derives one producer composition for `dev` and `build`. The generated
host uses `pluginPack` with the project's asset roots and producer registrations;
serve mode fixes each catalog with `watch: false`. DevKit compiles and validates
a candidate session before replacing the server and reloading the page. Failed
candidates leave the running session intact; old lazy module requests refuse
changed source bytes. `runtimeBinding` identifies the asset scope, while plugin
`sessionGeneration` identifies the whole executable session.

Each workspace preview or Play session builds a fresh source snapshot, rereading
and digesting every Pack closure. The workspace provider owns one bounded
Scriptable Pack metadata cache for its lifetime, so an unchanged closure skips
its metadata Worker in the next session; the provider clears it on disposal.

Bootstrap scans retain metadata and captured source bytes; a bounded pool
acquires each source or instance only while it builds its plugin definitions.
Blocked cooked reads remain deferred to ordinary production. See [Pack worker
ownership](../pack/README.md) for source evidence and lease cleanup.

| Fact | DevKit rule |
|:--|:--|
| `producerReadiness` | Keep producer capability explicit; a missing importer or cooker is a structured failure. |
| `sourceKey` | Preserve producer semantic output identity; never replace it with source position or a cache path. |
| Catalog | Read the projection and its lifecycle/diagnostics; do not write Pack, Meta, or DDC from the generated host. |
| LKG | Treat `lastKnownGood` as read-only evidence while repairing the producer, then retry the same GUID. |

The authority map and executable audit are [`schemas/asset-authority.schema.json`](../../schemas/asset-authority.schema.json) and [`check-asset-authority-audit.mjs`](../../scripts/forgeax/check-asset-authority-audit.mjs). A failed command should expose its structured `code`, `expected`, `hint`, and `detail` so the named producer can be repaired without guessing from messages.

Procedural plugin Packs declare `plugins: true`; ordinary resource Packs omit it and are not executed during plugin discovery. Direct JSON plugin definitions keep their existing representation.

Plugin definitions are Pack outputs with `kind: 'plugin'`, a module/export locator, and serializable configuration. `forge.json.roots` selects one asset per realm: Node `host`, browser `frontend`, World `engine`, and isolated `build`. DevKit compiles literal program tables and `plugin-program-inventory.json`; it never discovers runtime modules by scanning installed packages.

Custom Vite hosts use `executionWorkerEntries()` once per host alongside
`pluginRuntimeProjection()` and their `pluginProgramsBuild(...)` contributions,
all from `@forgeax/engine/devkit/plugin-build`. The Vite root owns Engine module
identity and program imports; each contribution's `projectRoot` owns its content
sources and inventory. A host may serve several content projects without adding
an Engine umbrella dependency to every content package.

A standalone host with a reloadable Vite config file prepares fresh plugin
instances before retiring its accepted executable session when an authored
source changes. A failed candidate keeps that session and its frozen bytes.
Inline configurations retain their frozen session; their caller owns replacement
with a freshly prepared configuration. Generated DevKit hosts use the project
session owner above rather than a second automatic restart path. Failed candidate preparation
closes its native Vite server before returning the original failure, while the
accepted server and its frozen executable bytes remain available.

`executionWorkerEntries()` keeps emitted Workers in that shared graph and disables
module preloading for build output. In a DOM realm, Vite still owns lazy CSS loading,
relative URLs, CSP nonces and preload-error events. Without a document, lazy imports
retain native results and original rejections without entering that Window handler;
custom hosts need no separate preload override. Declared Runtime Pack imports admit
the complete delivered Engine code identity during Vite startup, before its HTTP
listener accepts page requests. A Worker-only host declares
`executionWorkerEntries([])` and prepares that identity only if it requests the
Runtime Pack import table.

`preparePackProgramSource` and `prepareRuntimePackProgram` also belong to
`@forgeax/engine/devkit/plugin-build`. The latter preserves authored TypeScript
beside its executable program closure. Import this focused build entry when
preparing programs; the DevKit root assembles CLI and workspace services and
does not export these preparation functions.

Emitted JavaScript uses a module lexer for literal import/re-export edges;
large generated shader payloads do not require a full TypeScript syntax tree.
No-substitution template imports retain their decoded literal semantics.
Program relocation and Engine dependency isolation inspect the same edges,
while authoring-source validation remains a separate TypeScript operation.

A build root is a native Plugin installed in an isolated Node process. It registers `ctx.nativeCookers` and `ctx.importers` through effects. Original producer functions remain in that process; typed IPC carries requests and bytes. Import `@forgeax/engine/devkit/plugin-build` for the build Context type augmentation. Duplicate keys, blocked bootstrap content reads, startup failures and cleanup residuals reject preparation. Each IPC operation has a deadline that terminates the build process when exceeded (default 60 s); a cooker that declares `timeoutMs` gets that bound for its own cooks instead, so a long native build (a modeling rig job) can run longer without raising every other operation's deadline. A cooker that declares `concurrency: 'parallel'` keeps that declaration across the process boundary: its cooks overlap in the build process (other operations stay in arrival order), and the Pack build may then admit several Packs at once.

The private build protocol sends explicit V8 Serializer bytes through Node IPC.
Requests, importer callbacks and results preserve ArrayBuffer identity, shared
views, offsets and extents in both directions. Advanced IPC by itself rehomes
views into message storage; those incidental layouts must not enter cooked
product or SDK byte identity. Process isolation and operation deadlines remain
owned by the existing build session.

Build roots provide `ctx.devkitAppOptions.configuration` as data through a
configuration plugin. The build root must finish before DevKit validates and
serializes that definition into the generated Host. Runtime does not load a
configuration plugin before it knows how to construct the engine; the existing
`roots.build`, plugin Pack and Context provider remain the project entry.

Use [App engine configuration](../app/README.md#engine-configuration) for domain
settings, device inheritance and quality groups. Worker and local Hosts pass the
resolved profile into the Renderer constructor. Generated bootstrap modules no
longer configure its profile after construction; replacement Render Workers use
the most recently accepted startup plan. Native WeChat resolves the same model
before World and graphics construction.

Legacy `dynamicGeometryMeshBudgetBytes`, `textureMipSkip`, `assetBudgetBytes`,
`standardProfile`, `time`, canvas and pipeline-capacity declarations are converted
once into configuration inputs by the generated Host. They cannot accompany an
explicit `configuration`. Pipeline libraries, feature factories, UI and loading
labels remain separate build/binding inputs. Explicit supported URL diagnostics
are composed into their configuration domains before startup. Accepted input
bytes still participate in the existing generated build identity.

```ts
import type { DevKitAppOptions } from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';
export default {
  provide: ['devkitAppOptions'],
  apply(ctx, config) { ctx.provide('devkitAppOptions', config); },
} satisfies Plugin.Object<DevKitAppOptions>;
// Pack payload.config: {
//   dynamicGeometryMeshBudgetBytes: 256 * 1024 * 1024,
//   time: { fixedDeltaSeconds: 1 / 20, maxStepsPerUpdate: 2, maxDeltaSeconds: 3 * (1 / 20) },
// }
```

A build root may likewise provide `ctx.devkitDelivery` (`DevKitDeliveryOptions`), the only
input to [player Asset Bundles](#player-asset-bundles). It accepts only `bundles`: Bundle
names mapped to non-empty lists of project-relative source path prefixes. Browser builds
record the accepted value as `forgeax-delivery.json` in `dist/`; packaging consumes it and
never ships it.

Native external program identity hashes every package file and its declared
runtime dependency and peer graph. Its ordered byte traversal uses synchronous
Node filesystem reads during preparation, avoiding one asynchronous filesystem
round trip per file. No persistent identity cache or file exclusion replaces
fresh byte verification; nested resources and type-only ESM directories remain
part of the owning package identity.

Source-only plugin discovery evaluates at most four Pack declarations at once,
each through its own single-task Worker and the captured source snapshot. A batch
settles every started task before validating and committing outputs in original
source order, so completion order cannot change duplicate GUID or failure ownership.
Caller-retained definitions and parameterized instances remain serial. This changes
neither tool-extension discovery nor source fences, runtime readiness or startup bounds.

```ts
import type {} from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';
import { volumeCooker } from 'project-volume-tools';
export default {
  inject: ['nativeCookers'],
  apply(ctx) { ctx.effect(() => ctx.nativeCookers!.register(volumeCooker)); },
} satisfies Plugin;
```

> [!IMPORTANT]
> forge.json `assetLibraries` mounts read-only asset directories from installed
> packages (for example `@forgeax/engine/content`). DevKit resolves each
> specifier to its package's `forgeax.library.assetRoot` (Engine facades follow
> the project's Engine binding or installed `@forgeax/engine` closure), scans and
> cooks it with the project roots, and gives its sources the Catalog identity
> `<specifier>/<path>`. Unresolvable entries fail with
> `project-asset-library-unresolved`; packages without a valid asset root fail with
> `project-asset-library-invalid`. Authoring writes stay inside project roots.

```bash
forgeax project build --root ./games/my-game \
  --base /games/my-game/ \
  --out-dir ./website-staging/games/my-game \
  --json
```

`--out-dir` resolves relative to the game project root unless it is absolute.
The selected directory is a derived build root and is emptied before writing.
`forgeax project preview` continues to verify and serve the default `dist/` directory.

Add `--sourcemap hidden` to emit source maps for the same production page, Engine
and Render Worker bundles. Maps are included in the ordinary distribution manifest;
the JavaScript contains no source-map request comment. Retain that distribution and
its bound Engine build when attributing a CPU profile to source locations.

### Runtime Pack capability

`preparePackProgramSource()` and `prepareRuntimePackProgram()` are build-only
preparation APIs from `@forgeax/engine/devkit/plugin-build`. Custom hosts use this
focused entry to prepare JS or TS program sources before admitting their runtime
projection. The DevKit root owns backend and CLI orchestration.

Generated main, frontend and Engine Worker providers expose their own
`runtimePacks` Cordis service. Game code injects it and calls its producer to
admit content, generate parameter instances, save snapshots or restore them.
Frontend's five-action reader consumes that provider's combined Catalog and
fetcher. The frontend and Engine producers remain independent.

Published browser projects load a shipped Runtime Pack generator from its
build's module graph when the module bytes, selected entry and declared Engine
bindings match. Generation and publication still run on demand. Programs
admitted from new source use the browser Pack Service Worker. A Task Worker
that began loading before that service worker took control can request a claim
before it first imports a dynamically published module.

An embedded frontend may lend `FrontendPlatform.createPackProgramHost`, typed by
DevKit's `PackProgramHostFactory` augmentation. Generated document providers use
that native host before browser ServiceWorker delivery and pass lazy imports from
the same Engine module graph. The frontend owns its namespace and module leases;
Pack still verifies source and import identity. Host itself has no Pack dependency.
This document capability is not an Engine Worker transport or permission to
weaken iframe isolation.

`producer.inspect().imports` is the discoverable module identity contract;
DevKit combines the default roster in `src/build/pack-program-imports.ts` with
Engine capabilities discovered in the actual build graph. A delivered module
does not imply that its Cordis services are installed.

Plugin delivery retains pure tool contracts and lowers their executor references
into the same program table as plugin exports. Plugin and tool exports from
`*.pack.ts` share the existing runtime projection; the authoring expression is
removed once. Each selected plugin has a target-filtered contract, including an
explicit empty contract when it declares no tools. Native `registerAssetTools`
owns activation and lazy execution; program-table construction evaluates neither
plugin implementations nor tool executors.

The generated bootstrap exposes exact public Engine module locators, including
production facade chunks, without eagerly importing them. Retained-program
offline evidence requires the executing realm's Engine modules to be already
loaded or otherwise available offline; the binding table alone does not provide
their bytes. It does not load new Pack implementations or install their plugins.
In development, the selected native module files are explicitly admitted to
Vite's file serving boundary, including installed packages outside the project.
Their module URLs use file URL pathnames so Windows drive letters and encoded
path characters retain the same native file identity. Vite session queries stay
in the URL query rather than becoming part of the native filename.
This does not grant access to their unreferenced sibling files or directories.

| Environment | New native JS module delivery |
|:--|:--|
| Main/frontend over HTTP(S) | Prepare the application Service Worker on first explicit program load; publish native ESM through CacheStorage. |
| Engine Worker | First new-program load requests bounded preparation from its page over a DevKit-owned BroadcastChannel for that App. Existing native graphs need no request. Worker publishes its own modules. |
| `file://`, missing browser capability or failed preparation | Ordinary assets and delivered programs retain their existing routes. New native runtime programs report a structured loading failure. |

The delivery worker only intercepts its program URL namespace. An existing
application Service Worker requires Host integration; it is never silently
replaced. Program data URLs are not a fallback for failed browser delivery.
DevKit-owned live and capture browsers permit Service Workers in their fresh
contexts, so HTTP projects use this same native delivery route. Closing the
browser releases its context and derived caches; launch profiles do not change
the project's module delivery capabilities.
The private delivery channel leaves the game's borrowed MessagePort queue untouched.
Its name travels through existing bootstrap data; each World owns its pending
request, rejects stale replies, and releases its listener on disposal. Missing
channel support or preparation failure affects new-program loading, not static startup.
Saved source snapshots remain the persistence authority; CacheStorage contains
reconstructible module files. Execution after a content-channel disconnect does
not prove that the entire application can cold-start offline. Single-HTML export
keeps its existing zero-external-request contract.

Workspace publishes the same project-level `engine.runtime-pack.*` tools through
its existing Host ToolApi, authorization hook and command/result transport.
`prepare` invokes the Node program producer (including real TS conversion);
the remaining operations execute on the actual project App even before its first
preview frame. `engine.run.eval` remains unavailable to frontend callers.
See [App's runtime Pack contract](../app/README.md#runtime-pack-assembly) for
target identity, connection-owned native installations and cancellation evidence.
Snapshots return portable source data; the caller chooses a persistence medium.
Independent resource previews read the project App's combined Catalog through
its existing package transport. Preview disposal preserves the parent producer,
and its Registry can observe newly generated versions without owning production.

Borrowed Host project closure waits for the old page's Workspace-scope cleanup
response before unregistering its result service. A surviving old page retains
its game App and Pack definitions, while its closed Workspace refuses new content
operations. Known cleanup failures remain failures of project closure. A lost
connection retires with explicit `cleanup: 'unconfirmed'` evidence on the old
handle and tool result, retaining the existing exact lost-target recovery path.
An execution failure while the browser remains connected still uses the cleanup
command; failed World readiness does not suppress native disposal.

### Production Worker selection

Projects declare placement through native build-root
`devkitAppOptions.execution.workers`, using App's existing Engine/Render/Kernel
policies. Omission preserves automatic capability selection. Explicit
`FORGEAX_EXECUTION_WORKERS` keys override the authored defaults; an empty object
leaves them unchanged. Packaging derives disabled-Worker pruning and local
bootstrap publication from this same effective policy. No environment variable
is required to package a project with its authored placement.

The generated page resolves the bundler's shader manifest URL against
`document.baseURI` before Worker transfer. Root, relative, deployment-prefix and
absolute CDN bases retain the same resource identity in Engine and Render Workers.
Pack indexes already use that page base; bootstrap modules use the generated
module's `import.meta.url`. Host-only import transports stay on the page.

```bash
FORGEAX_EXECUTION_WORKERS='{"engine":"auto","render":"auto","kernels":"auto"}' \
  forgeax project build --root ./games/my-game --json

FORGEAX_EXECUTION_WORKERS='{"kernels":false}' \
  forgeax project package --root ./games/my-game \
  --format web-zip --output release/my-game-web.zip --json

FORGEAX_EXECUTION_WORKERS='{"render":false}' \
  forgeax project package --root ./games/my-game \
  --format single-html --output release/my-game-offline.html --json
```

Source gameplay plugins can inject `world`, `assets` and `executionBootstrapHost`.
Ordinary generated games include the native VFX feature in each execution realm.
Its source plugin attaches and detaches the existing VFX runtime with the World;
the declared child feature consumes the same ordered publications. Its explicit
simulation camera is the first selected display view already extracted by Render,
so camera selection and matrices retain their renderer owner. Empty effects emit
no GPU work and do not require compute capabilities. Authors load cooked effect
GUIDs and spawn `ParticleEffectPlayer` without editing generated bootstrap files.
Generated page and Worker entries share an SSR generation identity derived from
the existing plugin source-input fence, including authored WGSL. `sourceHead`
is the `project:<id>` namespace, not a Git HEAD. `sourceTree` hashes sorted
relative paths and captured content revisions. `lockSha256` hashes the fenced
root package manifest and available pnpm/Bun/npm locks; `buildSha256` hashes those
inputs plus roots, command, base, bootstrap kind and session generation. These
are generation input bindings, not a final bundle digest or certification of
the entire installed Engine source/runtime. Normal compilation retains the
same fence and rejects changed or newly added inputs before publication.
Independent rendering places `renderer` in the child realm; a source plugin that
requires it must be migrated to the bootstrap's renderer configuration/feature
boundary, or explicitly co-located with `render: false`. DOM UI remains Host-owned.
Select browser UI through `roots.frontend`, World logic through `roots.engine`,
and resident Node services through `roots.host`; definitions themselves carry no realm.
Browser and Engine contexts receive their own `gameHost` and asset reader. Browser
plugins receive App controls, the live canvas and `uiRoot`; Engine plugins receive
World/assets and explicit scene-owner bindings. UI loads its UiAsset without creating
another World. Resource preview and bound workspaces retain their explicit assembly.
Both generated game realms can read `gameHost.drawingBufferSize()` for gameplay
input coordinates. App supplies the Engine extent from its accepted frame, so
touch controls work when a separate Render Worker owns the canvas.
The presentation Host's `controlMode` starts from the browser's coarse-pointer
fact, follows actual touch/mouse/pen input across the game and UI, and gives
pointer lock priority. Its observers share the Host lifecycle. The `game-3d`
template uses this observation to switch its authored mobile controls without
changing the Engine input acquisition or simulation owners.
Ordinary generated games also receive an instance-local `gameHost.port` in both
frontend and Engine plugins. DevKit supplies the Engine end through App's existing
`execution.bootstrapPort`; each realm borrows its own end of the same channel.
Use `addEventListener('message', listener)` and `port.start()`, and remove the listener
through `ctx.effect()`. The game owns message schemas, request/state handling and
reconnection after a World rebuild. DevKit closes the frontend end; App closes
the Engine end on disposal. DevKit also closes its original Engine handle if
startup fails before App accepts it. Plugins must not close borrowed ports.
The channel works with local execution and Engine Workers, in development and
shipped builds. Resource/editor hosts may omit the port.

The DevKit development and dist-preview servers provide COOP/COEP isolation and
`Cross-Origin-Resource-Policy: cross-origin` so another isolated Engine document
can embed their output across ports. An embedding owner that needs isolation
inside its iframe also grants `allow="cross-origin-isolated"`. Production hosting
must supply the corresponding headers; without isolation, auto preserves Render
Worker and executes numeric kernels inline. `project play --release --headers none`
serves the built release without these headers, to check that non-isolated path
as a plain static host would serve it.

The generated host writes the internal
`.forgeax/generated/execution-bootstrap.ts`; authors do not edit or maintain
that file or its emitted name. Production builds emit the App Worker runtimes
and bootstrap in one shared module graph, preserving component identity and
module state when a Worker loads project plugins. Dynamic imports omit the
DOM-only module preloader. Development serving excludes the umbrella and its
Engine dependencies from Vite prebundling, deriving that roster from the installed
umbrella manifest so native Worker imports and project imports retain the same
component tokens and Scene state. The App package dependency closure supplies
native scan entries, allowing Vite to discover nested third-party dependencies
before target activation instead of later reloading the live page. Independent
runs may snapshot dependencies
outside the project. The snapshot copies the complete resolved published payload,
including dirty inputs, before admitting a run. Declared npm bundle payloads retain
their published `node_modules` layout, so internal modules can resolve native leaves
provided by their package root. Bundled packages still traverse external dependency
and peer edges; source-project `node_modules` remains excluded from the author tree.
Two closure scans and per-file
metadata checks reject concurrent input changes. Small files use bounded 64 KiB
buffers and larger payloads stream without changing content versions, readonly
permissions, dependency links or cancellation cleanup. A ready independent run reloads its App realm and bridge on the live server for those same sealed inputs. A failed run rebuilds the server on reload. Serving admits the resolved App output directory for its
Worker constructor URLs while preserving the surrounding filesystem boundary.
The bootstrap entry is
`dist/assets/execution-bootstrap-<content-hash>.js`. The build links the generated
source URL to that emitted chunk before finalizing hashes, so the page and its
bootstrap reference the same closure, including shared Engine modules. Runtime
dependency changes update this URL even when the authored SSR identity is unchanged;
the SSR input digest is not a bundle cache key. Development serves the source URL.
`web-zip` includes that module
and all of its discovered dependencies in the verified archive. `single-html`
embeds the same generated page, module, Worker, WASM, Pack, shader, media, and
font closure in the candidate HTML. Follow the normal `forgeax project preview`
path for a built directory, upload a Web ZIP to an HTTPS static host, or open
the exact single-HTML candidate through the release browser profile.

`forgeax project new` takes an absent or empty target outside the Engine
installation. Select `game-3d` for a third-person starting point or `empty` for a
minimal project. The generated project records the exact Engine version. Its
`onboarding.read` points to the project's `AGENTS.md` and Engine authoring skill.

```bash
npm install -g @forgeax/engine
forgeax project new my-game --template game-3d
```

If the command reports `sdk-context-missing`, select an Engine version that
includes project templates and retry. Use `forgeax project init` for an existing
project.

> [!IMPORTANT]
> `game-3d` is a runnable, contentful third-person reference, not an empty 3D scene. It copies
> authored scene content, visible objects and static collision examples, character/material/animation packs,
> and UI into the new project; those choices affect the initial picture, movement space, and asset
> closure. Read the generated project's `README.md` before pruning anything, then keep, adjust, or
> replace the starter content for the game's goal and update scene, runtime, and pack references
> together when removing it.

`forgeax project package` rebuilds with relative URLs, verifies the complete `forgeax-dist.json` closure,
and emits a deterministic Web ZIP plus an adjacent SHA-256 file. The archive contains the bundled
Engine JavaScript/WASM runtime and game assets at its root for HTTPS static or HTML-game hosting;
it also attaches the project documents `README.md` and `docs/feedback.md` unchanged at those same
ZIP paths. Both documents are required, so an incomplete game archive fails before the build starts.
It does not contain other author source, `node_modules`, or a local development server. Use
`forgeax project preview` for local HTTP acceptance. Opening the archived `index.html` through `file://` is
unsupported.

> [!NOTE]
> Both package formats omit standalone cook-receipt files referenced by the Catalog and
> remove their diagnostic links from the player Catalog. DevKit regenerates the delivery
> manifest and its hashes. The verified build `dist/` retains these records for offline
> inspection; embedded publication receipts and runtime material ABI evidence stay intact.

#### Player Asset Bundles

Browser `project build`, both package formats and WeChat share one Asset Bundle preparation pipeline. A Pack is the
smallest delivery unit: all of its verified, non-streaming artifacts land in exactly one
Bundle, and a Bundle carries one or more complete Packs. Bytes used by Packs in different
Bundles are stored once in a shared Bundle. Streaming artifacts (`delivery: 'stream'`)
keep their own files and URLs. Browser build `dist/` retains the diagnostic Catalog fields,
cook receipts and delivery declaration; Player packaging omits them and reuses the verified
Bundle bytes and windows without recompressing their entries. The source-development
server keeps its per-artifact transport. WeChat emits Bundles into its native payload.

| Rule | Behavior |
|:--|:--|
| Named Bundle | A build root provides `ctx.devkitDelivery = { bundles: { dust2: ['assets/maps/dust2/'] } }`; every Pack whose source path starts with a listed prefix ships in that Bundle. |
| Automatic Bundle | Unmatched Packs are grouped by stable `packageId`-path hash bits until each Bundle holds at most 8 MiB; a larger Pack ships alone and is never split. |
| Conflict | A Pack matched by two Bundles, or a prefix matching no published Pack, fails packaging. |
| Shader encoding | Complete `text/wgsl` programs share Zstd level-3 compression groups, bounded to 1 MiB of decoded source; a larger individual program remains indivisible. All backend, capability and pass selections remain published. |
| Other entry encoding | Each other entry is zstd-compressed when that saves at least 10%; descriptor integrity still covers the decoded bytes. `compressEntries: false` keeps identity entries for a whole-file transport such as WeChat Brotli, including shader programs. |

The Bundle file is `FXBUNDL1`, a u32 entry count, u32 entry lengths, then the entries
(`@forgeax/engine-pack/bundle`). Rewritten descriptors keep their GUID, integrity and
`byteLength` and add `byteRange { offset, length, bundleDigest }`. At runtime the first read
fetches and verifies the whole Bundle, which then stays resident as separate entries. An
extracted entry leaves the Bundle, so each byte has one owner; a later reader of the same
window receives a verified private copy instead of a refetch, including from the realm's
shared view of equal content (material programs shared by many materials). Once no copy is
live, a later read requests only that entry with HTTP `Range`; a host that answers with the
whole file repopulates the Bundle. Resident Bundles share a 256 MiB budget and are evicted
least recently used first. The package JSON reports the file
count and `bundles: { bundles, entries, storedBytes, sourceBytes }`. `sourceBytes` sums
declared decoded entry lengths (stored length when absent), so preparing an already
encoded build preserves the same statistics.

Grouped shaders additionally carry `decodedRange { offset, length }`: `byteRange`
addresses one compressed group, while `decodedRange` selects the complete original
program after decompression. Individual program lengths and hashes are unchanged.
Concurrent readers coalesce the group decode and independently verify each selected
program. A reused prepared build retains the same logical program count and source
byte totals. Grouping changes transport only; it does not parse WGSL, merge compiler
interfaces, remove variants or require knowledge of the player's device.

#### Compressed delivery documents

Browser build `dist/`, Web ZIP and single HTML store the Catalog, shader manifest, pipeline library and every Pack document
as one zstd frame under its unchanged file name and URL, so any static host serves them
small without content negotiation. The runtime recognizes the zstd magic bytes where it
reads these documents from a platform `Response` (Catalog and Pack reads, the
`ShaderRegistry` manifest fetch, the generated host's pipeline library) and decodes
them before parsing; plain JSON reads unchanged, and a custom `PackageFetcher` keeps
owning its transport encoding. `forgeax-dist.json` records the stored bytes and hashes.
`--compress=false` restores plain JSON in either Player format. Single HTML retains the
native zstd document bytes inside its lazy resource carrier.
The shared Codec document reader also serves offline asset inspection, so `asset list`,
`lookup` and `verify` retain diagnostic evidence on compressed builds. A build failure
leaves derived output unverified and must be repaired through the producer and rebuilt.

| Web ZIP path | Owner | Purpose |
|:--|:--|:--|
| `README.md` | Game project | Human-facing game overview and run instructions |
| `docs/feedback.md` | Game project | Development issues and Engine/SDK feedback carried with the release |
| `index.html`, `forgeax-dist.json`, and declared dist artifacts | DevKit build | Browser runtime and cooked game closure |

`single-html` remains a separate self-contained-file format; the document attachment contract applies
to the Web ZIP only.

`forgeax project package --format single-html --output release/game-offline.html` emits a self-contained
single-HTML candidate and adjacent SHA-256. Its immutable programs use the existing native module delivery, preserving one Engine module graph instead of duplicating browser recovery archives. Textures and other procedural content still generate at runtime. DevKit derives the carrier from its verified dist manifest,
embeds the generated module/worker/WASM/resource closure, and reports the candidate path, digest,
dist-manifest digest, and embedded asset count. The candidate is the acceptance object: open that
exact file through `file://` in the release browser profile and require zero remote requests, failed
requests, console/page errors, and resource misses before promotion. This format does not make
arbitrary dist `index.html` files or network-dependent services offline.
Equal resource bytes share one stored payload while retaining each path and media type. The main entry uses the same gzip storage and becomes a native inline ES module after decoding, preserving document-relative `import.meta.url`.
The second bundle resolves emitted local chunks and ordered local module entries, evaluating shared dependencies once. Prebuilt Worker entries retain their resource identity; each Worker module graph is closed once, so references between Worker factories do not trigger recursive Worker builds. Preload dependency rewrites follow
the imported binding; same-named nested functions, parameters, and block bindings
retain their arguments. Residual optional bare imports
and computed imports use the packaged-resource lookup: an unavailable request
rejects and appears in the witness, including a Node-only service requested from
the browser.

`discoverRhiDebugOperations()` returns the same descriptors used by help and
schema output. The operation manifest is the single discovery and recovery
surface for RHI-debug.

### Pack authoring operations

The default Tool Catalog projects the Pack-owned descriptors
`asset.list`, `asset.inspect`, `asset.resolve`, `asset.verify`,
`asset.source.create`, `asset.source.clone`, `asset.source.import`, `asset.source.instance.create`,
`asset.source.values.apply`, `asset.source.rebuild`, and
`asset.source.cold-cook`. `forgeax asset resolve` is the CLI convenience
adapter for the same `asset.resolve` executor; it accepts a GUID, a
`packageId + sourceKey` pair, or a source locator. `--require identity` proves
only deterministic derivation, `present` proves current topology, and `ready`
requires current producer evidence and loadable artifacts. Query operations do
not build or write; mutations use the shared request-id and source-revision CAS
contract owned by `@forgeax/engine-pack`.

Operation receipts use `FORGEAX_HISTORY_DIR`, otherwise
`$XDG_DATA_HOME/ForgeaX/operations` (default `~/.local/share/ForgeaX/operations`),
with one canonical-project hash directory. A failed initial receipt write returns
`operation-history-write-failed` before command execution; make that data root
writable and retry. It is a storage failure, not a command syntax error.

## Browser compositor capture

On Windows, launch captures from the signed-in user's desktop session. Session 0
services cannot create the DXGI display swapchain and can produce a black page
screenshot even when WebGPU offscreen readback succeeds. Windows software capture
selects SwiftShader for WebGPU without forcing ANGLE Vulkan or disabling the
compositor; Linux retains its software Vulkan launch path. No graphics SDK or
native compiler is needed for this Browser capture route.

> [!IMPORTANT]
> forgeax project capture is a development visual-evidence path. It uses the host browser adapter when
> available and can explicitly use a software lane on machines with no physical GPU or display. It
> is not a player or release-acceptance gate.

The command starts the source-development host on an ephemeral loopback port, creates an Xvfb display
for a headed capture when `$DISPLAY` is absent on Linux, launches a real Chromium browser, waits for an engine frame signal
and non-flat **canvas** pixels, then takes a Playwright **page screenshot**.
Explicit `--headless true` bypasses Xvfb/X11. DevKit starts Chrome with its sandbox
for live sessions, playthroughs, captures, resource previews, and thumbnails. On
Linux root, it prepares a regular browser identity and a writable profile when an
executable path is available. When that preparation or Chromium itself reports a
sandbox failure, DevKit logs the fallback and retries once with the same browser
selection and sandboxing disabled. The retry uses the browser's own temporary
profile and a reduced environment. If it succeeds, the command continues through
its usual frame and input checks. For Linux root with no display, an unspecified
live browser mode defaults to headless. An existing borrowed page needs no
browser launch. See the Linux unattended setup
for browser and display prerequisites. A page screenshot
composites the WebGPU canvas with normal DOM and open ShadowRoot UI;
`canvas.toDataURL()` cannot provide that proof. `--wait-ms` is an additional settle interval after the
first non-flat canvas frame, not a guess for CPU startup time.

```bash
forgeax project capture --backend software --require-ui \
  --output artifacts/capture/game-ui.png \
  --width 1280 --height 720 --wait-ms 4000 --json
```

The adjacent `game-ui.json` is the schema-v2 run manifest. Its run-level fields record the browser,
viewport, X display, lavapipe ICD discovery, and browser errors; its ordered `captures[]` rows record
each PNG digest, checkpoint, actual `GPUAdapterInfo`, canvas/UI witnesses, and canvas-only sampled luma
range. `backend auto` (the default) tries the normal browser adapter and uses the configured software
lane when it cannot obtain hardware. `backend hardware` requires a non-software adapter;
`backend software` requires the software lane. The report records the requested policy, observed
backend, and fallback reason.

The witness screenshot temporarily hides every non-canvas element, so a visible HUD cannot
disguise a black 3D frame. Readiness and settling sample only that Canvas witness;
the final capture composes the complete page once, witnesses the canvas again (a canvas that went
flat after the first witness is reported as not rendered), then refreshes runtime diagnostics.
The runtime witness carries the generated development host's latest renderer error
(`rendererError`: `code`, `message`, `frame`, `framesAgo`, `count`); one at most 60 completed frames
old fails a validating capture as `renderer-error` with a one-line hint, because a rejected
submit leaves the HUD running over a canvas that is no longer presented.
Readiness polls observe the frame, UI and fatal state without repeatedly requesting a GPU adapter;
the completed capture still probes its actual adapter before backend validation.
Successful captures, observations and visible fatal diagnostics retain the full page and UI.
Until final composition completes, deadline failures preserve the initial Canvas witness
rather than requesting another full-page image from the exhausted budget.
It samples the visible canvas rectangle from the owner-page compositor, including iframe offsets,
without scrolling the element, resizing the viewport, or waiting for layout to stop moving.
Offscreen canvas pixels cannot make a flat visible frame pass.
`--require-ui` requires at least one mounted child under the generated host's `#game-ui` root; unrelated
Engine or browser ShadowRoots are only diagnostics and cannot satisfy the gate. When no UI mounts
within 10 seconds of the first canvas, the capture fails with `browser-capture-ui-missing`; omit
`--require-ui` for a canvas-only game. A uniform black frame
also fails even when canvas and adapter structure exist. Browser discovery includes the installed
Playwright Chromium; `--browser` explicitly selects another executable. Resource
preview and replay reuse this discovery across Linux, macOS, and Windows, including `FORGEAX_BROWSER_EXECUTABLE`;
an explicit `FORGEAX_CHROME_CHANNEL` selects the Playwright channel instead.

One-shot resource preview and fresh replay retain each private Chromium process through
Playwright's native BrowserServer owner, independently of its client connection. Cleanup retires
that process even after the browser connection disconnects; a closed protocol connection is not
proof of process termination. A borrowed display page retains its existing presentation lease
and is never terminated as a private browser process. Generated Host startup failures end the
readiness wait immediately, and automatic software retry is limited to structured adapter
unavailability before any capture artifact exists.

Project capture fixes the viewport and screen size, DPR 1, sRGB colour profile, light colour
scheme, `en-US` locale and UTC timezone. Native Playwright screenshots wait for
`document.fonts.ready` and synchronize composition; capture does not request future
game-realm animation callbacks after the submitted-frame handshake. An unsized headed development
session uses the native window and display density. Projects must ship the same
Web font files on every machine; a system-font fallback is not a colour or layout parity contract.
Solid-color UI validation must reserve space for the Engine status footer as well
as authored HTML and Shadow DOM panels. The SDK independent-run fixture keeps a
minimum 240-pixel CI height and exact center/5-by-5 patch oracles; full PR version
text can wrap into a sample at the ordinary 180-pixel CI height. Its caller-owned
evidence directory retains the full PNG and pixel/error receipt on failure.

For local/remote pixel or colour comparison, add `--deterministic`. The command navigates with
`?forgeaxCapture=1`. The Engine App retains the submitted and completed frame facts on
`canvas.forgeaxFrameProgress` after the Renderer crosses its real queue-submit boundary and
dispatches `forgeax:frame-submitted` on the canvas as a future-only notification. DevKit reads
the canvas snapshot and waits for a non-flat canvas crop before consuming the game's
`document.documentElement.dataset.forgeaxCaptureReady` checkpoint; it never guesses startup time. The
game remains the time authority: in capture mode it must pin its random seed, viewport-independent
state, local web fonts, and logical time/frame, render that state, then publish the ready marker. A
wall-clock delay is useful only as extra settle and is not parity evidence.

```bash
forgeax project capture --backend software --require-ui --deterministic \
  --width 1280 --height 720 --output artifacts/capture/parity.png --json
```

### Scripted playthrough (`project play`)

`forgeax project play <script> --json` is the one-command loop from source to
interaction evidence. It starts a temporary development runtime (the same owner as
`project capture`) and a private sandboxed Chromium page, waits for the first ready
frame with `<html data-forgeax-input="open">`, then calls the module's default
export with a small helper. After the script returns it applies the `dev verify`
runtime gate to the final frame: no visible fatal, no console or page errors, a
non-uniform canvas, a healthy execution report (shared `executionHealth` predicate)
and, with `--require-ui`, a mounted `#game-ui` child. The caller passes no
`--revision` and polls nothing; one result reports pass or the first failure.

```js
// scripts/playthrough.mjs
import assert from 'node:assert/strict';
/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function playthrough(play) {
  await play.step('start', () => play.mouse.click([0.5, 0.8]));
  const started = await play.waitFor((s) => s.phase === 'playing');
  await play.keyboard.hold('KeyW', (s) => s.speed > 12);
  await play.screenshot('running');
  await play.reload();
  assert.equal((await play.state()).phase, 'menu');
  return { startedAt: started.elapsed };
}
```

| Helper | Contract |
|:--|:--|
| `step(name, run)` | Labels work; a failure reports the innermost step and the last helper action. |
| `state(read?)` / `waitFor(predicate, { read, timeoutMs })` | Read `gameHost.gameProjection.registerRead({ id, read })`; the id defaults to the only registered read. `waitFor` polls every 50 ms (default 10 s). |
| `keyboard.press(key)` / `keyboard.hold(keys, ms \| predicate)` | Real key events; `press` (and `mouse.click`) holds until the execution report completes three more frames (at least 50 ms, at most 2 s), so the frame-start input scan observes it; a game that tells a tap from a hold by frame count sees a three-frame press, so use `hold(key, ms)` for an exact duration. Chords use `Shift+KeyA`. |
| `mouse.click/move(point)`, `mouse.drag(from, to, { button })` | Canvas-normalized `[x, y]` or `{ x, y }`; `[0, 0]` is the canvas top-left. Under pointer lock the game reads only the movement delta, and the result lists a `warnings` entry; a cursor-aimed game calls `gameHost.setPointerLockAllowed(false)` so `move` aims at the point. A `click` whose point is covered by page content that is neither the canvas nor a control (for example a HUD panel with `pointer-events: auto`) still clicks, and adds a `warnings` entry naming that element. |
| `mouse.look(dx, dy)` | Turns a mouse-look camera by `dx`, `dy` pixels of `movementDelta` and waits until a frame scan has read it. Under pointer lock the delta goes straight to the locked element; otherwise the cursor moves by that offset from its last point. A game that looks only while a button is held uses `drag(from, to, { button: 'right' })`, which waits two Engine frames after the press and after the motion (three pointer moves) before the release. |
| `screenshot(name)` | Composed page PNG (canvas and DOM UI) with a `rendered` flag; never fails on pixels. Nothing judges how the frame looks; open the PNG. |
| `advance(seconds, { stepSeconds, render, read })` | Pauses the App, steps whole frames of explicit game time (`stepSeconds` default 1/60, in (0, 0.1] so ECS Time never clamps; `seconds` in (0, 600], at most 36000 frames) inside one page evaluation through `App.stepFrame`, resumes and returns `state(read)`. Frames before the last are `stepFrame(dt, { render: false })` (World update only, no draw or receipt credit) and the last one renders, so `advance(180)` takes about a second instead of a minute; `render: true` draws every frame, for logic that reads the submitted picture (GPU picking, submitted terrain height). It sends no input; keys held through the browser stay held for every stepped frame. Out-of-range arguments fail as `play-step-failed` reason `advance-invalid`, an App step refusal as `advance-failed`. For timers, day/night cycles or long waits, call `play.advance(seconds)` instead of `play.wait`/long `waitFor` timeouts; never poll a running play from the shell — run `project play` in the foreground with a timeout longer than the script. |
| `reload()`, `wait(ms)`, `page`, `signal` | Reload and wait for input again; plain delay; the Playwright Page for anything else; the abort signal of the run. |

The default `--json` value or error stays within 900 bytes (`PLAY_COMPACT_BYTES`):
`passed`, step count, a bounded `state` and `returned` summary, screenshot paths,
`rendered`, error counts and the report path. `warnings`
has its own budget (`PLAY_WARNING_BYTES`, 2400 bytes). Warnings share one shape in the
success value, the failure `detail` and `play.json`: one `PlayWarning`
`{ kind, count, screenshots, message, others? }` per kind (`mouse.move under pointer lock`,
`mouse.click off canvas`), with the occurrence count, the screenshots it
hit, the first occurrence in full as `message` and, in the report, the other distinct
occurrences as `others`. Kinds keep the order first seen; the compact forms list at most four kinds, six screenshot names each and no
`others`, each message whole, and `moreWarningKinds` counts the kinds left in the report.
Output lives in
`artifacts/play/<script path without extension>/` (`scripts/playthrough.mjs` ->
`artifacts/play/scripts/playthrough/`; a script outside the project uses
`artifacts/play/external/<name>-<digest>/`). A rerun deletes only the files the
previous `play.json` recorded there. `--detail` returns the complete report (steps
with timings, digests, console text, script `console` output, phase timings) plus its
digest-bearing artifact reference. Failures use the closed `PlayErrorCode` union with
`detail.reason` narrowed per code: `play-script-invalid` (`missing`, `import-failed`,
`no-default-export`), `play-not-ready` (`session-failed`, `startup-failed`,
`input-closed`, `busy`, `lock-unavailable`), `play-step-failed` (`script-error`, `wait-timeout`,
`state-unavailable`), `play-timeout` (`--timeout-ms`, default 300000) and
`play-runtime-failed` (`fatal`, `renderer-error`, `browser-errors`, `flat-canvas`, `ui-missing`,
`execution-unhealthy`, `execution-unavailable`, `final-frame-timeout`). A failed step
carries its `step`, `action`, a failure screenshot, the summarized state and the
first browser error; a `session-failed` start keeps the browser owner's error in
`detail.cause`. The project startup budget bounds catalog publication, navigation,
first frame and open input.

The module runs in the CLI process because it drives the live Playwright Page; its
console output during import and run goes to the report, not stdout. That redirect is
process-global, so an embedding process runs its `playCommand` calls one after another:
the project lock serializes runs, not the console of plays of different projects. On
`--timeout-ms` (default 300000, `play-timeout`) or ToolRun cancellation (the tool
runtime's `tool-run-cancelled`, also before the script starts) `play.signal` aborts,
every helper rejects and the browser closes. If the module is still running, the
console is restored with its stdout methods diverted to stderr, and the CLI exits
after printing.
A synchronous infinite loop blocks the process and cannot be interrupted; raw `page`
loops should check `play.signal`. The private browser is headless unless
`--headless false`. Vite uses a play-owned dependency cache
(`.forgeax/play/vite`), so it never races a `dev start` child's optimizer.

**One play per project.** Plays of one project run one at a time under
`.forgeax/play/lock.json`: two Vite optimizers on one cache invalidate each other's
modules (`ERR_OUTDATED_OPTIMIZED_DEP`), and two runs of one script share its output
directory. A second play (another script, or the same one) prints one waiting line
naming the holder and the lock file, keeps its progress lines (elapsed time includes
the wait) and records `timings.lockMs`. It waits up to one ordinary play budget
(`--timeout-ms` plus the startup budget, 7 min at defaults), then fails as
`play-not-ready` reason `busy` with the holder and `detail.lock`. An invalid script
never queues: it fails at once. The holder refreshes the lock file's mtime every 30 s.
On this host a lock is taken over only when its holder's pid is dead (a live pid is
trusted, whatever its heartbeat). A lock from another host (container, network file
system) is taken over once the waiter itself has seen it unchanged for 2 min, on its
own clock, so clock skew cannot make a live lock look old. Takeovers and releases
remove the file only under a short `lock.json.takeover` mutex and only while it holds
the content they expect, so neither a racing waiter nor a resumed old holder deletes
a newer lock; a contender that finds the mutex taken waits one poll. Windows
`EPERM`/`EBUSY`/`EACCES` (a file pending deletion) retry for a few polls; a lock file
that still cannot be created or inspected fails as `play-not-ready` reason
`lock-unavailable` with its path. Releasing is best effort and never loses the result.

**Waiting from an agent harness.** Run `project play` in the foreground and wait for
it; stdout carries exactly one JSON document, printed when the run ends. stderr
carries progress: one line at start (script, startup and script budgets), one with the
expected duration (the previous run's time and step count from its `play.json`, else
1-3 minutes) telling the agent to wait in a single call, then at
most one line every 30 s (`PLAY_PROGRESS_INTERVAL_MS`) naming the phase and the
current step, including while waiting for the lock; `--progress false` silences it.
A harness that returns before the command ends should wait at least 30 s between
polls; a shorter poll returns nothing new. A typical play takes 1-3 minutes. Each
phase has a deadline: opening (catalog, navigation, first frame) and open input each
up to the startup budget, and the script `--timeout-ms`. Final and additional
viewport captures each get 15 seconds by default. An explicit numeric
`package.json#forgeax.frameTimeoutMs` above 15 seconds extends that budget to at
most 120 seconds. At defaults (120 s startup, 300 s script) one play is bounded
by about 14 min and a queued one by about 21 min, so set a harness timeout of at
least that, or lower `--timeout-ms` and `package.json#forgeax.startupTimeoutMs`;
otherwise run it in the background and poll at least 30 s apart. The
one unbounded case is a script that blocks the event loop (a synchronous infinite
loop), which no deadline can interrupt.

**Viewports.** `--viewports WxH[,WxH...]` (default
`1280x720,1280x600`, at most four) runs the script in the first viewport. After the
final frame passes the gate and the execution report reads healthy, each further
viewport resizes the same page (not replayed) and applies the same strict gate to a
`viewport-WxH` screenshot: a fatal, a browser error, a uniform canvas, a missing
`#game-ui` child under `--require-ui`, a failed resize, or no frame in time fails the
play as `play-runtime-failed` with `At viewport WxH` in the message. A single viewport
skips the resize. Play does not judge the HUD layout or the picture; open the viewport
screenshots and look at them.

`play` never attaches to a `dev start` owner: that owner's page holds the single
live App bridge, and a second page served by its Vite child would replace that
bridge. Pointer lock depends on the browser environment: headless Chromium and an
unfocused macOS window reject it (`WrongDocumentError`, counted as input warnings), so
a scripted mouse-look uses a game control path such as `mouse.drag(a, b, { button: 'right' })`.

### Persistent playthrough capture

`capture` is the one-shot adapter over the same browser owner. For one game boot followed by input,
assertions, and multiple compositor captures, compose the persistent session through `createBrowserCapture(root)`:

```js
import { createBrowserCapture } from '@forgeax/engine/devkit';
const browser = createBrowserCapture(process.cwd());
async function playthrough() {
  const session = await browser.open({
    backend: 'auto',
    deterministic: true,
    requireUi: true,
    outputDir: 'artifacts/playthrough/boss-flow',
  });
  try {
    const { page } = session;
    await page.getByRole('button', { name: 'Start' }).click();
    const spawn = await session.capture('spawn');
    await page.keyboard.press('KeyW');
    const arena = await session.capture('arena');
    await page.getByRole('button', { name: 'Cast' }).click();
    const bossHit = await session.capture('boss-hit');
    return { report: session.reportPath, captures: [spawn, arena, bossHit] };
  } finally {
    await session.close();
    await browser.close();
  }
}
console.log(JSON.stringify(await playthrough()));
```

```bash
node tests/boss-playthrough.mjs
```

The Engine App frame signal and the game checkpoint are separate composable authorities:
`session.capture('boss-hit')` waits for the engine frame signal, then the exact
`document.documentElement.dataset.forgeaxCaptureReady` value and non-flat pixels. Playwright remains
the input/assertion owner through the unwrapped `session.page`.
DevKit owns Xvfb/Chrome/Vite lifecycle, compositor stabilization, PNG validation, numbering, digests,
and one `run.json` (schema `3.0.0`). Its `requests` block counts every request (`total`,
`documents`, `http`, `https`, `failed`, `resourceMisses`, `pending`) and lists `notable`
requests: failed, missing, HTTP 4xx/5xx, still pending, and every http(s) request of a
single-HTML target. While the run is not ok, `entries` also lists every request. A live `Page` or session belongs to the ordinary Node or Bun
module that created it; `forgeax project play` runs a playthrough module under DevKit ownership instead.

| Browser backend | Owner | What it proves |
|:--|:--|:--|
| Mesa lavapipe | Dawn/Node smoke and explicit GPUTexture readback | Offscreen render pixels without a display; no HTML UI |
| Chrome hardware adapter | forgeax project capture --backend hardware | Browser compositor pixels on the selected adapter plus HTML/Shadow DOM |
| Chrome SwiftShader under Xvfb | forgeax project capture --backend software or a Node or Bun script using the SDK command client browser session | Browser WebGPU canvas plus HTML/Shadow DOM in ordered viewport PNGs |

> [!CAUTION]
> Software pixels are iteration evidence. They do not prove physical-GPU performance, vendor-driver
> behavior, HDR-display output, or release visual acceptance.

## Engine source binding

Both SDK transports include `source/engine/` with editable source and the release's
prebuilt module outputs. After installing source dependencies, rebuild only the
changed package and bind the game to that workspace; unchanged packages reuse
their delivered builds. The SDK source-edit gate exercises this through public
facades in Node, browser and Worker execution and verifies unchanged package bytes.
SDK installation restores npm-renamed `.gitignore` files only when they match the
manifest's exact byte count and SHA-256, preserving source and template Git rules.

Built-package games normally resolve @forgeax/engine from the registry. A source-development game
can bind the same dependency name to a checked-out Engine workspace without editing its manifest:

```bash
forgeax project engine status --json
forgeax project engine use-local ../forgeax-engine --json
forgeax project engine check --json
forgeax project engine unlink --json
```

The binding is stored only in .forgeax/engine-binding.json; file absence is the single normal
registry/SDK state. The project manifest remains the dependency authority. `forgeax project engine check` fails
closed for a pnpm workspace dependency that npm cannot consume, for an unbuilt local workspace, or
for a missing SDK package. Status derives its workspace digest from the actual built entry bytes and
reports their newest modification time. engine unlink removes the sole override and returns to the
normal registry/SDK resolution path.

The selected Engine also supplies imports in Vite-built Workers, including nested
game Workers. Each Worker receives its own resolver instance and export conditions;
an installed npm Engine cannot replace a healthy explicit source binding there.

An Engine-aware presentation such as the SDK's embedded View borrows the executing
source Host's Engine graph. Its own installed Engine dependency supplies the default
for a packaged Host. The game must match that selected graph by binding or runtime
bytes; a conflicting game Engine still fails before frontend startup.
The failure names the conflicting Engine paths and directs npm games to their own
installed `tools/view/start.mjs`. Source-development games can explicitly select
the Host's Engine through the binding commands above.

`forgeax project doctor` accepts third-party workspace and `file:` directory dependencies in
registry/SDK games as well as games with a healthy local Engine binding. It checks the project and
installed package identities against the active pnpm workspace state, importer, lock locators, and
actual package links. Copied `file:` directory payloads must match the declared source and exact
peer-qualified snapshot placement. Their transitive links come from that snapshot relative to
the installing root; the installed copy is not a workspace importer. Archive
inputs and unproven copies remain unsupported. Local `@forgeax/engine` and `@forgeax/engine-*`
packages still require an explicit healthy Engine binding. Registry Engine packages retain their
locked version and public-export checks when inspecting a local dependency closure.

An installing workspace may use an unconditional package-name `overrides` rule to unify a
dependency version. Doctor compares that root rule with both the project and installed
virtual-store lockfiles before using the effective specifier; a nested workspace checkout is
not a second installation authority. Registry locator/version, public exports, selected Engine
runtime, and terminal metadata proofs remain required. Conflicting version/parent selectors,
removal, and catalog rules remain unsupported rather than guessing pnpm selector precedence.

A packaged desktop DevKit can also host an external project with no Engine install.
Its physical `node_modules/@forgeax` distribution directory supplies the existing
Vite resolver fallback, using each package's declared exports. Project-installed
packages keep priority; an explicit source binding continues to select that source
workspace. This fallback does not install packages or write a project binding.

Use the host-owned Tool API to discover and run tools. Tool descriptors declare
their execution realm. If multiple providers publish the same operation,
pass the source and provider identifiers returned by discovery.

## Platform SDK adaptation

Keep platform rules in a game-owned browser/frontend plugin. Install the platform's
SDK through its official tooling into the game, not into Engine. A single-package
game can use a `file:vendor/...` package; a workspace package must actually belong
to the declared workspace. Commit the resulting manifest and lockfile. Project
check verifies those local packages without requiring a source Engine binding.

### Minimal Zaohua lifecycle example

This optional recipe uses the game's installed `zaohua-platform-sdk`. It adds no
Engine runtime interface and is not installed into either template. Invoke the
async generator through the frontend plugin's native `ctx.effect`, passing its
`GameHost` and a game-owned `makePlayable` function. That function performs real
loading and resolves only when the scene and player interaction are ready; it is
not a timeout or a canvas-exists check. Declare `gameHost` in the plugin's `inject`.

```ts
import type { GameHost } from '@forgeax/engine/app';
import { game, initialize, lifecycle } from 'zaohua-platform-sdk';

export async function* bindZaohua(
  host: GameHost,
  makePlayable: () => Promise<void>,
) {
  const app = host.app;
  if (!('pause' in app) || !('resume' in app)) {
    throw new Error('Platform lifecycle requires the presentation App');
  }
  await initialize({ capabilities: ['game.loading', 'game.lifecycle'] });
  game.loading();
  let paused = false;
  yield lifecycle.register({
    pause() {
      if (paused) return;
      app.pause().unwrap();
      paused = true;
    },
    resume() {
      if (!paused) return;
      app.resume().unwrap();
      paused = false;
    },
    getState: () => ({ paused }),
  });
  await makePlayable();
  game.loaded();
}
```

Use `await ctx.effect(() => bindZaohua(ctx.gameHost!, makePlayable))` inside that
frontend plugin. Native effect disposal unregisters the adapter, including when
loading fails after registration. Initialize once per page; coordinate consumers
through their existing plugin service dependencies rather than initializing the
SDK independently in several plugins. Do not execute browser SDKs in Engine
Workers, Pack `build()`, or module evaluation.

| Concern | Minimum game responsibility |
|:--|:--|
| Loading | Report `loading()` before the integration's loading work and `loaded()` at its real playable boundary; a failed load must not report loaded |
| Pause/resume | Handle App Results and report only the applied state; Zaohua's offline lifecycle response budget is three seconds |
| Input | Clear game-owned held actions or touch state when needed, using its existing UI/Engine message protocol; never wait for a new World tick after pausing it |
| Audio | Separately handle ongoing game music, voices or native media through their existing owners; stopping App frame scheduling alone does not suspend independent playback |
| Navigation | Keep game screens in the current document; do not call a document-navigation API for a menu or level transition |

This is a minimal lifecycle bridge, not a complete game's pause policy. The game
still decides pause UI, pointer-lock release/reacquisition and input/audio behavior.
A platform `paused` ACK does not prove that gameplay and audio actually stopped;
verify the game's own observable behavior in its real platform host.

### PC viewport baseline

Use the generated Host's existing canvas/container sizing. Put game HUD rules in
its authored UI CSS, for example:

```css
:host { display: block; width: 100%; height: 100%; min-width: 0; min-height: 0; }
.hud { box-sizing: border-box; max-width: 100%; max-height: 100%; overflow: auto; }
```

Adapt these selectors to the game's real UI; do not add a second canvas resize
loop. For the investigated Zaohua plugin 1.1.66, PC validation uses 1280x720 and
1024x768. Require no unintended document overflow at both sizes, and inspect
important controls and camera composition separately: scroll metrics alone do
not establish usable layout. The source-selected platform and its current
validator remain authoritative for other versions.

PC publishing also requires SDK initialization, loading, lifecycle, single-page
runtime and successful automatic validation. Mobile/both additionally requires
its platform Landing page. Cloud save, multiplayer and player/runtime data remain
separate gameplay or publishing choices. A static scanner matching an unused
navigation helper does not establish actual navigation; preserve its failure and
repair the validator rather than obfuscating Engine code or bypassing publishing.

## Startup diagnostics

Ordinary game pages show `Game <version> | Engine <version> | Render FPS <rate>`
after their first scene-ready Renderer completion. The shared browser/WeChat
startup document owns this unobtrusive bottom-left line: 10px, half-opacity white
text, no border or background, and no pointer input. Game releases use
`package.json#version`; leave the template placeholder `0.0.0` for development
to show the game's 12-character Git commit instead. Engine releases use the
installed DevKit package version; source checkouts use their own Git commit,
and SDK source archives use SDK provenance. A `0.0.0-dev.<hash>` archive shows
its hash. Without either version or Git provenance the label is `unversioned`.
Labels are baked into generated HTML, including static and offline delivery.
Browser and WeChat hosts count the same successful scene
receipts over one-second monotonic-clock windows. The same line shows the
longest completion gap, including the wait for the next receipt. The browser
compositor can display fewer Canvas updates than the Renderer completes.
The line ignores rAF, loading-only completions and duplicate or retired
receipts. It updates text only when its value changes, takes no input and
requests no extra render frames. Visibility,
Surface/device and session changes reset the sample; failure or disposal removes
its timer and listeners. Workspace and tool pages omit it.

Generated Worker game Hosts project their one current Host audio consumer as
`GameHost.audio`. A frontend plugin may configure that borrowed engine before
installing play UI and provide native `executionHostAudioFactory` for subsequent
rebuilds. DevKit resolves this synchronous factory on every generation through
the existing Host Context; App creates, replaces and disposes consumers. The
factory must return a fresh, fully configured consumer. Native audio objects stay
on the Host. Await the factory provider's native activation before installing
play UI; a pending provider is not yet visible to rebuild. App still starts before awaited frontend activation so asset work
can advance; arbitrary Engine startup audio is not held for frontend configuration.

Generated game hosts have no startup deadline by default. A positive integer in
`package.json#forgeax.startupTimeoutMs` sets the App, Worker, Host and root-plugin
startup deadline. Set it to `null`, or omit it, to let startup continue until it
completes, fails for another reason or is explicitly cancelled/disposed. The
game can read the resolved value through `GameHost.startupTimeoutMs` for its own
loading barriers. This does not change per-frame deadlines or CLI operation
budgets.

The generated game host renders structured startup failures recursively instead
of coercing thrown objects to `[object Object]`. Diagnostics are always
expanded, and **Copy diagnostics** copies the failure message and structured
details to the clipboard, with a DOM copy fallback when browser clipboard access
is unavailable. It preserves `name`, `message`,
`code`, `expected`, `hint`, `reason`, and bounded nested
`cause/detail/webgpuError/wgpuError/error` fields. Generic objects use bounded
JSON serialization and circular objects receive an explicit diagnostic. Traversal
admits up to 64 distinct objects, preserving deep plugin/asset cause chains and
reporting a diagnostic node limit when exhausted. Startup input capture also
accepts events targeting `window`; only DOM Nodes are tested for overlay ownership.
The terminal panel retains the first failure of its startup generation; secondary
renderer or cleanup errors do not replace the cause that made startup fail.

When the resulting evidence mentions WebGPU, adapter absence, or no usable
backend, the host also states that ForgeAX supports browser WebGPU and a
wgpu/WebGL2 fallback. This note is intentionally not a fallback decision: the
structured cause remains the authority. A publishing Agent must not infer
unsupported hardware, swallow the entry error, or inject a replacement Canvas
game merely to remove an uncaught exception.

### Generated game startup lifecycle

> [!NOTE]
> The generated HTML owns this small lifecycle; game code does not call a
> loading API. Editor workspace, resource, and tool pages omit the normal game
> overlay; Editor Play is a game page and retains it until a completed ready frame.
> Entry/App failures still use the fatal diagnostic surface.

| Phase | Host-owned contract | Cleanup boundary |
|:--|:--|:--|
| HTML → module | Static title, the `engine-code` phase label, progress bar, CSS spinner, and `noscript` text are present before the entry module is imported. Until the module runs, the cover shows the page's downloaded script bytes and elapsed time. | No App, GPU, WASM, or asset request is required to paint the first loading surface. |
| Progress | The generated module begins the `startup` load session ([App load progress](../app/README.md#load-progress)) and renders `describeLoadProgress` through `progress(view)` at most every 100 ms: current phase, counts/bytes/item, percent and elapsed time. | The view never moves backwards; the session ends with the first presentable frame, before the cosmetic fade completes. |
| Prepare | `prepare()` runs before `app.start()`, starts the `first-frame` phase and changes the status to its label (`Waiting for the first frame`). Input is sampled through a closed gate and cleared. | Foreground-only slow-load accounting may show a wait/reload hint after 15 seconds; it never fails the game. |
| Enter candidate | A matching submitted/completed frame identity, current canvas owner, World/session identity, device generation, `presentation: 'ready'`, and successful receipt `Result` are required. A submit or ACK alone is insufficient. | Gameplay input, `#game-ui` and the author pointer-lock policy reopen with this frame, and `<html data-forgeax-input>` changes from `closed` to `open`. The 150 ms fade is presentation only: the fading overlay is `inert`, passes hits to the canvas, gives up focus and detaches its Reload activation; reduced motion removes the transition. |
| Entered | The fade completes and the overlay leaves layout. | Startup frame, visibility, input-capture, and timer listeners are removed. |
| Failed | Entry errors, `app.onError`, resource errors, and rejected receipts render structured fatal diagnostics with `Reload`; arbitrary nested detail remains inspectable. | Loading/fade work and gameplay input are cleared; the fatal Reload listener is retained for the terminal page. |
| Hidden/destroyed | Background tabs do not spend the slow-load budget or invent a completed frame. | `pagehide`, entered, and failed paths cancel pending timers and startup listeners. |

The default HTTP(S) game document versions its compiled entry before importing any
Engine or Game module, using Engine/Game versions and the project source revision.
A changed successful-start identity revalidates the HTTP cache. A failure before
the first accepted ready frame refreshes startup HTTP resources and retries once;
the URL bounds the retry even when browser storage is denied. A second failure
retains the original and current diagnostics. Runtime faults after entry never
trigger this startup reset. Native, tool, and managed workspace targets retain
their existing lifecycle. Editor Play keeps its loading overlay, while its parent
owns target failure, retirement, and recovery; the child never refreshes itself.

CacheStorage belongs to the application's existing Service Worker. An owner can
handle MessageChannel requests `{kind: 'forgeax-startup-cache', protocol:
'forgeax-startup-cache/1', action: 'prepare' | 'reset', project, version, versions}`.
`project` is the authored project ID, `version` is the derived startup identity,
and `versions` carries `game`, `engine`, `project` and optional source `revision`.
Reply `{protocol, accepted: true}` promptly to extend the 500 ms capability probe
to a 30 s operation budget, then `{protocol, ok: true}` or
`{protocol, ok: false, error}`. Validate the source client and project; prepare
its current build before modules run and reset only the owner's data. Unknown
Workers remain installed. Recovery checks the existing registration for an update,
allowing an older owner to adopt the protocol without replacing its scope.

Dev and preview answer `?forgeax-startup-cache-reset=1` with
`Clear-Site-Data: "cache"` and `Cache-Control: no-store`; custom static hosts should
support the same cache-only response. This clears no settings, cookies or origin
storage. Content-addressed production chunks, the versioned entry and explicit
startup-module refresh also prevent reuse of stale HTTP entry bytes. The Engine
never deletes arbitrary CacheStorage or unregisters Service Workers.

Cover text comes from `devkitAppOptions.loadingLabels` (`lang`, `phases`,
`loading`, `elapsed`, `slow`, `reload`) over the English defaults. Set
`loadingLabels: { lang: 'zh-CN' }` to select the complete Simplified Chinese
catalog; `zh`, `zh-SG` and `zh-Hans` also select Simplified Chinese. Other languages
fall back to English unless the project supplies translations. Its optional
`host` group also supplies the version labels, completed-frame accessibility
label, failure and diagnostic controls, no-script notice and cache-recovery text.
Both groups accept partial overrides; omitted fields retain the selected
language's defaults. The build rejects unknown Host keys and non-string labels and emits
the same resolved text into the HTML, the native WeChat cover and the generated
module. Early native WeChat failure modals use the same configuration, including
`host.nativeStartupFailureTitle`, `host.nativePackageFailureTitle`,
`host.nativeReloadHint`, `host.confirm` and `reload`. Original error codes,
causes and stacks remain unchanged.

### Project-owned loading and failure screens

Set `devkitAppOptions.startupUi` in the build root plugin. Each screen is independent:

| Value | Presentation |
|:--|:--|
| Omitted or `'default'` | Built-in screen; loading keeps the game title centered and ForgeAX branding in the left quarter of the bottom row, progress text in the right three quarters, and the progress bar below. Only detail text truncates; activity and elapsed time stay visible. |
| `'none'` | No screen markup; the empty canvas starts black, and any rendered game content remains visible. |
| `{ html, css?, script? }` | Complete project-owned content, styles and interaction inside a full-screen Host root. No Engine branding or built-in controls are inserted into the custom content. |

```ts
ctx.devkitAppOptions = {
  startupUi: { loading: 'none', failure: 'none' },
};
```

For a solid black cover until readiness (or on failure), use an empty template:

```ts
ctx.devkitAppOptions = {
  startupUi: { loading: { html: '' }, failure: { html: '' } },
};
```

A complete custom example:

```ts
ctx.devkitAppOptions = {
  startupUi: {
    loading: {
      html: '<main><h1>My Game</h1><p></p></main>',
      css: '#forgeax-loading { background: #101820; color: white; font: 18px system-ui; }',
      script: `
        const status = screen.root.querySelector('p');
        screen.subscribe(state => {
          status.textContent = state.progress.activity + ' ' + state.progress.percent + '%';
        });
      `,
    },
    failure: {
      html: '<main><h1>Could not continue</h1><pre></pre><button>Try again</button></main>',
      css: '#forgeax-fatal { background: #181010; color: white; }',
      script: `
        screen.subscribe(state => {
          screen.root.querySelector('pre').textContent = state.message + '\\n' + state.diagnostics;
        });
        const button = screen.root.querySelector('button');
        button.addEventListener('click', screen.reload);
        return () => button.removeEventListener('click', screen.reload);
      `,
    },
  },
};
```

`html` is a body fragment, `css` is appended after the default styles, and `script`
is a classic JavaScript function body with `screen: StartupUiScreen` in scope.
Types are exported from `@forgeax/engine/devkit/plugin-build`. Keep Host IDs
(`app`, `app-shell`, `game-ui`, and the `forgeax-` prefix) reserved; use project
IDs inside your fragment. The script is compiled
statically into the Host bootstrap, without `eval` or `Function`; put code in
`script`, not HTML script tags. Syntax errors fail project preparation. Read files
from the build plugin if desired, and inline images/fonts as data URIs so the
screen is available before Engine modules and Pack assets. Relative external
resources require the project's own delivery route; these fields do not copy files.

| `screen` member | Contract |
|:--|:--|
| `kind`, `root`, `document` | Screen kind, full-screen element (`#forgeax-loading` or `#forgeax-fatal`) and the active Host document. |
| `subscribe(listener)` | Immediately delivers an immutable snapshot; returns unsubscribe. State includes `phase`, `progress` (`percent/activity/detail/elapsed`), `slow`, `message`, `diagnostics`, `recovery` and `copyStatus`. |
| `reload()` | Retires the Host and requests reload. |
| `copyDiagnostics()` | Copies retained summary and diagnostic text without requiring built-in DOM; resolves to success and updates `copyStatus`. |
| Script return value | Optional cleanup function for timers/listeners. Subscriptions retire automatically with the template. |

The loading script mounts only on game pages, and retires after the ready-frame
fade or a terminal failure (after any automatic cache retry). The failure script mounts before game modules so it can display module-load
failures and later runtime faults. Both retire on Host destruction. During an
automatic cache retry, `recovery` becomes `'retrying'`; a final result publishes
`'exhausted'` or `'failed'` with updated diagnostics. Template exceptions are logged
and do not admit gameplay input or replace the original game failure.

> [!IMPORTANT]
> Presentation never controls readiness, input gating, frame/session validation or
> cache recovery. Disabling failure UI still records the failure in the console and
> Host diagnostics. No mandatory error UI or branding appears when both are disabled.

Dev, Browser builds, Tauri, Editor Play and WeChat use the same generated template
and state contract. Native WeChat supports its Host DOM/CSS implementation and
platform APIs; arbitrary browser-only APIs are not made portable by this option.
Early WeChat faults retain console/inspection diagnostics. The emergency native
modal is used only for default failure presentation; custom and `'none'` modes
suppress it. An error before the UI runtime exists cannot render an HTML template.
Shared Host-port tests are not a substitute for native device acceptance.

Startup observes nonbubbling App receipts through the stable page capture path. Render Worker recovery can replace the transferred canvas; receipts from a retired or unrelated canvas cannot enter the game or reuse an old submission. Replacing the presenting canvas element during the fade (observed on its parent) restores preparation and closes input at once, which also releases any pointer lock; a new device generation or session does the same. Input reopens with the replacement's first ready frame. The App Host carries the closed input gate and the author pointer-lock policy onto the replacement canvas's input backend. `data-forgeax-input="open"` is the readiness signal for scripted real input: it is set only while startup admits gameplay input and is `closed` on loading, preparation, fatal and destroyed pages; waiting for the fade to finish is not required.

The same startup input state projects `#game-ui.inert` in browser and native
documents. Background guide controls stay outside focus and input navigation
through loading, preparation, fade and failure. Tab retains its normal default
navigation into visible startup controls, including the slow-load Reload button,
while its event is stopped before reaching gameplay. Successful entry removes
`inert` from the existing guide; it does not rebuild that UI.

Loading and fatal overlays scroll when their content exceeds the viewport. The
fatal page keeps its Copy diagnostics button above the complete, expanded error
text; the diagnostic block no longer has a separate collapsed or scrolling area.

## Modeling render and replay

The Node CLI includes the optional, pinned Linux Dawn prebuilt provider in its
production dependency closure. A fresh installed SDK can render modeling Packs
without relying on a development workspace's dependencies. macOS and Windows
retain the carrier's explicit native-build preparation. Browser WebGPU does not
use this provider.

Outputs carry `timing`: the capture Worker phases (`load`, `build`, `summarize`,
`validate`, `target`, `total`) plus `renderMs` for the Renderer and publication that followed.

`model.render` (`forgeax model render --source <pack> --json`) composes the modeling
capture with the real Engine Renderer in Node. The capture Worker re-runs the Pack build
and exports the selected session state (final, `--checkpoint`, or `--step` = the state
right after one operation) as a session-local MeshAsset that never enters the Catalog;
`--selector` faces take the `highlight` slot. The renderer draws it through the App
preview display (`--mode wireframe`, `--overlays` from the modeling overlay kinds) from
the named cameras `front/back/left/right/top/bottom/iso` or free cameras in the same
`--views` list: `{ name?, yaw, pitch }` (degrees; yaw about +Y from `front`, 90 is
`right`; pitch lifts the eye above the horizon, 90 is `top`) or `{ name?, direction }`
(subject center to eye), for example a reference sheet's slightly pitched camera. A free
camera keeps screen right horizontal (straight down or up keeps the top frame turned by
the yaw), shares the orthographic scale, works in perspective too, names its fact and file
`view-<name>.png` (default `yaw<y>-pitch<p>` or `dir-<x>_<y>_<z>`) and is labelled like
`iso` (true 3D sizes); malformed or duplicate cameras are `tool-invalid-args`. The axis
cameras use the modeling kernel's `ORTHO_VIEWS` drawing frames, so contours and reference
boards line up.

| Projection | Framing |
|:--|:--|
| `orthographic` (default) | One `pixelsPerMeter` for every view: the largest scale that fits the bounds (or `--frame`) into all requested views with a margin for dimensions; `--scale` pins it across runs |
| `perspective` | The App preview framing distance shared by every view |

Orthographic views get a drawing-sheet layer on the CPU after readback (`--annotate
false` removes it), drawn from the exact pixel mapping (`src/tools/model-sheet.ts`): grid
lines under the subject (only on pixels still at the background color), extent
dimensions, the session's design drawing curves and dimension spans, extruded
contours, `--measure` world spans, a scale bar and the view title. Axis views label
in-plane extents; a span that is not parallel to the sheet prints its projected and 3D
lengths. The oblique `iso` view prints only true 3D sizes: the bounding-box X/Y/Z edges
from its lowest corner and each span's 3D length (`annotation.size`, no `extents`).
Labels avoid each other, the title and the scale bar: each tries spots along and across
its line, then rings around it, and keeps a dashed leader when it moves
(`annotation.labels` counts displaced labels and lists any that still overlap).
Coverage is measured before the layer. Engineering views come from the capture:
`--section` cuts the copy at a plane, keeps the side opposite the normal and draws the
even-odd cap and hatch as preview overlays; `--xray` moves a selection to the `xray` slot,
drawn as an alpha-blended Standard material without depth writes; `--explode` moves parts
(tag, label, material or island) apart. Results go to `.forgeax/tool-runs/<run>/` as one
PNG per view plus `sheet.png` (ordinary `png` ArtifactRefs, so operation history keeps
copies) with per-view `coverage`, cameras, annotation facts, mesh facts, drawing,
section/explode/xray facts and overlay legends.

`--materials auto|palette` (default `palette`, existing sheets unchanged) chooses the
surface materials. `auto` binds the Pack's own `material/<slotName>` output (taken from the
capture's `materials`, the same build as the mesh) to the slot of the same name, rewrites
its texture GUIDs to textures created from the same Pack's `texture/*` outputs, and keeps
the palette color for slots without a Pack material; extra Pack outputs are ignored. The
`highlight` and `xray` slots stay render-owned. The result lists
`materialBinding: [{ slot, source }]` with `source` one of `pack`, `palette` or `reserved`.
A bound material holding any other GUID (cross-Pack texture, parent, custom shader module)
fails with `model-render-material-load-failed` (detail `{ slot, guid }`).

The result carries `renderer: { backend, adapter, software }`: `backend` is the RHI
`backendKind` the Renderer selected (`webgpu`, `wgpu-native`, ...), `adapter` the
`{ vendor, architecture, device, description }` strings of the adapter that Renderer
requested (empty strings when the provider exposes none), and `software` is
`isSoftwareAdapter(adapter)`, the one predicate that is true for Lavapipe and SwiftShader
(case-insensitive `llvmpipe`, `lavapipe`, `swiftshader`). The field only labels the
render; a pixel-only finding from a software render is not a kernel failure (F-23), and
no policy reads it.

`model.replay` (`forgeax model replay --source <pack> [--steps '[..]'] [--view iso]`, `--view` also takes a free camera)
re-runs the build with a snapshot after every operation and renders the chosen states
(default: every successful operation that leaves faces, sampled to 64) with one camera
that frames all of them, as `step-NNN.png` frames and a captioned `strip.png`; each frame
reports its operation, label, author source line, size and coverage.

The GPU is the shared Node provider (`src/node-gpu.ts`, also used by RHI replay): Dawn
by default, `FORGEAX_WEBGPU_NODE=wgpu-native` for the native addon. Failures are
`model-render-backend-unavailable` (no provider or Renderer start),
`model-render-gpu-error` (any Renderer error event or uncaptured device/validation
error during the views; detail lists them), `model-render-empty` (a state differs
from the clear color in no view) and `model-render-material-load-failed` (`--materials auto`
meets an unresolvable GUID). `src/tools/__tests__/model-render.dawn.test.ts`
falsifies the highlight, overlay, wireframe and Pack-material paths against plain renders;
`model-views.dawn.test.ts` falsifies the orthographic scale, the sheet layer, section
caps, X-ray, explode and replay.

## RHI-debug operations

For difficult or unexplained rendering failures, start with
[`forgeax-engine-rhi-debug`](../../skills/forgeax-engine-rhi-debug/SKILL.md).
Start the live owner with `forgeax dev start --rhi-capture true`, reproduce the
failing state, then run `forgeax rhi capture --json`. The CLI routes capture
to that live owner, invokes its recorder, and persists one `.rhitape`; retain the
returned `path` and `digest`. Capture requires a ready recorder-enabled App and
does not start one automatically. Stop an existing owner before changing its
capture options.

The lower-level `createCliRhiDebugOperationContext()` is offline-only and returns
`capture-unavailable` for capture; it is not the unified CLI's live capture route.
File paths are sufficient for both commands. Optional `--digest sha256:...`
verifies the expected artifact bytes; a mismatch returns
`artifact-digest-mismatch` before a replay device is created. `rhi.summary`
returns `summary.works[]` with work/event/pass coordinates, pipeline entry
points and attachments. `summary.unseededResources` identifies retained
resources whose initial bytes are absent; inspect their producing work before
using replay pixels as evidence. Full shader and binding details remain in
`rhi.inspect --fields '["pipeline","bindings"]'`.

`rhi.summary` and `rhi.inspect` use this offline context to consume the persisted
artifact and create a fresh replay backend.

```mermaid
sequenceDiagram
  participant AI as "AI or CLI"
  participant H as "Host"
  participant D as "DevKit"
  participant R as "Fresh replay backend"
  AI->>H: "rhiCapture.captureFrame through the live host"
  H-->>AI: "one ArtifactRef"
  AI->>D: "rhi.summary + ArtifactRef"
  D-->>AI: "FrameModel and workIndex"
  AI->>R: "rhi.inspect + ArtifactRef + workIndex"
  R-->>AI: "WorkInspection or structured failure"
```

| Operation | Input | Output | Owner |
|:--|:--|:--|:--|
| `rhi.capture` | Optional abort signal | One `ArtifactRef` plus capture bytes | Host and recorder attachment |
| `rhi.summary` | One `ArtifactRef`, optional `passes`, `label` | Strict v7 decode and compact work/initial-content summary, or per-pass rows (`passes`) plus label-matched resources (`label`); no replay device | Protocol decoder and frame model |
| `rhi.inspect` | One `ArtifactRef`, one `workIndex`, optional fields | `WorkInspection`; `pipeline`/`bindings` (default) come from the tape without a device, `pixels`/`outputs`/`buffer` replay on a fresh backend | Replay session and readback matrix |
| `rhi.read` | One `ArtifactRef`, 1-64 reads by resource or work binding | Per-read bytes digest, records, image stats and optional PNG | Replay session batch readback and image decode |
| `rhi.timing` | One `ArtifactRef` | Replay GPU nanoseconds per render/compute pass and frame total | Replay session timestamp-query replay |

### ArtifactRef

`ArtifactRef` is the handoff SSOT:

| Field | Type | Meaning |
|:--|:--|:--|
| `kind` | `'rhi-tape'` | The only RHI-debug artifact kind. |
| `digest` | `string` | Digest of the canonical v7 tape payload. |
| `source` | `string` | Host or operation that produced the artifact. |
| `path` | `string` | Optional Node-side path owned by the host. |
| `bytes` | `Uint8Array` | Capture payload supplied at the host boundary. |

Consumers switch on `RhiDebugError.code`, then narrow `.detail`. `.expected`
and `.hint` provide the next action without message parsing. Unknown operation
names, fields, artifact kinds, and tape versions fail at the boundary.

## Authoring preview

Preview defaults to four explicit Engine-owned domain descriptors:
`asset.material.preview`, `asset.mesh.preview`, `asset.vfx.preview`, and `asset.texture.preview`.
Each follows the same command declaration and terminal path and binds its
report and evidence to the requested subject and snapshot.

```mermaid
flowchart LR
  catalog["Digest-bound catalog"] --> descriptor["Domain descriptor"]
  descriptor --> owner["Engine realm owner"]
  owner --> terminal["One terminal result"]
  terminal --> evidence["PNG, RHI tape, and profile refs"]
```

The generic `asset.preview` and `preview.run` shapes are not discoverable. A
private legacy proof helper may remain for migration tests, but it cannot appear
in the default catalog or act as a second domain owner. Browser and Dawn
consumers must verify subject pixels and structured evidence; DOM liveness and
RhiNull readiness are not visual proof.

## Project authority

`forge.json.roots`, package manifests/locks, and authored Pack/Meta/code are persistent authority. `package.json#forgeax.startupTimeoutMs` is the project startup policy: positive milliseconds set a shared startup deadline; `null` or omission disables that deadline. Program tables, Catalog and runtime assembly are derived. Definitions use deferred reference consumption; loading a plugin asset does not install it.

Node plugin delivery exports portable artifacts through the existing program entries'
asynchronous `exportSource()`
for the selected root's reference closure, including referenced but unmounted
siblings and their tool executors. Pack co-location does not assign a target;
other targets require their own producer projection before complete capture.
All selected exports share one complete module graph. The provider carries pure
tool contracts plus live Host bindings; archives preserve only artifacts and
contracts. `createNodePackProgramImports` rebinds recorded imports in a fresh Host.
Generic npm imports retain a project package authority, dependency route and selected
entry, preserving distinct installed instances even when their bytes match. Content
identities include runtime peers; Node builtins and Cordis use their actual identities.
Nested authored-package locators use slash-separated project-relative anchors
(for example `plugins/local`). Recovery checks declared permissions at every edge
and verifies native real paths. Separator normalization never collapses `..`, drive
letters or package identities. Backslashes, drive-relative paths, directory escapes
and undeclared dependencies are rejected; source snapshots still verify original bytes.
Declared npm dependencies retain their installed package authority even when their
names also identify Node builtins, such as the `punycode` package.
Missing dependencies or changed bytes cannot satisfy the archived import contract.

Browser static plugins use the existing Vite module graph in both the page and
Worker; their normal installation does not require Service Worker support. A
Pack may also contain backend definitions without putting their implementations
in that browser graph. The player boundary admits the browser-safe Import entry
and rejects Node imports (including Vite browser stubs) and compiler packages.

Build and development delivery expose lazy program export without evaluating plugins or
tool executors. It archives the player's final JavaScript graph, preserving shared
project modules and replacing Engine facade locators with exact Host capability
requirements. Every selection retains the complete graph. Archive JSON sits beside
the emitted program-table chunk; it is not embedded in its own executable graph.
The provider chunk hash includes all archived targets and the Engine identity, so
either kind of version change also changes the archive URL.
An unrecorded image, CSS, public-file, WASM or independent Worker dependency makes
export fail explicitly. Ordinary static installation remains available.

Development initializes Vite's optimizer and awaits its initial native dependency
scan before freezing the final transformed closure of all browser selections,
including literal lazy imports. Starting the optimizer alone does not complete
that scan; freezing early can retain obsolete optimized dependency URLs. Declared
Runtime Pack capability subpaths join the initial scan through the executing
client's resolver; their dependencies may be absent from App's main entry graph.
Engine modules retain their native identity while Vite optimizes third-party
dependencies. Source-input
validation completes before the page can consume this accepted graph. HTTP delivery
and export then read the same frozen bytes through failed source candidates.
Every frozen module carries the current Host's generated-root identity in its
native URL; a replacement Host rejects old-session requests, including archive
requests. JSON and third-party virtual modules retain their original Vite producer
IDs during conversion; the final response supplies session-bound import URLs.
HTTP, transform queries and warmup consume the same frozen bytes, released when
the Host closes. This transport identity stays outside the portable program schema.
Vite query semantics such as `?raw`, `?worker` and optimizer versions are preserved.
Resource evidence comes from the actual Vite 8 producers; pure raw text and ordinary
strings are not rejected based on their filename. Sharing an undeclared transitive
Engine dependency makes export fail rather than duplicate that dependency on restore.
Asset-only startup retains its on-demand Pack preparation.

The source fence follows the inputs used by the selected program, rather than
classifying every project JSON or TypeScript file as authored authority.

| Input | Evidence owner |
|---|---|
| Pack declarations and instances | Scanner declaration membership and source snapshot |
| WGSL modules discovered by material production | Material producer file membership and snapshot bytes |
| Plugin, tool-contract and executor closures, including declared `dist` modules | The actual compiler/loader resolver and the shared snapshot |
| Project manifests, dependency locks and inherited compiler configuration | File content plus positive and negative existence observations |
| Unbounded authored native filesystem readers | A conservative project source fence; undeclared reads cannot safely use the narrow closure |

New paths extend the same snapshot before consumption. Publication checks actual
compiler graph membership, declaration membership, file bytes, aliases and resolution
probes afresh. An uncaptured physical dependency in a selected program rejects the
candidate. Unselected page modules remain with Vite; an explicit plugin metadata
query still requires an admitted snapshot. Host state outside the declared input
closure has no Engine-specific directory exemption.

Live project readiness transports the compiler's observed paths through the existing
internal ready response. Stable checks inspect those paths and asset membership without
rereading all project source text. Initial startup and native readers with an unbounded
filesystem scope retain conservative observation. Watchers are change hints; content
and resolution checks remain the publication authority.
An absent asset root is empty; an unreadable member of an existing asset root
fails live input reconciliation and must be repaired before observations resume.

The input-boundary measurement report
includes fixed-workload before/after samples, correctness gates and remaining
browser and memory qualification limits.

Browser delivery groups project modules only when their static entry reachability is identical. Portable plugin entries retain strict export signatures; internal page/bootstrap entries allow additional exports. Grouping preserves native identity and lazy boundaries.

The provider's `programHost` reuses the delivered native URLs only when the
complete archived graph and actual Host binding URLs match. Changing the selected
entry or export preserves module identity; changing bytes, graph membership or
bindings uses new-module delivery. The known selection entries let unrelated new
programs bypass archive I/O. A possibly matching graph with an unavailable archive
fails explicitly, preserving component identity instead of silently duplicating it.
Engine capability bindings are lazy locators, not an instruction to import every
capability at startup. Main, Worker and frontend assembly share the same provider
host with their runtime Pack producer.
When composing a native package host, its module loader follows the URLs it
publishes; the provider imports only its own published URLs directly. This keeps
static package locators from becoming unintended network requests.

Browser tests capture a complete mixed-target Pack and restore its JSON snapshot
into a fresh World in both page and DedicatedWorker realms, with Service Workers
blocked. They preserve project and Engine component identity, native plugin/tool
state and the unexecuted backend attachment in build and development modes.
Development tests also cover a broken candidate before the first tool execution,
and old-page lazy imports across successful Host replacement. Build tests then
delete the author checkout and Node producer output, retain only a copied `dist`
and saved Pack, and restore in a new Chromium process at a new origin, in both
the page and a fresh DedicatedWorker with Service Workers blocked. Existing
component identities survive; plugin/tool evaluation stays lazy and gameplay
counters start fresh.
New-program tests separately start a fresh browser with empty CacheStorage,
prepare only the Host's Service Worker transport, then disconnect the network
before the first restore. Saved JS and plugin/tool programs rebuild the empty
derived module cache and execute. The consumer must first receive its own Engine
and App modules; this proves offline asset restoration after consumer startup,
not offline startup of an entire website. Static native modules and their archive
remain the consumer Host's delivery responsibility.
DedicatedWorker tests also verify first-use delivery preparation after Worker
startup. Separate build/dev by JS/TS tests use actual `createApp` with the null
RHI: generate Mesh, Scene and PluginAsset together, instantiate the Scene,
execute an inline tool, replace parameters and dispose through native Fibers.
They restore and regenerate from saved JSON in a fresh browser after consumer
capabilities and SW transport are ready, with empty program caches and the
network disabled. JS preparation stays in the browser; TS conversion uses the
real DevKit producer before admission. These are structural App checks.

The separate `pnpm --dir packages/devkit test:runtime-browser` graphics gate uses
actual App EngineWorker execution with browser WebGPU, in build/dev by JS/TS.
It starts from an empty delivered Catalog, then submits new generator/plugin
source after startup. Native PluginAsset installation adds an ECS Update system
and an inline tool; withdrawal preserves the installed Fiber, and disposal stops
its system while unrelated gameplay continues in the same World. Failed
candidates leave the snapshot, Catalog, program table and current Scene intact.
The gate requires 60 additional ready, completed GPU receipts after generated
content enters the Scene, checks mesh width changes in compositor screenshots,
and closes the owned Worker through App disposal. Build JS/TS cases also close
Chromium, create a fresh browser and EngineWorker with empty program caches,
prepare only consumer Engine capabilities, the empty Catalog and Host SW, then
disconnect before the first saved-Pack restore. Restored plugins execute and
new parameter values render for another 60 completed frames without a compiler
or producer request. This proves offline restoration after consumer startup;
the test retains the original static server and does not establish whole-site
offline startup. It does not replace View, SDK delivery or the complete Engine
smoke gates.

On a Linux host with software WebGPU, run under a task-owned display:

```bash
FORGEAX_BROWSER_EXECUTABLE=/opt/google/chrome/chrome \
FORGEAX_RUNTIME_PACK_EVIDENCE=/tmp/runtime-pack-worker-evidence \
xvfb-run -a pnpm --dir packages/devkit test:runtime-browser
```

The optional executable override otherwise uses Playwright's Chromium. This
gate explicitly selects SwiftShader: results establish browser/GPU behavior,
not hardware performance. Evidence includes snapshots, parameter-state images,
frame and plugin counters, publication checks and disposal results.

| Action | Command / source |
|:--|:--|
| Create a plugin asset | `forgeax asset plugin create` |
| Inspect definitions and source evidence | `forgeax asset plugin inspect` |
| Select/remove a realm root | `forgeax project root set` |
| Migrate a schema 2.0 project | `forgeax project migrate` |
| Import a portable author closure | `forgeax asset source import` |
| Clone source with independent identities | `forgeax asset source clone` |

Use `help <path> --json` for the authoritative request schema. For example, `forgeax project root set --realm engine --guid <guid>` selects a root; `--guid null` removes it. Source transfer uses a new destination directory beneath a configured `forge.json#assetRoots` directory, preserves source-relative layout, checks exact pnpm dependency-lock evidence, compiles the candidate and fences source/target revisions before commit. Cloning rewrites known GUID/namespace references and project WGSL module identities together with their material/import references. The candidate must retain its source closure inside the new clone directory; computed references that escape it fail before publication. Generated outputs are rebuilt in the target. Sources requiring cooked reads during closure discovery report an explicit unsupported transfer instead of copying an incomplete closure.

Changes to project roots, code, configuration, dependencies, or asset sources compile a candidate before replacing the running session. A standalone Vite Host using `pluginProgramsBuild` restarts through Vite when its frozen executable inputs change, captures a new program/publication pair, and rejects URLs from the retired session. A new page or Worker receives one sessionGeneration; the accepted asset catalog stays frozen until replacement. Failed compilation preserves the old runtime; failure after replacement requires a new session and does not recover game progress. When the source fence detects a save during candidate compilation, the Host rejects that snapshot and prepares once from current source. This bounded retry handles a coalesced final save without another watcher event. A second source change or an ordinary compilation error still fails before replacement.

On macOS, DevKit's Vite watcher uses `fs.watch` rather than native FSEvents.
File change notifications and session replacement remain active; native
`FSEventStreamStop` must not block the backend event loop during disposal.

SDK-created games keep all Engine usage skills as ordinary, committable files
under root `skills/`. `skill install` idempotently projects those files into the
supported Agent discovery roots with relative symlinks and narrow managed
`.gitignore` blocks. `skill verify` checks the source inventory, local manifest,
links, and ignore rules; foreign content at a managed destination fails closed.
`project test` appends only the installed skill source directories and their
matching discovery links to Vitest's exclusions. It retains the project's own
test configuration and adjacent game tests, including tests under `skills/` or
Agent directories outside those installed skills.
SDK-backed `project new` and `project init` persist the selected offline store
as `storeDir` in the project's `pnpm-workspace.yaml`. Ordinary later pnpm
commands use that same store. Select a custom npm identity with
`project new --package-name @studio/my-game` before the SDK installs the project.
Editing `package.json` after installation (for example renaming the game)
changes pnpm's recorded workspace state even when dependency versions are
unchanged. The project keeps `verifyDepsBeforeRun: install` with
`frozenLockfile: true`: the next pnpm command reconciles that state once with a
frozen install that fetches nothing and leaves the lockfile unchanged, instead of
printing an out-of-sync warning on every command. A hand-edited dependency, in CI
or locally, makes that install fail with pnpm's lockfile-mismatch error; the
command still runs, nothing is installed and the lockfile is not rewritten. Add
dependencies with `pnpm add <name>`, which updates the lockfile explicitly; a
plain `pnpm install` after a hand edit needs `--no-frozen-lockfile`. Changing
`packageManager` (by hand or with `corepack use`) makes every pnpm command fail
with `ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE` until that same
`pnpm install --no-frozen-lockfile` runs.
`scripts/forgeax/sdk-project-identity.mjs <game>` checks both cases and runs in the
SDK verifier.
Project creation installs with `--ignore-scripts` and can consume the bundled
side-effects cache. Archive acceptance checks that package payloads in the offline
store remain unchanged; pnpm's SQLite runtime index is the sole digest exception.

## Borrowed display carrier

`BrowserCaptureOpenOptions` projects the capture fields that opening actually
accepts from `BrowserCaptureOptions`. `BrowserHostOptions` selects its backend,
visibility and carrier fields from that opening contract; publishing remains
preview-owned. Server/Host/launch options and checkpoint budgets retain their
separate lifetimes. A requested backend is not an observed GPU classification.

`BrowserCarrierRequest` selects run, generation, dimensions and GPU field types
from `BrowserCarrierTarget`. Requests retain their own `headless` and `url`;
lease, target and surface identities belong only to the returned target. Shared
field types do not require requested and observed dimensions to be equal.

### Product activation belongs to plugins

External products expose pure `toolContract` declarations through PluginAssets.
Help reads those contracts without evaluating runtime plugins or executors. A declared
command stays discoverable when its provider is inactive; invocation requires the
matching active provider. One-shot build tools activate `roots.build`; resident tools
belong to the mounted host root. The CLI forwards a discovered host command to
the resident backend ToolApi and returns its terminal result; a stopped or
missing backend cannot satisfy the command. Executors load only when invoked. Products contribute
their own command paths without adding product flags to `forgeax dev start`.
Host source validation resolves a symlinked project root before comparing its
authored inputs with the bootstrap inventory.
An inline `toolContract` requires no declaration module or discovery loader.
Its executor paths resolve from the Pack source; referenced declaration modules
retain their own relative-path base. Both forms use the same pure lowering and
native tool registration.

A command declaring a `root` input receives the CLI-selected project root for named
flags; `--input` remains an explicit validated object. Use Pack authoring and root
selection operations; no Entry install tree or command-specific registry remains.

| Concern | Owner and existing seam |
|:--|:--|
| Product commands, Shell, connection credentials and discovery | Product plugin and its command executor; no product module loader or credentials in Engine live status |
| Backend/frontend plugin assembly and cleanup | Native root plugins, explicit frontend module projection and Cordis Fiber; the product owns its Host |
| Project server on an existing Host | `createDevKitWorkspaceProvider({ hostBinding: { backend } })` or `createBrowserCapture().open({ host: { backend } })` |
| Browser navigation, observation and capture | `BrowserCarrierAdapter` lends an exact Page/Frame; Engine releases the lease without closing its owner |
| Embedded persistent live control | `runLiveDevDaemon(..., { carrier, carrierRun })`; the embedding process owns adapter startup and disposal |

> [!IMPORTANT]
> A carrier lends a browser target, not a BackendHost. The detached live daemon
> still runs its project server in a child process and cannot borrow an
> in-memory Host through this seam. A product requiring one shared Host must
> use the process-local host-binding path. Do not claim that adding a carrier
> establishes shared Host ownership. Add an Engine interface only when an
> executable consumer demonstrates a missing product-independent capability.

DevKit exposes `BrowserCarrierAdapter` from the public package root for an
already-open display host. The adapter returns a
generation-bound `BrowserCarrierTarget` with the exact `surfaceId`; DevKit
never chooses a page by URL or array position. A successful `attach()` returns
the stable owner `Page` plus an explicit `BrowserExecutionTarget`. For a borrowed
lease, the execution target is the exact child `Frame` and its `surfaceSelector`;
navigation, App/World observation, and runtime witnesses stay in that Frame,
while PNG capture uses the owner Page only for a temporary compositor envelope
around the exact iframe. `close()` releases only that lease and never closes
the display host. The caller supplies an already-open browser/page; the
borrowed path never launches another browser or window. The carrier owner is
responsible for authenticating any cross-process access. Electron, CDP,
discovery files, and product-specific transports are not part of this contract.

Pass `carrier`, `carrierRun`, and `carrierGeneration` to
`createBrowserCapture().open()` with `headless: false`. Headless sessions do
not call the adapter. If the adapter returns a private-browser fallback, the
existing private browser path remains the fallback; an attached owner page is
never silently migrated to a second page. The report records `carrier`, an
explicit `carrierFallbackReason` when applicable, and the exact `carrierTarget`
for identity correlation.

The persistent `live-dev` owner uses the same seam when it is embedded in a
process that owns the adapter: call `runLiveDevDaemon(root, port, sessionFile,
{ carrier, carrierRun })`. The daemon creates one service/run identity when the
caller does not provide one, passes the current generation to each browser
session, and publishes the selected carrier and exact target in live status.
Stopping closes the daemon's own resources and resolves its promise, including
when stop arrives during browser startup. Only the detached CLI entrypoint exits
its process; the embedded service never exits the product owner.
Daemon and project children always launch the package's own CLI artifact,
including when a plugin or library caller has a different process entrypoint.
The CLI preserves deferred command imports in its emitted chunks. A daemon opens
its browser capture only after the actual project child reports readiness, so a
failed project retains its native diagnostic and control endpoint without first
loading the browser/renderer closure. Stop fences capture adoption while its
module is loading.
`startLiveDev()` remains the detached CLI boundary; functions cannot be
serialized through its child-process environment, so it stays on the existing
private browser path until a caller supplies an in-process adapter bootstrap.

The one-shot `runBrowserPreviewHost()` and
`runBrowserResourcePreviewHost()` functions accept the same `carrier`,
`carrierRun`, and `carrierGeneration` in `BrowserHostOptions` for visible
recipes. The borrowed page is observed before navigation and kept for the
visible capture; replay remains the existing private headless page. Closing
the operation releases only the borrowed target. Hidden recipes never query a
display carrier. Both owners therefore share `acquireBrowserCarrierPage()`;
the older Tool carrier route remains the higher-level lease/consumer protocol,
not a second page-selection implementation.

These Browser Host functions are exported from the DevKit package root. The
higher-level `PreviewHostRequest` remains a serializable Tool request and the
current `runPreviewHost` route is retired/consumer-routed, so it deliberately
does not carry a function-valued adapter through a POD command payload. An
embedding owner that runs the one-shot Browser Host in-process passes the
adapter through `BrowserHostOptions`; the normal CLI boundary continues its
existing private fallback until it has an explicit process-local adapter
bootstrap.

Consumer integration probes belong to the embedding application. They must
correlate an externally owned Page, the exact lease/target, and decoded capture
pixels, and verify that release preserves the borrowed browser. DevKit's unit
contracts do not replace real browser integration evidence.

### Borrowed Host composition

`createBrowserCapture(root).open({ host: { backend }, ... })` can also
borrow an existing native BackendHost for its own main-thread project server.
`DevKitHostBinding` is exported from the public DevKit root. Backend services stay
in that existing Host. Optional `frontendAssembly` supplies a connection projection;
`frontendModule { specifier, export?, prepare? }` supplies its immutable executable module. An optional native `prepare` export starts in the frontend Context before its Host connection; its owning generated lifecycle awaits platform retirement after closing the connection. Browser default startup retains the existing path.
Program identity is not a module path. Select one root source: a project frontend
root and an external frontend root cannot silently override one another.

Closing the capture releases its own sockets, projection and native contributions.
It preserves the backend, transport and peer sessions. A default project binding
is exclusive; explicit per-connection projections support independent workspaces
and Play targets. Reports must match the currently admitted revision and generation.

## Engine workspace provider

`devKitWorkspacePlugin` installs Engine project/preview and live-run tools on an
existing BackendHost's ToolApi. Activate it before optional presentation plugins:

```ts
import { devKitWorkspacePlugin } from '@forgeax/engine/devkit';

const fiber = await backend.context.plugin(devKitWorkspacePlugin, {
  hostBinding: { backend },
  carrier: () => ownerCarrier,
});
await fiber.await();
```

The plugin exposes `engine.workspace.capabilities` (serializable descriptions)
and `engine.workspace.call` (`{ operation, args }`) through the Host's admitted
transport. Both browser and CLI clients reach the same Engine handlers. The
embedding transport must authenticate remote callers; the plugin uses its
trusted caller identity, never a client-supplied connection ID. The optional
`authorize({ operation, args, caller, signal })` policy wraps the registered
handlers, so direct ToolApi and transport calls enforce the same target policy. Unloading a UI
Fiber does not revoke domain tools. Disposing this plugin revokes its tools,
closes its workspace while independent runs continue and its borrowed Host
remains usable.

The Host's `engineWorkspaceForCaller` capability resolves an admitted frontend to
one ordinary Engine runtime. Each `view-frontend` connection opens an independent
session; its headed `forgeax-workspace:<sessionId>:<targetId>` connection resolves
back to that same owner. Explicit target queries resolve the owning runtime,
while a frontend cannot redirect a project operation into another session.
The CLI's workspace remains independent. Each runtime retains one current
project and one Play. Refresh replaces only that session's browser generation;
frontend disconnect releases its connection contributions without closing its
project or any independent run. The Host plugin disposes all sessions together
at teardown. Admission is bounded to sixteen session owners.

`engine.asset.inspect` inspects the active workspace catalog, including published
Scriptable Pack outputs without a disk Pack index. It returns that publication's
asset and source path without re-evaluating authored code. The project App reads
its current Registry payload; Mesh metadata includes geometry counts, bounds and
material slots without transferring vertex/index buffers. For a direct
`.pack.json` source with the producer's explicit `packageId + sourceKey` identity, DevKit adds only the inspected GUID's authored payload or
instance `effectiveValues` as
`meta.properties`, retaining current Registry facts in `meta`. It requires the
Pack output GUID to match the Catalog GUID and reports a structured source
failure rather than showing empty properties. Internal delivery containers retain their live Registry inspection without
inventing an authored output key or source revision from the filename. Direct provider calls without a
session handle retain offline Pack inspection, including source identity and
revision. ScriptablePack inspection does not re-evaluate `build`. Rebuild tools
are advertised only when the provider supplies a build owner.

`engine.run.start/status/observe/reload/stop/capture/verify/eval` reuse the live-dev
lifecycle with independent resources. A sealed run is driven and checked; scene
inspection there goes through `eval`.
They are available through the same ToolApi and `forgeax engine run ...` CLI.

| Boundary | Contract |
|:--|:--|
| Execution | Detached Engine process and private browser, headless by default; no presentation carrier injection. CLI exit and workspace disposal do not stop it. |
| Inputs | Copy dirty project files and the resolved installed dependency graph, including a selected local Engine binding; dependency files follow each package's npm publish payload (`files` / ignore rules), not its whole checkout. Recheck consistency before starting. No mutable source links remain. |
| Identity | One active run per physical project directory. Run storage canonicalizes existing directory aliases, so CLI paths and accepted workspace paths discover the same owner. `runId` identifies the run and `inputVersion` hashes the snapshot. Repeated start reuses compatible execution; stop/start selects new inputs. Reload resets runtime against the same snapshot. |
| Observation | `observe` reads cached status, latest timestamped PNG and at most 100 log entries of 4096 characters. Sequence bounds and `droppedLogs` expose gaps. One producer per run samples at most once every five seconds, with a 4 MiB PNG limit. |
| Authorization | Private control token stays in the mode-0600 session file. `runAccess: 'observe'` rejects every run operation except observe through both ToolApi and transport, regardless of caller-supplied arguments. Frontend callers are also observe-only. |
| Cleanup | Stop closes execution and deletes its input snapshot; capture artifacts remain in the existing artifact directory. Failed startup is inspectable and explicitly stoppable. Concurrent daemons cannot claim the same run. |

The Vite development host sends complete responses for large external JavaScript
chunks under `dist/` that page and Worker realms import together. Chromium can
fail partway through a revalidated cached body. Vite retains its transform and
serves the source map on demand.

Runtime state lives under `FORGEAX_RUNS_DIR` or `~/.local/share/ForgeaX/runs`,
outside the authored project. Snapshot inputs omit Git metadata, `node_modules`
(rebuilt as a copied dependency graph), `.forgeax` state (local Engine binding is
resolved into that graph), harness/worktrees, agent tooling mounts (`.agents`,
`.claude`, `.codex`), TypeScript `.tsbuildinfo` compiler caches (including dependency
payloads) and generated artifact/coverage folders. These reserved
folders must not contain authored runtime inputs. File copying and hashing stream
through bounded buffers; cancellation stops preparation and removes partial output.
Snapshots are read-only input files, not a security sandbox or a guarantee of
network/time determinism. Capture results carry the run and input version.

Ordinary `forgeax dev` retains workspace-following development behavior.
Its explicit `startLiveDev(root, { inProcess: { signal, carrier, onStart } })`
seam remains available to embedding consumers, separately from independent runs.

BackendHost is a Node plugin container inside the resident process; FrontendHost
runs in each actual browser realm. Page loss fails that page's workspace session,
without disposing the backend or replaying the page. The generated workspace
subscribes to backend assembly changes and applies them to the same frontend
Host; workspace projections exclude game roots.
Browser creation and final
closure belong to the explicit embedding owner.

`createDevKitWorkspaceProvider()` is the production project bridge for a
resident workspace client. It starts the project Vite server with the existing
`devKitHostBridge`, then returns a serializable project handle and a provisional
headed target URL. A consumer may navigate its Page or iframe to that URL.

To measure target startup, set `FORGEAX_WORKSPACE_TIMING=1` before `backend start`.
The backend writes one structured `[forgeax.workspace.timing]` log line at each
stage, including elapsed and previous-stage milliseconds for the exact target.
With the same flag, `[forgeax.vite-config.timing]` breaks down configuration
and Vite's server hooks; `[forgeax.pack-startup.timing]` and
`[forgeax.catalog-build.timing]` separate Pack startup, source scanning, and
Catalog projection. These lines help identify repeated work before changing
startup behavior.
After opening a project or refreshing its lost page, run
`node scripts/workspace-timing-report.mjs /absolute/backend/root` from the
Engine checkout. The report groups completed targets and shows median and range
for project facts, Vite configuration, Vite server creation/listening, Catalog
readiness, and browser readiness. A healthy refresh keeps its target and emits
a new browser-ready event; a guarded terminal recovery creates a new target.
Compare those lifecycle events instead of equating navigation with Engine startup.
The timer begins when Engine opens the target and ends at its browser-ready
event; time spent reaching View's resident entry is outside this timer.

Frontend plugins in the generated document consume `engineWorkspacePresentation`
to obtain the exact canvas and game UI container. The consumer owns placement,
visibility and restoration; it must not navigate another surface to the same
target. The generated page hosts App/World/AssetRegistry/renderer capabilities
and reports readiness through the same Host transport before `assets.list`,
`asset.open`, camera, capture, or close commands are published.

```ts
import { createDevKitWorkspaceProvider } from '@forgeax/engine/devkit';

const workspaceEngine = createDevKitWorkspaceProvider({
  width: 1280,
  height: 720,
});
// Provide workspaceEngine through the embedding application's native plugin.
```

```mermaid
sequenceDiagram
  participant V as Target document
  participant H as Engine Host transport
  participant N as DevKit provider
  N->>H: publish workspace command topic
  H-->>V: command in the existing WebSocket session
  V->>V: App/World/AssetRegistry/renderer operation
  V->>H: request serialized result or PNG canvas frame
  H-->>N: result service
```

Progressive project admission returns the backend-owned preparing session before
source and Catalog work completes. The request signal governs admission; after
that return, session close or provider disposal cancels preparation. Successful
ToolRun settlement ends its request signal without retiring the admitted project.
Individual capability waits retain their own operation signals.

The provider never launches Chromium, Electron, CDP, Puppeteer, or a second
renderer. App/World objects and scene instances stay in the browser realm;
only project metadata, target identity, operation results, and the canvas PNG
cross the Host boundary. Abort signals publish a cancellation command and the
page drops late results. The existing open-command ID fences browser preview
operations and cleanup, so a queued old close cannot destroy a replacement.
Browser disconnect rejects in-flight commands; a healthy refresh may admit a
new browser generation after retirement. A known terminal failure still requires
guarded recovery. Neither path replays writes.

Concurrent previews have separate Engine target identities and Apps inside the
same browser Host. The provider retains handles and pending results; actual
entities and component data stay in each World. The browser plugin returns
bounded live queries, never an authored SceneAsset mirror or panel filter rules.
A preview execution failure rejects that target's operations; a document loss
retires all resource previews in that document before replacement readiness.
A preview failure requires explicit cleanup; neither path replays operations.

Resource Mesh previews whose slots all use Engine's neutral default material
use a contrasting opaque camera background while retaining canonical environment
lighting. Authored material slots retain the environment backdrop. Explicit
transparent output takes precedence. This presentation belongs to the resource
preview owner and does not change Scene or game rendering.

Editor Play allocates a distinct game page on the existing project resource
server and BackendHost. One project server owns the Pack publication, source
revision, cookers, program preparation and HTTP resources for both pages. Its
authenticated connection receives a game projection
without the parent workspace frontend root. The original editing World remains
intact. Stop releases only the game page admission, socket, projection and runtime
resources. It does not close or recook the project server. Each Play validates
current project/Engine inputs and performs strict source admission; changed code
requires reopening the project. Game programs prepare on first Play and are
reused for the accepted revision. Independent CLI runs retain their separate
fixed-input snapshots.

The workspace retains the presented Play owner until its cleanup acknowledgment
succeeds. A failed close retains the same identity, and public stop shares the
existing mutation queue with start and project replacement. A real disconnect
rejects pending close waits even after an earlier target failure; the retired
session reports unconfirmed cleanup instead of completed native cleanup.
The initiating request's AbortSignal cancels preparation before a Play target exists.
Before browser readiness, Play publishes its page surface without a World ID.
The authenticated handshake supplies the real World; operations wait for it.
Once published, a starting Play retains its page admission and presentation through the
initial readiness wait before Stop requests native cleanup. Missing readiness is
not proof that the browser has no resources: it may still be importing modules.
The generated document imports its entry independently of animation callbacks,
so a Play hidden during preparation can still initialize and acknowledge cleanup.
A readiness failure remains a failed Stop with the same target retained.
Play forwards the session's browser generation; a previously connected game can
retire after document loss without waiting for a replacement handshake.
Parent refresh retires its still-starting Play without waiting for the discarded
child document's first handshake.
The shared project server materializes an OS-assigned loopback port when no
port is specified (or `0` is requested), then bind it strictly. Vite's default
port fallback must not silently reuse another target's address.
Default readiness waits up
to 120 seconds for renderer initialization; ordinary commands retain 30 seconds.

### Progressive asset thumbnails

`engine.assets.thumbnails({ projectId, guids })` reads at most 32 unique assets
without waiting for rendering. Rows are `queued`, `cooking`, `ready`, `failed`, or
`unsupported`; ready rows include a 128x128 PNG data URL. `thumbnailEpoch` on the
existing workspace state topic announces progressive changes. View consumes this
ordinary Engine capability and owns only its grid presentation.

One project queue checks DDC entries with eight concurrent disk reads, then uses
one lazy, sandboxed browser page and retained App/Renderer/AssetRegistry for the
misses. It serves through the existing project Vite server, shares the normal
resource presentation and SceneAsset preview owners, and releases each subject
lease after a completed, ready FrameReceipt and renderer-owned pixel readback.
It does not rebuild or navigate per image. Static assets need one ready frame;
VFX samples 30 deterministic frames. The browser retires after 30 idle seconds,
on project replacement, failure, or cancellation; each capture has a 90-second
process deadline. Unrelated failures do not stop healthy assets.

Verified immutable PNG entries live in `.forgeax/ddc/v2/thumbnails`. Their key
contains the Preview preset, actual Engine producer byte identity, and only the
subject's recursive current publication closure. A cache hit needs no browser.
Corruption regenerates the exact entry under the DDC lock. Catalog refresh clears
visible readiness before asynchronous key comparison, preserves unchanged ready
entries, and fences late captures from superseded subjects or projects. The DDC
remains disposable; source files and Catalog publications retain authority.
Asset-only Pack edits publish through the existing Catalog update path even
when View uses an immutable external frontend. Plugin/program edits retain
the frontend replacement contract; restoring an asset source also republishes
its original content instead of being mistaken for an unchanged startup input.

The browser regression in `__tests__/workspace-thumbnails.test.ts` runs in the
DevKit runtime-browser gate (`pnpm test:browser`). It checks real transparent
pixels, progressive completion, one reused carrier and reopening without a
carrier. `FORGEAX_THUMBNAIL_EXTRA=42` adds 42 distinct material publications for
bulk measurements; the JSON and PNG evidence is written to
`artifacts/preview-thumbnails`. Project startup/cook, image generation and hot
reopening are reported separately. `FORGEAX_THUMBNAIL_BACKEND=software` selects
the existing software browser launch profile for headless validation.

Workspace capture is injected into `createEngineWorkspaceAppPreview`, so an
active Engine camera draft rejects capture before the canvas hook runs. The
requested target extent sets high-DPI CSS sizing. Native browser resize delivery
and `preview.resize` both use App's shared drawing-buffer policy, preserving its
device limit, host budget and hidden size retention. Capture waits
for a frame newer than the last resize, scene
or camera mutation. The generated page projects the existing Engine-owned
SceneAsset and resource preview owners for supported asset kinds; unsupported
kinds return an explicit `engine-workspace-preview-capability-unavailable`
error instead of being advertised as supported.

This is a public production seam, not a claim of full joint acceptance. The
repository unit tests cover provisional URL publication, readiness admission,
identity fencing, cancellation, page-loss cleanup, camera/preview routing,
and canvas-PNG serialization. A real project iframe, physical GPU adapter,
background CLI connection, and cross-repository App/World/Cordis assembly
still require consumer integration runs and matching frame evidence.

This process-local option currently requires a capture-owned project server.
An external `serverUrl`, prebuilt HTML, resource bootstrap, build output, and
Worker execution cannot accept it. In particular, detached live-dev still owns
its project server in another process; passing a carrier does not transfer a
BackendHost or a Catalog across that boundary. Ordinary calls without `host`
retain their existing behavior.

## Carrier

Import service admission and migration primitives from
`@forgeax/engine-tool-runtime`.

`createCarrierProviderService` owns an authenticated, ephemeral provider
process. It exposes only POD carrier routes and keeps no provider registry after
`close()`. Consumers validate descriptor and recipe digests before execution.
A provider exit after `started` returns a structured terminal failure and never
migrates the run to a private executor.

<details>
<summary>Ownership boundary</summary>

DevKit does not own World, Renderer, Canvas, Context, Fiber, RHI events, a
second operation registry, or a replay backend. The host supplies capture and
backend factories; Engine supplies the actual rendering and replay behavior.

</details>

### Opt-in GPU timing in a generated host

For an explicit capacity experiment, `?forgeax-dynamic-mesh-budget-bytes=536870912` forwards 512 MiB to App in either execution placement. Omission retains the Renderer default of 64 MiB; Render rejects invalid values rather than clamping. This changes capacity, not rendering quality or admission/retirement behavior.

`?forgeax-texture-mip-skip=2` forwards `textureMipSkip: 2` to App and takes precedence
over the build-root value. Omission keeps that value or the default of 0. App
rejects values outside the integer range 0..32. The WeChat host forwards the build
value without a URL override. Frontend plugins activate after App creation, so
projects select this policy through the build root or host URL.

Use `?forgeax-gpu-pass-timing=1` to pass `gpuPassTiming: {}` into `createApp`.
For the browser opened by `forgeax dev start`, set
`FORGEAX_GPU_PASS_TIMING=1` on the command. The live owner uses the same query
on its first page and after reload. Omit the opt-in to leave timing disabled.
App retains worker-capability admission. A runtime plugin can
subscribe to Renderer `frame-submitted` events and observe their original
receipts. Preserve partial, unavailable, and failed statuses when reporting
measurements; pass durations are not end-to-end frame latency.

For a generated project player using App execution, add
`?forgeax-geometry-lane=direct` to pass `execution.diagnostics.geometryLane: 'direct'`.
Removing it, or using `automatic`, retains ordinary lane selection. This switches
the diagnostic geometry lane in the same build; it does not change the selected
Engine/Render Workers, project configuration, or rendering quality settings.
App forwards the diagnostic to the selected rendering realm, including execution
with both Workers disabled. Resource previews and bound workspace hosts that use
the local App entry without `execution` do not consume this parameter.

For bounded CPU capture in the main realm, add `forgeax-cpu-profile=1`. The
generated host creates one Profiler, provides it as the optional Cordis
`profiler` service, and passes the same instance to App. Plugins may inject
that service and start/finish a bounded capture through its public API. No
Profiler is allocated when the parameter is absent or different; requesting
it with worker execution fails explicitly. CPU capture frame IDs are local
to that capture and are not Renderer receipt frame IDs.

With CPU capture enabled, production hosts also expose the read-only
`globalThis.__forgeaxGameInspection.renderer()` observation already available
in development. Its `execution` field forwards `app.execution.report()`,
including the App-owned submitted/completed frame counts, in-flight depth,
high-water mark, and throttled tick count. Use these counters to distinguish
frame-credit throttling from callback or submission cadence. They do not
measure presentation latency or create another frame loop. Ordinary production
hosts without CPU capture do not install this observation surface.
### Capture policy regression

Run `pnpm -F @forgeax/engine-devkit smoke:capture` after building DevKit.
It uses a real browser compositor with a flat-canvas fixture: observation preserves
black pixels and runtime diagnostics, validation still fails, and an absent
checkpoint cannot become a successful observation. `dev capture` selects observation;
project/Preview capture keeps validation by default.
The live disk reconciliation gate uses `dev verify` to await and validate the
final revision's pixels and UI text within the existing capture deadline.
Validated composition waits for the Host startup cover to become hidden within
the existing capture deadline. A ready canvas beneath its cosmetic fade does
not yet qualify unobscured DOM/Shadow DOM pixels; observation and fatal
diagnostics retain the current surface.
The same real WebGPU fixture submits one frame and suspends its page animation callbacks:
capture must still return non-flat compositor pixels, without asking the game to tick again.

A visible Engine fatal diagnostic always fails both capture modes, even if an older
submitted frame and non-flat canvas remain and no browser error was emitted. Capture
preserves its PNG and the diagnostic in `runtime.fatalError`, with `ok: false` in the
run report. A terminal failure ends readiness/checkpoint waiting so startup failures
do not disappear behind a missing-frame timeout. The native-startup browser regression
in `src/__tests__/capture-startup-failure.e2e.test.ts` covers both sides of the first frame.

During initial capture readiness, a Vite dependency reload may invalidate the
document while adapter inspection is pending. Capture rechecks the replacement
document within the existing startup deadline; other browser failures stay terminal.

For a repository app using the canonical `vite build` entry, `readProjectFacts(root)` and `createViteConfig(facts, command)` expose the same project assembly used by the CLI. Keep the Vite config as an adapter; do not duplicate the plugin Catalog or bootstrap. `apps/showcase/palace/vite.config.ts` exercises this route.

For resource and workspace previews, DevKit verifies the packaged
canonical environment's source and Meta SHA-256 digests against its generated
cook receipt. `preview-kit-source-mismatch` identifies the file and expected and
actual digests. Regenerate and publish the complete Preview kit; an old receipt
must never identify a replacement HDR or metadata file. The default preview environment is generated from a compact procedural source.
Ordinary game builds and Play do not automatically admit Preview assets.

External frontend modules are trusted immutable product artifacts. Their `program`
is opaque; `frontendModule.specifier/export` is the compile input, and the supplier
owns the closure's asserted `codeRevision`. Changing that code requires a new
binding and page. While an external frontend module is bound, client HMR rejects
changes to project program inputs or modules in the active Vite graph; rebind and
replace the page to apply them. Unrelated watcher events, including dependency
compiler caches, do not invalidate the frontend. Actual delivered-byte
integrity belongs to the normal build inventory. A selected project frontend root
and an external frontend root are rejected together. Resident host source changes
require backend restart before dependent browser candidates can replace sessions.

The existing `rhi inspect` command accepts `--buffer` JSON with a resource ID, record layout, first record and count. It returns typed post-work `bufferRecords` with replay provenance through the same `rhi.inspect` operation; see [RHI Debug buffer inspection](../rhi-debug/README.md#structured-compute-and-ray-query-buffers).

`rhi read` (`rhi.read`) takes `--reads`, a JSON array of 1 to 64 reads, and replays them together. Each read names `resourceId` or `binding` plus `workIndex`, and optionally `subresource`, `records` (layout, first, count) and `image` (format/extent/offset/bytesPerRow, atlas `tile`, display `exposure`/`range`/`tonemap`, and a `png` output path). Each result is a per-read `CommandResult` with provenance, byte length, digest, records and image statistics; a failed read stays in its slot. See [RHI Debug images and atlases](../rhi-debug/README.md#images-atlases-and-hdr-texels).

`rhi timing` (`rhi.timing`) replays the artifact once with replay-owned pass timestamps and returns `timing.passes` (pass index, kind, label, work indices, `gpuNanoseconds`) plus `totalGpuNanoseconds`. It needs a replay device with `timestamp-query` and otherwise fails with `replay-capability-mismatch`; times rank passes on the replay device. See [RHI Debug per-pass timing](../rhi-debug/README.md#per-pass-gpu-timing).

## Selected tool sources

A package-owned Host frontend that declares `@forgeax/engine` is admitted against the Host's Engine graph. Generic presentation packages need not depend on Engine. Frontend aliases
select that graph across all physical Engine packages. An explicitly bound game graph
must resolve to the same package roots or equal runtime bytes; equal version labels alone
do not admit conflicting code. The failure is `host-assembly-invalid` before target boot.

### Earlier SDK installations

SDK manifest 1.11.0 distinguishes runtime/tool packages and records `viewCommit`. View is a
private built tool under SDK `tools/view/`, installed through `file:../../tools/view`;
only Engine and SDK are npm publication units. The existing
launcher and `project init` use `.forgeax/cli-runtime`, with dedicated `toolchain/cli-runtime`
inputs. Readiness requires matching input bytes plus the Engine CLI and exported View Host
Pack. Game template manifests do not install View. SDK init receipt 2.0.0 includes the
tool input digest; old or partial installations require initialization again.

The embedded View tool's file inventory in `scripts/forgeax/engine-view.mjs`
also owns its public Node probes and their local dependencies. Staging and test
fixtures consume that same inventory. Installed probes retain their failure
evidence helper; npm-pack tests load those helpers after removing the source
fixture, so a checkout cannot hide a missing published file.

`sdk install` downloads the exact npm carrier into a private sibling of its
target together with its exact-version Engine dependency. The carrier omits
Engine-owned bytes and records their relative `enginePath` in the existing artifact
inventory. Installation verifies the Engine version, materializes these files as
independent writable outputs and checks every reused file's byte count and SHA-256
before moving entries through private staging. This avoids a second complete SDK copy and preserves hard
links and relative symbolic links. The target must be absent or empty; temporary
download and staging directories are removed after success or failure.

### Target frontend ownership

A headed target samples the native `devkitWorkspaceFrontend` lease when the
project opens. Retirement of that service marks its frontend target lost; the
existing guarded recovery replaces the exact identity without replaying writes.
Independent game sessions do not borrow that presentation lease.

The existing development `__forgeaxGameInspection.renderer()` projection includes the
App-owned `lastError` alongside renderer state and execution receipts. A healthy World
and an alive renderer do not imply that the latest draw succeeded; this structured
failure identifies the actual owner when an ordinary frame cannot submit.

The initial live owner publishes its control session before admitting project work. Status queries during that publication report `starting`; they do not start a replacement without an accepted input baseline. Subsequent input reconciliation and explicit reload retain their existing owner and revision fences. The real startup-status regression delays only the first filesystem publication and exercises the public HTTP endpoint and project child under the original bounds.

Backend stop retains its 15-second process-retirement bound. A timed-out stop
names the existing backend log; daemon diagnostics trace native disposal, and
the SDK View consumer preserves that log and observed status. A surviving
claim is a failed stop even if an independent game remains healthy.
Project Host tool requests preserve a structured Host failure through the
existing `tool-domain-failed` terminal, including its native service and reason.
Cancellation remains a cancellation; an unavailable provider without a
structured Host failure retains the capability refusal.
On Windows, package operations reuse the owning pnpm entry and native executables run directly, preserving argument bytes without requiring another PATH shim. Portable program chunk names exclude filesystem path text, and their imports stay relative within the archive. Native concurrent publication accepts an existing identical program only after validating its complete module contents.

Development Engine capability resolution ignores Vite's `v` cache parameter when
checking identity, then reuses the first selected delivery URL for that capability.
Physical package copies and other query parameters remain distinct. Runtime import
tables use Vite's root-relative URL for project-local modules and `/@fs/` for admitted
external modules, so static and Pack imports share native module tokens.

## Operation naming and live discovery

Public names follow the [ToolRuntime naming contract](../tool-runtime/README.md#public-operation-names).
Pack source operations use `asset.source.*`, instance creation uses
`asset.source.instance.create`, and value application uses `asset.source.values.apply`.
Native preview IDs are `asset.material.preview`, `asset.mesh.preview`,
`asset.texture.preview` and `asset.vfx.preview`. RHI and Profiler commands retain
their API roots: `forgeax rhi ...` and `forgeax profile ...`; offline Preview
analysis is `preview.analyze` / `forgeax preview analyze`.

With a running backend, `forgeax help engine scene tree get --root <root> --json`
and `forgeax engine scene tree get --root <root> --input '{"targetId":"...","targetGeneration":1}' --json`
use the backend's current public owner. View operations similarly appear as
`forgeax view workspace pack reveal` and `forgeax view workspace summary get`.
Use `--input` for the operation argument object. Stopped or unreachable backends
leave offline built-ins discoverable; reading help never starts a backend.

## Collect and prepare gameplay pipelines

Run the real gameplay/settings routes through a live dev instance, read its current
revision with `forgeax dev status --json`, then export the observed device library:

```sh
forgeax dev pipelines export --revision <revision> --output assets/pipeline-library.json --json
```

The command uses the existing revision-fenced live inspection channel and writes JSON
recipes plus an adjacent `.receipt.json` containing source revision, digest, size, frame
and compilation counters. Missing coverage and failed exports are explicit. Export
outside a performance timing window because shader text serialization is diagnostic work.
`dev pipelines export --limits '{"outputBytes":536870912,"temporaryBytes":4294967296,"entries":65536}'`
changes only that action's finite policy; the receipt records the actual Renderer
policy. Failure publishes no partial graph and may be retried. Export describes the
retained live graph; whole-route collection must hold its dependencies throughout
the route. A final device cache snapshot is not historical coverage.

A session that starts with an installed library compiles every recipe in it, so a
plain export on top of that library lists them again whether or not the running
build still asks for them. `dev pipelines export --requested-only` lists only the
recipes a renderer asked this device for, through pipeline creation or library
selection; recipes compiled solely by preparation are left out together with
the shader sources and layouts only they reference. The receipt records the choice
as `selection`. The default export is unchanged.

Read that JSON in the project's build-root plugin and provide it as
`devkitAppOptions.pipelineLibrary`. The generated host emits a separate URL asset, loads
it before `createApp`, and carries it through either execution placement. Renderer
readiness awaits native asynchronous preparation. Inspect `pipelineLibrary` after loading
and gameplay to compare prepared work with newly encountered pipelines.
`devkitAppOptions.backgroundPipelineLibrary` is emitted as a separate
`background-pipeline-library.json` URL asset. Its fetch starts before the blocking library
fetch, a load failure only logs a warning, and the renderer compiles it after readiness
without blocking startup; observe `pipelineLibrary.backgroundWarmup`. The optional
`backgroundPipelineLibraryConcurrency` integer (1..4) sets how many native requests of that
background lane stay outstanding; omission keeps the hardware-based default, and a value
outside that range fails the build configuration instead of being clamped. See the
[WebGPU library contract](../rhi-webgpu/README.md#device-pipeline-library) for invalidation,
device compatibility, memory limits and driver-cache constraints.

During cooking, DevKit canonicalizes exact recipe identities even when the input
already contains `computeEntryModules`: shader source, sorted binding layouts,
expanded pipeline layouts, entries, constants and all explicit render state.
Top-level diagnostic labels do not split identity; first occurrence order and
labels are retained. Dependency indices are rewritten and original-source compute
entry aliases remain available for later ordinary requests. Distinct variants and
unique dependency rows are retained, including rows no retained recipe references,
except dependencies owned by the completed startup library that the remaining
background recipes and source-entry aliases no longer reference. Those dependencies
are omitted from the background output and every remaining index is rewritten.
After startup normalization, exact startup recipes are omitted from the background
output; their aliases and dependencies remain available. This removes duplicate
submission work, not gameplay coverage or map/settings combinations. The format
stays version 1. Driver compilation still runs on the target device.

The carrier provider consumes Tool Runtime’s `CarrierExecutionRequest` and
`CarrierStateMachine` directly. `createCarrierProviderService` adds the actual
authenticated HTTP boundary; there is no second local provider state facade.

Browser capture uses `BrowserCaptureOptions.backend` (`auto`, `software`, or
`hardware`) throughout commands, sessions and reports. `backendRequested` records
that choice while `backend` reports the observed adapter. Software rendering uses
the same `browserCaptureCommand` / `createBrowserCapture` APIs and
`browser-capture-*` failures; there is no separate software option or facade.

Direct JSON discovery uses Scene schemas for common transform, name, camera,
light and mesh components. Scalar and short-vector fields can preview directly;
asset references and unknown component fields remain generation inputs.
Explicit TS bindings are checked against the preview World's actual vocabulary.

Project cooker cache identities cross the build-process boundary as callbacks,
executed in the original owner process on demand. Unversioned cookers remain
uncacheable; identity failures propagate to the caller so DDC admission can fall
back without inventing a producer version.

With `FORGEAX_WORKSPACE_TIMING=1`, `forgeax.dev-startup.timing` records wall/CPU
intervals for owner readiness, input scans, host import, Vite configuration/server
preparation, Pack readiness, browser opening/navigation and first-frame admission.
Detached owners retain these intervals in `.forgeax/dev-startup.log`; their
project child keeps existing producer diagnostics in `.forgeax/dev.log`.
Intervals include `pid` and `startedUnixMs` for cross-process alignment; nested or
overlapping intervals must not be summed. Timing records omit URLs, bridge tokens
and exception contents. They do not change existing startup budgets or acceptance.

Live startup distinguishes pending input work from an explicit reload. A child
that has already accepted the latest compiler scope/version consumes that input
request after a fresh check; a newer edit or explicit reload still replaces the
runtime. Opt-in `forgeax.live-inputs.timing` records requests, compiler adoption
and covered requests in the detached owner's existing timing log.

Compiler filesystem analysis reuses the source snapshot's raw import syntax,
including type-only imports. The existing filesystem-call pattern and conservative
source fence remain unchanged; only duplicate TypeScript preprocessing is removed.

## GPU texture resource presentation

Authored Pack builds install the native `texture-generator` program cooker.
The same native texture resource surface opens a generator or its ordinary
texture output; it never creates a separate View renderer. The generator exposes
output selection, existing mip/layer/channel controls and preparation status.
Only explicit capture/thumbnail operations may request bounded readback.

## Compact offline delivery

Production builds keep automatic and enabled App-owned Worker entries.
`workers.engine: false` removes the Engine Worker and its Task Worker entry.
`workers.render: false` removes the Render Worker entry. `workers.kernels: false`
disables shared kernels while leaving Task Workers available for other jobs.
An override that tries to start a removed Worker fails explicitly. Consumer-owned
Worker URLs remain available.
Native local Engine bootstrap uses its already imported module without publishing
an unused remote bootstrap copy. Ordinary automatic placement is unchanged.

Single-HTML bundling emits the main entry and all discovered nested Worker entries
in one module graph, preserving compiler-owned shared chunks. Cross-namespace
static closure preparation also uses a shared multi-entry build. Static import
and re-export specifiers carry build-owned text relocations; each realm creates
and caches its native Blob module URLs. Bootstrap JavaScript URLs are also module
entries, so dynamic startup uses the same canonical dependencies as static imports;
plain fetch still returns the exact original resource bytes. Native ESM owns evaluation, live bindings
and realm-local state. Static source cycles are composed by the existing bundler,
not rewritten to application-level promises. Logical `import.meta.url` remains a
resource URL for relative assets. No custom module execution IR is introduced.

Single-HTML delivery automatically shares compression history across JavaScript
resources when it saves enough bytes. A bounded 1-64 MiB decoded closure uses
Zstd 19 with the small, licensed fzstd decoder embedded in the HTML; smaller or
non-beneficial closures retain independent gzip/identity storage. A shared frame
is decoded once, and every fetch/Worker transfer gets independent bytes. This
retains up to 64 MiB of decoded code transport until page disposal; it changes
neither module identity nor generated asset content. Large WASM payloads use the
same decoder only when Zstd beats their existing storage. Compressed delivery
documents, asset entries and bounded shader groups also use level 19; shader
groups retain their existing 1 MiB limit. No extra CLI option is required.
