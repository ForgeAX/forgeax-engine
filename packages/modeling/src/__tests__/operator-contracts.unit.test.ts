import { readFileSync } from 'node:fs';
import {
  initModelingKernelWasmSync,
  liveRustMeshCount,
  modelingKernelWasmUrl,
  RustEditMesh,
} from '@forgeax/modeling-kernel';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bakeMaps } from '../bake';
import { captureModels } from '../capture';
import { edgeSharpness } from '../crease';
import { decodeSnapshot } from '../fxem';
import { facesVolume } from '../geom';
import { EDGE_SEAM, EditMesh } from '../mesh';
import { syncRustToTs, syncTsToRust } from '../mesh-store-rust';
import { model } from '../model';
import type { Point2 } from '../primitives';
import { buildPipeNetwork } from '../recipes/index';
import { Selector, sel } from '../selectors';
import { uvOverlapPairs } from '../uv-overlap';

beforeAll(() => initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl())));
afterEach(() => expect(liveRustMeshCount()).toBe(0));

const outline: Point2[] = [
  [-0.25, -0.2],
  [0.25, -0.2],
  [0.25, 0.2],
  [-0.25, 0.2],
];

it('keeps every corner when WASM memory grows during mesh handoff', () => {
  const source = model({});
  source.plane({ width: 1, height: 1 });
  const face = source.editMesh.faces()[0] as number;
  const halves = source.editMesh.faceHalves(face);
  for (const [i, h] of halves.entries()) {
    source
      .editSnapshot(source.readSnapshot(), (__draft) => {
        __draft.setCorner('uv0', h, [i, 0.5]);
      })
      .unwrap();
    source
      .editSnapshot(source.readSnapshot(), (__draft) => {
        __draft.setCorner('uv1', h, [0.125, i]);
      })
      .unwrap();
  }
  const write = RustEditMesh.prototype.setCorner;
  const grow = vi.spyOn(RustEditMesh.prototype, 'setCorner').mockImplementationOnce(function (
    this: RustEditMesh,
    ...args: Parameters<typeof write>
  ) {
    this.wasm.memory.grow(1);
    return write.apply(this, args);
  });
  try {
    const converted = syncTsToRust(source.editMesh).unwrap();
    try {
      const roundTrip = new EditMesh();
      syncRustToTs(converted, roundTrip).unwrap();
      const corners = roundTrip.faceHalves(roundTrip.faces()[0] as number);
      for (const [i, h] of corners.entries()) {
        expect(Array.from(roundTrip.corner('uv0', h) ?? [])).toEqual([i, 0.5]);
        expect(Array.from(roundTrip.corner('uv1', h) ?? [])).toEqual([0.125, i]);
      }
      expect(grow).toHaveBeenCalledTimes(8);
    } finally {
      converted.dispose();
    }
  } finally {
    grow.mockRestore();
    source.dispose();
  }
});

it('keeps native curve deformation on the same spatial frame as the editable fallback', () => {
  const fallback = model();
  const native = model({});
  try {
    for (const m of [fallback, native]) {
      m.box({ size: [0.18, 0.32, 2], segments: [1, 1, 12] });
      expect(
        m.curveDeform(sel.all(), {
          axis: 'z',
          origin: [0, 0, -0.8],
          path: [
            [0, 0, 0],
            [0, 0, 0.4],
            [0.2, 0.3, 1],
            [0.4, 0.55, 1.3],
          ],
        }).status,
      ).toBe('ok');
    }
    expect(native.store.backend).toBe('rust');
    for (const m of [fallback, native]) {
      expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
      expect(m.finish({ key: 'curved' }).ok).toBe(true);
    }
    for (const vertex of fallback.editMesh.vertices()) {
      const a = fallback.editMesh.position(vertex);
      const b = native.editMesh.position(vertex);
      expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])).toBeLessThan(1e-9);
    }
  } finally {
    fallback.dispose();
    native.dispose();
  }
});

