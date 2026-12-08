import { describe, expect, it } from 'vitest';
import {
  createToolCommandRegistry,
  defineCommand,
  ToolCommandError,
  type ToolContribution,
} from '../src/index.js';

const schema = { parse: (value: unknown) => ({ ok: true as const, value }) };

function command(path: readonly string[], value: string): ToolContribution {
  return defineCommand(
    {
      path,
      title: value,
      summary: `${value} summary`,
      realm: 'build',
      argsSchema: schema,
      resultSchema: schema,
      evidence: [],
    },
    async () => value,
  );
}

describe('ToolCommandRegistry', () => {
  it('projects immediate help and an explicit recursive tree from one registry', async () => {
    const registry = createToolCommandRegistry([
      command(['project', 'check'], 'check'),
      command(['project', 'plugin', 'list'], 'list'),
    ]);

    expect(registry.help().nodes).toEqual([
      { name: 'project', path: 'project', summary: 'check summary' },
    ]);
    expect(registry.help('project').nodes).toEqual([
      { name: 'check', path: 'project check', summary: 'check summary' },
      { name: 'plugin', path: 'project plugin', summary: 'list summary' },
    ]);
    expect(registry.help('project', true).nodes.find((node) => node.name === 'plugin')).toMatchObject({
      children: [
        { name: 'list', path: 'project plugin list', summary: 'list summary' },
      ],
    });

    const run = registry.run('project check', {});
    expect(run).toBeDefined();
    await expect(run?.terminal).resolves.toMatchObject({ outcome: 'succeeded', result: 'check' });
  });

  it('rejects duplicate and leaf/group collisions during assembly', () => {
    expect(() =>
      createToolCommandRegistry([command(['project', 'check'], 'a'), command(['project', 'check'], 'b')]),
    ).toThrowError(ToolCommandError);
    expect(() =>
      createToolCommandRegistry([command(['project'], 'a'), command(['project', 'check'], 'b')]),
    ).toThrowError(ToolCommandError);
  });

  it('retains registration identity and finds the nearest group for recovery', () => {
    const last = command(['tool', 'z'], 'Z');
    const first = command(['tool', 'a', 'read'], 'A');
    const registry = createToolCommandRegistry([last, first]);
    expect(registry.contributions).toEqual([first, last]);
    expect(registry.describe('tool a read')).toBe(first.descriptor);
    expect(registry.list()[0]?.summary).toBe('A summary');
    expect(() => registry.help('tool a read missing')).toThrowError(
      expect.objectContaining({ detail: { parent: 'tool a', candidates: ['read'] } }),
    );
    expect(() => createToolCommandRegistry([first, command(['tool', 'a'], 'group')])).toThrowError(
      expect.objectContaining({ code: 'tool-command-conflict', path: 'tool a' }),
    );
  });

  it('reports an unknown path without mutating the registry', () => {
    const registry = createToolCommandRegistry([command(['project', 'check'], 'check')]);
    expect(() => registry.help('project missing')).toThrowError(/tool-command-not-found/);
    expect(registry.get('project check')).toBeDefined();
    expect(registry.get('project missing')).toBeUndefined();
  });
});
