import type { BlitzDocument, UiElement } from './dom.js';

type Box = 'content-box' | 'border-box' | 'device-pixel-content-box';

interface Observation {
  readonly box: Box;
  size?: readonly [number, number];
}

interface ResizeEntry {
  readonly target: UiElement;
  readonly contentRect: { x: number; y: number; width: number; height: number };
  readonly contentBoxSize: readonly { inlineSize: number; blockSize: number }[];
  readonly borderBoxSize: readonly { inlineSize: number; blockSize: number }[];
  readonly devicePixelContentBoxSize: readonly { inlineSize: number; blockSize: number }[];
}

interface ResizeObservers {
  readonly ResizeObserver: typeof ResizeObserver;
  collectTargetIds(out: Set<bigint>): void;
  flush(): void;
  dispose(): void;
}

export function createResizeObservers(
  dom: BlitzDocument,
  getPixelRatio: () => number,
): ResizeObservers {
  const active = new Set<UiResizeObserver>();
  let lastFlushedLayoutVersion = -1;
  let lastFlushedLayoutEpoch = -1;
  let lastFlushedPixelRatio = -1;
  let hasUnmeasuredTargets = false;

  class UiResizeObserver {
    private readonly targets = new Map<UiElement, Observation>();

    constructor(
      private readonly callback: (entries: ResizeEntry[], observer: UiResizeObserver) => void,
    ) {}

    observe(target: UiElement, options: { box?: Box } = {}): void {
      if (target.realm !== dom || target.nodeType !== 1)
        throw new TypeError('Expected an element in this document');
      const box = options.box ?? 'content-box';
      if (this.targets.get(target)?.box === box) return;
      this.targets.set(target, { box });
      active.add(this);
      hasUnmeasuredTargets = true;
    }

    unobserve(target: UiElement): void {
      this.targets.delete(target);
      if (this.targets.size === 0) active.delete(this);
    }

    disconnect(): void {
      this.targets.clear();
      active.delete(this);
    }

    gather(batchedMetrics?: Map<bigint, Float64Array>): ResizeEntry[] {
      const entries: ResizeEntry[] = [];
      const pixelRatio = getPixelRatio();
      for (const [target, observation] of this.targets) {
        const entry = measure(target, pixelRatio, batchedMetrics?.get(target.coreId));
        const size =
          observation.box === 'border-box'
            ? entry.borderBoxSize[0]
            : observation.box === 'device-pixel-content-box'
              ? entry.devicePixelContentBoxSize[0]
              : entry.contentBoxSize[0];
        if (!size) continue;
        const previous = observation.size;
        if (previous?.[0] === size.inlineSize && previous[1] === size.blockSize) continue;
        observation.size = [size.inlineSize, size.blockSize];
        entries.push(entry);
      }
      return entries;
    }

    collectTargetIds(out: Set<bigint>): void {
      for (const target of this.targets.keys()) out.add(target.coreId);
    }

    deliver(entries: ResizeEntry[]): void {
      if (entries.length && active.has(this)) this.callback(entries, this);
    }
  }

  return {
    ResizeObserver: UiResizeObserver as unknown as typeof ResizeObserver,
    collectTargetIds(out: Set<bigint>): void {
      for (const observer of active) observer.collectTargetIds(out);
    },
    flush(): void {
      if (active.size === 0) return;
      const pixelRatio = getPixelRatio();
      const layoutEpoch = dom.layoutMutationEpoch;
      if (
        !hasUnmeasuredTargets &&
        layoutEpoch === lastFlushedLayoutEpoch &&
        pixelRatio === lastFlushedPixelRatio
      ) {
        return;
      }
      lastFlushedLayoutEpoch = layoutEpoch;
      const layoutVersion = dom.getCoreLayoutVersion();
      if (
        !hasUnmeasuredTargets &&
        layoutVersion >= 0 &&
        layoutVersion === lastFlushedLayoutVersion &&
        pixelRatio === lastFlushedPixelRatio
      ) {
        return;
      }
      hasUnmeasuredTargets = false;
      lastFlushedLayoutVersion = layoutVersion;
      lastFlushedPixelRatio = pixelRatio;
      let batchedMetrics: Map<bigint, Float64Array> | undefined;
      const uniqueIds = new Set<bigint>();
      for (const observer of active) observer.collectTargetIds(uniqueIds);
      // Pre-fetch active promoted canvas rects in the same single native batch call so
      // `syncPromotedCanvases` hits the shared per-layout-version geometry cache in O(1).
      const activeCanvases = dom.activeCanvases();
      for (const canvas of activeCanvases) {
        uniqueIds.add(canvas.coreId);
      }
      if (uniqueIds.size > 0) {
        const shared = dom.getBatchedGeometry(Array.from(uniqueIds), pixelRatio);
        if (shared !== undefined) {
          batchedMetrics = new Map();
          for (const id of uniqueIds) {
            const full = shared.get(id);
            if (full !== undefined) batchedMetrics.set(id, full.subarray(0, 7));
          }
        }
      }
      const deliveries = Array.from(
        active,
        (observer) => [observer, observer.gather(batchedMetrics)] as const,
      );
      for (const [observer, entries] of deliveries) {
        try {
          observer.deliver(entries);
        } catch (cause) {
          dom.reportError(cause);
        }
      }
    },
    dispose(): void {
      for (const observer of active) observer.disconnect();
    },
  };
}

