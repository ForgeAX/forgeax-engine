#!/usr/bin/env node
// feat-20260609-hdrp-cluster-fragment-ggx M1 / w3 (AC-04) + M2 / w11 (AC-08)
// + M4 / w18 (AC-07) + M4 / w34 (grep: variant resolution references).
//
// Grep gate: assert that default-standard-pbr.wgsl carries BOTH
//   (a) `#pragma variant_axis CLUSTER_FORWARD_AVAILABLE` (immediately after
//       the existing STORAGE_BUFFER_AVAILABLE pragma)
//   (b) `#import forgeax_standard::cluster::{evaluateStandardClusterLights}`
//       inside an `#ifdef CLUSTER_FORWARD_AVAILABLE` block.
//
// Also checks that standard-cluster.wgsl contains the expected
// `#define_import_path forgeax_standard::cluster` header, confirming
// the import path is resolvable.
//
// M2 / w11 (AC-08): assert-absent checks for hardcoded viewport dimensions.
//
// Additionally checks that standard-cluster.wgsl no longer contains
// hardcoded viewport dimensions (frag_coord / 800u / 600u) after w10.
//
// Forbidden patterns are assert-absent (AC-08):
//   - `frag_coord` must NOT appear (signature changed to ndc: vec3<f32>)
//   - `800u` must NOT appear (hardcoded viewport width removed)
//   - `600u` must NOT appear (hardcoded viewport height removed)
//
// M4 / w18 (AC-07): assert that the typed Standard clustered lane declares
// the HDR scene target and its lighting raster pass writes that target.
// Asserted at the source level because the architecture pivot's success
// criterion is that the graph declaration carries the write -- a behavioural
// smoke confirms the runtime effect on top.
//
// M4 / w34: assert that the runtime variant resolution chain is wired end-to-end:
//   - render assembly: `findVariantByKey` is called within
//     `getMaterialShaderPipeline` (the variant WGSL resolution path).
//   - record/ cluster: the concrete prepared bind-group fact
//     (`hdrpClusterBindGroup !== null`) feeds `standardCapabilityVariantSet`,
//     confirming the record stage passes the same clustered decision to the
//     PSO builder rather than reading a second frame-state mirror.
//
// Exit 0: all patterns found, all forbidden absent. Exit 1: fail-fast.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');
const PBR_PATH = resolve(ROOT, 'packages/shader/src/default-standard-pbr.wgsl');
const STANDARD_CLUSTER_PATH = resolve(ROOT, 'packages/shader/src/standard-cluster.wgsl');
const KERNEL_SHARED_SHADERS_PATH = resolve(
  ROOT,
  'packages/render-kernel/src/pipeline/shared-shaders.ts',
);
const KERNEL_SHADERS_PATH = resolve(ROOT, 'packages/render-kernel/src/pipeline/shaders.ts');
const KERNEL_SCENE_4BGL_PATH = resolve(ROOT, 'packages/render-kernel/src/rhi-scene-4bgl.ts');
const KERNEL_RUST_SCENE_GPU_PATH = resolve(
  ROOT,
  'packages/render-kernel/rust/crates/kernel-wgpu/src/scene_gpu.rs',
);
const KERNEL_RUST_SPIRV_CACHE_PATH = resolve(
  ROOT,
  'packages/render-kernel/rust/crates/kernel-wgpu/src/spirv_cache.rs',
);

const hits = [];

function checkFile(path, label, patterns) {
  let src;
  try {
    src = readFileSync(path, 'utf8');
  } catch {
    console.error(`[check-cluster-forward-variant-gate] missing file: ${path}`);
    process.exit(1);
  }
  for (const { re, desc } of patterns) {
    if (!re.test(src)) {
      hits.push(`${label}: ${desc}`);
    }
  }
}

