import type { CanvasInputBoundary } from '@forgeax/engine-input';
import { expect, it, vi } from 'vitest';
import type { EngineWorkspacePreview, EngineWorkspaceTarget } from '../workspace';
import { bindWorkspaceCameraEvents } from '../workspace-camera-events';

it('captures observer gestures over game UI only inside the canvas and retires document listeners', async () => {
  const win = new EventTarget();
  const attributes = new Map<string, string>();
  const canvas = Object.assign(new EventTarget(), {
    ownerDocument: { defaultView: win },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    focus: vi.fn(),
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({ left: 20, right: 120, top: 20, bottom: 120 }),
  }) as unknown as HTMLCanvasElement;
  let owner = 'game';
  const begin = vi.fn();
  const update = vi.fn();
  const target: EngineWorkspacePreview = {
    target: { targetId: 'target' } as EngineWorkspaceTarget,
    getCamera: () => ({ version: 0 }),
    beginCameraInteraction: begin,
    updateCameraDraft: update,
    abortCameraInteraction: vi.fn(),
  };
  const remove = bindWorkspaceCameraEvents(
    canvas,
    { owner: () => owner } as CanvasInputBoundary,
    target,
  );
  const pointer = (type = 'pointerdown', clientX = 30) =>
    Object.assign(new Event(type, { cancelable: true }), {
      button: 2,
      pointerId: 1,
      clientX,
      clientY: 30,
    });
  try {
    // A document event can originate from a game UI overlay, not the canvas.
    expect(win.dispatchEvent(pointer())).toBe(true);
    owner = 'preview';
    expect(win.dispatchEvent(pointer('pointerdown', 120))).toBe(true);
    expect(begin).not.toHaveBeenCalled();
    expect(win.dispatchEvent(pointer())).toBe(false);
    await vi.waitFor(() => expect(begin).toHaveBeenCalledOnce());
    win.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { code: 'KeyW' }));
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ input: { type: 'move', velocity: [0, 0, -4] } }),
      ),
    );
    expect(win.dispatchEvent(pointer('contextmenu'))).toBe(false);
    expect(win.dispatchEvent(pointer('contextmenu', 120))).toBe(true);
  } finally {
    await remove();
  }
  expect(win.dispatchEvent(pointer())).toBe(true);
  expect(win.dispatchEvent(pointer('contextmenu'))).toBe(true);
  expect(begin).toHaveBeenCalledOnce();
});

it('supports Play Eject picking, F focus, wheel dolly vs RMB speed, MMB pan, and Alt+LMB orbit', async () => {
  const win = new EventTarget();
  const attributes = new Map<string, string>();
  const canvas = Object.assign(new EventTarget(), {
    width: 1000,
    height: 500,
    ownerDocument: { defaultView: win },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    focus: vi.fn(),
    setPointerCapture: vi.fn(),
    getBoundingClientRect: () => ({
      left: 0,
      right: 500,
      top: 0,
      bottom: 250,
      width: 500,
      height: 250,
    }),
  }) as unknown as HTMLCanvasElement;
  const begin = vi.fn(async () => ({ interactionId: 'i1', version: 1 }));
  const update = vi.fn(async () => ({ version: 2 }));
  const commit = vi.fn(async () => ({ version: 3 }));
  const onPick = vi.fn();
  const onFocus = vi.fn();
  const target: EngineWorkspacePreview = {
    target: { targetId: 'play-target' } as EngineWorkspaceTarget,
    getCamera: () => ({ version: 1 }),
    beginCameraInteraction: begin,
    updateCameraDraft: update,
    commitCameraInteraction: commit,
    abortCameraInteraction: vi.fn(),
  };
  const remove = bindWorkspaceCameraEvents(
    canvas,
    { owner: () => 'preview' } as CanvasInputBoundary,
    target,
    { onPick, onFocus },
  );
  const ptr = (type: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Event(type, { cancelable: true }), {
      button: 0,
      pointerId: 1,
      clientX: 250,
      clientY: 125,
      movementX: 0,
      movementY: 0,
      altKey: false,
      ...extra,
    });
  try {
    // 1) Short LMB click emits backing-pixel pick coordinates
    win.dispatchEvent(ptr('pointerdown', { button: 0, clientX: 250, clientY: 125 }));
    win.dispatchEvent(ptr('pointerup', { button: 0, clientX: 251, clientY: 125 }));
    expect(onPick).toHaveBeenCalledWith({ targetId: 'play-target', x: 502, y: 250 });

    // 2) Drag > 4px cancels pick
    onPick.mockClear();
    win.dispatchEvent(ptr('pointerdown', { button: 0, clientX: 100, clientY: 100 }));
    win.dispatchEvent(ptr('pointermove', { button: 0, clientX: 120, clientY: 100 }));
    win.dispatchEvent(ptr('pointerup', { button: 0, clientX: 120, clientY: 100 }));
    expect(onPick).not.toHaveBeenCalled();

    // 3) KeyF emits focus
    win.dispatchEvent(
      Object.assign(new Event('keydown', { cancelable: true }), { code: 'KeyF', repeat: false }),
    );
    expect(onFocus).toHaveBeenCalledWith({ targetId: 'play-target' });

    // 4) Wheel without RMB emits dolly
    win.dispatchEvent(
      Object.assign(new Event('wheel', { cancelable: true }), {
        clientX: 250,
        clientY: 125,
        deltaY: -120,
        deltaMode: 0,
      }),
    );
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ input: expect.objectContaining({ type: 'dolly' }) }),
      ),
    );

    // 5) MMB drag emits pan
    update.mockClear();
    win.dispatchEvent(ptr('pointerdown', { button: 1, pointerId: 2 }));
    win.dispatchEvent(
      ptr('pointermove', { button: 1, pointerId: 2, movementX: 10, movementY: -5 }),
    );
    win.dispatchEvent(ptr('pointerup', { button: 1, pointerId: 2 }));
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ input: expect.objectContaining({ type: 'pan' }) }),
      ),
    );

    // 6) Alt+LMB drag emits orbit
    update.mockClear();
    win.dispatchEvent(ptr('pointerdown', { button: 0, altKey: true, pointerId: 3 }));
    win.dispatchEvent(
      ptr('pointermove', { button: 0, altKey: true, pointerId: 3, movementX: 8, movementY: 4 }),
    );
    win.dispatchEvent(ptr('pointerup', { button: 0, altKey: true, pointerId: 3 }));
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ input: expect.objectContaining({ type: 'orbit' }) }),
      ),
    );
  } finally {
    await remove();
  }
});
