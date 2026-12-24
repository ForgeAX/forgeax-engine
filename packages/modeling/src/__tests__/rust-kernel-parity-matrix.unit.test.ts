import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  initModelingKernelWasmSync,
  liveRustMeshCount,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelingErrorCode } from '../errors';
import type { Tuple3 } from '../geom';
import { checkInvariants, invariantChecksEnabled } from '../invariants';
import { EditMesh } from '../mesh';
import { syncRustToTs, syncTsToRust } from '../mesh-store-rust';
import { type Model, model } from '../model';
import {
  arrayGeometry,
  buildPipeNetwork,
  cutPanelLine,
  rotateMatrix,
  scaleMatrix,
} from '../recipes/index';
import { sel } from '../selectors';

type Build = (m: Model, part: (build: (p: Model) => void) => Model) => void;
type Outcome = 'ok' | 'empty' | 'partial-uv' | ModelingErrorCode;

interface Case {
  readonly name: string;
  readonly build: Build;
  readonly outcome: Outcome;
}

function c(name: string, build: Build, outcome: Outcome = 'ok'): Case {
  return { name, build, outcome };
}

function run(entry: Case) {
  const owned: Model[] = [];
  const session = () => {
    const m = model();
    owned.push(m);
    return m;
  };
  const m = session();
  try {
    entry.build(m, (build) => {
      const part = session();
      build(part);
      return part;
    });
    const expected =
      entry.outcome === 'empty' || entry.outcome === 'partial-uv' ? 'ok' : entry.outcome;
    expect(m.poisoned?.code ?? 'ok', entry.name).toBe(expected);
    expect(m.store.backend).toBe('rust');
    // Capture the authored state before supplying UVs for fixtures that only build geometry.
    const snapshot = Buffer.from(m.snapshot());
    const journal = m.journal.map(({ op, status, roles }) => ({ op, status, roles }));
    if (expected !== 'ok') return { snapshot, journal };
    if (entry.outcome === 'empty') {
      expect(m.store.faceCount).toBe(0);
      return { snapshot, journal };
    }
    if (entry.outcome === 'partial-uv') {
      expect(m.store.channelViews('uv0')).toBeDefined();
      const partial = m.finish({ key: 'matrix' });
      expect(partial.ok).toBe(false);
      if (!partial.ok) {
        expect(partial.error.code).toBe('model-precondition');
        expect(partial.error.expected).toContain('uv0');
      }
    }
    if (entry.outcome === 'partial-uv' || !m.store.channelViews('uv0')) {
      expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
    }
    const mesh = m.finish({ key: 'matrix' }).unwrap()['mesh/matrix'];
    expect(mesh?.indices?.length).toBeGreaterThan(0);
    return { snapshot, journal, mesh };
  } finally {
    for (const part of owned) part.dispose();
  }
}

const unitBox: Build = (m) => {
  m.box({ size: [1, 1, 1] });
};
const slab = (m: Model): void => {
  m.box({ size: [5.2, 0.75, 5.6], center: [0, 0.375, 0], label: 'slab', material: 'Stone' });
};
const openBox = (m: Model): void => {
  m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
  m.delete(sel.facing('+y'));
};
const lProfile: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 0],
  [1, 0.4],
  [0.4, 0.4],
  [0.4, 1],
  [0, 1],
];

const PRIMITIVES: readonly Case[] = [
  c('box unit', unitBox),
  c('box segmented centred labelled', (m) => {
    m.box({
      size: [2, 1, 3],
      segments: [2, 1, 3],
      center: [1, 2, 3],
      label: 'b',
      material: 'M',
      tag: 't',
    });
  }),
  c(
    'box NaN size',
    (m) => {
      m.box({ size: [1, Number.NaN, 1] });
    },
    'model-invalid-argument',
  ),
  c(
    'box zero size',
    (m) => {
      m.box({ size: [1, 0, 1] });
    },
    'model-invalid-argument',
  ),
  c(
    'box fractional segments',
    (m) => {
      m.box({ size: [1, 1, 1], segments: [1.5, 1, 1] });
    },
    'model-invalid-argument',
  ),
  c('plane', (m) => {
    m.plane({ width: 2, height: 3, label: 'p' });
  }),
  c('plane segmented', (m) => {
    m.plane({ width: 2, height: 3, widthSegments: 3, heightSegments: 2, center: [1, 0, 1] });
  }),
  c(
    'plane negative width',
    (m) => {
      m.plane({ width: -1, height: 1 });
    },
    'model-invalid-argument',
  ),
  c('cylinder', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 2, radialSegments: 12, label: 'c' });
  }),
  c('cylinder frustum segmented', (m) => {
    m.cylinder({
      radiusTop: 0.2,
      radiusBottom: 0.6,
      height: 1,
      radialSegments: 8,
      heightSegments: 3,
      center: [0, 1, 0],
      material: 'Pipe',
    });
  }),
  c('cylinder open ended', (m) => {
    m.cylinder({
      radiusTop: 0.5,
      radiusBottom: 0.5,
      height: 1,
      radialSegments: 6,
      openEnded: true,
    });
  }),
  c('cylinder pointed top', (m) => {
    m.cylinder({ radiusTop: 0, radiusBottom: 0.5, height: 1, radialSegments: 8 });
  }),
  c(
    'cylinder two radial segments',
    (m) => {
      m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 2 });
    },
    'model-invalid-argument',
  ),
  c(
    'cylinder fractional radial segments',
    (m) => {
      m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 6.5 });
    },
    'model-invalid-argument',
  ),
  c('cylinder metric uv', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8, uv: 'metric' });
  }),
  c('cylinder by tolerance', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, tolerance: 0.01 });
  }),
  c('sphere', (m) => {
    m.sphere({ radius: 0.5, widthSegments: 12, heightSegments: 8, label: 's' });
  }),
  c('sphere coarse offset', (m) => {
    m.sphere({ radius: 2, widthSegments: 3, heightSegments: 2, center: [1, 1, 1] });
  }),
  c(
    'sphere zero radius',
    (m) => {
      m.sphere({ radius: 0, widthSegments: 8, heightSegments: 4 });
    },
    'model-invalid-argument',
  ),
  c(
    'sphere fractional segments',
    (m) => {
      m.sphere({ radius: 1, widthSegments: 8.5, heightSegments: 4 });
    },
    'model-invalid-argument',
  ),
  c(
    'sphere infinite radius',
    (m) => {
      m.sphere({ radius: Number.POSITIVE_INFINITY, widthSegments: 8, heightSegments: 4 });
    },
    'model-invalid-argument',
  ),
  c('torus', (m) => {
    m.torus({ radius: 1, tube: 0.25, radialSegments: 8, tubularSegments: 16, label: 't' });
  }),
  c('torus partial angle', (m) => {
    m.torus({ radius: 1, tube: 0.25, radialSegments: 6, tubularSegments: 8, angle: 180 });
  }),
  c(
    'torus tube wider than radius',
    (m) => {
      m.torus({ radius: 0.2, tube: 0.5, radialSegments: 6, tubularSegments: 8 });
    },
    'model-invalid-argument',
  ),
  c('revolve open profile', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.7, 0.5],
        [0.4, 1],
      ],
      segments: 12,
      label: 'r',
    });
  }),
  c('revolve profile on the axis', (m) => {
    m.revolve({
      points: [
        [0, 0],
        [0.5, 0],
        [0.5, 1],
        [0, 1],
      ],
      segments: 8,
      material: 'Lathe',
    });
  }),
  c('revolve closed profile', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.8, 0],
        [0.8, 0.3],
        [0.5, 0.3],
        [0.5, 0],
      ],
      segments: 10,
    });
  }),
  c('revolve partial angle', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.5, 1],
      ],
      segments: 6,
      angle: 90,
    });
  }),
  c('revolve metric uv', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.5, 1],
      ],
      segments: 8,
      uv: 'metric',
    });
  }),
  c(
    'revolve fractional segments',
    (m) => {
      m.revolve({
        points: [
          [0.5, 0],
          [0.5, 1],
        ],
        segments: 7.5,
      });
    },
    'model-invalid-argument',
  ),
  c(
    'revolve single point',
    (m) => {
      m.revolve({ points: [[0.5, 0]], segments: 8 });
    },
    'model-invalid-argument',
  ),
  c('sweep straight', (m) => {
    m.sweep({
      profile: [
        [-0.1, -0.1],
        [0.1, -0.1],
        [0.1, 0.1],
        [-0.1, 0.1],
      ],
      path: [
        [0, 0, 0],
        [0, 0, 2],
      ],
      label: 'rail',
    });
  }),
  c('sweep bent polyline', (m) => {
    m.sweep({
      profile: lProfile.map(([x, y]) => [x * 0.2, y * 0.2] as const),
      path: [
        [0, 0, 0],
        [0, 0, 1],
        [1, 0, 1],
        [1, 1, 1],
      ],
      material: 'Rail',
    });
  }),
  c('sweep without caps', (m) => {
    m.sweep({
      profile: [
        [0, 0],
        [0.2, 0],
        [0.1, 0.2],
      ],
      path: [
        [0, 0, 0],
        [1, 0, 0],
        [2, 1, 0],
      ],
      caps: false,
      sharpAngle: 20,
    });
  }),
  c('sweep clockwise profile', (m) => {
    m.sweep({
      profile: [
        [-0.1, 0.1],
        [0.1, 0.1],
        [0.1, -0.1],
        [-0.1, -0.1],
      ],
      path: [
        [0, 0, 0],
        [0, 1, 0],
      ],
      up: [1, 0, 0],
    });
  }),
  ...(
    [
      [[1, 0, 0], undefined],
      [[-1, 0, 0], undefined],
      [[0, 1, 0], undefined],
      [[0, -1, 0], undefined],
      [[0, 0, -1], undefined],
      [[0.3, 1, 0.2], undefined],
      [
        [1, 1, 1],
        [0, 0, 1],
      ],
      [[0, 0.001, 1], undefined],
      [
        [2, 0, 0],
        [1, 0, 0],
      ],
      [
        [0.2, -0.7, 0.4],
        [0.3, 0.1, -1],
      ],
    ] as readonly (readonly [Tuple3, Tuple3 | undefined])[]
  ).map(([to, up]) =>
    c(`sweep towards ${to.join(' ')}${up === undefined ? '' : ` up ${up.join(' ')}`}`, (m) => {
      m.sweep({
        profile: lProfile.map(([x, y]) => [x * 0.3, y * 0.2] as const),
        path: [
          [0.1, 0.2, 0.3],
          [0.1 + to[0], 0.2 + to[1], 0.3 + to[2]],
        ],
        ...(up === undefined ? {} : { up }),
        label: 'bar',
      });
    }),
  ),
  c(
    'sweep repeated path point',
    (m) => {
      m.sweep({
        profile: [
          [0, 0],
          [0.2, 0],
          [0.1, 0.2],
        ],
        path: [
          [0, 0, 0],
          [0, 0, 0],
        ],
      });
    },
    'model-degenerate',
  ),
  c('sweep twisted', (m) => {
    m.sweep({
      profile: [
        [-0.1, -0.1],
        [0.1, -0.1],
        [0.1, 0.1],
        [-0.1, 0.1],
      ],
      path: [
        [0, 0, 0],
        [0, 0, 2],
      ],
      twist: 45,
      segments: 4,
    });
  }),
];

