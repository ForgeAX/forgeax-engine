import type { MriWasmSection } from './types.js';

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const;
const WASM_VERSION = [0x01, 0x00, 0x00, 0x00] as const;

const SECTION_NAMES: Readonly<Record<number, string>> = {
  1: 'type',
  2: 'import',
  3: 'function',
  4: 'table',
  5: 'memory',
  6: 'global',
  7: 'export',
  8: 'start',
  9: 'element',
  10: 'code',
  11: 'data',
  12: 'data-count',
  13: 'tag',
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

interface LebResult {
  readonly value: number;
  readonly nextOffset: number;
}

function readUleb128(bytes: Uint8Array, startOffset: number, limit: number): LebResult | undefined {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  while (offset < limit && shift <= 28) {
    const byte = bytes[offset];
    if (byte === undefined) return undefined;
    offset += 1;
    // Use unsigned arithmetic so bit 31 never turns negative.
    result = (result + (byte & 0x7f) * 2 ** shift) >>> 0;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: offset };
    }
    shift += 7;
  }
  return undefined;
}

function hasValidWasmHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== WASM_MAGIC[i] || bytes[i + 4] !== WASM_VERSION[i]) return false;
  }
  return true;
}

function readCustomSectionName(
  bytes: Uint8Array,
  payloadStart: number,
  sectionEnd: number,
): string {
  const len = readUleb128(bytes, payloadStart, sectionEnd);
  if (!len) return 'custom (unnamed)';
  const nameEnd = len.nextOffset + len.value;
  if (nameEnd > sectionEnd) return 'custom (unnamed)';
  const decoded = utf8Decoder.decode(bytes.subarray(len.nextOffset, nameEnd)).trim();
  return `custom (${decoded.length > 0 ? decoded : 'unnamed'})`;
}

/**
 * Parse WebAssembly binary sections (including named custom sections) using LEB128 framing.
 * Returns sections sorted descending by `rawBytes` (tie-breaking by `id`, then `name`).
 * Returns an empty array for truncated or non-WASM buffers.
 */
export function parseWasmSections(bytes: Uint8Array): readonly MriWasmSection[] {
  if (!hasValidWasmHeader(bytes)) return [];
  const totalBytes = bytes.length;
  const sections: MriWasmSection[] = [];
  let offset = 8;

  while (offset < totalBytes) {
    const sectionStart = offset;
    const id = bytes[offset];
    if (id === undefined) break;
    offset += 1;

    const size = readUleb128(bytes, offset, totalBytes);
    if (!size) break;
    const payloadStart = size.nextOffset;
    const sectionEnd = payloadStart + size.value;
    if (sectionEnd > totalBytes) break;

    const rawBytes = sectionEnd - sectionStart;
    const name =
      id === 0
        ? readCustomSectionName(bytes, payloadStart, sectionEnd)
        : (SECTION_NAMES[id] ?? `section-${id}`);
    const sharePct = totalBytes > 0 ? Math.round((rawBytes / totalBytes) * 10000) / 100 : 0;

    sections.push({ id, name, rawBytes, sharePct });
    offset = sectionEnd;
  }

  sections.sort((a, b) => b.rawBytes - a.rawBytes || a.id - b.id || a.name.localeCompare(b.name));
  return sections;
}

/** Sum raw bytes occupied by WebAssembly debug `custom (name)` sections. */
export function countWasmDebugNameBytes(sections: readonly MriWasmSection[]): number {
  let total = 0;
  for (const section of sections) {
    if (section.id === 0 && section.name === 'custom (name)') {
      total += section.rawBytes;
    }
  }
  return total;
}
