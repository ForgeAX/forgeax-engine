import { HarborReference } from '../shared/game-config.ts';
import type { BoatBatch, DockedBoatPartKey } from './boat-hull.ts';

const { safety, motor, dash, hardtop, livery } = HarborReference.boat_finish;
type V = [number, number, number];
type Parts = Record<DockedBoatPartKey, BoatBatch>;
const tau = Math.PI * 2;

export function addHullStripes(parts: Parts, at: (z: number, drop: number) => V) {
  const path = livery.path;
  for (const side of [-1, 1]) {
    const band: V[][] = [],
      pinstripe: V[][] = [];
    for (let j = 1; j < path.length; j++) {
      const [z0, drop0, w0] = path[j - 1]!;
      const [z1, drop1, w1] = path[j]!;
      const steps = Math.ceil((livery.steps * (z1! - z0!)) / (path.at(-1)![0]! - path[0]![0]!));
      for (let i = j === 1 ? 0 : 1; i <= steps; i++) {
        const f = i / steps;
        const z = z0! + (z1! - z0!) * f;
        const drop = drop0! + (drop1! - drop0!) * f;
        const width = w0! + (w1! - w0!) * f;
        const point = (dy: number): V => {
          const [x, y] = at(z, drop + dy);
          return [side * (x + livery.lift), y, z];
        };
        band.push([point(-width), point(width)]);
        pinstripe.push([point(width + livery.gap), point(width + livery.gap + livery.hairline)]);
      }
    }
    parts.amber.smoothGrid(band, () => [side, 0, 0]);
    parts.hull.smoothGrid(pinstripe, () => [side, 0, 0]);
  }
}

// One orange ring, four retroreflective sectors and a separate grab line on the boarding side.
export function addLifeRing(parts: Parts, side: number) {
  const { center, radius, section, segments, angle, spokes, rope, handle, saddle } = safety;
  const point = (a: number, r: number, x = 0): V => [
    side * (center[0]! + x),
    center[1]! + Math.cos(a) * r,
    center[2]! + Math.sin(a) * r,
  ];
  const circle = (start: number, length: number, n: number, grab = false) =>
    Array.from({ length: n + 1 }, (_, i) => {
      const a = start + (length * i) / n;
      const bulge = grab ? section + (handle * (1 - Math.cos(a * spokes))) / 2 : 0;
      return point(a, radius + bulge);
    });
  parts.amber.tubePath(circle(0, tau, segments), section, 12, true);
  parts.rope.tubePath(circle(0, tau, segments), rope, 6, true);
  for (let i = 0; i < spokes; i++) {
    const a = (tau * i) / spokes;
    parts.hull.tubePath(circle(a - angle / 2, angle, Math.ceil((angle * segments) / tau)), section + rope / 2, 12);
    parts.stainless.tube(point(a, radius, -section * 2), point(a, radius), saddle);
  }
}

// Follow the actual elliptical cowling sections, including their different front and rear radii.
export function dressMotor(
  parts: Pick<Parts, 'amber' | 'motor_accent' | 'rub_rail'>,
  cx: number,
  cz: number,
  stations: readonly [number, number, number, number][],
) {
  const point = (y: number, a: number): V => {
    const j = stations.findIndex((row) => row[0] >= y);
    const low = stations[j - 1]!,
      high = stations[j]!;
    const radius = (i: number) => low[i]! + ((high[i]! - low[i]!) * (y - low[0])) / (high[0] - low[0]) + motor.offset;
    return [cx + Math.cos(a) * radius(1), y, cz + Math.sin(a) * radius(Math.sin(a) > 0 ? 2 : 3)];
  };
  const arc = (y: number, start: number, end: number, pitch = 0): V[] =>
    Array.from({ length: motor.segments + 1 }, (_, i) => {
      const a = start + ((end - start) * i) / motor.segments;
      return point(y + pitch * Math.sin(a), a);
    });
  const line = (b: BoatBatch, y: number, h: number) =>
    b.smoothGrid([arc(y, 0, tau, motor.tilt), arc(y + h, 0, tau, motor.tilt)], (_, __, p) => [p[0] - cx, 0, p[2] - cz]);
  line(parts.motor_accent, motor.bandY, motor.bandHeight);
  line(parts.amber, motor.bandY - motor.inset * 2, motor.inset);
  parts.rub_rail.tubePath(arc(motor.bootY, 0, tau), motor.bootR, 6, true);
  for (let i = 0; i < motor.vents; i++) {
    const span = motor.grilleSpan * (1 - i / motor.vents / 2);
    const row = arc(motor.ventY - i * motor.ventGap, Math.PI / 2 - span, Math.PI / 2 + span);
    parts.rub_rail.tubePath(row, motor.slat, 5);
  }
  const hose = motor.feed.map(([x, y, z]): V => [cx + x! * Math.sign(cx), y!, cz + z!]);
  parts.rub_rail.tubePath(hose, motor.feedR, 8);
}

