import { cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MobileNativePlatform } from './native-package-mobile.js';
import type { CommandResult } from './types.js';
import { completeCommand, failCommand as fail } from './types.js';

export interface NodeImportViolation {
  readonly file: string;
  readonly specifier: string;
}

export interface NodeImportScanReport {
  readonly scannedFiles: number;
  readonly violations: readonly NodeImportViolation[];
}

const NODE_IMPORT_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]node:([^'"]+)['"]/g;
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts']);

async function collectJsFiles(target: string, out: string[]): Promise<void> {
  const st = await stat(target);
  if (st.isFile()) {
    if (JS_EXTS.has(extname(target).toLowerCase())) out.push(target);
    return;
  }
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    await collectJsFiles(join(target, entry.name), out);
  }
}

/**
 * Static zero-`node:*` gate for native game bundles (Design Doc Hard Redline #5).
 * Returns `ok` when 0 `node:*` imports are found; fails with structured violations otherwise.
 */
export async function scanBundleForNodeImports(
  targetPath: string,
): Promise<CommandResult<NodeImportScanReport>> {
  const resolved = resolve(targetPath);
  try {
    await stat(resolved);
  } catch {
    return fail(
      'native-scan-target-missing',
      `an existing bundle file or directory at ${resolved}`,
      'Build the game bundle before running the zero-node:* scan.',
      { targetPath: resolved },
    );
  }
  const files: string[] = [];
  await collectJsFiles(resolved, files);
  const violations: NodeImportViolation[] = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    NODE_IMPORT_RE.lastIndex = 0;
    for (let match = NODE_IMPORT_RE.exec(text); match !== null; match = NODE_IMPORT_RE.exec(text)) {
      violations.push({ file, specifier: `node:${match[1] ?? ''}` });
    }
  }
  if (violations.length > 0) {
    return fail(
      'native-package-node-import-forbidden',
      'zero node:* imports in the native game runtime bundle',
      'Replace Node-only shims with @forgeax/engine-platform-native and @forgeax/engine-render-kernel/native-cabi.',
      { scannedFiles: files.length, violations: violations.slice(0, 30) },
    );
  }
  return completeCommand({ scannedFiles: files.length, violations: [] });
}

export interface ScaffoldMobileHostOptions {
  readonly platform: MobileNativePlatform;
  readonly outputDir: string;
  readonly bundleId: string;
  readonly appName: string;
  readonly version?: string;
  /** Optional path to a built `forgeax-runtime.aar` (Android) or `ForgeaxRuntime.xcframework` (iOS). */
  readonly runtimeArtifactPath?: string;
  /** Optional staged Zero-WASM `game/` directory copied into Android `app/src/main/assets` or iOS `Resources/game`. */
  readonly gameBundleDir?: string;
  /** Optional explicit template root override (defaults to `@forgeax/engine-platform-native/hosts`). */
  readonly templateRoot?: string;
}

export interface ScaffoldedMobileHostReceipt {
  readonly platform: MobileNativePlatform;
  readonly outputDir: string;
  readonly bundleId: string;
  readonly appName: string;
  readonly version: string;
  readonly runtimeArtifactCopied: string | null;
  readonly gameBundleCopied?: string | null;
}

async function resolveDefaultHostsRoot(): Promise<string | undefined> {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const cand of [
    resolve(here, '..', '..', 'platform-native', 'hosts'),
    resolve(here, '..', '..', '..', 'platform-native', 'hosts'),
    resolve(here, '..', 'node_modules', '@forgeax', 'engine-platform-native', 'hosts'),
  ]) {
    try {
      if ((await stat(cand)).isDirectory()) return cand;
    } catch {
      // Try next location.
    }
  }
  return undefined;
}

/**
 * Scaffolds a standard committable Android Gradle or iOS XcodeGen commercial host shell
 * backed by `@forgeax/engine-platform-native` (`forgeax-runtime.aar` / `ForgeaxRuntime.xcframework`
 * + in-process `NativeBridge` plugin hooks).
 */