const REGION: readonly Case[] = [
  c('extrude one face', (m) => {
    unitBox(m, () => m);
    m.extrude(sel.facing('+y'), { distance: 0.5, region: 'merged', label: 'up' });
  }),
  c('extrude two adjacent faces merged', (m) => {
    m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
    m.extrude(sel.facing('+y'), { distance: 0.3, region: 'merged', label: 'up' });
  }),
  c('extrude two adjacent faces per face', (m) => {
    m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
    m.extrude(sel.facing('+y'), { distance: 0.3, region: 'perFace', label: 'up' });
  }),
  c('extrude around a corner', (m) => {
    unitBox(m, () => m);
    m.extrude(sel.facing('+y').or(sel.facing('+x')), {
      distance: 0.2,
      region: 'merged',
      label: 'up',
    });
  }),
  c('extrude inward', (m) => {
    unitBox(m, () => m);
    m.extrude(sel.facing('+y'), { distance: -0.3, region: 'merged' });
  }),
  c('extrude on an open mesh', (m) => {
    openBox(m);
    m.extrude(sel.facing('+x'), { distance: 0.4, region: 'merged', label: 'side' });
  }),
  c('extrude a plane', (m) => {
    m.plane({ width: 1, height: 1, widthSegments: 2 });
    m.extrude(sel.all(), { distance: 0.2, region: 'merged', label: 'slab' });
  }),
  c(
    'extrude zero distance',
    (m) => {
      unitBox(m, () => m);
      m.extrude(sel.facing('+y'), { distance: 0, region: 'merged' });
    },
    'model-invalid-argument',
  ),
  c(
    'extrude empty selection',
    (m) => {
      unitBox(m, () => m);
      m.extrude(sel.tag('missing'), { distance: 0.5, region: 'merged' });
    },
    'model-selection-empty',
  ),
  c('inset one face', (m) => {
    unitBox(m, () => m);
    m.inset(sel.facing('+y'), { thickness: 0.2, region: 'merged', label: 'in' });
  }),
  c('inset merged strip', (m) => {
    m.box({ size: [3, 1, 1], segments: [3, 1, 1] });
    m.inset(sel.facing('+y'), { thickness: 0.1, region: 'merged', label: 'in' });
  }),
  c('inset per face', (m) => {
    m.box({ size: [3, 1, 1], segments: [3, 1, 1] });
    m.inset(sel.facing('+y'), { thickness: 0.1, region: 'perFace', label: 'in' });
  }),
  c('inset every face of a box', (m) => {
    unitBox(m, () => m);
    m.inset(sel.all(), { thickness: 0.1, region: 'perFace', label: 'in' });
  }),
  c('inset an open mesh rim', (m) => {
    openBox(m);
    m.inset(sel.facing('+x'), { thickness: 0.1, region: 'merged', label: 'in' });
  }),
  c(
    'inset too thick',
    (m) => {
      unitBox(m, () => m);
      m.inset(sel.facing('+y'), { thickness: 0.7, region: 'merged' });
    },
    'model-degenerate',
  ),
  c(
    'inset negative thickness',
    (m) => {
      unitBox(m, () => m);
      m.inset(sel.facing('+y'), { thickness: -0.1, region: 'merged' });
    },
    'model-invalid-argument',
  ),
  c('offset one face', (m) => {
    unitBox(m, () => m);
    m.offset(sel.facing('+y'), { distance: 0.3, region: 'merged', label: 'off' });
  }),
  c('offset around a corner', (m) => {
    unitBox(m, () => m);
    m.offset(sel.facing('+y').or(sel.facing('+x')), {
      distance: 0.2,
      region: 'merged',
      label: 'off',
    });
  }),
  c('offset a cylinder side', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8, label: 'c' });
    m.offset(sel.createdBy('c', 'side'), { distance: 0.1, region: 'merged', label: 'off' });
  }),
  c('offset per face', (m) => {
    m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
    m.offset(sel.facing('+y'), { distance: 0.2, region: 'perFace', label: 'off' });
  }),
  c('offset inward', (m) => {
    unitBox(m, () => m);
    m.offset(sel.facing('+y'), { distance: -0.2, region: 'merged' });
  }),
];