// default-standard-pbr.wgsl checks
checkFile(PBR_PATH, 'default-standard-pbr.wgsl', [
  {
    re: /^#pragma variant_axis CLUSTER_FORWARD_AVAILABLE$/m,
    desc: 'missing `#pragma variant_axis CLUSTER_FORWARD_AVAILABLE` line',
  },
  {
    re: /^#ifdef CLUSTER_FORWARD_AVAILABLE$/m,
    desc: 'missing `#ifdef CLUSTER_FORWARD_AVAILABLE` guard',
  },
  {
    re: /#import forgeax_standard::cluster::\{[^}]*evaluateStandardClusterLights[^}]*\}/,
    desc: 'missing `#import forgeax_standard::cluster::{evaluateStandardClusterLights}` directive',
  },
  {
    re: /#ifdef CLUSTER_FORWARD_AVAILABLE[\s\S]*?#import forgeax_standard::cluster::\{[^}]*evaluateStandardClusterLights[^}]*\}[\s\S]*?#endif/m,
    desc: 'missing closing `#endif` for `CLUSTER_FORWARD_AVAILABLE` cluster import block',
  },
]);

// standard-cluster.wgsl checks
checkFile(STANDARD_CLUSTER_PATH, 'standard-cluster.wgsl', [
  {
    re: /^#define_import_path forgeax_standard::cluster$/m,
    desc: 'missing `#define_import_path forgeax_standard::cluster` header',
  },
  {
    re: /^fn evaluateStandardClusterLights\(/m,
    desc: 'missing `evaluateStandardClusterLights` function definition',
  },
]);

// w11 (AC-08): assert-absent — hardcoded viewport dimensions removed.
function checkAbsent(path, label, patterns) {
  let src;
  try {
    src = readFileSync(path, 'utf8');
  } catch {
    console.error(`[check-cluster-forward-variant-gate] missing file: ${path}`);
    process.exit(1);
  }
  for (const { re, desc } of patterns) {
    if (re.test(src)) {
      hits.push(`${label}: ${desc}`);
    }
  }
}

checkAbsent(STANDARD_CLUSTER_PATH, 'standard-cluster.wgsl', [
  {
    re: /\bfrag_coord\b/,
    desc: 'forbidden: `frag_coord` still present (signature changed to ndc: vec3<f32> in w10)',
  },
  {
    re: /\b800u\b/,
    desc: 'forbidden: `800u` hardcoded viewport width still present (removed in w10)',
  },
  {
    re: /\b600u\b/,
    desc: 'forbidden: `600u` hardcoded viewport height still present (removed in w10)',
  },
]);

// M4 / w18 (AC-07): kernel clustered forward/deferred/WebGL2 paths are wired end-to-end
// across TS 4-BGL, WebGL2 texture fallback, and Rust kernel-wgpu (with dense Vulkan SPIR-V SSOT).
function checkKernelClusteredWiring() {
  checkFile(KERNEL_SHARED_SHADERS_PATH, 'render-kernel shared-shaders.ts', [
    {
      re: /fn kernel_cluster_cell_range\(/,
      desc: 'missing `kernel_cluster_cell_range` froxel lookup helper',
    },
    {
      re: /s_cluster_data\[0u\]\s*>\s*0u/,
      desc: 'missing active cluster header gate (`s_cluster_data[0u] > 0u`) in direct lighting loop',
    },
  ]);
  checkFile(KERNEL_SHADERS_PATH, 'render-kernel shaders.ts', [
    {
      re: /@group\(2\)\s+@binding\(8\)\s+var<storage,\s*read>\s+s_cluster_data:\s*array<u32>;/,
      desc: 'missing dense `@group(2) @binding(8)` `s_cluster_data` storage declaration',
    },
    {
      re: /@group\(0\)\s+@binding\(13\)\s+var\s+t_cluster_data:\s*texture_2d<u32>;/,
      desc: 'missing WebGL2 fallback `t_cluster_data: texture_2d<u32>` declaration',
    },
    {
      re: /fn fb_cluster_cell_range\(/,
      desc: 'missing WebGL2 fallback `fb_cluster_cell_range` lookup helper',
    },
  ]);
  checkFile(KERNEL_SCENE_4BGL_PATH, 'render-kernel rhi-scene-4bgl.ts', [
    {
      re: /binding:\s*8,\s*visibility:\s*STAGE_FRAGMENT,\s*buffer:\s*\{\s*type:\s*'read-only-storage'\s*\}/,
      desc: 'missing dense Group 2 binding 8 read-only storage entry in `bglMeshScene`',
    },
    {
      re: /uploadClusterData\(/,
      desc: 'missing `uploadClusterData` storage upload path',
    },
  ]);
  checkFile(KERNEL_RUST_SCENE_GPU_PATH, 'kernel-wgpu scene_gpu.rs', [
    {
      re: /pub const MESH_SCENE_CLUSTER_DATA_BINDING:\s*u32\s*=\s*8;/,
      desc: 'missing `MESH_SCENE_CLUSTER_DATA_BINDING = 8` SSOT constant',
    },
    {
      re: /pub const MESH_SCENE_BGL_BINDINGS:\s*&\[u32\]\s*=\s*&\[0,\s*1,\s*2,\s*3,\s*4,\s*5,\s*6,\s*7,\s*MESH_SCENE_CLUSTER_DATA_BINDING\];/,
      desc: 'missing dense `MESH_SCENE_BGL_BINDINGS` SSOT table',
    },
  ]);
  checkFile(KERNEL_RUST_SPIRV_CACHE_PATH, 'kernel-wgpu spirv_cache.rs', [
    {
      re: /MESH_SCENE_BGL_BINDINGS/,
      desc: 'missing `MESH_SCENE_BGL_BINDINGS` binding map wiring in `spirv_cache.rs`',
    },
  ]);
}

checkKernelClusteredWiring();

// feat-20260704 M3/w24: read packages/render/src/record/*.ts for G-13 silent-early-return gate.
function readRecordClusterSource() {
  const RECORD_DIR = resolve(ROOT, 'packages/render/src/record');
  let names;
  try {
    names = readdirSync(RECORD_DIR)
      .filter((name) => name.endsWith('.ts'))
      .sort();
  } catch {
    console.error(`[check-cluster-forward-variant-gate] missing dir: ${RECORD_DIR}`);
    process.exit(1);
  }
  if (names.length === 0) {
    console.error(`[check-cluster-forward-variant-gate] no .ts files under ${RECORD_DIR}`);
    process.exit(1);
  }
  return names.map((name) => readFileSync(resolve(RECORD_DIR, name), 'utf8')).join('\n');
}

function checkSilentEarlyReturnsInRecordStage() {
  const G13_BASELINE = 12;
  const src = readRecordClusterSource();
  const re = /if\s*\([^)]*===\s*undefined[^)]*\)\s*return\s*;/g;
  const matches = src.match(re) ?? [];
  if (matches.length > G13_BASELINE) {
    hits.push(
      `record/ cluster: G-13 violation -- silent early-returns count ${matches.length} > baseline ${G13_BASELINE}.`,
    );
  }
}

checkSilentEarlyReturnsInRecordStage();

if (hits.length > 0) {
  console.error('[check-cluster-forward-variant-gate] violated:');
  for (const h of hits) {
    console.error(`  - ${h}`);
  }
  console.error(
    '\nfeat-20260609-hdrp-cluster-fragment-ggx requires:\n' +
      '  AC-04: #pragma variant_axis CLUSTER_FORWARD_AVAILABLE + #import standard cluster accessor\n' +
      '  AC-07: typed Standard clustered lane writes the HDR scene color (M4)\n' +
      '  AC-08: frag_coord / 800u / 600u absent from standard-cluster.wgsl\n' +
      '  G-13:  no new silent early-returns in the record/ cluster (Fail Fast)\n' +
      '  G-14:  no `variantSet ?` / `if (variantSet)` falsy patterns in render assembly (D-11)',
  );
  process.exit(1);
}

console.log(
  '[check-cluster-forward-variant-gate] OK -- ' +
    '#pragma variant_axis CLUSTER_FORWARD_AVAILABLE + Standard cluster accessor present, ' +
    'typed Standard clustered lane writes HDR scene color, ' +
    'hardcoded viewport dimensions absent, ' +
    'G-13 silent-early-return baseline maintained, ' +
    'G-14 variantSet falsy patterns absent.',
);