export async function scaffoldMobileCommercialHost(
  options: ScaffoldMobileHostOptions,
): Promise<CommandResult<ScaffoldedMobileHostReceipt>> {
  const bundleId = options.bundleId.trim();
  const appName = options.appName.trim();
  const version = (options.version ?? '1.0.0').trim();
  if (!bundleId || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/.test(bundleId)) {
    return fail(
      'native-host-identity-invalid',
      'a valid reverse-DNS bundle/application ID',
      'Pass bundleId such as com.studio.game.',
    );
  }
  if (!appName) {
    return fail(
      'native-host-identity-invalid',
      'a non-empty application display name',
      'Pass appName such as "My Game".',
    );
  }

  const hostsRoot = options.templateRoot ?? (await resolveDefaultHostsRoot());
  if (!hostsRoot) {
    return fail(
      'native-host-template-missing',
      'standard mobile host templates from @forgeax/engine-platform-native/hosts',
      'Ensure @forgeax/engine-platform-native is installed in the workspace.',
    );
  }
  const srcTemplate = join(hostsRoot, options.platform);
  try {
    if (!(await stat(srcTemplate)).isDirectory()) {
      return fail(
        'native-host-template-missing',
        `template directory at ${srcTemplate}`,
        'Verify platform is android or ios.',
      );
    }
  } catch {
    return fail(
      'native-host-template-missing',
      `template directory at ${srcTemplate}`,
      'Verify platform is android or ios.',
    );
  }

  const outputDir = resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });
  await cp(srcTemplate, outputDir, { recursive: true });

  let runtimeArtifactCopied: string | null = null;
  let gameBundleCopied: string | null = null;
  if (options.platform === 'android') {
    const gradlePath = join(outputDir, 'app', 'build.gradle.kts');
    let gradle = await readFile(gradlePath, 'utf8');
    gradle = gradle
      .replace(/applicationId\s*=\s*"[^"]+"/, `applicationId = "${bundleId}"`)
      .replace(/versionName\s*=\s*"[^"]+"/, `versionName = "${version}"`);
    await writeFile(gradlePath, gradle, 'utf8');

    const manifestPath = join(outputDir, 'app', 'src', 'main', 'AndroidManifest.xml');
    try {
      let manifest = await readFile(manifestPath, 'utf8');
      manifest = manifest.replace(/android:label="[^"]+"/, `android:label="${appName}"`);
      await writeFile(manifestPath, manifest, 'utf8');
    } catch {
      // Optional manifest label rewrite.
    }

    if (options.runtimeArtifactPath) {
      const libsDir = join(outputDir, 'app', 'libs');
      await mkdir(libsDir, { recursive: true });
      const dst = join(libsDir, 'forgeax-runtime.aar');
      await cp(resolve(options.runtimeArtifactPath), dst, { recursive: true });
      runtimeArtifactCopied = dst;
    }
    if (options.gameBundleDir) {
      const assetsDir = join(outputDir, 'app', 'src', 'main', 'assets');
      await mkdir(assetsDir, { recursive: true });
      await cp(resolve(options.gameBundleDir), assetsDir, { recursive: true });
      gameBundleCopied = assetsDir;
    }
  } else {
    const ymlPath = join(outputDir, 'project.yml');
    let yml = await readFile(ymlPath, 'utf8');
    yml = yml
      .replace(/PRODUCT_BUNDLE_IDENTIFIER:\s*.+/, `PRODUCT_BUNDLE_IDENTIFIER: ${bundleId}`)
      .replace(/CFBundleDisplayName:\s*.+/, `CFBundleDisplayName: ${appName}`)
      .replace(/CFBundleShortVersionString:\s*"[^"]+"/, `CFBundleShortVersionString: "${version}"`);
    await writeFile(ymlPath, yml, 'utf8');

    if (options.runtimeArtifactPath) {
      const fwDir = join(outputDir, 'Frameworks');
      await mkdir(fwDir, { recursive: true });
      const dst = join(fwDir, 'ForgeaxRuntime.xcframework');
      await cp(resolve(options.runtimeArtifactPath), dst, { recursive: true });
      runtimeArtifactCopied = dst;
    }
    if (options.gameBundleDir) {
      const gameDir = join(outputDir, 'Resources', 'game');
      await mkdir(gameDir, { recursive: true });
      await cp(resolve(options.gameBundleDir), gameDir, { recursive: true });
      gameBundleCopied = gameDir;
    }
  }

  return completeCommand({
    platform: options.platform,
    outputDir,
    bundleId,
    appName,
    version,
    runtimeArtifactCopied,
    ...(gameBundleCopied !== null ? { gameBundleCopied } : {}),
  });
}

