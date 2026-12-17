import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearNativeAddonCache,
  createNativeRenderKernel,
  getNativeRenderKernelAvailability,
  isNativeRenderKernelAvailable,
  NATIVE_ADDON_ENV_VAR,
  resolveNativeAddonCandidates,
  resolveNativeAddonPath,
} from '../desktop/index.js';

const originalEnv = process.env[NATIVE_ADDON_ENV_VAR];
const originalCabi = (globalThis as { __forgeaxNative?: unknown }).__forgeaxNative;
const tempDirs: string[] = [];

afterEach(async () => {
  clearNativeAddonCache();
  if (originalEnv === undefined) {
    delete process.env[NATIVE_ADDON_ENV_VAR];
  } else {
    process.env[NATIVE_ADDON_ENV_VAR] = originalEnv;
  }
  if (originalCabi === undefined) {
    delete (globalThis as { __forgeaxNative?: unknown }).__forgeaxNative;
  } else {
    (globalThis as { __forgeaxNative?: unknown }).__forgeaxNative = originalCabi;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('desktop native RenderKernel addon resolution and SDK diagnostics', () => {
  it('resolves @forgeax/engine-native-runtime package path in both monorepo and packaged node_modules layouts', () => {
    delete process.env[NATIVE_ADDON_ENV_VAR];
    const candidates = resolveNativeAddonCandidates();
    const expectedFile = `forgeax-native.${process.platform}-${process.arch}.node`;
    expect(candidates.length).toBeGreaterThanOrEqual(4);
    expect(candidates[0]?.endsWith(join('native', expectedFile))).toBe(true);
    expect(
      candidates.some((item) =>
        item.includes(join('engine-native-runtime', 'native', expectedFile)),
      ),
    ).toBe(true);
    expect(
      candidates.some((item) => item.includes(join('native-runtime', 'native', expectedFile))),
    ).toBe(true);
  });

  it('honors explicit overridePath ahead of FORGEAX_NATIVE_ADDON_PATH and default candidates', () => {
    process.env[NATIVE_ADDON_ENV_VAR] = '/custom/from-env/forgeax-native.node';
    expect(resolveNativeAddonPath()).toBe('/custom/from-env/forgeax-native.node');
    expect(resolveNativeAddonPath('/explicit/override/forgeax-native.node')).toBe(
      '/explicit/override/forgeax-native.node',
    );
  });

  it('reports actionable SDK distribution guidance when the .node binary is absent and does not poison missing paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'forgeax-native-probe-'));
    tempDirs.push(dir);
    const missingAddon = join(dir, `forgeax-native.${process.platform}-${process.arch}.node`);

    expect(isNativeRenderKernelAvailable(missingAddon)).toBe(false);
    const availability = getNativeRenderKernelAvailability(missingAddon);
    expect(availability.available).toBe(false);
    if (availability.available) return;
    expect(availability.addonPath).toBe(missingAddon);
    expect(availability.reason).toContain(missingAddon);
    expect(availability.hint).toContain('FORGEAX_NATIVE_ADDON_PATH');
    expect(availability.hint).toContain('@forgeax/engine-native-runtime build:native');
    expect(availability.hint).toContain('@forgeax/engine/render-kernel');

    const created = createNativeRenderKernel({ addonPath: missingAddon });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error.code).toBe('kernel-capability-unsupported');
    expect(created.error.hint).toContain('FORGEAX_NATIVE_ADDON_PATH');

    // Creating a file at that path afterward must be re-probed rather than permanently cached as missing.
    await mkdir(dir, { recursive: true });
    await writeFile(missingAddon, 'not-a-valid-macho-or-elf');
    const secondProbe = getNativeRenderKernelAvailability(missingAddon);
    expect(secondProbe.available).toBe(false);
    if (secondProbe.available) return;
    expect(secondProbe.reason).toContain('loadable native addon');
  });
});
