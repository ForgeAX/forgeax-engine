import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  nativeGameSource,
  nativeHostSource,
  nativeWasmPackages,
} from '../build/native-game-source.js';
import {
  planMobileNativePackage,
  resolveDefaultMobileAddon,
  stageMobileNativeBundle,
} from '../native-package-mobile.js';
import type { PackageOptions, ProjectFacts } from '../types.js';

const sampleFacts: Pick<ProjectFacts, 'root' | 'id' | 'name' | 'packageJson'> = {
  root: '/tmp/sample-mobile-game',
  id: 'sample-game',
  name: 'Sample Game',
  packageJson: { name: 'sample-game', version: '1.2.3' },
};

describe('mobile native package planning & Zero-WASM staging', () => {
  it('plans valid Android and iOS arm64 mobile packages', () => {
    const androidPlan = planMobileNativePackage(sampleFacts, {
      format: 'native',
      platform: 'android',
      arch: 'arm64',
      bundleId: 'com.forgeax.sample',
    });
    expect(androidPlan.ok).toBe(true);
    if (androidPlan.ok) {
      expect(androidPlan.value.platform).toBe('android');
      expect(androidPlan.value.runtime).toBe('v8-host');
      expect(androidPlan.value.zeroWasm).toBe(true);
      expect(androidPlan.value.textureCompression).toBe('astc');
      expect(androidPlan.value.addonFileName).toBe('forgeax-runtime.aar');
    }

    const iosPlan = planMobileNativePackage(sampleFacts, {
      format: 'native',
      platform: 'ios',
      bundleId: 'com.forgeax.sample',
      version: '2.0.0',
    });
    expect(iosPlan.ok).toBe(true);
    if (iosPlan.ok) {
      expect(iosPlan.value.platform).toBe('ios');
      expect(iosPlan.value.runtime).toBe('v8-host');
      expect(iosPlan.value.arch).toBe('arm64');
      expect(iosPlan.value.addonFileName).toBe('ForgeaxRuntime.xcframework');
    }

    const legacyAndroidPlan = planMobileNativePackage(sampleFacts, {
      format: 'native',
      platform: 'android',
      bundleId: 'com.forgeax.sample',
      nodeDist: 'vendor/nodejs-mobile-android',
    });
    expect(legacyAndroidPlan.ok).toBe(true);
    if (legacyAndroidPlan.ok) {
      expect(legacyAndroidPlan.value.runtime).toBe('node-legacy');
      expect(legacyAndroidPlan.value.addonFileName).toBe('libforgeax_render_kernel_napi.so');
    }
  });

  it('rejects invalid arch, bundle ID, version, desktop-only options, and dist/ output', () => {
    const cases: readonly [Partial<PackageOptions>, string][] = [
      [{ arch: 'x64' }, 'native-package-target-invalid'],
      [{ vcRuntime: 'redist' }, 'native-package-target-invalid'],
      [{ bundleId: 'invalid_id' }, 'native-package-identity-invalid'],
      [{ version: '1.2.3-beta' }, 'native-package-identity-invalid'],
      [{ output: 'dist/android-out' }, 'native-package-output-invalid'],
    ];
    for (const [override, expectedCode] of cases) {
      const res = planMobileNativePackage(sampleFacts, {
        format: 'native',
        platform: 'android',
        bundleId: 'com.forgeax.sample',
        ...override,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe(expectedCode);
    }
  });

  it('stages a Zero-WASM bundle, strips .wasm files, and writes verified SHA-256 manifest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-mobile-pkg-'));
    try {
      const gameDist = join(root, 'dist');
      const addonSrc = join(root, 'forgeax-render-kernel.android-arm64.node');
      await mkdir(join(gameDist, 'assets'), { recursive: true });
      await writeFile(join(gameDist, 'game.mjs'), 'console.log("hello mobile");\n', 'utf8');
      await writeFile(
        join(gameDist, 'assets', 'hero.ktx2'),
        new Uint8Array([0xab, 0x4b, 0x54, 0x58]),
      );
      await writeFile(join(gameDist, 'assets', 'legacy.wasm'), new Uint8Array([0, 97, 115, 109]));
      await writeFile(addonSrc, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]));

      const planned = planMobileNativePackage(
        { ...sampleFacts, root },
        {
          format: 'native',
          platform: 'android',
          bundleId: 'com.forgeax.sample',
          output: 'release/sample-android',
        },
      );
      expect(planned.ok).toBe(true);
      if (!planned.ok) return;

      const staged = await stageMobileNativeBundle({
        plan: planned.value,
        gameDistDir: gameDist,
        nativeAddonSource: addonSrc,
      });
      expect(staged.ok).toBe(true);
      if (!staged.ok) return;

      expect(staged.value.zeroWasm).toBe(true);
      expect(staged.value.runtime).toBe('v8-host');
      expect(staged.value.strippedWasmFiles).toEqual(['assets/legacy.wasm']);
      expect(staged.value.nativeAddon.path).toBe('native/forgeax-runtime.aar');
      expect(staged.value.nativeAddon.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(staged.value.files.map((f) => f.path)).toEqual([
        'game/assets/hero.ktx2',
        'game/game.mjs',
      ]);

      const onDisk = JSON.parse(
        await readFile(join(planned.value.outputDir, 'mobile-package-manifest.json'), 'utf8'),
      );
      expect(onDisk.bundleId).toBe('com.forgeax.sample');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('omits rapier*.wasm from desktop and player native builds while preserving WeChat WXWebAssembly', () => {
    const wechatPkgs = nativeWasmPackages(['2', '3'], 'wechat');
    expect(wechatPkgs.map((p) => p.wasm[1])).toContain('wasm/rapier2d.wasm');
    expect(wechatPkgs.map((p) => p.wasm[1])).toContain('wasm/rapier3d.wasm');

    for (const target of ['desktop', 'player'] as const) {
      const pkgs = nativeWasmPackages(['2', '3'], target);
      expect(pkgs.some((p) => p.wasm[1].includes('rapier'))).toBe(false);
      const source = nativeGameSource(target, ['2', '3'], sampleFacts as ProjectFacts);
      expect(source).not.toContain("wasmHost('rapier2d')");
      expect(source).not.toContain("wasmHost('rapier3d')");
      expect(source).toContain('initializeNativeRapier2D()');
      expect(source).toContain('initializeNativeRapier3D()');
      expect(source).toContain('if (!hasNativeBasisTranscoder()) await initBasisTranscoder');
    }
  });

  it('selects the retained Blitz recorder only for native mobile GPU players', () => {
    const playerHost = nativeHostSource({}, { target: 'player' });
    expect(playerHost.imports).not.toContain('gpuShaders');
    const expression = /\bui: (.*?),\s*bundler:/s.exec(playerHost.graphics)?.[1];
    if (!expression) throw new Error('Missing player UI paint source');
    const ui = {
      paintBackend: vi.fn(() => 'vello_gpu'),
      paintIntoKernel: vi.fn(() => true),
      isCompositorActive: vi.fn(() => true),
      setCompositorEnabled: vi.fn(),
      paint: vi.fn(),
    };
    const select = (backendName: string, isTouchDevice = true, useNativeUi = true) =>
      runInNewContext(`(${expression})`, {
        ui,
        useNativeUi,
        isTouchDevice,
        initialStats: { backendName },
      });
    const source = select('Vulkan');
    expect(source.kind).toBe('native');
    expect(select('Metal').kind).toBe('native');
    const target = {};
    expect(source.paint(10, target, 3, 1, false)).toBe('compositor');
    expect(ui.paintIntoKernel).toHaveBeenCalledWith(10, target, 3, 1);
    ui.paintIntoKernel.mockReturnValueOnce(false);
    expect(source.paint(11, target, 3, 2, false)).toBeNull();
    ui.isCompositorActive.mockReturnValueOnce(false);
    expect(source.paint(12, target, 4, 2, true)).toBe('texture');
    expect(ui.setCompositorEnabled.mock.calls).toEqual([[false], [true]]);
    expect(ui.paint).not.toHaveBeenCalled();
    expect(select('Gl').kind).toBe('native');
    expect(select('Metal', false).kind).toBe('rgba');
    expect(select('Metal', true, false).kind).toBe('rgba');
    ui.paintBackend.mockReturnValue('cpu');
    expect(select('Gl').kind).toBe('rgba');
    const fallback = select('Vulkan');
    expect(fallback.kind).toBe('rgba');
    fallback.paint(13);
    expect(ui.paint).toHaveBeenCalledWith(13);
  });

  it('resolves FORGEAX_MOBILE_RUNTIME_PATH override for workspace subprojects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-mobile-addon-resolve-'));
    const prev = process.env.FORGEAX_MOBILE_RUNTIME_PATH;
    try {
      const aar = join(root, 'forgeax-runtime.aar');
      await writeFile(aar, 'PK-aar', 'utf8');
      process.env.FORGEAX_MOBILE_RUNTIME_PATH = aar;
      const found = await resolveDefaultMobileAddon(root, 'android', 'v8-host');
      expect(found).toBe(aar);
    } finally {
      if (prev === undefined) delete process.env.FORGEAX_MOBILE_RUNTIME_PATH;
      else process.env.FORGEAX_MOBILE_RUNTIME_PATH = prev;
      await rm(root, { recursive: true, force: true });
    }
  });
});
