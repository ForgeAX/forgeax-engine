import { rotateMatrix } from '@forgeax/engine-modeling/recipes';
import { type Model, model, type Point2, sel } from '@forgeax/engine-modeling/edit';
import type { Tuple3 } from '@forgeax/engine-modeling';
/** Standard metric bolt size labels used by example scenes. */
export type MetricSize = 'M3' | 'M4' | 'M5' | 'M6' | 'M8' | 'M10' | 'M12' | 'M16' | 'M20';

/** Local hardware builder output matching the geometry, anchor, and dimension fields used by example assemblies. */
export interface LocalPart {
  readonly model: Model;
  readonly anchors: Readonly<Record<string, Tuple3>>;
  readonly dimensions: Readonly<Record<string, number>>;
}

function circle2d(radius: number, n: number, phase = 0): Point2[] {
  return Array.from({ length: n }, (_, i) => {
    const a = phase + (2 * Math.PI * i) / n;
    return [radius * Math.cos(a), radius * Math.sin(a)] as Point2;
  });
}

function metricDiameter(size: MetricSize): number {
  return Number(size.slice(1)) / 1000;
}

/** Hex-head bolt along +Y with head base at y = 0 and shank along -Y (matching historic bolt orientation). */
export function localHexBolt(o: {
  readonly size: MetricSize;
  readonly length: number;
  readonly segments?: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'bolt';
  const d = metricDiameter(o.size);
  const seg = o.segments ?? 16;
  const headH = d * 0.65;
  const acrossFlats = d * 1.6;
  const headR = acrossFlats / Math.sqrt(3);
  const m = model();
  const collarH = d * 0.1;
  m.cylinder({
    radiusTop: headR * 1.08,
    radiusBottom: headR * 1.08,
    height: collarH,
    radialSegments: seg,
    center: [0, collarH / 2, 0],
    label: `${name}-collar`,
    tag: name,
    material: 'steel',
  });
  m.cylinder({
    radiusTop: headR,
    radiusBottom: headR,
    height: headH,
    radialSegments: 6,
    center: [0, collarH + headH / 2 + d * 0.01, 0],
    label: `${name}-head`,
    tag: name,
    material: 'steel',
  });
  m.bevel(sel.createdBy(`${name}-head`).toEdges('contained'), {
    width: d * 0.08,
    segments: 2,
    label: `${name}-head-chamfer`,
  });
  const pitch = d * 0.18;
  const rings = Math.max(2, Math.min(8, Math.floor((o.length * 0.7) / pitch)));
  const profile: Point2[] = [[0, -o.length], [d * 0.42, -o.length]];
  for (let i = 0; i < rings; i++) {
    const y0 = -o.length + (i + 0.25) * pitch;
    profile.push([d * 0.42, y0], [d * 0.5, y0 + pitch * 0.4], [d * 0.42, y0 + pitch * 0.8]);
  }
  profile.push([d * 0.5, -d * 0.01], [0, -d * 0.01]);
  m.revolve({
    points: profile,
    segments: seg,
    label: `${name}-shank`,
    tag: name,
    material: 'steel',
  });
  return {
    model: m,
    anchors: { seat: [0, 0, 0], tip: [0, -o.length, 0] },
    dimensions: { diameter: d, headHeight: headH, length: o.length },
  };
}

/** Hex nut centered around the Y axis, base at y = 0. */
export function localHexNut(o: { readonly size: MetricSize; readonly name?: string }): LocalPart {
  const name = o.name ?? 'nut';
  const d = metricDiameter(o.size);
  const h = d * 0.8;
  const rOut = (d * 1.6) / Math.sqrt(3);
  const m = model();
  m.extrudePolygon({
    points: circle2d(rOut, 6),
    holes: [circle2d(d * 0.5, 16).reverse()],
    depth: h,
    label: `${name}-body`,
    tag: name,
    material: 'steel',
  });
  m.transform(sel.all(), rotateMatrix('x', -90));
  return {
    model: m,
    anchors: { seat: [0, 0, 0] },
    dimensions: { diameter: d, height: h },
  };
}

/** Flat washer centered on the Y axis, base at y = 0. */
export function localWasher(o: { readonly size: MetricSize; readonly name?: string }): LocalPart {
  const name = o.name ?? 'washer';
  const d = metricDiameter(o.size);
  const t = d * 0.16;
  const m = model();
  m.extrudePolygon({
    points: circle2d(d * 1.05, 24),
    holes: [circle2d(d * 0.53, 18).reverse()],
    depth: t,
    label: `${name}-body`,
    tag: name,
    material: 'steel',
  });
  m.transform(sel.all(), rotateMatrix('x', -90));
  return {
    model: m,
    anchors: { seat: [0, 0, 0] },
    dimensions: { diameter: d, thickness: t },
  };
}

/** Deep-groove ball bearing centered at origin with axis along Y. */
export function localBallBearing(o: {
  readonly bore: number;
  readonly outer: number;
  readonly width: number;
  readonly segments?: number;
  readonly balls?: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'bearing';
  const seg = o.segments ?? 24;
  const balls = o.balls ?? 8;
  const rIn = o.bore / 2;
  const rOut = o.outer / 2;
  const rMid = (rIn + rOut) / 2;
  const ringT = (rOut - rIn) * 0.24;
  const ballR = Math.min((rOut - rIn) * 0.21, o.width * 0.34);
  const m = model();
  m.extrudePolygon({
    points: circle2d(rIn + ringT, seg),
    holes: [circle2d(rIn, seg).reverse()],
    depth: o.width,
    label: `${name}-inner`,
    tag: name,
    material: 'steel',
  });
  m.extrudePolygon({
    points: circle2d(rOut, seg),
    holes: [circle2d(rOut - ringT, seg).reverse()],
    depth: o.width,
    label: `${name}-outer`,
    tag: name,
    material: 'steel',
  });
  m.transform(sel.all(), rotateMatrix('x', -90));
  m.transform(sel.all(), [1, 0, 0, 0, 0, 1, 0, -o.width / 2, 0, 0, 1, 0]);
  for (let i = 0; i < balls; i++) {
    const a = (2 * Math.PI * i) / balls;
    m.sphere({
      radius: ballR,
      widthSegments: 10,
      heightSegments: 8,
      center: [rMid * Math.cos(a), 0, rMid * Math.sin(a)],
      label: `${name}-ball-${i}`,
      tag: name,
      material: 'chrome',
    });
  }
  return {
    model: m,
    anchors: { center: [0, 0, 0] },
    dimensions: { bore: o.bore, outer: o.outer, width: o.width },
  };
}

/**
 * Hydraulic cylinder along +Y with base eye at y = 0 and rod eye at y = pinToPin.
 * Labels `${name}-barrel`, `${name}-eye`, `${name}-rod`, `${name}-rod-eye` match rig bindings.
 */
export function localHydraulicCylinder(o: {
  readonly bore: number;
  readonly rod: number;
  readonly stroke: number;
  readonly extension: number;
  readonly segments?: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'cylinder';
  const seg = o.segments ?? 20;
  const ext = Math.max(0, Math.min(1, o.extension));
  const eyeRadius = Math.max(o.bore * 0.45, o.rod * 0.7);
  const eyeThick = o.bore * 0.65;
  const endCap = o.bore * 0.45;
  const barrelLen = o.stroke + endCap * 2;
  const rodNeck = o.bore * 0.6;
  const fixed = eyeRadius * 2 + endCap * 2 + rodNeck;
  const pinToPin = fixed + o.stroke + ext * o.stroke;
  const barrelOuter = o.bore * 0.62;
  const gap = Math.max(0.0004, o.bore * 0.015);
  const barrelStart = eyeRadius + gap;
  const m = model();

  // Base eye (centered at y = 0, pin hole along Z).
  m.extrudePolygon({
    points: circle2d(eyeRadius, seg),
    holes: [circle2d(eyeRadius * 0.48, Math.max(12, Math.floor(seg * 0.75))).reverse()],
    depth: eyeThick,
    label: `${name}-eye`,
    tag: name,
    material: 'steel',
  });
  m.transform(sel.createdBy(`${name}-eye`), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -eyeThick / 2]);

  // Hollow barrel along +Y so the rod slides inside without self-intersection.
  const barrelInner = Math.max(o.rod / 2 + gap, o.bore * 0.45);
  const barrelEnd = barrelStart + barrelLen;
  m.revolve({
    points: [
      [0, barrelStart],
      [barrelOuter, barrelStart],
      [barrelOuter, barrelEnd],
      [barrelInner, barrelEnd],
      [barrelInner, barrelStart + endCap],
      [0, barrelStart + endCap],
    ],
    segments: seg,
    label: `${name}-barrel`,
    tag: name,
    material: 'paint',
  });

  // Rod extending from inside the hollow barrel bore to the rod eye.
  const rodStart = barrelStart + endCap + gap + ext * o.stroke;
  const rodEnd = pinToPin - eyeRadius - gap;
  const rodLen = Math.max(o.rod * 0.5, rodEnd - rodStart);
  m.cylinder({
    radiusTop: o.rod / 2,
    radiusBottom: o.rod / 2,
    height: rodLen,
    radialSegments: Math.max(12, Math.floor(seg * 0.75)),
    center: [0, rodStart + rodLen / 2, 0],
    label: `${name}-rod`,
    tag: name,
    material: 'chrome',
  });

  // Rod eye at y = pinToPin.
  m.extrudePolygon({
    points: circle2d(eyeRadius, seg),
    holes: [circle2d(eyeRadius * 0.48, Math.max(12, Math.floor(seg * 0.75))).reverse()],
    depth: eyeThick,
    label: `${name}-rod-eye`,
    tag: name,
    material: 'steel',
  });
  m.transform(sel.createdBy(`${name}-rod-eye`), [1, 0, 0, 0, 0, 1, 0, pinToPin, 0, 0, 1, -eyeThick / 2]);

  return {
    model: m,
    anchors: { baseEye: [0, 0, 0], rodEye: [0, pinToPin, 0] },
    dimensions: { pinToPin, eyeRadius, barrelLength: barrelLen },
  };
}

/** Helical coil spring along +Y starting at y = 0. */
export function localCoilSpring(o: {
  readonly radius: number;
  readonly wire: number;
  readonly pitch: number;
  readonly turns: number;
  readonly segments?: number;
  readonly wireSegments?: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'spring';
  const perTurn = o.segments ?? 16;
  const wireSeg = o.wireSegments ?? 8;
  const steps = Math.max(8, Math.round(o.turns * perTurn));
  const helix: Tuple3[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = t * o.turns * 2 * Math.PI;
    helix.push([o.radius * Math.cos(a), t * o.turns * o.pitch, o.radius * Math.sin(a)]);
  }
  const m = model();
  m.sweep({
    profile: circle2d(o.wire / 2, wireSeg),
    path: helix,
    label: `${name}-coil`,
    tag: name,
    material: 'steel',
  });
  return {
    model: m,
    anchors: { base: [0, 0, 0], top: [0, o.turns * o.pitch, 0] },
    dimensions: { height: o.turns * o.pitch, radius: o.radius },
  };
}

/** Spur gear centered at origin with axis along Z (width along Z). */
export function localGear(o: {
  readonly module: number;
  readonly teeth: number;
  readonly width: number;
  readonly bore?: number;
  readonly webHoles?: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'gear';
  const pitchRadius = (o.module * o.teeth) / 2;
  const rootR = Math.max(o.module * 0.8, pitchRadius - 1.2 * o.module);
  const tipR = pitchRadius + 0.95 * o.module;
  const outline: Point2[] = [];
  const step = (2 * Math.PI) / o.teeth;
  for (let i = 0; i < o.teeth; i++) {
    const a0 = i * step;
    const a1 = a0 + step * 0.16;
    const a2 = a0 + step * 0.34;
    const a3 = a0 + step * 0.5;
    const a4 = a0 + step * 0.66;
    outline.push(
      [rootR * Math.cos(a0), rootR * Math.sin(a0)],
      [rootR * Math.cos(a1), rootR * Math.sin(a1)],
      [tipR * Math.cos(a2), tipR * Math.sin(a2)],
      [tipR * Math.cos(a3), tipR * Math.sin(a3)],
      [rootR * Math.cos(a4), rootR * Math.sin(a4)],
    );
  }
  const holes: Point2[][] = [];
  const boreR = (o.bore ?? 0) / 2;
  if (boreR > 0 && boreR < rootR * 0.85) {
    holes.push(circle2d(boreR, 20).reverse());
  }
  const webCount = o.webHoles ?? 0;
  if (webCount > 0 && rootR > boreR + o.module * 4) {
    const ringR = (boreR + rootR) * 0.52;
    const holeR = Math.min((rootR - boreR) * 0.24, (2 * Math.PI * ringR) / (webCount * 3.2));
    if (holeR > o.module * 0.5) {
      for (let i = 0; i < webCount; i++) {
        const a = (2 * Math.PI * i) / webCount;
        const cx = ringR * Math.cos(a);
        const cy = ringR * Math.sin(a);
        holes.push(circle2d(holeR, 12).map(([x, y]): Point2 => [cx + x, cy + y]).reverse());
      }
    }
  }
  const m = model();
  m.extrudePolygon({
    points: outline,
    ...(holes.length > 0 ? { holes } : {}),
    depth: o.width,
    label: `${name}-body`,
    tag: name,
    material: 'steel',
  });
  m.transform(sel.all(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -o.width / 2]);
  return {
    model: m,
    anchors: { center: [0, 0, 0] },
    dimensions: { pitchRadius, width: o.width, teeth: o.teeth },
  };
}

/** Linear gear rack along +X with teeth pointing toward +Y and width centered on Z. */
export function localRack(o: {
  readonly module: number;
  readonly teeth: number;
  readonly width: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'rack';
  const pitch = Math.PI * o.module;
  const totalLen = o.teeth * pitch;
  const baseY = -o.module * 3.2;
  const rootY = -1.2 * o.module;
  const tipY = 0.95 * o.module;
  const pts: Point2[] = [[0, baseY], [totalLen, baseY], [totalLen, rootY]];
  for (let i = o.teeth - 1; i >= 0; i--) {
    const x0 = i * pitch;
    pts.push(
      [x0 + pitch * 0.84, rootY],
      [x0 + pitch * 0.66, tipY],
      [x0 + pitch * 0.34, tipY],
      [x0 + pitch * 0.16, rootY],
    );
  }
  pts.push([0, rootY]);
  const m = model();
  m.extrudePolygon({
    points: pts,
    depth: o.width,
    label: `${name}-body`,
    tag: name,
    material: 'steel',
  });
  m.transform(sel.all(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -o.width / 2]);
  return {
    model: m,
    anchors: { start: [0, 0, 0], end: [totalLen, 0, 0] },
    dimensions: { length: totalLen, pitch },
  };
}

/**
 * Butt hinge with pin axis along Y from y = 0 to y = length.
 * Leaf A extends along +X; leaf B is tagged `${name}-b` and rotated by `openAngle` around Y.
 */
export function localHinge(o: {
  readonly length: number;
  readonly leafWidth: number;
  readonly thickness: number;
  readonly pin: number;
  readonly openAngle?: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'hinge';
  const open = o.openAngle ?? 180;
  const rPin = o.pin / 2;
  const boreR = rPin * 1.06;
  const rKnuckle = rPin * 1.5;
  const gap = Math.max(0.0003, o.pin * 0.04);
  const m = model();

  // Pin along Y.
  m.cylinder({
    radiusTop: rPin,
    radiusBottom: rPin,
    height: o.length + o.pin * 0.4,
    radialSegments: 16,
    center: [0, o.length / 2, 0],
    label: `${name}-pin`,
    tag: name,
    material: 'chrome',
  });

  // Leaf A (carrier side, +X) and 2 bored knuckles.
  m.box({
    size: [o.leafWidth, o.length, o.thickness],
    center: [rKnuckle + gap + o.leafWidth / 2, o.length / 2, 0],
    label: `${name}-leaf-a`,
    tag: name,
    material: 'steel',
  });
  for (const [y0, h] of [
    [0, o.length * 0.28],
    [o.length * 0.72, o.length * 0.28],
  ] as const) {
    const kn = model();
    kn.extrudePolygon({
      points: circle2d(rKnuckle, 16),
      holes: [circle2d(boreR, 16).reverse()],
      depth: h,
      label: `${name}-knuckle-a`,
      tag: name,
      material: 'steel',
    });
    kn.transform(sel.all(), rotateMatrix('x', -90));
    m.append(kn, { translate: [0, y0, 0] });
  }

  // Leaf B (moving side) and central bored knuckle, tagged `${name}-b`.
  const b = model();
  b.box({
    size: [o.leafWidth, o.length, o.thickness],
    center: [rKnuckle + gap + o.leafWidth / 2, o.length / 2, 0],
    label: `${name}-leaf-b`,
    tag: `${name}-b`,
    material: 'steel',
  });
  const knB = model();
  knB.extrudePolygon({
    points: circle2d(rKnuckle, 16),
    holes: [circle2d(boreR, 16).reverse()],
    depth: o.length * 0.36,
    label: `${name}-knuckle-b`,
    tag: `${name}-b`,
    material: 'steel',
  });
  knB.transform(sel.all(), rotateMatrix('x', -90));
  b.append(knB, { translate: [0, o.length * 0.32, 0] });
  b.transform(sel.all(), rotateMatrix('y', open));
  m.append(b, { tag: name });

  return {
    model: m,
    anchors: { axisBottom: [0, 0, 0], axisTop: [0, o.length, 0] },
    dimensions: { length: o.length, leafWidth: o.leafWidth },
  };
}

/**
 * Linear slide rail along +Z (0..length), carriage centered at `carriageCenter` along Z.
 * Carriage parts carry labels `${name}-carriage`, `${name}-seal-a`, `${name}-seal-b`.
 */
export function localSlideRail(o: {
  readonly length: number;
  readonly width: number;
  readonly carriage: number;
  readonly position?: number;
  readonly name?: string;
}): LocalPart {
  const name = o.name ?? 'rail';
  const pos = Math.max(0, Math.min(1, o.position ?? 0));
  const railH = o.width * 0.65;
  const sealT = o.width * 0.14;
  const gap = Math.max(0.0003, o.width * 0.02);
  const carH = o.width * 0.72;
  const carY = railH + gap + carH / 2;
  const margin = o.carriage / 2 + sealT + gap + o.width * 0.2;
  const carriageCenter = margin + pos * Math.max(0, o.length - 2 * margin);
  const m = model();

  m.box({
    size: [o.width, railH, o.length],
    center: [0, railH / 2, o.length / 2],
    label: `${name}-rail`,
    tag: name,
    material: 'steel',
  });
  m.box({
    size: [o.width * 1.45, carH, o.carriage],
    center: [0, carY, carriageCenter],
    label: `${name}-carriage`,
    tag: name,
    material: 'paint',
  });
  m.box({
    size: [o.width * 1.48, carH * 0.96, sealT],
    center: [0, carY, carriageCenter - o.carriage / 2 - gap - sealT / 2],
    label: `${name}-seal-a`,
    tag: name,
    material: 'rubber',
  });
  m.box({
    size: [o.width * 1.48, carH * 0.96, sealT],
    center: [0, carY, carriageCenter + o.carriage / 2 + gap + sealT / 2],
    label: `${name}-seal-b`,
    tag: name,
    material: 'rubber',
  });
  return {
    model: m,
    anchors: { start: [0, 0, 0], carriage: [0, carY, carriageCenter] },
    dimensions: { length: o.length, carriageCenter },
  };
}
