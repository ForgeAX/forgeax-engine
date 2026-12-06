import { describe, expect, it } from 'vitest';
import {
  createToolRuntime,
  defineTool,
  defineToolCapability,
} from '../src/index.js';

describe('lexical lease termination races', () => {
  it('cleans registered cleanups in reverse order and reports cleanup failures on terminal', async () => {
    const released: string[] = [];
    const tool = defineTool(
      {
        id: 'fixture.cleanup-order',
        title: 'Cleanup order fixture',
        summary: 'Verifies reverse-order cleanup and structured failure reporting.',
        realm: 'host',
        argsSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        resultSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        evidence: [],
      },
      (_value, context) => {
        for (const owner of ['context', 'port', 'page', 'canvas', 'fiber']) {
          context.addCleanup(() => {
            released.push(owner);
          });
        }
        return { ok: true as const, value: 'ready' };
      },
    );
    const terminal = await createToolRuntime([tool]).run(tool, null).terminal;
    expect(terminal.outcome).toBe('succeeded');
    expect(released).toEqual(['fiber', 'canvas', 'page', 'port', 'context']);

    const failing = defineTool(
      {
        id: 'fixture.cleanup-fail',
        title: 'Cleanup failure fixture',
        summary: 'Reports cleanup failure as tool-cleanup-failed.',
        realm: 'host',
        argsSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        resultSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        evidence: [],
      },
      (_value, context) => {
        context.addCleanup(() => {
          throw new Error('page already closed');
        });
        return { ok: true as const, value: 'ready' };
      },
    );
    const failedTerminal = await createToolRuntime([failing]).run(failing, null).terminal;
    expect(failedTerminal).toMatchObject({
      outcome: 'failed',
      failure: {
        code: 'tool-cleanup-failed',
        detail: { message: expect.stringContaining('page already closed') },
      },
    });
  });

  it('does not resolve a capability after the ToolRun terminal lease', async () => {
    const capability = defineToolCapability<{ readonly active: boolean }>('fixture.lease');
    let resolveCapability: (() => unknown) | undefined;
    const tool = defineTool(
      {
        id: 'fixture.lease-race',
        title: 'Lease race fixture',
        summary: 'Observes capability invalidation after terminal.',
        realm: 'host',
        argsSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        resultSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        evidence: [],
      },
      (_value, context) => {
        resolveCapability = () => context.require(capability);
        return { ok: true as const, value: 'ready' };
      },
    );
    const terminal = await createToolRuntime([tool]).run(tool, null, {
      capabilityResolver: () => ({ ok: true as const, value: { active: true } }),
    }).terminal;
    expect(terminal.outcome).toBe('succeeded');
    expect(resolveCapability?.()).toMatchObject({
      ok: false,
      error: { code: 'tool-run-terminal' },
    });
  });
});
