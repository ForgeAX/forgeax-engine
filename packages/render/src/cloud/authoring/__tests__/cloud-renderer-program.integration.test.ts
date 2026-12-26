import { NativeCookerRegistry } from '@forgeax/engine-pack/native-cooker';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { compileShader } from '../../../../../shader-compiler/src/compile';
import { loadEngineShaderEntries } from '../../../../../vite-plugin-shader/src/engine-inputs/load-engine-shader-entries';
import type { CloudMaterialAsset } from '../../contracts';
import { cloudMaterialDecoder, createCloudCookers } from '../assets';
import { cloudIdentity } from '../identity';
import {
  cloudMediumModule,
  cloudRendererParameterSlots,
  encodeCloudRendererParameters,
} from '../renderer-program';

const parameters = {
  centerMeters: { kind: 'scalar', default: 0, unit: 'm' },
  halfWidthMeters: { kind: 'scalar', default: 800, unit: 'm' },
  extinctionPerMeter: { kind: 'scalar', default: 0.002, unit: 'm^-1' },
} as const;
const source = `fn evaluateCloudMedium(context: CloudMediumContext, parameters: CloudParameters) -> CloudMediumSample {
  let inside = abs(context.positionMeters.z - parameters.centerMeters) <= parameters.halfWidthMeters && context.heightFraction >= 0.1 && context.heightFraction <= 0.8;
  return CloudMediumSample(select(0.0, parameters.extinctionPerMeter, inside), vec3f(0.98), vec3f(0.0), 1.0);
}`;

