# Engine npm releases

Engine releases publish one npm package, `@forgeax/engine`, with development
builds under `next`, test builds under `rc`, and stable builds under `latest`. The tarball contains the runtime,
CLI, View, templates and authoring skills. Its compressed size must be at most
64,000,000 bytes.

| Where | Entry point |
|:--|:--|
| Local Linux | `NPM_TOKEN_FILE=/secure/npm-token node scripts/forgeax/local-engine-release.mjs --stage all` |
| GitHub Actions, development | `gh workflow run engine-development-release.yml --ref main [-f source_sha=<full-sha>] [-f version=<next-version>]` |
| GitHub Actions, RC | `gh workflow run engine-rc-release.yml --ref main -f version=<rc-version> -f source_sha=<full-rc-sha>` |
| GitHub Actions, stable | `gh workflow run engine-rc-release.yml --ref main -f version=<published-rc-version> -f source_sha=<exact-rc-tip-sha> -F promote_stable=true` |
| Package a build for local inspection | `pnpm engine:pack --output <directory>` |

Both release entry points use the same producer and consumer checks. Provide
`--source-sha <full-sha>` locally or `-f source_sha=<full-sha>` with GitHub to
select an existing `main` commit. Omitting the SHA selects the current `main`
tip once. The release lock records the version, source and working directories.
Local releases read version allocation exclusively from `@forgeax/engine`.
An RC needs an explicit version and full source SHA belonging to `rc` and
containing the current `stable` tip. Locally, add `--version <rc-version>
--source-sha <full-rc-sha>` to the Linux entry point.

The Candidate builds one tarball and records its digest. An isolated registry
serves those bytes for a clean global install. The installed CLI creates and
builds Empty and Game 3D, checks their Engine dependency and installed guides,
and opens View. Promotion publishes the same tarball under `candidate`, compares
the downloaded bytes, and repeats the clean install from public npm. It records
the package and checksum on GitHub, advances `next`, and syncs the public source
mirror when `ENGINE_SOURCE_MIRROR_ENABLED` is enabled. RC Promotion uses
`rc-candidate` during publication, repeats the public consumer check, publishes an
Engine-only GitHub prerelease and advances the `rc` tag. RC sources are private
to the test branch and skip the source mirror.

Stable release requires the published RC's exact source at the `rc` tip, a
fast-forward from the current `stable` tip, and a curated bilingual (EN + ZH)
Release Log at `data/releases/<version>.md` in the website source repository
(verified fail-fast before building the stable Candidate; dev and RC releases
do not require a Release Log). The workflow checks the RC tag and
its Candidate receipt, verifies the Release Log, then builds and seals the stable version from that source.
Promotion advances `stable` by fast-forward and verifies the public source
export before publishing the package. After a fresh npm install passes,
Promotion advances `latest`, verifies and merges the public source snapshot,
copies the internal Engine Release assets to the public GitHub Release, and
dispatches public bilingual Engine Docs and changelog publication.
Local stable publication takes an explicit stable version and full RC tip SHA.

## Repairing publication after immutable bytes exist

> [!IMPORTANT]
> Resume the same Candidate after a registry or transport failure. Keep the
> version, source and sealed tarball together. The publisher checks existing npm
> bytes before retrying. A digest mismatch stops the release.

When a controller fix requires a new stable dispatch, pass `resume_candidate`
with the failed run ID and attempt (`<run-id>/<attempt>`). The workflow verifies
the previous sealed artifact against the selected stable version and RC source,
then reruns the promotion checks with the same tarball. The public source export
can recover missing runtime payloads from that tarball and still runs every
owner's WASM validation.

Local `--stage candidate`, `--stage preflight` and `--stage promote` can run
separately. The default output is `artifacts/engine-release/<version>/`.
`--output` and `--worktrees` may point to a data disk. Local builds share the
host task gate. The release needs the repository's pinned Node/npm/pnpm versions,
Git/LFS, Xvfb, Chrome, Mesa lavapipe and access to the pinned inputs.

Use a private mode `0600` `NPM_TOKEN_FILE`. GitHub uses `NPM_TOKEN` and its
repository token. Public source mirroring may also need the publisher token via
`FORGEAX_GAMES_GITHUB_TOKEN_FILE` locally or `FORGEAX_GAMES_GITHUB_TOKEN` in Actions.

Release tags use `v<version>` (for example `v0.8.0-dev.5.<sha>`, `v0.7.0-rc.4`,
and `v0.7.0`). Historical releases before the single-package transition keep their
original `sdk-v<version>` tags on GitHub; promotion and public release sync remain
read-only compatible with those tags when resolving a previous `latest` or
promoting an existing RC. Current game projects install only `@forgeax/engine`.
