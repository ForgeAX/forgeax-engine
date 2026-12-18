import { describe, expect, it } from 'vitest';
import { CATALOG_ROWS } from '../src/lab/catalog';
import { collectFeatures } from '../src/lab/registry';

// collectFeatures already rejects a feature whose `catalog` names no row; this closes the
// other direction so a new catalog row cannot land without its Lab feature.
const features = collectFeatures({
  ...import.meta.glob('../src/features/*/*.ts', { eager: true }),
  ...import.meta.glob('../src/node-features/*/*.ts', { eager: true }),
});

/**
 * Rows proved by their own CI or release gate rather than a Lab page: they need a Worker
 * tier, a second process, a packaged SDK, a native host or an external agent the Lab
 * cannot host. The tester manual names each row's gate.
 */
const GATE_PROVED_ROWS = new Set([
  // Renderer internals observed only through perf and pixel-parity gates.
  'Custom ShadowCaster pass',
  // Dynamic texture lifecycle unit gate: packages/render-kernel/src/__tests__/dynamic-texture-lifecycle.unit.test.ts.
  'Dynamic texture operations',
  // Volumetric cloud browser/Dawn gates: packages/engine/src/__tests__/cloud-tiers.browser.test.ts and packages/render/src/cloud/__tests__/*.dawn.test.ts.
  'Volumetric clouds and programmable cloud materials',
  // Three.js native interop / bridge gates in packages/three/src/__tests__/.
  'Three.js native interoperation',
  // WebGPU CPU diagnostics stub gate: packages/app/src/__tests__/gpu-stub-kernel.browser.test.ts.
  'WebGPU CPU diagnostics',
  // Water owner/cook/publication tests, native Dawn, browser distribution and R3 project pixels.
  'Water system',
  // Water source/receiving-frame checks and actual Browser/Dawn shader conformance.
  'Shared Gerstner geometry sampling',
  'Refractive optical primitives',
  'Water caustics field and receiver',
  // R4 native fixed-step dynamics, exact-body CPU DI and captured Ocean foam pixels.
  'Synchronous water buoyancy',
  'Water CPU particle queries',
  // R6 saved-scene dual-solver Demo, native field readback and browser/Dawn owner gates.
  'Local water fluid simulation',
  // R7 producer-backed Pack project, completed GPU readbacks and durable reload.
  'River water bake',
  'World Ocean FFT patch',
  // Fresh-device field composition and native contact replay, documented in README.
  'Managed scene SDF collision',
  'GPU-driven custom Surface ABI',
  // Build-time Pack LOD production: Import unit tests and its C-015 Dawn case.
  'Automatic Mesh LOD generation',
  // Worker execution tiers and frame pacing.
  'Engine-worker tier',
  'Shared tier',
  'One-credit Worker frame pacing',
  'Explicit Worker World rebuild',
  'Level streaming',
  'World streaming',
  'Realm bootstrap',
  'Static plugin programs',
  // Native Host/Worker and producer-served Range fixtures; see README gate routes.
  'Gamepad feedback',
  // Native PCM output and real bounded Range responses use the owning HTTP fixture.
  'Long audio windows',
  // Project asset-library mount; DevKit asset-libraries integration, content unit and template tests.
  'Engine Content library',
  // Preview and workspace hosts.
  'Tool Preview Host',
  'Resident Host Pack selection',
  'Bound Preview host',
  'Project preview',
  'Cached asset thumbnails',
  'Material preview',
  'Mesh preview',
  'Texture preview',
  'VFX preview',
  'Engine workspace provider',
  'Current-project Editor Play',
  'Unified live game iteration',
  'Browser loopback relay',
  // Browser capture and inspection viewers.
  'Browser compositor capture',
  'Borrowed browser Page capture',
  'Persistent playthrough capture',
  // A scripted gameplay journey owns its own project, browser and final-frame gate.
  'Scripted gameplay verification',
  'RHI debug viewer',
  // Packaging, SDK and release.
  'Single-HTML offline delivery',
  'Player Asset Bundles',
  'Asset/format producers',
  'Shader check',
  'SDK archive build',
  'SDK source mode',
  'SDK ZIP offline bootstrap',
  'SDK npm carrier bootstrap',
  '`game-3d` starter',
  'SDK agent onboarding',
  'Verified Candidate / Promotion',
  'Concurrent focused npm publish',
  'Maintenance CLI',
]);

describe('feature catalog coverage', () => {
  const covered = new Set(features.map((feature) => feature.definition.catalog));

  it('gives every catalog row a Lab feature or a named owning gate', () => {
    const orphans = [...CATALOG_ROWS.keys()].filter(
      (row) => !covered.has(row) && !GATE_PROVED_ROWS.has(row),
    );
    expect(orphans, 'add a Lab feature for each new catalog row').toEqual([]);
  });

  it('keeps the gate-proved list to live rows without a Lab feature', () => {
    const stale = [...GATE_PROVED_ROWS].filter((row) => !CATALOG_ROWS.has(row) || covered.has(row));
    expect(stale, 'remove these from GATE_PROVED_ROWS').toEqual([]);
  });
});
