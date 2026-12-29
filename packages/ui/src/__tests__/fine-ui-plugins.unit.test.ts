// @vitest-environment node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context, readPluginDescriptor } from '@forgeax/engine-plugin/core';
import { describe, expect, it } from 'vitest';
import { uiCorePlugin } from '../core.js';
import { uiDomPlugin } from '../dom.js';
import { uiInspectionPlugin } from '../inspection-plugin.js';
import { uiLocalizationPlugin } from '../localization/index.js';

const DIST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../dist');

function collectLocalClosure(entryFile: string): string {
  const seen = new Set<string>();
  const queue = [resolve(DIST_DIR, entryFile)];
  let combined = '';
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    combined += `\n${source}`;
    for (const match of source.matchAll(/from\s+["'](\.[^"']+\.mjs)["']/g)) {
      if (match[1]) queue.push(resolve(dirname(file), match[1]));
    }
  }
  return combined;
}

describe('fine-grained UI sub-plugins', () => {
  it('exposes valid PluginDescriptor metadata, capabilities, and fallback groups', () => {
    expect(readPluginDescriptor(uiCorePlugin)).toMatchObject({
      id: 'forgeax.ui.core',
      realm: 'shared',
      origin: 'engine',
    });
    expect(readPluginDescriptor(uiDomPlugin)).toMatchObject({
      id: 'forgeax.ui.dom',
      realm: 'host',
      capabilities: ['dom'],
      fallbackGroup: 'ui-backend',
      origin: 'engine',
    });
    expect(readPluginDescriptor(uiLocalizationPlugin)).toMatchObject({
      id: 'forgeax.ui.localization',
      realm: 'shared',
      origin: 'engine',
    });
    expect(readPluginDescriptor(uiInspectionPlugin)).toMatchObject({
      id: 'forgeax.ui.inspection',
      realm: 'host',
      capabilities: ['dom'],
      origin: 'engine',
    });
  });

  it('activates UI sub-plugins independently in Cordis', async () => {
    const ctx = new Context();
    const coreFiber = await ctx.plugin(uiCorePlugin);
    expect(typeof ctx.get('uiLoader')?.createLoader).toBe('function');

    const domFiber = await ctx.plugin(uiDomPlugin);
    expect(typeof ctx.get('uiBackend')?.mount).toBe('function');

    const locFiber = await ctx.plugin(uiLocalizationPlugin);
    expect(typeof ctx.get('uiLocalization')?.create).toBe('function');

    const inspFiber = await ctx.plugin(uiInspectionPlugin);
    expect(typeof ctx.get('uiInspection')?.inspect).toBe('function');

    await inspFiber.dispose();
    await locFiber.dispose();
    await domFiber.dispose();
    await coreFiber.dispose();
  });

  it('isolates dist/core.mjs from sibling UI sub-plugins and DOM/i18n/parser dependencies', () => {
    const closure = collectLocalClosure('core.mjs');
    for (const forbidden of [
      'forgeax.ui.dom',
      'forgeax.ui.localization',
      'forgeax.ui.inspection',
      'uiDomPlugin',
      'uiLocalizationPlugin',
      'uiInspectionPlugin',
    ]) {
      expect(closure).not.toContain(forbidden);
    }
    expect(closure).not.toMatch(/from\s+["'](?:css-tree|parse5|i18next)(?:\/[^"']*)?["']/);
  });
});
