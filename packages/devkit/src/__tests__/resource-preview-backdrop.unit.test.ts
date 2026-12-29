import { describe, expect, it, vi } from 'vitest';
import { resourcePresentationSource } from '../host/resource-presentation-source.js';

type ComponentData = { component: string; data: Record<string, unknown> };

async function assemble(
  kind: 'mesh' | 'material',
  handles: number[],
  presentation = {},
  closeDisplay?: () => Promise<void>,
  subjectPayloadOverride?: Record<string, unknown>,
  extraAssets?: ReadonlyMap<string | number, Record<string, unknown>>,
) {
  const entities: ComponentData[][] = [];
  const despawn = vi.fn((_entity: number): { ok: boolean; error?: Error } => ({ ok: true }));
  const release = vi.fn((_handle: number): { ok: boolean; error?: Error } => ({ ok: true }));
  const createMaterialPreview = vi.fn(
    async (
      _app: unknown,
      _entity: unknown,
      _initialMesh?: string,
      _companions?: readonly unknown[],
    ) => ({
      material: {},
      close: async () => {},
    }),
  );
  const createdPayloads: unknown[] = [];
  const payload = subjectPayloadOverride ?? {
    kind,
    aabb: [-1, -1, -1, 1, 1, 1],
    materialSlots: [],
  };
  const app = {
    assets: {
      release,
      load: async (guid: string) => ({
        unwrap: () => (guid === 'environment' ? 1 : guid === 'lf-parent' ? 10 : 2),
      }),
      create: (created: unknown) => {
        createdPayloads.push(created);
        const value = 20 + createdPayloads.length;
        return { ok: true, value, unwrap: () => value };
      },
      read: (handle: number) => {
        const value =
          handle === 1
            ? { kind: 'equirect', width: 1, height: 1, data: new Uint8Array(16) }
            : (extraAssets?.get(handle) ?? payload);
        return { ok: true, value, unwrap: () => value };
      },
      revision: () => ({ ok: true, value: 1 }),
      replace: vi.fn(() => ({ ok: true })),
    },
    world: {
      despawn,
      hasResource: vi.fn(() => false),
      addSystem: vi.fn(() => ({ ok: true })),
      removeSystem: vi.fn(() => ({ ok: true })),
      identity: 'preview-world',
      spawn: (...components: ComponentData[]) => {
        entities.push(components);
        return { ok: true, value: entities.length };
      },
    },
  };
  const disposeVideoProvider = vi.fn();
  const installDomVideoSourceProvider = vi.fn(() => ({
    ok: true,
    value: { dispose: disposeVideoProvider },
  }));
  const captureBinding = vi.fn((_assets: unknown, _handle: unknown, opts?: unknown) => ({ opts }));
  const appPreview = {
    captureEngineWorkspaceAssetBinding: captureBinding,
    loadEngineWorkspaceMaterialSlots: async () => handles,
    fitToolPreviewCameraToAabb: () => ({
      center: [0, 0, 0],
      radius: 1,
      near: 0.01,
      far: 10,
      distance: 3,
    }),
    createWorkspaceMeshDisplay: async () => (closeDisplay ? { close: closeDisplay } : undefined),
    createWorkspaceMaterialPreview: createMaterialPreview,
  };
  const render = {
    materialSampledTextureBudget: () => undefined,
    setLightFunctionAtlasSettings: vi.fn(),
    TONEMAP_REINHARD_EXTENDED: 18,
    LIGHT_FUNCTION_UV_MODE_VALUE: { repeat: 0, clamp: 1 },
    Materials: {
      lightFunctionPreview: (opts?: {
        readonly mode?: 'uv' | 'spherical';
        readonly cullMode?: 'none' | 'front' | 'back';
      }) => ({
        kind: 'material',
        domain: 'surface',
        preview: 'light-function-transparent',
        mode: opts?.mode ?? 'uv',
        cullMode: opts?.cullMode ?? 'none',
      }),
    },
    ...Object.fromEntries(
      [
        'MeshFilter',
        'MeshRenderer',
        'Camera',
        'DirectionalLight',
        'LightFunction',
        'Skylight',
        'SkyboxBackground',
      ].map((name) => [name, name]),
    ),
  };
  const modules = new Map<string, object>([
    ['app', appPreview],
    ['app/workspace', appPreview],
    ['ecs', { Update: 'Update', defineSystem: (def: unknown) => def }],
    [
      'geometry',
      {
        createPrimitiveMesh: (shape: string) => ({ unwrap: () => ({ kind: 'mesh', shape }) }),
        createPlaneGeometry: (w: number, h: number) => ({
          unwrap: () => ({ kind: 'mesh', shape: 'plane', w, h }),
        }),
        createBoxGeometry: (w: number, h: number, d: number) => ({
          unwrap: () => ({ kind: 'mesh', shape: 'cube', w, h, d }),
        }),
      },
    ],
    ['render', render],
    [
      'assets-runtime',
      {
        VIDEO_SOURCE_PROVIDER_KEY: 'VideoSourceProvider',
        installDomVideoSourceProvider,
      },
    ],
    ['scene', { Transform: 'Transform' }],
    ['vfx', {}],
    ['app/texture-view', await import('@forgeax/engine-app/texture-view')],
  ]);
  const dependencies = {
    canvas: {},
    previewVfxHosts: new WeakMap(),
    prepareAssetRegistry: async () => {},
    canonicalEnvironmentGuid: 'environment',
    previewCameraEntities: new WeakMap(),
    previewCameraTargets: new WeakMap(),
    async importEngineModule(name: string) {
      const module = modules.get(name);
      if (module === undefined) throw new Error(`Unexpected preview module: ${name}`);
      return module;
    },
  };
  const source = resourcePresentationSource.replaceAll(
    /\bimport\('@forgeax\/engine\/([a-z-]+(?:\/[a-z-]+)*)'\)/g,
    "importEngineModule('$1')",
  );
  const prepare = new Function(
    ...Object.keys(dependencies),
    `${source}; return prepareResourcePreview;`,
  )(...Object.values(dependencies)) as (
    app: unknown,
    resource: unknown,
    canvas: unknown,
    presentation: unknown,
  ) => Promise<{ close: () => Promise<void> }>;
  const owner = await prepare(
    app,
    { kind, guid: 'subject' },
    {},
    { evidence: false, ...presentation },
  );
  const components = entities.flat();
  return {
    owner,
    despawn,
    release,
    createMaterialPreview,
    captureBinding,
    createdPayloads,
    installDomVideoSourceProvider,
    disposeVideoProvider,
    camera: components.find((value) => value.component === 'Camera')?.data,
    skybox: components.find((value) => value.component === 'SkyboxBackground'),
    skylight: components.find((value) => value.component === 'Skylight')?.data,
    renderers: components
      .filter((value) => value.component === 'MeshRenderer')
      .map((value) => value.data),
    renderer: components.find((value) => value.component === 'MeshRenderer')?.data,
    directionalLight: components.find((value) => value.component === 'DirectionalLight')?.data,
    lightFunction: components.find((value) => value.component === 'LightFunction')?.data,
  };
}

