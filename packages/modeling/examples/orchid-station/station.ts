import { scaleMatrix } from '@forgeax/engine-modeling/recipes';
import { type Model, sel } from '@forgeax/engine-modeling/edit';
import type { Tuple3 } from '@forgeax/engine-modeling';
const ring = Array.from({ length: 10 }, (_, i) => {
  const a = (2 * Math.PI * i) / 10;
  return [Math.cos(a), Math.sin(a)] as const;
});

function tube(m: Model, path: Tuple3[], radius: number, material: string) {
  m.sweep({ path, profile: ring.map(([x, y]) => [x * radius, y * radius]), material });
}

function casting(m: Model, x: number, z: number, y: number, radius: number) {
  m.cylinder({
    center: [x, y, z],
    height: 0.19,
    radiusTop: radius,
    radiusBottom: radius * 0.85,
    radialSegments: 32,
    material: 'enamel',
  });
  m.cylinder({
    center: [x, y + 0.096, z],
    height: 0.02,
    radiusTop: radius * 0.91,
    radiusBottom: radius * 0.91,
    radialSegments: 32,
    material: 'earth',
  });
}

export function cabinet(m: Model) {
  const box = (center: Tuple3, size: Tuple3, material: string) => m.box({ center, size, material });
  box([0, 0.36, 0], [2.46, 0.42, 1.16], 'enamel');
  box([0, 0.58, 0], [2.54, 0.04, 1.23], 'brass');
  box([0, 0.615, 0], [2.48, 0.04, 1.17], 'enamel');
  for (const x of [-1.08, 1.08])
    for (const z of [-0.46, 0.46]) {
      box([x, 0.095, z], [0.21, 0.19, 0.2], 'earth');
      box([x, 0.17, z], [0.24, 0.04, 0.23], 'brass');
    }
  for (const x of [-0.83, 0.83]) {
    box([x, 0.365, 0.59], [0.57, 0.29, 0.024], 'earth');
    for (let i = 0; i < 6; i++) box([x, 0.255 + i * 0.044, 0.617], [0.49, 0.018, 0.035], 'brass');
  }
  box([0, 0.36, 0.616], [0.9, 0.275, 0.045], 'brass');
  box([0, 0.36, 0.644], [0.85, 0.23, 0.018], 'earth');
  for (let i = 0; i < 11; i++) {
    const h = 0.045 + 0.086 * Math.abs(Math.sin(i * 0.58));
    box([-0.29 + i * 0.045, 0.29 + h * 0.5, 0.662], [0.022, h, 0.009], 'display');
  }
  for (const y of [0.32, 0.4]) box([0.29, y, 0.663], [0.083, 0.025, 0.012], 'display');
  for (const x of [-1.12, 1.12]) {
    tube(
      m,
      [
        [x, 0.63, -0.42],
        [x, 1.93, -0.42],
        [x, 2.03, -0.33],
        [x, 2.1, 0.22],
      ],
      0.032,
      'brass',
    );
    tube(
      m,
      [
        [x, 1.58, -0.42],
        [x, 1.66, -0.29],
        [x, 2.07, 0.15],
      ],
      0.016,
      'brass',
    );
    for (const y of [0.66, 1.57, 1.91])
      m.cylinder({
        center: [x, y, -0.42],
        height: 0.06,
        radiusBottom: 0.046,
        radiusTop: 0.046,
        radialSegments: 16,
        material: 'enamel',
      });
  }
  for (const z of [-0.38, 0.24])
    tube(
      m,
      [
        [-1.18, 2.07, z],
        [1.18, 2.07, z],
      ],
      0.023,
      'brass',
    );
  // Side irrigation cartridge, pressure dial and return line to the pots.
  const tank: Tuple3 = [1.39, 0.59, -0.12];
  m.cylinder({
    center: tank,
    radiusTop: 0.14,
    radiusBottom: 0.14,
    height: 0.63,
    radialSegments: 32,
    material: 'enamel',
  });
  for (const y of [0.31, 0.43, 0.76, 0.89])
    m.cylinder({
      center: [tank[0], y, tank[2]],
      radiusTop: 0.153,
      radiusBottom: 0.153,
      height: 0.033,
      radialSegments: 32,
      material: 'brass',
    });
  tube(
    m,
    [
      [1.39, 0.91, -0.12],
      [1.39, 1.02, -0.12],
      [1.29, 1.1, -0.12],
      [1.16, 1.1, -0.12],
      [1.11, 1.03, -0.12],
      [1.11, 0.64, -0.12],
    ],
    0.031,
    'brass',
  );
  tube(
    m,
    [
      [1.39, 0.73, 0],
      [1.39, 0.73, 0.18],
      [1.39, 0.85, 0.23],
    ],
    0.028,
    'brass',
  );
  const dial: Tuple3 = [1.39, 0.9, 0.23];
  m.torus({
    center: dial,
    radius: 0.124,
    tube: 0.019,
    radialSegments: 8,
    tubularSegments: 36,
    material: 'brass',
  });
  m.sphere({
    center: dial,
    radius: 0.121,
    widthSegments: 30,
    heightSegments: 12,
    tag: 'dial',
    material: 'earth',
  });
  m.transform(sel.tag('dial'), scaleMatrix([1, 1, 0.13], dial), { pivot: dial });
  for (let i = 0; i < 9; i++) {
    const a = Math.PI * (0.15 + i * 0.0875),
      c = Math.cos(a),
      v = Math.sin(a);
    tube(
      m,
      [
        [dial[0] + 0.088 * c, dial[1] + 0.088 * v, 0.25],
        [dial[0] + 0.105 * c, dial[1] + 0.105 * v, 0.25],
      ],
      0.004,
      'brass',
    );
  }
  tube(
    m,
    [
      [1.39, 0.9, 0.252],
      [1.337, 0.962, 0.252],
    ],
    0.006,
    'display',
  );
  for (const x of [-1.15, -0.51, 0.51, 1.15])
    for (const y of [0.245, 0.487])
      m.sphere({
        center: [x, y, 0.61],
        radius: 0.023,
        widthSegments: 8,
        heightSegments: 6,
        material: 'brass',
      });
  // Each closed rib of the cloth follows the same sagging section across the shelter.
  const ribs = Array.from({ length: 17 }, (_, i) => {
    const x = -1.22 + (2.44 * i) / 16,
      sag = 0.09 * (1 - (x / 1.22) ** 2);
    return [
      [x, 2.08, -0.48],
      [x, 2.14 - sag * 0.35, -0.27],
      [x, 2.13 - sag, -0.02],
      [x, 2.1, 0.26],
      [x, 2.0 + 0.024 * Math.cos((i * Math.PI) / 2), 0.28],
      [x, 2.0 + 0.024 * Math.cos((i * Math.PI) / 2), 0.266],
      [x, 2.083, 0.245],
      [x, 2.114 - sag, -0.02],
      [x, 2.124 - sag * 0.35, -0.27],
      [x, 2.064, -0.48],
    ] as Tuple3[];
  });
  m.loft({ profiles: ribs, match: 'index', material: 'canvas' });
  tube(
    m,
    [
      [-0.96, 1.95, -0.19],
      [0.96, 1.95, -0.19],
    ],
    0.022,
    'display',
  );
  for (const x of [-0.71, 0.1, 0.82]) casting(m, x, 0.02, 0.73, 0.277);
}

