# ForgeaX View

[Simplified Chinese](AGENTS.zh-CN.md)

View is an optional asset viewer, Pack authoring client and read-only observer of Engine AI runs.
AI is the primary user. Engine owns execution in a separate browser, normally
headless, with fixed project inputs. View owns its browser resources, workspace
API clients, frontend plugins and presentation. AI Display never hosts the game.

`node tools/view/start.mjs [--project G]` keeps the View
presentation and its borrowed launcher alive in the foreground. It publishes a
plain URL before asynchronously ensuring Engine's backend through H's existing
process manager. View resolves its matching Engine and own Host Pack; default H is a
shared system temporary workspace per installation. `--new-instance` allocates
a unique temporary H; explicit `--root H` selects a caller-managed instance.
Backend termination leaves the Shell available to start it again.
The Engine authoring package bundles its matching View as a private tool.
Use `forgeax project view --json` from a game project. Source startup resolves the
prepared contributor installation. Earlier SDK releases resolve their matching
Engine and View through their own `.forgeax/cli-runtime`.
Startup calls the public `ensureDevKitView` API directly. Use returned H explicitly
for instance controls. Low-level `backend start` and `view start` remain usable
separately. Normal file startup with omitted G never selects H as a
game; a fresh owner is unbound and an existing project remains authoritative.
Legacy low-level `view start` requires a compatible backend and still admits
explicit G, or H when H contains `forge.json`. Engine owns the single shared project/session;
ordinary plain-URL connections adopt it and only the selected presenter places
its document. Presenter handoff waits for exact old-frame retirement; embedded
project callers borrow only the elected presenter's broker for the identical
Engine runtime. An explicit project URL is an optional guarded switch command.
DevKit owns the durable known/recent project catalogue and Node-visible folder
browse; View consumes its structured results. Offline, connected-unbound and
connected-bound states retain one Shell. Users open their browser separately;
Play and independent AI runs require their own operation. The library path
borrows its caller's Page. View's launcher contract is product-owned, and H's
process manager remains the sole backend authority.

View `start` and `status` expose the owner-derived `presentationId`. A fixed URL
can survive replacement of its native admission lease; URL equality alone does
not establish presentation lifetime. Embedded consumers retain unchanged
resources and retire an old document before admitting its replacement.

