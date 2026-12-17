# Astral Clocktower Demo — Project Rules

- **100% procedural ForgeAX scene**: all meshes, GPU PBR textures, stained-glass LightFunction shaders, overcast equirect skybox, 2 cm shallow water, and atmospheric accents are authored in `.pack.ts` + WGSL. Never import external PNG/FBX/GLB/HDRI assets and never use `Math.random()` or `Date.now()` in Pack builds or deterministic simulation logic.
- **Strictly zero `VolumetricCloudLayer`**: do not import or mount `VolumetricCloudLayer` or 4-channel volumetric cloud baking in this phase. Exterior overcast sky uses a deterministic `512x256` procedural `equirect` bound to `SkyboxBackground.equirect` and `Skylight.equirect`; interior atmosphere uses lightweight `Fog` and toggleable window god-ray cards.
- **Single-scene consistency**: all 8 canonical verification cameras (`master`, `overhead`, `player`, `cutaway`, `glass-closeup`, `rgb-projection`, `clockwork-shadow`, `water-reflection`) render from the exact same enclosed 3D `SceneAsset`. Only `overhead` and `cutaway` toggle the `cutaway-roof` and `cutaway-east-upper` visibility groups at runtime.
- **No double occlusion on clockwork shadows**: `rose-window-lf.wgsl` encodes only the static 12-petal rose window stone tracery, lead cames, stained glass RGB transmittance, and shattered gaps from `assets/shared/rose-window-pattern.ts`. Dynamic clockwork shadows come exclusively from real rotating 3D meshes casting `SpotShadow`.
- **Revised `07_altar_dais` authority**: strictly follow `arena/02_mesh/07_altar_dais.png` (`14.4 × 6.2 × 1.05 m`, wide 5-step central stair width `8.6 m`, symmetric 45° front chamfers, continuous Gothic balustrade). Never reintroduce deprecated offset steps or side stairs.
- **Frozen shared contracts**: `assets/shared/{asset-refs,hall-layout,rose-window-pattern,clockwork-contract,cameras,boss-hooks}.ts` are the cross-module single source of truth.
- **Capability plan**: read `docs/engine-plan.md` before adding engine integrations; record confirmed engine limitations or workarounds in `docs/feedback.md`.

## Default Commands

- Project & Pack closure: `pnpm exec forgeax project check --json` and `pnpm exec forgeax asset verify --json`
- Type & contract unit gates: `pnpm typecheck` and `pnpm test`
- Live hardware WebGPU verification: `pnpm exec forgeax dev verify --json` and `pnpm exec forgeax project play scripts/playthrough.mjs --json`
- GPU pass attribution & timing: `pnpm exec forgeax rhi summary --passes` and `pnpm exec forgeax rhi timing`