const BEVEL: readonly Case[] = [
  ...[1, 2, 3, 4].flatMap((segments) => [
    c(`bevel every box edge, ${segments} segments`, (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0.05, segments, label: 'round' });
    }),
    c(`bevel the four y edges of a box, ${segments} segments`, (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.parallel('y', 5), { width: 0.05, segments, label: 'round' });
    }),
    c(`bevel the top rim of a box, ${segments} segments`, (m) => {
      unitBox(m, () => m);
      m.bevel(sel.facing('+y').boundary(), { width: 0.08, segments, label: 'rim' });
    }),
    c(`bevel plinth: y edges then the top rim, ${segments} segments`, (m) => {
      slab(m);
      m.bevel(sel.edges.parallel('y', 5), { width: 0.045, segments, label: 'arris' });
      m.bevel(sel.facing('+y').boundary(), { width: 0.03, segments, label: 'rim' });
    }),
  ]),
  c('bevel one edge', (m) => {
    unitBox(m, () => m);
    m.bevel(sel.facing('+x').boundary().and(sel.facing('+z').boundary()), {
      width: 0.1,
      segments: 2,
      label: 'one',
    });
  }),
  c('bevel two edges meeting at a corner', (m) => {
    unitBox(m, () => m);
    m.bevel(
      sel
        .facing('+x')
        .boundary()
        .and(sel.facing('+y').or(sel.facing('+z')).boundary()),
      {
        width: 0.1,
        segments: 2,
        label: 'two',
      },
    );
  }),
  c('bevel x and z edges of a slab', (m) => {
    slab(m);
    m.bevel(sel.edges.parallel('x', 5).or(sel.edges.parallel('z', 5)), {
      width: 0.05,
      segments: 2,
    });
  }),
  c('bevel the y edges of an open box', (m) => {
    unitBox(m, () => m);
    m.delete(sel.facing('+y'));
    m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 2, label: 'post' });
  }),
  c('bevel the floor rim of an open box', (m) => {
    unitBox(m, () => m);
    m.delete(sel.facing('+y'));
    m.bevel(sel.facing('-y').boundary(), { width: 0.1, segments: 3, label: 'keel' });
  }),
  c('bevel sharp edges', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.edges.parallel('y', 5), { sharp: true });
    m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 1 });
    m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 2 });
  }),
  c('bevel a tagged box keeps shared tags', (m) => {
    m.box({ size: [1, 1, 1], tag: 'skin', label: 'body' });
    m.attributes(sel.facing('+y'), { tag: 'roof' });
    m.bevel(sel.edges.all(), { width: 0.05, segments: 2, tag: 'soft' });
  }),
  c('bevel a wedge with unequal dihedral angles', (m) => {
    m.box({ size: [2, 1, 1] });
    m.attributes(sel.facing('+x'), { tag: 'nose' });
    m.attributes(sel.facing('+y'), { tag: 'roof' });
    m.transform(sel.tag('nose'), [1, 0, 0, 0.6, 0, 1, 0, 0.3, 0, 0, 1, 0]);
    m.transform(sel.tag('roof'), scaleMatrix([0.7, 1, 0.8], [0, 0.5, 0]), { pivot: [0, 0.5, 0] });
    m.bevel(sel.edges.all(), { width: 0.06, segments: 3 });
  }),
  c('bevel every edge of a cylinder', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 });
    m.bevel(sel.edges.dihedral('>', 60), { width: 0.05, segments: 2 });
  }),
  c(
    'bevel a mixed material edge without a slot',
    (m) => {
      unitBox(m, () => m);
      m.attributes(sel.facing('+y'), { material: 'Lid' });
      m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 1 });
    },
    'model-invalid-argument',
  ),
  c('bevel a mixed material edge into a slot', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.facing('+y'), { material: 'Lid' });
    m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 2, material: 'Trim' });
  }),
  c(
    'bevel more than 64 segments',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0.05, segments: 65 });
    },
    'model-invalid-argument',
  ),
  c('bevel next to a touching part', (m, part) => {
    unitBox(m, () => m);
    m.append(
      part((p) => {
        p.box({ size: [0.5, 0.5, 0.5], center: [0, 0.75, 0] });
      }),
    );
    m.bevel(sel.edges.parallel('y', 5).and(sel.facing('-y').boundary().not()), {
      width: 0.05,
      segments: 2,
    });
  }),
  c('bevel a concave corner', (m) => {
    m.box({ size: [2, 1, 2], segments: [2, 1, 2] });
    m.extrude(sel.near([0.5, 0.5, 0.5]), { distance: 0.5, region: 'merged', label: 'step' });
    m.bevel(sel.createdBy('step', 'side').boundary(), { width: 0.05, segments: 2 });
  }),
  c('bevel a segmented box along y', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 3, 1] });
    m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 2, label: 'post' });
  }),
  c('bevel with tag and material', (m) => {
    m.box({ size: [1, 1, 1], material: 'Body' });
    m.bevel(sel.edges.parallel('y', 5), {
      width: 0.1,
      segments: 2,
      label: 'trim',
      tag: 'trim',
      material: 'Trim',
    });
  }),
  c('bevel a cylinder cap rim', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 12, label: 'c' });
    m.bevel(sel.createdBy('c', 'top').boundary(), { width: 0.05, segments: 2, label: 'rim' });
  }),
  c('bevel an extruded boss rim', (m) => {
    unitBox(m, () => m);
    m.inset(sel.facing('+y'), { thickness: 0.2, region: 'merged', label: 'in' });
    m.extrude(sel.createdBy('in', 'inner'), { distance: 0.3, region: 'merged', label: 'boss' });
    m.bevel(sel.createdBy('boss', 'top').boundary(), { width: 0.04, segments: 2, label: 'rim' });
  }),
  c('bevel interior edges of an open mesh', (m) => {
    openBox(m);
    m.bevel(sel.facing('-y').boundary(), { width: 0.1, segments: 2, label: 'keel' });
  }),
  c('bevel clamped by a short edge', (m) => {
    m.box({ size: [1, 0.1, 1] });
    m.bevel(sel.edges.parallel('x', 5), { width: 0.2, segments: 2 });
  }),
  c(
    'bevel after uv projection',
    (m) => {
      unitBox(m, () => m);
      m.uv.project({ mode: 'box', scale: 1 });
      m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 2 });
    },
    'partial-uv',
  ),
  c(
    'bevel a boundary edge',
    (m) => {
      openBox(m);
      m.bevel(sel.edges.all(), { width: 0.05, segments: 1 });
    },
    'model-precondition',
  ),
  c(
    'bevel zero width',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0, segments: 1 });
    },
    'model-invalid-argument',
  ),
  c(
    'bevel zero segments',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0.1, segments: 0 });
    },
    'model-invalid-argument',
  ),
  c(
    'bevel empty selection',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.tag('missing').boundary(), { width: 0.1, segments: 1 });
    },
    'model-selection-empty',
  ),
  c('bevel per-edge widths', (m) => {
    unitBox(m, () => m);
    m.bevel(sel.edges.all(), {
      width: [{ edges: sel.edges.parallel('y', 5), width: 0.1 }],
      segments: 2,
    });
  }),
];