Scene assets use the Scene page; other assets use their registered asset pages.
Use scene/preview names for state and targets, viewer for asset presentation, and
control for shared form tokens. [Page naming](README.md#page-plugins-and-names)
is the current terminology contract.

## Architecture consensus

> Keep the host thin and behavior in plugins. Prefer removing a concept over
> introducing another registry, lifecycle, or source of truth.

Read the dated decisions below newest first. A newer decision supersedes older
statements on the same boundary; unchanged constraints still apply. Proposed
behavior and experiments are not implementation evidence. Check the installed
Engine package exports/README and the matching implementation evidence before
changing a runtime boundary. The north star
is an index to these decisions, not a competing contract.

| Decision, newest first | Current authority |
| [2026-11-27 Default scene lighting](docs/2026-11-27-default-scene-lighting-design.md) | The viewport plugin presents controls for the lighting capability of the active asset-pack scene preview. DevKit creates and retires the temporary lights through the Engine App scene-preview hook. View reads and updates that owner through the existing exact-target workspace operations. |
| [2026-11-05 cloud material and volume texture inspection](docs/2026-11-05-cloud-material-volume-texture-design.md) | Engine returns bounded cooked cloud parameters and resolved instance values through asset inspection. View's existing asset page owns grouped read-only details and texture navigation. Texture inspection adds GPU atlas/slice/cube-surface modes for 3D sources; thumbnails use the cube-surface mode, and initial channel selection is RGB. This task explicitly authorizes the paired `vc-ue` Engine changes. |
| [2026-10-26 skinned resource previews](docs/2026-10-26-skinned-resource-preview-design.md) | Engine's optional native preview Fiber supplies rest-pose Mesh skin bindings and rigid weighted Material primitives, shared with thumbnails. Original asset bindings and material programs remain authoritative. View retains the existing exact-target operations, placement and input policy. |
| [2026-10-22 material texture references](docs/2026-10-22-material-texture-references-design.md) | Material Details shows the selected material output's declared texture dependencies from its captured publication, filtered by explicit Catalog kinds. These are deduplicated asset references, not shader slots or proof of sampled GPU bindings. Existing shared thumbnails and asset actions retain their owners; Engine remains read-only. |
| [2026-10-22 Mesh preview roam camera](docs/2026-10-22-mesh-preview-roam-camera.md) | The View viewport input Fiber samples isolated Mesh input in the document owning the borrowed Engine canvas, using the existing public target camera methods. Mesh clicks never select Scene entities. Restore finishes that document's camera transaction before committing the initial preview pose. Same-document Mesh panels retain their own input controller; other asset pages retain their current placement/input policy. Extends the native preview adapter without changing Engine camera or resource authority. |
| [2026-10-22 Material preview primitives and navigation](docs/2026-10-22-material-preview-navigation.md) | Engine's native Material preview Fiber owns sphere/cylinder/plane/cube geometry and object rotation through exact-target `preview.material.get/set/rotate/reset`. View owns icon selection and input: left rotates the object, middle pans, right/wheel dollies; Reset restores orientation and opening camera, retaining the primitive. No WASD. Supersedes the Material-specific navigation in the 2026-09-24 document; Scene remains unchanged. |
| 2026-10-21 mesh UV preview | Extends asset preview statistics: Engine's existing exact-target `preview.display.get` optionally projects one base-LOD UV channel and its bound publication, with an 8 MiB JSON limit. View owns read-only channel selection, full framing of referenced UVs plus the unit square, and local 2D pan/zoom with real overlaps preserved. Navigation reuses current-layout paths without Engine queries; no UV data enters workspace snapshots, no mesh parsing or 3D rendering moves into View. Hidden panels cancel reads and retain navigation; changed bindings reject stale layouts. |
| 2026-10-20 Scene triangle picking | View `scene.pick` requests exact triangle granularity on the submitted target frame; Engine checks every ray-intersecting mesh bound and selects the nearest supported triangle. Direct `engine.target.pick` callers retain bounds by default. Unavailable CPU geometry fails closed and does not change View selection. Supersedes the viewport selection precision in the unified frontend platform design. |
| 2026-10-19 Pack authoring drafts | Pack and DevKit own memory drafts, literal saves and explicit generation. View's Parameters panel and bound Inspector fields share one Engine draft and its sparse events. Runtime fields preview immediately; generation fields await Generate, and empty groups are hidden. Unexposed TS fields contribute the selected project/target, source revision, reflected schema and resolved binding to Agent context; unresolved nested paths remain unresolved. Parameter diagnostics use the existing Engine asset inspection operation. Extends read-only asset inspection only for declared author fields; independent runs and game observation retain their existing behavior. |
| 2026-10-19 embedded canvas selection | An embedded canvas borrows its retained Shell's Broker only when Engine's trusted resolver returns the identical runtime. Independent entries remain isolated; authenticated caller identity, stale-target rejection and connection-owned cleanup remain intact. Supersedes connection equality as the page boundary in the 2026-10-11 independent-session design. |
| 2026-10-18 texture inspection | Texture and Equirect pages expose RGBA, actual mips/slices, HDR display and directional environment projections through exact-target Engine operations. The Engine retains source and GPU authority; View owns controls and input. Supersedes the fixed texture quad presentation. |
| 2026-10-16 Engine operation history | Engine CLI/SDK command receipts and verified PNG artifacts persist without View. The optional native History frontend reads the accepted project's bounded public history APIs; it never replays operations, mirrors command state or starts a game. Runtime observation remains separate. |
| 2026-10-16 View presentation API | `view.workspace.presentation.*` reads committed Shell/PageHost and native Dock/drawer facts and invokes the same page actions as the UI. Backend routes finite request/reply lifetimes to one authenticated document and joins its bounded workspace summary; it retains no UI mirror. Runtime `tabs.get/select` bindings remain separate. |
| 2026-10-12 unified frontend platform | Browser default and optional MCP/Codex producers share one View mount; native platform Fibers own reversible realm behavior and retain public Engine/Host authority |
| 2026-10-12 public operation names | Domain IDs derive CLI/MCP names; authenticated backend CLI submits ordinary flat arguments through the workspace provider. Naming design: View Harness PR #20 |
|:--|:--|
| 2026-10-16 resource preview reuse and close | View reuses its admitted exact resource binding within one project/browser/catalog lifetime, coalesces concurrent navigation with cancellation leases, and publishes opening/ready/failed requests. Resource plugins detach superseded surfaces before exact preview.close; generic asynchronous PageController.beforeClose covers single and bulk close, retaining failed pages. Hidden pages retain targets. Optional display operations are discovered before use. Supersedes success-only opening in the 2026-09-21 asset-page design. |
| 2026-10-15 asset preview statistics | Mesh uses fixed viewport statistics with whole-overlay visibility; Texture uses a Properties information header; Material uses an independent Stats panel. All bound facts retain Engine assetBinding publication identity. Engine's optional native preview display Fiber owns wireframe, actual collision and bounds geometry through exact-target preview.display.get/set; View owns menus and defaults. No asset writes, expandable HUD, inferred Collider semantics or estimated GPU/compiler costs. |
| 2026-10-19 native asset inspection | Engine target-tools adds optional bounded `assetReferences` to `engine.entity.inspect`, resolving schema-declared shared asset handles and held Registry identities, including effective mesh material slots. View imports owner fact types and retains primary policy, controls and navigation; panels/core never read World. No query PluginAsset, dynamic program, dedicated Tool, runtime-Pack lifecycle or internal-Pack filter remains. `engine.asset.open` returns its exact owner and binding; preview close preserves identity until native cleanup succeeds and remains retryable on failure. Scene Tree shortcuts require one declared, resolved primary; asset names never navigate and separate folder/ExternalLink buttons browse or open independent asset pages. Unsupported controls stay disabled. PageType selects previews or generic details; details create no hidden preview. New-page menus use type labels and tabs use asset names. Supersedes the runtime mechanism and hiding rules in the [resident reference design](docs/2026-10-15-view-resident-asset-references-design.md); its frontend policy remains. |
| [2026-10-15 complete component overview and grouped Details](docs/2026-10-13-view-inspector-component-tree-design.md) | Every scene entity shares the read-only object header and a bounded overview of all returned ECS components, including entity-level data and transient markers. Each raw component has its own row; MeshFilter/MeshRenderer remain separate. Clicking a row clears search, opens All, expands and scrolls to that component without filtering other data or changing scene selection. The card geometry and independent scroll regions remain. Supersedes the 2026-10-13 entity-root/function tree and component filtering. Platform clipboard/visibility ownership and shared controls remain; the primary-type classifier stays in workspace-core and sibling feature dependencies stay forbidden. Engine remains unchanged and resource pages retain independent ownership. |
| [2026-10-12 all scene entity Details](docs/2026-10-12-view-entity-inspector-design.md) | All scene entities use grouped read-only details. Common shows the current entity's local transform and primary capability, with exactly Transform/Static Mesh/Materials for ordinary meshes. Its Inspector-local relationship tree and Scene-owned classifier are superseded by the 2026-10-13 component projection and workspace-core classifier. Engine remains unchanged; resource pages and missing identity/default-material facts retain their existing boundaries. |
| 2026-10-09 `dev:ui` Fixture Host | UI development uses the ordinary Viewer against a private same-repository Fixture Host. The Host, WebSocket transport, workspace broker and frontend plugins remain production code; only the Engine workspace provider supplies deterministic fixture data. Product source contains no mock data, demo props or fallback mount path. |
| 2026-09-24 runtime content | Content Browser consumes Engine runtime Pack tools on the exact project App. UI drafts and snapshots carry no execution ownership; independent run bindings stay read-only. Local validation is complete; paired PR checks cover the integrated commits. |
| [2026-10-11 independent View sessions](docs/2026-10-11-independent-view-session-design.md) | Fresh documents open independent ordinary Engine runtimes; headed reload retains its session. Broker and Display route by admitted connection; Pack receipts recheck the live project/source at acknowledgment |
| 2026-09-23 package host composition | Explicit `backend start --host-pack` selects View's packaged PluginAsset without adding a View asset to the game. The View Fiber owns its backend children and ToolApi commands; the host projects one frontend root per connection. Supersedes project-owned View host selection in the Engine 0.2 decision |
| 2026-09-23 Engine 0.2 PluginAssets | Native PluginAsset and Cordis lifecycle; its project-owned View host selection is superseded by package host composition |
| 2026-09-22 simple project entry and refresh | Known project intent opens directly from the returned URL. Refresh uses the resident View entry for exact lost-target recovery and starts a fresh Scene without replaying editing history; the 2026-09-23 Engine 0.2 design supersedes its direct refresh route |
| 2026-09-22 workspace experience | Per-URL project intent, exact-target Scene recovery and submitted-frame picking; View owns navigation policy, Engine executes semantic motion and camera transactions; verification status lives in the design |
| 2026-09-20 startup boundaries | Explicit backend, optional UI, independent Shell readiness and exact observation binding |
| 2026-09-19 independent AI run | Fixed run inputs, separate browser, read-only View observation; supersedes default AI iframe/carrier execution |
| 2026-09-19 Engine authority | Engine domain tools survive UI removal; plugins provide only the endpoints they implement |
| 2026-09-17 plugin contributions | Declared package contributions; older launch/carrier proposals defer to the decisions above |
| 2026-09-15 single BackendHost | One backend assembly per workspace host, not a global process singleton |
| 2026-09-13 project/assets and plugin inspection | UI and CLI consume Engine operations and exact project/target identities. Asset Tab replacement is superseded by the 2026-09-21 plugin page design |
| 2026-09-12 Host/Plugin | Static Catalog, backend-authoritative HostAssembly, Cordis lifecycle |

| Boundary | Working consensus |
|:--|:--|
| Asset reference cards and thumbnails | Scene and Mesh share the material-slot layout and 64px `AssetReferenceField`; Material reuses the reference field without inventing slot indices. Engine owns cached PNG generation; workspace-core supplies a cancellable thumbnail read helper and each panel owns its projection. Mesh reads native references from its exact preview entity only after matching the returned Mesh GUID and bound numeric material handle. Slot order and raw details come from its captured `assetBinding`. Material slots uses the Inspector group header with its own blue stripe and precedes Submeshes. Material's Texture references group precedes Passes and reads only its GUID-matched publication output, preserving first-reference order and filtering explicit texture/equirect Catalog kinds. Unknown dependencies report incomplete information; a bound preview never substitutes a newer inspection publication. Retained references survive wireframe display only within the same binding; unknown and builtin identities never navigate. Double-click or Enter on the thumbnail and the ExternalLink button use existing asset-open actions; single clicks and names do not navigate. Project, target, binding, Catalog and browser changes revoke obsolete reads; Scene additionally fences selection. Designs: [Inspector thumbnails](docs/2026-10-22-inspector-asset-thumbnails-design.md), [Mesh material slots](docs/2026-10-22-mesh-material-slots-design.md), [Material texture references](docs/2026-10-22-material-texture-references-design.md). Extends the 2026-10-19 native inspection decision. |
| Texture inspection | Texture/Equirect pages send `preview.texture.get/set` to their exact Engine target and generation. Engine owns bound source facts, selection validation and normal material rendering; View owns channel/projection controls, pan/zoom input and per-page form state. Equirect source mip 0 is distinct from internal IBL prefilter mips. |
| Operation history | `forgeax.view.page.history.frontend` owns timeline, pagination, details and saved-image choice. Engine owns durable invocation receipts and artifact digests. `view.workspace.history.*` delegates to `engine.history.*` with the accepted project root. Hidden pages cancel reads; new records do not switch the active tab. Frontend uses Engine owner types through type-only imports. |
| Project and run | Engine observes authored files. An AI run owns frozen project and dependency inputs; Scene changes do not update that run. The Engine run service owns lifecycle, capture and errors; CLI submits requests |
| AI Display | Runtime capture selects this document's Play or a read-only independent Engine run. The UI derives project root from the accepted workspace; `view.display.bind` can discover the current run once through `engine.run.observe`, then pins exact `{root, runId}`. Explicit API/CLI identities remain supported independently of Scene. Never follow a replacement run automatically. Preserve only the last accepted image on run retirement and mark it; a new binding clears it. Logs/identity are folded details. Hidden Play capture pages stop sampling; tabs, input, focus, resize, refresh, UI removal and View stop never control independent runs. Design: 2026-10-16 context-derived capture |
| Scene | A separate headed Engine workspace target owns App/World/Renderer, assets and camera. View owns key/button mapping, sensitivity, speed curves and pitch-limit preferences, and submits semantic camera motion through public APIs. Engine integrates motion and owns complete camera transactions and target-local orbit pivots; generic observation keeps its independent policy. Preview calls carry `targetId` and `targetGeneration` |
| Entity inspector | All scene entities share one read-only container with a bounded, independently scrolling overview of every returned ECS component. Raw rows are separate and include entity-level data and transient markers. Clicking a row opens All and scrolls the independent Details region to that component; categories restore their complete entity-level groups. These actions never change scene selection. View invents no component attachment or child-entity edges; Scene Tree owns parentId navigation and paginated structural reads. Workspace-core's pure component-name helper supplies the primary type to Scene Tree and Inspector; capabilities remain additive in Common/Object/Rendering/Physics/Animation/Media/Effects/Behavior/All. Schema defines enums, colors, vectors and collections; array length alone is not a vector type. View selection may retain multiple entity IDs, but Engine inspection/highlight/focus still addresses only the validated primary. Entity inspection remains exact-target and synchronously cancelled. Resource navigation requires an explicitly returned GUID; World handles, material defaults and binding versions are never inferred. Engine owns optional native asset-reference facts through entity.inspect; resource pages remain independent, and mesh tabs use the opened asset name. |
| Host and plugins | Engine domain plugins precede the selected View PluginAsset on the same BackendHost. `backend start --host-pack` selects View's package Pack independently of the game project; Engine resolves its module and native Cordis Fiber. View owns its backend child Fibers and a per-connection frontend root projection. Browser FrontendHost activates that root. The frontend root starts Shell and service pages before App bootstrap; the resident View entry can activate while a cold project opens. A healthy headed reload reactivates the same project/session/target after Engine retires old browser resources; known terminal failures use guarded exact-target recovery. Panels that borrow `engineWorkspacePresentation` start only when Engine publishes that exact service, so no pending presentation Fiber blocks native root activation. A changed root revision requires a fresh frontend environment; child removal and restoration use Cordis ownership, not in-place HostAssembly replacement. View disposal revokes its children, tools, connections and projection without updating the Host assembly. A UI-only plugin has no empty backend/API/CLI counterpart |
| Panel home and presentation | Each claim declares page home (`pageType` plus page dock layout) or Shell-bottom home (`layout.order` only), which defaults to the Shell's bottom edge drawer and collapsed tab strip. Shell-home panels may move from that edge into a page while retaining the same claim and mount host; closing their page returns them to the Shell bottom edge, and page-type retirement reconciles the surviving Shell claim after its Dockview unregisters. Page-home panels remain owned by their page. `presentation.get` derives each panel's page/Shell owner and grid/edge/floating/popout location from the live Dockview instance and panel, without a second placement store. |
| State and presentation | Shell brand, document tabs and preferences share one navigation row. Theme preference defaults to system, resolved from host appearance when supplied and OS otherwise; explicit light/dark overrides it. Content Browser generates asset references from the accepted catalog and project snapshot; an optional platform conversation capability appends them to the host draft without submitting. View keeps bindings, selection and presentation snapshots. `view-workspace-core` stays React-free and owns no UI; `view-components` stays workspace-agnostic. Product plugins own their React panels and compose the two foundations. No duplicate project watcher, asset registry, scene graph, camera ledger or runtime. Engine owns catalog source locators and configured project assetRoots. Content Browser projects only sources inside those directories, including Pack and HTML inventory; external and generated sources remain in the Engine catalog for other consumers. View has no directory-name default or parallel asset-root configuration. Every asset-preview panel owns its DOM container and hosts its dedicated Engine type-preview surface through the public `createSurface` contract. Engine owns the canvas; View borrows the exact Scene surface into its exclusive viewport, never cloning or sharing it across asset tabs. Bound preview properties consume the Engine owner's `assetBinding` snapshot and retain its publication identity. Authored asset properties consume `asset.inspect`; kind facts come from that inspection's identity and meta, not extra inspect operations. Render actual Engine data; report missing capabilities explicitly; sample data belongs only to the explicit UI demo |
| Ownership and failure | Creators dispose resources; borrowers do not. UI unload preserves domain calls. Healthy browser refresh keeps the project/session/target and advances browserGeneration only after Engine retires old previews and Play. View restores borrowed canvas placement before removing its container, retains the existing Play iframe and its native frame scheduling until cleanup acknowledgment (unselected Play is transparent and ignores pointer input), and never creates a retiring Play in a replacement browser. The Scene preview stays hidden while an adopted Play is starting, including after Stop revokes Game observations; it resumes only when that Play becomes ready or retires. Known terminal failure uses the resident entry to request a new Scene only after Engine validates the exact lost target. Never replay writes, input or Play. Independent runs are unaffected |

The optional embedding helper `startView()` creates one BackendHost when none is supplied; its generated
browser document creates the paired frontend host. Supplied `backendHost` and
`frontendHost` are borrowed. Node FrontendHost requires explicit `frontend: true`.
The default CLI uses the resident Engine owner rather than that embedding helper.
Legacy low-level `view start` submits explicit `--project`, or a backend root
containing `forge.json`, before returning its plain URL. Normal `start.mjs`
publishes the independent Shell first and submits optional explicit G through
`ensureDevKitView`; omitted G never selects H.
The workspace frontend plugin owns the resident frontend-authenticated API connection
and confirmed project intent; embedding without that endpoint borrows its transport.
Refresh transfers the exact lost project through the resident View entry and starts with default pages,
selection and camera, not historical resource tabs, layout or Play. Saved files and
theme/language remain. The departing document must not bootstrap a new renderer.
An explicit `view project open`
admits the project through the same shared Engine workspace owner; the selected
presenter places its exact document while other connections observe it.
An independent entry document consumes only the confirmed project intent and opens its own Engine session through the trusted caller resolver; it never navigates to another live document's target URL. Healthy reload retains its exact session. The Shell's Broker owns page selection/resource opens. An embedded canvas borrows that Broker only when Engine's trusted caller resolver returns the identical runtime owned by the retained Shell; independent entries remain isolated. Page inventory and presentation retain the Shell connection identity, and the Broker retires after its last connection. Display owns per-connection bindings, and Pack receipts revalidate the live page/project/source revision. React consumers share its projection. Shell mounting needs no
canvas; only the viewport surface waits for Engine presentation. A confirmed
project gates pages declared with `context: 'project'`, including Runtime capture; the required
project dialog appears when neither a remote open nor tab recovery supplies one;
it is modeless so artifact pages and workspace navigation remain accessible;
opening a project never starts or rebinds an independent Engine run. Startup, project
opening, browser attachment and run observation are separate operations.
The workspace frontend composition owns the existing Play presentation Fiber;
viewport panels borrow its placement, so panel removal preserves the game document.
Bootstrap only constructs the host and platform; new behavior belongs in plugins.
Workspace document navigation belongs to its explicit `workspace/document-navigation`
module, not the Engine Host platform module.
Ordinary game platforms omit it, including their retained program namespaces;
Play continues to load its Engine-owned URL through the existing iframe handle.

Every capability has a native Cordis owner: declare dependencies with
`inject`/`provide`, register contributions and their inverses through `effect`,
and revoke them with the owning Fiber, including optional diagnostic observers
and animation callbacks. Prefer existing plugins; API/CLI and UI
are consumers of the same domain implementation. Pure helpers, ECS queries and
frame execution stay on their direct data paths. Hidden panel observations release active read leases and preserve UI state. Controlled asset previews yield
continuous rendering when hidden; their Engine plugin preserves queries and
explicit capture. Game execution never adopts this presentation policy.

The resident View workspace registers `view.workspace.*` ToolApi operations
under its native backend Fiber. Public operation IDs determine CLI paths and MCP names. The authenticated Engine backend CLI can submit a flat operation argument object; the workspace adapter creates the ordinary request and applies the same owner authorization. Frontend callers retain the explicit workspace envelope. Its frontend transport and Engine CLI workspace
call enter that provider, which invokes the same View workspace owner before
delegating domain work to Engine. The older `forgeax-view workspace` transport
client remains available; its wire service routes through this provider on a
running View. This does not change project-root plugin discovery or startup.

Standalone HTML file pages use a PageHost file request and project-scoped file
service. Their sandboxed DOM preview and viewport controls belong to the HTML
View plugin and never borrow an Engine canvas or synthesize an asset GUID.
Editing and asset previews adopt exact Engine surfaces; missing adapters never
trigger a URL-to-iframe fallback. Each asset viewer tab hosts a dedicated
Engine type-preview surface in a panel-owned container in that surface's document,
or fails closed; it never borrows the Scene viewport owner canvas. With isolated
documents, View's preview-surface adapter mounts inside the retained Engine
document and borrows its iframe's placement without changing its parent or lifetime.
The canvas-local input Fiber installs the receiver; requests validate the parent,
project, session, target/generation, World and browser generation. A fresh owner
read admits a mount when the child's subscription trails the open receipt. The
adapter coordinates Scene/asset placement and awaits detach before preview.close.
The Scene viewport may place
its exact same-document surface in normal DOM flow, restoring its original parent,
sibling position and presentation attributes before panel disposal. Target/generation
checks do not depend on placement mode. Only the Engine-created Play target gets
a new document through `FrontendPlatform.createFrame`; its connection-owned
presentation Fiber disposes the handle after Engine cleanup. Viewport panels only
borrow placement. The browser producer navigates normally; the MCP producer
delivers isolated source bytes without navigating loopback. AI Display never loads the AI execution URL. Browser configuration uses ordinary browsers with no implicit View startup or duplicate game. An explicitly selected MCP Apps producer may host the same View in isolated documents; its native platform owns byte delivery and presentation, with no Codex branch in domain owners. The explicit borrowed-carrier library
seam retains its broker authority for independent embedding consumers; it needs
the real caller-owned Page in process and is not the AI run path. Cleanup must
preserve borrowed Page/browser resources and must not navigate a user's new page.

The `forgeax-view` binary is a thin workspace API client using an explicit
endpoint/token and the same operations as the frontend. Independent AI control
uses Engine CLI and its authorization. An endpoint or URL cannot supply a Page.
The View host resolves its static UI from the selected View package's
`@forgeax/view/plugin` entry; an Engine loader chunk URL is not a static
resource root. Game PluginAssets run in Engine's Worker and cannot use browser
DOM or the frontend App handle. Their UI PluginAssets own frontend behavior.

### Choosing the Engine / View boundary

Choose the authoritative owner, not the easiest place to patch. Minimize new
concepts and duplicated authority, not Engine changed-line counts. Keeping all
changes in View is not an improvement if it duplicates Engine state or weakens
execution guarantees; moving UI policy into Engine is not an improvement merely
because several panels need it.

| Concern | Placement and review rule |
|:--|:--|
| Interaction and presentation policy | View product plugins own bindings, sensitivity, speed/pitch preferences, layout, URL intent, retry policy and restoration choices. Submit semantic operations through Engine public APIs; do not redefine general Engine defaults |
| Execution correctness and resource lifetime | The owning Engine domain plugin/target enforces submitted-frame truth, camera transactions, exact identity, atomic replacement and resource cleanup. Keep these guarantees available without View; do not recreate a World, camera ledger or lifecycle authority in the frontend |
| Missing reusable mechanism | First reproduce the gap in the existing public contract. Prefer an existing domain plugin; change Engine core only for a minimal domain-neutral seam with a named consuming plugin and evidence that existing APIs cannot express the required behavior |

For each Engine change, explain why View cannot correctly implement it through
the existing contract, why that Engine owner is appropriate, and what remains
View policy. Verify the consuming plugin present, absent/removed, and restored;
preserve borrowed resources and unrelated game/observer behavior. Read the
installed package contract and reproduce the relevant runtime path before
changing its boundary; mocks alone do not establish browser/GPU correctness.
Do not spread Scene/Play branches through App, Host, generated startup code or
panels, or add parallel registries and health probes when the owner already
exposes the required fact. Document justified Engine changes instead of hiding
them behind View workarounds or a smaller diff.

Viewport clicks are View selection intents, not Engine-generated selection
events. View's `scene.pick` workflow requests triangle granularity from Engine's
`target.pick`; direct Engine calls retain bounds granularity by default. Engine
uses the matrices and physical extent from the submitted frame and tests every
ray-intersecting mesh AABB before returning the nearest triangle. Unsupported
CPU geometry reports a normal failure. Tree selection, picking and clearing
share one cancellation owner and exact target/generation guard. Engine returns
query facts or request failures and never changes the selected View target.
Keep business-specific event forwarding out of workspace transport providers.
Bind input to the borrowed Engine surface and the active View page explicitly;
do not require the owner canvas to be a descendant of the Dock.
Panel queries belong to their observed binding/selection, not React's delayed
cleanup. Revoke old requests synchronously when the workspace projection changes.
Reconcile actual Engine bindings before forwarding operation failures, including
while target disposal is pending. Do not suppress error codes globally: failures
on still-current targets remain visible, and commands are never replayed.

**Architecture changes must update this consensus and the owning dated design
in the same delivery, including supersession links and implementation evidence.**
Keep code, package contracts and this quick reference aligned; replace obsolete
statements instead of appending a second rule. Product designs and acceptance
evidence ship with their implementation in the owning product repository's
tracked documentation. Harness design links remain historical references.

## Source language contract

Product modules in `src/` and `packages/*/src/` use `.ts` or `.tsx` (JSX).
Node build scripts and tests stay `.mjs`; published executable modules are compiled
`.mjs`. Run `pnpm check:packages` for the complete strict source gate. Use only
erasable TypeScript syntax so source tests on Engine's pinned Node version keep
the actual execution path.
Shared View contracts belong to workspace-core. It may reuse public Engine App
owner types through `import type`; Engine domain runtime imports remain forbidden.
Type-only edges retain dependency direction checks and disappear from runtime
Host/catalog closure checks. Do not copy owner types or suppress strict errors.

## Working rules

- Never switch the primary checkout's branch. Use `.worktrees/` for branch work;
  preserve unrelated changes in both repositories.
- For installed View startup, use [forgeax-view-start](skills/forgeax-view-start/SKILL.md). For source preparation, local Engine binding or native Codex integration, read the [contributor guide](skills/forgeax-view-start/CONTRIBUTOR.md). Keep both aligned with the README startup contract.
- For View actions and demonstrations, use [forgeax-view-cli](skills/forgeax-view-cli/SKILL.md); it defines API/CLI priority, public prefixes and exact-target discovery. Browser tools verify presentation and interaction.
- Workflow selection is opt-in; ordinary work uses direct edits and relevant
  checks. Read installed skills when using their workflows.
- Before changing a runtime boundary, read its Engine package contract and
  reproduce the relevant path. Keep browser/GPU evidence distinct from mocks.
- Keep code and product-facing documentation in English. Design and knowledge
  prose may use Chinese. `CLAUDE.md` only includes this file.
- Architecture gate: `pnpm check:architecture` checks source and manifest
  boundaries independently of the required CI build. The final `bootstrap` gate
  requires architecture, build and all four browser shards to succeed before
  delivery. Keep its rejecting counterexamples current;
  never add broad suppressions to make a feature pass. Host/core/bootstrap
  changes need the public-seam and plugin-absent evidence above, using the
  [PR checklist](.github/pull_request_template.md). See the
  [gate's scope and limits](README.md#architecture-gate).
- Bootstrap checks: `pnpm test`, Harness `--verify`, KB lint, and `git diff --check`.
  Future runtime work must add real integration checks for its changed behavior.
- Do not claim a functional View, compatible GPU backend, or passing CI from
  bootstrap checks alone. Report the actual artifact and verification boundary.
- When changing public React components, overlay utilities, or token-driven
  styles under `packages/view-components/` (for example `components.tsx` or
  placement helpers), update Storybook in the same change: add or adjust
  `*.stories.tsx`, keep autodocs descriptions accurate, and align
  `.storybook/preview.tsx` story order when new top-level stories are added.
  Do not add partial component API writeups to `packages/view-components/README.md`;
  that file stays package-level and normative (styles entry, token workflow,
  Storybook commands). Update it only when those package contracts change. Verify
  with `pnpm --filter @forgeax/view-components check` and, when stories change,
  `pnpm build:storybook` from the repository root if Storybook is part of the
  delivery boundary.
