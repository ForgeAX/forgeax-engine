import { type UiElement, UiEvent } from './dom.js';

type DragPhase = 'dragstart' | 'drag' | 'dragenter' | 'dragleave' | 'dragover' | 'drop' | 'dragend';
type DragPoint = { readonly x: number; readonly y: number };

export class UiDataTransfer {
  private readonly data = new Map<string, string>();
  private access: 'write' | 'read' | 'protected' = 'protected';
  dropEffect: DataTransfer['dropEffect'] = 'none';
  effectAllowed: DataTransfer['effectAllowed'] = 'uninitialized';

  get types(): readonly string[] {
    return Object.freeze([...this.data.keys()]);
  }
  setData(format: string, data: string): void {
    if (this.access === 'write') this.data.set(formatName(format), String(data));
  }
  getData(format: string): string {
    return this.access === 'protected' ? '' : (this.data.get(formatName(format)) ?? '');
  }
  clearData(format?: string): void {
    if (this.access !== 'write') return;
    if (format === undefined) this.data.clear();
    else this.data.delete(formatName(format));
  }
  dispatch(
    target: UiElement,
    type: DragPhase,
    point: DragPoint,
    relatedTarget?: UiElement | null,
  ): boolean {
    const previous = this.access;
    this.access = type === 'dragstart' ? 'write' : type === 'drop' ? 'read' : 'protected';
    try {
      const event = Object.assign(
        new UiEvent(type, {
          bubbles: true,
          cancelable: type !== 'dragleave' && type !== 'dragend',
          composed: true,
          ...(relatedTarget === undefined ? {} : { relatedTarget }),
          timeStamp: target.realm.time,
        }),
        { dataTransfer: this, clientX: point.x, clientY: point.y, pageX: point.x, pageY: point.y },
      );
      return target.dispatchEvent(event);
    } finally {
      this.access = previous;
    }
  }
}

function formatName(format: string): string {
  const kind = String(format).toLowerCase();
  if (kind === 'text') return 'text/plain';
  if (kind === 'url') return 'text/uri-list';
  return kind;
}

/** One in-document HTML drag session, independent of the host windowing API. */
export class UiDragSession {
  private target: UiElement | null = null;
  private accepted = false;
  private finished = false;
  private readonly transfer = new UiDataTransfer();

  constructor(readonly source: UiElement) {}

  start(point: DragPoint): boolean {
    return this.transfer.dispatch(this.source, 'dragstart', point);
  }

  move(hit: UiElement | null, point: DragPoint): void {
    if (this.finished) return;
    if (!this.source.isConnected || !this.transfer.dispatch(this.source, 'drag', point)) {
      this.end(null, point);
      return;
    }
    if (this.finished || this.source.realm.isDisposed) return;
    if (hit !== this.target) {
      const previous = this.target;
      this.target = hit;
      if (hit?.isConnected) this.transfer.dispatch(hit, 'dragenter', point, previous);
      if (this.finished || this.source.realm.isDisposed) return;
      if (previous?.isConnected) this.transfer.dispatch(previous, 'dragleave', point, hit);
    }
    if (this.finished || this.source.realm.isDisposed) return;
    this.transfer.dropEffect = defaultDropEffect(this.transfer.effectAllowed);
    this.accepted = Boolean(hit?.isConnected && !this.transfer.dispatch(hit, 'dragover', point));
    if (!this.accepted) this.transfer.dropEffect = 'none';
  }

  end(hit: UiElement | null, point: DragPoint): void {
    if (this.finished) return;
    this.finished = true;
    const target = this.target;
    this.target = null;
    if (this.source.realm.isDisposed) return;
    if (
      hit &&
      hit === target &&
      hit.isConnected &&
      this.accepted &&
      this.transfer.dropEffect !== 'none'
    ) {
      this.transfer.dispatch(hit, 'drop', point);
    } else {
      this.transfer.dropEffect = 'none';
      if (target?.isConnected) this.transfer.dispatch(target, 'dragleave', point);
    }
    if (!this.source.realm.isDisposed) this.transfer.dispatch(this.source, 'dragend', point);
  }
}

function defaultDropEffect(allowed: DataTransfer['effectAllowed']): DataTransfer['dropEffect'] {
  if (allowed === 'none') return 'none';
  if (allowed === 'move') return 'move';
  if (allowed === 'link' || allowed === 'linkMove') return 'link';
  return 'copy';
}
