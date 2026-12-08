import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScriptablePackSourceSnapshot } from '@forgeax/engine-pack/source-node';
import type { MaterialRootAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { compileShader } from '../../compile.js';
import { createShaderProgramCompiler } from '../../program-compiler.js';
import { cookMaterialAsset } from '../cook.js';
import {
  captureMaterialSourceSnapshot,
  collectMaterialSources,
  createMaterialPackCooker,
  listMaterialSourcePaths,
  materialShaderSourceRoots,
} from '../pack-cooker.js';
import { buildMaterialSourceCatalog } from '../source-catalog.js';

const shader = `#define_import_path test::snapshot
#import forgeax_material::parameters::{material}
@vertex fn vs_main() -> @builtin(position) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
@fragment fn fs_main() -> @location(0) vec4f { return vec4f(material.roughness * 0.321); }
`;
const material: MaterialRootAsset = {
  kind: 'material',
  passes: [{ name: 'forward', program: { module: 'test::snapshot' } }],
  parameters: [{ name: 'roughness', type: 'f32', default: 0.5 }],
  values: { roughness: 0.5 },
};

it('captures file bytes through the existing source fence and rejects changed bytes or namespace', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'forgeax-material-source-snapshot-')));
  const file = join(root, 'snapshot.wgsl');
  try {
    await writeFile(file, shader);
    const fence = createScriptablePackSourceSnapshot();
    let reads = 0;
    const snapshot = await captureMaterialSourceSnapshot([root], {
      paths: (roots) => fence.observePaths(root, () => listMaterialSourcePaths(roots)),
      readText: (path) => {
        if (path === file) reads++;
        return fence.readText(path);
      },
    });
    expect(reads).toBe(1);
    expect(snapshot.project.find((row) => row.path === file)?.source).toBe(shader);
    expect(Object.isFrozen(snapshot.project[0])).toBe(true);
    expect((await fence.verify()).ok).toBe(true);
    await writeFile(file, shader.replace('0.321', '0.777'));
    expect(await fence.verify()).toMatchObject({
      ok: false,
      error: { code: 'pack-source-revision-conflict' },
    });
    const next = await captureMaterialSourceSnapshot([root]);
    expect(next.identity).not.toBe(snapshot.identity);
    const namespace = createScriptablePackSourceSnapshot();
    await captureMaterialSourceSnapshot([root], {
      paths: (roots) => namespace.observePaths(root, () => listMaterialSourcePaths(roots)),
      readText: (path) => namespace.readText(path),
    });
    await writeFile(join(root, 'late.wgsl'), '#define_import_path test::late\n');
    expect((await namespace.verify()).ok).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('owns a captured catalog across cooks while a new capture compiles changed source', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'forgeax-material-snapshot-cook-')));
  const file = join(root, 'snapshot.wgsl');
  try {
    await writeFile(file, shader);
    const borrowed = structuredClone(await captureMaterialSourceSnapshot([root]));
    const cooker = createMaterialPackCooker([root], {
      profile: 'webgpu-storage',
      sourceSnapshot: borrowed,
    });
    const cook = (owner: typeof cooker, guid: string) =>
      owner.cook({ guid, source: material, sourcePath: join(root, 'fixture.pack.ts') });
    const first = await cook(cooker, 'first');
    const row = borrowed.project.find((row) => row.path === file);
    if (row === undefined) throw new Error('Missing captured source');
    Object.assign(row, { source: shader.replace('0.321', '0.777') });
    await writeFile(file, row.source);
    const second = await cook(cooker, 'second');
    const hashes = (value: typeof first) =>
      Object.values(value.artifacts ?? {})
        .map((body) => createHash('sha256').update(body.bytes).digest('hex'))
        .sort();
    expect(hashes(second)).toEqual(hashes(first));
    const fresh = createMaterialPackCooker([root], {
      profile: 'webgpu-storage',
      sourceSnapshot: await captureMaterialSourceSnapshot([root]),
    });
    expect(hashes(await cook(fresh, 'fresh'))).not.toEqual(hashes(first));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('cooks the three WaterInfo materials and both post-process depth variants from the stock catalog', async () => {
  const roots = materialShaderSourceRoots();
  const rows = await collectMaterialSources(roots, roots);
  const catalog = buildMaterialSourceCatalog({ roots, ...rows }).unwrap();
  const compile = createShaderProgramCompiler();
  const [stockRoot] = roots;
  if (stockRoot === undefined) throw new Error('Missing stock shader root');
  const guid = 'aaaaaaaa-bbbb-4000-8000-000000000001';
  for (const side of ['water', 'ground', 'dilation']) {
    const module = `forgeax_material::water_info_raster_${side}`;
    expect(catalog.get(module).unwrap().path).toBe(
      join(stockRoot, `water-info-raster-${side}.wgsl`),
    );
    const table = {
      [guid]: {
        kind: 'material',
        passes: [{ name: 'forward', program: { module, bindings: 'group-0' } }],
      },
    } as const;
    const cooked = (
      await cookMaterialAsset({ material: guid, table, sources: catalog }, compile)
    ).unwrap();
    expect(cooked.passes[0]?.compile.reflection.entryPoints?.map((entry) => entry.name)).toEqual([
      'vs_main',
      'fs_main',
    ]);
  }
  const imports = Object.fromEntries(
    ['forgeax_view::common', 'forgeax_view::depth_of_field_tiles'].map((id) => [
      id,
      catalog.get(id).unwrap().source,
    ]),
  );
  for (const msaa of [false, true]) {
    const row = catalog.get(`forgeax_view::depth_of_field${msaa ? '_msaa' : ''}`).unwrap();
    expect(row.path).toBe(
      join(stockRoot, msaa ? 'depth-of-field-msaa.wgsl' : 'depth-of-field.wgsl'),
    );
    const { reflection } = (await compileShader(row.source, { id: row.path, imports })).unwrap();
    expect(reflection.entryPoints?.some((entry) => entry.name === 'fs_coc')).toBe(true);
    expect(
      reflection.boundGlobals.find((entry) => entry.sampleType === 'depth')?.multisampled,
    ).toBe(msaa);
  }
});

it('keeps historical standalone bytes, explicit overrides and project files with stock basenames', async () => {
  const root = join(tmpdir(), 'stock-family');
  const project = join(tmpdir(), 'user-family');
  const standalone =
    '#define_import_path forgeax_view::depth_of_field\n// standalone single sample';
  const msaa = '#define_import_path forgeax_view::depth_of_field_msaa\n// standalone MSAA';
  const ground =
    '#define_import_path forgeax_material::water_info_raster_ground\n// explicit source';
  const custom =
    '#define_import_path project::raster\n#ifdef WATER_INFO_FLOW\n// user axis\n#endif';
  const physical = new Map([
    [join(root, 'depth-of-field.wgsl'), standalone],
    [join(root, 'depth-of-field-msaa.wgsl'), msaa],
    [join(root, 'water-info-raster.wgsl'), '#ifdef WATER_INFO_FLOW\n// flow\n#endif'],
    [join(root, 'water-info-raster-ground.wgsl'), ground],
    [join(project, 'water-info-raster.wgsl'), custom],
  ]);
  const { engine, project: authored } = await collectMaterialSources([root, project], [root], {
    paths: async () => [...physical.keys()],
    readText: async (path) => {
      const source = physical.get(path);
      if (source === undefined) throw new Error(`Unexpected read ${path}`);
      return source;
    },
  });
  expect(engine).toHaveLength(5);
  for (const source of [standalone, msaa, ground])
    expect(engine.filter((row) => row.source === source)).toHaveLength(1);
  expect(authored).toEqual([
    { path: join(project, 'water-info-raster.wgsl'), moduleId: 'project::raster', source: custom },
  ]);
});
