import { ok, type Result } from '@forgeax/engine-types';
import type { ModelingError } from '../errors';
import type { LoopEdge, ShapeAssembler } from './assembler';
import type { Coedge, Curve, Face, Shape, Surface } from './types';
import type { P3 } from './vec';

/** Carries one input solid's surfaces, curves and edges into the output assembler, once each. */
export class Copier {
  private readonly surfaces = new Map<number, number>();
  private readonly curves = new Map<number, number>();
  private readonly edges = new Map<number, number>();

  private readonly src: Shape;
  private readonly asm: ShapeAssembler;

  constructor(src: Shape, asm: ShapeAssembler) {
    this.src = src;
    this.asm = asm;
  }

  surface(s: number): number {
    const known = this.surfaces.get(s);
    if (known !== undefined) return known;
    const id = this.asm.surface(this.src.surfaces[s] as Surface);
    this.surfaces.set(s, id);
    return id;
  }

  /** Makes this solid's edge `src` reuse an already copied output edge, for coincident bore circles. */
  alias(src: number, out: number): void {
    this.edges.set(src, out);
  }

  edge(e: number): number {
    const known = this.edges.get(e);
    if (known !== undefined) return known;
    const ed = this.src.edges[e] as Shape['edges'][number];
    let id: number;
    if (ed.curve < 0) {
      id = this.asm.degenerateEdge(this.asm.vertex(this.src.vertices[ed.v0]?.p ?? [0, 0, 0]));
    } else {
      let cid = this.curves.get(ed.curve);
      if (cid === undefined) {
        cid = this.asm.curve(this.src.curves[ed.curve] as Curve);
        this.curves.set(ed.curve, cid);
      }
      id = this.asm.edge(cid, ed.t0, ed.t1);
    }
    this.edges.set(e, id);
    return id;
  }

  loopEdges(loop: number, preserveTrims = false): LoopEdge[] {
    const l = this.src.loops[loop];
    return (l?.coedges ?? []).map((c) => {
      const co = this.src.coedges[c] as Coedge;
      const edge = this.edge(co?.edge ?? -1);
      return preserveTrims ? { edge, pcurve: co.pcurve } : { edge };
    });
  }

  /** Carry an entire unchanged boundary and its face provenance through a Boolean operation. */
  face(input: Face, reversed: boolean, preserveTrims = false): Result<number, ModelingError> {
    const surface = this.surface(input.surface);
    const loops: number[] = [];
    for (const l of input.loops) {
      const loop = this.asm.loop(
        surface,
        this.loopEdges(l, preserveTrims),
        this.src.loops[l]?.outer ?? true,
      );
      if (!loop.ok) return loop;
      loops.push(loop.value);
    }
    return ok(this.asm.face(surface, loops, reversed, input.label, input.role));
  }

  /** Mean of the directed boundary start points, preserving the loop and coedge order. */
  boundaryCenter(face: Face): P3 | undefined {
    let x = 0,
      y = 0,
      z = 0,
      count = 0;
    for (const l of face.loops) {
      for (const ci of this.src.loops[l]?.coedges ?? []) {
        const co = this.src.coedges[ci] as Coedge;
        const edge = this.src.edges[co.edge];
        const p = this.src.vertices[(co.reversed ? edge?.v1 : edge?.v0) ?? 0]?.p;
        if (p !== undefined) {
          x += p[0];
          y += p[1];
          z += p[2];
        }
        count++;
      }
    }
    return count === 0 ? undefined : [x / count, y / count, z / count];
  }
}
