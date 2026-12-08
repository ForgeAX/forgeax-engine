import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { compileShader } from '@forgeax/engine-shader-compiler';
import { expect, it } from 'vitest';
import { engineManifestFiles, visitViteEngineShaders } from '../engine-inputs/engine-shader-roster';
import { loadEngineShaderEntries } from '../engine-inputs/load-engine-shader-entries';

it('publishes one cached Generate closure beside the ordinary cache-free Screen program', async () => {
  const entries = await loadEngineShaderEntries(async (path) => {
    const suffix = path.replaceAll('\\', '/').split('/shader/src/')[1];
    if (suffix === undefined) throw new Error('Expected the owning Shader source');
    return readFile(new URL(`../../../shader/src/${suffix}`, import.meta.url), 'utf8');
  });
  const ordinary = entries.rayScreenProbe;
  const generate = entries.rayScreenProbeGenerate;
  expect(generate.source).toBe(ordinary.source);
  expect(generate.id).toBe(`${ordinary.id}?generate-visibility-cache`);
  expect(ordinary.defines?.IRRADIANCE_FIELD_PROBE_VISIBILITY_CACHE).toBe(false);
  expect(generate.defines?.IRRADIANCE_FIELD_PROBE_VISIBILITY_CACHE).toBe(true);
  const compile = (entry: typeof ordinary) =>
    compileShader(entry.source, {
      id: entry.id,
      imports: entries.imports,
      ...(entry.defines === undefined ? {} : { defines: entry.defines }),
    });
  const main = (await compile(ordinary)).unwrap();
  const cached = (await compile(generate)).unwrap();
  const mainEntries = main.reflection.entryPoints;
  const cachedEntries = cached.reflection.entryPoints;
  if (mainEntries === undefined || cachedEntries === undefined)
    throw new Error('Actual selected-entry reflection required');
  expect(cachedEntries.map((entry) => entry.name)).toEqual([
    'generateCachedProbeRays',
    'generateUniformProbeRays',
    'generateHistoryProbeRays',
  ]);
  expect(mainEntries.some((entry) => entry.name === 'integrateScreenProbes')).toBe(true);
  expect(main.wgsl).not.toContain('fieldProbeCacheEnabled');
  expect(cached.wgsl).toContain('fieldProbeCacheEnabled');
  expect(cachedEntries[0]?.bindings).toEqual(
    mainEntries.find((entry) => entry.name === 'generateProbeRays')?.bindings,
  );
  const uniform = cachedEntries.find((entry) => entry.name === 'generateUniformProbeRays');
  expect(uniform?.bindings.map(({ group }) => group)).toEqual([0, 0, 0, 0]);
  const guide = cachedEntries.find((entry) => entry.name === 'generateHistoryProbeRays');
  expect(
    guide?.bindings
      .filter((binding) => binding.group === 0)
      .map((binding) => binding.binding)
      .sort((a, b) => a - b),
  ).toEqual([0, 7, 9, 12, 16, 26, 35]);
  const hash = (code: string) => createHash('sha256').update(code).digest('hex');
  expect(hash(cached.wgsl)).not.toBe(hash(main.wgsl));
});

it('routes the private recipe through both maintained Engine publication paths', async () => {
  const inputs = await loadEngineShaderEntries();
  const standalone = engineManifestFiles(inputs, []);
  for (const hdrpSsao of [false, true]) {
    for (const pointShadows of [false, true]) {
      const vite: typeof standalone = [];
      const shadowPrograms: typeof standalone = [];
      await visitViteEngineShaders(inputs, [], pointShadows, hdrpSsao, async (file, shadows) => {
        vite.push(file);
        if (shadows) shadowPrograms.push(file);
      });
      expect(vite.filter((file) => file === inputs.rayScreenProbeGenerate)).toHaveLength(1);
      expect(standalone.filter((file) => file === inputs.rayScreenProbeGenerate)).toHaveLength(1);
      expect(vite.map((file) => file.id).sort()).toEqual(
        standalone
          .filter((file) => hdrpSsao || file !== inputs.hdrpSsao)
          .map((file) => file.id)
          .sort(),
      );
      expect(shadowPrograms).toEqual(
        pointShadows
          ? [
              inputs.defaultStandardPbr,
              inputs.defaultStandardPbrSkin,
              ...inputs.terrain,
              inputs.standardDeferred,
            ]
          : [],
      );
    }
  }
});
