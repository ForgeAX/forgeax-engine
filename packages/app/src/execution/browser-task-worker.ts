import { claimBrowserPackProgramClients } from '@forgeax/engine-pack/runtime-browser';
import { createTaskPool, type TaskWorkerToPoolMessage } from '@forgeax/engine-platform';
import { runtimeTaskKinds } from '@forgeax/engine-runtime/internal/tasks';
import type { TaskRegistry } from '@forgeax/engine-types';

const RUNTIME_PACK_BUILD_TASK = 'runtime-pack.build';
const lazyRuntimePackTaskKinds: TaskRegistry = {
  [RUNTIME_PACK_BUILD_TASK]: {
    load: async () => {
      const { createRuntimePackTaskKinds } = await import('@forgeax/engine-import');
      return createRuntimePackTaskKinds()[RUNTIME_PACK_BUILD_TASK].load();
    },
    workerOnly: true,
    maxInFlight: 1,
  },
};

/** Dispatcher and worker use the same registration and resource budget. */
export const executionTaskKinds: TaskRegistry = {
  ...runtimeTaskKinds,
  ...lazyRuntimePackTaskKinds,
};

function readServiceWorkerContainer(): ServiceWorkerContainer | undefined {
  try {
    return globalThis.navigator?.serviceWorker;
  } catch (cause) {
    // An opaque sandboxed iframe can run a Task Worker without Service Worker access.
    if (cause instanceof DOMException && cause.name === 'SecurityError') return undefined;
    throw cause;
  }
}

export function browserTaskWorker(): Worker {
  const serviceWorkers = readServiceWorkerContainer();
  let controlledBy = serviceWorkers?.controller;
  const worker = new Worker(new URL('./task-worker-runtime.mjs', import.meta.url), {
    type: 'module',
    name: 'forgeax-task',
  });
  if (serviceWorkers !== undefined && typeof worker.addEventListener === 'function')
    worker.addEventListener('message', ({ data, ports }) => {
      const port = ports[0];
      if (data?.kind !== 'task-claim-pack-scope' || !port || typeof data.scope !== 'string') return;
      const controller = serviceWorkers.controller;
      if (
        controller === null ||
        controller === undefined ||
        controller === controlledBy ||
        controller.scriptURL !== new URL('forgeax-pack-program-worker.js', data.scope).href
      ) {
        port.postMessage(false);
        port.close();
        return;
      }
      void claimBrowserPackProgramClients(controller).then((claimed) => {
        if (claimed) controlledBy = controller;
        port.postMessage(claimed);
        port.close();
      });
    });
  return worker;
}

/** Main-thread Apps can submit the same worker-only task kinds as an Engine Worker. */
export function createBrowserTaskPool() {
  return createTaskPool({
    kinds: executionTaskKinds,
    workerFactory(listener) {
      const worker = browserTaskWorker();
      const { port1, port2 } = new MessageChannel();
      const terminate = () => {
        port1.close();
        worker.terminate();
      };
      port1.onmessage = (event: MessageEvent<TaskWorkerToPoolMessage>) =>
        listener.message(event.data);
      worker.onerror = (event) => {
        event.preventDefault();
        listener.error(new Error(event.message));
      };
      try {
        worker.postMessage({ kind: 'task-connect', port: port2 }, [port2]);
      } catch (cause) {
        port2.close();
        terminate();
        throw cause;
      }
      return {
        postMessage: (message, transfer) => port1.postMessage(message, transfer ?? []),
        terminate,
      };
    },
  });
}
