import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nightlyDawnSmokeLanes, nightlyPartitionsByFile } from './dawn-gate-roster.mjs';
import { runBrowserCommand } from './run-browser-gate-with-retry.mjs';
import { dawnGroupEnvironment, dawnVitestArgs } from './run-dawn-gate.mjs';
import { validateDawnFileReport, validateDawnPartitionReport } from './run-dawn-partitions.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const index = process.argv[2];
if (!/^[0-3]$/.test(index ?? '')) throw new Error('Expected a nightly smoke lane 0 through 3');
const temporary = mkdtempSync(join(tmpdir(), 'nightly-dawn-smoke-'));
try {
  for (const group of nightlyDawnSmokeLanes[Number(index)]) {
    const env = dawnGroupEnvironment(
      group,
      {
        ...process.env,
        FORGEAX_CI_CORE_VALIDATION: '0',
        FORGEAX_DAWN_LIGHTWEIGHT: '0',
        FORGEAX_DAWN_ISOLATED: '1',
      },
      1,
    );
    const args = dawnVitestArgs(group);
    const report = join(temporary, 'cases.json');
    args.push('--reporter=default', '--reporter=json', '--outputFile', report);
    if (group.partition) args.push('--testNamePattern', group.partition.pattern);
    const result = await runBrowserCommand([process.execPath, ...args], {
      cwd: root,
      env,
      gpuLease: true,
      label: group.id,
    });
    if (result.status !== 0) throw new Error(`${group.id} failed: ${result.failure}`);
    const evidence = JSON.parse(readFileSync(report, 'utf8'));
    validateDawnFileReport(evidence, group.files, root, Boolean(group.partition));
    if (group.partition)
      validateDawnPartitionReport(
        evidence,
        nightlyPartitionsByFile.get(group.files[0]),
        group.partition,
        new Set(),
      );
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