describe('native neutral mesh preview backdrop', () => {
  it('retries failed display cleanup without retiring successful resources twice', async () => {
    const closeDisplay = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('display cleanup failed'))
      .mockResolvedValue(undefined);
    const result = await assemble('mesh', [0], {}, closeDisplay);
    await expect(result.owner.close()).rejects.toThrow('display cleanup failed');
    const despawnCount = result.despawn.mock.calls.length;
    const releaseCount = result.release.mock.calls.length;
    expect(despawnCount).toBeGreaterThan(0);
    expect(releaseCount).toBeGreaterThan(0);
    await expect(result.owner.close()).resolves.toBeUndefined();
    await result.owner.close();
    expect(closeDisplay).toHaveBeenCalledTimes(2);
    expect(result.despawn).toHaveBeenCalledTimes(despawnCount);
    expect(result.release).toHaveBeenCalledTimes(releaseCount);
  });

  it('retains failed entity and asset cleanup for retry and forgets completed cleanup', async () => {
    const closeDisplay = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const result = await assemble('mesh', [0], {}, closeDisplay);
    result.despawn.mockReturnValueOnce({ ok: false, error: new Error('despawn failed') });
    result.release.mockReturnValueOnce({ ok: false, error: new Error('release failed') });
    await expect(result.owner.close()).rejects.toThrow('despawn failed');
    const failedEntity = result.despawn.mock.calls[0]?.[0];
    const failedHandle = result.release.mock.calls[0]?.[0];
    result.despawn.mockClear();
    result.release.mockClear();
    await expect(result.owner.close()).resolves.toBeUndefined();
    expect(result.despawn.mock.calls).toEqual([[failedEntity]]);
    expect(result.release.mock.calls).toEqual([[failedHandle]]);
    expect(closeDisplay).toHaveBeenCalledTimes(1);
  });

  it.each(
    [[], [0], [0, 0]].map((handles) => ({ handles })),
  )('contrasts engine-default materials $handles while retaining environment lighting', async ({
    handles,
  }) => {
    const result = await assemble('mesh', handles);
    expect(result.camera?.clearColor).toEqual([0.02, 0.02, 0.02, 1]);
    expect(result.skybox).toBeUndefined();
    expect(result.skylight).toEqual({ equirect: 1 });
    expect(result.renderer?.materials).toEqual(handles);
  });

  it.each(
    [[3], [0, 3]].map((handles) => ({ handles })),
  )('retains the canonical backdrop for authored materials $handles', async ({ handles }) => {
    const result = await assemble('mesh', handles);
    expect(result.camera?.clearColor).toBeUndefined();
    expect(result.skybox).toBeDefined();
  });

  it('preserves transparent output for an engine-default mesh', async () => {
    const result = await assemble('mesh', [0], { background: 'transparent' });
    expect(result.camera?.clearColor).toEqual([0, 0, 0, 0]);
    expect(result.skybox).toBeUndefined();
    expect(result.skylight).toEqual({ equirect: 1 });
  });

  it('retains material-preview presentation', async () => {
    const result = await assemble('material', []);
    expect(result.camera?.clearColor).toBeUndefined();
    expect(result.skybox).toBeDefined();
    expect(result.lightFunction).toBeUndefined();
    expect(result.createMaterialPreview).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'sphere',
      [],
    );
    expect(result.renderers).toHaveLength(1);
    expect(result.captureBinding).toHaveBeenCalledWith(expect.anything(), 2, {
      materialDomain: 'surface',
    });
  });

  it('splits double-sided semi-transparent surface materials into back-then-front passes', async () => {
    const result = await assemble('material', [], {}, undefined, {
      kind: 'material',
      domain: 'surface',
      passes: [
        {
          program: { module: 'forgeax::standard' },
          queue: 3000,
          renderState: {
            cullMode: 'none',
            depthWriteEnabled: false,
            blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' } },
          },
        },
      ],
      values: { baseColor: [0.95, 0.58, 0.16, 0.42] },
    });
    expect(result.renderers).toHaveLength(2);
    expect(result.createMaterialPreview).toHaveBeenCalledWith(expect.anything(), 2, 'sphere', [1]);
    const clonedMaterials = result.createdPayloads.filter(
      (entry): entry is { kind: string; passes?: { renderState?: { cullMode?: string } }[] } =>
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { kind?: string }).kind === 'material',
    );
    expect(clonedMaterials.map((m) => m.passes?.[0]?.renderState?.cullMode)).toEqual([
      'front',
      'back',
    ]);
    await result.owner.close();
  });

  it('defaults 2D light-function materials to plane with UV sampling and publishes materialDomain', async () => {
    const result = await assemble('material', [], {}, undefined, {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'courtyard::lf_radial_fan' },
      parameters: [{ name: 'fanTex', type: 'texture' }],
    });
    expect(result.camera?.clearColor).toBeUndefined();
    expect(result.skybox).toEqual({ component: 'SkyboxBackground', data: { equirect: 1 } });
    expect(result.skylight).toBeUndefined();
    expect(result.lightFunction).toEqual({
      material: 2,
      scale: [2, 2, 2],
      anchor: [0, 0, 0],
      uvMode: 1,
      fadeDistance: 0,
      disabledBrightness: 0,
    });
    expect(result.lightFunction).not.toHaveProperty('enabled');
    expect(result.renderers).toHaveLength(2);
    expect(result.renderer?.materials).not.toEqual([2]);
    expect(result.createMaterialPreview).toHaveBeenCalledWith(expect.anything(), 2, 'plane', [1]);
    expect(result.captureBinding).toHaveBeenCalledWith(expect.anything(), 2, {
      materialDomain: 'light-function',
    });
    expect(result.createdPayloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'mesh', shape: 'plane' }),
        expect.objectContaining({
          kind: 'material',
          domain: 'surface',
          preview: 'light-function-transparent',
          mode: 'uv',
          cullMode: 'front',
        }),
        expect.objectContaining({
          kind: 'material',
          domain: 'surface',
          preview: 'light-function-transparent',
          mode: 'uv',
          cullMode: 'back',
        }),
      ]),
    );
  });

  it('defaults texture_cube light-function materials to cube and texture_3d to sphere with spherical sampling', async () => {
    const cubeResult = await assemble('material', [], {}, undefined, {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'courtyard::lf_cube_lantern' },
      parameters: [{ name: 'lanternCube', type: 'texture_cube' }],
    });
    expect(cubeResult.createMaterialPreview).toHaveBeenCalledWith(
      expect.anything(),
      2,
      'cube',
      [1],
    );
    expect(cubeResult.createdPayloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'mesh', shape: 'cube' }),
        expect.objectContaining({
          preview: 'light-function-transparent',
          mode: 'spherical',
          cullMode: 'front',
        }),
        expect.objectContaining({
          preview: 'light-function-transparent',
          mode: 'spherical',
          cullMode: 'back',
        }),
      ]),
    );

    const volumeResult = await assemble('material', [], {}, undefined, {
      kind: 'material',
      domain: 'light-function',
      lightFunction: { module: 'courtyard::lf_volume_noise_3d' },
      parameters: [{ name: 'noise3dTex', type: 'texture_3d' }],
    });
    expect(volumeResult.createMaterialPreview).toHaveBeenCalledWith(
      expect.anything(),
      2,
      'sphere',
      [1],
    );
    expect(volumeResult.createdPayloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'mesh', shape: 'sphere' }),
        expect.objectContaining({
          preview: 'light-function-transparent',
          mode: 'spherical',
          cullMode: 'front',
        }),
        expect.objectContaining({
          preview: 'light-function-transparent',
          mode: 'spherical',
          cullMode: 'back',
        }),
      ]),
    );
  });

  it('resolves MaterialChildAsset parents to inherit materialDomain and light-function preview settings', async () => {
    const parentAssets = new Map<string | number, Record<string, unknown>>([
      [
        10,
        {
          kind: 'material',
          domain: 'light-function',
          lightFunction: { module: 'courtyard::lf_corridor_flicker' },
        },
      ],
    ]);
    const result = await assemble(
      'material',
      [],
      { background: 'transparent' },
      undefined,
      { kind: 'material', parent: 'lf-parent', values: { curveSpeed: 0.32 } },
      parentAssets,
    );
    expect(result.camera?.clearColor).toEqual([0, 0, 0, 0]);
    expect(result.skybox).toBeUndefined();
    expect(result.skylight).toBeUndefined();
    expect(result.lightFunction).toMatchObject({
      material: 2,
      uvMode: 1,
      fadeDistance: 0,
      disabledBrightness: 0,
    });
    expect(result.lightFunction).not.toHaveProperty('enabled');
    expect(result.captureBinding).toHaveBeenCalledWith(expect.anything(), 2, {
      materialDomain: 'light-function',
    });
    expect(result.renderer?.materials).not.toEqual([2]);
    expect(result.createMaterialPreview).not.toHaveBeenCalled();
    expect(result.installDomVideoSourceProvider).toHaveBeenCalledOnce();
    await result.owner.close();
    expect(result.disposeVideoProvider).toHaveBeenCalledOnce();
  });
});
