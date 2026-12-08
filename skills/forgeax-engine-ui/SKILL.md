---
name: forgeax-engine-ui
description: >-
  ForgeAX UI assets, mount lifecycle, portable HTML/CSS limits, input pass-through,
  cross-realm messaging, localization, and inspection. Use when authoring HUDs, menus,
  modals, or diagnosing UI issues.
---

# forgeax-engine-ui

[Simplified Chinese](SKILL.zh-CN.md)

> **Core model**: UI = **static structure and style asset (`UiAsset`)** + **game-owned behavior island (TypeScript)**.
> One standard HTML/CSS/TS source runs directly on native DOM in Browser/Tauri, and on the engine's **Blitz** core (Stylo + Taffy + Parley + Vello) as a standard DOM facade with GPU composition in WeChat Mini Game and native desktop/mobile hosts. **Game code targets standard DOM and `@forgeax/engine/ui`; it does not need to import `@forgeax/engine/ui-blitz` directly.**

---

## 1. Architecture and cross-platform model

```mermaid
flowchart LR
  source["*.ui.html + *.ui.css<br/>+ .meta.json / images / fonts / i18n"] --> pack["UI Importer / Pack<br/>(one public GUID + streamed companions)"]
  pack --> reg["AssetRegistry<br/>uiAssetContribution"]
  reg --> mount["mountUi(asset, { root: host.uiRoot, layer })<br/>host + open ShadowRoot + AbortSignal"]
  mount --> island["Game behavior island<br/>native DOM / template / framework island"]
  island <-->|"host.presentationPort ?? host.port<br/>MessagePort (snapshots / intents)"| engine["Engine Realm (ECS / State)<br/>host.port"]
  mount --> dom["Browser / Tauri: native DOM"]
  mount --> blitz["WeChat / Native: Blitz DOM<br/>sparse-strips / vello_gpu composition"]
```

### Target hosts and transparency to game code

| Target | DOM and layout implementation | Composition | Game code differences |
| :--- | :--- | :--- | :--- |
| **Browser / Tauri** | Native browser DOM (open ShadowRoot) | Browser compositor over 3D Canvas | None; browser-only CSS may opt in via `browserExtensions` |
| **WeChat Mini Game** | Blitz WASM (document-local standard DOM facade) | Vello `sparse-strips` rasterized in Engine RHI | None (stay within Portable Profile) |
| **macOS / Windows / Android / iOS native** | Blitz native N-API (`NativeUiDocument` + `NativeCanvas2D`) | Zero-copy `vello_gpu` into `RenderKernel` (`<canvas>` supports promoted GPU layers) | None (stay within Portable Profile) |

---

## 2. Engine contracts vs. authoring freedom

Separate hard engine boundaries from open design choices so you are not locked into one UI pattern:

| Concern | Hard engine contract | Authoring freedom (not prescribed) |
| :--- | :--- | :--- |
| **Mount point and isolation** | Mount into `GameHost.uiRoot` via `mountUi`; the engine creates an absolute-positioned `host`, an **open ShadowRoot**, and an `AbortSignal`. Never fall back to `document.body`. | Use one multi-panel asset or split into multiple independent `UiAsset` layers by responsibility (e.g. HUD `layer: 40`, pause menu `layer: 60`, toast `layer: 80`). |
| **Markup vs. behavior** | Asset HTML must **not** contain `<script>` tags or inline event handlers (`onclick="..."`). Dynamic behavior belongs in TypeScript. | Use plain DOM APIs, `<template data-ui-template>` cloning, custom state renderers, or mount React/Vue/Preact/Svelte inside a container (such as `[data-framework-island]`) and unmount on `ui.signal` abort. |
| **Event wiring** | `mountUi` optionally delegates clicks on `[data-ui-action]` to `onAction(name, event)`. | Use `onAction` + `data-ui-action` for centralized dispatch, or attach standard DOM listeners (`click`, `input`, `change`, `keydown`, `pointer*`) directly inside `ui.host.shadowRoot`. |
| **State ownership** | UI runs in the frontend realm (`roots.frontend`) and ECS gameplay runs in the engine realm (`roots.engine`); cross-realm communication uses structured POD messages over `MessagePort`. | Keep pure UI-local state (collapse, tabs, drafts, local transitions) in the frontend island; send gameplay/ECS intents through `port` to the engine authority. |
| **Portability** | Import and mount validate against the shared `UI_AUTHORING_PROFILE`; unsupported features fail explicitly with structured `diagnostics`. | Use the Portable subset for cross-platform games; declare `browserExtensions` explicitly when targeting browsers only. |

