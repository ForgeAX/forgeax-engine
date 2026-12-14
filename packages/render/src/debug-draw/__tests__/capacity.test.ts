// Staging capacity of the debug-draw source: growth, the hard cap, and what a frame over
// the cap hands the renderer.
import { vec3 } from '@forgeax/engine-math';
import { describe, expect, it, vi } from 'vitest';
import { DebugDrawSource, INITIAL_VERTEX_CAPACITY, MAX_VERTEX_CAPACITY } from '..';

const RED = [1, 0, 0, 1] as const;

describe('staging growth', () => {
  it('starts at 1024 vertices and doubles when a frame exceeds it', () => {
    expect(INITIAL_VERTEX_CAPACITY).toBe(1024);
    const source = new DebugDrawSource(INITIAL_VERTEX_CAPACITY, MAX_VERTEX_CAPACITY);
    for (let i = 0; i < INITIAL_VERTEX_CAPACITY / 2; i++)
      source.line(vec3.create(), vec3.create(1, 1, 1), RED);
    expect(source._stagingVertexCount).toBe(INITIAL_VERTEX_CAPACITY);
    source.line(vec3.create(), vec3.create(1, 1, 1), RED);
    expect(source._capacity).toBe(INITIAL_VERTEX_CAPACITY * 2);
    expect(source._stagingVertexCount).toBe(INITIAL_VERTEX_CAPACITY + 2);
  });
});

describe('hard cap', () => {
  it('is one million vertices', () => {
    expect(MAX_VERTEX_CAPACITY).toBe(1_000_000);
  });

  it('truncates a frame over the cap, warns once, and starts the next frame empty', () => {
    const source = new DebugDrawSource(10, 10);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) source.line(vec3.create(), vec3.create(1, 0, 0), RED);
      source.line(vec3.create(0, 1, 0), vec3.create(1, 1, 0), RED);
      source.aabb(vec3.create(-1, -1, -1), vec3.create(1, 1, 1), [0, 1, 0, 1]);
      expect(source._stagingVertexCount).toBe(10);
      expect(source._getVertexPosition(0)).toEqual([0, 0, 0]);
      expect(warn).toHaveBeenCalledTimes(1);

      const over = source.take();
      expect(over?.vertexCount).toBe(10);
      expect(over?.truncated).toBe(true);
      expect(source._stagingVertexCount).toBe(0);

      // The next frame fits: it is handed over whole and unmarked.
      source.line(vec3.create(), vec3.create(1, 0, 0), RED);
      const next = source.take();
      expect(next?.vertexCount).toBe(2);
      expect(next?.truncated).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);

      // A second overflowing frame warns again.
      for (let i = 0; i < 6; i++) source.line(vec3.create(), vec3.create(1, 0, 0), RED);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(source.take()?.truncated).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('hands nothing over when nothing was staged', () => {
    expect(new DebugDrawSource(10, 10).take()).toBeNull();
  });
});

describe('destroy', () => {
  it('stages nothing afterwards, warns once, and hands nothing over', () => {
    const source = new DebugDrawSource(10, 10);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      source.line(vec3.create(), vec3.create(1, 0, 0), RED);
      source.destroy();
      source.line(vec3.create(), vec3.create(1, 0, 0), RED);
      source.aabb(vec3.create(-1, -1, -1), vec3.create(1, 1, 1), RED);
      expect(source._stagingVertexCount).toBe(0);
      expect(source.take()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
