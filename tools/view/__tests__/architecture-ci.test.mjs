import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { runInNewContext } from 'node:vm';

it('GPU game probes retain the Engine browser lane unrounded adapter limits', () => {
  for (const name of [
    'verify-game3d-workspace',
    'verify-page-plugin-lifecycle',
    'verify-workspace-experience',
    'verify-engine-plugin-boundary',
    'verify-runtime-content-engine',
  ]) {
    const source = readFileSync(new URL(`../scripts/${name}.mjs`, import.meta.url), 'utf8');
    if (name === 'verify-game3d-workspace') {
      assert.match(source, /const browserLaunch = JSON\.parse\(await readFile\(join\(checkout, 'scripts\/ci\/browser-launch\.json'\), 'utf8'\)\)/);
      const options = source.match(/browser = await chromium\.launch\((\{[\s\S]*?\n  \})\);/)?.[1];
      assert.ok(options, 'the actual game launch must expose its inherited options');
      const policy = [
        '--disable-dawn-features=disallow_unsafe_apis,tiered_adapter_limits',
        '--disable-gpu-watchdog',
        '--future-engine-launch-policy',
      ];
      const launch = runInNewContext(`(${options})`, {
        browserLaunch: { args: policy }, process: { env: {} },
      });
      for (const flag of policy) assert.ok(launch.args.includes(flag), flag);
      assert.ok(launch.args.includes('--use-angle=swiftshader'));
      assert.equal(launch.chromiumSandbox, true);
      continue;
    }
    assert.ok(
      source.includes('--disable-dawn-features=disallow_unsafe_apis,tiered_adapter_limits'),
      name,
    );
  }
});
