import { HarborReference as cfg } from '../shared/game-config.ts';
import { Batches, plus, minus, times, normalize, cross, vec, type Vec } from './reference-mesh.ts';

const c = cfg.human;
const { mesh: tess, scarf, gear, hat, beard, locks, face } = cfg.crew_detail;
export type Role = 'guide' | 'outfitter' | 'buyer';
type Cloth = keyof typeof cfg.crew_detail.guide.materials;
type Front = (x: number, y: number, depth?: number) => Vec;
type Path = (t: number) => Vec;
const tau = Math.PI * 2;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (x: number) => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};

export function crewMaterials(role: Role) {
  return Array.from(
    new Set([
      ...Object.values(cfg.crew_detail[role].materials),
      gear.fitting,
      ...(role === 'buyer' ? [gear.apronColor] : []),
    ]),
  );
}

export function tailor(batches: Batches, role: Role) {
  const style = cfg.crew_detail[role];
  const mesh = (key: Cloth) => batches.get(style.materials[key]);
  const brass = batches.get(gear.fitting);
  const amber = role === 'buyer' ? batches.get(gear.apronColor) : mesh('guide_patch');

  // Share successive rings along a curved seam. No hidden end caps between stitches.
  function cord(key: Cloth, path: Path, radius: number, count = tess.loops, taper = false) {
    const b = mesh(key);
    let axis: Vec | undefined;
    const base = b.vertices.length / 8;
    const sides = tess.stitches;
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const p = path(t);
      const dir = normalize(minus(path(Math.min(1, t + 1 / count)), path(Math.max(0, t - 1 / count))));
      const side = normalize(cross(dir, axis ?? (Math.abs(dir[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0])));
      axis = cross(side, dir);
      const r = radius * (taper ? Math.sqrt(Math.sin(Math.PI * t)) : 1);
      for (let j = 0; j <= sides; j++) {
        const a = (tau * j) / sides;
        const n = plus(times(axis, Math.cos(a)), times(side, Math.sin(a)));
        b.vertices.push(...plus(p, times(n, r)), ...n, j / sides, t);
        if (i && j) {
          const k = base + i * (sides + 1) + j;
          b.indices.push(k - sides - 2, k - sides - 1, k, k - sides - 2, k, k - 1);
        }
      }
    }
  }

  function hairdo(faceZ: (x: number, y: number) => number) {
    const hair = mesh('hair');
    hair.ellipsoid(vec(locks.bun), vec(locks.size), tess.loops, tess.faceSteps);
    amber.ellipsoid(vec(locks.tie), times(vec(locks.size), 0.85), tess.segments, tess.small);
    // Swept fringe follows the forehead. The part is offset from the centre line.
    for (let j = 0; j < locks.strands; j++) {
      const f = j / (locks.strands - 1);
      const path = (u: number): Vec => {
        const a = (Math.PI * u) / 2;
        const x = mix(-locks.sweep, locks.temple[0]!, Math.sin(a)) * (1 - f / 8);
        const y = locks.fringeY + (locks.sweep * (f - u * u)) / 2 - locks.volume * Math.sin(Math.PI * u);
        return [x, y, faceZ(x, y) - (locks.volume * Math.sin(Math.PI * u)) / 2];
      };
      cord('hair', path, locks.volume, tess.loops, true);
    }
    for (const side of [-1, 1]) {
      cord(
        'hair',
        (t) => [
          side * (locks.temple[0]! + (Math.sin(t * Math.PI) * locks.taper) / 2),
          mix(locks.fringeY, c.mouth_center[1]!, t),
          locks.temple[2]! - locks.taper * Math.sin(t * tau),
        ],
        locks.taper,
        tess.loops,
        true,
      );
      const p: Vec = [side * face.ear[0]!, face.ear[1]! - face.earSize[1]!, face.ear[2]!];
      brass.ellipsoid(p, [gear.button, gear.button, gear.button], tess.small, tess.edge);
    }
  }

  function headwear() {
    const knit = role === 'buyer';
    const [rx, ry, rz] = hat.radii;
    const dome = (a: number, v: number, lift: number): Vec => {
      const t = (v * Math.PI) / 2;
      const rib = Math.cos(a * (knit ? hat.ribs : hat.panelCount)) * hat.rib;
      const r = Math.cos(t);
      return [
        (rx! + rib + lift) * Math.cos(a) * r,
        hat.base + (ry! + lift) * Math.sin(t),
        (rz! + rib + lift) * Math.sin(a) * r,
      ];
    };
    const cap = mesh('guide_trim');
    cap.surface((u, v) => dome(tau * u, v, 0), knit ? hat.ribs * 2 : tess.loops * 2, tess.faceSteps, true);
    const band = (a: number, v: number): Vec => {
      const roll = hat.rib * (2 + Math.sin(v * Math.PI) + (knit ? Math.cos(hat.ribs * a) : 0));
      return [
        (rx! + roll) * Math.cos(a),
        hat.base + (v - 1 / 2) * (knit ? hat.cuff : gear.band),
        (rz! + roll) * Math.sin(a),
      ];
    };
    cap.surface((u, v) => band(tau * u, v), hat.ribs * 2, tess.edge, true);
    cord('guide_trim', (t) => band(tau * t, 0), gear.stitch * 2, tess.loops * 2);
    if (!knit) {
      for (let j = 0; j < hat.panelCount; j++) {
        cord('guide_trim', (t) => dome((tau * j) / hat.panelCount, t, hat.rib), hat.rib);
      }
      const brim = (u: number, v: number): Vec => {
        const x = 2 * u - 1,
          arc = Math.sqrt(1 - x * x);
        return [hat.visorWidth * x, hat.base - hat.visorDrop * (x * x + v / 2), -arc * (rz! + hat.brim * v)];
      };
      cap.surface(brim, tess.loops * 2, tess.edge);
      cord('guide_trim', (t) => brim(t, 1), gear.stitch * 2, tess.loops * 2);
      cord('guide_patch', (t) => plus(brim(t, 0.9), [0, gear.stitch, 0]), gear.stitch, tess.loops * 2);
      cap.ellipsoid([0, hat.base + ry!, 0], [hat.topButton, hat.topButton, hat.topButton], tess.small, tess.edge);
    }
    const cy = hat.base + (knit ? 0 : hat.badge * 1.5);
    const z = -rz! + (knit ? -hat.rib * 3 : 0);
    amber.ellipsoid([0, cy, z], [hat.badge, hat.badge, hat.topButton], tess.segments, tess.small);
    const r = hat.badge / 2;
    // Compass rose stamped into the front patch.
    for (const s of [-1, 1]) {
      const p: Vec = [0, cy + s * r, z - hat.topButton - hat.rib];
      mesh('white').triangle(p, [(-s * r) / 2, cy, p[2]], [(s * r) / 2, cy, p[2]]);
    }
  }

  function facialHair(faceZ: (x: number, y: number) => number, skull: (a: number, y: number) => Vec) {
    const full = role === 'buyer';
    const hair = mesh('hair');
    const y0 = c.head_profile[0]![0]!;
    const trim = full ? beard.thickness : beard.thickness / 3;
    hair.surface(
      (u, v) => {
        const f = u * 2 - 1;
        const y = mix(y0, mix(beard.lip, beard.side, f ** 4), v);
        const a = (f * Math.PI) / 2 - Math.PI / 2;
        const depth = trim * (1 + Math.cos(u * tau * beard.waves) / 8) * (1 - v ** 4);
        return plus(skull(a, y), [Math.cos(a) * depth, -(y0 - beard.chin + trim) * (1 - v), Math.sin(a) * depth]);
      },
      tess.loops * 2,
      tess.faceSteps,
      true,
    );
    for (const s of [-1, 1]) {
      cord(
        'hair',
        (t) => {
          const x = s * c.mouth_width_m * t * 1.28;
          const y = c.mouth_center[1]! + beard.moustache * (1.52 - t * t);
          return [x, y, faceZ(x, y) - beard.moustache / 2];
        },
        full ? beard.moustache : beard.moustache / 2,
        tess.faceSteps,
        true,
      );
    }
    if (full) return;
    for (const s of [-1, 1]) {
      cord(
        'metal',
        (t) => [
          s * c.eye_spacing_m + beard.lens[0]! * Math.cos(tau * t),
          c.eyes_y_m + beard.lens[1]! * Math.sin(tau * t),
          beard.glassesZ,
        ],
        beard.frame,
        tess.loops,
      );
      const edge = c.eye_spacing_m + beard.lens[0]!;
      cord(
        'metal',
        (t) => [
          s * mix(edge, face.ear[0]!, Math.sin((Math.PI * t) / 2)),
          gear.lensBarY,
          mix(beard.glassesZ, face.ear[2]!, t),
        ],
        beard.frame,
      );
    }
    cord(
      'metal',
      (t) => [
        (t * 2 - 1) * (c.eye_spacing_m - beard.lens[0]!),
        c.eyes_y_m + beard.bridge * Math.sin(Math.PI * t),
        beard.glassesZ,
      ],
      beard.frame,
    );
  }

  function neckerchief(front: Front) {
    const fold = (a: number, v: number): Vec => {
      const drape = Math.max(0, -Math.sin(a));
      const wave = scarf.fold * Math.sin(tau * v + Math.cos(a));
      return [
        (scarf.wide - scarf.fold * 3 * v + wave) * Math.cos(a),
        mix(scarf.bottom, scarf.top, v) - scarf.fold * 3 * drape * (1 - v),
        (scarf.depth + wave) * Math.sin(a),
      ];
    };
    amber.surface((u, v) => fold(u * tau, v), tess.loops * 2, tess.small, true);
    cord('white', (t) => fold(tau * t, 0.25), gear.stitch * 1.5, tess.loops * 2);
    amber.ellipsoid(vec(scarf.knot), [scarf.tailWidth, scarf.tailWidth, scarf.tailWidth], tess.segments, tess.small);
    for (const side of [-1, 1]) {
      amber.surface(
        (u, v) => {
          const x = mix(scarf.knot[0]!, scarf.knot[0]! + side * (scarf.tip[0]! - scarf.knot[0]!), v);
          const y = mix(scarf.knot[1]!, scarf.tip[1]! + side * scarf.tailWidth, v);
          return [
            x + (2 * u - 1) * scarf.tailWidth * (1 - v ** 4),
            y,
            mix(scarf.knot[2]!, scarf.tip[2]!, v) - scarf.fold * Math.sin(Math.PI * u),
          ];
        },
        tess.small,
        tess.small,
      );
    }
    for (const s of [-1, 1]) {
      const stripe = (u: number, v: number) =>
        front(
          s * mix(gear.zip, gear.pocketX * 1.86, u),
          scarf.bandY + scarf.bandTop * u + scarf.bandHeight * v,
          c.clothing.pocket_depth_m,
        );
      mesh('guide_trim').surface(stripe, tess.faceSteps, tess.edge, s > 0);
      cord('white', (t) => stripe(t, 0), gear.stitch);
    }
  }

  function stud(p: Vec) {
    brass.ellipsoid(p, [gear.button, gear.button, gear.button / 2], tess.small, tess.edge);
  }

  function vest(front: Front, torso: (a: number, y: number) => Vec) {
    const [lo, hi] = gear.vestY;
    const layer = mesh('guide_patch');
    const edge = (y: number) => gear.placket + gear.lapel * smooth((y - gear.pocketsY[0]!) / (hi! - gear.pocketsY[0]!));
    const seam = (y: number) => Math.asin(Math.min(1, edge(y) / torso(0, y)[0]));
    layer.surface(
      (u, v) => {
        const y = mix(lo!, hi!, v),
          a = seam(y) * (1 - 2 * u) + u * tau - Math.PI / 2;
        return plus(torso(a, y), [gear.vestEase * Math.cos(a), 0, gear.vestEase * Math.sin(a)]);
      },
      tess.loops * 2,
      tess.loops,
      true,
    );
    for (const side of [-1, 1]) {
      cord(
        'guide_trim',
        (t) => {
          const y = mix(lo!, hi!, t),
            a = -Math.PI / 2 + side * seam(y);
          return plus(torso(a, y), [gear.vestEase * Math.cos(a), 0, gear.vestEase * Math.sin(a)]);
        },
        gear.stitch * 2,
      );
      for (const cy of gear.pocketsY) {
        const pocket = (u: number, v: number, flap: boolean) => {
          const x = side * (gear.pocketX + (u - 0.5) * gear.pocketWidth);
          const y = cy + (flap ? gear.pocketHeight / 2 - gear.flap * v : gear.pocketHeight * (v - 0.5));
          return front(x, y, gear.vestEase * (2 + (flap ? v : (Math.sin(Math.PI * v) * Math.sin(Math.PI * u)) / 2)));
        };
        for (const flap of [false, true]) {
          layer.surface((u, v) => pocket(u, v, flap), tess.small, tess.edge, side > 0 !== flap);
        }
        cord('guide_trim', (t) => pocket(t, 1, true), gear.stitch);
        stud(pocket(0.5, 0.66, true));
      }
    }
    for (const y of gear.pocketsY) stud(front(0, y));
  }

  function apron(front: Front) {
    const [lo, hi] = gear.apronY;
    const waist = c.torso_profile[0]![0]!;
    const bib = (u: number, v: number): Vec => {
      const y = mix(lo!, hi!, v),
        f = u * 2 - 1;
      const x = mix(gear.apronWidth, gear.apronBib, smooth((y - waist) / (hi! - waist))) * f;
      const z = mix(-gear.apronDepth, front(x, y, gear.vestEase)[2], smooth((y - waist) / (hi! - waist)));
      return [x, y, z + gear.apronPleat * (Math.cos(u * tau * 4) - 1) * (1 - v)];
    };
    amber.surface(bib, tess.loops * 2, tess.loops, true);
    for (const s of [-1, 1]) {
      const strap = (u: number, v: number) =>
        front(
          s * (gear.strapX + (u - 0.5) * gear.strapWidth),
          mix(hi! - gear.apronHem, gear.vestY[1]!, v),
          gear.vestEase * 2,
        );
      mesh('guide_patch').surface(strap, tess.edge, tess.faceSteps, s > 0);
      stud(strap(0.5, 0.1));
      cord('guide_patch', (t) => bib(s > 0 ? 1 : 0, t), gear.stitch * 2);
    }
    mesh('guide_patch').surface(
      (u, v) => plus(bib(u, (v * gear.apronHem) / (hi! - lo!)), [0, 0, -gear.apronEdge]),
      tess.loops * 2,
      1,
      true,
    );
    cord('guide_trim', (t) => bib(t, gear.apronHem / (hi! - lo!)), gear.stitch * 2);
    const pocket = (u: number, v: number): Vec =>
      plus(bib(0.25 + u / 2, 0.53 + 0.18 * v), [0, 0, -gear.vestEase * (1 + Math.sin(Math.PI * u))]);
    mesh('guide_patch').surface(pocket, tess.loops, tess.small, true);
    cord('white', (t) => pocket(t, 1), gear.stitch);
  }

  function clipboard() {
    const [w, h, depth] = gear.clipSize;
    const m = gear.paperMargin;
    const hand = vec(c.hand_centers[1]!);
    const base = plus(hand, [0, -gear.clipDrop, -c.hand_palm_size[2]!]);
    const p = (x: number, y: number, z: number): Vec => plus(base, [x, y, -depth! / 2 - z]);
    mesh('wood_light').box(base, vec(gear.clipSize));
    const thumb = p(-gear.grip, h! / 2, depth!);
    mesh('skin').tube(
      plus(hand, [-gear.grip / 2, 0, 0]),
      thumb,
      c.finger_radius_m * 1.4,
      c.finger_radius_m,
      tess.small,
    );
    mesh('skin').ellipsoid(thumb, [c.finger_radius_m, gear.grip / 2, c.finger_radius_m], tess.small, tess.edge);
    mesh('white').box(p(0, 0, 0), [w! - m * 2, h! - m * 2, gear.stitch * 2]);
    mesh('metal').box(p(0, h! / 2 - m, gear.stitch), [w! / 2, m * 2, m]);
    for (let i = 0; i < gear.clipRows; i++) {
      mesh('guide_trim').box(p(0, (i - gear.clipRows / 2) * m * 2, gear.stitch), [
        w! - m * 4,
        gear.stitch,
        gear.stitch,
      ]);
    }
  }

  // Rotate the entire forearm, including watch, thumb and carried items, at bake time.
  function poseArm(index: number, draw: () => void) {
    const offsets = new Map([...batches.parts.values()].map((part) => [part, part.vertices.length]));
    const [, y, z] = c.arms[index]![0]!;
    const pitch = style.armPitch[index]!;
    const sn = Math.sin(pitch),
      cs = Math.cos(pitch);
    draw();
    for (const part of batches.parts.values()) {
      const v = part.vertices;
      for (let k = offsets.get(part) ?? 0; k < v.length; k += 8) {
        const dy = v[k + 1]! - y!,
          dz = v[k + 2]! - z!;
        const ny = v[k + 4]!,
          nz = v[k + 5]!;
        v[k + 1] = y! + dy * cs - dz * sn;
        v[k + 2] = z! + dy * sn + dz * cs;
        v[k + 4] = ny * cs - nz * sn;
        v[k + 5] = ny * sn + nz * cs;
      }
    }
  }

  function chartBag(front: Front) {
    const { bag, bagSize, clasp, slingX, slingY, slingDepth, strapWidth, compassY, compassR, bagFlap } = gear;
    const [x, y, z] = bag,
      [w, h, d] = bagSize;
    const strap = (u: number, v: number) => {
      const py = mix(y!, slingY, v);
      const p = front(mix(x!, slingX, v) + strapWidth * (u - 0.5), py, slingDepth);
      p[2] = mix(z!, p[2], smooth((py - y!) / h!));
      return p;
    };
    mesh('shoe').surface(strap, tess.edge, tess.loops * 2, true);
    for (const side of [0, 1]) cord('wood_light', (t) => strap(side, t), gear.stitch, tess.loops * 2);
    const center = strap(0.5, (compassY - y!) / (slingY - y!));
    const dial = plus(center, [0, 0, -clasp]);
    brass.tube(center, dial, compassR, compassR, tess.loops);
    mesh('white').tube(
      dial,
      plus(dial, [0, 0, -gear.stitch]),
      compassR - gear.stitch * 2,
      compassR - gear.stitch * 2,
      tess.loops,
    );
    const needle: Vec = [compassR / 2, compassR / 2, 0];
    mesh('guide_trim').tube(minus(dial, needle), plus(dial, needle), gear.stitch * 2, gear.stitch, tess.edge);
    const flapY = y! + (h! - bagFlap) / 2;
    mesh('shoe').box(vec(bag), vec(bagSize));
    mesh('wood_light').box([x!, flapY, z! - d! / 2], [w! + gear.stitch, bagFlap, clasp]);
    brass.box([x!, flapY - bagFlap / 2, z! - d! / 2 - clasp / 2], [clasp * 2, clasp, clasp]);
    for (const sign of [-1, 1]) stud([x! + sign * (w! / 2 - clasp), flapY, z! - d! / 2 - clasp / 2]);
  }

  function finish(prefix: string) {
    // Scale the head separately from the build. Blend at the neck to keep the silhouette connected.
    const neck = c.neck_profile;
    for (const b of batches.parts.values()) {
      const v = b.vertices;
      for (let i = 0; i < v.length; i += 8) {
        const t = smooth((v[i + 1]! - neck[0]![0]!) / (c.head_profile[0]![0]! - neck[0]![0]!));
        const sx = mix(style.x, style.head, t),
          sz = mix(style.z, style.head, t);
        v[i] *= sx;
        v[i + 1] *= style.y;
        v[i + 2] *= sz;
        const n = normalize([v[i + 3]! / sx, v[i + 4]! / style.y, v[i + 5]! / sz]);
        v[i + 3] = n[0];
        v[i + 4] = n[1];
        v[i + 5] = n[2];
      }
    }
    return batches.assets(prefix);
  }

  return { mesh, cord, poseArm, chartBag, headwear, hairdo, facialHair, neckerchief, vest, apron, clipboard, finish };
}
