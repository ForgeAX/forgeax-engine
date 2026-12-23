// Node dev-mode wrapper for Sponza Blitz HUD (loads system font + WASM fallback).
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { createSponzaHud } from './native-sponza-hud.mjs';

const wasmUrl = new URL(
  './pkg/ui_blitz_bg.wasm',
  import.meta.resolve('@forgeax/engine-ui-blitz/package.json'),
);
let cachedWasmBytes;
const wasm = {
  readWasm: () => {
    cachedWasmBytes ??= readFile(wasmUrl);
    return cachedWasmBytes;
  },
  async instantiate(imports) {
    return WebAssembly.instantiate(await wasm.readWasm(), imports);
  },
};

async function loadSystemUiFont() {
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env.SystemRoot ?? 'C:/Windows', 'Fonts', 'segoeui.ttf'),
          join(process.env.SystemRoot ?? 'C:/Windows', 'Fonts', 'arial.ttf'),
        ]
      : process.platform === 'darwin'
        ? [
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/System/Library/Fonts/SFNS.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
            '/Library/Fonts/Arial.ttf',
          ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
            '/usr/share/fonts/TTF/DejaVuSans.ttf',
          ];
  for (const path of candidates) {
    try {
      await access(path);
      return await readFile(path);
    } catch {
      // Try next system font candidate
    }
  }
  throw new Error(`No system UI font found among: ${candidates.join(', ')}`);
}

export async function createNativeSponzaKernelUi(facts, enqueue, onError, startup = false) {
  const font = await loadSystemUiFont();
  return createSponzaHud({ facts, enqueue, font, wasm, onError, startup });
}
