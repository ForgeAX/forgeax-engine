import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkProjectInlineWgsl } from '../inline-wgsl-check.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createProject(files: Readonly<Record<string, string>>): {
  readonly root: string;
  readonly assetRoots: readonly string[];
} {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-inline-wgsl-'));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return { root, assetRoots: ['assets'] };
}

describe('offline inline WGSL validation (E3 shift-left)', () => {
  it('catches Round 43A/43B/43E terrain surfaceWgsl proc* errors offline with actionable hints', async () => {
    const project = createProject({
      'assets/terrain.ts': `
        export const terrainA = {
          surfaceWgsl: /* wgsl */ \`
            fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface {
              var out = base;
              let hc = procFbm3(in.worldPos * 0.05, 3u);
              out.roughness = clamp(base.roughness + hc * 0.1, 0.05, 1.0);
              return out;
            }
          \`,
        };
        export const terrainB = {
          surfaceWgsl: /* wgsl */ \`
            fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface {
              var out = base;
              let macroV = procMacroVariation(in.worldPos, 0.045, 0.28);
              out.baseColor = base.baseColor * macroV.x;
              return out;
            }
          \`,
        };
      `,
    });

    const report = await checkProjectInlineWgsl(project);
    expect(report.checked).toBe(2);
    expect(report.skippedDynamic).toBe(0);
    expect(report.failures).toHaveLength(2);
    expect(report.failures[0]?.kind).toBe('terrain-surface');
    expect(report.failures[0]?.file).toBe('assets/terrain.ts');
    expect(report.failures[0]?.diagnostic).toContain('procFbm3');
    expect(report.failures[0]?.hint).toContain('procedural_v1');
    expect(report.failures[1]?.kind).toBe('terrain-surface');
    expect(report.failures[1]?.diagnostic).toContain('procMacroVariation');
  }, 30_000);

  it('catches Round 43E material surfaceWgsl s.ao typo offline and suggests occlusion', async () => {
    const project = createProject({
      'assets/materials.ts': `
        import { Materials } from '@forgeax/engine/render';
        export const badStone = Materials.standard({
          surfaceWgsl: /* wgsl */ \`
            fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
              var s = default_surface_data(input);
              let n = procFbm3(input.positionWS * 0.5, 3u);
              s.baseColor = vec3<f32>(0.4 + n * 0.1);
              s.ao = mix(0.76, 1.0, n);
              return s;
            }
          \`,
        });
      `,
    });

    const report = await checkProjectInlineWgsl(project);
    expect(report.checked).toBe(1);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.kind).toBe('material-surface');
    expect(report.failures[0]?.file).toBe('assets/materials.ts');
    expect(report.failures[0]?.diagnostic).toContain('ao');
    expect(report.failures[0]?.hint).toContain('occlusion');
  }, 30_000);

  it('catches GpuTextures.bakePbr WGSL errors (e.g. reserved keyword macro) offline', async () => {
    const project = createProject({
      'assets/textures.ts': `
        import { GpuTextures } from '@forgeax/engine/render';
        export function makeTex(assets: any) {
          return GpuTextures.bakePbr(assets, {
            size: 256,
            params: { scale: 4 },
            heightWgsl: /* wgsl */ \`
              fn fs_height(uv: vec2<f32>) -> vec4<f32> {
                let macro = procFbm2Tile(uv, 4.0, 3u);
                return vec4<f32>(macro, 0.0, 0.0, 1.0);
              }
            \`,
            colorizeWgsl: /* wgsl */ \`
              fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
                return GpuPbrOut(vec3<f32>(h.r), ao, 0.7, 0.0);
              }
            \`,
          });
        }
      `,
    });

    const report = await checkProjectInlineWgsl(project);
    expect(report.checked).toBe(1);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.kind).toBe('gpu-texture-pbr');
    expect(report.failures[0]?.file).toBe('assets/textures.ts');
  }, 30_000);

  it('passes valid material surfaceWgsl (with proc* & parameters), terrain surfaceWgsl, and bakePbr, and skips dynamic templates cleanly', async () => {
    const project = createProject({
      'assets/valid.ts': `
        import { GpuTextures, Materials } from '@forgeax/engine/render';
        const VALID_TERRAIN_WGSL = /* wgsl */ \`
          fn evaluate_terrain_surface(in: TerrainSurfaceInput, base: TerrainSurface) -> TerrainSurface {
            var out = base;
            let w0 = terrainLayerWeight(in, 0);
            out.roughness = clamp(base.roughness + w0 * 0.05, 0.05, 1.0);
            return out;
          }
        \`;
        export const terrain = { surfaceWgsl: VALID_TERRAIN_WGSL };
        export const mossyStone = Materials.surface({
          shadingModel: 'default-lit',
          parameters: [
            { name: 'albedoMap', type: 'texture' },
            { name: 'mossStrength', type: 'f32' },
            { name: 'tint', type: 'color' },
          ],
          values: { albedoMap: '00000000-0000-0000-0000-000000000000', mossStrength: 0.6, tint: [0.32, 0.34, 0.30, 1.0] },
          surfaceWgsl: /* wgsl */ \`
            fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
              var s = default_surface_data(input);
              let tex = textureSample(albedoMap, albedoMap_sampler, input.uv0).rgb;
              let mv = procMacroVariation(input.positionWS, 0.25, material.mossStrength);
              s.baseColor = tex * material.tint.rgb * mv.x;
              s.roughness = clamp(0.68 + mv.y, 0.08, 0.96);
              s.occlusion = 0.92;
              return s;
            }
          \`,
        });
        export function makeDynamic(tint: number) {
          return Materials.standard({
            surfaceWgsl: \`fn evaluate_surface(input: SurfaceInput) -> SurfaceData { var s = default_surface_data(input); s.roughness = \${tint}; return s; }\`,
          });
        }
        export function makeValidTex(assets: any) {
          return GpuTextures.bakePbr(assets, {
            size: 128,
            params: { freq: 4 },
            heightWgsl: /* wgsl */ \`
              fn fs_height(uv: vec2<f32>) -> vec4<f32> {
                let h = procFbm2Tile(uv, vec2<f32>(params.freq), 3u, 0.0);
                return vec4<f32>(h, 0.0, 0.0, 1.0);
              }
            \`,
            colorizeWgsl: /* wgsl */ \`
              fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
                return GpuPbrOut(vec3<f32>(0.4 + h.r * 0.2), ao, clamp(0.65 - curv * 0.1, 0.1, 0.95), 0.0);
              }
            \`,
          });
        }
      `,
    });

    const report = await checkProjectInlineWgsl(project);
    expect(report.failures).toEqual([]);
    expect(report.checked).toBe(3);
    expect(report.skippedDynamic).toBe(1);
  }, 30_000);
});