---

## 3. Public entrypoints and core API reference

Always import from `@forgeax/engine/ui` and its subpaths (never import physical internal packages directly):

| Import path | Exports | Purpose |
| :--- | :--- | :--- |
| `@forgeax/engine/ui` | `mountUi(asset, options)` | Validate and mount a `UiAsset` into `options.root`; returns `UiResult<UiInstance>` |
| `@forgeax/engine/ui` | `uiAssetContribution` | `AssetRegistry` decoder contribution for `kind: 'ui'` (reference-counted shared lease) |
| `@forgeax/engine/ui` | `createUiLoader()` | Load a `UiAsset` from a verified Pack envelope or companion-free payload |
| `@forgeax/engine/ui` | `inspectUi(root, request?, reader?)` | Synchronous bounded read of live DOM/Blitz trees across open ShadowRoots (rects, scroll, styles, hit test, control state) |
| `@forgeax/engine/ui` | `UI_BROWSER_EXTENSIONS` | Closed list of supported browser extensions (`'backdrop-filter'`, `'css'`) |
| `@forgeax/engine/ui/authoring` | `validateUiAuthoring` (async), `parseHtmlAuthoring`, `parseCssAuthoring`, `UI_AUTHORING_PROFILE` | Headless HTML/CSS validation without a DOM; classifies `native` / `normalizable` / `runtime-bound` with source-located diagnostics |
| `@forgeax/engine/ui/localization` | `createUiLocalization`, `bindUiLocalization`, `refreshUiLocalization` | Opt-in offline `i18next` instances bound to `UiInstance.signal` |
| `@forgeax/engine/ui/preview` | `createUiPreviewSession`, `captureUiPreview`, `createDomPartScenario` | Browser-only deterministic UI preview and screenshot + JSON evidence capture |

### Core type shapes

```ts
interface UiAsset {
  readonly guid: string;
  readonly html: string;
  readonly css: string;
  readonly browserExtensions?: readonly ('backdrop-filter' | 'css')[];
  readonly sourcePath?: string; // Author-relative path, never a host filesystem path
  readonly resources?: Readonly<Record<string, UiResource>>; // Verified companion bytes or stream URLs
  readonly localization?: UiLocalization;
  readonly actions?: Readonly<Record<string, string>>;
}

interface MountOptions {
  readonly root: HTMLElement;
  readonly layer: number; // Non-negative integer mapped to host.style.zIndex
  readonly onAction?: (name: string, event: Event) => void;
}

interface UiInstance {
  readonly host: HTMLElement;       // Owns open host.shadowRoot
  readonly signal: AbortSignal;     // Aborts on dispose(); attach listeners and cleanup here
  resourceUrl(reference: string): UiResult<string>; // Resolves declared companion URL safely
  dispose(): void;                  // Idempotent cleanup
}
```

---

## 4. Common authoring patterns (choose what fits)

### Pattern A: Paired source files (default for HUDs, menus, and multi-panel UI)

Keep a paired set of three files in the same directory so the Pack pipeline tracks companions automatically:

1. `assets/ui/hud.ui.html` (authored fragment — omit `<html>`, `<body>`, and `<script>`)
2. `assets/ui/hud.ui.css` (style `:host` for full-viewport layout; internal wrapper height is already definite)
3. `assets/ui/hud.ui.html.meta.json`:

