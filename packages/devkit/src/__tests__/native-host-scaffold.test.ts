import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectNativeToolchainDoctor,
  scaffoldMobileCommercialHost,
  scanBundleForNodeImports,
} from '../native-host-scaffold.js';
import { planMobileNativePackage, stageMobileNativeBundle } from '../native-package-mobile.js';
import { runUnifiedCli } from '../unified-cli.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('mobile commercial host scaffolding & V8 Host single-track packager', () => {
  it('enforces zero node:* imports via scanBundleForNodeImports', async () => {
    const dir = await makeTempDir('forgeax-scan-');
    await writeFile(join(dir, 'clean.mjs'), 'export const x = 1;\n', 'utf8');
    const clean = await scanBundleForNodeImports(dir);
    expect(clean.ok).toBe(true);
    if (clean.ok) expect(clean.value.scannedFiles).toBe(1);

    await writeFile(join(dir, 'bad.mjs'), "import fs from 'node:fs';\nexport { fs };\n", 'utf8');
    const bad = await scanBundleForNodeImports(dir);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('native-package-node-import-forbidden');
  });

  it('scaffolds Android Gradle and iOS XcodeGen commercial hosts with custom bundle IDs and runtime artifacts', async () => {
    const work = await makeTempDir('forgeax-scaffold-');
    const fakeAar = join(work, 'forgeax-runtime.aar');
    await writeFile(fakeAar, 'PK-fake-aar', 'utf8');

    const androidOut = join(work, 'android-host');
    const aRes = await scaffoldMobileCommercialHost({
      platform: 'android',
      outputDir: androidOut,
      bundleId: 'com.forgeax.sample.mobile',
      appName: 'Sample Mobile',
      version: '2.3.4',
      runtimeArtifactPath: fakeAar,
    });
    expect(aRes.ok).toBe(true);
    const gradle = await readFile(join(androidOut, 'app', 'build.gradle.kts'), 'utf8');
    expect(gradle).toContain('applicationId = "com.forgeax.sample.mobile"');
    expect(gradle).toContain('versionName = "2.3.4"');
    expect((await stat(join(androidOut, 'app', 'libs', 'forgeax-runtime.aar'))).isFile()).toBe(
      true,
    );

    const fakeXcfw = join(work, 'ForgeaxRuntime.xcframework');
    await writeFile(fakeXcfw, 'fake-xcfw-marker', 'utf8');
    const iosOut = join(work, 'ios-host');
    const iRes = await scaffoldMobileCommercialHost({
      platform: 'ios',
      outputDir: iosOut,
      bundleId: 'com.forgeax.sample.ios',
      appName: 'Sample iOS',
      version: '2.3.4',
      runtimeArtifactPath: fakeXcfw,
    });
    expect(iRes.ok).toBe(true);
    const yml = await readFile(join(iosOut, 'project.yml'), 'utf8');
    expect(yml).toContain('PRODUCT_BUNDLE_IDENTIFIER: com.forgeax.sample.ios');
    expect(yml).toContain('CFBundleDisplayName: Sample iOS');
    expect(yml).toContain('CFBundleShortVersionString: "2.3.4"');

    // Verify mobile host templates default to NATIVE_GAME_ENTRY ("game.mjs") and copy staged gameBundleDir.
    const kt = await readFile(
      join(
        androidOut,
        'app',
        'src',
        'main',
        'kotlin',
        'com',
        'forgeax',
        'nativehost',
        'ForgeaxGameActivity.kt',
      ),
      'utf8',
    );
    expect(kt).toContain('DEFAULT_ENTRY_ASSET_PATH: String = "game.mjs"');
    expect(kt).not.toContain('bundle/real-native.mjs');

    const swift = await readFile(
      join(iosOut, 'Sources', 'ForgeaxGameViewController.swift'),
      'utf8',
    );
    expect(swift).toContain('defaultEntryAssetPath: String = "game.mjs"');
    expect(swift).not.toContain('bundle/real-native.mjs');

    const gameStage = join(work, 'staged-game');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(gameStage, { recursive: true });
    await writeFile(join(gameStage, 'game.mjs'), 'export const ok = 1;\n', 'utf8');
    const withGameAndroid = await scaffoldMobileCommercialHost({
      platform: 'android',
      outputDir: join(work, 'android-with-game'),
      bundleId: 'com.forgeax.sample.game',
      appName: 'Sample Game',
      gameBundleDir: gameStage,
    });
    expect(withGameAndroid.ok).toBe(true);
    expect(
      (
        await stat(join(work, 'android-with-game', 'app', 'src', 'main', 'assets', 'game.mjs'))
      ).isFile(),
    ).toBe(true);

    const withGameIos = await scaffoldMobileCommercialHost({
      platform: 'ios',
      outputDir: join(work, 'ios-with-game'),
      bundleId: 'com.forgeax.sample.game',
      appName: 'Sample Game',
      gameBundleDir: gameStage,
    });
    expect(withGameIos.ok).toBe(true);
    expect(
      (await stat(join(work, 'ios-with-game', 'Resources', 'game', 'game.mjs'))).isFile(),
    ).toBe(true);
  });

  it('stages a single-track Android V8 Host bundle with zero mobile-preload.cjs and enforces zero node:*', async () => {
    const root = await makeTempDir('forgeax-v8-pkg-');
    const distDir = join(root, 'dist');
    const fakeAar = join(root, 'forgeax-runtime.aar');
    await writeFile(fakeAar, 'aar-bytes', 'utf8');
    const planRes = planMobileNativePackage(
      { root, id: 'sample-game', name: 'Sample Game', packageJson: { version: '1.0.0' } },
      { format: 'native', platform: 'android', arch: 'arm64', bundleId: 'com.forgeax.sample.v8' },
    );
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) return;
    expect(planRes.value.runtime).toBe('v8-host');
    expect(planRes.value.addonFileName).toBe('forgeax-runtime.aar');

    await writeFile(join(root, 'dummy.txt'), 'ok', 'utf8');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(distDir, { recursive: true });
    await writeFile(join(distDir, 'main.mjs'), 'export const boot = () => 42;\n', 'utf8');

    const staged = await stageMobileNativeBundle({
      plan: planRes.value,
      gameDistDir: distDir,
      nativeAddonSource: fakeAar,
    });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.value.runtime).toBe('v8-host');
    expect(staged.value.nativeAddon.path).toBe('native/forgeax-runtime.aar');
    expect(staged.value.files.some((f) => f.path.includes('mobile-preload.cjs'))).toBe(false);

    // Adding a forbidden node:* import fails staging!
    await writeFile(join(distDir, 'leak.mjs'), "import crypto from 'node:crypto';\n", 'utf8');
    const rejected = await stageMobileNativeBundle({
      plan: planRes.value,
      gameDistDir: distDir,
      nativeAddonSource: fakeAar,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe('native-package-node-import-forbidden');
  });

  it('exposes native doctor, native scan-node, and native scaffold-host via unified CLI', async () => {
    const root = await makeTempDir('forgeax-native-cli-');
    const docDirect = await inspectNativeToolchainDoctor(root);
    expect(docDirect.ok).toBe(true);

    const cliDoc = await runUnifiedCli(['native', 'doctor', '--root', root, '--json']);
    expect(cliDoc.ok).toBe(true);
    expect(cliDoc.value).toMatchObject({ platform: process.platform, arch: process.arch });

    const bundleFile = join(root, 'game.mjs');
    await writeFile(bundleFile, 'export const ready = true;\n', 'utf8');
    const cleanCli = await runUnifiedCli([
      'native',
      'scan-node',
      '--root',
      root,
      '--path',
      'game.mjs',
      '--json',
    ]);
    expect(cleanCli.ok).toBe(true);

    await writeFile(bundleFile, "import fs from 'node:fs';\nexport { fs };\n", 'utf8');
    const dirtyCli = await runUnifiedCli([
      'native',
      'scan-node',
      '--root',
      root,
      '--path',
      'game.mjs',
      '--json',
    ]);
    expect(dirtyCli.ok).toBe(false);
    expect(dirtyCli.error?.code).toBe('native-package-node-import-forbidden');

    const scaffoldCli = await runUnifiedCli([
      'native',
      'scaffold-host',
      '--root',
      root,
      '--platform',
      'ios',
      '--output',
      'hosts/ios',
      '--bundle-id',
      'com.forgeax.cli.test',
      '--app-name',
      'CliHost',
      '--json',
    ]);
    expect(scaffoldCli.ok).toBe(true);
    expect(scaffoldCli.value).toMatchObject({
      platform: 'ios',
      bundleId: 'com.forgeax.cli.test',
      appName: 'CliHost',
    });
  }, 30_000);
});
