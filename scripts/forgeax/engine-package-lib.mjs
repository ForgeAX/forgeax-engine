import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, cp, lstat, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  runnerResources,
  shaderProducerCompileWorkers,
  shaderProducerHeapSize,
} from '../lib/runner-resources.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Internal runtime workspace packages bundled inside `@forgeax/engine` (never published standalone). */
export function isBundledEngineMemberName(name) {
  return name.startsWith('@forgeax/engine-') || name === '@forgeax/modeling-kernel';
}

/** Discover distributable templates from their required template.json files. */
export function discoverEngineTemplates(templatesRoot = resolve(REPOSITORY_ROOT, 'templates')) {
  const templates = [];
  for (const entry of readdirSync(templatesRoot, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    if (!entry.isDirectory()) continue;
    // Workspace dependency materialization is not a template declaration.
    if (entry.name === 'node_modules') continue;
    const descriptorPath = resolve(templatesRoot, entry.name, 'template.json');
    if (!existsSync(descriptorPath)) {
      throw new Error(`engine-template-descriptor-missing: ${entry.name}`);
    }
    let descriptor;
    try {
      descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));
    } catch (cause) {
      throw new Error(
        `engine-template-descriptor-invalid: ${entry.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    if (
      descriptor === null ||
      typeof descriptor !== 'object' ||
      typeof descriptor.id !== 'string' ||
      descriptor.id !== entry.name ||
      descriptor.id.length === 0 ||
      descriptor.id.includes('/') ||
      descriptor.id.includes('\\') ||
      typeof descriptor.purpose !== 'string' ||
      descriptor.purpose.trim().length === 0 ||
      descriptor.defaultIdentity === null ||
      typeof descriptor.defaultIdentity !== 'object' ||
      typeof descriptor.defaultIdentity.name !== 'string' ||
      descriptor.defaultIdentity.name.trim().length === 0 ||
      typeof descriptor.defaultIdentity.packageName !== 'string' ||
      descriptor.defaultIdentity.packageName.trim().length === 0 ||
      !Array.isArray(descriptor.journeys) ||
      descriptor.journeys.length === 0 ||
      descriptor.journeys.some(
        (journey) => typeof journey !== 'string' || journey.trim().length === 0,
      )
    ) {
      throw new Error(`engine-template-descriptor-invalid: ${entry.name}`);
    }
    templates.push(Object.freeze({ id: descriptor.id, sourceRoot: `templates/${entry.name}` }));
  }
  if (templates.length === 0) throw new Error(`engine-template-descriptor-empty: ${templatesRoot}`);
  return Object.freeze(templates);
}

export const ENGINE_TEMPLATES = discoverEngineTemplates();

/**
 * Whether a project `.gitignore` keeps DevKit's `.forgeax/` state (caches, builds, run
 * records) out of version control: a pattern naming the directory, not negated later.
 */
export function ignoresProjectState(gitignore) {
  let ignored = false;
  for (const raw of gitignore.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const pattern = (negated ? line.slice(1) : line).replace(/^\//, '').replace(/\/(\*\*)?$/, '');
    if (pattern === '.forgeax' || pattern === '.forgeax/**') ignored = !negated;
  }
  return ignored;
}

export const ENGINE_SOURCE_GIT_DEPENDENCIES = Object.freeze([
  'third_party/wgpu',
  'third_party/blitz',
]);

export const ENGINE_RESOURCE_ALLOWLIST = Object.freeze([
  Object.freeze({
    id: 'preview-canonical-kit',
    package: '@forgeax/engine-devkit',
    sourceRoot: 'packages/devkit/assets/canonical-kit',
    packageRoot: 'assets/canonical-kit',
    files: Object.freeze(['cook-receipt.json', 'sky.hdr', 'sky.hdr.meta.json']),
  }),
]);

export const ENGINE_RETIRED_PACKAGE_FILES = Object.freeze({
  '@forgeax/engine-vite-plugin-pack': Object.freeze([
    'dist/runtime.d.ts',
    'dist/runtime.d.ts.map',
    'dist/runtime.mjs',
    'dist/runtime.mjs.map',
  ]),
});

export const ENGINE_SOURCE_WASM = Object.freeze([
  Object.freeze({
    package: '@forgeax/engine-physics-rapier3d',
    root: 'packages/physics-rapier3d/pkg',
    postinstallScripts: Object.freeze([]),
    files: Object.freeze([
      'rapier-native.mjs',
      'rapier-native.d.mts',
      'rapier-simd.mjs',
      'rapier-simd.d.mts',
      'rapier-simd.wasm',
      'rapier.wasm',
      'rapier.mjs',
      'rapier.d.mts',
      'LICENSE',
      'provenance.json',
    ]),
  }),
  Object.freeze({
    package: '@forgeax/engine-ui-blitz',
    root: 'packages/ui-blitz/pkg',
    files: Object.freeze([
      'provenance.json',
      'ui-native.mjs',
      'ui-native.d.mts',
      'ui_blitz.js',
      'ui_blitz.d.ts',
      'ui_blitz_bg.wasm',
      'ui_blitz_bg.wasm.d.ts',
    ]),
  }),
  Object.freeze({
    package: '@forgeax/engine-render-wasm',
    root: 'packages/render-wasm/pkg',
    files: Object.freeze([
      'package.json',
      'provenance.json',
      'README.md',
      'render_wasm.d.ts',
      'render_wasm.js',
      'render_wasm_bg.wasm',
      'render_wasm_bg.wasm.d.ts',
      'wechat/provenance.json',
      'wechat/render_wasm.d.ts',
      'wechat/render_wasm.js',
      'wechat/render_wasm_bg.wasm',
      'wechat/render_wasm_bg.wasm.d.ts',
      'webgpu/package.json',
      'webgpu/provenance.json',
      'webgpu/render_wasm.d.ts',
      'webgpu/render_wasm.js',
      'webgpu/render_wasm_bg.wasm',
      'webgpu/render_wasm_bg.wasm.d.ts',
      'webgl2/package.json',
      'webgl2/provenance.json',
      'webgl2/render_wasm.d.ts',
      'webgl2/render_wasm.js',
      'webgl2/render_wasm_bg.wasm',
      'webgl2/render_wasm_bg.wasm.d.ts',
      'composer/package.json',
      'composer/provenance.json',
      'composer/render_wasm.d.ts',
      'composer/render_wasm.js',
      'composer/render_wasm_bg.wasm',
      'composer/render_wasm_bg.wasm.d.ts',
    ]),
  }),
  Object.freeze({
    package: '@forgeax/engine-fbx',
    root: 'packages/fbx/pkg',
    files: Object.freeze(['fbx-wasm.mjs', 'fbx-wasm.wasm']),
  }),
  Object.freeze({
    package: '@forgeax/engine-codec',
    root: 'packages/codec/pkg',
    files: Object.freeze([
      'basis_transcoder.mjs',
      'basis_transcoder.wasm',
      'encode/basis_encoder.mjs',
      'encode/basis_encoder.wasm',
    ]),
  }),
  Object.freeze({
    package: '@forgeax/modeling-kernel',
    root: 'packages/modeling-kernel/dist',
    postinstallScripts: Object.freeze([]),
    files: Object.freeze([
      'modeling_kernel.wasm',
      'modeling_kernel.wasm.gz',
      'modeling_kernel_core.wasm',
      'modeling_kernel_core.wasm.gz',
      'modeling_kernel_poly.wasm',
      'modeling_kernel_poly.wasm.gz',
      'generated/modeling-kernel-abi.d.ts',
      'provenance.json',
    ]),
  }),
]);

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function assertNoRetiredPackageFiles(packageName, files) {
  const retired = ENGINE_RETIRED_PACKAGE_FILES[packageName] ?? [];
  const normalized = new Set(files.map((path) => path.replace(/^package\//, '')));
  const leaked = retired.filter((path) => normalized.has(path));
  if (leaked.length > 0) {
    throw new Error(`engine-retired-package-file: ${packageName}: ${leaked.join(', ')}`);
  }
}

export async function filesUnder(root, directory = root) {
  const files = [];
  for (const name of (await readdir(directory)).sort()) {
    const path = resolve(directory, name);
    const info = await lstat(path);
    if (info.isDirectory()) files.push(...(await filesUnder(root, path)));
    else if (info.isFile()) files.push(path);
    else if (info.isSymbolicLink()) throw new Error(`engine-symlink-not-portable: ${path}`);
  }
  return files;
}

export async function prepareWasmPackageForPack({
  packageRoot,
  helperSource,
  postinstallScripts,
  wasmFiles,
  releaseVersion,
}) {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-wasm-stage-'));
  const stagedPackageRoot = resolve(root, 'package');
  const producerOnly = new Set(
    ['node_modules', '.git', 'target', '.native-build', '.wasm-build'].map((name) =>
      resolve(packageRoot, name),
    ),
  );
  await cp(packageRoot, stagedPackageRoot, {
    recursive: true,
    // Native producer caches can be several GiB and never belong to npm staging.
    filter: (path) => !producerOnly.has(path),
  });
  for (const controlFile of ['.gitignore', '.npmignore']) {
    await rm(resolve(stagedPackageRoot, controlFile), { force: true });
  }
  const manifestPath = resolve(stagedPackageRoot, 'package.json');
  const manifest = stablePackageManifest(
    JSON.parse(await readFile(manifestPath, 'utf8')),
    releaseVersion,
  );
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  if (postinstallScripts.length > 0) {
    const helperPath = resolve(stagedPackageRoot, 'scripts', 'ensure-wasm-lib.mjs');
    await cp(helperSource, helperPath);
  }
  for (const script of postinstallScripts) {
    const scriptPath = resolve(stagedPackageRoot, script);
    const source = await readFile(scriptPath, 'utf8');
    const rewritten = source.replace(
      '../../../scripts/lib/ensure-wasm-lib.mjs',
      './ensure-wasm-lib.mjs',
    );
    if (rewritten === source) {
      throw new Error(`engine-postinstall-helper-import-missing: ${script}`);
    }
    await writeFile(scriptPath, rewritten);
  }
  for (const file of wasmFiles) {
    try {
      await readFile(resolve(stagedPackageRoot, file));
    } catch (error) {
      throw new Error(`engine-source-wasm-path: ${file}`, { cause: error });
    }
  }
  return { root, packageRoot: stagedPackageRoot };
}

export function streamFile(path, response) {
  createReadStream(path).pipe(response);
}

export async function fetchWithRetry(input, init, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetch(input, init);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((accept) => setTimeout(accept, attempt * 250));
      }
    }
  }
  throw lastError;
}

async function probeNpmPublication(item, tag, fetchImpl) {
  const encodedName = encodeURIComponent(item.name);
  const headers = { accept: 'application/json', 'cache-control': 'no-cache' };
  try {
    const metadataResponse = await fetchImpl(
      `https://registry.npmjs.org/${encodedName}/${encodeURIComponent(item.version)}`,
      { headers, signal: AbortSignal.timeout(30_000) },
    );
    if (!metadataResponse.ok) {
      return { ready: false, reason: `metadata-http-${metadataResponse.status}` };
    }
    const metadata = await metadataResponse.json();
    if (metadata.dist?.integrity !== item.integrity) {
      throw new Error(`npm-published-integrity-mismatch: ${item.name}`);
    }
    if (typeof metadata.dist.tarball !== 'string') {
      return { ready: false, reason: 'tarball-url-missing' };
    }
    const [installResponse, tagsResponse, tarballResponse] = await Promise.all([
      fetchImpl(`https://registry.npmjs.org/${encodedName}`, {
        headers: { ...headers, accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(30_000),
      }),
      tag === undefined
        ? undefined
        : fetchImpl(`https://registry.npmjs.org/-/package/${encodedName}/dist-tags`, {
            headers,
            signal: AbortSignal.timeout(30_000),
          }),
      fetchImpl(metadata.dist.tarball, {
        method: 'GET',
        signal: AbortSignal.timeout(5 * 60_000),
        headers: { 'cache-control': 'no-cache' },
      }),
    ]);
    if (!installResponse.ok) {
      return { ready: false, reason: `install-metadata-http-${installResponse.status}` };
    }
    const installed = (await installResponse.json()).versions?.[item.version];
    if (installed === undefined)
      return { ready: false, reason: 'install-metadata-version-missing' };
    if (installed.dist?.integrity !== item.integrity) {
      throw new Error(`npm-published-integrity-mismatch: ${item.name}`);
    }
    if (tagsResponse !== undefined && !tagsResponse.ok) {
      return { ready: false, reason: `dist-tags-http-${tagsResponse.status}` };
    }
    if (tagsResponse !== undefined) {
      const tags = await tagsResponse.json();
      if (tags[tag] !== item.version) {
        return { ready: false, reason: `dist-tag-${tag}-${tags[tag] ?? 'missing'}` };
      }
    }
    if (!tarballResponse.ok) {
      return { ready: false, reason: `tarball-http-${tarballResponse.status}` };
    }
    const bytes = Buffer.from(await tarballResponse.arrayBuffer());
    if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== item.integrity) {
      throw new Error(`npm-published-integrity-mismatch: ${item.name}`);
    }
    return { ready: true };
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith('npm-published-integrity-mismatch:')) {
      throw cause;
    }
    return { ready: false, reason: cause instanceof Error ? cause.message : String(cause) };
  }
}

