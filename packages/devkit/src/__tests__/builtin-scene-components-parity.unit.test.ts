// @perf-budget-skip: generated-table freshness subprocess loads every built Engine package entry.
import { spawnSync } from 'node:child_process';
import { BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS } from '@forgeax/engine-import';
import { describe, expect, it } from 'vitest';

describe('BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS parity', () => {
  it('pre-registers every exported built-in Engine ECS component with exact field schemas', {
    timeout: 60_000,
  }, () => {
    const run = spawnSync(process.execPath, ['scripts/builtin-scene-components.mjs', '--check'], {
      cwd: new URL('../../../import', import.meta.url),
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);
    expect(BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS.length).toBeGreaterThanOrEqual(100);
  });
});
