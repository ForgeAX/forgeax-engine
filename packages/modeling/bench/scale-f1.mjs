// Run after building the package. Use --fixture tiny for a quick round trip.
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateMeshLods } from '@forgeax/engine-import/mesh-lod-generator';
import { model, sel } from '@forgeax/engine-modeling/edit';
import { lodTopologyReport } from '@forgeax/engine-modeling/recipes';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';

const { values } = parseArgs({
  options: {
    fixture: { type: 'string', default: 'f1' },
    parts: { type: 'string' },
    radial: { type: 'string' },
    'height-segments': { type: 'string' },
    out: { type: 'string' },
  },
});
const fixtures = {
  tiny: { parts: 6, radial: 8, heightSegments: 2 },
  f1: { parts: 400, radial: 40, heightSegments: 16 },
};
if (!Object.hasOwn(fixtures, values.fixture)) throw new Error('--fixture must be tiny or f1');
const base = fixtures[values.fixture];
function dimension(key, fallback) {
  const value = Number(values[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`--${key} must be a positive integer`);
  }
  return value;
}
const fixture = {
  parts: dimension('parts', base.parts),
  radial: dimension('radial', base.radial),
  heightSegments: dimension('height-segments', base.heightSegments),
};
const packageId = definePackageId('01900000-0000-7000-8000-0000000c1056');
const round = (n) => Math.round(n * 10) / 10;
const mb = (bytes) => round(bytes / 1048576);
const phasesMs = {};
let peakHeap = 0;
async function measure(name, run) {
  peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
  const start = performance.now();
  const value = await run();
  phasesMs[name] = round(performance.now() - start);
  peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
  return value;
}

function assemble(assembly) {
  const part = model();
  try {
    part.cylinder({
      radiusTop: 0.4,
      radiusBottom: 0.5,
      height: 1,
      radialSegments: fixture.radial,
      heightSegments: fixture.heightSegments,
    });
    part.bevel(sel.facing('+y').boundary(), { width: 0.04, segments: 2 });
    part.uv.project({ mode: 'box', scale: 1 });
    const columns = Math.ceil(Math.sqrt(fixture.parts));
    for (let i = 0; i < fixture.parts; i++) {
      const at = [(i % columns) * 1.5, 0, Math.floor(i / columns) * 1.5];
      const op = assembly.append(part, { translate: at, label: `part:${i}` });
      if (op.error) throw new Error(`append part ${i}: ${op.error.message}`);
    }
  } finally {
    part.dispose();
  }
}

async function buildMesh() {
  const assembly = model();
  try {
    await measure('build', () => assemble(assembly));
    const out = await measure('export', () =>
      assembly.toMesh({ normals: { mode: 'autoSmooth', angle: 40 } }),
    );
    if (!out.ok) throw new Error(`export: ${out.error.message}`);
    return out.value;
  } finally {
    assembly.dispose();
  }
}

const { mesh, report } = await buildMesh();
const lods = await measure('lod', () =>
  generateMeshLods(mesh, {
    maxError: 0.004,
    levels: [
      { triangleRatio: 0.5, screenSize: 0.25 },
      { triangleRatio: 0.25, screenSize: 0.1, maxError: 0.015 },
    ].map((level, i) => ({ ...level, mesh: AssetGuid.derive(packageId, `scale-f1/lod/${i}`) })),
  }),
);
if (!lods.ok) throw new Error(`lod: ${JSON.stringify(lods.error)}`);
const lodTopology = await measure('lodTopology', () => lodTopologyReport([mesh, ...lods.value.meshes]));
const result = {
  fixture,
  host: {
    cpu: cpus()[0]?.model ?? 'unknown',
    cores: cpus().length,
    node: process.version,
    loadAverage: round(loadavg()[0] ?? 0),
  },
  parts: fixture.parts,
  faces: report.faces,
  triangles: report.triangles,
  gpuVertices: report.gpuVertices,
  lodTriangles: [report.triangles, ...lods.value.reports.map((r) => r.triangleCount)],
  lodTopology,
  phasesMs,
  totalMs: round(Object.values(phasesMs).reduce((a, b) => a + b, 0)),
  memory: { peakRssMb: mb(process.resourceUsage().maxRSS * 1024), peakHeapUsedMb: mb(peakHeap) },
};
const root = fileURLToPath(new URL('../', import.meta.url));
const out = resolve(root, values.out ?? `.scratch/scale-${new Date().toISOString().slice(0, 10)}.json`);
mkdirSync(dirname(out), { recursive: true });
const json = JSON.stringify(result, null, 2);
writeFileSync(out, `${json}\n`);
process.stdout.write(`${json}\nwrote ${out}\n`);