export async function waitForNpmPublications(
  items,
  {
    tag,
    fetchImpl = fetch,
    timeoutMs = 30 * 60_000,
    intervalMs = 10_000,
    now = Date.now,
    sleep = (duration) => new Promise((accept) => setTimeout(accept, duration)),
    onProgress = () => {},
  },
) {
  const startedAt = now();
  const pending = new Map(items.map((item) => [item.name, item]));
  const reasons = new Map();
  while (pending.size > 0) {
    const probes = await Promise.all(
      [...pending.values()].map(async (item) => ({
        item,
        result: await probeNpmPublication(item, tag, fetchImpl),
      })),
    );
    for (const { item, result } of probes) {
      if (result.ready) {
        pending.delete(item.name);
        reasons.delete(item.name);
      } else {
        reasons.set(item.name, result.reason);
      }
    }
    const elapsed = now() - startedAt;
    onProgress({
      elapsedMs: elapsed,
      tag,
      verified: items.length - pending.size,
      pending: [...pending.keys()].map((name) => ({ name, reason: reasons.get(name) })),
    });
    if (pending.size === 0) return { verified: items.length, tag };
    if (elapsed >= timeoutMs) {
      const detail = [...pending.keys()]
        .map((name) => `${name}: ${reasons.get(name) ?? 'unknown'}`)
        .join(', ');
      throw new Error(`npm-publication-not-visible: ${detail}`);
    }
    await sleep(Math.min(intervalMs, timeoutMs - elapsed));
  }
  return { verified: items.length, tag };
}

