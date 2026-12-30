import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PIPELINE_ASSETS_DIR = resolve(
  fileURLToPath(new URL('../kernel/pipeline-assets', import.meta.url)),
);

function collectWgslFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectWgslFiles(full));
    } else if (entry.endsWith('.wgsl')) {
      out.push(full);
    }
  }
  return out;
}

describe('wgpu implicit bind-group layout compatibility for binding_array shaders', () => {
  it('never mixes var<uniform> and binding_array in the same @group', () => {
    const violations: string[] = [];
    const declRe = /@group\((\d+)\)\s*@binding\(\d+\)\s*var(?:<([^>]+)>)?\s+\w+\s*:\s*([^;]+);/g;

    for (const file of collectWgslFiles(PIPELINE_ASSETS_DIR)) {
      const src = readFileSync(file, 'utf8');
      if (!src.includes('binding_array')) continue;
      const groups = new Map<string, { uniform: boolean; bindingArray: boolean }>();
      for (const m of src.matchAll(declRe)) {
        const group = m[1] ?? '';
        const addrSpace = (m[2] ?? '').trim();
        const typeExpr = (m[3] ?? '').trim();
        const entry = groups.get(group) ?? { uniform: false, bindingArray: false };
        if (addrSpace === 'uniform') entry.uniform = true;
        if (typeExpr.startsWith('binding_array<')) entry.bindingArray = true;
        groups.set(group, entry);
      }
      for (const [group, state] of groups) {
        if (state.uniform && state.bindingArray) {
          violations.push(`${relative(PIPELINE_ASSETS_DIR, file)}:@group(${group})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
