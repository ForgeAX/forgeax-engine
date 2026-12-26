import { HarborReference } from '../shared/game-config.ts';
import type { Frame, makeEmitter } from './island-harbor.ts';
import type { Vec } from './reference-mesh.ts';

const { trim, market, tackle, bollard, lamp, lighthouse } = HarborReference.harbor_finish;
const tau = Math.PI * 2;
type Emitter = ReturnType<typeof makeEmitter>;
type Frontage = {
  width: number;
  depth: number;
  front: number;
  porch: number;
  height: number;
  peak: number;
  floor: number;
  span: number;
  roofEnd: number;
};

function gable(e: Emitter, base: Frame, b: Frontage, [paint, edge]: string[]) {
  const rise = b.peak - b.height;
  const pitch = Math.atan2(rise, b.span);
  const run = Math.hypot(b.span, rise);
  const top = b.floor + b.peak;
  const depth = b.depth + b.roofEnd * 2;
  const zFront = b.front + b.roofEnd;
  const ribs = Math.ceil(depth / trim.ribPitch);
  for (const side of [-1, 1]) {
    const mid = (b.span * side) / 2,
      slope = -pitch * side;
    for (const z of [zFront, zFront - depth]) {
      e.box(paint!, [run, trim.fascia, trim.trimDepth], [mid, top - rise / 2 - trim.cap, z], base, 0, 0, slope);
      e.box(edge!, [run, trim.cap, trim.trimDepth + trim.overlap], [mid, top - rise / 2, z], base, 0, 0, slope);
    }
    e.box(
      paint!,
      [trim.trimDepth, trim.fascia, depth],
      [mid * 2, top - rise - trim.fascia / 2, b.front - b.depth / 2],
      base,
    );
    for (let i = 1; i < ribs; i++) {
      e.box(
        'bc_galv',
        [run, trim.rib * 2, trim.rib],
        [mid, top - rise / 2, zFront - (i * depth) / ribs],
        base,
        0,
        0,
        slope,
      );
    }
  }
}

// Scalloped canvas valance, shadow rail and separate folded hems follow the actual roof pitch.
function canvas(e: Emitter, base: Frame, b: Frontage, awning: typeof tackle | typeof market) {
  const { pitch, drop, panels, scallop, colors } = awning;
  const w = b.width + awning.width,
    d = b.porch + awning.roofDepth;
  const z = b.front + b.porch / 2 + awning.roofOffset;
  const y = b.floor + awning.roofY;
  const lift = trim.roofThickness / 2 + trim.rib;
  const cy = y + lift * Math.cos(pitch),
    cz = z + lift * Math.sin(pitch);
  const lip = cy - (d / 2) * Math.sin(pitch);
  const edge = cz + (d / 2) * Math.cos(pitch);
  const panel = w / panels;
  for (let i = 0; i < panels; i++) {
    const x = -w / 2 + panel * i;
    const cloth = colors[i % 2]!;
    e.box(cloth, [panel, trim.rib, d], [x + panel / 2, cy, cz], base, pitch);
    const hem = (u: number, dy: number): Vec => [
      x + u * panel,
      lip - drop - scallop * Math.sin(u * Math.PI) + dy,
      edge,
    ];
    for (let j = 0; j < trim.awningSteps; j++) {
      const a = j / trim.awningSteps,
        b = (j + 1) / trim.awningSteps;
      const p = hem(a, 0),
        q = hem(b, 0);
      const left: Vec = [p[0], lip, edge],
        right: Vec = [q[0], lip, edge];
      e.triF(cloth, left, p, q, base);
      e.triF(cloth, left, q, right, base);
      const h = hem(a, -trim.rib),
        k = hem(b, -trim.rib);
      e.triF(colors[2]!, p, h, k, base);
      e.triF(colors[2]!, p, k, q, base);
    }
  }
  e.box(colors[0]!, [w, trim.cap, trim.cap], [0, lip, edge - trim.cap], base);
  for (const x of awning.posts) {
    const postZ = b.front + b.porch - awning.postInset;
    for (const h of [trim.sleeve / 2, awning.postHeight - trim.sleeve]) {
      const y = b.floor + h;
      e.box(colors[0]!, [trim.sleeve, trim.sleeve, trim.sleeve], [x, y, postZ], base);
      e.box(colors[1]!, [trim.sleeve + trim.rib, trim.cuff, trim.sleeve + trim.rib], [x, y, postZ], base);
      e.cyl('bc_brass', [x, y, postZ], [x, y, postZ + trim.postRadius], trim.stud, trim.stud, base, 8);
    }
  }
}