const ASSEMBLY: readonly Case[] = [
  c('append a box', (m, part) => {
    unitBox(m, () => m);
    m.append(
      part((p) => {
        p.box({ size: [0.5, 0.5, 0.5], material: 'Part', label: 'inner', tag: 'kit' });
      }),
      { translate: [2, 0, 0] },
    );
  }),
  c('append with label and tag', (m, part) => {
    m.box({ size: [1, 1, 1], material: 'Body', label: 'body' });
    m.append(
      part((p) => {
        p.box({ size: [0.5, 0.5, 0.5], material: 'Part', label: 'inner' });
        p.attributes(sel.facing('+y'), { tag: 'lid' });
      }),
      { translate: [0, 2, 0], label: 'kit', tag: 'kit' },
    );
  }),
  c('append into an empty session', (m, part) => {
    m.append(
      part((p) => {
        p.cylinder({ radiusTop: 0.2, radiusBottom: 0.2, height: 1, radialSegments: 8 });
      }),
    );
  }),
  c('append a transformed bevelled part twice', (m, part) => {
    const post = part((p) => {
      p.box({ size: [0.2, 1, 0.2], material: 'Post' });
      p.bevel(sel.edges.parallel('y', 5), { width: 0.03, segments: 2 });
      p.transform(sel.all(), rotateMatrix('y', 30));
      p.transform(sel.all(), scaleMatrix([1, 1.5, 1]));
    });
    slab(m);
    m.append(post, { translate: [1, 1.5, 1] });
    m.append(post, { translate: [-1, 1.5, -1], label: 'post', tag: 'posts' });
  }),
  c(
    'append a part with uvs',
    (m, part) => {
      unitBox(m, () => m);
      m.append(
        part((p) => {
          p.box({ size: [1, 1, 1] });
          p.uv.project({ mode: 'box', scale: 1 });
        }),
        { translate: [3, 0, 0] },
      );
    },
    'partial-uv',
  ),
  c(
    'append an empty session',
    (m, part) => {
      m.append(part(() => {}));
    },
    'model-op-no-effect',
  ),
  c(
    'append an empty session into a box',
    (m, part) => {
      unitBox(m, () => m);
      m.append(part(() => {}));
    },
    'model-op-no-effect',
  ),
  c(
    'append itself',
    (m) => {
      unitBox(m, () => m);
      m.append(m);
    },
    'model-invalid-argument',
  ),
  c(
    'append a poisoned session',
    (m, part) => {
      unitBox(m, () => m);
      m.append(
        part((p) => {
          p.box({ size: [1, 0, 1] });
        }),
      );
    },
    'model-precondition',
  ),
  c('array linear', (m) => {
    m.box({ size: [0.5, 0.5, 0.5], label: 'seed' });
    arrayGeometry(m, sel.all(), { linear: { count: 4, offset: [1, 0, 0] }, label: 'row' });
  }),
  c('array linear of a selection', (m, part) => {
    slab(m);
    m.append(
      part((p) => {
        p.box({ size: [0.2, 1, 0.2], material: 'Post' });
      }),
      { translate: [-2, 1.25, 0], tag: 'post' },
    );
    arrayGeometry(m, sel.tag('post'), { linear: { count: 5, offset: [1, 0, 0] }, tag: 'posts' });
  }),
  c('array radial', (m) => {
    m.box({ size: [0.2, 0.2, 0.2], center: [1, 0, 0] });
    arrayGeometry(m, sel.all(), { radial: { count: 6, axis: 'y' }, label: 'ring' });
  }),
  c('array radial partial about a centre', (m) => {
    m.box({ size: [0.2, 0.2, 0.2], center: [1, 0, 0] });
    arrayGeometry(m, sel.all(), {
      radial: { count: 3, axis: [0, 0, 1], angle: 90, center: [0, 1, 0] },
    });
  }),
  c(
    'array count one',
    (m) => {
      unitBox(m, () => m);
      arrayGeometry(m, sel.all(), { linear: { count: 1, offset: [1, 0, 0] } });
    },
    'model-invalid-argument',
  ),
  c('mirror a half box', (m) => {
    m.box({ size: [1, 2, 2], center: [0.5, 0, 0] });
    m.delete(sel.facing('-x'));
    m.mirror({ axis: 'x' });
  }),
  c('mirror a detached box', (m) => {
    m.box({ size: [1, 1, 1], center: [2, 0, 0], material: 'Side', label: 'side' });
    m.mirror({ axis: 'x' });
  }),
  c('mirror across z with uvs', (m) => {
    m.box({ size: [1, 1, 1], center: [0, 0, 0.5] });
    m.delete(sel.facing('-z'));
    m.uv.project({ mode: 'box', scale: 1 });
    m.mirror({ axis: 'z' });
  }),
  c('fill the hole of an open box', (m) => {
    openBox(m);
    m.fillHoles(sel.edges.meshBoundary(), { label: 'lid', material: 'Lid' });
  }),
  c('fill both ends of an open cylinder', (m) => {
    m.cylinder({
      radiusTop: 0.5,
      radiusBottom: 0.5,
      height: 1,
      radialSegments: 8,
      openEnded: true,
    });
    m.fillHoles(sel.edges.meshBoundary(), { label: 'cap', tag: 'caps' });
  }),
  c(
    'fill holes of a closed mesh',
    (m) => {
      unitBox(m, () => m);
      m.fillHoles(sel.edges.meshBoundary());
    },
    'model-selection-empty',
  ),
  c(
    'fill holes from interior edges',
    (m) => {
      unitBox(m, () => m);
      m.fillHoles(sel.edges.all());
    },
    'model-precondition',
  ),
  c('panel line across a box face', (m) => {
    m.box({ size: [2, 1, 1] });
    cutPanelLine(
      m,
      { faces: sel.facing('+y'), point: [0.25, 0, 0], normal: [1, 0, 0] },
      { width: 0.05, depth: 0.02, label: 'seam', material: 'Groove' },
    );
  }),
  c('panel line across several faces', (m) => {
    m.box({ size: [2, 1, 1], segments: [1, 1, 2] });
    cutPanelLine(
      m,
      { faces: sel.facing('+y').or(sel.facing('+z')), point: [0, 0, 0], normal: [1, 0, 0] },
      { width: 0.04, depth: 0.02, label: 'seam', tag: 'seam' },
    );
  }),
  c(
    'panel line missing the faces',
    (m) => {
      m.box({ size: [2, 1, 1] });
      cutPanelLine(
        m,
        { faces: sel.facing('+y'), point: [5, 0, 0], normal: [1, 0, 0] },
        { width: 0.05, depth: 0.02 },
      );
    },
    'model-op-no-effect',
  ),
  c('panel line v profile', (m) => {
    m.box({ size: [2, 1, 1] });
    cutPanelLine(
      m,
      { faces: sel.facing('+y'), point: [0.25, 0, 0], normal: [1, 0, 0] },
      { width: 0.05, depth: 0.02, profile: 'v' },
    );
  }),
];

const NON_FINITE: readonly Case[] = [
  ...(
    [
      ['plane', (m) => m.plane({ width: Number.POSITIVE_INFINITY, height: 1 })],
      [
        'cylinder',
        (m) =>
          m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: Number.NaN, radialSegments: 8 }),
      ],
      [
        'torus',
        (m) => m.torus({ radius: Number.NaN, tube: 0.1, radialSegments: 6, tubularSegments: 8 }),
      ],
      [
        'revolve',
        (m) =>
          m.revolve({
            points: [
              [0.5, 0],
              [Number.NaN, 1],
            ],
            segments: 8,
          }),
      ],
      [
        'sweep',
        (m) =>
          m.sweep({
            profile: [
              [0, 0],
              [0.2, 0],
              [0.1, 0.2],
            ],
            path: [
              [0, 0, 0],
              [0, Number.POSITIVE_INFINITY, 0],
            ],
          }),
      ],
      ['box center', (m) => m.box({ size: [1, 1, 1], center: [0, Number.NaN, 0] })],
      [
        'extrude',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.extrude(sel.facing('+y'), { distance: Number.NaN, region: 'merged' });
        },
      ],
      [
        'inset',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.inset(sel.facing('+y'), { thickness: Number.POSITIVE_INFINITY, region: 'merged' });
        },
      ],
      [
        'offset',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.offset(sel.facing('+y'), { distance: Number.NaN, region: 'merged' });
        },
      ],
      [
        'bevel',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.bevel(sel.edges.all(), { width: Number.NaN, segments: 1 });
        },
      ],
      [
        'translate',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.transform(sel.all(), [1, 0, 0, Number.NaN, 0, 1, 0, 0, 0, 0, 1, 0]);
        },
      ],
      [
        'scale',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.transform(sel.all(), scaleMatrix([1, 1, 1], [0, Number.NaN, 0]), {
            pivot: [0, Number.NaN, 0],
          });
        },
      ],
      [
        'rotate',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.transform(sel.all(), rotateMatrix('y', Number.NaN));
        },
      ],
      [
        'array',
        (m) => {
          m.box({ size: [1, 1, 1] });
          arrayGeometry(m, sel.all(), { linear: { count: 2, offset: [Number.NaN, 0, 0] } });
        },
      ],
      [
        'append',
        (m) => {
          m.box({ size: [1, 1, 1] });
          const p = model();
          p.box({ size: [1, 1, 1] });
          m.append(p, { translate: [0, Number.POSITIVE_INFINITY, 0] });
          p.dispose();
        },
      ],
      [
        'mirror',
        (m) => {
          m.box({ size: [1, 1, 1], center: [1, 0, 0] });
          m.mirror({ axis: 'x', weldDistance: Number.NaN });
        },
      ],
      [
        'uv project',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.uv.project({ mode: 'box', scale: Number.NaN });
        },
      ],
      [
        'subdivide',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.subdivide(sel.all(), { levels: 1, creaseSharpness: Number.NaN });
        },
      ],
    ] as readonly (readonly [string, (m: Model) => void])[]
  ).map(([name, build]) => c(`non-finite ${name}`, build, 'model-invalid-argument')),
];

const square: readonly (readonly [number, number])[] = [
  [-0.1, -0.1],
  [0.1, -0.1],
  [0.1, 0.1],
  [-0.1, 0.1],
];
const upward: readonly Tuple3[] = [
  [0, 0, 0],
  [0, 0, 1],
];