it('uses native-only primitives with the existing authoring options', () => {
  const m = model();
  try {
    const box = m.box({
      size: [1, 2, 3],
      segments: [2, 3, 1],
      center: [5, 6, 7],
      material: 'frame',
      label: 'frame',
      tag: 'block',
    });
    expect(box.status).toBe('ok');
    expect(box.roles.face).toBe(22);
    expect(m.store.backend).toBe('rust');
    expect(m.count(sel.createdBy('frame', 'face').and(sel.tag('block')))).toBe(22);
    expect(m.count(sel.edges.meshBoundary())).toBe(0);

    const plane = m.plane({
      width: 2,
      height: 1,
      widthSegments: 3,
      heightSegments: 2,
      center: [1, 5, 6],
    });
    expect(plane.status).toBe('ok');
    expect(plane.roles.face).toBe(6);
    expect(m.store.backend).toBe('rust');
    expect(m.count(sel.edges.meshBoundary())).toBe(10);
    expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
    const { mesh, report } = m.toMesh().unwrap();
    expect(report.triangles).toBe(56);
    expect(mesh.materialSlots.some((slot) => slot.slotName === 'frame')).toBe(true);
  } finally {
    m.dispose();
  }
});

it('builds non-XY and non-zero-Z polygons in the native kernel', () => {
  const m = model({});
  try {
    const points: [number, number, number][] = [
      [1, 0, 2],
      [1, 1, 2],
      [1, 1, 3],
      [1, 0, 3],
    ];
    expect(m.polygon({ points, label: 'panel', material: 'aluminum' }).status).toBe('ok');
    expect(m.store.backend).toBe('rust');
    expect(m.count(sel.createdBy('panel', 'face').and(sel.facing('+x')))).toBe(1);
    expect(m.editMesh.vertices().map((v) => m.editMesh.position(v))).toEqual(points);
    const before = m.snapshot();
    expect(
      m.polygon({
        points: [
          [0, 0, 1],
          [0, 0, 2],
          [0, 0, 3],
        ],
      }).error?.code,
    ).toBe('model-degenerate');
    expect(m.snapshot()).toEqual(before);
  } finally {
    m.dispose();
  }
});

it('checks oversized primitive segmentation before changing the mesh', () => {
  for (const shape of ['box', 'plane'] as const) {
    const m = model();
    try {
      m.box({ size: [1, 1, 1] });
      const before = m.snapshot();
      const report =
        shape === 'box'
          ? m.box({ size: [1, 1, 1], segments: [0xffff_ffff, 0xffff_ffff, 0xffff_ffff] })
          : m.plane({
              width: 1,
              height: 1,
              widthSegments: 0xffff_ffff,
              heightSegments: 0xffff_ffff,
            });
      expect(report.error?.code).toBe('model-work-budget');
      expect(m.snapshot()).toEqual(before);
    } finally {
      m.dispose();
    }
  }
});

