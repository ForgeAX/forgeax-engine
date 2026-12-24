import { type BlitzUi, createBlitzUi } from '@forgeax/engine-ui-blitz';
import { type BrowserBenchAssets, createBenchResourceLoader } from '../harness/assets.ts';
import type { BenchCase } from '../harness/types.ts';

export interface CurtainDragOptions {
  readonly handleEl?: HTMLElement;
  readonly onHandleYChange?: (yPct: number) => void;
}

export function wireCurtainDrag(
  stackEl: HTMLElement,
  onPercentChange: (pct: number) => void,
  options?: CurtainDragOptions,
): void {
  let dragging = false;
  let draggingHandle = false;
  const handleEl = options?.handleEl ?? null;
  const onHandleYChange = options?.onHandleYChange;

  const updateFromClient = (clientX: number, clientY: number): void => {
    const rect = stackEl.getBoundingClientRect();
    if (rect.width <= 1) return;
    const rawX = ((clientX - rect.left) / rect.width) * 100;
    const clampedX = Math.max(0, Math.min(100, Math.round(rawX * 10) / 10));
    onPercentChange(clampedX);
    if (draggingHandle && onHandleYChange !== undefined && rect.height > 1) {
      const margin = Math.min(20, Math.max(14, (handleEl?.offsetHeight ?? 28) * 0.5 + 4));
      const minY = Math.min(45, (margin / rect.height) * 100);
      const rawY = ((clientY - rect.top) / rect.height) * 100;
      const clampedY = Math.max(minY, Math.min(100 - minY, Math.round(rawY * 10) / 10));
      onHandleYChange(clampedY);
    }
  };

  stackEl.style.cursor = 'ew-resize';
  stackEl.style.touchAction = 'none';
  stackEl.style.userSelect = 'none';

  stackEl.addEventListener('pointerdown', (ev: PointerEvent) => {
    dragging = true;
    draggingHandle =
      handleEl !== null && (ev.target === handleEl || handleEl.contains(ev.target as Node | null));
    handleEl?.classList.toggle('is-dragging', draggingHandle);
    try {
      stackEl.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic pointer events without capture support.
    }
    updateFromClient(ev.clientX, ev.clientY);
  });

  stackEl.addEventListener('pointermove', (ev: PointerEvent) => {
    if (!dragging) return;
    updateFromClient(ev.clientX, ev.clientY);
  });

  const stop = (ev: PointerEvent): void => {
    if (!dragging) return;
    dragging = false;
    draggingHandle = false;
    handleEl?.classList.remove('is-dragging');
    try {
      if (stackEl.hasPointerCapture(ev.pointerId)) {
        stackEl.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore release failure.
    }
  };

  stackEl.addEventListener('pointerup', stop);
  stackEl.addEventListener('pointercancel', stop);
}

export function wireSynchronizedPanDrag(
  wells: readonly HTMLElement[],
  isZoomed: () => boolean,
): void {
  let activeWell: HTMLElement | null = null;
  let startX = 0;
  let startY = 0;
  let baseScrollLeft = 0;
  let baseScrollTop = 0;
  let syncing = false;

  const syncScrollFrom = (source: HTMLElement): void => {
    if (syncing) return;
    syncing = true;
    for (const w of wells) {
      if (w !== source) {
        w.scrollLeft = source.scrollLeft;
        w.scrollTop = source.scrollTop;
      }
    }
    syncing = false;
  };

  for (const well of wells) {
    well.addEventListener('scroll', () => syncScrollFrom(well));

    well.addEventListener('pointerdown', (ev: PointerEvent) => {
      if (!isZoomed()) return;
      activeWell = well;
      startX = ev.clientX;
      startY = ev.clientY;
      baseScrollLeft = well.scrollLeft;
      baseScrollTop = well.scrollTop;
      well.classList.add('is-grabbing');
      try {
        well.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore synthetic event.
      }
    });

    well.addEventListener('pointermove', (ev: PointerEvent) => {
      if (activeWell !== well) return;
      well.scrollLeft = baseScrollLeft - (ev.clientX - startX);
      well.scrollTop = baseScrollTop - (ev.clientY - startY);
      syncScrollFrom(well);
    });

    const endPan = (): void => {
      if (activeWell === well) {
        activeWell = null;
        well.classList.remove('is-grabbing');
      }
    };
    well.addEventListener('pointerup', endPan);
    well.addEventListener('pointercancel', endPan);
  }
}

export interface LiveDualDragHandle {
  dispose(): void;
}

interface ChipBox {
  readonly id: string;
  readonly posId: string;
  x: number;
  y: number;
  readonly w: number;
  readonly h: number;
}

function paintRgbaToCanvas(
  canvas: HTMLCanvasElement,
  rgba: Uint8Array,
  physW: number,
  physH: number,
  cssW: number,
  cssH: number,
): void {
  canvas.width = physW;
  canvas.height = physH;
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const clamped = new Uint8ClampedArray(physW * physH * 4);
  clamped.set(rgba.subarray(0, clamped.length));
  ctx.putImageData(new ImageData(clamped, physW, physH), 0, 0);
}

function syncChipIntoDoc(doc: Document, chips: readonly ChipBox[], grabbedId: string | null): void {
  const dz = doc.getElementById('dz-target');
  const dzLabel = doc.getElementById('dz-label');
  let anyInsideDropzone = false;

  for (const c of chips) {
    const el = doc.getElementById(c.id) as HTMLElement | null;
    if (el) {
      el.style.left = `${Math.round(c.x)}px`;
      el.style.top = `${Math.round(c.y)}px`;
      if (grabbedId === c.id) el.setAttribute('data-grabbed', '1');
      else el.removeAttribute('data-grabbed');
    }
    const pos = doc.getElementById(c.posId);
    if (pos) {
      pos.textContent = `x:${Math.round(c.x)} y:${Math.round(c.y)}`;
    }
    const centerX = c.x + c.w * 0.5;
    const centerY = c.y + c.h * 0.5;
    if (centerX >= 286 && centerY >= 12 && centerY <= 106) {
      anyInsideDropzone = true;
    }
  }

  if (dz) {
    if (anyInsideDropzone) dz.setAttribute('data-hot', '1');
    else dz.removeAttribute('data-hot');
  }
  if (dzLabel) {
    dzLabel.textContent = anyInsideDropzone ? '✓ DROP TARGET ACTIVE!' : 'SNAP DROPZONE';
  }
}

export async function mountLiveDualEngineDragSession(
  benchCase: BenchCase,
  browserDoc: Document,
  blitzCanvas: HTMLCanvasElement,
  assets: BrowserBenchAssets,
  pixelRatio: number,
  onTelemetry?: (frameMs: number, chipId: string, x: number, y: number) => void,
): Promise<LiveDualDragHandle | null> {
  const arena = browserDoc.getElementById('drag-arena');
  if (!arena) return null;

  const physW = Math.max(1, Math.round(benchCase.width * pixelRatio));
  const physH = Math.max(1, Math.round(benchCase.height * pixelRatio));
  const ui: BlitzUi = await createBlitzUi({
    wasm: assets.wasm,
    html: benchCase.html,
    width: physW,
    height: physH,
    pixelRatio,
    font: assets.font,
    fontFamily: assets.fontFamily,
    portableCheck: false,
    resources: createBenchResourceLoader(),
    onError: () => {},
  });

  for (const ef of assets.extraFonts) {
    ui.addFont(ef.bytes, ef.family);
  }
  await benchCase.setup?.(ui.document as unknown as Document, ui);

  const chips: ChipBox[] = [
    { id: 'drag-chip-a', posId: 'drag-pos-a', x: 14, y: 14, w: 126, h: 44 },
    { id: 'drag-chip-b', posId: 'drag-pos-b', x: 148, y: 62, w: 126, h: 44 },
  ];

  let disposed = false;
  let activeChip: ChipBox | null = null;
  let grabOffsetX = 0;
  let grabOffsetY = 0;
  let rafPending = false;

  const flushRender = (): void => {
    rafPending = false;
    if (disposed) return;
    const t0 = performance.now();
    syncChipIntoDoc(browserDoc, chips, activeChip?.id ?? null);
    syncChipIntoDoc(ui.document as unknown as Document, chips, activeChip?.id ?? null);
    const pixels = ui.paint(t0);
    const dt = Math.round((performance.now() - t0) * 100) / 100;
    if (pixels !== null) {
      paintRgbaToCanvas(blitzCanvas, pixels, physW, physH, benchCase.width, benchCase.height);
    }
    if (activeChip && onTelemetry) {
      onTelemetry(dt, activeChip.id, Math.round(activeChip.x), Math.round(activeChip.y));
    }
  };

  const scheduleFlush = (): void => {
    if (!rafPending && !disposed) {
      rafPending = true;
      requestAnimationFrame(flushRender);
    }
  };

  const hitChipAt = (localX: number, localY: number): ChipBox | null => {
    for (let i = chips.length - 1; i >= 0; i -= 1) {
      const c = chips[i] as ChipBox;
      if (localX >= c.x && localX <= c.x + c.w && localY >= c.y && localY <= c.y + c.h) {
        return c;
      }
    }
    return null;
  };

  const clampMove = (localX: number, localY: number): void => {
    if (!activeChip) return;
    const maxW = Math.max(140, arena.clientWidth - activeChip.w - 6);
    const maxH = Math.max(46, arena.clientHeight - activeChip.h - 6);
    activeChip.x = Math.max(6, Math.min(maxW, localX - grabOffsetX));
    activeChip.y = Math.max(6, Math.min(maxH, localY - grabOffsetY));
    scheduleFlush();
  };

  const attachSurfaceEvents = (
    surface: HTMLElement,
    offsetPadX: number,
    offsetPadY: number,
  ): void => {
    surface.style.touchAction = 'none';
    surface.addEventListener('pointerdown', (ev: PointerEvent) => {
      const rect = surface.getBoundingClientRect();
      const lx = ev.clientX - rect.left - offsetPadX;
      const ly = ev.clientY - rect.top - offsetPadY;
      const hit = hitChipAt(lx, ly);
      if (!hit) return;
      activeChip = hit;
      grabOffsetX = lx - hit.x;
      grabOffsetY = ly - hit.y;
      try {
        surface.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore capture error.
      }
      scheduleFlush();
    });

    surface.addEventListener('pointermove', (ev: PointerEvent) => {
      if (!activeChip) return;
      const rect = surface.getBoundingClientRect();
      clampMove(ev.clientX - rect.left - offsetPadX, ev.clientY - rect.top - offsetPadY);
    });

    const endDrag = (): void => {
      if (!activeChip) return;
      if (activeChip.x + activeChip.w * 0.5 >= 286) {
        activeChip.x = 294;
      }
      activeChip = null;
      scheduleFlush();
    };
    surface.addEventListener('pointerup', endDrag);
    surface.addEventListener('pointercancel', endDrag);
  };

  attachSurfaceEvents(arena, 0, 0);
  attachSurfaceEvents(blitzCanvas, 14, 11);
  blitzCanvas.style.cursor = 'grab';
  flushRender();

  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      ui.dispose();
    },
  };
}
