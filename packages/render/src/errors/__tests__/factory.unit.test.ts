import { describe, expect, it } from 'vitest';
import { CloudLayerOwnerConflictError } from '../cloud';
import { RecoverError, RecoveryFailedError } from '../recover';
import {
  FogCardinalityError,
  FrameReceiptStaleError,
  ObservationUnavailableError,
  VideoUploadUnsupportedError,
} from '../render';

describe('render error factory runtime contracts', () => {
  it('preserves instanceof, Error inheritance, class name, stack, and distinct prototypes', () => {
    const fog = new FogCardinalityError(2);
    const cloud = new CloudLayerOwnerConflictError(3);
    expect(fog).toBeInstanceOf(Error);
    expect(fog).toBeInstanceOf(FogCardinalityError);
    expect(fog).not.toBeInstanceOf(CloudLayerOwnerConflictError);
    expect(FogCardinalityError.name).toBe('FogCardinalityError');
    expect(fog.name).toBe('FogCardinalityError');
    expect(fog.code).toBe('fog-cardinality');
    expect(fog.detail).toEqual({ count: 2 });
    expect(fog.stack).toContain('FogCardinalityError');
    expect(cloud.name).toBe('CloudLayerOwnerConflictError');
  });

  it('omits own detail property on no-detail static and policy errors', () => {
    const video = new VideoUploadUnsupportedError();
    expect(video).toBeInstanceOf(VideoUploadUnsupportedError);
    expect(video.name).toBe('VideoUploadUnsupportedError');
    expect(video.code).toBe('video-upload-unsupported');
    expect('detail' in video).toBe(false);

    const recover = new RecoverError('recover-not-needed');
    expect(recover).toBeInstanceOf(RecoverError);
    expect(recover.name).toBe('RecoverError');
    expect(recover.code).toBe('recover-not-needed');
    expect('detail' in recover).toBe(false);
  });

  it('supports detail-only errors, dynamic builders, and detail transforms', () => {
    const stale = new FrameReceiptStaleError({
      frameId: 4,
      receiptGeneration: 1,
      currentGeneration: 2,
    });
    expect(stale.code).toBe('frame-receipt-stale');
    expect(stale.detail.frameId).toBe(4);

    const obs = new ObservationUnavailableError('copy-src', 'enable copy-src');
    expect(obs.detail).toEqual({ reason: 'copy-src', recovery: 'enable-copy-src' });

    const failed = new RecoveryFailedError({
      phase: 'acquire-device',
      oldGeneration: 1,
      candidateGeneration: 2,
      attempt: 1,
      elapsedMs: 12,
      retryable: true,
      guidance: 'retry',
      owner: 'renderer',
      resourceKind: 'device',
      lastOutcome: 'failed',
      rehydratedRoots: 0,
      staleLossEvents: 0,
      cause: 'lost',
      cleanupFailures: ['a'],
      receipt: {} as never,
    });
    expect(Object.isFrozen(failed.detail)).toBe(true);
    expect(Object.isFrozen(failed.detail.cleanupFailures)).toBe(true);
  });
});