describe('modeling operator contracts', () => {
  it('emits outward loft sides and UVs through a rotated section', () => {
    const m = model({});
    try {
      const loft = m.loft({
        match: 'index',
        label: 'loft',
        profiles: [
          outline.map(([x, z]) => [x, 0, z]),
          outline.map(([x, z]) => [x - 0.4 * z, 0.6, z + 0.4 * x]),
          outline.map(([x, z]) => [0.6 * x, 1, 0.6 * z]),
        ],
      });
      expect(loft.status).toBe('ok');
      expect(m.store.backend).toBe('rust');
      expect(m.count(sel.createdBy('loft', 'start'))).toBe(1);
      expect(m.count(sel.createdBy('loft', 'end'))).toBe(1);
      expect(m.count(sel.edges.meshBoundary())).toBe(0);
      expect(loft.roles.side).toBeGreaterThan(8);
      expect(m.finish({ key: 'loft' }).ok).toBe(true);
      expect(facesVolume(m.editMesh, m.editMesh.faces())).toBeGreaterThan(0.1);
    } finally {
      m.dispose();
    }
  });

  it('connects a branching network into a single closed outward component', () => {
    const m = model({});
    try {
      const network = buildPipeNetwork(m, {
        nodes: [
          [0, 0, 0],
          [0, 0.6, 0],
          [0.6, 0, 0],
          [0, 0, 0.6],
        ],
        edges: [
          [0, 1],
          [0, 2],
          [0, 3],
        ],
        radius: 0.08,
        ringSegments: 6,
      });
      expect(network.status).toBe('ok');
      expect(m.store.backend).toBe('rust');
      expect(m.count(sel.edges.meshBoundary())).toBe(0);
      expect(m.count(sel.connected(sel.createdBy('strut:0').largest(), 'any'))).toBe(
        m.count(sel.all()),
      );
      expect(m.count(sel.createdBy('node:1', 'cap'))).toBeGreaterThan(0);
      expect(facesVolume(m.editMesh, m.editMesh.faces())).toBeGreaterThan(0);
    } finally {
      m.dispose();
    }
  });

  it('copies material and source UV corners onto the inner shell', () => {
    const m = model({});
    try {
      m.plane({ width: 1, height: 1, material: 'paint', tag: 'panel' });
      m.uv.project({ mode: 'box', scale: 1 });
      expect(m.shell(sel.all(), { thickness: 0.05, label: 'wall' }).status).toBe('ok');
      const inner = sel.createdBy('wall', 'inner');
      expect(m.count(inner.and(sel.material('paint')).and(sel.tag('panel')))).toBe(1);
      const face = inner.resolve(m.editMesh).unwrap()[0] as number;
      expect(
        m.editMesh.faceHalves(face).every((h) => m.editMesh.corner('uv0', h) !== undefined),
      ).toBe(true);
    } finally {
      m.dispose();
    }
  });

  it('unwraps islands without overlap and derives the lightmap from UV0', () => {
    const m = model({});
    const missing = model({});
    try {
      m.box({ size: [1, 0.8, 1.2], segments: [2, 2, 2] });
      m.attributes(sel.edges.dihedral('>', 45), { seam: true });
      expect(m.uv.unwrap({ seams: 'marked' }).status).toBe('ok');
      expect(uvOverlapPairs(m.editMesh, m.editMesh.faces())).toEqual([]);
      expect(m.uv.lightmap({ resolution: 128, padding: 4 }).status).toBe('ok');
      expect(uvOverlapPairs(m.editMesh, m.editMesh.faces(), 'uv1')).toEqual([]);
      missing.box({ size: [1, 1, 1] });
      expect(missing.uv.lightmap({ resolution: 128, padding: 4 }).error?.code).toBe(
        'model-precondition',
      );
    } finally {
      m.dispose();
      missing.dispose();
    }
  });

  it('validates segment counts before executing and reports an empty required selection', () => {
    const m = model({});
    const n = model({});
    const p = model({});
    try {
      expect(
        m.cylinder({
          radiusTop: 0.3,
          radiusBottom: 0.3,
          height: 1,
          radialSegments: 3.5,
        }).error?.code,
      ).toBe('model-invalid-argument');
      n.box({ size: [1, 1, 1] });
      expect(n.subdivide(sel.all(), { levels: 1.5 }).error?.code).toBe('model-invalid-argument');
      p.box({ size: [1, 1, 1] });
      expect(
        p.extrude(sel.tag('missing').atLeast(1), { distance: 0.2, region: 'merged' }).error?.code,
      ).toBe('model-selection-empty');
    } finally {
      m.dispose();
      n.dispose();
      p.dispose();
    }
  });

  it('keeps a remeshed closed box close to its input volume', () => {
    const m = model({});
    try {
      m.box({ size: [1, 0.8, 1.2], segments: [2, 2, 2] });
      m.triangulate(sel.all());
      expect(m.remesh(sel.all(), { targetEdgeLength: 0.35, iterations: 1 }).status).toBe('ok');
      expect(m.count(sel.edges.meshBoundary())).toBe(0);
      expect(Math.abs(facesVolume(m.editMesh, m.editMesh.faces()) / 0.96 - 1)).toBeLessThan(0.05);
    } finally {
      m.dispose();
    }
  });

  it('keeps pinned rim edges even when they are longer than the remesh target', () => {
    const m = model({});
    try {
      m.plane({ width: 1, height: 1 });
      expect(
        m.remesh(sel.all(), {
          targetEdgeLength: 0.25,
          iterations: 2,
          preserve: { boundaries: 'pin' },
        }).status,
      ).toBe('ok');
      expect(m.count(sel.edges.meshBoundary())).toBe(4);
      expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
      expect(m.finish({ key: 'pinned-rim' }).ok).toBe(true);
    } finally {
      m.dispose();
    }
  });

  it('rejects fractional remesh iterations before touching the geometry', () => {
    const m = model({});
    try {
      m.box({ size: [1, 0.8, 1.2] });
      const before = m.snapshot();
      expect(m.remesh(sel.all(), { targetEdgeLength: 0.35, iterations: 1.5 }).error?.code).toBe(
        'model-invalid-argument',
      );
      expect(m.snapshot()).toEqual(before);
    } finally {
      m.dispose();
    }
  });

  it('assigns a drilled bolt seat to the authored material and role', () => {
    const m = model({});
    try {
      m.box({ size: [1, 0.4, 1], material: 'alloy' });
      const drilled = m.hole(sel.facing('+y'), {
        label: 'bolt-seat',
        tag: 'fastener',
        material: 'bare-metal',
        kind: 'simple',
        diameter: 0.2,
        depth: 0.1,
        segments: 8,
        centers: [[0, 0]],
      });
      expect(drilled.status, drilled.error?.message).toBe('ok');
      expect(m.store.backend).toBe('rust');
      for (const role of ['hole-wall', 'hole-floor']) {
        expect(m.count(sel.createdBy('bolt-seat', role).and(sel.tag('fastener')))).toBeGreaterThan(
          0,
        );
      }
      expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
      const mesh = m.finish({ key: 'seat' }).unwrap()['mesh/seat'];
      expect(mesh?.materialSlots.map((slot) => slot.slotName).sort()).toEqual([
        'alloy',
        'bare-metal',
      ]);
    } finally {
      m.dispose();
    }
  });

  it('does not discard authored corner data when drilling a simple hole', () => {
    const m = model({});
    try {
      m.box({ size: [1, 0.4, 1] });
      m.uv.project({ mode: 'box', scale: 1 });
      const drilled = m.hole(sel.facing('+y'), {
        kind: 'simple',
        diameter: 0.2,
        depth: 0.1,
        segments: 12,
        centers: [[0, 0]],
      });
      expect(drilled.status, drilled.error?.message).toBe('ok');
      const underside = sel
        .facing('-y')
        .resolve(m.editMesh)
        .unwrap()
        .filter((face) =>
          m.editMesh.faceVertices(face).every((v) => m.editMesh.position(v)[1] === -0.2),
        );
      expect(underside.length).toBeGreaterThan(0);
      for (const face of underside) {
        for (const h of m.editMesh.faceHalves(face)) {
          expect(m.editMesh.corner('uv0', h)).toBeDefined();
        }
      }
      expect(m.count(sel.edges.meshBoundary())).toBe(0);
      expect(m.uv.project({ mode: 'box', scale: 1 }).status).toBe('ok');
      expect(m.finish({ key: 'drilled' }).ok).toBe(true);
    } finally {
      m.dispose();
    }
  });

  it('keeps corner UVs through a boolean union', () => {
    const host = model({});
    const tool = model({});
    try {
      host.box({ size: [1, 1, 1], material: 'body' });
      tool.box({ size: [0.7, 0.8, 1.2], center: [0.25, 0.2, 0], material: 'trim' });
      for (const mesh of [host, tool]) mesh.uv.project({ mode: 'box', scale: 1 });
      expect(host.boolean('union', tool).status).toBe('ok');
      expect(host.store.backend).toBe('rust');
      expect(host.count(sel.edges.meshBoundary())).toBe(0);
      expect(host.finish({ key: 'boolean' }).ok).toBe(true);
    } finally {
      host.dispose();
      tool.dispose();
    }
  });

  it('uses the requested operand translation in a boolean cut', () => {
    const host = model({});
    const tool = model({});
    try {
      host.box({ size: [1, 1, 1] });
      tool.box({ size: [0.7, 0.8, 1.2], center: [2.25, 0.2, 0] });
      expect(host.boolean('difference', tool, { translate: [-2, 0, 0] }).status).toBe('ok');
      expect(host.count(sel.edges.meshBoundary())).toBe(0);
      expect(facesVolume(host.editMesh, host.editMesh.faces())).toBeCloseTo(0.58, 8);
    } finally {
      host.dispose();
      tool.dispose();
    }
  });

  it('keeps cut creases and inherited seams in the selected boolean backend', () => {
    const host = model({});
    const cutter = model({});
    try {
      host.box({ size: [1, 1, 1], material: 'body' });
      cutter.box({ size: [0.7, 0.8, 1.2], center: [0.25, 0.2, 0], material: 'tool' });
      expect(
        host.attributes(sel.edges.parallel('z').and(sel.edges.dihedral('>', 80)), { seam: true })
          .status,
      ).toBe('ok');
      expect(host.boolean('difference', cutter).status).toBe('ok');
      expect(host.store.backend).toBe('rust');
      expect(host.count(sel.edges.meshBoundary())).toBe(0);
      expect(host.count(sel.edges.sharp())).toBeGreaterThan(0);
      expect(host.count(sel.edges.seam())).toBeGreaterThan(0);
    } finally {
      host.dispose();
      cutter.dispose();
    }
  });

  it('reconstructs continuous bake maps within a chart and leaves categorical IDs discrete', () => {
    const base = model({});
    const detail = model({});
    try {
      base.plane({ width: 1, height: 1 });
      base.uv.project({ mode: 'box', scale: 1 });
      base.uv.pack({ resolution: 32, padding: 2 });
      detail.plane({ width: 0.5, height: 1, center: [-0.25, 0, 0], material: 'left' });
      detail.plane({ width: 0.5, height: 1, center: [0.25, 0, 0], material: 'right' });
      const run = (filter: 'bspline' | 'none') =>
        bakeMaps({
          base,
          detail,
          resolution: 32,
          direction: 'face',
          maps: ['baseColor', 'materialId'],
          filter,
          gutter: 0,
          mips: false,
          slots: {
            left: { baseColor: [1, 0, 0, 1], materialId: [1, 0, 0] },
            right: { baseColor: [0, 1, 0, 1], materialId: [0, 1, 0] },
          },
        }).unwrap();
      const raw = run('none');
      const filtered = run('bspline');
      expect(filtered.report?.backendIdentity).toBeTruthy();
      const mixed = (rgba: ArrayLike<number>) => {
        let count = 0;
        for (let i = 0; i < rgba.length; i += 4) {
          if ((rgba[i] ?? 0) > 0 && (rgba[i + 1] ?? 0) > 0 && rgba[i + 2] === 0) count++;
        }
        return count;
      };
      expect(mixed(raw.textures.baseColor?.data ?? [])).toBe(0);
      expect(mixed(filtered.textures.baseColor?.data ?? [])).toBeGreaterThan(0);
      expect(filtered.textures.materialId?.data).toEqual(raw.textures.materialId?.data);
    } finally {
      base.dispose();
      detail.dispose();
    }
  });

  it('uses the authored distance for capped thickness measurements', () => {
    const base = model({});
    const detail = model({});
    try {
      base.plane({ width: 0.6, height: 0.6, center: [0, 0, 0.01] });
      detail.box({ size: [1, 1, 0.02] });
      base.uv.project({ mode: 'box', scale: 1 });
      base.uv.pack({ resolution: 32, padding: 2 });
      const center = (16 * 32 + 16) * 4;
      const at = (distance: number) =>
        bakeMaps({
          base,
          detail,
          resolution: 32,
          direction: 'face',
          maps: ['thickness'],
          thickness: { rays: 8, distance },
          mips: false,
        }).unwrap().textures.thickness?.data[center];
      expect(at(0.01)).toBe(255);
      expect(at(0.2)).toBeLessThan(128);
    } finally {
      base.dispose();
      detail.dispose();
    }
  });

  it('keeps an explicit material ID distinct from the appearance color in a bake', () => {
    const base = model({});
    const detail = model({});
    try {
      base.plane({ width: 1, height: 1, center: [0, 0, 0] });
      detail.plane({ width: 1, height: 1, center: [0, 0, 0], material: 'panel' });
      base.uv.project({ mode: 'box', scale: 1 });
      base.uv.pack({ resolution: 32, padding: 2 });
      const baked = bakeMaps({
        base,
        detail,
        resolution: 32,
        direction: 'face',
        maps: ['materialId'],
        mips: false,
        slots: { panel: { materialId: [0, 1, 0], baseColor: [1, 0, 0, 1] } },
      }).unwrap();
      const data = baked.textures.materialId?.data as Uint8Array;
      let green = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === 0 && data[i + 1] === 255 && data[i + 2] === 0) green++;
      }
      expect(green).toBeGreaterThan(250);
    } finally {
      base.dispose();
      detail.dispose();
    }
  });
});

