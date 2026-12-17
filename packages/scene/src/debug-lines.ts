// World-owned debug line layers. Any system may publish a named layer of colored line
// segments; the renderer draws every layer over the scene. A layer stays visible until its
// owner replaces or clears it, so producers that run at a fixed step do not flicker.

import { defineResource, type World } from '@forgeax/engine-ecs';

/** Floats per line vertex: position xyz followed by color rgba. Two vertices make a line. */
export const DEBUG_LINE_VERTEX_FLOATS = 7;

interface DebugLineLayer {
  vertices: Float32Array;
  floatCount: number;
}

export class DebugLineLayers {
  private readonly layers = new Map<string, DebugLineLayer>();
  private total = 0;
  /** Advances whenever any layer changes; consumers redraw only then. */
  revision = 0;

  /**
   * Replace a layer. `vertices` is borrowed, not copied: keep it alive and unchanged until the
   * next `replace` or `clear` of the same layer. `floatCount` must be a multiple of 14.
   */
  replace(layer: string, vertices: Float32Array, floatCount = vertices.length): void {
    const usable = Math.min(floatCount, vertices.length);
    const whole = usable - (usable % (DEBUG_LINE_VERTEX_FLOATS * 2));
    const existing = this.layers.get(layer);
    if (existing === undefined) {
      if (whole === 0) return;
      this.layers.set(layer, { vertices, floatCount: whole });
      this.total += whole;
    } else {
      this.total += whole - existing.floatCount;
      existing.vertices = vertices;
      existing.floatCount = whole;
    }
    this.revision += 1;
  }

  clear(layer: string): void {
    const existing = this.layers.get(layer);
    if (existing === undefined) return;
    this.total -= existing.floatCount;
    this.layers.delete(layer);
    this.revision += 1;
  }

  /** Floats across all layers. */
  get floatCount(): number {
    return this.total;
  }

  /** Copy every layer into `out`, which must hold `floatCount` floats. Returns floats written. */
  compose(out: Float32Array): number {
    let offset = 0;
    for (const layer of this.layers.values()) {
      if (offset + layer.floatCount > out.length) break;
      out.set(layer.vertices.subarray(0, layer.floatCount), offset);
      offset += layer.floatCount;
    }
    return offset;
  }
}

export const DebugLines = defineResource<DebugLineLayers>('DebugLines');

/** The World's debug line layers, created on first use. */
export function debugLines(world: World): DebugLineLayers {
  if (world.hasResource(DebugLines)) return world.getResource<DebugLineLayers>(DebugLines);
  const layers = new DebugLineLayers();
  world.insertResource(DebugLines, layers);
  return layers;
}
