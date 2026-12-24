import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import {
  FORGEAX_NATIVE_ABI_HASH,
  FORGEAX_NATIVE_ABI_VERSION,
  type ForgeaxNativeCAbiHost,
} from '@forgeax/engine-native-runtime/batch';
import { afterEach, describe, expect, it } from 'vitest';
import { TEXTURE_FORMAT_R64_UINT } from '../contract.js';
import {
  clearNativeAddonCache,
  createNativeRenderKernel,
  getNativeRenderKernelAvailability,
  isNativeRenderKernelAvailable,
  NATIVE_ADDON_ENV_VAR,
  resolveNativeAddonCandidates,
  resolveNativeAddonPath,
} from '../desktop/index.js';
import type { BufferId, MeshId } from '../handles.js';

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
  it('admits atomic visibility only on the currently negotiated native device', () => {
    let generation = 0n;
    const formats: number[] = [];
    const layouts: string[] = [];
    const host = {
      abiHash: FORGEAX_NATIVE_ABI_HASH,
      abiVersion: FORGEAX_NATIVE_ABI_VERSION,
      runtimeVersion: () => 'native-test',
      runtimeFeaturesJson: () => '{"render":true}',
      kernelCreate: () => 101n,
      kernelCreateOffscreen: () => 102n,
      kernelSupportsScene4bgl: () => true,
      kernelDispose: () => {},
      kernelStatsJson: () =>
        generation === 0n ? '{}' : JSON.stringify({ textureAtomic64: generation === 1n }),
      kernelRecoverDevice: () => ++generation,
      kernelCreateTexture(_kernel, desc) {
        formats.push(JSON.parse(desc).format);
        return 23;
      },
      kernelRegisterShaderProgram(_kernel, desc) {
        const storage = JSON.parse(desc).bindGroupLayouts[0][0].storageTexture;
        layouts.push(storage.access, storage.format);
        return 24;
      },
    } satisfies Partial<ForgeaxNativeCAbiHost>;
    (globalThis as { __forgeaxNative?: unknown }).__forgeaxNative = host;
    const kernel = createNativeRenderKernel().unwrap();
    const child = kernel.createOffscreenCanvasTarget(() => {});
    const create = () =>
      kernel.assets.createTexture({ width: 1, height: 1, format: TEXTURE_FORMAT_R64_UINT });
    const register = () =>
      kernel.assets.registerShaderProgram({
        code: '@group(0) @binding(0) var visibility: texture_storage_2d<r64uint, atomic>;',
        layoutFamilyId: 0,
        bindGroupLayouts: [
          [
            {
              binding: 0,
              visibility: 6,
              storageTexture: {
                format: 'r64uint',
                access: 'atomic',
              },
            },
          ],
        ],
      });
    try {
      expect(kernel.supportsTextureAtomic64).toBe(false);
      expect(child.kernel.supportsTextureAtomic64).toBe(false);
      expect(create()).toMatchObject({
        ok: false,
        error: { code: 'kernel-capability-unsupported' },
      });
      expect(register().ok).toBe(false);
      kernel.recoverDevice().unwrap();
      expect(kernel.supportsTextureAtomic64).toBe(true);
      expect(child.kernel.supportsTextureAtomic64).toBe(true);
      expect(create().unwrap()).toBe(23);
      expect(register().unwrap()).toBe(24);
      kernel.recoverDevice().unwrap();
      expect(kernel.supportsTextureAtomic64).toBe(false);
      expect(child.kernel.supportsTextureAtomic64).toBe(false);
      expect(create().ok).toBe(false);
      expect(register().ok).toBe(false);
      expect(formats).toEqual([43]);
      expect(layouts).toEqual(['atomic', 'r64uint']);
    } finally {
      child.dispose();
      kernel.dispose();
    }
  });

  it('routes a mesh override and reset through the standalone V8 asset port', () => {
    const calls: Array<[bigint, number, number]> = [];
    const host = {
      abiHash: FORGEAX_NATIVE_ABI_HASH,
      abiVersion: FORGEAX_NATIVE_ABI_VERSION,
      runtimeVersion: () => 'native-test',
      runtimeFeaturesJson: () => '{"render":true}',
      kernelCreate: () => 101n,
      kernelSupportsScene4bgl: () => true,
      kernelDispose: () => {},
      kernelSetMeshExternalVertexBuffer(kernel, mesh, buffer) {
        calls.push([kernel, mesh, buffer]);
      },
    } satisfies Partial<ForgeaxNativeCAbiHost>;
    (globalThis as { __forgeaxNative?: unknown }).__forgeaxNative = host;
    const kernel = createNativeRenderKernel().unwrap();
    try {
      const mesh = 17 as MeshId;
      kernel.assets.setMeshExternalVertexBuffer(mesh, 42 as BufferId).unwrap();
      kernel.assets.setMeshExternalVertexBuffer(mesh, undefined).unwrap();
      expect(calls).toEqual([
        [101n, 17, 42],
        [101n, 17, 0],
      ]);
    } finally {
      kernel.dispose();
    }
  });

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
