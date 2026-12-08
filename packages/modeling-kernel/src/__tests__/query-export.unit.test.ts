import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRustEditMesh,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
  rustMeshAuditVisibility,
  rustMeshDecodeFxem,
  rustMeshEncodeFxem,
  rustMeshExport,
  rustMeshQualityReport,
  rustMeshSeamVisibility,
  rustMeshValidateCore,
} from '../index';

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

function makeUvBox() {
  const mesh = createRustEditMesh().unwrap();
  mesh.box({ size: [1, 1, 1] }).unwrap();
  const faceCount = mesh.counts().faceCount;
  const faces = Array.from({ length: faceCount }, (_, i) => i);
  mesh.projectUv(faces, { mode: 'box', axis: 'y', channel: 'uv0', scale: 1 }).unwrap();
  return mesh;
}

describe('modeling-kernel Phase 2A query and export C-ABI', () => {
  it('round-trips FXEM binary snapshots directly on RustEditMesh handles', () => {
    const src = createRustEditMesh().unwrap();
    src.box({ size: [1, 1, 1], label: 1, tag: 0 }).unwrap();
    const faceCount = src.counts().faceCount;
    const faces = Array.from({ length: faceCount }, (_, i) => i);
    src.projectUv(faces, { mode: 'box', axis: 'y', channel: 'uv0', scale: 1 }).unwrap();
    const dst = createRustEditMesh().unwrap();
    try {
      const encoded = rustMeshEncodeFxem(src, {
        tags: ['shell', 'unused-tag'],
        labels: ['', 'body', 'unused-label'],
        roles: ['', 'outer', 'unused-role'],
        materials: ['Default'],
        tagWords: 1,
      }).unwrap();
      expect(encoded.byteLength).toBeGreaterThan(64);
      const decoded = rustMeshDecodeFxem(dst, encoded).unwrap();
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      expect(decoded.names.tags).toEqual(['shell']);
      expect(decoded.names.labels).toEqual(['', 'body']);
      expect(decoded.names.roles).toEqual(['', 'outer']);
      expect(dst.counts().faceCount).toBe(src.counts().faceCount);
      expect(dst.counts().vertexCount).toBe(src.counts().vertexCount);
    } finally {
      src.dispose();
      dst.dispose();
    }
  });

  it('computes full meshQuality, validateCore, visibility, seamVisibility, and FMEX export on a UV box', () => {
    const mesh = makeUvBox();
    try {
      const q = rustMeshQualityReport(mesh, undefined, '{}').unwrap();
      expect(q.ok).toBe(true);
      if (q.ok) {
        const report = JSON.parse(q.json);
        expect(report.triangles).toBe(0);
        expect(report.ngons).toBe(6);
      }

      const v = rustMeshValidateCore(mesh, '{}').unwrap();
      expect(v.ok).toBe(true);
      if (v.ok) {
        const report = JSON.parse(v.json);
        expect(report.pass).toBe(true);
        expect(report.closed).toBe(true);
        expect(report.volume).toBeCloseTo(1, 5);
      }

      const vis = rustMeshAuditVisibility(mesh, JSON.stringify({ views: 24 })).unwrap();
      expect(vis.ok).toBe(true);
      if (vis.ok) {
        const report = JSON.parse(vis.json);
        expect(report.views).toBe(24);
        expect(report.parts.length).toBeGreaterThan(0);
      }

      const seam = rustMeshSeamVisibility(mesh, JSON.stringify({ views: 24 })).unwrap();
      expect(seam.ok).toBe(true);
      if (seam.ok) {
        const report = JSON.parse(seam.json);
        expect(report.views).toBe(24);
      }

      const exp = rustMeshExport(
        mesh,
        JSON.stringify({
          normals: { mode: 'smooth' },
          checkTopology: true,
          compact: true,
          interleaved: false,
        }),
      ).unwrap();
      expect(exp.ok).toBe(true);
      if (exp.ok) {
        const { packet } = exp;
        expect(packet.vertexCount).toBeGreaterThanOrEqual(8);
        expect(packet.vertexCount).toBeLessThanOrEqual(24);
        expect(packet.indexCount).toBe(36);
        expect(packet.useU16).toBe(true);
        expect(packet.position.length).toBe(packet.vertexCount * 3);
        expect(packet.normal.length).toBe(packet.vertexCount * 3);
        expect(packet.tangent.length).toBe(packet.vertexCount * 4);
        expect(packet.uvs.uv0?.length).toBe(packet.vertexCount * 2);
        expect(packet.triangleFace.length).toBe(12);
        const meta = JSON.parse(packet.reportJson);
        expect(meta.triangles).toBe(12);
        expect(meta.topology.freeEdges).toBe(0);
        expect(meta.topology.components).toBe(1);
      }
    } finally {
      mesh.dispose();
    }
  });
});
