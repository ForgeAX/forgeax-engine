import {
  type CanvasTextureSource,
  type ExternalTextureInput,
  type ExternalTextureKind,
  type ExternalTextureSource,
  isCanvasTextureSource,
  isExternalTextureSource,
  isRenderTextureSourceToken,
  type KernelCanvasTextureState,
  type RenderError,
  registerCanvasTextureSlot,
  renderTextureSourceKey,
  unregisterCanvasTextureSlot,
} from '@forgeax/engine-render-kernel';
import { uuidv7 } from 'uuidv7';
import type { RenderResult } from '../render-contract';

export {
  type CanvasTextureSource,
  type ExternalTextureInput,
  type ExternalTextureKind,
  type ExternalTextureSource,
  isCanvasTextureSource,
  isExternalTextureSource,
  isRenderTextureSourceToken,
  renderTextureSourceKey,
};

export interface ExternalTexture {
  readonly source: ExternalTextureSource;
  readonly kind: ExternalTextureKind;
  replace(input: ExternalTextureInput): Promise<RenderResult<void, RenderError>>;
  release(): RenderResult<void, RenderError>;
}
const CANVAS_SLOT = 1;
export class CanvasTexture {
  readonly source: CanvasTextureSource;
  private readonly slot: { state: KernelCanvasTextureState | undefined };
  constructor(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    options: { readonly flipY?: boolean; readonly snapshot?: boolean } = {},
  ) {
    const state: KernelCanvasTextureState = {
      canvas,
      flipY: options.flipY ?? true,
      version: 1,
      lifetime: new AbortController(),
    };
    if (options.snapshot) state.snapshot = snapshotCanvas(state);
    this.slot = { state };
    this.source = Object.freeze({
      kind: 'render-texture-source',
      source: 'canvas',
      owner: uuidv7(),
      id: CANVAS_SLOT,
    });
    registerCanvasTextureSlot(this.source.owner, this.slot);
  }
  update(): void {
    const state = this.slot.state;
    if (state === undefined) return;
    if (state.snapshot !== undefined) {
      const next = snapshotCanvas(state);
      state.snapshot.frame.close();
      state.snapshot = next;
    }
    state.version++;
  }
  dispose(): void {
    const state = this.slot.state;
    if (state === undefined) return;
    this.slot.state = undefined;
    unregisterCanvasTextureSlot(this.source.owner);
    state.lifetime.abort();
    state.snapshot?.frame.close();
    state.snapshot = undefined;
  }
}
function snapshotCanvas(
  state: KernelCanvasTextureState,
): NonNullable<KernelCanvasTextureState['snapshot']> {
  const frame = new VideoFrame(state.canvas, { timestamp: state.version, alpha: 'keep' });
  return { frame, width: frame.displayWidth, height: frame.displayHeight };
}
