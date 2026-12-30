import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodePackagedProfiles,
  encodePackagedProfiles,
  PACKAGED_PROFILE_NAMES,
  PACKAGED_PROFILES_FILE,
  packagedProfilePublication,
} from '../../packages/vite-plugin-shader/dist/packaged-profiles.mjs';
import { engineShaderSourceDigest } from '../../packages/vite-plugin-shader/dist/source-digest.mjs';
import { runnerResources, shaderProducerHeapSize } from '../lib/runner-resources.mjs';
import { admitShaderSourceBudget } from '../lib/shader-source-budget.mjs';
import { reusableSharedShader, sharedShaderInputFingerprint } from '../lib/shared-build-cache.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceRoot = resolve(root, 'packages/shader/src');
const inputIndex = process.argv.indexOf('--input');
const inputRoot = resolve(
  root,
  inputIndex >= 0
    ? (process.argv[inputIndex + 1] ?? 'shared-build-inputs-release')
    : 'shared-build-inputs-release',
);
const outputIndex = process.argv.indexOf('--output');
const outputRoot = resolve(
  root,
  outputIndex >= 0
    ? (process.argv[outputIndex + 1] ?? 'packages/vite-plugin-shader/dist/engine-inputs')
    : 'packages/vite-plugin-shader/dist/engine-inputs',
);
const profileFlags = {
  'base-ssao': ['--no-point-shadows'],
  'point-ssao': [],
};
const profileIndex = process.argv.indexOf('--profile');
const profiles = profileIndex < 0 ? [...PACKAGED_PROFILE_NAMES] : [process.argv[profileIndex + 1]];
for (const profile of profiles) {
  if (!Object.hasOwn(profileFlags, profile)) throw new Error(`unknown shader profile: ${profile}`);
}
const sharedIndex = process.argv.indexOf('--shared-input-manifest');
if (sharedIndex >= 0 && !process.argv[sharedIndex + 1]) {
  throw new Error('--shared-input-manifest requires a manifest path');
}
// Reading and encoding both complete publications also needs the producer heap.
// A child compiler's explicit budget does not change this parent's V8 limit.
admitShaderSourceBudget({ workerBudget: null });
const shaderManifests = new Map();
if (process.argv.includes('--build')) {
  for (const profile of profiles) {
    if (process.env.FORGEAX_BUILD_NO_TASK_CACHE !== '1') {
      const inputFingerprint = sharedShaderInputFingerprint(root, {
        pointShadows: !profileFlags[profile].includes('--no-point-shadows'),
        screenSsao: !profileFlags[profile].includes('--no-screen-ssao'),
      });
      const candidates = [
        ...(sharedIndex >= 0
          ? [
              ['shared', resolve(root, process.argv[sharedIndex + 1])],
              [
                'shared-profile',
                resolve(
                  dirname(resolve(root, process.argv[sharedIndex + 1])),
                  'profiles',
                  profile,
                  'manifest.json',
                ),
              ],
            ]
          : []),
        // Core transfers this producer's ordinary receipt and payload inside
        // engine-dist. A mismatched point input cannot satisfy base admission.
        [
          'core',
          resolve(
            root,
            'packages/vite-plugin-shader/dist/engine-inputs/ci',
            profile,
            'manifest.json',
          ),
        ],
        ['cached', resolve(inputRoot, profile, 'manifest.json')],
      ];
      for (const [kind, path] of candidates) {
        const shared = reusableSharedShader(root, path, inputFingerprint, (reason) =>
          console.log(
            `[shader-profile] ${kind} ${profile} unavailable: ${reason}; trying next input`,
          ),
        );
        if (shared !== null) {
          shaderManifests.set(profile, shared);
          console.log(`[shader-profile] verified ${kind} ${profile}; compile count=0`);
          break;
        }
      }
      if (shaderManifests.has(profile)) continue;
    }
    // Inherit the caller's process group so the browser gate's existing
    // supervisor also owns this compiler and its children on cancellation.
    const resources = runnerResources();
    const result = spawnSync(
      process.execPath,
      [
        `--max-old-space-size=${shaderProducerHeapSize(resources)}`,
        'scripts/build-shared-inputs.mjs',
        '--compiled-shaders',
        '--root',
        root,
        '--out',
        resolve(inputRoot, profile),
        ...profileFlags[profile],
      ],
      {
        cwd: root,
        stdio: 'inherit',
      },
    );
    if (result.error !== undefined) throw result.error;
    if (result.signal)
      throw new Error(`Shader profile ${profile} compiler exited by ${result.signal}`);
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}
// Packaging is also a provenance boundary. Without --build, raw publication
// bytes cannot acquire today's source digest merely by being in --input.
if (!process.argv.includes('--build')) {
  for (const profile of profiles) {
    const inputFingerprint = sharedShaderInputFingerprint(root, {
      pointShadows: !profileFlags[profile].includes('--no-point-shadows'),
      screenSsao: !profileFlags[profile].includes('--no-screen-ssao'),
    });
    let reason;
    const manifest = reusableSharedShader(
      root,
      resolve(inputRoot, profile, 'manifest.json'),
      inputFingerprint,
      (message) => {
        reason = message;
      },
    );
    if (manifest === null) {
      throw new Error(
        `shader-profile-input-unverified: ${profile}: ${reason}. ` +
          `Regenerate with node scripts/forgeax/prepare-shader-release-inputs.mjs --build --profile ${profile} --input ${JSON.stringify(inputRoot)} --output ${JSON.stringify(outputRoot)}`,
      );
    }
    shaderManifests.set(profile, manifest);
  }
}
const importPattern = /^\s*#define_import_path\s+([A-Za-z0-9_.:-]+)/m;

async function collectShaderSources(root) {
  const sources = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = resolve(root, entry.name);
    if (entry.isDirectory()) {
      sources.push(...(await collectShaderSources(path)));
    } else if (entry.isFile() && entry.name.endsWith('.wgsl')) {
      sources.push(path);
    }
  }
  return sources;
}

