---
name: forgeax-view-cli
description: >-
  Operate View through its public API and CLI. Use when demonstrating or
  inspecting View, opening assets, controlling Play or cameras, selecting
  scene entities, or checking whether a request affects an open View page.
---

# ForgeAX View API and CLI

[Simplified Chinese](SKILL.zh-CN.md)

For startup, first use [View startup](../forgeax-view-start/SKILL.md): run the
matching SDK's `tools/view/start.mjs` with explicit `--project`. The operations
below target a running View on the returned Backend root H. They are not the
ordinary one-file startup route and may be absent from cold Engine CLI help.
Run the examples from the game root through its installed CLI as
`pnpm exec forgeax ...` (or through the matching SDK CLI), always passing the
returned `--root <backend-root>`. Do not select a different SDK for this Engine
instance.

> [!IMPORTANT]
> The resident workspace API is authoritative. The browser and CLI are clients
> of the same owner; the CLI does not implement project, asset, scene, or camera
> behavior. Engine owns project and target execution. View owns workspace
> bindings, selection, and presentation requests.

Use public API/CLI operations for supported actions, including demonstrations.
Use browser tools to inspect the resulting UI and pixels, test pointer/keyboard
interaction, or operate presentation controls without a public operation. A
missing capability must be reported explicitly; clicking the UI does not prove
API/CLI coverage.

## Find the live contract

AI authoring, asset previews and captures stay on Engine CLI or the SDK command
client. Their operation receipts and images are visible in View's Operation
history without a second View call. Use `view.workspace.history.list/get/artifact.read`
to inspect that history through an admitted View project, or `engine.history.*`
without View. These reads never replay a command or start a game. Use the
presentation API below when the user actually wants to operate the View UI.

For "what is View showing now?", run
`pnpm exec forgeax view workspace presentation get --root <backend-root> --input '{}' --json`.
It returns actual pages, active page, native panel visibility, appearance and
the exact document's workspace summary. Use returned page/panel IDs with
`presentation.page.open`, `.select`, `.close` and `presentation.panel.reveal`.
These relative IDs have the public `view.workspace.` prefix. With multiple
documents, read `view.workspace.pages.list` and pass `connectionId`; frontend
callers can address only themselves. A failed or timed-out write may have
applied: query current state and never replay it automatically.

Discover the running owner's declarations and full JSON input schemas with
`pnpm exec forgeax help view --root <backend-root> --tree --json` and
`pnpm exec forgeax help view workspace <op> --root <backend-root> --json`.

| Surface | Example | Naming authority |
|:--|:--|:--|
| Public ToolApi ID | `view.workspace.asset.open` | View owner descriptor |
| Unified CLI | `pnpm exec forgeax view workspace asset open --root <backend-root> --input '<args>' --json` | Dots in the public ID become command segments |
| Workspace client / generic call | `asset.open` | Relative to the already selected View workspace service |
| Engine domain operation | `engine.asset.open` | Engine owner; View delegates execution |

Use the fully qualified ID in public inventories and the unified CLI in normal
examples. Relative IDs are arguments to `view workspace call --operation` or
`connectViewWorkspace(...).call`, not global API names. Owner operations such as
`view.display.bind` retain their descriptor prefix; derive names from live help
rather than adding `workspace` mechanically. The backend discovers descriptors
without mounting new plugins.

Inspect live operation names and JSON input schemas with
`pnpm exec forgeax help view --root <backend-root> --tree --json` and
`pnpm exec forgeax help view workspace <operation> --root <backend-root> --json`.
For programmatic clients, call `connectViewWorkspace(...).capabilities()` to see
what the connected owner can execute. The declaration list alone does not prove
that a provider is installed and callable. Use `view.workspace.tabs.get` for the
current project, tab, and exact target identities. For domain reads such as
`view.workspace.assets.list`, pass both `projectId` and the returned project
`targetId`: a page-less caller has its own Engine runtime and `projectId` alone
does not select the browser's project. Obtain asset GUIDs from that result. Pass
`projectId`, `targetId`, and `targetGeneration` (from the returned target's
`generation` field on `projectTarget`, `scenePreview.target`, `preview.target`,
or `play.target`) with subsequent requests instead of guessing from paths,
names, or a previous target.

