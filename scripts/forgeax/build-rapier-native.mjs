import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dimension = process.argv[2];
if (dimension !== '3d')
  throw new Error('Expected Rapier dimension: 3d (2D physics retired in D45)');
const result = spawnSync(
  process.execPath,
  [
    fileURLToPath(
      new URL('../../packages/physics-rapier3d/scripts/build-wasm.mjs', import.meta.url),
    ),
    ['--verify', '--key'].find((mode) => process.argv.includes(mode)) ?? '--ensure',
  ],
  { stdio: 'inherit' },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
