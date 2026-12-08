#!/usr/bin/env bash
set -euo pipefail

# Match pnpm/setup's completed glibc tool-cache entry. Other platforms and
# incomplete installations use the action's signed bootstrap.
version=$(cat .pnpm-version)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 0
[[ -n "${RUNNER_TOOL_CACHE:-}" ]] || exit 0
[[ "$(getconf GNU_LIBC_VERSION 2>/dev/null)" == glibc\ * ]] || exit 0
tool="$RUNNER_TOOL_CACHE/pnpm/$version/x64"
[[ -f "$tool.complete" ]] || exit 0
for command in pnpm pnpx pn pnx; do
  [[ -x "$tool/$command" ]] || exit 0
done

# Keep the same manifest-pin check as the cold installer. Read the binary's
# version outside the workspace so project version selection cannot mask drift.
pin=$(node -p 'require("./package.json").packageManager ?? ""')
[[ -z "$pin" || "${pin%%+*}" == "pnpm@$version" ]] || exit 0
actual=$(cd "$RUNNER_TEMP" && "$tool/pnpm" --version) || exit 0
[[ "$actual" == "$version" ]] || exit 0

job_home="$RUNNER_TEMP/forgeax-pnpm-home"
mkdir -p "$job_home/bin"
printf '%s\n' "$tool" "$job_home/bin" >> "$GITHUB_PATH"
printf 'PNPM_HOME=%s\n' "$job_home" >> "$GITHUB_ENV"
printf 'ready=true\n' >> "$GITHUB_OUTPUT"
