import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { it } from 'vitest';
import { required } from '../../../ui-blitz/src/__tests__/fixture.js';
import type { UiWasmHost } from '../../../ui-blitz/src/index.js';
import { verifyGpuUiParity } from './gpu-ui-parity.fixture.js';

it('matches real Blitz GPU raster with all CPU and independent filter pixel oracles on Dawn', async () => {
  const bytes = await readFile(new URL('../../../ui-blitz/pkg/ui_blitz_bg.wasm', import.meta.url));
  const font = await readFile(
    new URL(
      '../../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf',
      import.meta.url,
    ),
  );
  const wasm: UiWasmHost = {
    readWasm: async () => bytes,
    instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
  };
  const device = await required(await navigator.gpu.requestAdapter()).requestDevice();
  const directory = 'artifacts/gpu-ui-parity/dawn';
  await mkdir(directory, { recursive: true });
  const results = await verifyGpuUiParity({
    device,
    createReplacementDevice: async () =>
      await required(await navigator.gpu.requestAdapter()).requestDevice(),
    wasm,
    font,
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