export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stable(child)]),
  );
}

/**
 * Normalize workspace prefixes and unordered pnpm license inventory collections.
 * The report is shipped inside the Engine package, so absolute checkout paths
 * would make otherwise identical builds differ between runners.
 */
export function normalizeLicenseReport(value, workspaceRoot) {
  const root = resolve(workspaceRoot);
  const visit = (entry, field) => {
    if (Array.isArray(entry))
      return entry
        .map((child) => visit(child, field))
        .sort((left, right) => {
          const a = JSON.stringify(stable(left));
          const b = JSON.stringify(stable(right));
          return a < b ? -1 : a > b ? 1 : 0;
        });
    if (entry === null || typeof entry !== 'object') {
      if (field !== 'paths' || typeof entry !== 'string') return entry;
      if (!isAbsolute(entry)) return entry.split(sep).join('/');
      const path = relative(root, entry).split(sep).join('/');
      if (path === '..' || path.startsWith('../')) {
        throw new Error(`engine-license-path-outside-workspace: ${entry}`);
      }
      return path || '.';
    }
    return Object.fromEntries(
      Object.entries(entry).map(([key, child]) => [key, visit(child, key)]),
    );
  };
  return visit(value, '');
}

function stablePackageManifest(manifest, releaseVersion) {
  if (releaseVersion !== undefined) manifest.version = releaseVersion;
  for (const section of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const value = manifest[section];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    if (releaseVersion !== undefined) {
      for (const name of Object.keys(value)) {
        if (
          name === '@forgeax/engine' ||
          isBundledEngineMemberName(name) ||
          name === '@forgeax/view'
        ) {
          value[name] = releaseVersion;
        }
      }
    }
    manifest[section] = Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
    );
  }
  return manifest;
}

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function writeString(header, offset, width, value) {
  header.write(value, offset, Math.min(width, Buffer.byteLength(value)), 'utf8');
}

