import type { CloudParameter } from '@forgeax/engine-render/authoring';
import { expect, it, vi } from 'vitest';
import {
  instanceGuid,
  materialGuid,
  overrideGuid,
  programFixture,
  textureGuid,
} from '../../../runtime/src/__tests__/helpers/volume-material';
import { getShaderCompilerFingerprint } from '../../../shader-compiler/src/compiler-fingerprint.js';
import { inspectEngineWorkspaceAsset } from '../workspace';
import { inspectWorkspaceCloudMaterial } from '../workspace-cloud-material';

it('inspects a cooked uniform field and its parent without creating a preview', async () => {
  const { assets } = await programFixture({});
  try {
    expect(await inspectEngineWorkspaceAsset(assets, materialGuid)).toMatchObject({
      guid: materialGuid,
      meta: {
        kind: 'cloud-material',
        parameters: [],
        truncated: false,
        variants: [{ selected: true }],
        declaredDependencies: [],
        dependenciesTruncated: false,
      },
    });
    expect(await inspectEngineWorkspaceAsset(assets, instanceGuid)).toMatchObject({
      guid: instanceGuid,
      meta: {
        kind: 'cloud-material-instance',
        material: { guid: materialGuid, kind: 'cloud-material' },
        parameters: [],
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      inspectEngineWorkspaceAsset(assets, materialGuid, controller.signal),
    ).rejects.toThrow();
  } finally {
    assets.dispose();
  }
});

it('reports cooked static identities and all declared references separately from resolved instance values', async () => {
  const texture: CloudParameter = {
    kind: 'texture',
    default: textureGuid,
    dimension: '2d',
    colorSpace: 'linear',
    mipLevels: 1,
  };
  const fixture = await programFixture(
    {
      width: { kind: 'scalar', default: 800, unit: 'm' },
      detail: { kind: 'static', default: false },
      noise: texture,
      duplicate: texture,
    },
    { width: 1600, detail: true, noise: overrideGuid },
  );
  try {
    const base = await inspectWorkspaceCloudMaterial(
      fixture.assets,
      materialGuid,
      'cloud-material',
    );
    const instance = await inspectWorkspaceCloudMaterial(
      fixture.assets,
      instanceGuid,
      'cloud-material-instance',
    );
    expect(instance.publication).toMatchObject(fixture.publication);
    expect(instance.meta.cookIdentity).toBe(base.meta.cookIdentity);
    expect(base.meta.variants).toHaveLength(2);
    expect(base.meta.variants.find((variant) => variant.selected)?.staticValues).toEqual({
      detail: false,
    });
    expect(instance.meta.variants.find((variant) => variant.selected)?.staticValues).toEqual({
      detail: true,
    });
    expect(instance.meta.variants.map(({ selected: _selected, ...variant }) => variant)).toEqual(
      base.meta.variants.map(({ selected: _selected, ...variant }) => variant),
    );
    expect(instance.meta.declaredDependencies).toEqual([
      { guid: materialGuid, kind: 'cloud-material', declaredBy: 'instance' },
      { guid: overrideGuid, kind: 'texture', declaredBy: 'instance' },
      { guid: textureGuid, kind: 'texture', declaredBy: 'material' },
    ]);
    expect(instance.meta.parameters.find((parameter) => parameter.name === 'noise')).toMatchObject({
      value: overrideGuid,
      definition: { default: textureGuid },
      overridden: true,
    });
    expect(instance.meta.dependenciesTruncated).toBe(false);
  } finally {
    fixture.assets.dispose();
  }
});

it('retains dependencies after the parameter display limit', async () => {
  const parameters: Record<string, CloudParameter> = Object.fromEntries(
    Array.from({ length: 257 }, (_, index) => [
      `scalar${index}`,
      { kind: 'scalar', default: index, unit: 'm' },
    ]),
  );
  parameters.lastTexture = {
    kind: 'texture',
    default: textureGuid,
    dimension: '2d',
    colorSpace: 'linear',
    mipLevels: 1,
  };
  const fixture = await programFixture(parameters);
  try {
    const result = await inspectWorkspaceCloudMaterial(
      fixture.assets,
      materialGuid,
      'cloud-material',
    );
    expect(result.meta.parameters).toHaveLength(256);
    expect(result.meta.truncated).toBe(true);
    expect(result.meta.declaredDependencies).toEqual([
      { guid: textureGuid, kind: 'texture', declaredBy: 'material' },
    ]);
    expect(result.meta.dependenciesTruncated).toBe(false);
  } finally {
    fixture.assets.dispose();
  }
});

it('preserves the selected program for value-only overrides and detaches returned static facts', async () => {
  const fixture = await programFixture(
    {
      width: { kind: 'scalar', default: 800, unit: 'm' },
      detail: { kind: 'static', default: false },
    },
    { width: 1600 },
  );
  try {
    const release = vi.spyOn(fixture.assets, 'release');
    const base = await inspectWorkspaceCloudMaterial(
      fixture.assets,
      materialGuid,
      'cloud-material',
    );
    const instance = await inspectWorkspaceCloudMaterial(
      fixture.assets,
      instanceGuid,
      'cloud-material-instance',
    );
    expect(instance.meta.variants).toEqual(base.meta.variants);
    expect(instance.meta.cookIdentity).toMatch(/^sha256:[0-9a-f]{64}$/);
    const compiler = (await getShaderCompilerFingerprint()).unwrap();
    expect(instance.meta.variants.every((variant) => variant.compilerIdentity === compiler)).toBe(
      true,
    );
    expect(instance.meta.parameters.find((parameter) => parameter.name === 'width')?.value).toBe(
      1600,
    );
    expect(release).toHaveBeenCalledTimes(3);
    const variant = instance.meta.variants[0];
    if (!variant) throw new Error('Expected a cooked static variant');
    Object.assign(variant.staticValues, { detail: true });
    const reread = await inspectWorkspaceCloudMaterial(
      fixture.assets,
      instanceGuid,
      'cloud-material-instance',
    );
    expect(reread.meta.variants).toEqual(base.meta.variants);
  } finally {
    fixture.assets.dispose();
    vi.restoreAllMocks();
  }
});

it('reports truncation for more than 512 distinct declared references', async () => {
  const parameters: Record<string, CloudParameter> = Object.fromEntries(
    Array.from({ length: 513 }, (_, index) => [
      `texture${index}`,
      {
        kind: 'texture',
        default: `019a50a6-0000-7000-8000-${index.toString(16).padStart(12, '0')}`,
        dimension: '2d',
        colorSpace: 'linear',
        mipLevels: 1,
      },
    ]),
  );
  const fixture = await programFixture(parameters);
  try {
    const result = await inspectWorkspaceCloudMaterial(
      fixture.assets,
      materialGuid,
      'cloud-material',
    );
    expect(result.meta.declaredDependencies).toHaveLength(512);
    expect(result.meta.dependenciesTruncated).toBe(true);
    expect(result.meta.truncated).toBe(true);
  } finally {
    fixture.assets.dispose();
  }
});

it.each([
  1, 2,
])('releases acquired handles when cancellation arrives after load %s', async (abortAfter) => {
  const fixture = await programFixture({ width: { kind: 'scalar', default: 800, unit: 'm' } });
  try {
    const controller = new AbortController();
    const release = vi.spyOn(fixture.assets, 'release');
    const load = fixture.assets.load.bind(fixture.assets);
    let loads = 0;
    vi.spyOn(fixture.assets, 'load').mockImplementation(async (...args) => {
      const result = await load(...args);
      if (++loads === abortAfter) controller.abort();
      return result;
    });
    await expect(
      inspectWorkspaceCloudMaterial(
        fixture.assets,
        instanceGuid,
        'cloud-material-instance',
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(release).toHaveBeenCalledTimes(abortAfter);
  } finally {
    fixture.assets.dispose();
    vi.restoreAllMocks();
  }
});
