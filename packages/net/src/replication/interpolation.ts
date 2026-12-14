import type { Component } from '@forgeax/engine-ecs';
import { componentSchema } from '@forgeax/engine-ecs/internal';
import { err, ok, type Result } from '@forgeax/engine-types';
import { NetError } from './errors';
import type { ReplicationProfile } from './profile';

/** `rotation` is a unit quaternion blended along the shorter arc. */
export type ReplicaFieldBlend = 'linear' | 'rotation';

export interface ReplicaInterpolationSpec {
  readonly component: Component;
  /** Numeric scalar or fixed-length numeric array fields of `component`. */
  readonly fields: Readonly<Record<string, ReplicaFieldBlend>>;
  /** Time to move from the shown value to a newly accepted one: the interval between changes. */
  readonly seconds: number;
  /** A change between accepted values larger than this, in any element of a linear field, is shown at once. */
  readonly snapDistance?: number;
}

interface FieldLayout {
  readonly name: string;
  readonly blend: ReplicaFieldBlend;
  readonly offset: number;
  /** Zero for a scalar field. */
  readonly length: number;
}

interface ComponentLayout {
  readonly fields: readonly FieldLayout[];
  readonly width: number;
  readonly seconds: number;
  readonly snapDistance: number;
}

/** A validated presentation policy for one replica. It never reaches the wire. */
export interface ReplicaInterpolation {
  readonly layouts: ReadonlyMap<Component, ComponentLayout>;
}

/** A presented component: scalars as numbers, array fields as arrays reused between reads. */
export type ReplicaPresentedValue = Readonly<Record<string, number | readonly number[]>>;

const NUMERIC = '(?:f32|f64|i32|u32|i16|u16|i8|u8)';
const SCALAR = new RegExp(`^${NUMERIC}$`);
const FIXED_ARRAY = new RegExp(`^array<${NUMERIC}, (\\d+)>$`);

export function defineReplicaInterpolation(
  profile: ReplicationProfile,
  specs: readonly ReplicaInterpolationSpec[],
): Result<ReplicaInterpolation, NetError> {
  const invalid = (component: string, reason: string): Result<never, NetError> =>
    err(
      new NetError({
        code: 'schema-invalid',
        expected: 'numeric fields of a component in the replication profile',
        hint: 'interpolate only numeric scalar or fixed-length numeric array fields, and quaternions as rotation',
        detail: { component, reason },
      }),
    );
  const layouts = new Map<Component, ComponentLayout>();
  for (const spec of specs) {
    const name = spec.component.name;
    if (!profile.components.includes(spec.component) || layouts.has(spec.component))
      return invalid(name, 'component is not in the profile or is listed twice');
    if (!(spec.seconds > 0) || !Number.isFinite(spec.seconds))
      return invalid(name, 'seconds must be positive and finite');
    const snapDistance = spec.snapDistance ?? Number.POSITIVE_INFINITY;
    if (!(snapDistance > 0)) return invalid(name, 'snapDistance must be positive');
    const schema = componentSchema(spec.component) as Readonly<Record<string, string>>;
    const fields: FieldLayout[] = [];
    let width = 0;
    for (const [field, blend] of Object.entries(spec.fields)) {
      const type = Object.hasOwn(schema, field) ? schema[field] : undefined;
      const length =
        type === undefined ? -1 : SCALAR.test(type) ? 0 : Number(FIXED_ARRAY.exec(type)?.[1] ?? -1);
      if (length < 0) return invalid(name, `field ${field} is not numeric with a fixed length`);
      if (blend === 'rotation' && length !== 4)
        return invalid(name, `rotation field ${field} must hold four elements`);
      fields.push({ name: field, blend, offset: width, length });
      width += Math.max(1, length);
    }
    if (fields.length === 0) return invalid(name, 'no fields selected');
    layouts.set(spec.component, { fields, width, seconds: spec.seconds, snapDistance });
  }
  return ok({ layouts });
}

interface Track {
  readonly from: Float64Array;
  readonly to: Float64Array;
  readonly shown: Record<string, number | number[]>;
  start: number;
}

