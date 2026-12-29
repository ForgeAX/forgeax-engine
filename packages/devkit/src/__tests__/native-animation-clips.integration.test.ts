import { runInNewContext } from 'node:vm';
import { animationClipsPlugin } from '@forgeax/engine-animation';
import { AssetRegistry, assetsPlugin } from '@forgeax/engine-assets-runtime';
import { Context } from '@forgeax/engine-plugin';
import { expect, it, vi } from 'vitest';
import { nativeGameSource } from '../build/native-game-source.js';
import type { ProjectFacts } from '../types.js';

it.each([
  'player',
  'desktop',
  'wechat',
] as const)('leases clip decoding before %s root activation and releases it on teardown or failure', async (target) => {
  const source = nativeGameSource(target, [], {} as ProjectFacts);
  const assets = new AssetRegistry();
  const app = { pluginContext: new Context() };
  const provider = app.pluginContext.plugin(assetsPlugin(assets));
  await provider.await();
  const install = vi.spyOn(assets, 'installDecoder');
  const noop = () => ({ apply() {} });
  try {
    for (const fail of [false, true]) {
      install.mockClear();
      const disposed = vi.fn();
      const activate = runInNewContext(
        `(${source.slice(source.indexOf('export async function activate') + 'export '.length)})`,
        {
          AbortController,
          MessageChannel,
          renderComponentsPlugin: noop,
          scenePlugin: noop,
          skinningPlugin: noop,
          animationPlugin: noop,
          animationClipsPlugin,
          gameHostPlugin: noop,
          hasNativeBasisTranscoder: () => true,
          engineRoot: 'test:game',
          frontendRoot: null,
          async activateExecutionRoot() {
            expect(install).toHaveBeenCalledTimes(1);
            expect(install.mock.calls[0]?.[0].kind).toBe('animation-clip');
            const result = install.mock.results[0];
            if (result?.type !== 'return') throw new Error('missing clip lease');
            const release = result.value.dispose.bind(result.value);
            vi.spyOn(result.value, 'dispose').mockImplementation(() => {
              disposed();
              return release();
            });
            if (fail) throw new Error('root activation failed');
            return { fiber: { dispose() {} } };
          },
        },
      );
      const activation = activate({
        app,
        graphics: { assets },
        ui: { document: { querySelector: () => null } },
        signal: new AbortController().signal,
        input: {},
      });
      if (fail) await expect(activation).rejects.toThrow('root activation failed');
      else {
        const game = await activation;
        expect(disposed).not.toHaveBeenCalled();
        await game.dispose();
        await game.dispose();
      }
      expect(disposed).toHaveBeenCalledTimes(1);
    }
  } finally {
    await provider.dispose();
    assets.dispose();
  }
});