function windowBox(e: Emitter, base: Frame, b: Frontage) {
  const { planter, planterX: x, railY, floret, flowers, leaves, leafHeight } = tackle;
  const [w, h, d] = planter;
  const y = b.floor + railY,
    z = b.front + b.porch + trim.cap;
  e.box('shop_teal', [w!, h!, d!], [x, y, z], base);
  e.box('bc_light', [w! + trim.cap, trim.cap, d! + trim.cap], [x, y + h! / 2, z], base);
  for (let i = 0; i < flowers; i++) {
    const cx = x + w! * ((i + 0.5) / flowers - 0.5),
      cy = y + h! / 2;
    const a = i * Math.PI * (3 - Math.sqrt(5));
    for (let k = 0; k < leaves; k++) {
      const angle = a + (tau * k) / leaves;
      const dx = Math.cos(angle) * leafHeight,
        dz = Math.sin(angle) * leafHeight;
      const p: Vec = [cx, cy, z],
        tip: Vec = [cx + dx, cy + leafHeight, z + dz];
      const mid: Vec = [cx + dx / 2, cy + leafHeight, z + dz / 2];
      for (const s of [-1, 1]) {
        const q: Vec = [mid[0] + (s * dz) / 4, mid[1] - floret, mid[2] - (s * dx) / 4];
        e.triF('leaf_dark', p, q, mid, base);
        e.triF('leaf_dark', mid, q, tip, base);
      }
    }
    e.ell(
      i % 3 ? 'coral' : 'white',
      [floret, floret, floret],
      [cx, cy + leafHeight + floret * Math.sin(a), z + floret * Math.cos(a)],
      base,
      7,
      5,
    );
  }
}

function fishMarket(e: Emitter, base: Frame, b: Frontage) {
  const { lampX, lampY, lampR: r, ventY, ventR, ventZ, ventSlats } = market;
  const y = b.floor + ventY,
    z = b.front + ventZ;
  e.discF('fbb_dark_iron', ventR, [0, y, z], base);
  e.torus('fbb_white', ventR, trim.cap, [0, y, z], base, 0, 0, 0, 0, tau, 28);
  for (let j = 1; j <= ventSlats; j++) {
    const t = (j * 2) / (ventSlats + 1) - 1;
    e.box('shop_teal', [2 * ventR * Math.sqrt(1 - t * t), trim.cuff, trim.cap], [0, y + t * ventR, z + trim.cap], base);
  }
  const [wx, wy, ww, wh] = market.window;
  const wz = b.front + trim.trimDepth;
  for (let j = 0; j < ventSlats; j++) {
    e.box(
      'shop_teal',
      [ww!, trim.cuff, trim.trimDepth],
      [wx!, b.floor + wy! + wh! / 2 - (j + 1) * trim.cap, wz],
      base,
      -market.pitch,
    );
  }
  for (const s of [-1, 1]) {
    const jamb = wx! + (s * ww!) / 2;
    e.box('shop_teal', [market.shutter, wh!, trim.trimDepth], [jamb, b.floor + wy!, wz], base);
    e.box(
      'fbb_white',
      [ww! + trim.sleeve, trim.cap, trim.trimDepth],
      [wx!, b.floor + wy! + (s * wh!) / 2, wz + trim.cap],
      base,
    );
    const x = lampX * s,
      y = b.floor + lampY,
      z = b.front + b.porch - market.postInset;
    e.cyl('bc_iron', [x, y, z], [x, y + market.pendantLength, z], trim.rib, trim.rib, base);
    e.ell('bc_red', [r, r * 1.5, r], [x, y, z], base, 16, 10);
    for (const t of [-1, 1]) {
      e.cyl('bc_brass', [x, y + t * r, z], [x, y + t * r * 1.5, z], r / 2, r / 2, base);
      e.torus('fbb_white', r, trim.rib, [x, y + (t * r) / 3, z], base, Math.PI / 2);
    }
    e.cyl('fbb_lamp_glow', [x, y - r * 1.5, z], [x, y - r * 1.5 - trim.cap, z], r / 2, r / 2, base);
  }
}

