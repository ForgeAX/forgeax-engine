import {
  type CanvasTextureSource,
  canvasTextureState,
  isCanvasTextureSource,
} from '../textures/canvas-texture';
import { renderTextureSourceKey } from '../textures/source-token';

import type { TextureConsumerRoster } from './publisher';

export interface PublishedCanvasFrame {
  readonly id: string;
  readonly flipY: boolean;
  readonly version: number;
  readonly disposed: boolean;
  /** Only immutable author snapshots may survive the consuming draw. */
  readonly snapshot?: 'replace' | 'reuse';
  /** A reused snapshot, disposed source or zero-sized canvas carries no pixels. */
  readonly frame?: VideoFrame;
}

export interface ReceivedCanvasFrame {
  frame?: VideoFrame | undefined;
  version: number;
  flipY: boolean;
  readonly key: object;
  readonly signal: AbortSignal;
}

interface AcceptedCanvasSnapshot {
  readonly reference: PublishedCanvasFrame;
  lastRevision: number;
}

const NO_CANVAS_FRAMES: readonly PublishedCanvasFrame[] = Object.freeze([]);

/** A source epoch owns delivery identities, never the pixels of an accepted packet. */
export class CanvasFramePublisher {
  private readonly snapshots = new Map<string, AcceptedCanvasSnapshot>();
  private readonly seen = new Set<string>();

  prepare(consumers: TextureConsumerRoster<CanvasTextureSource>): readonly PublishedCanvasFrame[] {
    if (consumers.size === 0) return NO_CANVAS_FRAMES;
    const rows: PublishedCanvasFrame[] = [];
    try {
      consumers.forEach((sources) => {
        for (const source of sources) {
          if (!isCanvasTextureSource(source)) continue;
          const id = renderTextureSourceKey(source);
          if (this.seen.has(id)) continue;
          this.seen.add(id);
          rows.push(this.sourceRow(id, source));
        }
      });
      return rows;
    } catch (cause) {
      for (const row of rows) row.frame?.close();
      throw cause;
    } finally {
      this.seen.clear();
    }
  }

  private sourceRow(id: string, source: CanvasTextureSource): PublishedCanvasFrame {
    const state = canvasTextureState(source);
    if (state === undefined || state.lifetime.signal.aborted)
      return { id, version: state?.version ?? 1, flipY: state?.flipY ?? false, disposed: true };
    const { version, flipY, snapshot, canvas } = state;
    if (snapshot !== undefined) {
      const prior = this.snapshots.get(id)?.reference;
      if (prior?.version === version && prior.flipY === flipY) return prior;
      return {
        id,
        version,
        flipY,
        disposed: false,
        snapshot: 'replace',
        frame: new VideoFrame(snapshot.frame, { timestamp: version, alpha: 'keep' }),
      };
    }
    // A live author canvas may resize or be painted before its first visible draw.
    return {
      id,
      version,
      flipY,
      disposed: false,
      ...(canvas.width > 0 && canvas.height > 0
        ? { frame: new VideoFrame(canvas, { timestamp: version, alpha: 'keep' }) }
        : {}),
    };
  }

  accept(rows: readonly PublishedCanvasFrame[], revision: number): void {
    for (const row of rows) {
      if (row.snapshot === 'replace') {
        const { id, version, flipY } = row;
        this.snapshots.set(id, {
          reference: Object.freeze({ id, version, flipY, disposed: false, snapshot: 'reuse' }),
          lastRevision: revision,
        });
      } else if (row.snapshot === 'reuse') {
        const accepted = this.snapshots.get(row.id);
        if (accepted !== undefined) accepted.lastRevision = revision;
      }
    }
    for (const [id, entry] of this.snapshots)
      if (entry.lastRevision !== revision) this.snapshots.delete(id);
  }

  clear(): void {
    this.snapshots.clear();
  }
}
