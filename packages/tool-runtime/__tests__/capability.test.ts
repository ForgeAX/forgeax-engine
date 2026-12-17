import { describe, expect, it } from 'vitest';
import { createToolRuntime, defineTool, defineToolCapability } from '../src/index.js';

const answerCapability = defineToolCapability<{ readonly value: number }>('fixture.answer');

describe('tool capability contract', () => {
  it('resolves a typed capability only through the execution context', async () => {
    const answer = { value: 42 };
    const contribution = defineTool(
      {
        id: 'fixture.capability',
        title: 'Capability fixture',
        summary: 'Consumes one host capability.',
        realm: 'host',
        argsSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        resultSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        evidence: [],
      },
      (_value, context) => {
        const resolved = context.require(answerCapability);
        return resolved.ok ? resolved.value.value : resolved;
      },
    );

    const terminal = await createToolRuntime([contribution]).run(contribution, null, {
      capabilityResolver: () => ({ ok: true as const, value: answer }),
    }).terminal;
    expect(terminal).toMatchObject({ outcome: 'succeeded', result: 42 });
  });

  it('returns a closed failure when a capability is not registered', async () => {
    const contribution = defineTool(
      {
        id: 'fixture.missing-capability',
        title: 'Missing capability fixture',
        summary: 'Requests an unavailable host capability.',
        realm: 'host',
        argsSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        resultSchema: { parse: (value: unknown) => ({ ok: true as const, value }) },
        evidence: [],
      },
      (_value, context) => context.require(answerCapability),
    );

    const terminal = await createToolRuntime([contribution]).run(contribution, null).terminal;
    expect(terminal).toMatchObject({
      outcome: 'failed',
      failure: {
        code: 'tool-capability-unavailable',
        detail: { capability: 'fixture.answer', realm: 'host' },
      },
    });
  });
});