export function finishShop(e: Emitter, base: Frame, b: Frontage, kind: 'fish' | 'tackle') {
  const awning = kind === 'fish' ? market : tackle;
  gable(e, base, b, awning.colors);
  canvas(e, base, b, awning);
  if (kind === 'fish') fishMarket(e, base, b);
  else windowBox(e, base, b);
}

export function finishPiling(e: Emitter, base: Frame) {
  const { post, cap, rim, turns, cord, segments, nails, y } = bollard;
  e.cyl('bc_iron', [0, y - rim, 0], [0, y + rim, 0], cap, cap, base, segments);
  e.cyl('bc_galv', [0, y + rim, 0], [0, y + rim + trim.rib, 0], post, post, base, segments);
  for (let j = 0; j < nails; j++) {
    const a = (j * tau) / nails,
      x = post * 0.7 * Math.sin(a),
      z = post * 0.7 * Math.cos(a);
    e.cyl('bc_brass', [x, y + rim, z], [x, y + rim + trim.rib * 2, z], trim.stud, trim.stud, base, 6);
  }
  for (let j = 0; j < turns; j++) {
    e.torus(
      'bc_rope',
      post + cord / 2,
      cord,
      [0, y - rim * 2 - cord * (1 + 2 * j), 0],
      base,
      Math.PI / 2,
      0,
      0,
      0,
      tau,
      segments,
      6,
    );
  }
}

export function finishLamp(e: Emitter, base: Frame) {
  const { fitting, shade, cap, cage, bar, spokes, lightY: y } = lamp;
  e.cyl('bc_iron', [0, 0, 0], [0, lamp.base * 2, 0], lamp.base, fitting, base);
  e.cyl('bc_brass', [0, y - cage - cap, 0], [0, y - cage, 0], fitting, cage, base);
  e.cyl('bc_iron', [0, y + cage, 0], [0, y + shade, 0], shade, cap, base, spokes * 2);
  e.cyl('bc_brass', [0, y + shade, 0], [0, y + shade + cap, 0], cap, bar, base);
  for (let j = 0; j < spokes; j++) {
    const a = (tau * j) / spokes,
      x = cage * Math.cos(a),
      z = cage * Math.sin(a);
    e.cyl('bc_iron', [x, y - cage, z], [x, y + cage, z], bar, bar, base, 6);
  }
}

export function finishLighthouse(e: Emitter, base: Frame) {
  const { balconyY: y, height, radius, bars, rail, beaconR, lanternH, finial, tip } = lighthouse;
  for (let j = 0; j < bars; j++) {
    const a = (j * tau) / bars;
    const upright = (r: number, h: number) => {
      const x = Math.sin(a) * r,
        z = Math.cos(a) * r;
      e.cyl('bc_iron', [x, y, z], [x, y + h, z], rail, rail, base, 6);
    };
    upright(radius, height);
    if (!(j % 2)) upright(beaconR, lanternH);
  }
  for (const h of [height / 2, height])
    e.torus('bc_iron', radius, rail, [0, y + h, 0], base, Math.PI / 2, 0, 0, 0, tau, bars, 6);
  e.cyl('bc_iron', [0, finial, 0], [0, finial + tip, 0], rail * 2, rail, base);
}