it('captures the actual native topology at each primitive replay step', async () => {
  const recorded = await captureModels(
    () => {
      const m = model();
      m.box({ size: [1, 2, 3] });
      m.plane({ width: 1, height: 1, center: [2, 0, 0] });
      return m;
    },
    { steps: true },
  );
  const session = recorded.unwrap().value;
  try {
    expect(session.journal[0]?.topologyStamp[1]).toBeGreaterThan(0);
    expect(session.journal[1]?.topologyStamp[1]).toBe(session.store.topologyStamp);
    const steps = session.diagnostics().steps;
    expect(steps.map((step) => decodeSnapshot(step.snapshot).unwrap().faceCount)).toEqual([6, 7]);
  } finally {
    session.dispose();
  }
});

it('keeps intent edits on the native mesh with custom selectors and sparse topology', () => {
  const m = model();
  try {
    m.box({ size: [1, 1, 1], center: [-3, 0, 0], label: 'removed' });
    m.box({ size: [1, 1, 1], label: 'retained' });
    expect(m.delete(sel.createdBy('removed')).status).toBe('ok');

    const face = new Selector('face', 'one retained face', (mesh) => mesh.faces().slice(0, 1));
    const edge = new Selector('edge', 'one retained edge', (mesh) => mesh.edges().slice(0, 1));
    expect(m.attributes(face, { role: 'detail' }).roles.detail).toBe(1);
    expect(m.attributes(face, { float: true }).roles.float).toBe(1);
    expect(m.attributes(edge, { seam: true }).roles.edges).toBe(1);
    expect(m.attributes(edge, { crease: 1.5 }).roles.edges).toBe(1);
    expect(m.attributes(edge, { sharp: true }).roles.edges).toBe(1);
    expect(m.store.backend).toBe('rust');
    expect(m.journal.at(-1)?.selectors?.[0]?.matched).toBe(1);
    const state = m.inspect();
    expect(state.roles).toMatchObject({ detail: 1, float: 1, form: 5 });
    const editable = m.editMesh;
    const sharp = editable.edges().filter((e) => edgeSharpness(editable, e) === Infinity);
    expect(sharp).toHaveLength(1);
    expect((editable.eFlags[sharp[0] as number] as number) & EDGE_SEAM).toBe(EDGE_SEAM);

    expect(m.attributes(edge, { sharp: false }).roles.edges).toBe(1);
    expect(m.attributes(edge, { seam: false }).roles.edges).toBe(1);
    expect(m.attributes(face, { role: 'form' }).roles.form).toBe(1);
    expect(m.attributes(face, { float: false }).roles.unfloat).toBe(1);
    expect(m.inspect().roles).toMatchObject({ float: 0, form: 6 });
    expect(m.editMesh.edges().every((e) => m.editMesh.eFlags[e] === 0)).toBe(true);
  } finally {
    m.dispose();
  }
});

it('honors a custom selector using the current editable mesh face ID', () => {
  const m = model();
  try {
    m.box({ size: [1, 1, 1], center: [-3, 0, 0], label: 'removed' });
    m.box({ size: [1, 1, 1], label: 'retained' });
    m.delete(sel.createdBy('removed'));
    const faces = m.editMesh.faces();
    expect(faces).toHaveLength(6);
    const id = faces[0] as number;
    const face = new Selector('face', 'selected editable face', (mesh) =>
      mesh.isFaceAlive(id) ? [id] : [],
    );
    expect(m.attributes(face, { role: 'detail' }).roles.detail).toBe(1);
    expect(m.inspect().roles.detail).toBe(1);
  } finally {
    m.dispose();
  }
});