```json
{
  "schemaVersion": "1.0.0",
  "kind": "external-asset-package",
  "importer": "ui",
  "source": "hud.ui.html",
  "importSettings": {
    "browserExtensions": [],
    "resources": ["images/badge-active.png"],
    "localization": "hud.ui.i18n.json"
  },
  "subAssets": [
    {
      "guid": "019fb7ce-3600-7000-8000-000000000010",
      "sourceIndex": 0,
      "sourceKey": "ui/hud",
      "kind": "ui"
    }
  ]
}
```

> `browserExtensions`, `resources`, and `localization` inside `importSettings` are all optional; leave `importSettings: {}` when unused.

Lease the decoder, load by GUID, and mount in a frontend plugin (`ui.pack.ts`):

```ts
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { Plugin } from '@forgeax/engine/plugin';
import { mountUi, uiAssetContribution } from '@forgeax/engine/ui';
import type {} from '@forgeax/engine/app';

export const hudPlugin: Plugin.Object<{ readonly asset: string }> = {
  name: 'game/hud',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const assets = ctx.get('assets') as unknown as AssetRegistry;
    const host = ctx.gameHost!;
    if (!host.uiRoot) throw new Error('UI plugin requires GameHost.uiRoot in frontend realm');

    await ctx.effect(async function* () {
      // One uiAssetContribution installation serves multiple UiAssets on the same AssetRegistry;
      // independent plugin leases are reference-counted on dispose.
      const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => lease.dispose();

      const loaded = await assets.load(config.asset, uiAssetContribution.kind);
      if (!loaded.ok) throw loaded.error;
      const content = assets.read(loaded.value).unwrap();
      assets.release(loaded.value).unwrap();

      const mounted = mountUi(content, {
        root: host.uiRoot!,
        layer: 50,
        onAction: (action, event) => handleAction(action, event),
      });
      if (!mounted.ok) throw mounted.error;
      const ui = mounted.value;
      yield () => ui.dispose(); // Idempotent: aborts ui.signal, removes listeners, URLs, host, and font sheet

      const root = ui.host.shadowRoot!;
      bindBehavior(root, ui, host);
    });
  },
};
```

### Pattern B: Prepared `.pack.json` or minimal programmatic `UiAsset`

- For small, self-contained UI without external image/font companions, you can keep a prepared `*.pack.json` that bypasses the importer and DDC.
- For tests or prototypes, you can also pass an in-memory `UiAsset` object (`guid`, `html`, `css`) directly to `mountUi`; it still goes through `UI_AUTHORING_PROFILE` validation and open ShadowRoot isolation.

### Pattern C: Dynamic lists and popups (`<template data-ui-template>`)

Author reusable item/popup templates in `.ui.html` and clone them in TypeScript:

```ts
const tpl = root.querySelector<HTMLTemplateElement>('template[data-ui-template="item-row"]');
const list = root.querySelector<HTMLElement>('[data-ui-part="inventory-list"]');
if (tpl && list) {
  const fragment = tpl.content.cloneNode(true) as DocumentFragment;
  // Populate dynamic strings with textContent, never innerHTML
  list.append(fragment);
}
```

### Pattern D: Mounting a frontend framework island (React / Vue / Preact / Svelte)

Expose a mount node in the asset (conventionally `[data-framework-island]`); game code owns `createRoot`, `unmount`, and any portal target:

```ts
const island = ui.host.shadowRoot?.querySelector<HTMLElement>('[data-framework-island]');
if (island) {
  const appRoot = createRoot(island);
  appRoot.render(<InventoryPanel signal={ui.signal} />);
  ui.signal.addEventListener('abort', () => appRoot.unmount(), { once: true });
}
```

> Keep framework portals targeting a container inside the same ShadowRoot so styles, pointer-events, and disposal stay scoped.

---

## 5. Portable HTML/CSS boundaries and `browserExtensions`

`UI_AUTHORING_PROFILE` is the single implementation table enforced across browser DOM and Blitz. **To inspect the exact current table, run `forgeax project check --detail --json` and read `value.uiAuthoringProfile`, or validate directly with `validateUiAuthoring`.**

### 5.1 Reserved hooks and supported portable scope

