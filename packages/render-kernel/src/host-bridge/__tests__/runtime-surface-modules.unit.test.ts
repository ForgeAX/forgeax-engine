import type { KernelSceneSource } from '@forgeax/engine-shader/kernel-frame';
import type { MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  KernelCustomSurfaceSync,
  resolveCustomSurfaceVelocityProgram,
} from '../custom-surface-sync.js';

const root = `#define_import_path sample::entry
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import sample::layer as authored
#import sample::color::{paint as tinted}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = authored::evaluate_surface(input);
  s.baseColor = tinted(s.baseColor);
  return s;
}`;
const layer = `#define_import_path sample::layer
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import sample::color::{paint}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  s.baseColor = paint(input.vertexColor.rgb);
  return s;
}
fn unused(input: SurfaceInput) -> vec3<f32> {return material.unavailable.rgb;}`;

function fixture() {
  const project: Record<string, string> = { 'sample::entry': root, 'sample::layer': layer };
  const engine = {
    'sample::color': `#define_import_path sample::color
#ifdef CHROMATIC
fn paint(v: vec3<f32>) -> vec3<f32> {return v.bgr;}
#else
fn paint(v: vec3<f32>) -> vec3<f32> {return v * 0.25;}
#endif`,
  };
  const asset = { surface: { module: 'sample::entry' } } as unknown as MaterialAsset;
  const sync = new KernelCustomSurfaceSync();
  const source = { registerCustomShader: () => ({ ok: true }) } as unknown as KernelSceneSource;
  const resolve = () =>
    sync.resolvePass(source, asset, 0, undefined, undefined, undefined, 0, { engine, project });
  return { resolve, engine, project };
}

describe('authored runtime Surface dependencies', () => {
  it('links qualified and named imports once with the selected defines', () => {
    const { resolve } = fixture();
    const code = resolve()?.compiledWgsl;
    expect(code).toBeDefined();
    expect(code).toContain('return v * 0.25;');
    expect(code).not.toContain('return v.bgr;');
    expect(code).not.toMatch(/#import|authored::|\btinted\(|unavailable/);
    expect(code?.match(/fn fxSurfaceHelper_\w+_paint\(/g)).toHaveLength(1);
    expect(code?.match(/fn evaluate_surface\(/g)).toHaveLength(1);
    expect(code).toMatch(/fxSurfaceHelper_\w+_evaluate_surface\(input\)/);
  });
  it('invalidates the program when a transitive source changes and honors project overrides', () => {
    const { resolve, engine, project } = fixture();
    const first = resolve();
    expect(resolve()?.customShaderKey).toBe(first?.customShaderKey);
    project['sample::color'] = engine['sample::color'].replace('0.25', '0.75');
    const second = resolve();
    expect(second?.compiledWgsl).toContain('return v * 0.75;');
    expect(second?.customShaderKey).not.toBe(first?.customShaderKey);
  });

  it('preprocesses #if / #elif / #else / #endif expressions like WATER_FLUID_SIMULATION == true without leaking raw directives', () => {
    const project: Record<string, string> = {
      'sample::water_macro': `#define_import_path sample::water_macro
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#if WATER_FLUID_SIMULATION == true
fn fluid_boost() -> f32 { return 0.9; }
#elif WATER_OCEAN_PATCH == true
fn fluid_boost() -> f32 { return 0.5; }
#else
fn fluid_boost() -> f32 { return 0.1; }
#endif
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
#if WATER_FLUID_SIMULATION == true
  s.roughness = 0.05;
#endif
  s.baseColor = vec3<f32>(fluid_boost(), 0.2, 0.4);
  return s;
}`,
    };
    const sync = new KernelCustomSurfaceSync();
    const source = { registerCustomShader: () => ({ ok: true }) } as unknown as KernelSceneSource;

    const defaultAsset = {
      surface: { module: 'sample::water_macro' },
      passes: [{ name: 'forward', program: { module: 'sample::water_macro', defines: {} } }],
    } as unknown as MaterialAsset;
    const defaultCode = sync.resolvePass(
      source,
      defaultAsset,
      0,
      undefined,
      undefined,
      undefined,
      0,
      {
        engine: {},
        project,
      },
    )?.compiledWgsl;
    expect(defaultCode).toBeDefined();
    expect(defaultCode).not.toMatch(/^\s*#(?:if|elif|else|endif|ifdef|ifndef)\b/m);
    expect(defaultCode).toContain('return 0.1;');
    expect(defaultCode).not.toContain('return 0.9;');
    expect(defaultCode).not.toContain('s.roughness = 0.05;');

    const fluidAsset = {
      surface: { module: 'sample::water_macro' },
      passes: [
        {
          name: 'forward',
          program: { module: 'sample::water_macro', defines: { WATER_FLUID_SIMULATION: true } },
        },
      ],
    } as unknown as MaterialAsset;
    const fluidCode = sync.resolvePass(source, fluidAsset, 0, undefined, undefined, undefined, 0, {
      engine: {},
      project,
    })?.compiledWgsl;
    expect(fluidCode).toBeDefined();
    expect(fluidCode).not.toMatch(/^\s*#(?:if|elif|else|endif|ifdef|ifndef)\b/m);
    expect(fluidCode).toContain('return 0.9;');
    expect(fluidCode).toContain('s.roughness = 0.05;');
    expect(fluidCode).not.toContain('return 0.1;');
  });
});

it('rechecks velocity hooks after surface module edits and ignores comments', () => {
  const asset = { surface: { module: 'test::surface' } } as unknown as MaterialAsset;
  const project: Record<string, string> = {
    'test::surface': '#import test::vertex::{offset}\nfn evaluate_surface() { offset(); }',
    'test::vertex': 'fn offset() {}',
  };
  const resolve = () => resolveCustomSurfaceVelocityProgram(asset, undefined, { project });
  expect(resolve()).toBeUndefined();
  project['test::vertex'] = 'fn offset() {} // fn deform_vertex() {}';
  expect(resolve()).toBeUndefined();
  project['test::surface'] += '\nfn deform_vertex() { offset(); }';
  expect(resolve()?.hasAnimatedMotion).toBe(false);
  project['test::surface'] += '\nfn deform_vertex_previous() { offset(); }';
  expect(resolve()?.hasAnimatedMotion).toBe(true);
  project['test::surface'] = 'fn evaluate_surface() {}\nfn deform_vertex_previous() {}';
  expect(resolve()).toBeUndefined();
  project['test::surface'] = 'fn evaluate_surface() {}\nfn deform_vertex() { let t = frameTime; }';
  expect(resolve()?.hasAnimatedMotion).toBe(true);
  project['test::surface'] = 'fn evaluate_surface() {}';
  expect(resolve()).toBeUndefined();
});
