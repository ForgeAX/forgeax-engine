/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Context, type Plugin } from '../core.js';

const packageRoot = resolve(import.meta.dirname, '../..');

describe('@forgeax/engine-plugin/core isolation', () => {
  it('supports normal service setup and teardown without tool or asset-program imports', async () => {
    const events: string[] = [];
    const servicePlugin: Plugin = {
      name: 'demo-service',
      apply(ctx) {
        events.push('setup');
        ctx.effect(() => {
          events.push('effect-start');
          return () => {
            events.push('effect-dispose');
          };
        });
      },
    };
    const ctx = new Context();
    await ctx.plugin(servicePlugin);
    expect(events).toEqual(['setup', 'effect-start']);
    await ctx.fiber.dispose();
    expect(events).toEqual(['setup', 'effect-start', 'effect-dispose']);
  });

  it('emits dist/core.mjs free of tool-runtime, pack, and asset-program code', async () => {
    const emitted = await readFile(resolve(packageRoot, 'dist/core.mjs'), 'utf8');
    expect(emitted).not.toContain('@forgeax/engine-tool-runtime');
    expect(emitted).not.toContain('@forgeax/engine-pack');
    expect(emitted).not.toContain('mountPluginAsset');
    expect(emitted).not.toContain('registerTools');
    expect(emitted).not.toContain('createToolApiPlugin');
  });
});
