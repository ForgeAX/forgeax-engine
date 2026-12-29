import { describe, expect, it } from 'vitest';
import {
  Context,
  definePlugin,
  inspectPluginTree,
  isPluginSupportedByCapabilities,
  mountPlugins,
  PLUGIN_DESCRIPTOR,
  type Plugin,
  type PluginDescriptor,
  readPluginDescriptor,
  selectFallbackPlugin,
  type TargetCapability,
} from '../core.js';

describe('plugin descriptor contract', () => {
  it('attaches a cloned deep-frozen non-enumerable descriptor and defaults object plugin name', () => {
    const capabilities: TargetCapability[] = ['webgpu', 'compute'];
    const dependsOn = ['renderer'];
    const children = ['child-a'];
    const raw: PluginDescriptor = {
      id: 'forgeax.renderer.deferred',
      displayName: 'Deferred Renderer',
      realm: 'render',
      capabilities,
      dependsOn,
      fallbackGroup: 'renderer',
      priority: 100,
      children,
      origin: 'engine',
      summary: 'Deferred PBR pipeline.',
    };
    const plugin: Plugin.Object = {
      apply() {
        return undefined;
      },
    };

    const described = definePlugin(raw, plugin);
    expect(described).toBe(plugin);
    expect(described.name).toBe('forgeax.renderer.deferred');
    expect(Object.keys(described)).not.toContain(PLUGIN_DESCRIPTOR);
    expect(Object.getOwnPropertyDescriptor(described, PLUGIN_DESCRIPTOR)?.enumerable).toBe(false);

    // Mutating caller inputs must not affect the stored descriptor.
    capabilities.push('xr');
    dependsOn.push('physics');
    children.push('child-b');
    (raw as { summary?: string }).summary = 'mutated';

    const stored = readPluginDescriptor(described);
    expect(stored).toEqual({
      id: 'forgeax.renderer.deferred',
      displayName: 'Deferred Renderer',
      realm: 'render',
      tier: 'domain',
      capabilities: ['webgpu', 'compute'],
      dependsOn: ['renderer'],
      fallbackGroup: 'renderer',
      priority: 100,
      children: ['child-a'],
      origin: 'engine',
      summary: 'Deferred PBR pipeline.',
    });
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored?.capabilities)).toBe(true);
    expect(Object.isFrozen(stored?.dependsOn)).toBe(true);
    expect(Object.isFrozen(stored?.children)).toBe(true);
    expect(() => {
      (stored?.capabilities as TargetCapability[]).push('webgl2');
    }).toThrow(TypeError);
  });

  it('preserves explicit object name and supports function plugins', () => {
    const objectPlugin = definePlugin(
      { id: 'forgeax.explicit', displayName: 'Explicit Name', realm: 'world' },
      {
        name: 'custom-name',
        apply() {
          return undefined;
        },
      },
    );
    expect(objectPlugin.name).toBe('custom-name');

    function myWorldPlugin(_ctx: Context): void {}
    const describedFn = definePlugin(
      { id: 'forgeax.fn', displayName: 'Function Plugin', realm: 'world' },
      myWorldPlugin,
    );
    expect(describedFn.name).toBe('myWorldPlugin');
    expect(readPluginDescriptor(describedFn)?.id).toBe('forgeax.fn');
    expect(readPluginDescriptor(null)).toBeUndefined();
    expect(readPluginDescriptor('not-a-plugin')).toBeUndefined();
    expect(readPluginDescriptor({})).toBeUndefined();
  });

  it('skips defaulting name on non-extensible object or preserves throwing proxy safety on read', () => {
    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new Error('proxy trap exploded');
        },
      },
    );
    expect(readPluginDescriptor(throwingProxy)).toBeUndefined();
  });

  it('rejects empty or whitespace-only id and displayName', () => {
    const noop = { apply() {} };
    expect(() =>
      definePlugin({ id: '', displayName: 'Valid', realm: 'shared' }, { ...noop }),
    ).toThrow();
    expect(() =>
      definePlugin({ id: '   ', displayName: 'Valid', realm: 'shared' }, { ...noop }),
    ).toThrow();
    expect(() =>
      definePlugin({ id: 'valid', displayName: '', realm: 'shared' }, { ...noop }),
    ).toThrow();
    expect(() =>
      definePlugin({ id: 'valid', displayName: ' \t ', realm: 'shared' }, { ...noop }),
    ).toThrow();
  });

  it('checks target capabilities against both Set and array inputs', () => {
    expect(isPluginSupportedByCapabilities({}, [])).toBe(true);
    expect(isPluginSupportedByCapabilities({ capabilities: [] }, new Set())).toBe(true);
    expect(
      isPluginSupportedByCapabilities({ capabilities: ['webgpu', 'compute'] }, [
        'webgpu',
        'compute',
        'workers',
      ]),
    ).toBe(true);
    expect(
      isPluginSupportedByCapabilities(
        { capabilities: ['webgpu', 'ray-query'] },
        new Set<TargetCapability>(['webgpu', 'compute']),
      ),
    ).toBe(false);
  });

  it('prunes unsupported plugins, picks highest-priority per fallbackGroup with first-occurrence tie-break, and passes undescribed plugins through', () => {
    const plainFirst = { name: 'plain-first', apply() {} };
    const plainLast = { name: 'plain-last', apply() {} };
    const raytraced = definePlugin(
      {
        id: 'render.rt',
        displayName: 'Raytraced',
        realm: 'render',
        capabilities: ['webgpu', 'ray-query'],
        fallbackGroup: 'renderer',
        priority: 100,
      },
      { apply() {} },
    );
    const webgpuPrimary = definePlugin(
      {
        id: 'render.webgpu-a',
        displayName: 'WebGPU A',
        realm: 'render',
        capabilities: ['webgpu'],
        fallbackGroup: 'renderer',
        priority: 50,
      },
      { apply() {} },
    );
    const webgpuTie = definePlugin(
      {
        id: 'render.webgpu-b',
        displayName: 'WebGPU B',
        realm: 'render',
        capabilities: ['webgpu'],
        fallbackGroup: 'renderer',
        priority: 50,
      },
      { apply() {} },
    );
    const webglFallback = definePlugin(
      {
        id: 'render.webgl',
        displayName: 'WebGL2',
        realm: 'render',
        capabilities: ['webgl2'],
        fallbackGroup: 'renderer',
      },
      { apply() {} },
    );
    const defaultZeroAudio = definePlugin(
      {
        id: 'audio.default',
        displayName: 'Default Audio',
        realm: 'host',
        fallbackGroup: 'audio',
      },
      { apply() {} },
    );
    const lowAudio = definePlugin(
      {
        id: 'audio.low',
        displayName: 'Low Audio',
        realm: 'host',
        fallbackGroup: 'audio',
        priority: -1,
      },
      { apply() {} },
    );
    const standalone = definePlugin(
      {
        id: 'input.standalone',
        displayName: 'Input',
        realm: 'host',
        capabilities: ['dom'],
      },
      { apply() {} },
    );

    const input = [
      plainFirst,
      raytraced,
      webgpuPrimary,
      webgpuTie,
      webglFallback,
      lowAudio,
      defaultZeroAudio,
      standalone,
      plainLast,
    ];

    expect(selectFallbackPlugin(input, ['webgpu', 'webgl2', 'dom'])).toEqual([
      plainFirst,
      webgpuPrimary,
      defaultZeroAudio,
      standalone,
      plainLast,
    ]);

    expect(selectFallbackPlugin(input, new Set<TargetCapability>(['webgl2']))).toEqual([
      plainFirst,
      webglFallback,
      defaultZeroAudio,
      plainLast,
    ]);
  });

  it('inspects live nested Cordis Fibers, descriptors, injects, provides, and Proxy-trapped contexts safely', async () => {
    const root = new Context();
    let snapshotFromUninjectedChild: ReturnType<typeof inspectPluginTree> | undefined;

    const childFn = definePlugin(
      {
        id: 'forgeax.test.child',
        displayName: 'Test Child',
        realm: 'world',
        origin: 'engine',
      },
      function childPlugin(ctx: Context) {
        ctx.provide('childService', { ok: true });
        // Confirm reading an uninjected property actually throws on this Cordis Context proxy.
        expect(() => (ctx as unknown as { missingService: unknown }).missingService).toThrow();
        snapshotFromUninjectedChild = inspectPluginTree(ctx);
      },
    );

    const parentPlugin = definePlugin(
      {
        id: 'forgeax.test.parent',
        displayName: 'Test Parent',
        realm: 'shared',
        children: ['forgeax.test.child'],
        origin: 'engine',
      },
      {
        inject: ['parentDep'],
        apply(ctx: Context) {
          ctx.provide('parentService', { ready: true });
          ctx.plugin(childFn);
        },
      },
    );

    const pendingConsumer = {
      name: 'pending-consumer',
      inject: ['neverProvided'],
      apply() {},
    };

    root.provide('parentDep', { value: 42 });
    const parentFiber = await root.plugin(parentPlugin);
    const pendingFiber = root.plugin(pendingConsumer);
    // Allow child fiber microtask activation to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const snapshot = inspectPluginTree(root);
    expect(snapshot.roots).toHaveLength(1);
    const rootNode = snapshot.roots[0];
    expect(rootNode?.uid).toBe(0);
    expect(rootNode?.parentUid).toBeNull();
    expect(rootNode?.name).toBe('<root>');
    expect(rootNode?.state).toBe('active');
    expect(rootNode?.provides).toContain('parentDep');

    const parentNode = snapshot.flat.find((node) => node.name === 'forgeax.test.parent');
    expect(parentNode).toBeDefined();
    expect(parentNode?.parentUid).toBe(0);
    expect(parentNode?.state).toBe('active');
    expect(parentNode?.inject).toEqual(['parentDep']);
    expect(parentNode?.provides).toEqual(['parentService']);
    expect(parentNode?.descriptor?.displayName).toBe('Test Parent');

    const childNode = parentNode?.children.find((node) => node.name === 'childPlugin');
    expect(childNode).toBeDefined();
    expect(childNode?.parentUid).toBe(parentNode?.uid);
    expect(childNode?.state).toBe('active');
    expect(childNode?.provides).toEqual(['childService']);
    expect(childNode?.descriptor?.id).toBe('forgeax.test.child');

    const pendingNode = snapshot.flat.find((node) => node.name === 'pending-consumer');
    expect(pendingNode).toBeDefined();
    expect(pendingNode?.state).toBe('pending');
    expect(pendingNode?.inject).toEqual(['neverProvided']);
    expect(pendingNode?.provides).toEqual([]);

    expect(
      snapshotFromUninjectedChild?.flat.some((node) => node.name === 'forgeax.test.parent'),
    ).toBe(true);

    // A proxy context that throws on every property read must not crash inspection.
    const hostileCtx = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile proxy');
        },
      },
    ) as unknown as Context;
    expect(inspectPluginTree(hostileCtx)).toEqual({ roots: [], flat: [] });

    await pendingFiber.dispose();
    await parentFiber.dispose();
  });

  it('preserves kernel tier and mounts plugins sequentially via mountPlugins', async () => {
    const root = new Context();
    const order: string[] = [];
    const kernelP = definePlugin(
      { id: 'forgeax.kernel.test', displayName: 'Kernel Test', realm: 'render', tier: 'kernel' },
      {
        apply() {
          order.push('kernel');
        },
      },
    );
    const domainP = definePlugin(
      {
        id: 'forgeax.domain.test',
        displayName: 'Domain Test',
        realm: 'render',
        capabilities: ['webgpu'],
      },
      {
        apply() {
          order.push('domain');
        },
      },
    );
    const prunedP = definePlugin(
      {
        id: 'forgeax.domain.xr',
        displayName: 'XR Test',
        realm: 'render',
        capabilities: ['xr'],
      },
      {
        apply() {
          order.push('xr');
        },
      },
    );
    expect(readPluginDescriptor(kernelP)?.tier).toBe('kernel');
    expect(readPluginDescriptor(domainP)?.tier).toBe('domain');
    const mounted = await mountPlugins(root, [kernelP, domainP, prunedP], ['webgpu']);
    expect(mounted).toEqual([kernelP, domainP]);
    expect(order).toEqual(['kernel', 'domain']);
    await root.fiber.dispose();
  });
});
