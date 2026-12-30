import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import {
  formatWorkspaceCommandError,
  isIgnorableWorkspaceCommandError,
  reportWorkspaceCommandError,
  subscribeWorkspaceCommandErrors,
} from '@forgeax/view-workspace-core/command-error';
import {
  VIEW_WORKSPACE_TAB_ID,
  ViewWorkspaceError,
  cloneWorkspaceValue,
} from '@forgeax/view-workspace-core/contract';
import { formatPackSourceDiagnostic } from '@forgeax/view-workspace-core/preparation-diagnostic';
import { normalizePreviewFailure } from '@forgeax/view-workspace-core/preview-facts';
import { formatPlayFailureAlert } from '@forgeax/view-workspace-core/renderer-health';

describe('workspace command error reporting', { concurrency: false }, () => {
  test('reports a synchronous transport failure through the same rejected request', async () => {
    const failure = new Error('synchronous transport failure');
    const reports = [];
    const remove = subscribeWorkspaceCommandErrors(error => reports.push(error));
    try {
      const client = createViewWorkspaceClient({ clientId: 'test', transport: { request() { throw failure; } } });
      await assert.rejects(client.call('scene.pick', { targetId: 'scene', targetGeneration: 1, x: 1, y: 1 }), error => error === failure);
      assert.deepEqual(reports, [failure]);
    } finally { remove(); }
  });

  test('formatWorkspaceCommandError surfaces the real nested diagnostic, not executor-threw wrapping', () => {
    const formatted = formatWorkspaceCommandError(
      new ViewWorkspaceError(
        'view-workspace-browser-failure',
        'the contribution executor to return a result',
        'workspace asset is required',
        {
          failure: {
            code: 'tool-domain-failed',
            expected: 'the contribution executor to return a result',
            hint: 'engine-workspace-browser-failure: workspace asset is required',
            detail: { code: 'executor-threw' },
          },
        },
      ),
    );
    assert.equal(formatted.code, 'view-workspace-browser-failure');
    assert.equal(formatted.description, 'workspace asset is required');
    assert.equal(formatted.hint, undefined);
    assert.match(formatted.detailsText ?? '', /executor-threw/);
    assert.match(formatted.detailsText ?? '', /workspace asset is required/);
    assert.match(formatted.detailsText ?? '', /the contribution executor to return a result/);
  });

  test('formatWorkspaceCommandError keeps contract expected when it is the real diagnostic', () => {
    const formatted = formatWorkspaceCommandError(
      new ViewWorkspaceError(
        'view-workspace-invalid-args',
        'guid to be a non-empty string',
        'Provide a non-empty guid.',
        { field: 'guid' },
      ),
    );
    assert.equal(formatted.description, 'guid to be a non-empty string');
    assert.equal(formatted.hint, 'Provide a non-empty guid.');
    assert.match(formatted.detailsText ?? '', /guid/);
  });

  test('isIgnorableWorkspaceCommandError skips aborts', () => {
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    assert.equal(isIgnorableWorkspaceCommandError(abort), true);
    assert.equal(isIgnorableWorkspaceCommandError(new Error('x'), { signal: { aborted: true } }), true);
    assert.equal(
      isIgnorableWorkspaceCommandError(
        new ViewWorkspaceError('view-workspace-browser-failure', 'x', 'y'),
      ),
      false,
    );
  });

  test('ViewWorkspaceClient.call reports non-abort failures to subscribers', async () => {
    const reported = [];
    const unsubscribe = subscribeWorkspaceCommandErrors((error, context) => {
      reported.push({ error, context });
    });
    const client = createViewWorkspaceClient({
      transport: {
        request() {
          return Promise.reject(
            new ViewWorkspaceError(
              'view-workspace-browser-failure',
              'the contribution executor to return a result',
              'workspace asset is required',
            ),
          );
        },
      },
      clientId: 'test-client',
      token: 'test-token',
    });
    try {
      await assert.rejects(
        () => client.openAsset('scene-guid', { projectId: 'project:/fixture', tabId: VIEW_WORKSPACE_TAB_ID }),
        (error) =>
          error instanceof ViewWorkspaceError
          && error.code === 'view-workspace-browser-failure'
          && error.message.includes('workspace asset is required')
          && !error.message.includes('the contribution executor to return a result'),
      );
      assert.equal(reported.length, 1);
      assert.equal(reported[0].context.operation, 'asset.open');
      assert.equal(reported[0].error.code, 'view-workspace-browser-failure');
      assert.equal(reported[0].error.hint, 'workspace asset is required');
    } finally {
      unsubscribe();
    }
  });

  test('ViewWorkspaceClient.capture can keep a background failure out of the command notices', async () => {
    const reported = [];
    const unsubscribe = subscribeWorkspaceCommandErrors((error, context) => {
      reported.push({ error, context });
    });
    const client = createViewWorkspaceClient({
      transport: {
        request() {
          return Promise.reject(
            new ViewWorkspaceError(
              'view-workspace-target-busy',
              'Engine workspace preview capture is busy',
              'Engine workspace preview capture is busy',
            ),
          );
        },
      },
      clientId: 'test-client',
      token: 'test-token',
    });
    try {
      await assert.rejects(
        () => client.capture({
          targetId: 'play-target',
          targetGeneration: 3,
          reportError: false,
        }),
        (error) => error instanceof ViewWorkspaceError && error.code === 'view-workspace-target-busy',
      );
      assert.equal(reported.length, 0);
    } finally {
      unsubscribe();
    }
  });

  test('ViewWorkspaceClient.call does not report aborted requests', async () => {
    const reported = [];
    const unsubscribe = subscribeWorkspaceCommandErrors((error, context) => {
      reported.push({ error, context });
    });
    const controller = new AbortController();
    controller.abort();
    const client = createViewWorkspaceClient({
      transport: {
        request() {
          const error = new Error('aborted');
          error.name = 'AbortError';
          return Promise.reject(error);
        },
      },
      clientId: 'test-client',
      token: 'test-token',
    });
    try {
      await assert.rejects(
        () => client.getState({ signal: controller.signal }),
        (error) => error?.name === 'AbortError',
      );
      assert.equal(reported.length, 0);
    } finally {
      unsubscribe();
    }
  });

  test('decodeWorkspaceTransportError does not invent a retry hint', async () => {
    const client = createViewWorkspaceClient({
      transport: {
        request() {
          return Promise.reject(Object.assign(new Error('catalog enumerate failed: missing DDC'), {
            name: 'HostAssemblyError',
            code: 'view-workspace-browser-failure',
          }));
        },
      },
      clientId: 'test-client',
      token: 'test-token',
    });
    await assert.rejects(
      () => client.openAsset('scene-guid', { projectId: 'project:/fixture', tabId: VIEW_WORKSPACE_TAB_ID }),
      (error) =>
        error instanceof ViewWorkspaceError
        && error.hint === 'catalog enumerate failed: missing DDC'
        && error.expected === 'catalog enumerate failed: missing DDC'
        && !String(error.hint).includes('Inspect the resident'),
    );
  });

  test('reportWorkspaceCommandError ignores presenter throws', () => {
    const unsubscribe = subscribeWorkspaceCommandErrors(() => {
      throw new Error('presenter failed');
    });
    try {
      assert.doesNotThrow(() => {
        reportWorkspaceCommandError(new ViewWorkspaceError('view-workspace-invalid-args', 'x', 'y'), {
          operation: 'tabs.get',
        });
      });
    } finally {
      unsubscribe();
    }
  });
});

 test('superseded selection is ignored while genuine cancellation failures remain visible',()=>{
  assert.equal(isIgnorableWorkspaceCommandError({code:'view-workspace-selection-superseded'}),true);
  assert.equal(isIgnorableWorkspaceCommandError({code:'view-workspace-provider-failed',detail:{code:'tool-run-cancelled'}}),false);
 });