describe('generic cooked cloud renderer', () => {
  it('keeps atmosphere resources out of the stock raw entries and in the air entries', async () => {
    const engine = await loadEngineShaderEntries();
    const sampled = engine.cloudAtmosphere.filter((entry) =>
      entry.reservedIdentifier?.startsWith('forgeax::cloud-sampled-view-'),
    );
    expect(sampled).toHaveLength(2);
    for (const entry of [engine.cloudAnalytic, ...sampled]) {
      const compiled = await compileShader(entry.source, { id: entry.id, imports: engine.imports });
      if (!compiled.ok) throw compiled.error;
      if (entry !== engine.cloudAnalytic)
        expect(
          compiled.value.reflection.entryPoints?.some((point) => point.name === 'fs_shadow'),
        ).toBe(true);
      const raw = compiled.value.reflection.entryPoints?.find(
        (point) => point.name === 'fs_trace_mode_zero',
      );
      const air = compiled.value.reflection.entryPoints?.find(
        (point) => point.name === 'fs_trace_mode_zero_air',
      );
      if (raw === undefined || air === undefined)
        throw new Error('Missing stock cloud fog entries');
      const atmosphereSlots = (point: typeof raw) =>
        point.bindings
          .filter((binding) => binding.group === 0 && [18, 19, 20, 21].includes(binding.binding))
          .map((binding) => binding.binding)
          .sort((a, b) => a - b);
      expect(atmosphereSlots(raw)).toEqual([]);
      expect(atmosphereSlots(air)).toEqual([18, 19, 20, 21]);
      const rangeBinding = entry === engine.cloudAnalytic ? 5 : 12;
      for (const base of [raw, air]) {
        const range = compiled.value.reflection.entryPoints?.find(
          (point) => point.name === `${base.name}_depth_range`,
        );
        expect(
          range?.bindings
            .filter((binding) => binding.group === 1)
            .map((binding) => binding.binding),
        ).toContain(rangeBinding);
        expect(
          base.bindings.filter((binding) => binding.group === 1).map((binding) => binding.binding),
        ).not.toContain(rangeBinding);
      }
    }
  }, 30000);

  it('emits the authored medium as a kernel module with explicit parameter slots', async () => {
    const mixed = {
      tint: { kind: 'vector', default: [1, 1, 1] },
      amount: { kind: 'scalar', default: 1 },
      offset: { kind: 'vector', default: [0, 0] },
      detail: { kind: 'static', default: false },
    } as const;
    expect(cloudRendererParameterSlots(mixed)).toEqual([
      { name: 'amount', offset: 0, width: 1 },
      { name: 'offset', offset: 4, width: 2 },
      { name: 'tint', offset: 8, width: 3 },
    ]);
    const module = cloudMediumModule(
      'fn evaluateCloudMedium(context: CloudMediumContext, p: CloudParameters) -> CloudMediumSample { return CloudMediumSample(select(p.amount, p.offset.x, detail), p.tint, vec3f(0.0), 1.0); }',
      mixed,
      { detail: true },
    );
    expect(module).toContain('const detail = true;');
    expect(module).toContain('return CloudParameters(data[0].x, data[1].xy, data[2].xyz);');
    expect(module).not.toMatch(/@binding|@fragment|@compute|@vertex/);
    const compiled = await compileShader(module, { id: 'test-cloud-medium-module.wgsl' });
    if (!compiled.ok) throw compiled.error;
    // No entry point reaches them, and the kernel trace calls both by name.
    expect(compiled.value.wgsl).toContain('fn evaluateCloudMedium(');
    expect(compiled.value.wgsl).toContain('fn cloud_program_parameters(');
    expect(compiled.value.wgsl).toContain('struct CloudMediumSample');
    const tooMany = Object.fromEntries(
      Array.from({ length: 9 }, (_, index) => [
        `v${index}`,
        { kind: 'vector', default: [0, 0, 0, 0] } as const,
      ]),
    );
    expect(() => cloudMediumModule(source, tooMany, {})).toThrow(/8 vec4f slots/);
  }, 30000);

  it('packs resolved instance values without changing the authored program', () => {
    const data = encodeCloudRendererParameters(parameters, {
      centerMeters: 5,
      extinctionPerMeter: 0.01,
      halfWidthMeters: 1600,
    });
    expect(data.length).toBe(4);
    expect(data[0]).toBe(5);
    expect(data[1]).toBeCloseTo(0.01);
    expect(data[2]).toBe(1600);
    expect(() =>
      encodeCloudRendererParameters(parameters, {
        centerMeters: 0,
        extinctionPerMeter: Number.NaN,
        halfWidthMeters: 800,
      }),
    ).toThrow();
  });

  it('publishes both artifacts atomically and rejects corrupted renderer bytes', async () => {
    const engine = await loadEngineShaderEntries();
    const registry = new NativeCookerRegistry();
    for (const cooker of createCloudCookers({
      loadSource: async () => ({ source, path: 'cloud-band.wgsl' }),
      loadRendererModules: async () => ({ imports: engine.imports, sourcePaths: [] }),
      compilerIdentity: async () => 'actual-test-compiler',
      compile: (code, id, imports) =>
        compileShader(code, { id, ...(imports === undefined ? {} : { imports }) }),
    }))
      registry.register(cooker);
    const draft = (
      await registry.runDraft<CloudMaterialAsset>('cloud-material', {
        guid: '019a50a5-0000-7000-8000-000000000004',
        sourcePath: 'clouds.pack.ts',
        source: { version: 1, model: { kind: 'program', source: 'cloud-band.wgsl' }, parameters },
      })
    ).unwrap();
    expect(draft.refs).toEqual([]);
    expect(draft.payload.version).toBe(2);
    const variant = draft.payload.variants[0];
    expect(variant?.renderer).toBeDefined();
    const artifacts = Object.fromEntries(
      Object.entries(draft.artifacts).map(([key, value]) => [
        key,
        { path: key, mediaType: value.mediaType },
      ]),
    );
    const decode = (corrupt: boolean, payload = draft.payload) =>
      cloudMaterialDecoder.decoder.decode({
        envelope: { guid: draft.guid, payload, refs: draft.refs, artifacts },
        artifacts: {
          read: async (descriptor: { path: string }) =>
            ok(
              corrupt && descriptor.path.startsWith('renderer-')
                ? new TextEncoder().encode('corrupt')
                : (draft.artifacts[descriptor.path]?.bytes ?? new Uint8Array()),
            ),
        },
        signal: new AbortController().signal,
      } as never);
    const accepted = await decode(false);
    expect(accepted.ok).toBe(true);
    if (accepted.ok && variant !== undefined)
      expect(accepted.value.rendererPrograms?.[variant.programIdentity]).toContain(
        'fn evaluateCloudMedium(',
      );
    expect((await decode(true)).ok).toBe(false);
    const { cookIdentity: _cookIdentity, ...facts } = draft.payload;
    const legacyFacts = {
      ...facts,
      variants: facts.variants.map((variant) => {
        const renderer = { ...variant.renderer } as Record<string, unknown>;
        delete renderer.uniformAbiVersion;
        return {
          ...variant,
          renderer,
          programIdentity: cloudIdentity({
            compiler: variant.compilerIdentity,
            programDigest: variant.programDigest,
            staticValues: variant.staticValues,
            renderer,
          }),
        };
      }),
    };
    const legacy = {
      ...legacyFacts,
      cookIdentity: cloudIdentity(legacyFacts),
    } as unknown as CloudMaterialAsset;
    const stale = await decode(false, legacy);
    expect(stale.ok, 'self-consistent older renderer ABI must require cold Cook').toBe(false);
    if (!stale.ok) expect(stale.error.hint).toContain('cold-cook');
  }, 30000);

  it('exposes deterministic DDC cacheIdentity for cloud instances and source-scoped cloud materials', async () => {
    const baseOpts = {
      loadSource: async () => ({ source, path: 'cloud-band.wgsl' }),
      loadRendererModules: async () => ({ imports: { 'cloud::a': 'fn a() {}' }, sourcePaths: [] }),
      compilerIdentity: async () => 'compiler-v1',
      compile: (code: string, id: string, imports?: Readonly<Record<string, string>>) =>
        compileShader(code, { id, ...(imports === undefined ? {} : { imports }) }),
    };
    const [unscopedMat, inst] = createCloudCookers(baseOpts);
    expect(unscopedMat.cacheIdentity).toBeUndefined();
    expect(await inst.cacheIdentity?.()).toBeTypeOf('string');

    let wgslDigest = 'sha256:aaa';
    const [scopedMatA] = createCloudCookers({
      ...baseOpts,
      sourceIdentity: () => wgslDigest,
    });
    const idA1 = await scopedMatA.cacheIdentity?.();
    const idA2 = await scopedMatA.cacheIdentity?.();
    expect(idA1).toBeTypeOf('string');
    expect(idA2).toBe(idA1);

    wgslDigest = 'sha256:bbb';
    const [scopedMatB] = createCloudCookers({
      ...baseOpts,
      sourceIdentity: () => wgslDigest,
    });
    const idB = await scopedMatB.cacheIdentity?.();
    expect(idB).not.toBe(idA1);
    // A live Pack host keeps its cookers across edits to a sibling shader.
    expect(await scopedMatA.cacheIdentity?.()).toBe(idB);
    wgslDigest = 'sha256:aaa';
    expect(await scopedMatA.cacheIdentity?.()).toBe(idA1);
  });
});
