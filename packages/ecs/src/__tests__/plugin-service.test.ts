import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Plugin } from '@forgeax/engine-plugin/core';
import { describe, expect, it } from 'vitest';
import { createWorldContext } from '../plugin-service';
import { World } from '../world';

const packageRoot = resolve(import.meta.dirname, '../..');

describe('world plugin service', () => {
  it('creates a Cordis context with the World owner and disposes service effects cleanly', async () => {
    const world = new World();
    let disposed = false;
    const probe: Plugin = {
      name: 'probe',
      inject: ['world'],
      apply(ctx) {
        expect(ctx.world).toBe(world);
        ctx.effect(() => () => {
          disposed = true;
        });
      },
    };
    const context = await createWorldContext(world, [probe]);

    expect(context).toBeDefined();
    expect(disposed).toBe(false);
    await context.fiber.dispose();
    expect(disposed).toBe(true);
  });

  it('emits dist/index.mjs importing only @forgeax/engine-plugin/core without tool or asset runtimes', async () => {
    const emitted = await readFile(resolve(packageRoot, 'dist/index.mjs'), 'utf8');
    expect(emitted).toContain('@forgeax/engine-plugin/core');
    expect(emitted).not.toMatch(/from ['"]@forgeax\/engine-plugin['"]/);
    expect(emitted).not.toContain('@forgeax/engine-tool-runtime');
    expect(emitted).not.toContain('@forgeax/engine-pack');
  });
});
