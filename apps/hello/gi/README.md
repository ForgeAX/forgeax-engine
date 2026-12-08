# hello-gi

Validation demo and native desktop showcase for ForgeAX's unified Global Illumination path (`StandardProfile.gi` -> RenderKernel `LumenHwrt`).

## Scenes and modes

| Query param | Values |
|:--|:--|
| `scene` | `cornell` (default), `leak`, `courtyard`, `sponza` |
| `gi` | `off`, `screen-probe` (default), `irradiance-field` |
| `light` | `on` (default), `off` |
| `emissive` | `on` (default), `off` |
| `moved` | `0` (default), `1` |
| `camera` | `static` (default), `path` |
| `size` | square viewport pixels (default `512`) |

`giProfileFor(mode, scene)` in `src/scenes.ts` maps `mode` to the single authoritative `StandardProfile.gi` union:
- `{ mode: 'off' }` — direct lighting + ambient/IBL only;
- `{ mode: 'lumen-hwrt', gather: 'screen-probe' | 'irradiance-field', ... }` — native hardware ray-traced GI & reflections.

On backends without native hardware ray query + scene TLAS (Browser WebGPU, WebGL2, Dawn), `StandardProfile.gi` honestly falls back to `effectiveMode: 'off'` with zero shader compile errors and exposes structured diagnostics via `renderer.inspect().gi` and `host.getFeatureDiagnostics().gi`.

## Commands

```bash
# 60-frame Dawn smoke (honest fallback + live ON/OFF toggle + luminance check)
pnpm --filter @forgeax/hello-gi smoke

# Interactive browser demo
pnpm --filter @forgeax/hello-gi dev

# Material cook unit test + native Sponza host/UI tests
node --test apps/hello/gi/scripts/__tests__/*.test.mjs
```
