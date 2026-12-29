import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { World } from '@forgeax/engine-ecs';
import { NativeCookerRegistry } from '@forgeax/engine-pack/native-cooker';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  compileShader,
  getShaderCompilerFingerprint,
} from '../../../../../shader-compiler/src/index';
import type { CloudMaterialAsset, CloudMaterialInstanceAsset } from '../../contracts';
import {
  cloudMaterialDecoder,
  cloudMaterialInstanceDecoder,
  cloudMaterialInstanceKind,
  cloudMaterialKind,
  createCloudCookers,
} from '../assets';
import { extractVolumeMaterial, releaseVolumeMaterial } from '../extract';
import { volumeSettings } from '../material';
import { cloudMediumModule } from '../renderer-program';

const guid = '019a50a5-0000-7000-8000-000000000004';
const map = '019a50a5-0000-7000-8000-000000000005';
const other = '019a50a5-0000-7000-8000-000000000006';
const parameters = {
  amount: { kind: 'scalar', default: 0.5, unit: 'unitless' },
  detail: { kind: 'static', default: false },
  field: { kind: 'texture', default: map, dimension: '3d' },
} as const;
const body = `
fn evaluateVolume(ctx:VolumeContext,p:VolumeParameters,d:vec4f)->VolumeSample {
    let v = textureSampleLevel(field,volumeSampler,ctx.positionMeters,0.0);
#if detail
    let opacity = v.b * p.amount;
#else
    let opacity = v.r * p.amount;
#endif
    return VolumeSample(vec3f(opacity + d.w),v.rgb,vec3f(0.0),1.0);
}
fn evaluateConservativeDensity(ctx: VolumeContext, p:VolumeParameters)->vec4f {
    return vec4f(p.amount,0.0,0.0,ctx.heightFraction);
}`;

function producers(sourceIdentity?: () => string) {
  return createCloudCookers({
    loadSource: async () => ({ path: 'field.wgsl', source: body }),
    compilerIdentity: async () => (await getShaderCompilerFingerprint()).unwrap(),
    compile: (code, id, defines) => compileShader(code, { id, defines }),
    ...(sourceIdentity ? { sourceIdentity } : {}),
  });
}

async function fixture() {
  const registry = new NativeCookerRegistry();
  for (const cooker of producers()) registry.register(cooker);
  const draft = (
    await registry.runDraft<CloudMaterialAsset>('cloud-material', {
      guid,
      sourcePath: 'cloud.pack.ts',
      source: { version: 2, source: 'field.wgsl', parameters, settings: { conservative: true } },
    })
  ).unwrap();
  const instance = (
    await registry.runDraft<CloudMaterialInstanceAsset>('cloud-material-instance', {
      guid: other,
      sourcePath: 'cloud.pack.ts',
      source: { version: 2, material: guid, parameters, overrides: { amount: 0.75 } },
    })
  ).unwrap();
  const artifacts = Object.fromEntries(
    Object.entries(draft.artifacts).map(([name, a]) => [
      name,
      { path: name, mediaType: a.mediaType },
    ]),
  );
  const decode = (payload = draft.payload, corrupt = false, refs = draft.refs) =>
    cloudMaterialDecoder.decoder.decode({
      envelope: { guid, payload, refs, artifacts },
      artifacts: {
        read: async ({ path }: { path: string }) =>
          ok(corrupt ? new Uint8Array(16) : draft.artifacts[path]?.bytes),
      },
      signal: new AbortController().signal,
    } as never);
  return { draft, instance, decode };
}