- **Reserved `data-ui-*` hooks (strict closed allowlist)**: Any attribute starting with `data-ui-` is strictly validated and **only** allows `data-ui-part`, `data-ui-action`, `data-ui-template`, `data-ui-slot`, and `data-ui-setting` (plus `data-framework-island`), each with a non-empty value:
  - Inventing unlisted `data-ui-*` attributes (such as `data-ui-panel` or `data-ui-state`) fails validation with `invalid-ui-hook`. Use non-`data-ui-*` attributes (e.g. `data-panel`, `data-status`) or ordinary classes for custom metadata.
  - Within one `UiAsset`, `data-ui-part` values must be unique, and every `<template>` element must carry a non-empty `data-ui-template`.
- **CSS custom property prefixes**: `--fx-*` for package variables; `--forgeax-*` is reserved for the engine.
- **Layout and sizing**: Block, Flex, Grid, Table, `aspect-ratio`, logical properties (`inline-size`, `inset-*`, `margin-block`, `padding-inline`), `overflow` scrolling, absolute/fixed positioning. The internal content wrapper matches the host's definite height, so `height: 100%` resolves against the viewport on both Browser and Blitz.
- **Visuals and animation**: Backgrounds/gradients, border radius, `box-shadow`, `text-shadow`, `opacity`, `mix-blend-mode`, planar 2D `transform` (`translate`/`rotate`/`scale`), `@keyframes`/`animation`, `transition`, a single filter node (blur, color-matrix, or explicit-color `drop-shadow`), alpha `mask`, and simple inline `clip-path`.
- **Responsive and selectors**: `@media` (`width`, `height`, `aspect-ratio`, `orientation`, `resolution`, `prefers-reduced-motion`), `@supports`, structural and interactive pseudo-classes (`:hover`, `:active`, `:focus`, `:focus-visible`, `:disabled`, `:checked`, `:valid`, `:invalid`, `:is()`, `:where()`, `:not()`, `:has()`, `::before`, `::after`, `::placeholder`).
- **Form controls**: `text`/`search`/`email`/`url`/`tel`/`password`/`number`/`range`/`checkbox`/`radio`/`button`/`submit`/`reset`/`hidden`, `textarea`, single-selection `select`, native constraint validation (`checkValidity`/`reportValidity`), and `form.reset()`.

### 5.2 Excluded portable features (rejected unless browser-extended)

| Category | Rejected in Portable Profile | Portable alternative |
| :--- | :--- | :--- |
| **HTML** | `<script>`, inline `on*` handlers, unlisted `data-ui-*` attributes, duplicate `data-ui-part`, unnamed `<template>`, closed ShadowRoot, `<slot>`, custom elements, `input[type=file\|date\|color]`, `select[multiple]` or `size > 1` | Move logic to TS; avoid `data-ui-*` for custom attributes; name templates with `data-ui-template`; use standard buttons/lists instead of listboxes and native pickers |
| **Layout** | `position: sticky`, `display: contents`, `grid: subgrid / masonry`, `contain: size / inline-size / strict` | Use Flex/Grid with dedicated inner scroll containers (`overflow-y: auto`) |
| **Outline and text** | `outline-offset`, non-solid `outline-style` (`dashed`/`dotted`/etc.), `text-overflow: ellipsis`, `text-wrap: balance/pretty/stable`, `vertical-align: center` | Use `outline: 2px solid ...` or `box-shadow`; handle truncation in layout or text logic |
| **Selectors and effects** | `:focus-within`, 3D `perspective` / non-planar transforms, chained filters, `backdrop-filter`, `mask-mode: luminance`, `clip-path` with `margin-box`/`round`/`evenodd` | Use semi-transparent fills, or opt into `browserExtensions` for browser-only assets |
| **Touch gestures** | `touch-action: pan-left / pan-right / pan-up / pan-down / pinch-zoom` | Use `auto`, `none`, `pan-x`, `pan-y`, `pan-x pan-y`, or `manipulation` |
| **URLs and fonts** | Remote `http(s)://` URLs, root `/...` or escaping `../...` paths, `@import` in UiAssets, OS system font discovery | Store images and WOFF/WOFF2/TTF/OTF fonts as relative package companions; declare fonts via `@font-face src: url(...)` |