describe('P1-01 cause and rootCause preservation across View boundaries', () => {
  test('cloneWorkspaceValue preserves Error instances, non-enumerable message/stack, nested cause/rootCause, and cycles', () => {
    const root = new Error('dispersion is not allowed at material root');
    Object.assign(root, { code: 'material-authoring-field-forbidden', hint: "use ['values', 'dispersion']" });
    const outer = new Error('produce failed', { cause: root });
    Object.assign(outer, { code: 'produce-failed', rootCause: root, detail: { stage: 'produce' } });
    const cyclic = { err: outer };
    cyclic.self = cyclic;

    const cloned = cloneWorkspaceValue(cyclic);
    assert.equal(cloned.self, '[Circular]');
    assert.equal(cloned.err.code, 'produce-failed');
    assert.equal(cloned.err.message, 'produce failed');
    assert.equal(typeof cloned.err.stack, 'string');
    assert.equal(cloned.err.cause.code, 'material-authoring-field-forbidden');
    assert.equal(cloned.err.cause.message, 'dispersion is not allowed at material root');
    assert.equal(cloned.err.rootCause.hint, "use ['values', 'dispersion']");
  });

  test('diagnostic extractors recursively surface deepest actionable cause past generic wrappers', () => {
    const deep = {
      code: 'spawn-data-unknown-field',
      message: "'coverageBias' is not a schema field of 'VolumetricCloudLayer'",
      hint: 'Move coverageBias to CloudMaterialInstanceAsset.',
      detail: { filePath: '/proj/assets/scene-owner.pack.ts', line: 144, column: 7 },
    };
    const wrapped = {
      code: 'view-workspace-provider-failed',
      message: 'the root and all required startup descendants to become ACTIVE',
      cause: {
        code: 'engine-workspace-browser-failure',
        detail: {
          stage: 'produce',
          cause: deep,
        },
      },
    };

    const prep = formatPackSourceDiagnostic(wrapped, '/proj');
    assert.equal(prep?.code, 'spawn-data-unknown-field');
    assert.equal(prep?.location, 'assets/scene-owner.pack.ts:144:7');
    assert.match(prep?.message ?? '', /coverageBias/);
    assert.match(prep?.hint ?? '', /CloudMaterialInstanceAsset/);

    const preview = normalizePreviewFailure(wrapped);
    assert.equal(preview?.code, 'spawn-data-unknown-field');
    assert.match(preview?.hint ?? '', /coverageBias/);

    const alert = formatPlayFailureAlert(wrapped);
    assert.equal(alert.code, 'spawn-data-unknown-field');
    assert.match(alert.reason, /coverageBias/);
    assert.match(alert.hint ?? '', /CloudMaterialInstanceAsset/);

    const command = formatWorkspaceCommandError({ code: 'tool-domain-failed', rootCause: deep });
    assert.equal(command.code, 'spawn-data-unknown-field');
    assert.match(command.detailsText ?? '', /coverageBias/);
  });

  test('R6-1 P1-01 surfaces deepest user exception and source location past plugin wrapper errors', () => {
    const userError = new Error('R6A_INJECTED_PLAY_FAILURE: simulated startup boom');
    userError.stack = [
      'Error: R6A_INJECTED_PLAY_FAILURE: simulated startup boom',
      '    at http://127.0.0.1:52302/assets/game.ts:18:8',
      '    at http://127.0.0.1:52302/@vite/client:100:2',
    ].join('\n');
    const wrapped = {
      code: 'view-workspace-provider-failed',
      expected: 'the root and all required startup descendants to become ACTIVE',
      hint: 'inspect native dependencies and domain residuals, repair the owner, then start a new session',
      detail: {
        cause: {
          code: 'plugin-module-invalid',
          hint: 'repair the referenced module and rebuild',
          detail: {
            cause: userError,
          },
        },
      },
    };

    const command = formatWorkspaceCommandError(wrapped);
    assert.equal(command.code, 'plugin-module-invalid');
    assert.match(command.description ?? '', /R6A_INJECTED_PLAY_FAILURE/);
    assert.match(command.description ?? '', /assets\/game\.ts:18:8/);
    assert.match(command.hint ?? '', /repair the referenced module and rebuild/);

    const alert = formatPlayFailureAlert(wrapped);
    assert.equal(alert.code, 'plugin-module-invalid');
    assert.match(alert.reason, /R6A_INJECTED_PLAY_FAILURE/);
    assert.match(alert.reason, /assets\/game\.ts:18:8/);
    assert.match(alert.hint ?? '', /repair the referenced module and rebuild/);

    const startupWrapped = {
      code: 'plugin-startup-failed',
      hint: 'inspect startup diagnostics',
      detail: { cause: { code: 'plugin-effect-failed', hint: 'check effect cleanup', detail: { cause: userError } } },
    };
    const startupCommand = formatWorkspaceCommandError(startupWrapped);
    assert.match(startupCommand.description ?? '', /R6A_INJECTED_PLAY_FAILURE/);
    assert.match(startupCommand.description ?? '', /assets\/game\.ts:18:8/);
    const startupAlert = formatPlayFailureAlert(startupWrapped);
    assert.match(startupAlert.reason, /R6A_INJECTED_PLAY_FAILURE/);
    assert.match(startupAlert.reason, /assets\/game\.ts:18:8/);

    // Real R6-A wire shape: plugin-module-invalid carries a stub `cause` AND the real user error in `detail.cause` with `?forgeax-program-session=...`.
    const realWireLeaf = {
      name: 'Error',
      message: 'R6A_INJECTED_PLAY_FAILURE: simulated startup boom',
      stack: 'Error: R6A_INJECTED_PLAY_FAILURE: simulated startup boom\n    at http://127.0.0.1:47389/@fs/proj/vc-ue5/assets/game.ts?forgeax-program-session=99b4:18:8',
    };
    const realWirePluginErr = {
      name: 'Error',
      message: 'Root PluginAsset mount failed: plugin-module-invalid',
      code: 'plugin-module-invalid',
      expected: 'a loadable native Cordis export',
      hint: 'repair the referenced module and rebuild',
      detail: { cause: realWireLeaf },
      cause: {
        code: 'plugin-module-invalid',
        expected: 'a loadable native Cordis export',
        hint: 'repair the referenced module and rebuild',
      },
    };
    const realWire = {
      code: 'view-workspace-provider-failed',
      expected: 'the root and all required startup descendants to become ACTIVE',
      detail: {
        cause: {
          code: 'plugin-startup-failed',
          expected: 'the root and all required startup descendants to become ACTIVE',
          hint: 'inspect native dependencies and domain residuals, repair the owner, then start a new session',
          detail: { guid: 'forgeax:project-root', reason: 'failed', cleanup: 'completed', cause: realWirePluginErr },
          cause: realWirePluginErr,
        },
      },
    };
    const realAlert = formatPlayFailureAlert(realWire);
    assert.equal(realAlert.code, 'plugin-module-invalid');
    assert.match(realAlert.reason, /R6A_INJECTED_PLAY_FAILURE: simulated startup boom/);
    assert.match(realAlert.reason, /assets\/game\.ts:18:8/);
    assert.match(realAlert.hint ?? '', /repair the referenced module and rebuild/);

    const realCommand = formatWorkspaceCommandError(realWire);
    assert.equal(realCommand.code, 'plugin-module-invalid');
    assert.match(realCommand.description ?? '', /R6A_INJECTED_PLAY_FAILURE: simulated startup boom/);
    assert.match(realCommand.description ?? '', /assets\/game\.ts:18:8/);
  });
});
