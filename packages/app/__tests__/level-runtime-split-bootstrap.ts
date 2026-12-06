import physics3d from '@forgeax/engine-physics-rapier3d';
import type { ExecutionBootstrapEntry } from '../src/execution/bootstrap-entry';
import { installLevelFixture, levelFixtureError } from './level-runtime.fixture';

type Bootstrap = {
  rootGuid: string;
  firstLevel?: boolean;
  liveSkin?: boolean;
};

const entry: ExecutionBootstrapEntry = (source) => {
  const { rootGuid, firstLevel, liveSkin } = source as Bootstrap;
  return {
  plugins: [
    physics3d,
    {
      name: 'split-Level-source',
      inject: ['world', 'assets', 'physics', 'levels', 'executionBootstrapHost'],
      apply(ctx) {
        const { world, assets, physics, levels, executionBootstrapHost } = ctx;
        const port = executionBootstrapHost.port;
        if (port === undefined) throw Error('Missing split Level diagnostics port');
        const fixture = installLevelFixture(world, assets, physics, levels, rootGuid, firstLevel, liveSkin);
        const receive = async ({ data }: MessageEvent<{ id: number; kind: string }>) => {
          try {
            if (data.kind === 'poison-world') {
              const fault = world.withFrameArena(() => {
                throw Error('Injected failure in the World frame arena');
              });
              if (fault.ok || world.execution.health !== 'poisoned')
                throw Error('The World accepted the failed frame arena');
              port.postMessage({ id: data.id });
              return;
            }
            port.postMessage({ id: data.id, ...(await fixture.request(data.kind)) });
          } catch (cause) {
            port.postMessage({ id: data.id, error: levelFixtureError(cause) });
          }
        };
        port.addEventListener('message', receive);
        port.start();
        return () => {
          port.removeEventListener('message', receive);
          fixture.dispose();
        };
      },
    },
  ],
  };
};

export default entry;
