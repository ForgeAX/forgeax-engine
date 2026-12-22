# `@forgeax/engine-ui`

Structured game UI and HUD runtime (`UiAsset`, `mountUi`, `inspectUi`, input/modal focus routing, and offline localization) for ForgeAX frontend roots.

## Feature Documentation

- [Game UI & HUD Authoring](features/game-ui.md) (`simulation.ui`)
- Consumer workflow guide: [UI Skill](features/game-ui.md)

## Package Responsibility

- Owns `UiAsset` decoding (`uiAssetContribution`), DOM/layout mounting (`mountUi`), UI focus/modal capture, and `inspectUi` read-only layout inspection.
- Runs in the frontend root over `#game-ui`; engine simulation plugins push compact HUD state over `gameHost.port` without accessing DOM APIs.
- Explicit failures return `UiResult` with closed `UiErrorCode` unions (`UiError`) rather than silent DOM fallbacks.

## Public Entry Points

- `@forgeax/engine/ui`: `mountUi`, `createUiLoader`, `uiAssetContribution`, `inspectUi`, `UI_BROWSER_EXTENSIONS`, `UiAsset`, `UiInstance`, `UiResource`, `UiError`.

## Portable authoring support

- `UI_AUTHORING_PROFILE` and portable descriptors keep authored UI layouts consistent across browser DOM and Blitz (`@forgeax/engine-ui-blitz`) backends.
- Dynamic nodes bind through the framework seam without duplicating layout authority; modal focus blocks pointer/keyboard bleed-through to gameplay input.
- Offline localization resolves message keys against packaged locale tables without runtime network fetches.

## Verification

- `pnpm --filter @forgeax/engine-ui test`
- Use `inspectUi` and `forgeax dev look --hide-ui true` to verify HUD layout and scene isolation.