function tarHeader(path, bytes, mode, type = '0') {
  const segments = path.split('/');
  let name = path;
  const prefixSegments = [];
  while (Buffer.byteLength(name) > 100 && segments.length > 1) {
    prefixSegments.push(segments.shift());
    name = segments.join('/');
  }
  const prefix = prefixSegments.join('/');
  if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155)
    throw new Error(`engine-package-path-too-long: ${path}`);
  const header = Buffer.alloc(512);
  writeString(header, 0, 100, name);
  writeString(header, 100, 8, octal(mode, 8));
  writeString(header, 108, 8, octal(0, 8));
  writeString(header, 116, 8, octal(0, 8));
  writeString(header, 124, 12, octal(bytes.byteLength, 12));
  writeString(header, 136, 12, octal(499_162_500, 12));
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  writeString(header, 257, 6, 'ustar\0');
  writeString(header, 263, 2, '00');
  writeString(header, 345, 155, prefix);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeString(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

function paxPathRecord(path) {
  const body = ` path=${path}\n`;
  let length = Buffer.byteLength(body) + 2;
  for (;;) {
    const record = `${length}${body}`;
    const bytes = Buffer.from(record);
    if (bytes.byteLength === length) return bytes;
    length = bytes.byteLength;
  }
}

function packageArchiveMode(archivePath, mode) {
  if (archivePath.endsWith('.wasm')) return 0o644;
  return (mode & 0o111) === 0 ? 0o644 : 0o755;
}

function appendTarEntry(blocks, header, bytes) {
  blocks.push(header, bytes);
  const padding = (512 - (bytes.byteLength % 512)) % 512;
  if (padding > 0) blocks.push(Buffer.alloc(padding));
}

export async function normalizePackageArchive(path, execFileAsync, options = {}) {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-package-'));
  try {
    await execFileAsync('tar', ['-xzf', path, '-C', root]);
    await writePackageArchive(root, path, options);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Write an already staged package with the same canonical tar/gzip format. */
export async function writePackageArchive(root, path, options = {}) {
  const manifestPath = resolve(root, 'package', 'package.json');
  const manifest = stablePackageManifest(
    JSON.parse(await readFile(manifestPath, 'utf8')),
    options.releaseVersion,
  );
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const blocks = [];
  let fileIndex = 0;
  const files = (await filesUnder(resolve(root, 'package'))).filter(
    (file) => !file.endsWith('.tsbuildinfo'),
  );
  for (const file of files) {
    const bytes = await readFile(file);
    const info = await lstat(file);
    const archivePath = relative(root, file).split(sep).join('/');
    const mode = packageArchiveMode(archivePath, info.mode);
    try {
      appendTarEntry(blocks, tarHeader(archivePath, bytes, mode), bytes);
    } catch (cause) {
      if (!(cause instanceof Error) || !cause.message.startsWith('engine-package-path-too-long:')) {
        throw cause;
      }
      const pax = paxPathRecord(archivePath);
      appendTarEntry(blocks, tarHeader(`PaxHeaders/${fileIndex}`, pax, 0o644, 'x'), pax);
      appendTarEntry(blocks, tarHeader(`package/.pax-${fileIndex}`, bytes, mode), bytes);
    }
    fileIndex += 1;
  }
  blocks.push(Buffer.alloc(1024));
  const compressed = gzipSync(Buffer.concat(blocks), { level: 6, mtime: 0 });
  compressed[9] = 0xff;
  await writeFile(path, compressed);
  await chmod(path, 0o644);
}

/**
 * Engine-contributor-only skills kept in the repository for maintainers and excluded
 * from consumer game packages to keep project-local skills focused and lightweight.
 */
export const CONSUMER_EXCLUDED_SKILLS = new Set([
  'forgeax-engine-debug',
  'forgeax-engine-evolve',
  'forgeax-engine-performance',
  'forgeax-engine-shader-optimization',
  'forgeax-engine-vsthree',
  'forgeax-engine-wechat',
  'forgeax-scriptable-pack-review',
]);

/** Filter out internal release/CI/experimental rows when generating consumer `feature-catalog.md`. */
export function filterConsumerCapabilities(capabilities) {
  return capabilities.filter(
    ({ name, form }) =>
      form !== 'test-experimental' &&
      !/^(?:SDK |URP\/HDRP parity|Verified Candidate|Concurrent focused npm publish|Maintenance CLI)/.test(
        name,
      ),
  );
}

/** Generated discovery belongs to the installed release; narrative guides retain their owner. */
export function localEngineDiscoveryLinks(source, prefix) {
  return source.replaceAll(/\]\(([^)\s]+)\)/g, (link, target) => {
    const file = target.slice(target.lastIndexOf('/') + 1);
    return target.includes('/references/') &&
      (file === 'api-index.md' || file === 'feature-catalog.md')
      ? `](${prefix}${file})`
      : link;
  });
}

/**
 * Skills are written against the Engine repository and read in a consumer project, where
 * they sit at `skills/<id>/` and the Engine members at
 * `node_modules/@forgeax/engine/node_modules/<member>/`. A link into a shipped member file
 * is retargeted there; a link to a path the release does not carry keeps its label only.
 *
 * @param {string} source markdown text
 * @param {string} file repository path of the markdown file, e.g. `skills/x/SKILL.md`
 * @param {(directory: string) => { name: string, files: readonly string[], has: (path: string) => boolean } | undefined} member
 *   shipped workspace member for a `packages/<directory>`; `has` answers for a path inside it
 * @param {(repositoryPath: string) => boolean} staged whether a path under `skills/` is staged
 */
export function consumerSkillLinks(source, file, member, staged) {
  const from = posix.dirname(file);
  return source.replaceAll(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, (link, image, label, target) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#') || target.startsWith('<'))
      return link;
    const [path, fragment] = target.split('#');
    const resolved = posix.normalize(posix.join(from, decodeURI(path)));
    if (resolved.startsWith('skills/')) return staged(resolved) ? link : label;
    const match = /^packages\/([^/]+)\/(.+)$/.exec(resolved);
    const owner = match === null ? undefined : member(match[1]);
    if (match !== null && owner !== undefined && !match[2].includes('__tests__')) {
      const first = match[2].split('/')[0];
      const shipped =
        owner.has(match[2]) &&
        (owner.files.includes(first) || owner.files.includes(match[2]) || /^README\b/.test(first));
      if (shipped) {
        const consumer =
          owner.name === '@forgeax/engine'
            ? `node_modules/@forgeax/engine/${match[2]}`
            : `node_modules/@forgeax/engine/node_modules/${owner.name}/${match[2]}`;
        const relative = posix.relative(from, consumer);
        return `${image}[${label}](${relative}${fragment === undefined ? '' : `#${fragment}`})`;
      }
    }
    return label;
  });
}

