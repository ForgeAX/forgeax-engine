import { type AssetGuid, isValidAssetGuidString } from '../image-pack-contracts.js';

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/** Format a 16-byte AssetGuid as a 36-char lowercase RFC 4122 dash-form UUID string. */
export function formatAssetGuid(bytes: AssetGuid): string {
  const h = HEX_BYTE;
  // biome-ignore lint/style/noNonNullAssertion: length guaranteed 16
  return `${h[bytes[0]!]}${h[bytes[1]!]}${h[bytes[2]!]}${h[bytes[3]!]}-${h[bytes[4]!]}${h[bytes[5]!]}-${h[bytes[6]!]}${h[bytes[7]!]}-${h[bytes[8]!]}${h[bytes[9]!]}-${h[bytes[10]!]}${h[bytes[11]!]}${h[bytes[12]!]}${h[bytes[13]!]}${h[bytes[14]!]}${h[bytes[15]!]}`;
}

export interface AssetGuidParseError {
  readonly code: 'pack-guid-malformed';
  readonly raw: string;
}

/** Parse a 36-char dash-form UUID string into a branded 16-byte AssetGuid without Pack deps. */
export function parseAssetGuid(
  dashForm: string,
):
  | { readonly ok: true; readonly value: AssetGuid }
  | { readonly ok: false; readonly error: AssetGuidParseError } {
  if (!isValidAssetGuidString(dashForm)) {
    return {
      ok: false,
      error: { code: 'pack-guid-malformed', raw: dashForm },
    };
  }
  const hex = dashForm.replace(/-/g, '');
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return { ok: true, value: bytes as AssetGuid };
}