### 5.3 Opting into `browserExtensions`

When an asset explicitly targets browsers only, declare `browserExtensions` in `.ui.html.meta.json#importSettings.browserExtensions` (or prepared Pack payload):

- `["backdrop-filter"]`: Keeps the full Portable profile while admitting `backdrop-filter`.
- `["css"]`: Admits browser CSS semantics (standard grammar, script/handler rejection, scoping, companion validation, and font policy still apply). Combine as `["css", "backdrop-filter"]` when blur is required rather than optional.

> Mounting an asset with `browserExtensions` in a non-browser host (such as Blitz) fails before mutating the DOM with `invalid-environment` (`ui-browser-extension-unavailable`).

---

## 6. Input pass-through, focus, and 3D collaboration

### 6.1 Zero-specificity click-through defaults

`mountUi` injects a zero-specificity (`:where(...)`) baseline rule so authored CSS always wins:

- The mount host, internal content wrapper, and display-only elements (panels, labels, icons, crosshairs) default to `pointer-events: none` so clicks pass through to the 3D Canvas.
- Interactive controls default to `pointer-events: auto`:
  - `button`, `a[href]`, `input`, `select`, `textarea`, `label`, `summary`, `[tabindex]`, `[data-ui-action]`, `[contenteditable]`
  - `dialog`, `[role="dialog"]`, `[role="alertdialog"]`, `[aria-modal="true"]`
  - ARIA widget roles (`button`, `link`, `checkbox`, `radio`, `switch`, `slider`, `spinbutton`, `tab`, `menuitem`, `option`, `listbox`, `combobox`, `textbox`, `scrollbar`)

### 6.2 Interaction and isolation rules

1. **Mark custom interactive regions explicitly**: Set `pointer-events: auto` in CSS on any custom clickable card, tab, scrollable panel, or virtual joystick. Add `touch-action: none` on direct-manipulation controls (or `pan-x`/`pan-y` on single-axis scrollers).
2. **Isolate inactive panels and modals**: Apply `hidden`, `inert`, and `aria-hidden="true"` to inactive panels so they cannot intercept clicks or receive Tab focus. To block 3D canvas clicks behind a modal, give the backdrop `pointer-events: auto` (or use `dialog` / `aria-modal="true"`).
3. **Coordinate Pointer Lock and control mode**: Call `host.setPointerLockAllowed?.(false)` on the engine side during menus or cursor-driven flows. Read `host.controlMode` (`'pointer' | 'pointer-locked' | 'touch'`) on the frontend to adapt hints, crosshairs, or touch controls. Input ownership is resolved by `@forgeax/engine/input` via `event.composedPath()`; do not hijack global `window` mouse events to fight 3D input.

---

## 7. Cross-realm (Frontend ↔ Engine) messaging contract

Browser projects run in **Worker mode** under COOP/COEP isolation (`roots.engine` in a Worker, `roots.frontend` on the main thread) and fall back to **local single-thread mode** without isolation headers. Following one port rule supports both modes unchanged:

```ts
// ========== Frontend UI realm (roots.frontend) ==========
const port = host.presentationPort ?? host.port; // Works in both Worker (port) and local (presentationPort) modes
if (port) {
  port.addEventListener('message', onSnapshot, { signal: ui.signal });
  port.start(); // Required!
  port.postMessage({ channel: 'game/hud', kind: 'sync' });
}

// ========== Engine realm (roots.engine) ==========
const enginePort = host.port;
if (enginePort) {
  enginePort.addEventListener('message', onIntent);
  enginePort.start();
  // Remove listener inside ctx.effect cleanup
}
```

### Messaging contract rules