/**
 * Skill links to Engine members are staged for a consumer project
 * (`node_modules/@forgeax/engine/node_modules/<member>`). Inside the Engine package the
 * same skills sit one directory deeper (`authoring/skills`) and the members are its own
 * `node_modules`. DevKit's `projectSkillLinks` is the inverse, applied on copy to a project.
 */
export function packageSkillLinks(source) {
  return source
    .replace(
      /\]\(((?:\.\.\/)*)node_modules\/@forgeax\/engine\/node_modules\/(@forgeax\/engine-[^)\s]*)\)/g,
      (_link, ups, target) => `](${ups}../node_modules/${target})`,
    )
    .replace(
      /\]\(((?:\.\.\/)*)node_modules\/@forgeax\/engine\/(examples\/[^)\s]*)\)/g,
      (_link, ups, target) => `](${ups}../${target})`,
    );
}

/** Keep cold declaration and profile children inside one runner budget. */
export function engineBuildEnvironment(environment = process.env, resources = runnerResources()) {
  return {
    ...environment,
    NODE_OPTIONS: [
      environment.NODE_OPTIONS,
      `--max-old-space-size=${shaderProducerHeapSize(resources)}`,
    ]
      .filter(Boolean)
      .join(' '),
    FORGEAX_SHADER_COMPILE_WORKERS: String(
      shaderProducerCompileWorkers(resources, environment.FORGEAX_SHADER_COMPILE_WORKERS),
    ),
  };
}

