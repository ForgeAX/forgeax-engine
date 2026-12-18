import type { RhiCallEvent } from '../types';

export const TAPE_MAGIC = 'RHITAPE' as const;

export type { RhiCallEvent };
export type EventKind = RhiCallEvent['kind'];
export type TapeBlobCompression = 'none' | 'gzip';
const resourceKinds = [
  'buffer',
  'texture',
  'query-set',
  'acceleration-structure',
  'texture-view',
  'sampler',
  'shader-module',
  'pipeline',
  'binding',
  'encoder',
] as const;
export type ResourceKind = (typeof resourceKinds)[number];
export function isResourceKind(value: string): value is ResourceKind {
  return (resourceKinds as readonly string[]).includes(value);
}

export interface RhiCapsRecorded {
  readonly [key: string]: boolean | number | string | null;
}

export interface InitialDataSlice {
  readonly hash: string;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export interface BootstrapResource {
  readonly handleId: string;
  readonly kind: ResourceKind;
  readonly create: Record<string, unknown>;
  readonly initialData: readonly InitialDataSlice[];
  /**
   * Present when a live resource carries no initial bytes:
   * - `'omitted'`: capture seed scope or budget left this resource unseeded (replay starts at zero).
   * - `'written'`: frame overwrites the full resource before its first read, so initial bytes are unnecessary.
   */
  readonly seed?: 'omitted' | 'written';
}

export interface TapeBlob {
  readonly hash: string;
  readonly bytes: Uint8Array;
  readonly compression: TapeBlobCompression;
}

export interface Tape {
  readonly header: {
    readonly rhiCaps: RhiCapsRecorded;
    readonly eventCount: number;
    readonly blobCount: number;
  };
  readonly bootstrap: readonly BootstrapResource[];
  readonly events: readonly RhiCallEvent[];
  readonly blobs: readonly TapeBlob[];
}

/** Tape shape whose blob payloads are identified but not necessarily resident. */
export type TapeStructure = Omit<Tape, 'blobs'> & {
  readonly blobs: readonly { readonly hash: string }[];
};

export interface TapeEncodeOptions {
  /** Auto keeps a blob raw unless gzip saves at least 32 bytes and 1%. */
  readonly compression?: TapeBlobCompression | 'auto';
}
