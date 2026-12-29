import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  definePack,
  definePackageId,
  projectScriptablePackMeta,
  resolvePackParameterValues,
  validatePackDefinition,
} from '../pack-authoring.js';
import { executePackBuild } from '../pack-parameter-bindings.js';

const packageId = definePackageId('01900000-0000-7000-8000-000000000077');
const binding = {
  asset: 'scene/main',
  path: ['entities', 'sun', 'components', 'DirectionalLight', 'color'],
} as const;

function scene() {
  return {
    'scene/main': {
      kind: 'scene' as const,
      entities: { sun: { components: { DirectionalLight: { intensity: 2 } } } },
    },
  };
}

describe('optional Pack live parameter bindings', () => {
  it('keeps existing zero-parameter and generated definitions on their original build path', () => {
    const build = vi.fn(() => ok(scene()));
    expect(definePack({ schemaVersion: '2.0.0', packageId, build }).build).toBe(build);
    const definition = definePack({
      schemaVersion: '2.0.0',
      packageId,
      build,
      parameters: [{ name: 'radius', type: 'f32', default: 1 }],
    });
    expect(definition.build).toBe(build);
    expect(resolvePackParameterValues(definition, { radius: 3 }).unwrap()).toEqual({ radius: 3 });
    expect(projectScriptablePackMeta(definition, 'old.pack.ts').parameters).toEqual([
      { name: 'radius', type: 'f32', default: 1 },
    ]);
  });

  it('enforces deferred output ownership and verifies the runtime result contract', async () => {
    const output = scene();
    const runtime = {
      export: 'generate',
      outputs: { 'scene/main': 'scene' },
      dependencies: [],
    } as const;
    const definition = definePack({
      schemaVersion: '2.0.0',
      packageId,
      runtime,
      build: () => ok(output),
    });
    const context = { packageId, readByGuid: vi.fn() };
    const badOutput = { ...definition, build: () => ok({}) };

    expect(await executePackBuild(definition, context)).toMatchObject({
      ok: false,
      error: { detail: { sourceKey: 'scene/main', phase: 'build' } },
    });
    expect((await executePackBuild(definition, context, 'runtime')).unwrap()).toBe(output);
    expect(await executePackBuild(badOutput, context, 'runtime')).toMatchObject({
      ok: false,
      error: { detail: { sourceKey: 'scene/main', phase: 'runtime' } },
    });
  });

  it('keeps inherited and overridden values while withholding live values from generation', async () => {
    const output = scene();
    const build = vi.fn((_context: { values: Readonly<Record<string, unknown>> }) => ok(output));
    const definition = definePack({
      schemaVersion: '2.0.0',
      packageId,
      build,
      parameters: [
        { name: 'radius', type: 'f32', default: 1 },
        { name: 'sunColor', type: 'vec3', default: [1, 1, 1], apply: binding },
      ],
    });
    const values = resolvePackParameterValues(
      definition,
      { sunColor: [0.2, 0.4, 0.8] },
      { radius: 5 },
    );
    const result = await executePackBuild(definition, {
      packageId,
      values: values.unwrap(),
      readByGuid: vi.fn(),
    });
    expect(build.mock.calls[0]?.[0]).toMatchObject({ values: { radius: 5 } });
    expect(Object.keys(build.mock.calls[0]?.[0].values)).toEqual(['radius']);
    expect(result.unwrap()['scene/main']).toMatchObject({
      entities: {
        sun: { components: { DirectionalLight: { intensity: 2, color: [0.2, 0.4, 0.8] } } },
      },
    });
    expect(output['scene/main'].entities.sun.components.DirectionalLight).toEqual({ intensity: 2 });
    expect(projectScriptablePackMeta(definition, 'live.pack.ts').parameters?.[1]).toMatchObject({
      apply: binding,
    });
  });

  it('owns binding paths and default values independently of caller mutations', async () => {
    const path = [...binding.path];
    const color = [1, 0.5, 0.1];
    const definition = definePack({
      schemaVersion: '2.0.0',
      packageId,
      parameters: [
        { name: 'sunColor', type: 'vec3', default: color, apply: { asset: binding.asset, path } },
      ],
      build: () => ok(scene()),
    });
    path.length = 0;
    color[0] = 99;
    const values = resolvePackParameterValues(definition).unwrap();
    const result = await executePackBuild(definition, { packageId, values, readByGuid: vi.fn() });
    expect(result.unwrap()['scene/main']).toMatchObject({
      entities: { sun: { components: { DirectionalLight: { color: [1, 0.5, 0.1] } } } },
    });
  });

  it('rejects overlapping bindings and unsafe or malformed target paths', () => {
    for (const apply of [
      null,
      'runtime',
      {},
      { asset: '../scene', path: ['x'] },
      { asset: 'scene/main', path: [] },
      { asset: 'scene/main', path: ['__proto__', 'x'] },
    ]) {
      expect(
        validatePackDefinition({
          schemaVersion: '2.0.0',
          packageId,
          build: () => ok(scene()),
          parameters: [{ name: 'color', type: 'vec3', default: [1, 1, 1], apply }],
        }),
      ).toMatchObject({ ok: false, error: { code: 'pack-parameter-invalid' } });
    }
    expect(
      validatePackDefinition({
        schemaVersion: '2.0.0',
        packageId,
        build: () => ok(scene()),
        parameters: [
          { name: 'one', type: 'vec3', default: [1, 1, 1], apply: binding },
          {
            name: 'two',
            type: 'f32',
            default: 1,
            apply: { ...binding, path: [...binding.path, '0'] },
          },
        ],
      }),
    ).toMatchObject({ ok: false, error: { code: 'pack-parameter-invalid' } });
  });

  it('fails before publishing a generated field that has two author sources', async () => {
    const definition = definePack({
      schemaVersion: '2.0.0',
      packageId,
      parameters: [{ name: 'sunColor', type: 'vec3', default: [1, 1, 1], apply: binding }],
      build: () =>
        ok({
          'scene/main': {
            kind: 'scene',
            entities: { sun: { components: { DirectionalLight: { color: [0, 0, 0] } } } },
          },
        }),
    });
    const result = await executePackBuild(definition, {
      packageId,
      values: resolvePackParameterValues(definition).unwrap(),
      readByGuid: vi.fn(),
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'pack-parameter-invalid' } });
  });

  it('rejects top-level material parameter bindings with an actionable values-path hint and accepts valid values bindings', async () => {
    const baseMaterial = () => ({
      'material/crystal': {
        kind: 'material' as const,
        parameters: [
          { name: 'dispersion', type: 'f32' as const, default: 0 },
          { name: 'transmission', type: 'f32' as const, default: 0.9 },
        ],
        passes: [{ name: 'Forward', program: { module: 'forgeax_material::standard' } }],
        values: { transmission: 0.96 },
      },
    });
    const invalidDef = definePack({
      schemaVersion: '2.0.0',
      packageId,
      parameters: [
        {
          name: 'dispersion',
          type: 'f32',
          default: 0.06,
          apply: { asset: 'material/crystal', path: ['dispersion'] },
        },
      ],
      build: () => ok(baseMaterial()),
    });
    const invalidResult = await executePackBuild(invalidDef, {
      packageId,
      values: resolvePackParameterValues(invalidDef).unwrap(),
      readByGuid: vi.fn(),
    });
    expect(invalidResult).toMatchObject({
      ok: false,
      error: {
        code: 'pack-parameter-invalid',
        hint: expect.stringContaining("['values', 'dispersion']"),
        detail: { suggestedPath: ['values', 'dispersion'] },
      },
    });

    const validDef = definePack({
      schemaVersion: '2.0.0',
      packageId,
      parameters: [
        {
          name: 'dispersion',
          type: 'f32',
          default: 0.06,
          apply: { asset: 'material/crystal', path: ['values', 'dispersion'] },
        },
      ],
      build: () => ok(baseMaterial()),
    });
    const validResult = await executePackBuild(validDef, {
      packageId,
      values: resolvePackParameterValues(validDef).unwrap(),
      readByGuid: vi.fn(),
    });
    expect(validResult.unwrap()['material/crystal']).toMatchObject({
      values: { transmission: 0.96, dispersion: 0.06 },
    });

    const wrongTypeDef = definePack({
      schemaVersion: '2.0.0',
      packageId,
      parameters: [
        {
          name: 'dispersion',
          type: 'vec3',
          default: [0.06, 0.06, 0.06],
          apply: { asset: 'material/crystal', path: ['values', 'dispersion'] },
        },
      ],
      build: () => ok(baseMaterial()),
    });
    const wrongTypeResult = await executePackBuild(wrongTypeDef, {
      packageId,
      values: resolvePackParameterValues(wrongTypeDef).unwrap(),
      readByGuid: vi.fn(),
    });
    expect(wrongTypeResult).toMatchObject({
      ok: false,
      error: { code: 'pack-parameter-invalid' },
    });

    const unknownValueDef = definePack({
      schemaVersion: '2.0.0',
      packageId,
      parameters: [
        {
          name: 'ghostField',
          type: 'f32',
          default: 1,
          apply: { asset: 'material/crystal', path: ['values', 'ghostField'] },
        },
      ],
      build: () => ok(baseMaterial()),
    });
    const unknownValueResult = await executePackBuild(unknownValueDef, {
      packageId,
      values: resolvePackParameterValues(unknownValueDef).unwrap(),
      readByGuid: vi.fn(),
    });
    expect(unknownValueResult).toMatchObject({
      ok: false,
      error: { code: 'pack-parameter-invalid' },
    });
  });
});