/** Stage progress goes to stderr; the final Engine JSON remains machine-readable. */
export async function engineStage(label, operation, timeoutMs) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  console.error(`[engine-pack] start ${label} at=${new Date().toISOString()}`);
  const heartbeat = setInterval(() => {
    console.error(
      `[engine-pack] running ${label} elapsedMs=${elapsed()} at=${new Date().toISOString()}`,
    );
  }, 30_000);
  heartbeat.unref();
  let timeout;
  try {
    const pending = Promise.resolve().then(operation);
    const result = await (timeoutMs === undefined
      ? pending
      : Promise.race([
          pending,
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
              timeoutMs,
            );
          }),
        ]));
    console.error(
      `[engine-pack] complete ${label} elapsedMs=${elapsed()} at=${new Date().toISOString()}`,
    );
    return result;
  } catch (error) {
    console.error(
      `[engine-pack] failed ${label} elapsedMs=${elapsed()} code=${error?.code ?? error?.name ?? typeof error} signal=${error?.signal ?? 'none'} at=${new Date().toISOString()}`,
    );
    for (const channel of ['stdout', 'stderr']) {
      if (error?.[channel])
        console.error(`[engine-pack] ${channel} tail:\n${String(error[channel]).slice(-8000)}`);
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
  }
}

const WINDOWS_CMD_LINEBREAK_RE = /[\r\n]/;

