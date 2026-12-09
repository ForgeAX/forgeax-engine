import { World } from '@forgeax/engine-ecs';
import { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
import { describe, expect, it } from 'vitest';
import { defaultAssetDecoderContributions } from '../asset-contributions';
import { createRenderer as createRuntimeRenderer } from '../createRenderer';
import { requireRenderer } from './renderer-test-utils';

/** A canvas object that grants no context of any kind. */
function contextlessCanvas(): HTMLCanvasElement {
  return { width: 64, height: 64, getContext: () => null } as unknown as HTMLCanvasElement;
}

describe('runtime renderer assembly contract', () => {
  it('assembles each built-in decoder kind once', () => {
    const kinds = defaultAssetDecoderContributions.map((contribution) => contribution.kind.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  it('returns a Result that unwraps to a renderer without backend, ready or assets properties', async () => {
    const created = await createRuntimeRenderer(null, {}, { shaderManifestUrl: undefined });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.value.inspect().state).toBe('alive');
    expect(created.value).not.toHaveProperty('backend');
    expect(created.value).not.toHaveProperty('ready');
    expect(created.value).not.toHaveProperty('assets');
    await created.value.dispose();
  });

  it('binds a World lease to a submitted frame receipt', async () => {
    const renderer = await requireRenderer(null, {}, { shaderManifestUrl: undefined });
    const world = new World();
    const attached = renderer.attach(world);
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    expect(world.update(1 / 60).ok).toBe(true);
    const frame = renderer.draw({ source: attached.value });
    expect(frame.ok).toBe(true);
    if (frame.ok) {
      const observed = await renderer.observe(frame.value, { include: ['timings'] });
      expect(observed.ok).toBe(true);
    }
    await renderer.dispose();
  });

  it('reports construction failures through Result and keeps lifecycle signals public', async () => {
    const created = await createRuntimeRenderer(contextlessCanvas(), {});
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.error).toBeInstanceOf(EngineEnvironmentError);

    const renderer = await requireRenderer(null, {}, { shaderManifestUrl: undefined });
    const events: Array<{ kind: string; current: string | undefined }> = [];
    const unsubscribe = renderer.subscribe((event) => {
      events.push({
        kind: event.kind,
        current: event.kind === 'state-changed' ? event.current : undefined,
      });
    });

    expect(renderer.releaseSurface().ok).toBe(true);
    expect(renderer.inspect().surface).toBe('released');
    expect(renderer.restoreSurface().ok).toBe(true);
    expect(renderer.inspect().surface).toBe('available');
    const recovery = await renderer.recover();
    expect(recovery.ok).toBe(false);
    if (!recovery.ok) expect(recovery.error.code).toBe('renderer-state-invalid');

    expect((await renderer.dispose()).ok).toBe(true);
    expect(events).toContainEqual({ kind: 'state-changed', current: 'disposed' });
    unsubscribe();
    expect((await renderer.dispose()).ok).toBe(true);
  });
});
