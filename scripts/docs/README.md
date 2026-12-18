# Generative Engine Documentation (`scripts/docs/`)

Single-source static documentation generator for ForgeAX Engine. Both public stable docs and internal development/RC/stable docs are generated from the same scripts without external SSG frameworks.

## Architecture

- [`extract.mjs`](extract.mjs): Extracts bilingual guides (`skills/forgeax-engine-*/SKILL.md` and `SKILL.zh-CN.md`), curated domain references (`engine-api-index.mjs`), all public `@forgeax/engine/*` facade symbols and signatures via the TypeScript Compiler API (plus `README.zh-CN.md` package summaries), closed `Result` error-code unions, DevKit CLI commands, engine capabilities, and JSON schemas.
- [`render.mjs`](render.mjs) & [`i18n.mjs`](i18n.mjs): Produces a self-contained bilingual static directory per release (`<version>/` in English and `<version>/zh/` in Simplified Chinese via `locales/*.json`) containing:
  - HTML pages with responsive dark/light theme, instant client-side search (`search-index.json`), version switcher (`../versions.json`), EN/ZH language switcher, and outdated/pre-release banners.
  - Plain Markdown (`.md`) twin beside every HTML page in both languages.
  - `llms.txt` and `zh/llms.txt` linking every page's Markdown twin.
  - `for-ai/forgeax-<version>-for-ai.md` (and `.txt`) and `zh/for-ai/` single-file AI summaries with Copy-for-AI buttons and token estimates.
  - `whats-changed/index.html` and `zh/whats-changed/index.html` automatically diffed from `snapshot.json`.
- [`public-gate.mjs`](public-gate.mjs): Screens public outputs for internal hostnames, private organization identifiers, and credentials.
- [`publish-docs-tree.mjs`](publish-docs-tree.mjs): Atomically installs a version directory or tarball into a multi-version docs root and updates `versions.json`, `index.html`, `zh/index.html`, `latest/index.html`, `latest/zh/index.html`, and root `llms.txt`.
- [`sync-from-tags.mjs`](sync-from-tags.mjs): Incrementally builds missing `v*` release tags from a git repository into a multi-version docs directory on disk.

## Commands

```bash
# Build docs for the current checkout
pnpm docs:build -- --output /tmp/forgeax-docs-dev --version 0.8.0-dev.12 --channel dev --audience internal

# Build public stable docs with leak screening
pnpm docs:build -- --output /tmp/forgeax-docs-0.7.0 --version 0.7.0 --channel stable --audience public --public-gate

# Publish a version bundle into a multi-version root
pnpm docs:publish-tree -- --root /tmp/docs-root --source /tmp/forgeax-docs-0.7.0 --channel stable --public-gate

# Sync missing release tags incrementally to disk
pnpm docs:sync -- --repo . --docs-root /tmp/docs-root --channels dev,rc,stable --audience internal

# Run generator unit tests
pnpm test:docs
```