const imports = {};
for (const path of (await collectShaderSources(sourceRoot)).sort()) {
  const source = await readFile(path, 'utf8');
  const identifier = importPattern.exec(source)?.[1];
  if (identifier !== undefined) imports[identifier] = source;
}

const defaultSurfaceSource = imports['forgeax_material::default_standard_surface'];
if (defaultSurfaceSource === undefined) {
  throw new Error('default_standard_surface is missing from the shader import source catalog');
}
const standardTemplate = await readFile(resolve(sourceRoot, 'default-standard-pbr.wgsl'), 'utf8');
const surfaceSlotModule = /^\s*#import\s+([A-Za-z0-9_.:-]+::slot::surface)::/m.exec(
  standardTemplate,
)?.[1];
if (surfaceSlotModule === undefined) {
  throw new Error('Standard shader does not declare the canonical surface slot import');
}
imports[surfaceSlotModule] = defaultSurfaceSource.replace(
  /^\s*#define_import_path\s+[^\n]+/m,
  `#define_import_path ${surfaceSlotModule}`,
);

const shaderSourceDigest = engineShaderSourceDigest(sourceRoot);
if (shaderSourceDigest === undefined) {
  throw new Error(`engine shader sources are missing: ${sourceRoot}`);
}

await mkdir(outputRoot, { recursive: true });
const containerPath = resolve(outputRoot, PACKAGED_PROFILES_FILE);
// A single-profile preparation keeps the other profile only when it was
// compiled from the same WGSL; a stale sibling would be rejected at load.
let previous;
try {
  previous = decodePackagedProfiles(await readFile(containerPath));
} catch (cause) {
  if (cause?.code !== 'ENOENT')
    console.log(`[shader-profile] replacing unreadable ${containerPath}`);
}
const publications = {};
for (const profile of PACKAGED_PROFILE_NAMES) {
  if (profiles.includes(profile)) {
    publications[profile] = JSON.parse(
      await readFile(
        shaderManifests.get(profile) ?? resolve(inputRoot, profile, 'shaders/manifest.json'),
        'utf8',
      ),
    );
  } else if (previous?.shaderSourceDigest === shaderSourceDigest) {
    const retained = packagedProfilePublication(previous, profile);
    if (retained !== undefined) publications[profile] = retained;
  }
}
await writeFile(
  containerPath,
  encodePackagedProfiles({ shaderSourceDigest, imports, publications }),
);
// Per-profile directories are the previous packaged layout.
for (const retired of ['base-base', 'point-base', ...PACKAGED_PROFILE_NAMES]) {
  await rm(resolve(outputRoot, retired), { recursive: true, force: true });
}

process.stdout.write(
  `${JSON.stringify({ outputRoot, profiles, imports: Object.keys(imports).length }, null, 2)}\n`,
);
