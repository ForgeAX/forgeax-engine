import physics3d from '@forgeax/engine-physics-rapier3d';
import type { ExecutionBootstrapEntry } from '../src/execution/bootstrap-entry';
import {
  type WorldStreamingFixtureInput,
  worldStreamingFixturePlugins,
} from './world-streaming.fixture';

const entry: ExecutionBootstrapEntry = (source) => ({
  plugins: [
    physics3d,
    ...worldStreamingFixturePlugins(source as unknown as WorldStreamingFixtureInput, 'bootstrap'),
  ],
});

export default entry;