1. **Always use `host.presentationPort ?? host.port` on the frontend**: In local single-thread mode, `host.port` is the engine side (`port2`) and `host.presentationPort` is the frontend side (`port1`). Reading `host.port` directly on the frontend breaks local-mode delivery.
2. **Do not assume activation order**: `roots.frontend` and `roots.engine` activate asynchronously; the engine may publish before the UI attaches its listener. Support an explicit frontend `sync` request to fetch the current snapshot, and mount lightweight flow/state plugins independently of heavy 3D asset loads so scene loading does not block UI readiness.
3. **Send structured-cloneable POD payloads only**: Pass state snapshots and action intents (tagged by `channel`), never ECS `World`, entity proxies, or DOM nodes.
4. **Expose read-only state via `gameProjection.registerRead`**: Register lightweight read projections on the engine side when `forgeax project play` or inspection tools need to observe authoritative state.

---

## 8. Companions, offline localization, inspection, and preview

### 8.1 Private companions and fonts

- Relative image (`PNG`/`JPEG`/`WebP`/`SVG`) and font (`WOFF`/`WOFF2`/`TTF`/`OTF`) references in `.ui.html`/`.ui.css` are packaged automatically as private streamed companions (`delivery: 'stream'`) without blocking UI mount.
- For dynamically swapped images not referenced in static HTML/CSS, list their relative paths in `.ui.html.meta.json#importSettings.resources` and resolve them via `ui.resourceUrl('images/selected.png')`:
  ```ts
  const icon = ui.resourceUrl('images/selected.png');
  if (icon.ok) img.setAttribute('src', icon.value);
  ```
- `@font-face` rules are lifted by `mountUi` into an instance-owned document stylesheet (browsers do not register faces inside ShadowRoot styles) and removed automatically on `ui.dispose()`.

### 8.2 Offline localization (`@forgeax/engine/ui/localization`)

Opt-in, fully offline, zero network requests, no global singleton:

```ts
import { bindUiLocalization, createUiLocalization } from '@forgeax/engine/ui/localization';

const localized = await createUiLocalization(asset, {
  lng: 'en',
  onMissingKey: (langs, ns, key) => console.warn('missing i18n key', { langs, ns, key }),
});
if (!localized.ok) throw localized.error;
const i18n = localized.value;

bindUiLocalization(ui, i18n, (t) => {
  titleEl.textContent = t('hud.title', { score }); // Write textContent/attributes only, never innerHTML
  ui.host.lang = i18n.resolvedLanguage ?? i18n.language;
  ui.host.dir = i18n.dir();
});
// Switch language: await i18n.changeLanguage('fr-CA');
// Adopt updated same-GUID revision: await refreshUiLocalization(i18n, nextAsset);
```

- Declare the relative i18next JSON v4 file (`{ fallbackLng, defaultNS, resources }`, <= 1 MiB, <= 16 nesting levels) in `.ui.html.meta.json#importSettings.localization`.
- Derive typed translation keys in the game project via `declare module 'i18next'` (`CustomTypeOptions`) from that JSON import.

### 8.3 Synchronous runtime inspection (`inspectUi`)

Works identically on Browser DOM and Blitz (pass the live `BlitzUi` as `reader`); exposed on DevKit pages as `__forgeaxGameInspection.ui(request)`:

```ts
import { inspectUi } from '@forgeax/engine/ui';

const snap = inspectUi(host.uiRoot, {
  selector: 'button, [data-ui-part]',
  styles: ['display', 'pointer-events', 'opacity', 'overflow-y'],
  point: { x: 120, y: 80 }, // Optional logical viewport hit test
  limit: 256,               // 1-512, default 256
});
// snap.value -> { nodes: [{ path, tag, attributes, text, source, rect, scroll, style, control }], focused, hit, truncated }
```

> `/shadow` segments in `path` cross open ShadowRoots. Paths are snapshot observations only, never retained handles.

### 8.4 Deterministic browser preview (`@forgeax/engine/ui/preview`)

Captures `{ png, evidence }` only after every readiness gate passes (`viewport`, `deviceScale`, `fonts`, `resources`, `scenario`, `clock`, and empty `console`/`page`/`request` failure arrays):

