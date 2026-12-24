import {
  createEngineConfigurationControl,
  createEngineConfigurationStore,
  createRecordGameSaves,
  type EngineConfigurationDefinition,
  EngineConfigurationError,
  type EngineConfigurationHost,
  prepareEngineStartup,
  projectEngineStartup,
  resolveEngineStartup,
} from '@forgeax/engine-app';
import { PHYSICS_STARTUP_OPTIONS } from '@forgeax/engine-physics';
import { createWechatFileStore, createWechatRecordStore } from '@forgeax/engine-platform-wechat';
import { err, ok } from '@forgeax/engine-types';

// Startup and later quality changes both take ownership of the VM definition.
// Clone only parameter data. Keep the startup plan and the host callbacks live.
const createVmConfigurationControl: typeof createEngineConfigurationControl = (
  definition,
  plan,
  target,
) => createEngineConfigurationControl(structuredClone(definition), plan, target);

/** VM harnesses clone parameters across their synthetic realm boundary, as Workers do. */
export const configurationHostScope = {
  createRecordGameSaves,
  createWechatFileStore,
  createWechatRecordStore,
  createEngineConfigurationControl: createVmConfigurationControl,
  createEngineConfigurationStore,
  EngineConfigurationError,
  projectEngineStartup,
  PHYSICS_STARTUP_OPTIONS,
  ok,
  err,
  prepareEngineStartup: (
    definition: EngineConfigurationDefinition,
    host: EngineConfigurationHost,
  ) =>
    prepareEngineStartup(structuredClone(definition), {
      ...host,
      readDeviceFacts: async () => structuredClone(await host.readDeviceFacts()),
    }),
};

export function generatedWechatConfiguration(source: string) {
  const data = source.match(/const configurationDefinition = (.*);/)?.[1];
  if (data === undefined) throw new Error('Generated configuration is absent');
  const plan = resolveEngineStartup(JSON.parse(data), {
    platform: 'unknown',
    runtime: 'wechat',
  }).unwrap();
  return { plan, configured: projectEngineStartup(plan) };
}