describe('Volume material production and adoption', () => {
  it('links both permutations in a fragment and compute pass with the same reflected bindings', async () => {
    const { draft, decode } = await fixture();
    expect(Object.keys(draft.artifacts)).toEqual(['volume-0.wgsl', 'volume-1.wgsl']);
    const material = (await decode()).unwrap();
    for (const variant of material.variants) {
      const module = material.rendererPrograms?.[variant.programIdentity];
      expect(module).not.toContain('#if');
      const evaluate = `let c = VolumeContext();
        let d = volumeConservativeDensity(c);
        let s = volumeSample(c,d);
        let color = vec4f(s.extinctionPerMeter, s.materialAO);`;
      for (const stage of [
        `@fragment fn shade()->@location(0) vec4f { ${evaluate} return color; }`,
        `@compute @workgroup_size(1) fn march() { ${evaluate} _ = color; }`,
      ]) {
        const result = await compileShader(`${module}\n${stage}`);
        if (!result.ok) throw result.error;
        expect(result.value.bindings[0]?.entries.map((x) => x.binding)).toEqual([32, 33, 34]);
      }
    }
    expect((await decode(draft.payload, true)).ok).toBe(false);
    expect((await decode(draft.payload, false, [])).ok).toBe(false);
    expect(
      (await decode({ ...draft.payload, version: 2 } as unknown as CloudMaterialAsset)).ok,
    ).toBe(false);
  });

  it('updates a live instance, rejects incompatible changes and drops the old projection', async () => {
    const { instance, decode } = await fixture();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    assets.installDecoder(cloudMaterialKind, cloudMaterialDecoder.decoder);
    assets.installDecoder(cloudMaterialInstanceKind, cloudMaterialInstanceDecoder.decoder);
    const tex = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '3d', extent: { width: 2, height: 2, depth: 2 } },
        mips: { kind: 'packed', levelCount: 2 },
        data: new Uint8Array(36),
      })
      .unwrap();
    bindReceivedAsset(assets, tex, map, 'texture');
    const decoded = (await decode()).unwrap();
    expect(assets.create(cloudMaterialKind, { ...decoded, rendererPrograms: {} }).ok).toBe(false);
    const master = assets.create(cloudMaterialKind, decoded).unwrap();
    expect(assets.update(master, { rendererPrograms: {} }).ok).toBe(false);
    bindReceivedAsset(assets, master, guid, 'cloud-material');
    const live = assets.create(cloudMaterialInstanceKind, instance.payload).unwrap();
    const read = () => extractVolumeMaterial(world, master, live).unwrap();
    const first = read();
    expect(read()).toBe(first);
    expect(first.textures[0]?.handle).toBe(tex);
    expect(new Float32Array(first.parameters.buffer)[0]).toBe(0.75);
    assets.update(live, { overrides: { amount: 0.15, detail: true } }).unwrap();
    const changed = read();
    expect(changed.programIdentity).not.toBe(first.programIdentity);
    expect(changed.values.amount).toBe(0.15);
    expect(assets.update(live, { overrides: { field: other } }).ok).toBe(false);
    expect(read()).toBe(changed);
    assets.release(tex).unwrap();
    expect(assets.validate(tex).ok).toBe(true);
    releaseVolumeMaterial(world);
    expect(read()).not.toBe(changed);
    assets.release(live).unwrap();
    assets.release(master).unwrap();
    expect(assets.validate(tex).ok).toBe(false);
    expect(extractVolumeMaterial(world, master, live).ok).toBe(false);
    assets.dispose();
  });

  it('rejects authored resource slots and invalidates DDC on WGSL edits', async () => {
    expect(() =>
      cloudMediumModule('@group(0) @binding(8) var rogue:sampler;', {}, volumeSettings({}), {}),
    ).toThrow(/bindings/);
    let revision = 'first';
    const [material, instance] = producers(() => revision);
    const before = await material.cacheIdentity?.();
    expect(before).toBeTypeOf('string');
    expect(await material.cacheIdentity?.()).toBe(before);
    revision = 'second';
    expect(await material.cacheIdentity?.()).not.toBe(before);
    expect(await instance.cacheIdentity?.()).toBeTypeOf('string');
    expect(producers()[0].cacheIdentity).toBeUndefined();
  });
});