/** Arguments at or past the edge of what an operator accepts. */
const EDGE_ARGUMENTS: readonly Case[] = (
  [
    [
      'box zero segments',
      'model-invalid-argument',
      (m) => m.box({ size: [1, 1, 1], segments: [0, 1, 1] }),
    ],
    [
      'plane zero segments',
      'model-invalid-argument',
      (m) => m.plane({ width: 1, height: 1, widthSegments: 0 }),
    ],
    [
      'cylinder negative height',
      'model-invalid-argument',
      (m) => m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: -1, radialSegments: 8 }),
    ],
    [
      'cylinder without radius',
      'model-invalid-argument',
      (m) => m.cylinder({ radiusTop: 0, radiusBottom: 0, height: 1, radialSegments: 8 }),
    ],
    [
      'cylinder negative radius',
      'model-invalid-argument',
      (m) => m.cylinder({ radiusTop: -0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 }),
    ],
    [
      'cylinder zero height segments',
      'model-invalid-argument',
      (m) =>
        m.cylinder({
          radiusTop: 0.5,
          radiusBottom: 0.5,
          height: 1,
          radialSegments: 8,
          heightSegments: 0,
        }),
    ],
    [
      'sphere one height segment',
      'model-invalid-argument',
      (m) => m.sphere({ radius: 1, widthSegments: 8, heightSegments: 1 }),
    ],
    [
      'sphere two width segments',
      'model-invalid-argument',
      (m) => m.sphere({ radius: 1, widthSegments: 2, heightSegments: 4 }),
    ],
    [
      'torus two radial segments',
      'model-invalid-argument',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 2, tubularSegments: 8 }),
    ],
    [
      'torus two tubular segments',
      'model-invalid-argument',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 6, tubularSegments: 2 }),
    ],
    [
      'torus zero angle',
      'model-invalid-argument',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 6, tubularSegments: 8, angle: 0 }),
    ],
    [
      'torus angle past a turn',
      'model-invalid-argument',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 6, tubularSegments: 8, angle: 400 }),
    ],
    [
      'torus tube equal to radius',
      'model-invalid-argument',
      (m) => m.torus({ radius: 0.5, tube: 0.5, radialSegments: 6, tubularSegments: 8 }),
    ],
    [
      'revolve negative radius',
      'model-invalid-argument',
      (m) =>
        m.revolve({
          points: [
            [-0.5, 0],
            [0.5, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve interior point on the axis',
      'model-invalid-argument',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0, 0.5],
            [0.5, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve profile on the axis only',
      'model-degenerate',
      (m) =>
        m.revolve({
          points: [
            [0, 0],
            [0, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve repeated point',
      'model-degenerate',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve closed solid listed top to bottom',
      'model-degenerate',
      (m) =>
        m.revolve({
          points: [
            [0, 1],
            [0.5, 1],
            [0.5, 0],
            [0, 0],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve open profile listed top to bottom',
      'ok',
      (m) =>
        m.revolve({
          points: [
            [0.5, 1],
            [0.5, 0],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve loop wound inward',
      'model-degenerate',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 0.3],
            [0.8, 0.3],
            [0.8, 0],
            [0.5, 0],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve two segments',
      'model-invalid-argument',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 2,
        }),
    ],
    [
      'revolve zero angle',
      'model-invalid-argument',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 8,
          angle: 0,
        }),
    ],
    [
      'revolve partial with one segment',
      'ok',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 1,
          angle: 90,
        }),
    ],
    [
      'sweep crossing profile',
      'model-degenerate',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1, 1],
            [1, 0],
            [0, 1],
          ],
          path: upward,
        }),
    ],
    [
      'sweep colinear profile',
      'model-degenerate',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1, 0],
            [2, 0],
          ],
          path: upward,
        }),
    ],
    [
      'sweep repeated profile point',
      'model-degenerate',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1, 0],
            [1, 0],
            [0, 1],
          ],
          path: upward,
        }),
    ],
    [
      'sweep closed profile list',
      'ok',
      (m) =>
        m.sweep({ profile: [...square, square[0] as readonly [number, number]], path: upward }),
    ],
    [
      'sweep zero up',
      'model-invalid-argument',
      (m) => m.sweep({ profile: square, path: upward, up: [0, 0, 0] }),
    ],
    [
      'sweep sharp angle past 180',
      'model-invalid-argument',
      (m) => m.sweep({ profile: square, path: upward, sharpAngle: 200 }),
    ],
    [
      'sweep negative sharp angle',
      'model-invalid-argument',
      (m) => m.sweep({ profile: square, path: upward, sharpAngle: -1 }),
    ],
    [
      'sweep tiny section',
      'model-degenerate',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1e-7, 0],
            [0, 1e-7],
          ],
          path: upward,
        }),
    ],
    [
      'inset zero thickness',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.inset(sel.facing('+y'), { thickness: 0, region: 'merged' });
      },
    ],
    [
      'offset zero distance',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.offset(sel.facing('+y'), { distance: 0, region: 'merged' });
      },
    ],
    [
      'extrude a whole closed box',
      'model-degenerate',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.extrude(sel.all(), { distance: 0.2, region: 'merged' });
      },
    ],
    [
      'inset a whole closed box merged',
      'ok',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.inset(sel.all(), { thickness: 0.1, region: 'merged' });
      },
    ],
    [
      'array zero count',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        arrayGeometry(m, sel.all(), { linear: { count: 0, offset: [1, 0, 0] } });
      },
    ],
    [
      'array fractional count',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        arrayGeometry(m, sel.all(), { linear: { count: 2.5, offset: [1, 0, 0] } });
      },
    ],
    [
      'array zero offset',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        arrayGeometry(m, sel.all(), { linear: { count: 2, offset: [0, 0, 0] } });
      },
    ],
    [
      'array radial zero axis',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1], center: [2, 0, 0] });
        arrayGeometry(m, sel.all(), { radial: { count: 3, axis: [0, 0, 0] } });
      },
    ],
    [
      'array radial zero angle',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1], center: [2, 0, 0] });
        arrayGeometry(m, sel.all(), { radial: { count: 3, axis: 'y', angle: 0 } });
      },
    ],
    [
      'array radial unnormalized axis',
      'ok',
      (m) => {
        m.box({ size: [0.2, 0.2, 0.2], center: [1, 0, 0] });
        arrayGeometry(m, sel.all(), { radial: { count: 4, axis: [0, 3, 0], angle: 270 } });
      },
    ],
    [
      // Exercise several reallocations without a face budget.
      'array of many copies',
      'ok',
      (m) => {
        m.box({ size: [1, 1, 1] });
        arrayGeometry(m, sel.all(), { linear: { count: 2000, offset: [2, 0, 0] } });
      },
    ],
    [
      'mirror negative weld distance',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1], center: [1, 0, 0] });
        m.mirror({ axis: 'x', weldDistance: -1 });
      },
    ],
    [
      'mirror a centred box',
      'model-precondition',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.mirror({ axis: 'x' });
      },
    ],
    [
      'subdivide fractional levels',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.subdivide(sel.all(), { levels: 1.5 });
      },
    ],
    [
      'subdivide zero crease sharpness',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.subdivide(sel.all(), { levels: 1, creaseSharpness: 0 });
      },
    ],
    [
      'scale by zero',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.transform(sel.all(), scaleMatrix([0, 1, 1]));
      },
    ],
    [
      'translate by nothing',
      'ok',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.transform(sel.all(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
      },
    ],
    [
      'rotate by nothing',
      'ok',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.transform(sel.all(), rotateMatrix('y', 0));
      },
    ],
    [
      'rotate by several turns',
      'ok',
      (m) => {
        m.box({ size: [1, 2, 3] });
        m.transform(sel.all(), rotateMatrix('x', 765));
      },
    ],
    [
      'uv project negative scale',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.uv.project({ mode: 'box', scale: -1 });
      },
    ],
    [
      'uv project cylinder without an axis',
      'ok',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.uv.project({ mode: 'cylinder', scale: 1 });
      },
    ],
    [
      'uv project planar without an axis',
      'ok',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.uv.project({ mode: 'planar', scale: 1 });
      },
    ],
    [
      'tag with an empty name',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.attributes(sel.all(), { tag: '' });
      },
    ],
    [
      'assign an empty slot name',
      'model-invalid-argument',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.attributes(sel.all(), { material: '' });
      },
    ],
    [
      'operate on a deleted mesh',
      'model-selection-empty',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.delete(sel.all());
        m.extrude(sel.all(), { distance: 1, region: 'merged' });
      },
    ],
    [
      'fill holes twice',
      'model-selection-empty',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.delete(sel.facing('+y'));
        m.fillHoles(sel.edges.meshBoundary());
        m.fillHoles(sel.edges.meshBoundary());
      },
    ],
    [
      'flip an open mesh',
      'ok',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.delete(sel.facing('+y'));
        m.flip(sel.all());
      },
    ],
  ] as const satisfies readonly (readonly [string, Outcome, Build])[]
).map(([name, outcome, build]) => c(name, build, outcome));