// A folded blade changes width and elevation along its spine. Four vertices per
// section give the leaf a raised midrib, a thin underside and a pointed silhouette.
function leaf(m: Model, base: Tuple3, angle: number, length: number, rise: number) {
  const dx = Math.cos(angle),
    dz = Math.sin(angle);
  const profiles = [0, 0.28, 0.62, 0.88, 1].map((t) => {
    const width = 0.009 + 0.095 * Math.sin(Math.PI * t);
    const x = base[0] + dx * t * length,
      z = base[2] + dz * t * length;
    const y = base[1] + rise * t + 0.115 * Math.sin(Math.PI * t);
    return [
      [x - dz * width, y, z + dx * width],
      [x, y + width * 0.38, z],
      [x + dz * width, y, z - dx * width],
      [x, y - 0.006, z],
    ] as Tuple3[];
  });
  m.loft({ profiles, match: 'index', material: 'leaf' });
}

function flower(m: Model, center: Tuple3, size: number, phase: number) {
  // Two broad lateral petals overlap three slender, recurved sepals.
  for (const [index, degrees] of [90, 222, 318, 22, 158].entries()) {
    const lateral = index >= 3;
    const angle = (degrees * Math.PI) / 180 + phase;
    const dx = Math.cos(angle),
      dy = Math.sin(angle);
    const profiles = [0, 0.16, 0.32, 0.5, 0.68, 0.82, 0.93, 1].map((t) => {
      const span = Math.sin(Math.PI * t);
      const width =
        size *
        (0.018 + (lateral ? 0.58 : 0.22) * span ** (lateral ? 0.62 : 0.95) * (0.72 + 0.5 * t));
      const radial = t * size * (lateral ? 1.16 : 0.97);
      const x = center[0] + dx * radial,
        y = center[1] + dy * radial;
      const z = center[2] + size * ((lateral ? 0.15 : -0.08) + 0.22 * t * t - 0.28 * span);
      // Each section lies in its own plane. Its turned rim and midrib catch grazing light.
      const section = (across: number, underside: boolean): Tuple3 => {
        const folded = 0.25 * across * across + 0.09 * Math.exp(-16 * across * across);
        const ruffle = lateral ? 0.09 * Math.sin(t * 3 * Math.PI) * across ** 4 : 0;
        return [
          x - dy * width * across,
          y + dx * width * across,
          z + size * span * (folded + ruffle) - (underside ? size * 0.036 : 0),
        ];
      };
      return [
        ...[-1, -0.56, 0, 0.56, 1].map((v) => section(v, false)),
        ...[1, 0.56, 0, -0.56, -1].map((v) => section(v, true)),
      ];
    });
    m.loft({ profiles, match: 'index', material: 'petal' });
  }
  // The lower lip's upturned walls surround the pollen column.
  const lip = [0, 0.2, 0.4, 0.6, 0.8, 0.94, 1].map((t) => {
    const y = center[1] - size * (0.025 + 0.52 * t);
    const z = center[2] + size * (0.14 + 0.47 * t);
    const width = size * (0.05 + 0.28 * Math.sin(Math.PI * t) ** 0.7);
    const point = (across: number, offset: number): Tuple3 => [
      center[0] + width * across,
      y,
      z + width * offset,
    ];
    return [
      point(-1, 0.62),
      point(-0.62, 0.1),
      point(0, 0),
      point(0.62, 0.1),
      point(1, 0.62),
      point(0.86, 0.17),
      point(0, -0.22),
      point(-0.86, 0.17),
    ];
  });
  m.loft({ profiles: lip, match: 'index', material: 'pollen' });
  m.sphere({
    center: [center[0], center[1] + 0.011, center[2] + 0.021],
    radius: size * 0.14,
    widthSegments: 12,
    heightSegments: 8,
    material: 'pollen',
  });
}