// Two instrument faces share a tilted frame. The trace and radar marks are static inlays.
export function addInstruments(
  parts: Pick<Parts, 'screen' | 'console_dark' | 'stainless' | 'amber' | 'hull'>,
  y: number,
  z: number,
  pitch: number,
) {
  const { width: w, height: h, inset, depth, knob, trace, marks, rings } = dash;
  const sn = Math.sin(pitch),
    cs = Math.cos(pitch);
  for (const [index, x] of dash.screens.entries()) {
    const p = (dx: number, dy: number, dz = depth * 2): V => [x + dx, y + dy * cs + dz * sn, z + dy * sn - dz * cs];
    parts.console_dark.box(p(0, 0, depth), [w + inset, h + inset, depth], pitch);
    parts.screen.box(p(0, 0, depth * 1.5), [w, h, depth], pitch);
    const tick = (a: V, b: V, batch = parts.hull) => batch.tube(a, b, trace / 2, trace / 2, 4);
    for (let i = 0; i < dash.dials; i++) {
      const dx = (i / (dash.dials - 1) - 0.5) * (w - inset);
      parts.stainless.tube(p(dx, -h / 2 - inset, depth), p(dx, -h / 2 - inset), knob, knob, 8);
    }
    if (index === 0) {
      for (const r of rings) {
        const ring = Array.from({ length: marks * 2 + 1 }, (_, i) =>
          p(r * Math.cos((Math.PI * i) / marks), r * Math.sin((Math.PI * i) / marks)),
        );
        parts.hull.tubePath(ring, trace / 2, 4, true);
      }
      tick(p(0, 0), p(w / 4, h / 3), parts.amber);
      for (const s of [-1, 1]) tick(p((s * w) / 3, -h / 3), p((s * w) / 3, h / 3));
    } else {
      for (let i = 1; i < dash.grid; i++) {
        const y0 = h * (i / dash.grid - 0.5);
        tick(p(-w / 2, y0), p(w / 2, y0));
      }
      const echo = Array.from({ length: marks + 1 }, (_, i) =>
        p((i / marks - 0.5) * w, dash.scan * (Math.sin(i) + Math.cos(i / 2)), depth * 2 + trace),
      );
      parts.amber.tubePath(echo, trace, 5);
    }
  }
}

export function dressBench(navy: BoatBatch, y: number, z: number) {
  const { padWidth, padHeight, padDepth, piping, pitch, flutes, flute } = hardtop;
  const p = (x: number, h: number, d: number): V => [
    x,
    y + h * Math.cos(pitch) + d * Math.sin(pitch),
    z + h * Math.sin(pitch) - d * Math.cos(pitch),
  ];
  for (const s of [-1, 1]) {
    const h = s * (padHeight / 2 - padDepth / 4);
    const x = padWidth / 2 - padDepth / 4;
    navy.tube(p(-x, h, padDepth / 2), p(x, h, padDepth / 2), piping, piping, 6);
    for (let i = 1; i < flutes; i++) {
      const dx = (i / flutes - 0.5) * padWidth;
      const d = (s * padDepth) / 2;
      navy.tube(p(dx, -Math.abs(h), d), p(dx, Math.abs(h), d), flute, flute, 6);
    }
  }
}

export function addMarineRadio(parts: Parts, roofY: number) {
  const { position, size, pitch, chassis, readout, dial, frequencyBars, grille, buttons, depth } =
    HarborReference.boat_finish.radio;
  const [w, h, d] = chassis;
  const at = (x: number, y: number, z: number): V => [
    position[0]! + x,
    roofY + position[1]! + y * Math.cos(pitch) + z * Math.sin(pitch),
    position[2]! + y * Math.sin(pitch) - z * Math.cos(pitch),
  ];
  const face = size[2]! / 2 + d! / 2;
  parts.console_dark.box(at(0, 0, 0), size as V, pitch);
  parts.rub_rail.box(at(0, 0, face - d! / 2), chassis as V, pitch);
  parts.screen.box(at(0, depth, face), readout as V, pitch);
  for (let i = 0; i < frequencyBars; i++) {
    const f = i / frequencyBars;
    parts.hull.box(at((f - 0.5) * readout[0]! * 0.8, depth, face + depth), [depth, depth * (1 + f * 3), depth], pitch);
  }
  const cx = w! / 2 - dial * 2;
  for (let i = 0; i < grille; i++) {
    const x = cx + (i - (grille - 1) / 2) * depth * 1.5;
    parts.console_dark.box(at(x, 0, face), [depth, h! * 0.6, depth], pitch);
  }
  for (let i = 0; i < buttons; i++) {
    const x = (i - (buttons - 1) / 2) * dial;
    parts.motor_accent.box(at(x, -h! / 3, face), [dial / 2, depth, depth], pitch);
  }
  parts.stainless.tube(at(-cx, 0, face), at(-cx, 0, face + depth), dial, dial);
  parts.console_dark.tube(at(-cx, 0, face + depth), at(-cx, 0, face + d!), dial - depth / 2, dial - depth / 2);
  parts.amber.box(at(-cx, dial / 2, face + d!), [depth, dial / 2, depth], pitch);
}
