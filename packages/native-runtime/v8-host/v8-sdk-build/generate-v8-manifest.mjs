#!/usr/bin/env node
// Generates and validates `v8-sdk-manifest.json` for any prebuilt (puerts/backend-v8,
// tx_game/backend-v8) or self-built V8 monolithic SDK directory so Layer 2 `CMakeLists.txt`
// and `@forgeax/engine-devkit` can swap V8 builds via `-DFORGEAX_V8_SDK_DIR` / `--v8-sdk`
// with zero Layer 1 Rust or Layer 3 JS changes.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const args = process.argv.slice(2);
function getFlag(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const sdkDir = resolve(getFlag('--sdk-dir', '.'));
const outPath = resolve(getFlag('--output', join(sdkDir, 'v8-sdk-manifest.json')));
const versionOverride = getFlag('--version', '');
const sourceLabel = getFlag('--source', 'custom-v8-sdk');
const pointerCompression = args.includes('--pointer-compression');
const maglev = args.includes('--maglev');
const webassembly = args.includes('--webassembly');
const i18n = args.includes('--i18n');

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function detectIncludeDir(root) {
  for (const rel of ['include', 'Inc', 'v8_13.6.233.17/Inc', 'v8/include']) {
    const abs = join(root, rel);
    if (existsSync(join(abs, 'v8.h'))) return rel;
  }
  throw new Error(`Cannot find v8.h under ${root}`);
}

function detectVersionFromHeader(root, includeRel) {
  if (versionOverride) return versionOverride;
  const verHeader = join(root, includeRel, 'v8-version.h');
  if (!existsSync(verHeader)) return 'unknown';
  const text = readFileSync(verHeader, 'utf8');
  const major = /V8_MAJOR_VERSION\s+(\d+)/.exec(text)?.[1];
  const minor = /V8_MINOR_VERSION\s+(\d+)/.exec(text)?.[1];
  const build = /V8_BUILD_NUMBER\s+(\d+)/.exec(text)?.[1];
  const patch = /V8_PATCH_LEVEL\s+(\d+)/.exec(text)?.[1];
  if (major && minor && build && patch) return `${major}.${minor}.${build}.${patch}`;
  return 'unknown';
}

const PLATFORM_CANDIDATES = {
  'darwin-arm64': [
    'Lib/macOS_arm64/libwee8.a',
    'v8_13.6.233.17/Lib/macOS_arm64/libwee8.a',
    'lib/darwin-arm64/libv8_monolith.a',
  ],
  'darwin-x64': [
    'Lib/macOS/libwee8.a',
    'v8_13.6.233.17/Lib/macOS/libwee8.a',
    'lib/darwin-x64/libv8_monolith.a',
  ],
  'android-arm64': [
    'Lib/Android/arm64-v8a/libwee8.a',
    'v8_13.6.233.17/Lib/Android/arm64-v8a/libwee8.a',
    'lib/android-arm64/libv8_monolith.a',
  ],
  'ios-arm64': [
    'Lib/iOS/arm64/libwee8.a',
    'v8_13.6.233.17/Lib/iOS/arm64/libwee8.a',
    'lib/ios-arm64/libv8_monolith.a',
  ],
  'linux-x64': [
    'Lib/Linux/libwee8.a',
    'v8_13.6.233.17/Lib/Linux/libwee8.a',
    'lib/linux-x64/libv8_monolith.a',
  ],
  'win32-x64': [
    'Lib/Win64MD/wee8.lib',
    'v8_13.6.233.17/Lib/Win64MD/wee8.lib',
    'lib/win32-x64/v8_monolith.lib',
  ],
};

const includeRel = detectIncludeDir(sdkDir);
const version = detectVersionFromHeader(sdkDir, includeRel);
const platforms = {};

for (const [key, candidates] of Object.entries(PLATFORM_CANDIDATES)) {
  const hit = candidates.find((rel) => existsSync(join(sdkDir, rel)));
  if (!hit) continue;
  const abs = join(sdkDir, hit);
  const entry = {
    libraries: [relative(sdkDir, abs).replaceAll('\\', '/')],
    bytes: statSync(abs).size,
    sha256: sha256File(abs),
    defines: [],
  };
  if (key === 'win32-x64') {
    const mt = ['Lib/Win64/wee8.lib', 'v8_13.6.233.17/Lib/Win64/wee8.lib'].find((rel) =>
      existsSync(join(sdkDir, rel)),
    );
    if (mt) entry.librariesStaticCrt = [mt];
  }
  platforms[key] = entry;
}

if (Object.keys(platforms).length === 0) {
  throw new Error(`No supported V8 static libraries found under ${sdkDir}`);
}

const defines = [];
if (pointerCompression) {
  defines.push('V8_COMPRESS_POINTERS', 'V8_31BIT_SMIS_ON_64BIT_ARCH');
}

const manifest = {
  schemaVersion: 'forgeax-v8-sdk/1',
  v8Version: version,
  version,
  source: sourceLabel,
  includeDir: includeRel,
  features: {
    pointerCompression,
    sandbox: false,
    smi31Bit: pointerCompression,
    inspector: true,
    jitlessSupported: true,
    maglev,
    webassembly,
    i18n,
  },
  abiContract: {
    useCustomLibcxx: false,
    pointerCompression,
    maglev,
    webassembly,
    i18n,
    iosJitlessCompatible: true,
    android16kCompatible: true,
    windowsCrt: platforms['win32-x64']?.librariesStaticCrt ? 'MD+MT' : 'MD',
  },
  defines,
  platforms,
};

writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(
  `[generate-v8-manifest] OK -> ${outPath} (V8 ${version}, ${Object.keys(platforms).length} platform(s))`,
);