export interface NativeDoctorReport {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly v8SdkDir: string | null;
  readonly v8SdkManifestPresent: boolean;
  readonly desktopV8HostBinary: string | null;
  readonly androidAar: string | null;
  readonly iosXcframework: string | null;
  readonly mobileHostTemplatesDir: string | null;
  readonly androidSdkDir: string | null;
}

async function existsAt(candidate: string): Promise<boolean> {
  try {
    await stat(candidate);
    return true;
  } catch {
    return false;
  }
}

/**
 * Inspects local ForgeAX native runtime prerequisites (V8 13.6 SDK cache, built Layer 1/2
 * V8 Host artifacts, mobile host templates, and Android SDK path) without mutating disk.
 */
export async function inspectNativeToolchainDoctor(
  projectRoot = process.cwd(),
): Promise<CommandResult<NativeDoctorReport>> {
  const here = dirname(fileURLToPath(import.meta.url));
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
  const v8Candidates = [
    process.env.FORGEAX_V8_SDK_DIR,
    home ? join(home, '.cache', 'forgeax', 'runtimes', 'puerts-v8-13.6.233.17') : undefined,
  ].filter((p): p is string => Boolean(p));

  let v8SdkDir: string | null = null;
  for (const cand of v8Candidates) {
    if (await existsAt(cand)) {
      v8SdkDir = cand;
      break;
    }
  }
  const v8SdkManifestPresent =
    v8SdkDir !== null && (await existsAt(join(v8SdkDir, 'v8-sdk-manifest.json')));

  const nativeRuntimeRoots = [
    resolve(projectRoot, 'packages', 'native-runtime'),
    resolve(here, '..', '..', 'native-runtime'),
    resolve(here, '..', '..', '..', 'native-runtime'),
  ];

  const findFirst = async (rel: string): Promise<string | null> => {
    for (const root of nativeRuntimeRoots) {
      const cand = join(root, rel);
      if (await existsAt(cand)) return cand;
    }
    return null;
  };

  const hostExe = process.platform === 'win32' ? 'forgeax-v8-host.exe' : 'forgeax-v8-host';
  const desktopV8HostBinary = await findFirst(join('v8-host', 'build', hostExe));
  const androidAar = await findFirst(join('dist-mobile', 'forgeax-runtime.aar'));
  const iosXcframework = await findFirst(join('dist-mobile', 'ForgeaxRuntime.xcframework'));
  const mobileHostTemplatesDir = (await resolveDefaultHostsRoot()) ?? null;

  const androidSdkCandidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    home ? join(home, 'Library', 'Android', 'sdk') : undefined,
    home ? join(home, 'Android', 'Sdk') : undefined,
  ].filter((p): p is string => Boolean(p));
  let androidSdkDir: string | null = null;
  for (const cand of androidSdkCandidates) {
    if (await existsAt(cand)) {
      androidSdkDir = cand;
      break;
    }
  }

  return completeCommand({
    platform: process.platform,
    arch: process.arch,
    v8SdkDir,
    v8SdkManifestPresent,
    desktopV8HostBinary,
    androidAar,
    iosXcframework,
    mobileHostTemplatesDir,
    androidSdkDir,
  });
}
