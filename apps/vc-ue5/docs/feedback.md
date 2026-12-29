# Validation and feedback

Run `pnpm play --backend hardware --viewports 1920x1080` or
`pnpm play:release --viewports 1920x1080` after building. The checks use
the actual submitted material GUID, texture bindings, exposure, layer bounds,
weather values, eleven camera positions and restored wall view. X5 must release the cloud view.

For a rendering issue, retain the engine revision, asset revision, selected
tier and hour, completed frame identity, renderer errors and a screenshot.
Inspect `vc-ue5.scene` for the loaded scene and live entity IDs. Inspect
`vc-ue5.cloud` for the active state and submitted view. The parameter panel
also distinguishes authored inputs from renderer values. Check GPU pass
attachments with RHI Debug when a pass is missing or incorrectly shaded.