const TRANSFORM: readonly Case[] = [
  c('translate everything', (m) => {
    unitBox(m, () => m);
    m.transform(sel.all(), [1, 0, 0, 1, 0, 1, 0, 2, 0, 0, 1, 3]);
  }),
  c('translate one face', (m) => {
    unitBox(m, () => m);
    m.transform(sel.facing('+y'), [1, 0, 0, 0.2, 0, 1, 0, 0.5, 0, 0, 1, 0]);
  }),
  c(
    'translate empty selection',
    (m) => {
      unitBox(m, () => m);
      m.transform(sel.tag('missing'), [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0]);
    },
    'model-selection-empty',
  ),
  c('scale about a pivot', (m) => {
    unitBox(m, () => m);
    m.transform(sel.facing('+y'), scaleMatrix([0.5, 1, 0.5], [0, 0.5, 0]), { pivot: [0, 0.5, 0] });
  }),
  c('scale by a negative factor flips component orientation outward', (m) => {
    unitBox(m, () => m);
    m.transform(sel.all(), scaleMatrix([-1, 1, 1]));
  }),
  ...(['x', 'y', 'z'] as const).map((axis) =>
    c(`rotate about ${axis}`, (m) => {
      m.box({ size: [1, 2, 3] });
      m.transform(sel.all(), rotateMatrix(axis, 37, [0.5, 0.25, -1]), { pivot: [0.5, 0.25, -1] });
    }),
  ),
  c('rotate one face', (m) => {
    unitBox(m, () => m);
    m.transform(sel.facing('+y'), rotateMatrix('y', 45));
  }),
  c('translate vertices', (m) => {
    unitBox(m, () => m);
    m.transform(sel.facing('+y').toVerts('touching'), [1, 0, 0, 0, 0, 1, 0, 0.5, 0, 0, 1, 0]);
  }),
  c('taper a box', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 4, 1] });
    m.taper(sel.all(), { axis: 'y', factor: 0.5 });
  }),
  c('taper one axis over a range', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 4, 1] });
    m.taper(sel.all(), { axis: 'y', factor: 2, axes: ['x'], range: [0, 1] });
  }),
  c('taper about an origin', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 4, 1], center: [1, 0, 1] });
    m.taper(sel.all(), { axis: 'y', factor: 0.25, origin: [1, 0, 1] });
  }),
  c(
    'taper factor one',
    (m) => {
      unitBox(m, () => m);
      m.taper(sel.all(), { axis: 'y', factor: 1 });
    },
    'model-invalid-argument',
  ),
  c(
    'taper negative factor',
    (m) => {
      unitBox(m, () => m);
      m.taper(sel.all(), { axis: 'y', factor: -1 });
    },
    'model-invalid-argument',
  ),
  c('flip one face', (m) => {
    m.plane({ width: 1, height: 1, widthSegments: 2 });
    m.flip(sel.all());
  }),
  c('flip a whole box', (m) => {
    unitBox(m, () => m);
    m.uv.project({ mode: 'box', scale: 1 });
    m.flip(sel.all());
  }),
  c(
    'flip part of a closed mesh',
    (m) => {
      unitBox(m, () => m);
      m.flip(sel.facing('+y'));
    },
    'model-precondition',
  ),
  c('delete one face', (m) => {
    unitBox(m, () => m);
    m.delete(sel.facing('+y'));
  }),
  c(
    'delete everything',
    (m) => {
      unitBox(m, () => m);
      m.delete(sel.all());
    },
    'empty',
  ),
  c(
    'delete empty selection',
    (m) => {
      unitBox(m, () => m);
      m.delete(sel.tag('missing'));
    },
    'model-selection-empty',
  ),
];

const SUBDIVIDE: readonly Case[] = [
  ...(['catmullClark', 'simple'] as const).flatMap((scheme) => [
    c(`subdivide a box, ${scheme}`, (m) => {
      m.box({ size: [1, 1, 1], material: 'Body', label: 'body', tag: 'skin' });
      m.subdivide(sel.all(), { levels: 2, scheme });
    }),
    c(`subdivide one face, ${scheme}`, (m) => {
      unitBox(m, () => m);
      m.subdivide(sel.facing('+y'), { levels: 1, scheme });
    }),
    c(`subdivide an open mesh, ${scheme}`, (m) => {
      openBox(m);
      m.subdivide(undefined, { levels: 1, scheme });
    }),
    c(`subdivide with uvs, ${scheme}`, (m) => {
      unitBox(m, () => m);
      m.uv.project({ mode: 'box', scale: 1 });
      m.subdivide(sel.all(), { levels: 1, scheme });
    }),
  ]),
  c('subdivide with sharp creases', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.facing('+y').boundary(), { sharp: true });
    m.subdivide(sel.all(), { levels: 2, scheme: 'catmullClark' });
  }),
  ...(['edgeOnly', 'edgeAndCorner'] as const).map((boundary) =>
    c(`subdivide a plane, boundary ${boundary}`, (m) => {
      m.plane({ width: 1, height: 1, widthSegments: 2, heightSegments: 2 });
      m.subdivide(sel.all(), { levels: 2, scheme: 'catmullClark', boundary });
    }),
  ),
  c('subdivide triangles and n-gons', (m) => {
    m.cylinder({ radiusTop: 0, radiusBottom: 0.5, height: 1, radialSegments: 5 });
    m.subdivide(sel.all(), { levels: 1, scheme: 'catmullClark' });
  }),
  c(
    'subdivide zero levels',
    (m) => {
      unitBox(m, () => m);
      m.subdivide(sel.all(), { levels: 0 });
    },
    'model-invalid-argument',
  ),
  c(
    'subdivide past the face budget',
    (m) => {
      unitBox(m, () => m);
      m.subdivide(sel.all(), { levels: 12 });
    },
    'model-work-budget',
  ),
];

const INTENT: readonly Case[] = [
  c('tag and assign', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.facing('+y'), { tag: 'roof' });
    m.attributes(sel.facing('+y').or(sel.facing('-y')), { tag: 'caps' });
    m.attributes(sel.tag('roof'), { material: 'Trim' });
    m.attributes(sel.facing('-y'), { material: 'Base' });
  }),
  c('assign then reassign', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.all(), { material: 'A' });
    m.attributes(sel.facing('+x'), { material: 'B' });
    m.attributes(sel.all(), { material: 'C' });
  }),
  c('tag more than 32 names', (m) => {
    unitBox(m, () => m);
    for (let i = 0; i < 40; i++) {
      m.attributes(i % 2 === 0 ? sel.facing('+y') : sel.all(), { tag: `t${i}` });
    }
  }),
  c(
    'tag empty selection',
    (m) => {
      unitBox(m, () => m);
      m.attributes(sel.tag('missing'), { tag: 'x' });
    },
    'model-selection-empty',
  ),
  c(
    'assign empty selection',
    (m) => {
      unitBox(m, () => m);
      m.attributes(sel.tag('missing'), { material: 'x' });
    },
    'model-selection-empty',
  ),
  c('mark sharp then clear some', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.edges.all(), { sharp: true });
    m.attributes(sel.edges.parallel('y', 5), { sharp: false });
  }),
  c('mark seams by dihedral', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 });
    m.attributes(sel.edges.dihedral('>', 60), { seam: true });
    m.attributes(sel.edges.parallel('y', 5).atLeast(8), { seam: true });
  }),
  c(
    'mark sharp empty selection',
    (m) => {
      unitBox(m, () => m);
      m.attributes(sel.tag('missing').boundary(), { sharp: true });
    },
    'model-selection-empty',
  ),
];