export function specimens(m: Model, blooms: number) {
  for (const [i, x] of [-0.71, 0.1, 0.82].entries()) {
    const base: Tuple3 = [x, 0.83, 0.02];
    for (let j = 0; j < 8; j++)
      leaf(m, base, (j * Math.PI) / 4 + i * 0.43, 0.25 + 0.12 * (j % 3), 0.05 + 0.075 * (j % 4));
    const h = 1.56 + (i % 2) * 0.21;
    tube(
      m,
      [base, [x - 0.055, 1.06, 0], [x - 0.095, h - 0.19, -0.04], [x + 0.04, h, 0]],
      0.021,
      'leaf',
    );
    for (let j = 0; j < blooms; j++) {
      const side = j % 2 === 0 ? -1 : 1,
        cy = h - 0.29 + j * 0.13;
      const center: Tuple3 = [x + side * (0.16 + j * 0.012), cy + 0.085, 0.105 + j * 0.015];
      tube(
        m,
        [[x - 0.07, cy - 0.04, -0.025], [x + side * 0.095, cy, 0.045], center],
        0.012,
        'leaf',
      );
      flower(m, center, 0.13 + 0.022 * ((i + j) % 3), 0.12 * (i - 1) + 0.085 * (j - 1));
    }
    const bud: Tuple3 = [x + 0.04, h + 0.053, 0];
    const tag = 'bud-' + i;
    m.sphere({
      center: bud,
      radius: 0.093,
      widthSegments: 16,
      heightSegments: 10,
      tag,
      material: 'pollen',
    });
    m.transform(sel.tag(tag), scaleMatrix([0.7, 1.16, 0.79], bud), { pivot: bud });
  }
}
