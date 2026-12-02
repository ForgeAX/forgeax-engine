import { halfFloat } from '@forgeax/engine-math';
import type { CubeParserError } from '../errors.js';
import { cubeParserError } from '../errors.js';

export interface CubeLut {
  readonly size: 16 | 32 | 64;
  readonly domainMin: readonly [number, number, number];
  readonly domainMax: readonly [number, number, number];
  readonly values: Float32Array;
  readonly sourceKey: string;
}

export type CubeLutResult =
  | { readonly ok: true; readonly value: CubeLut }
  | { readonly ok: false; readonly error: CubeParserError };

const ALLOWED_SIZES = new Set([16, 32, 64]);

function parseTriple(tokens: readonly string[]): readonly [number, number, number] | undefined {
  if (tokens.length !== 3) return undefined;
  const r = Number(tokens[0]);
  const g = Number(tokens[1]);
  const b = Number(tokens[2]);
  return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? [r, g, b] : undefined;
}

export function parseCubeLut(source: string, sourceKey = '<inline .cube>'): CubeLutResult {
  const fail = (
    code: CubeParserError['code'],
    field: string,
    actual: unknown,
    lineNumber?: number,
  ): CubeLutResult => ({
    ok: false,
    error: cubeParserError(code, sourceKey, field, actual, lineNumber),
  });

  let size: number | undefined;
  let domainMin: readonly [number, number, number] | undefined;
  let domainMax: readonly [number, number, number] | undefined;
  const values: number[] = [];

  for (const [index, rawLine] of source.split(/\r?\n/).entries()) {
    const line = rawLine.replace(/#.*/, '').trim();
    if (line.length === 0) continue;
    const lineNumber = index + 1;
    const tokens = line.split(/\s+/);
    const directive = tokens.shift();
    if (directive === undefined || directive === 'TITLE') continue;
    if (directive === 'LUT_3D_SIZE') {
      const sizeToken = tokens[0];
      if (size !== undefined || tokens.length !== 1 || !sizeToken || !/^\d+$/.test(sizeToken)) {
        return fail('cube-size-invalid', 'LUT_3D_SIZE', line, lineNumber);
      }
      size = Number(sizeToken);
      if (!ALLOWED_SIZES.has(size)) {
        return fail('cube-size-invalid', 'LUT_3D_SIZE', size, lineNumber);
      }
      continue;
    }
    if (directive === 'DOMAIN_MIN' || directive === 'DOMAIN_MAX') {
      const triple = parseTriple(tokens);
      const isMin = directive === 'DOMAIN_MIN';
      if (triple === undefined || (isMin ? domainMin : domainMax) !== undefined) {
        return fail('cube-domain-invalid', directive, line, lineNumber);
      }
      if (isMin) domainMin = triple;
      else domainMax = triple;
      continue;
    }
    if (directive === 'LUT_1D_SIZE') {
      return fail('cube-header-invalid', directive, line, lineNumber);
    }
    const row = parseTriple([directive, ...tokens]);
    if (row === undefined || row.some((value) => value < 0 || value > 1)) {
      return fail('cube-row-invalid', 'RGB row', line, lineNumber);
    }
    values.push(row[0], row[1], row[2]);
  }

  if (size === undefined) return fail('cube-header-invalid', 'LUT_3D_SIZE', 'missing');
  if (domainMin === undefined || domainMax === undefined) {
    return fail('cube-domain-invalid', 'DOMAIN_MIN/MAX', 'missing');
  }
  if (domainMin.some((value, i) => value >= (domainMax?.[i] ?? Infinity))) {
    return fail('cube-domain-invalid', 'DOMAIN_MIN/MAX', { domainMin, domainMax });
  }
  const expectedValues = size ** 3 * 3;
  if (values.length !== expectedValues) {
    return fail('cube-data-count-invalid', 'RGB rows', {
      expected: expectedValues / 3,
      actual: values.length / 3,
    });
  }
  return {
    ok: true,
    value: {
      size: size as 16 | 32 | 64,
      domainMin,
      domainMax,
      values: new Float32Array(values),
      sourceKey,
    },
  };
}

export function cubeLutBytes(lut: CubeLut): Uint8Array {
  const texels = lut.size ** 3;
  const bytes = new Uint8Array(texels * 8);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < texels; index += 1) {
    const valueOffset = index * 3;
    const byteOffset = index * 8;
    view.setUint16(byteOffset, halfFloat.f32ToF16(lut.values[valueOffset] ?? 0), true);
    view.setUint16(byteOffset + 2, halfFloat.f32ToF16(lut.values[valueOffset + 1] ?? 0), true);
    view.setUint16(byteOffset + 4, halfFloat.f32ToF16(lut.values[valueOffset + 2] ?? 0), true);
    view.setUint16(byteOffset + 6, 0x3c00, true);
  }
  return bytes;
}