const UV: readonly Case[] = [
  ...(['box', 'planar', 'cylinder'] as const).map((mode) =>
    c(`uv project ${mode}`, (m) => {
      m.cylinder({ radiusTop: 0.5, radiusBottom: 0.3, height: 1, radialSegments: 8 });
      m.uv.project({ mode, scale: 0.5, ...(mode === 'box' ? {} : { axis: 'y' as const }) });
    }),
  ),
  c('uv project one face into uv1', (m) => {
    m.box({ size: [1, 2, 3], center: [1, 1, 1] });
    m.uv.project({
      mode: 'planar',
      axis: 'y',
      scale: 2,
      channel: 'uv1',
      faces: sel.facing('+y'),
    });
  }),
  c(
    'uv project zero scale',
    (m) => {
      unitBox(m, () => m);
      m.uv.project({ mode: 'box', scale: 0 });
    },
    'model-invalid-argument',
  ),
  c('uv unwrap a seamed box', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.edges.dihedral('>', 60), { seam: true });
    m.uv.unwrap({ seams: 'marked' });
  }),
  c('uv unwrap by sharp edges', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 });
    m.attributes(sel.edges.dihedral('>', 60), { sharp: true });
    m.attributes(sel.edges.parallel('y', 5).exactly(8), { seam: true });
    m.uv.unwrap({ seams: 'sharp' });
  }),
  c('uv unwrap an open sheet', (m) => {
    m.plane({ width: 2, height: 1, widthSegments: 4, heightSegments: 2 });
    m.transform(sel.all(), [1, 0, 0, 0, 0, 1, 0, 0.3, 0, 0, 1, 0]);
    m.uv.unwrap();
  }),
  c('uv unwrap then pack', (m) => {
    m.box({ size: [1, 2, 3] });
    m.attributes(sel.edges.dihedral('>', 60), { seam: true });
    m.uv.unwrap({ seams: 'marked' });
    m.uv.pack({ resolution: 1024, padding: 8 });
  }),
  c('uv pack projected islands without rotation', (m) => {
    m.box({ size: [1, 2, 3] });
    m.uv.project({ mode: 'box', scale: 1 });
    m.uv.pack({ resolution: 512, padding: { mips: 2 }, rotate: false });
  }),
  c(
    'uv pack without uvs',
    (m) => {
      unitBox(m, () => m);
      m.uv.pack({ resolution: 512, padding: 4 });
    },
    'model-precondition',
  ),
  c('uv auto on a box', (m) => {
    m.box({ size: [1, 2, 3] });
    m.uv.auto({ resolution: 1024, padding: 8 });
  }),
  c('uv auto on a bevelled box', (m) => {
    unitBox(m, () => m);
    m.bevel(sel.edges.all(), { width: 0.1, segments: 2 });
    m.uv.auto({ resolution: 1024, padding: 8 });
  }),
  c('uv unwrap expmap', (m) => {
    unitBox(m, () => m);
    m.attributes(sel.edges.dihedral('>', 60), { seam: true });
    m.uv.unwrap({ seams: 'marked', method: 'expmap' });
  }),
];

const overlapping = (m: Model, part: (build: (p: Model) => void) => Model): Model => {
  m.box({ size: [1, 1, 1], material: 'A', label: 'a' });
  return part((p) => {
    p.box({ size: [1, 1, 1], center: [0.5, 0.25, 0.25], material: 'B', label: 'b' });
  });
};

const BOOLEAN: readonly Case[] = [
  c('union of overlapping boxes', (m, part) => {
    m.boolean('union', overlapping(m, part));
  }),
  c('difference of overlapping boxes', (m, part) => {
    m.boolean('difference', overlapping(m, part));
  }),
  c('intersection of overlapping boxes', (m, part) => {
    m.boolean('intersection', overlapping(m, part));
  }),
  c('difference: a cylinder through a box', (m, part) => {
    m.box({ size: [1, 1, 1] });
    m.boolean(
      'difference',
      part((p) => {
        p.cylinder({ radiusTop: 0.2, radiusBottom: 0.2, height: 2, radialSegments: 12 });
      }),
    );
  }),
  c('union of disjoint boxes', (m, part) => {
    m.box({ size: [1, 1, 1] });
    m.boolean(
      'union',
      part((p) => {
        p.box({ size: [1, 1, 1], center: [3, 0, 0] });
      }),
    );
  }),
  c('union of a nested box', (m, part) => {
    m.box({ size: [2, 2, 2] });
    m.boolean(
      'union',
      part((p) => {
        p.box({ size: [1, 1, 1] });
      }),
    );
  }),
  c(
    'intersection of disjoint boxes',
    (m, part) => {
      m.box({ size: [1, 1, 1] });
      m.boolean(
        'intersection',
        part((p) => {
          p.box({ size: [1, 1, 1], center: [3, 0, 0] });
        }),
      );
    },
    'model-op-no-effect',
  ),
  c(
    'union with an open operand',
    (m, part) => {
      m.box({ size: [1, 1, 1] });
      m.boolean(
        'union',
        part((p) => {
          p.box({ size: [1, 1, 1], center: [0.5, 0, 0] });
          p.delete(sel.facing('+y'));
        }),
      );
    },
    'model-precondition',
  ),
  c(
    'union with itself',
    (m) => {
      m.box({ size: [1, 1, 1] });
      m.boolean('union', m);
    },
    'model-invalid-argument',
  ),
  c('union with a label', (m, part) => {
    m.boolean('union', overlapping(m, part), { label: 'cut' });
  }),
];

function chamferedPier(m: Model, part: (build: (p: Model) => void) => Model): void {
  const shaft = part((p) => {
    p.box({ size: [0.9, 3, 0.9], center: [0, 1.5, 0], material: 'Stone', label: 'shaft' });
    p.bevel(sel.edges.parallel('y', 5), { width: 0.08, segments: 2, label: 'arris' });
  });
  const plinth = part((p) => {
    p.box({ size: [1.3, 0.4, 1.3], center: [0, 0.2, 0], material: 'Stone', label: 'plinth' });
    p.bevel(sel.edges.parallel('y', 5), { width: 0.045, segments: 2 });
    p.bevel(sel.facing('+y').boundary(), { width: 0.03, segments: 2, label: 'rim' });
  });
  const cap = part((p) => {
    p.box({ size: [1.2, 0.3, 1.2], material: 'Trim', label: 'cap' });
    p.bevel(sel.edges.all(), { width: 0.04, segments: 3 });
  });
  m.append(plinth);
  m.append(shaft, { translate: [0, 0.4, 0] });
  m.append(cap, { translate: [0, 3.55, 0], tag: 'cap' });
}

function pumpHousing(m: Model, part: (build: (p: Model) => void) => Model): void {
  m.box({ size: [1.6, 0.9, 1], center: [0, 0.45, 0], material: 'Paint', label: 'body' });
  m.bevel(sel.edges.parallel('y', 5), { width: 0.06, segments: 2, label: 'body-arris' });
  m.inset(sel.facing('+y'), { thickness: 0.03, region: 'merged', label: 'deck' });
  m.extrude(sel.createdBy('deck', 'inner'), { distance: 0.08, region: 'merged', label: 'lid' });
  m.attributes(sel.createdBy('lid', 'top'), { material: 'Steel' });
  const flange = part((p) => {
    p.cylinder({ radiusTop: 0.3, radiusBottom: 0.3, height: 0.08, radialSegments: 16, label: 'f' });
    p.bevel(sel.createdBy('f', 'top').boundary(), { width: 0.015, segments: 2 });
    p.attributes(sel.all(), { material: 'Steel' });
    p.transform(sel.all(), rotateMatrix('z', 90));
  });
  m.append(flange, { translate: [0.84, 0.45, 0], tag: 'flange' });
  m.append(flange, { translate: [-0.84, 0.45, 0], tag: 'flange' });
  const pipe = part((p) => {
    p.sweep({
      profile: [
        [0.08, 0],
        [0, 0.08],
        [-0.08, 0],
        [0, -0.08],
      ],
      path: [
        [0, 0, 0],
        [0, 0.6, 0],
        [0.5, 0.6, 0],
      ],
      material: 'Pipe',
    });
  });
  m.append(pipe, { translate: [0, 1, 0], label: 'pipe' });
  const bolt = part((p) => {
    p.cylinder({ radiusTop: 0.03, radiusBottom: 0.03, height: 0.05, radialSegments: 6 });
    p.attributes(sel.all(), { material: 'Steel' });
  });
  m.append(bolt, { translate: [0.5, 1.0, 0.3], tag: 'bolt' });
  arrayGeometry(m, sel.tag('bolt'), { linear: { count: 3, offset: [-0.5, 0, 0] } });
}