```ts
import { captureUiPreview, createDomPartScenario, createUiPreviewSession } from '@forgeax/engine/ui/preview';

const session = createUiPreviewSession({
  guid,
  readAsset: (id) => source.read(id),
  root: previewRoot,
  rect: { width: 1280, height: 720 },
  scenario: createDomPartScenario({ requiredParts: ['root', 'score'] }),
});
const opened = await session.open();
if (!opened.ok) throw opened.error;
const captured = await captureUiPreview(session, browserAdapter);
```

---

## 9. Error codes and troubleshooting

Handle every `UiResult` failure by its closed `UiError.code` and machine-readable `detail` (never parse `message`):

| Symptom / Error code | Likely cause | Diagnosis and fix |
| :--- | :--- | :--- |
| `invalid-asset` / `source-validation-failed` | HTML/CSS violates `UI_AUTHORING_PROFILE`, uses `<script>`/inline handlers, unlisted `data-ui-*`, or invalid companion URLs | Inspect `error.detail.diagnostics` (`sourcePath`, `sourceRange`, `rule`, `hint`); declare `browserExtensions` for browser-only CSS |
| `invalid-environment` (`ui-browser-extension-unavailable`) | Asset requiring `browserExtensions` mounted on a non-browser host (such as Blitz) | Rewrite to Portable CSS or split assets by target |
| `ui-resource-invalid` | `resourceUrl()` received an undeclared/escaping path or the `UiInstance` is already disposed | Declare relative paths in `.meta.json#importSettings.resources` and check `!ui.signal.aborted` |
| **UI renders but clicks do nothing** | (1) Frontend used `host.port` instead of `host.presentationPort ?? host.port` or omitted `port.start()`; (2) custom control lacks `pointer-events: auto`; (3) element or ancestor is `inert`/`disabled`; (4) another element covers hit target | Run `__forgeaxGameInspection.ui({ point })` to verify actual `hit`, `style['pointer-events']`, and `control.disabled`; verify both ends of `port` |
| **Clicks leak to 3D Canvas (or block 3D)** | Modal backdrop lacks `pointer-events: auto`, or a transparent wrapper mistakenly sets full-screen `pointer-events: auto` | Keep transparent layout wrappers `pointer-events: none`; set `pointer-events: auto` only on interactive controls and modal backdrops |
| **Buttons clipped on smaller viewports** | Fixed/absolute containers have no scroll overflow or compact breakpoint | Test with `forgeax project play <script> --viewports 1280x600,1280x720 --require-ui` and put `overflow-y: auto` on authored content boxes |
| **Missing glyphs on Blitz / WeChat** | No packaged font covers those scripts; OS system fonts are not discovered | Publish WOFF2/TTF font companions via `@font-face src: url(...)` |
| `capture-not-ready` / `preview-scenario-missing-part` | Unmet capture readiness gate or missing declared `data-ui-part` | Inspect `error.detail.unmet` / `error.detail.part`, fix, and call `session.retry()` |

---

## 10. Verification checklist

1. **Headless authoring validation**: `forgeax project check --json` reports project health and `uiAuthoringProfile` without parsing every `.ui.html`/`.ui.css` file; call async `validateUiAuthoring` directly in unit tests to catch HTML/CSS/hook diagnostics before launching a browser:
   ```ts
   import { validateUiAuthoring } from '@forgeax/engine/ui/authoring';

   const res = await validateUiAuthoring({ sourcePath: 'hud.ui.html', html, css });
   if (!res.ok) throw res.error; // inspect res.error.detail.diagnostics
   ```
2. **Real interaction verification**: Run `forgeax project play <script> --require-ui --json` (add `--viewports` as needed) to verify real clicks produce actual UI state changes, inactive panels are unclickable and unfocusable, controls are not clipped, and `console`/`page` errors are zero. Do not treat raw HTML text presence as proof of working UI.
3. **Clean disposal**: Verify stop, reload, and hot-update paths run `ui.dispose()` cleanly without leaking host nodes, timers, listeners, or font stylesheets.
4. **3D coexistence**: Confirm clicks over non-interactive HUD areas reach the 3D scene, active modals block 3D clicks, and Pointer Lock behaves as intended.
