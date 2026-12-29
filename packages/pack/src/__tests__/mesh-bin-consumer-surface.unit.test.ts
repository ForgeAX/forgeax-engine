import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const encoderSource = readFileSync(
  new URL('../../../geometry/src/mesh-data.ts', import.meta.url),
  'utf8',
);
const decoderSource = readFileSync(
  new URL('../../../geometry/src/assets/unpack-mesh-bin.ts', import.meta.url),
  'utf8',
);
const packProducerSource = readFileSync(
  new URL('../mesh-bin-contract.ts', import.meta.url),
  'utf8',
);

describe('mesh-bin consumer owner surface', () => {
  it('routes geometry through the zero-dep types contract while pack keeps its producer contract', () => {
    expect(encoderSource).toContain("from '@forgeax/engine-types/internal/mesh-bin-contract'");
    expect(decoderSource).toContain("from '@forgeax/engine-types/internal/mesh-bin-contract'");
    for (const source of [encoderSource, decoderSource]) {
      expect(source).not.toContain('@forgeax/engine-pack');
      expect(source).toContain('MESH_BIN_HEADER_BYTES');
      expect(source).not.toContain('const HEADER_V2_BYTES = 28');
    }
    expect(packProducerSource).toContain('export const MESH_BIN_HEADER_BYTES');
    expect(packProducerSource).toContain('export function writeMeshBinHeader');
    expect(packProducerSource).toContain('export function decodeMeshBinHeader');
  });
});