function measure(target: UiElement, pixelRatio: number, precomputed?: Float64Array): ResizeEntry {
  const fast =
    precomputed !== undefined
      ? precomputed
      : target.realm.read('ResizeObserver', (core) => {
          const fastCore = core as unknown as { resize_box_metrics?: (id: bigint) => Float64Array };
          return typeof fastCore.resize_box_metrics === 'function'
            ? fastCore.resize_box_metrics(target.coreId)
            : undefined;
        });
  let x: number;
  let y: number;
  let width: number;
  let height: number;
  let borderWidth: number;
  let borderHeight: number;
  let vertical: boolean;
  if (fast !== undefined && fast.length >= 7) {
    x = fast[0] ?? 0;
    y = fast[1] ?? 0;
    width = fast[2] ?? 0;
    height = fast[3] ?? 0;
    borderWidth = fast[4] ?? 0;
    borderHeight = fast[5] ?? 0;
    vertical = (fast[6] ?? 0) !== 0;
  } else {
    const metrics = target.realm.read('ResizeObserver', (core) =>
      core.scroll_metrics(target.coreId),
    );
    const rect = target.getBoundingClientRect();
    const property = (name: string) =>
      rect.width !== 0 || rect.height !== 0
        ? Number.parseFloat(
            target.realm.read('ResizeObserver', (core) => core.computed_style(target.coreId, name)),
          ) || 0
        : 0;
    x = property('padding-left');
    y = property('padding-top');
    width = Math.max(0, (metrics[4] ?? 0) - x - property('padding-right'));
    height = Math.max(0, (metrics[5] ?? 0) - y - property('padding-bottom'));
    borderWidth =
      (metrics[4] ?? 0) + property('border-left-width') + property('border-right-width');
    borderHeight =
      (metrics[5] ?? 0) + property('border-top-width') + property('border-bottom-width');
    vertical = target.realm
      .read('ResizeObserver', (core) => core.computed_style(target.coreId, 'writing-mode'))
      .startsWith('vertical');
  }
  const size = (w: number, h: number) => ({
    inlineSize: vertical ? h : w,
    blockSize: vertical ? w : h,
  });
  return {
    target,
    contentRect: { x, y, width, height },
    contentBoxSize: [size(width, height)],
    borderBoxSize: [size(borderWidth, borderHeight)],
    devicePixelContentBoxSize: [
      size(Math.round(width * pixelRatio), Math.round(height * pixelRatio)),
    ],
  };
}