function convoyHull(m: Model, part: (build: (p: Model) => void) => Model): void {
  m.box({
    size: [1.8, 0.8, 2],
    segments: [1, 1, 2],
    center: [0.9, 0.6, 0],
    material: 'Hull',
    label: 'hull',
  });
  m.delete(sel.facing('-x'));
  m.transform(sel.facing('+z'), [1, 0, 0, 0, 0, 1, 0, 0.15, 0, 0, 1, 0]);
  m.transform(sel.facing('+y'), scaleMatrix([0.8, 1, 0.9], [0, 1, 0]), { pivot: [0, 1, 0] });
  m.mirror({ axis: 'x' });
  m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 2, label: 'roof-edge' });
  m.attributes(sel.facing('+z'), { tag: 'nose' });
  m.attributes(sel.tag('nose'), { material: 'Glass' });
  const wheel = part((p) => {
    p.cylinder({
      radiusTop: 0.35,
      radiusBottom: 0.35,
      height: 0.3,
      radialSegments: 12,
      label: 'w',
    });
    p.bevel(sel.createdBy('w', 'top').boundary().or(sel.createdBy('w', 'bottom').boundary()), {
      width: 0.05,
      segments: 2,
    });
    p.attributes(sel.all(), { material: 'Rubber' });
    p.transform(sel.all(), rotateMatrix('z', 90));
  });
  for (const x of [-1, 1]) {
    for (const z of [-0.7, 0.7]) {
      m.append(wheel, { translate: [x * 1.9, 0.3, z], tag: 'wheel' });
    }
  }
  m.uv.project({ mode: 'box', scale: 1 });
}

const ASSETS: readonly Case[] = [
  c('asset fixture: hall pier with plinth and cap', chamferedPier),
  c('asset fixture: pump housing', pumpHousing, 'partial-uv'),
  c('asset fixture: convoy hull', convoyHull),
];

const CUTS_AND_PIPES: readonly Case[] = [
  c('knife: projected cut across box top', (m) => {
    m.box({ size: [1, 1, 1], segments: [4, 4, 4] });
    m.knife({
      points: [
        [-0.3, 2, -0.3],
        [0.3, 2, -0.3],
        [0.3, 2, 0.3],
        [-0.3, 2, 0.3],
      ],
      direction: [0, -1, 0],
      closed: true,
      label: 'window',
    });
  }),
  c('pipeNetwork: soft tee', (m) => {
    buildPipeNetwork(m, {
      nodes: [
        [0, 0, 0],
        [0.5, 0, 0],
        [-0.5, 0, 0],
        [0, 0.5, 0],
      ],
      edges: [
        [0, 1],
        [0, 2],
        [0, 3],
      ],
      radius: 0.05,
    });
  }),
  c('surface: bilinear NURBS patch', (m) => {
    m.surface({
      patches: [
        {
          name: 'patch',
          surface: {
            degreeU: 1,
            degreeV: 1,
            points: [
              [
                [0, 0, 0],
                [0, 1, 0],
              ],
              [
                [1, 0, 0],
                [1, 1, 0],
              ],
            ],
            knotsU: [0, 0, 1, 1],
            knotsV: [0, 0, 1, 1],
          },
        },
      ],
      chord: 0.05,
    });
  }),
];

const GROUPS: readonly (readonly [string, readonly Case[]])[] = [
  ['primitives', PRIMITIVES],
  ['extrude, inset, offset', REGION],
  ['bevel', BEVEL],
  ['append, array, mirror, fillHoles, panelLine', ASSEMBLY],
  ['non-finite arguments', NON_FINITE],
  ['arguments at the edge of validity', EDGE_ARGUMENTS],
  ['transforms, taper, flip, delete', TRANSFORM],
  ['subdivide', SUBDIVIDE],
  ['tag, assign, markSharp, markSeam', INTENT],
  ['uv', UV],
  ['booleans', BOOLEAN],
  ['asset fixtures', ASSETS],
  ['knife and pipe network', CUTS_AND_PIPES],
];

let invariantsBefore = false;

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
  invariantsBefore = invariantChecksEnabled();
  checkInvariants(true);
});

afterAll(() => {
  checkInvariants(invariantsBefore);
});

// Operators covered by dedicated suites outside this matrix.
const COVERED_ELSEWHERE: ReadonlySet<string> = new Set([
  'applyDraft',
  'arap',
  'bend',
  'bridge',
  'cleanup.planar',
  'cleanup.quads',
  'cleanup.slivers',
  'cleanup.tiling',
  'cone',
  'curveDeform',
  'cutPlane',
  'disconnect',
  'dissolve',
  'duplicate',
  'extrudePolygon',
  'hole',
  'lattice',
  'lift',
  'loft',
  'tessellate',
  'loopCut',
  'orient',
  'polygon',
  'remesh',
  'resolveTJunctions',
  'shell',
  'shrinkwrap',
  'simplify',
  'smooth',
  'smooth.implicit',
  'spherize',
  'split',
  'triangulate',
  'twist',
  'uv.lightmap',
  'uv.plan',
  'uv.straighten',
  'uv.swatch',
  'uv.trim',
  'weld',
]);

describe('Deterministic edits and export through the Rust kernel', () => {
  for (const [group, cases] of GROUPS) {
    describe(group, () => {
      for (const entry of cases) {
        it(entry.name, () => {
          const first = run(entry);
          const second = run(entry);
          expect(first.journal).toEqual(second.journal);
          expect(first.snapshot.equals(second.snapshot), 'canonical FXEM bytes').toBe(true);
          deepStrictEqual(first.mesh, second.mesh);
          expect(liveRustMeshCount()).toBe(0);
        });
      }
    });
  }

  it('keeps UVs when a large snapshot crosses WASM memory growth', () => {
    // The hand-off writes corner values across WASM memory growth; ensure no face loses uv0.
    for (const segments of [24, 48, 96]) {
      const m = model();
      m.box({ size: [1, 1, 1], segments: [segments, segments, segments] });
      m.uv.project({ mode: 'box', scale: 1 });
      const tsCopy = m.editMesh.clone();
      const synced = syncTsToRust(tsCopy);
      expect(synced.ok).toBe(true);
      if (synced.ok) {
        const roundTrip = new EditMesh();
        syncRustToTs(synced.value, roundTrip);
        synced.value.dispose();
        let bare = 0;
        for (const f of roundTrip.faces()) {
          if (roundTrip.faceHalves(f).some((h) => roundTrip.corner('uv0', h) === undefined)) bare++;
        }
        expect(roundTrip.faceCount).toBe(6 * segments * segments);
        expect(bare, `faces without uv0 at ${segments} segments`).toBe(0);
      }
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(0);
  });

  it('covers every operator model.ts routes to Rust', () => {
    const source = readFileSync(new URL('../model.ts', import.meta.url), 'utf8');
    const routed = new Set<string>();
    for (const match of source.matchAll(
      /this\.(?:runRust|prim|selOp|vtxOp|faceOp|dispatch(?:On|Vertices)?)\(\s*'([^']+)'/g,
    )) {
      routed.add(match[1] as string);
    }
    expect(routed.size).toBeGreaterThan(20);
    const covered = new Set<string>();
    for (const [, cases] of GROUPS) {
      for (const entry of cases) {
        const m = model();
        const parts: Model[] = [];
        entry.build(m, (inner) => {
          const p = model();
          parts.push(p);
          inner(p);
          return p;
        });
        for (const s of [m, ...parts]) {
          for (const record of s.journal) covered.add(record.op);
          s.dispose();
        }
      }
    }
    expect([...routed].filter((op) => !covered.has(op) && !COVERED_ELSEWHERE.has(op))).toEqual([]);
  });
});
