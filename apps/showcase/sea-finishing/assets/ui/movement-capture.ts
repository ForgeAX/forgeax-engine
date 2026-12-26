import { GameConfig } from '../shared/game-config.ts';
import type { SeaMessage } from '../shared/fishing-channel.ts';
import { MovementKeys } from '../shared/movement-input.ts';

export function mountMovementCapture(
  root: HTMLElement,
  port: MessagePort | undefined,
  controlMode: { read(): string; subscribe(listener: () => void): () => void } | undefined,
): () => void {
  if (!port) return () => {};
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const send = (message: SeaMessage): void => port.postMessage(message);
  if (!win || typeof doc.hasFocus !== 'function') {
    const announce = (): void => send({ type: 'sea/movement', source: 'engine' });
    announce();
    const timer = setInterval(announce, GameConfig.fp.movement_heartbeat_ms);
    return () => clearInterval(timer);
  }

  const keys = new MovementKeys();
  const isActive = (): boolean => doc.visibilityState !== 'hidden' && doc.hasFocus()
    && (controlMode?.read() === 'pointer-locked' || Boolean(doc.pointerLockElement))
    && !root.dataset.uiModal && !root.dataset.environmentDebug;
  const publish = (): void => {
    keys.setActive(isActive());
    send({ type: 'sea/movement', source: 'browser', frame: keys.frame(Date.now()) });
  };
  const reset = (): void => {
    keys.reset();
    publish();
  };
  const keyDown = (event: KeyboardEvent): void => {
    keys.setActive(isActive());
    keys.keyDown(event);
    publish();
  };
  const keyUp = (event: KeyboardEvent): void => {
    keys.keyUp(event);
    publish();
  };
  const pointerDown = (): void => { if (!isActive()) reset(); };
  win.addEventListener('keydown', keyDown, true);
  win.addEventListener('keyup', keyUp, true);
  win.addEventListener('blur', reset);
  win.addEventListener('focus', reset);
  win.addEventListener('pagehide', reset);
  win.addEventListener('pageshow', reset);
  doc.addEventListener('visibilitychange', reset);
  doc.addEventListener('pointerlockchange', reset);
  doc.addEventListener('pointerdown', pointerDown, true);
  // Only actual control availability changes should clear held directions.
  // UI refreshes can write the current modal value again as a task completes.
  const unsubscribe = controlMode?.subscribe(publish);
  const modalObserver = new MutationObserver(publish);
  modalObserver.observe(root, { attributes: true, attributeFilter: ['data-ui-modal', 'data-environment-debug'] });
  publish();
  const timer = setInterval(publish, GameConfig.fp.movement_heartbeat_ms);
  return () => {
    clearInterval(timer);
    unsubscribe?.();
    modalObserver.disconnect();
    win.removeEventListener('keydown', keyDown, true);
    win.removeEventListener('keyup', keyUp, true);
    win.removeEventListener('blur', reset);
    win.removeEventListener('focus', reset);
    win.removeEventListener('pagehide', reset);
    win.removeEventListener('pageshow', reset);
    doc.removeEventListener('visibilitychange', reset);
    doc.removeEventListener('pointerlockchange', reset);
    doc.removeEventListener('pointerdown', pointerDown, true);
    keys.setActive(false);
    send({ type: 'sea/movement', source: 'browser', frame: keys.frame(Date.now()) });
  };
}
