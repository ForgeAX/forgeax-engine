import type { RhiError } from '@forgeax/engine-rhi';

export interface BakedFieldInspection {
  readonly gather: 'baked';
  readonly state: 'preparing' | 'ready' | 'failed';
  readonly generation: number;
  readonly submittedFrames: number;
  readonly pixelCount: number;
  readonly volume?: {
    readonly guid: string;
    readonly digest: string;
    readonly dimensions: readonly [number, number, number];
    readonly probes: number;
    /** Resident probe bytes (irradiance blocks, moments, meta). */
    readonly bytes: number;
  };
  readonly error?: Pick<RhiError, 'code' | 'expected' | 'hint' | 'detail'>;
}
