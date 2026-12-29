import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createViewProductPlan,
  startView,
  VIEW_STATUS_SERVICE,
  VIEW_STATUS_TOPIC,
  viewDisplayFrontendPlugin,
} from '../src/index.ts';
import { createBackendHost, createFrontendHost } from '@forgeax/engine-devkit/host';
import { createHostAssembly } from '@forgeax/engine-devkit/host/protocol';

describe('View runtime observer host lifecycle', () => {
  it('starts as a read-only observer without a browser carrier', async () => {
    const view = await startView({ frontend: false, workspaceServer: false });
    try {
      assert.equal(view.backendHost.context.get('viewStatus')().status, 'idle');
      assert.deepEqual(view.backendHost.context.get('viewCapabilities'), {
        ready: true,
        supportsPage: false,
      });
    } finally { await view.dispose(); }
  });

  it('activates the paired backend and frontend through native Engine Hosts', async () => {
    const activationReports = [];
    const view = await startView({
      frontend: true,
      onActivationReport(report) {
        activationReports.push(report);
      },
    });
    try {
      assert.equal(view.frontendHost.status.state, 'active');
      assert.equal(view.frontendHost.context.get('viewDisplayStatus').renderStatus(), 'View ready (idle)');
      assert.equal(view.backendHost.assembly.current.root.program, '@forgeax/view/frontend-root');
      assert.equal(view.backendHost.assembly.current.schemaVersion, 2);
      assert.equal(activationReports.at(-1)?.state, 'active');
      assert.equal(activationReports.at(-1)?.revision, view.backendHost.assembly.current.revision);
      const statusClient = view.backendHost.transport.connect();
      assert.equal((await statusClient.request(VIEW_STATUS_SERVICE, undefined)).status, 'idle');
      statusClient.close();
    } finally {
      await view.dispose();
    }
  });

  it('loads the public display frontend module through the native root contract', async () => {
    const plan = createViewProductPlan();
    const display = plan.frontend.find(({ id }) => id === 'forgeax.view.page.ai-display.frontend');
    assert.equal(display.module, '@forgeax/view/plugins/display/frontend');
    const frontendHost = await createFrontendHost({
      assembly: createHostAssembly({ root: { program: display.module, codeRevision: '0.2.0' } }),
      resolveRoot: async () => (await import('@forgeax/view-plugin-display/frontend')).default,
      startupPlugins: [{ name: 'fixture-client', provide: ['viewOperationClient', 'pageHost'], apply(ctx) {
        ctx.provide('viewOperationClient', {});
        ctx.provide('pageHost', { registerType: () => () => {} });
      } }],
    });
    try {
      assert.equal(frontendHost.status.state, 'active');
      assert.ok(frontendHost.context.get('viewDisplayStatus', false));
    } finally {
      await frontendHost.dispose();
    }
  });

  it('borrows an existing backend Host without disposing its lifecycle', async () => {
    const backendHost = await createBackendHost();
    const view = await startView({ backendHost });
    try {
      assert.equal(view.backendHost, backendHost);
      assert.equal(typeof backendHost.context.get('viewStatus'), 'function');
      await view.dispose();
      assert.equal(backendHost.context.get('viewStatus', false), undefined);
      const borrowed = backendHost.transport.connect();
      assert.equal(borrowed.connected, true);
      borrowed.close();
    } finally {
      await backendHost.dispose();
    }
  });

  it('can hand the backend binding to Engine without creating a second frontend Host', async () => {
    const view = await startView({
      frontend: false,
    });
    try {
      assert.equal(view.frontendHost, undefined);
      assert.equal(view.hostBinding.backend, view.backendHost);
      assert.equal(view.hostBinding.frontendAssembly.root.program, '@forgeax/view/frontend-root');
      assert.deepEqual(view.hostBinding.frontendModule, { specifier: '@forgeax/view/frontend-root' });
      assert.deepEqual(view.backendHost.assembly.current.root, view.hostBinding.frontendAssembly.root);
    } finally {
      await view.dispose();
    }
  });
});

describe('Frontend status transport', () => {
  function frontendContext(transport) {
    const services = {};
    const effects = [];
    return {
      services,
      effects,
      context: {
        provide(name, value) {
          services[name] = value;
        },
        get(name) {
          return name === 'hostTransport' ? transport : undefined;
        },
        effect(factory) {
          effects.push(factory());
        },
      },
    };
  }

  it('keeps a newer event over a delayed initial snapshot and maps unavailable state', async () => {
    let resolveInitial;
    let disconnect;
    const subscriptions = new Map();
    const transport = {
      subscribe(topic, listener) {
        subscriptions.set(topic, listener);
        return () => subscriptions.delete(topic);
      },
      request(service) {
        assert.equal(service, VIEW_STATUS_SERVICE);
        return new Promise((resolve) => {
          resolveInitial = resolve;
        });
      },
      onDisconnect(listener) {
        disconnect = listener;
        return () => {
          disconnect = undefined;
        };
      },
    };
    const mounted = frontendContext(transport);
    await viewDisplayFrontendPlugin.apply(mounted.context);
    subscriptions.get(VIEW_STATUS_TOPIC)({
      status: 'running',
      binding: { root: '/project', runId: 'run-1' },
    });
    resolveInitial({ status: 'idle' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(mounted.services.viewDisplayStatus.snapshot().status, 'running');
    mounted.services.viewDisplayStatus.update({ status: 'unavailable' });
    assert.equal(mounted.services.viewDisplayStatus.renderStatus(), 'View unavailable');
    disconnect?.({ message: 'transport closed' });
    assert.match(mounted.services.viewDisplayStatus.renderStatus(), /View connection error/);
    await mounted.effects[0]();
  });

  it('aborts a pending initial status request before waiting during dispose', async () => {
    let aborted = 0;
    const transport = {
      subscribe() {
        return () => {};
      },
      request(_service, _payload, { signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted += 1;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
      },
      onDisconnect() {
        return () => {};
      },
    };
    const mounted = frontendContext(transport);
    await viewDisplayFrontendPlugin.apply(mounted.context);
    await mounted.effects[0]();
    assert.equal(aborted, 1);
  });
});
