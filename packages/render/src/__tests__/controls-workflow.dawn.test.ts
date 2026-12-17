import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { it } from 'vitest';
import { controlsWorkflowRasterCase } from '../../../ui-blitz/src/__tests__/controls-workflow-gpu-fixture.js';
import { required } from '../../../ui-blitz/src/__tests__/fixture.js';
import type { UiWasmHost } from '../../../ui-blitz/src/index.js';
import { verifyGpuUiParity } from './gpu-ui-parity.fixture.js';

it('renders the composite inventory and settings workflow on Dawn', async () => {
  const bytes = await readFile(new URL('../../../ui-blitz/pkg/ui_blitz_bg.wasm', import.meta.url));
  const font = await readFile(
    new URL(
      '../../../devkit/node_modules/@fontsource-variable/noto-sans-sc/files/noto-sans-sc-latin-wght-normal.woff2',
      import.meta.url,
    ),
  );
  const wasm: UiWasmHost = {
    readWasm: async () => bytes,
    instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
  };
  const device = await required(await navigator.gpu.requestAdapter()).requestDevice();
  const directory = 'artifacts/ui-controls-workflow/dawn';
  await mkdir(directory, { recursive: true });
  const results = await verifyGpuUiParity({
    device,
    createReplacementDevice: async () =>
      await required(await navigator.gpu.requestAdapter()).requestDevice(),
    wasm,
    font,
    fontFamily: 'Inventory Fixture',
    cases: [controlsWorkflowRasterCase],
    createShaderModule: async (owner, code) => owner.createShaderModule({ code }),
    save: async (name, width, expected, actual) => {
      await Promise.all([
        writeFile(`${directory}/${name}.cpu.rgba`, expected),
        writeFile(`${directory}/${name}.gpu.rgba`, actual),
        writeFile(
          `${directory}/${name}.json`,
          JSON.stringify({ width, height: expected.length / width / 4 }),
        ),
      ]);
    },
  });
  await writeFile(`${directory}/result.json`, JSON.stringify(results, null, 2));
}, 60_000);
