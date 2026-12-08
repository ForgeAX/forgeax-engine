import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { type initModelingKernelWasmSync, modelingKernelWasmUrl } from '@forgeax/modeling-kernel';
import { build } from 'tsup';
import { describe, expect, it } from 'vitest';
import { brepClosure, SRC } from '../../__tests__/digest-guard';

const entry = `${SRC}brep/index.ts`;
const kernelEntry = fileURLToPath(import.meta.resolve('@forgeax/modeling-kernel'));

let cached: Promise<string> | undefined;
let cachedRuntime: Promise<string> | undefined;

async function bundleEntry(entryPath: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'brep-smoke-'));
  try {
    await build({
      entry: { brep: entryPath },
      outDir: dir,
      format: ['iife'],
      globalName: 'brep',
      platform: 'browser',
      target: 'es2022',
      minify: true,
      sourcemap: false,
      dts: false,
      clean: false,
      silent: true,
      config: false,
      noExternal: [/.*/],
      outExtension: () => ({ js: '.js' }),
    });
    return readFileSync(join(dir, 'brep.js'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The shipped entry as a minified browser IIFE, built by the package's own bundler. */
function bundle(): Promise<string> {
  cached ??= bundleEntry(entry);
  return cached;
}

/** A browser consumer bundle pairing `./brep` with `@forgeax/modeling-kernel` WASM init. */
function runtimeBundle(): Promise<string> {
  cachedRuntime ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brep-smoke-entry-'));
    try {
      const consumer = join(dir, 'consumer.ts');
      writeFileSync(
        consumer,
        `export { initModelingKernelWasmSync } from ${JSON.stringify(kernelEntry)};\nexport * from ${JSON.stringify(entry)};\n`,
      );
      return await bundleEntry(consumer);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return cachedRuntime;
}

describe('./brep import smoke (browser and Worker)', () => {
  it('bundles for the browser platform: no Node module in the closure', async () => {
    const text = await bundle();
    // A guarded `process.getBuiltinModule('node:x')` probe is a string, not an import: it is absent
    // in a browser, and the next test runs the bundle without Node globals.
    const loaded = text.replace(/getBuiltinModule\?\.\(["']node:[\w/]+["']\)/g, '');
    expect(loaded).not.toMatch(/node:|require\(/);
    for (const file of brepClosure().keys()) {
      expect(file.endsWith('.ts')).toBe(true);
    }
  });

  it('runs in a context with no Node globals and builds, validates and tessellates a box', async () => {
    const text = await runtimeBundle();
    const context = createContext({ TextEncoder, TextDecoder });
    expect(runInContext('typeof process + typeof Buffer + typeof require', context)).toBe(
      'undefinedundefinedundefined',
    );
    const brep = runInContext(`${text}; brep`, context) as typeof import('../index') & {
      initModelingKernelWasmSync: typeof initModelingKernelWasmSync;
    };
    brep.initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
    const shape = brep.box({ size: [1, 2, 3] });
    expect(shape.ok).toBe(true);
    if (!shape.ok) return;
    expect(brep.validate(shape.value).ok).toBe(true);
    const mesh = brep.tessellate(shape.value);
    expect(mesh.ok && mesh.value.faceCount).toBe(6);
  });

  it('the bundle is small and game code that never imports ./brep pays nothing', async () => {
    const text = await bundle();
    // Measured on this branch: the minified ./brep bundle is 405,211 bytes after the merged v2 exact-stage
    // features. The bound keeps headroom over that measurement and stays far below the main entry
    // (about 2.5 MB unminified), so game code that never imports ./brep does not pull it in by accident.
    expect(text.length).toBeLessThan(450_000);
  });
});