/**
 * Presentation of accepted replica values. The World keeps what the authority
 * sent; a track blends from the value last shown to the accepted one, so a
 * late or early packet never moves the shown value backwards or makes it jump.
 * State is one track per replicated entity and interpolated component.
 */
export class ReplicaPresentation {
  readonly #layouts: ReadonlyMap<Component, ComponentLayout>;
  readonly #tracks = new Map<number, Map<Component, Track>>();
  #clock = 0;

  constructor(interpolation: ReplicaInterpolation) {
    this.#layouts = interpolation.layouts;
  }

  advance(deltaSeconds: number): void {
    if (deltaSeconds > 0) this.#clock += deltaSeconds;
  }

  /** Retarget the track at the value the World now holds for an accepted upsert. */
  accept(id: number, component: Component, value: Readonly<Record<string, unknown>>): void {
    const layout = this.#layouts.get(component);
    if (layout === undefined) return;
    let tracks = this.#tracks.get(id);
    if (tracks === undefined) {
      tracks = new Map();
      this.#tracks.set(id, tracks);
    }
    let track = tracks.get(component);
    const first = track === undefined;
    if (track === undefined) {
      track = {
        from: new Float64Array(layout.width),
        to: new Float64Array(layout.width),
        shown: Object.fromEntries(
          layout.fields.map((field) => [
            field.name,
            field.length === 0 ? 0 : new Array<number>(field.length).fill(0),
          ]),
        ),
        start: this.#clock,
      };
      tracks.set(component, track);
    } else this.#blend(layout, track, track.from);
    const { from, to } = track;
    let snap = first;
    for (const field of layout.fields) {
      const source = value[field.name] as number | ArrayLike<number>;
      const end = field.offset + Math.max(1, field.length);
      for (let at = field.offset; at < end; at++) {
        const accepted = Number(typeof source === 'number' ? source : source[at - field.offset]);
        // Measured between accepted values, so blend progress cannot turn a step into a snap.
        if (field.blend === 'linear' && Math.abs(accepted - (to[at] ?? 0)) > layout.snapDistance)
          snap = true;
        to[at] = accepted;
      }
      if (field.blend !== 'rotation') continue;
      // q and -q are one rotation: keep the end on the start's side for the shorter arc.
      let dot = 0;
      for (let at = field.offset; at < end; at++) dot += (from[at] ?? 0) * (to[at] ?? 0);
      if (dot < 0) for (let at = field.offset; at < end; at++) to[at] = -(to[at] ?? 0);
    }
    if (snap) from.set(to);
    track.start = this.#clock;
  }

  /** The value to show now. The returned record is reused by the next read of the same row. */
  present(id: number, component: Component): ReplicaPresentedValue | undefined {
    const track = this.#tracks.get(id)?.get(component);
    const layout = this.#layouts.get(component);
    if (track === undefined || layout === undefined) return undefined;
    const value = this.#blend(layout, track, scratch(layout.width));
    for (const field of layout.fields) {
      if (field.length === 0) {
        track.shown[field.name] = value[field.offset] ?? 0;
        continue;
      }
      const out = track.shown[field.name] as number[];
      let norm = 1;
      if (field.blend === 'rotation') {
        norm = 0;
        for (let at = 0; at < 4; at++) norm += (value[field.offset + at] ?? 0) ** 2;
        norm = Math.sqrt(norm) || 1;
      }
      for (let at = 0; at < field.length; at++) out[at] = (value[field.offset + at] ?? 0) / norm;
    }
    return track.shown;
  }

  drop(id: number, component?: Component): void {
    if (component === undefined) this.#tracks.delete(id);
    else this.#tracks.get(id)?.delete(component);
  }

  clear(): void {
    this.#tracks.clear();
  }

  /** Write the blended values at the current time into `out`, which may be `track.from`. */
  #blend(layout: ComponentLayout, track: Track, out: Float64Array): Float64Array {
    const t = Math.min(1, (this.#clock - track.start) / layout.seconds);
    for (let at = 0; at < layout.width; at++) {
      const from = track.from[at] ?? 0;
      out[at] = from + ((track.to[at] ?? 0) - from) * t;
    }
    return out;
  }
}

let shared = new Float64Array(16);
function scratch(width: number): Float64Array {
  if (shared.length < width) shared = new Float64Array(width);
  return shared;
}