function assertNoWindowsCmdLineBreaks(value) {
  if (WINDOWS_CMD_LINEBREAK_RE.test(value)) {
    throw new TypeError('Windows cmd.exe arguments cannot contain CR or LF characters');
  }
}

function escapeWindowsCmdPercent(value) {
  return value.replace(/%/g, '%%cd:~,%');
}

function quoteWindowsBatchArg(value) {
  let quoted = '"';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      quoted += `${'\\'.repeat(backslashes * 2)}""`;
    } else {
      quoted += `${'\\'.repeat(backslashes)}${ch}`;
    }
    backslashes = 0;
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`;
}

/**
 * Escapes one argument for `cmd.exe /d /s /c "..."` invoked with `windowsVerbatimArguments: true`
 * targeting Windows batch shims (`pnpm.cmd` / `corepack.cmd`). Double-quoting with `""` and
 * neutralizing `%` prevents BatBadBut double-parse injection while preserving spaces literally.
 */
export function escapeWindowsCmdArg(arg) {
  const raw = String(arg);
  assertNoWindowsCmdLineBreaks(raw);
  return escapeWindowsCmdPercent(quoteWindowsBatchArg(raw));
}

export function buildWindowsCmdCommand(file, commandArgs) {
  const cmd = String(file);
  assertNoWindowsCmdLineBreaks(cmd);
  if (cmd.includes('"')) {
    throw new TypeError('Windows cmd.exe command name cannot contain double quotes');
  }
  const quotedCmd = `"${escapeWindowsCmdPercent(cmd)}"`;
  const line = [quotedCmd, ...commandArgs.map(escapeWindowsCmdArg)].join(' ');
  return `"${line}"`;
}

function resolveWindowsPnpmNative(version, env, pathExists, pathModule) {
  if (!version) return undefined;
  const corepackHome =
    env.COREPACK_HOME ||
    (env.LOCALAPPDATA ? pathModule.resolve(env.LOCALAPPDATA, 'node', 'corepack') : undefined);
  if (!corepackHome) return undefined;
  const candidate = pathModule.resolve(corepackHome, 'v1', 'pnpm', version, 'pnpm-native.exe');
  return pathExists(candidate) ? candidate : undefined;
}

/**
 * Resolves `corepack` / `pnpm` process invocation cleanly on Windows without relying on
 * unquoted `cmd.exe` pass-through. Prefers bundled `corepack.js`, then Corepack's cached
 * `pnpm-native.exe`, and falls back to verbatim-quoted `cmd.exe /d /s /c`.
 */
export function resolvePackageManagerInvocation(file, commandArgs, options = {}) {
  const {
    platform = process.platform,
    execPath = process.execPath,
    pnpmVersion,
    env = process.env,
    pathExists = existsSync,
    pathModule = { dirname, resolve },
  } = options;
  if (platform !== 'win32' || (file !== 'corepack' && file !== 'pnpm')) {
    return { file, args: commandArgs };
  }
  const corepackCli = pathModule.resolve(
    pathModule.dirname(execPath),
    'node_modules',
    'corepack',
    'dist',
    'corepack.js',
  );
  if (pathExists(corepackCli)) {
    return {
      file: execPath,
      args: [corepackCli, ...(file === 'pnpm' ? ['pnpm'] : []), ...commandArgs],
    };
  }
  const requestedSpec = file === 'corepack' ? commandArgs[0] : `pnpm@${pnpmVersion ?? ''}`;
  const pnpmMatch = /^pnpm(?:@(\d+\.\d+\.\d+))?$/.exec(requestedSpec ?? '');
  if (file === 'pnpm' || pnpmMatch !== null) {
    const nativePnpm = resolveWindowsPnpmNative(
      pnpmMatch?.[1] ?? pnpmVersion,
      env,
      pathExists,
      pathModule,
    );
    if (nativePnpm !== undefined) {
      return { file: nativePnpm, args: file === 'corepack' ? commandArgs.slice(1) : commandArgs };
    }
  }
  return {
    file: env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', buildWindowsCmdCommand(file, commandArgs)],
    windowsVerbatimArguments: true,
  };
}
