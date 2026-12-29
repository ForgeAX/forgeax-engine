import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { scanInventory } from '@forgeax/engine-pack/scanner';
import { afterEach, describe, expect, it } from 'vitest';
import { checkProjectAssets } from '../assets.js';

const fixture = resolve(import.meta.dirname, 'fixtures/asset-check');
const temporary: string[] = [];

async function check(root: string, paths: readonly string[]) {
  const roots = paths.map((path) => resolve(root, path));
  const inventory = await scanInventory(roots);
  if (!inventory.ok) throw inventory.error;
  return checkProjectAssets(root, roots, inventory.value);
}

async function project(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-asset-check-'));
  temporary.push(root);
  await cp(fixture, root, { recursive: true });
  // The sidecar is stored under a neutral name so repo-wide material inventories do not scan the fixture.
  await rename(
    resolve(root, 'punk-smoke.wgsl.meta.fixture'),
    resolve(root, 'punk-smoke.wgsl.meta.json'),
  );
  return root;
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('checkProjectAssets', () => {
  it('checks cloud materials and instances without a project build plugin', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-cloud-check-'));
    temporary.push(root);
    await mkdir(resolve(root, 'assets'));
    const packageId = '019a50a5-0000-7000-8000-000000000001';
    const parsed = PackageId.parse(packageId);
    if (!parsed.ok) throw parsed.error;
    const material = AssetGuid.format(AssetGuid.derive(parsed.value, 'cloud'));
    await writeFile(
      resolve(root, 'assets/cloud.pack.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        packageId,
        assets: {
          cloud: {
            kind: 'cloud-material',
            refs: [],
            payload: {
              version: 2,
              source: 'volume.wgsl',
              parameters: {
                extinctionPerMeter: { kind: 'scalar', unit: 'm^-1', default: 0.00012 },
              },
            },
          },
          instance: {
            kind: 'cloud-material-instance',
            refs: [material],
            payload: {
              version: 2,
              material,
              parameters: {
                extinctionPerMeter: { kind: 'scalar', unit: 'm^-1', default: 0.00012 },
              },
              overrides: {},
            },
          },
        },
      }),
    );
    await writeFile(
      resolve(root, 'assets/volume.wgsl'),
      `fn evaluateVolume(c:VolumeContext,p:VolumeParameters,d:vec4f)->VolumeSample {
        return VolumeSample(vec3f(p.extinctionPerMeter),vec3f(1),vec3f(0),1.0);
      }`,
    );
    expect(await check(root, ['assets'])).toEqual({
      checked: 2,
      skipped: [],
      failures: [],
    });
    const path = resolve(root, 'assets/cloud.pack.json');
    await writeFile(path, (await readFile(path, 'utf8')).replace('0.00012', '-2'));
    const invalid = await check(root, ['assets']);
    expect(invalid.checked).toBe(1);
    expect(invalid.failures).toMatchObject([{ key: 'cloud', kind: 'cloud-material' }]);
    expect(invalid.failures[0]?.message).toContain('extinctionPerMeter');
  });

  it('cooks a textured custom particle-billboard material and its vfx programs', async () => {
    const root = await project();
    expect(await check(root, ['.'])).toEqual({
      checked: 3,
      skipped: [],
      failures: [],
    });
  });

  it('names the parameter, expected and actual type of a texture2d mistake', async () => {
    const root = await project();
    const path = resolve(root, 'punk-smoke.pack.json');
    await writeFile(
      path,
      (await readFile(path, 'utf8')).replace(
        '"name": "smokeTexture", "type": "texture"',
        '"name": "smokeTexture", "type": "texture2d"',
      ),
    );
    const report = await check(root, ['.']);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]).toMatchObject({
      kind: 'material',
      key: 'material/punk-smoke',
    });
    expect(report.failures[0]?.message).toContain('material-value-type-mismatch');
    expect(report.failures[0]?.message).toContain('parameter=smokeTexture');
    expect(report.failures[0]?.message).toContain('expectedType=texture2d');
  });

  it('reports the WGSL line of an invalid vfx program', async () => {
    const root = await project();
    const path = resolve(root, 'punk-smoke-exhaust.vfx.wgsl');
    await writeFile(path, `${await readFile(path, 'utf8')}\nfn vfx_update(`);
    const report = await check(root, ['.']);
    const failure = report.failures.find((entry) => entry.kind === 'particle-effect');
    expect(failure?.key).toBe('vfx/punk-smoke-exhaust');
    expect(failure?.message).toContain('vfx-shader-invalid');
    expect(failure?.message).toMatch(/lineNum=\d+/);
  });

  it('validates ScriptablePack scene outputs with built-in components and flags unregistered custom components early', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-scene-pack-check-'));
    temporary.push(root);
    await mkdir(resolve(root, 'assets'));
    const packPath = resolve(root, 'assets/scene.pack.ts');

    const writeScenePack = (extraComponent: string, sceneComponentsDecl = '') =>
      writeFile(
        packPath,
        [
          'export default {',
          "  schemaVersion: '2.0.0',",
          '  packageId: new Uint8Array(16).fill(9),',
          sceneComponentsDecl,
          '  build() {',
          '    return {',
          '      ok: true,',
          '      value: {',
          "        'scene/main': {",
          "          kind: 'scene',",
          '          entities: {',
          '            camera: {',
          '              components: {',
          "                Name: { value: 'Main Camera' },",
          '                Transform: { pos: [0, 1, 5] },',
          '                Camera: { fov: 1.0 },',
          '                DirectionalLight: { intensity: 4 },',
          '                PointLight: { intensity: 1 },',
          '                Skylight: {},',
          '                Atmosphere: {},',
          extraComponent,
          '              },',
          '            },',
          '          },',
          '        },',
          '      },',
          '    };',
          '  },',
          '};',
          '',
        ].join('\n'),
      );

    await writeScenePack('');
    expect(await check(root, ['assets'])).toEqual({
      checked: 1,
      skipped: [],
      failures: [],
    });

    await writeScenePack('                UnregisteredQuestBeacon: { radius: 5 },');
    const missing = await check(root, ['assets']);
    expect(missing.checked).toBe(0);
    expect(missing.skipped).toEqual([]);
    expect(missing.failures).toMatchObject([
      {
        pack: 'assets/scene.pack.ts',
        key: 'scene/main',
        kind: 'scene',
      },
    ]);
    expect(missing.failures[0]?.message).toContain(
      'ScriptablePack scene component UnregisteredQuestBeacon is missing from sceneComponents',
    );

    await writeScenePack(
      '                UnregisteredQuestBeacon: { radius: 5 },',
      "  sceneComponents: [{ name: 'UnregisteredQuestBeacon', fields: { radius: 'f32' } }],",
    );
    expect(await check(root, ['assets'])).toEqual({
      checked: 1,
      skipped: [],
      failures: [],
    });
  });

  it('reuses cached ScriptablePack stagedOutputs when unchanged and re-executes on source edit', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-scene-pack-cache-'));
    temporary.push(root);
    await mkdir(resolve(root, 'assets'));
    const packPath = resolve(root, 'assets/cached-scene.pack.ts');
    const writePack = (fov: number) =>
      writeFile(
        packPath,
        [
          'export default {',
          "  schemaVersion: '2.0.0',",
          '  packageId: new Uint8Array(16).fill(11),',
          '  build() {',
          '    return {',
          '      ok: true,',
          '      value: {',
          "        'scene/cached': {",
          "          kind: 'scene',",
          `          entities: { camera: { components: { Transform: { pos: [0, 1, 5] }, Camera: { fov: ${fov} } } } },`,
          '        },',
          '      },',
          '    };',
          '  },',
          '};',
          '',
        ].join('\n'),
      );
    await writePack(1.0);
    const roots = [resolve(root, 'assets')];
    const inv1 = await scanInventory(roots);
    if (!inv1.ok) throw inv1.error;

    let cacheReads = 0;
    const cachedScene = {
      kind: 'scene',
      entities: {
        camera: {
          components: {
            Transform: { pos: [0, 1, 5] },
            Camera: { fov: 1.0 },
          },
        },
      },
    };
    const initialDecl = inv1.value.declarations.get(packPath);
    const expectedRevision = initialDecl?.format === 'pack.ts' ? initialDecl.sourceRevision : '';
    const fakeCache = {
      async read(input: { readonly sourceClosure: readonly { readonly digest: string }[] }) {
        cacheReads += 1;
        const matches = input.sourceClosure.some((entry) => entry.digest === expectedRevision);
        if (!matches) return undefined;
        return {
          stagedOutputs: [{ sourceKey: 'scene/cached', asset: cachedScene }],
        };
      },
    } as unknown as Parameters<typeof checkProjectAssets>[3] extends { productCache?: infer T }
      ? NonNullable<T>
      : never;

    expect(await checkProjectAssets(root, roots, inv1.value, { productCache: fakeCache })).toEqual({
      checked: 1,
      skipped: [],
      failures: [],
    });
    expect(cacheReads).toBe(1);

    // Edit to introduce an invalid unregistered component -> cache misses and catches failure.
    await writeFile(
      packPath,
      [
        'export default {',
        "  schemaVersion: '2.0.0',",
        '  packageId: new Uint8Array(16).fill(11),',
        '  build() {',
        '    return {',
        '      ok: true,',
        '      value: {',
        "        'scene/cached': {",
        "          kind: 'scene',",
        '          entities: { camera: { components: { UnknownMarker: { value: 1 } } } },',
        '        },',
        '      },',
        '    };',
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    const inv2 = await scanInventory(roots);
    if (!inv2.ok) throw inv2.error;
    const afterEdit = await checkProjectAssets(root, roots, inv2.value, {
      productCache: fakeCache,
    });
    expect(cacheReads).toBe(2);
    expect(afterEdit.failures).toMatchObject([{ key: 'scene/cached', kind: 'scene' }]);
  });
});