| Need | Owner and entry |
|:--|:--|
| Open optional View | Use the file in [View startup](../forgeax-view-start/SKILL.md); no Backend prestart |
| Advanced instance controls | `pnpm exec forgeax backend ...` and `pnpm exec forgeax view start\|status\|stop` with explicit `--root <backend-root>`; low-level start requires a compatible Backend |
| Allocate a project on the running View | `pnpm exec forgeax view project open --root <backend-root> --project <project-root> --json`; open the returned headed URL |
| Call one resident workspace operation through Engine CLI | `pnpm exec forgeax view workspace call --root <backend-root> --operation <id> --args <json> --json`; requires the selected View host Pack and running View owner |
| List pages and reveal a Pack | `pnpm exec forgeax view workspace pages list --root <backend-root> --input '{}' --json`, then `pnpm exec forgeax view workspace pack reveal --root <backend-root> --input '{"projectId":"...","sourcePath":"assets/example.pack.ts","connectionId":"..."}' --json` (optional `revision` accepts raw file `sha256:...` or `asset.inspect` `sourceRevision`; omit to match the current file) |
| Author assets or control an independent AI run | Engine CLI; use the installed `forgeax-engine-authoring` skill when available |

`pnpm exec forgeax help view --root <backend-root> --tree --json` discovers declarations from the running
backend's selected host Pack. A listed command does not prove its plugin
is mounted or its provider is callable. The resident View registers
`view.workspace.*` on ToolApi; the frontend and Engine CLI reach the same owner.
The Engine CLI uses the backend's existing authentication. Normal file startup
selects the matching Host Pack; manual `backend start --host-pack` is an advanced
integration route. A downloaded tool alone does not make these commands discoverable.
The source-only standalone workspace client accepts an issued endpoint/token;
ordinary npm games do not need its binary or manual credentials. Never paste
connection secrets into reports.
`pages.list` exposes a bounded page inventory; `pack.reveal` waits for the
addressed frontend to show the Pack. With multiple pages, select the exact
`connectionId`; a stale page or source revision returns a non-action result.

## Open an asset through the API

Project catalogue reads, directory browsing and registration use the same
Engine-owned catalogue through the resident workspace. `ViewWorkspaceClient`
returns their successful DTOs directly; ToolApi has already consumed the
owner's `Result` envelope. Failures reject through workspace diagnostics.
Do not unwrap another `Result` or infer project readiness from a catalogue entry.

With one Scene page connected, read its identities, list its exact target's
assets, then open a returned GUID. Scene, mesh, material and texture opens use
the same operation as Content Browser double click:

```sh
pnpm exec forgeax view workspace tabs get --root <backend-root> --input '{}' --json
pnpm exec forgeax view workspace assets list --root <backend-root> \
  --input '{"projectId":"<project-id>","targetId":"<project-target-id>"}' --json
pnpm exec forgeax view workspace asset open --root <backend-root> \
  --input '{"projectId":"<project-id>","targetId":"<project-target-id>","guid":"<asset-guid>","tabId":"forgeax-user-workspace"}' --json
```

After success, read `tabs.get` again and check its `openRequest` and Scene
target. If an already connected frontend has the scene PageType, it observes
the new request and focuses the Scene page. A frontend that connects later
baselines the retained request; the CLI response alone does not prove a page
is visible or that a rendered frame exists. Verify the browser and target when
the requested outcome is visual. `view.workspace.tabs.select` selects the
Scene or Runtime capture binding; resource-page placement remains frontend
policy. With multiple connected pages, page operations fail with
`view-page-ambiguous`; do not guess a page or reuse another target's identities.

Use `scene.select`, `scene.pick` (physical output pixels `x, y`, default `granularity: "triangle"`), or `scene.clear` for View selection; direct Engine `target.pick` defaults to `granularity: "bounds"` (pass `"granularity": "triangle"` to match `scene.pick`) and only returns query facts without changing View selection. `view.display.bind` and `view.display.status` share one authoritative runtime observation state with the browser UI and omit inline base64 PNG bytes on CLI by default (pass `"includeImage": true` when needed). For `history.list`, pass the returned `nextCursor` as `cursor` or `before`. `presentation.*` reads and operates the Shell's actual pages independently of runtime bindings. Content Browser filters remain local UI policy.
