import { UiElement, UiEvent } from './dom.js';

type DragPhase = 'dragstart' | 'drag' | 'dragenter' | 'dragleave' | 'dragover' | 'drop' | 'dragend';
type DragPoint = { readonly x: number; readonly y: number };
interface DragImageSpec {
  readonly element: UiElement;
  readonly x: number;
  readonly y: number;
}

const DRAG_FEEDBACK_OPACITY = 0.82;
const DRAG_FEEDBACK_Z_INDEX = '2147483647';

const SNAPSHOT_STYLE_PROPS = [
  'display',
  'position',
  'box-sizing',
  'width',
  'height',
  'min-width',
  'min-height',
  'max-width',
  'max-height',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'overflow-x',
  'overflow-y',
  'z-index',
  'flex-direction',
  'flex-wrap',
  'align-items',
  'justify-content',
  'align-self',
  'justify-self',
  'row-gap',
  'column-gap',
  'grid-template-columns',
  'grid-template-rows',
  'background-color',
  'background-image',
  'background-size',
  'background-position',
  'background-repeat',
  'border-top-width',
  'border-top-style',
  'border-top-color',
  'border-right-width',
  'border-right-style',
  'border-right-color',
  'border-bottom-width',
  'border-bottom-style',
  'border-bottom-color',
  'border-left-width',
  'border-left-style',
  'border-left-color',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
  'box-shadow',
  'opacity',
  'visibility',
  'transform',
  'filter',
  'object-fit',
  'object-position',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-transform',
  'white-space',
] as const;

const POSITIONED_OFFSET_PROPS = ['top', 'right', 'bottom', 'left'] as const;

function copyResolvedVisualStyles(source: UiElement, clone: UiElement, isRoot: boolean): void {
  const realm = source.realm;
  const pos = realm.read('drag.style', (core) => core.computed_style(source.coreId, 'position'));
  for (const prop of SNAPSHOT_STYLE_PROPS) {
    const val = realm.read('drag.style', (core) => core.computed_style(source.coreId, prop));
    if (val) clone.style.setProperty(prop, val);
  }
  if (!isRoot && pos && pos !== 'static') {
    for (const prop of POSITIONED_OFFSET_PROPS) {
      const val = realm.read('drag.style', (core) => core.computed_style(source.coreId, prop));
      if (val) clone.style.setProperty(prop, val);
    }
  }
  clone.removeAttribute('id');
  clone.removeAttribute('class');
  clone.removeAttribute('draggable');
  const srcChildren = source.children;
  const dstChildren = clone.children;
  const count = Math.min(srcChildren.length, dstChildren.length);
  for (let i = 0; i < count; i++) {
    copyResolvedVisualStyles(srcChildren[i] as UiElement, dstChildren[i] as UiElement, false);
  }
}

export class UiDataTransfer {
  private readonly data = new Map<string, string>();
  private access: 'write' | 'read' | 'protected' = 'protected';
  private customDragImage: DragImageSpec | null = null;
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
  setDragImage(image: Element, x: number, y: number): void {
    if (this.access !== 'write' || !(image instanceof UiElement)) return;
    this.customDragImage = {
      element: image,
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
    };
  }
  dragImageSpec(): DragImageSpec | null {
    return this.customDragImage;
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
  private feedback: UiElement | null = null;
  private feedbackOffsetX = 0;
  private feedbackOffsetY = 0;
  private readonly transfer = new UiDataTransfer();

  constructor(readonly source: UiElement) {}

  private mountFeedback(point: DragPoint): void {
    const realm = this.source.realm;
    const body = realm.root.body;
    if (realm.isDisposed || !body) return;
    const spec = this.transfer.dragImageSpec();
    const imageEl = spec?.element.isConnected ? spec.element : this.source;
    if (!imageEl.isConnected) return;
    let rect: DOMRect;
    try {
      rect = imageEl.getBoundingClientRect();
    } catch {
      return;
    }
    if (!(rect.width > 0) || !(rect.height > 0)) return;
    const offsetX = spec?.element === imageEl ? spec.x : point.x - rect.left;
    const offsetY = spec?.element === imageEl ? spec.y : point.y - rect.top;
    const clone = imageEl.cloneNode(true) as UiElement;
    copyResolvedVisualStyles(imageEl, clone, true);
    clone.setAttribute('aria-hidden', 'true');
    const rawOpacity = Number.parseFloat(
      realm.read('drag.style', (core) => core.computed_style(imageEl.coreId, 'opacity')),
    );
    const opacity = Number.isFinite(rawOpacity)
      ? Math.min(DRAG_FEEDBACK_OPACITY, rawOpacity)
      : DRAG_FEEDBACK_OPACITY;
    clone.style.setProperty('position', 'fixed', 'important');
    clone.style.setProperty('left', `${point.x - offsetX}px`, 'important');
    clone.style.setProperty('top', `${point.y - offsetY}px`, 'important');
    clone.style.setProperty('right', 'auto', 'important');
    clone.style.setProperty('bottom', 'auto', 'important');
    clone.style.setProperty('width', `${rect.width}px`, 'important');
    clone.style.setProperty('height', `${rect.height}px`, 'important');
    clone.style.setProperty('margin', '0', 'important');
    clone.style.setProperty('transform', 'none', 'important');
    clone.style.setProperty('pointer-events', 'none', 'important');
    clone.style.setProperty('z-index', DRAG_FEEDBACK_Z_INDEX, 'important');
    clone.style.setProperty('opacity', String(opacity), 'important');
    clone.style.setProperty('box-sizing', 'border-box', 'important');
    body.appendChild(clone);
    this.feedback = clone;
    this.feedbackOffsetX = offsetX;
    this.feedbackOffsetY = offsetY;
  }

  private updateFeedback(point: DragPoint): void {
    if (!this.feedback?.isConnected || this.source.realm.isDisposed) return;
    this.feedback.style.setProperty('left', `${point.x - this.feedbackOffsetX}px`, 'important');
    this.feedback.style.setProperty('top', `${point.y - this.feedbackOffsetY}px`, 'important');
  }

  private clearFeedback(): void {
    const preview = this.feedback;
    this.feedback = null;
    if (preview?.isConnected && !this.source.realm.isDisposed) preview.remove();
  }

  start(point: DragPoint): boolean {
    const accepted = this.transfer.dispatch(this.source, 'dragstart', point);
    if (accepted && !this.finished && !this.source.realm.isDisposed && this.source.isConnected) {
      this.mountFeedback(point);
    }
    return accepted;
  }

  move(hit: UiElement | null, point: DragPoint): void {
    if (this.finished) return;
    this.updateFeedback(point);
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
    this.clearFeedback();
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
