import { definePlugin } from '@forgeax/engine-plugin/core';

/** Remote eval/execution capability descriptor plugin (dev/tool only). */
export function remoteExecutePlugin() {
  return definePlugin(
    {
      id: 'forgeax:remote-execute',
      displayName: 'Remote Execute',
      realm: 'host',
      origin: 'engine',
      summary: 'Declares live remote eval and introspection execution capability.',
    },
    {
      name: 'remote-execute',
      apply() {},
    },
  );
}

/** Remote WebSocket server capability descriptor plugin (dev/tool only). */
export function remoteServerPlugin() {
  return definePlugin(
    {
      id: 'forgeax:remote-server',
      displayName: 'Remote Server',
      realm: 'host',
      origin: 'engine',
      summary: 'Declares the remote inspector WebSocket transport server capability.',
    },
    {
      name: 'remote-server',
      apply() {},
    },
  );
}
