import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { selectDemandedRenderPlugins, stripJsTsComments } from '../render-plugin-selection.js';

const tempDirs: string[] = [];

function makeTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'fx-render-plugins-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('selectDemandedRenderPlugins', () => {
  it('selects zero optional render plugins for an empty project', () => {
    const root = makeTempProject({
      'assets/scene.pack.ts': 'export const scene = {};\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toEqual([]);
    expect(sel.listExpr).toBe('[]');
    expect(sel.targetCapabilities).not.toContain('ray-query');
  });

  it('retains morph geometry for imported morphs used only by an installed module', () => {
    for (const hasMorphTargets of [true, false]) {
      const root = makeTempProject({
        'assets/face.glb.meta.json': JSON.stringify({
          importer: 'gltf',
          importSettings: { diagnostics: { hasMorphTargets } },
          subAssets: [{ kind: 'mesh' }, { kind: 'skin' }],
        }),
      });
      for (const target of ['browser', 'player'] as const) {
        const selected = selectDemandedRenderPlugins(root, { target });
        expect(selected.plugins).toEqual(hasMorphTargets ? ['morph-geometry'] : []);
      }
    }
  });

  it('prunes dynamic-gi on browser and wechat even when referenced, and keeps it on desktop', () => {
    const root = makeTempProject({
      'assets/scene.pack.ts':
        "export const cfg = { gi: { mode: 'dynamic-gi' }, components: [AmbientOcclusion, PlanarReflection] };\n",
    });
    const browser = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(browser.plugins).toEqual(['deferred-pipeline', 'hzb', 'planar-reflection', 'ssao']);
    expect(browser.plugins).not.toContain('dynamic-gi');

    const wechat = selectDemandedRenderPlugins(root, { target: 'wechat' });
    expect(wechat.plugins).not.toContain('dynamic-gi');
    expect(wechat.targetCapabilities).not.toContain('ray-query');

    const desktop = selectDemandedRenderPlugins(root, { target: 'desktop' });
    expect(desktop.plugins).toContain('dynamic-gi');
  });

  it('includes dependencies (hzb for ssao/ssr, scene-velocity for temporalUpscaler)', () => {
    const root = makeTempProject({
      'assets/scene.pack.ts':
        'export const used = [ScreenSpaceReflection, ANTIALIAS_TEMPORAL_UPSCALER, VolumetricFog];\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toEqual([
      'deferred-pipeline',
      'hzb',
      'scene-velocity',
      'ssr',
      'temporal-upscaler',
      'volumetric-fog',
    ]);
  });

  it('selects csm-shadow, ibl-pmrem, and physical-material-extensions only when demanded', () => {
    const root = makeTempProject({
      'assets/scene.pack.ts':
        'export const cfg = { light: DirectionalLight, sky: Skylight, mat: { clearcoat: 1, sheen: 0.5, transmission: 0.9 } };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toEqual([
      'atmosphere-sky',
      'csm-shadow',
      'ibl-pmrem',
      'physical-material-extensions',
    ]);
  });

  it('pairs cloudsPlugin with cloudSyncPlugin from @forgeax/engine/render/cloud', () => {
    const root = makeTempProject({
      'assets/scene.pack.ts': 'export const sky = { layer: VolumetricCloudLayer };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toEqual(['cloud-sync', 'clouds']);
    expect(sel.importBlock).toContain(
      "import { cloudSyncPlugin } from '@forgeax/engine/render/cloud';",
    );
    expect(sel.importBlock).toContain(
      "import { cloudsPlugin } from '@forgeax/engine/render-kernel/plugins/clouds';",
    );
    expect(sel.listExpr).toBe('[cloudSyncPlugin, cloudsPlugin]');
  });

  it('pairs clusterLodPlugin with clusterLodStreamingPlugin from @forgeax/engine/render/cluster-lod', () => {
    const root = makeTempProject({
      'assets/scene.pack.ts': 'export const cfg = { lod: { clusterLod: true } };\n',
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toEqual(['cluster-lod', 'cluster-lod-streaming']);
    expect(sel.importBlock).toContain(
      "import { clusterLodStreamingPlugin } from '@forgeax/engine/render/cluster-lod';",
    );
    expect(sel.importBlock).toContain(
      "import { clusterLodPlugin } from '@forgeax/engine/render-kernel/plugins/cluster-lod';",
    );
    expect(sel.listExpr).toBe('[clusterLodPlugin, clusterLodStreamingPlugin]');
  });

  it('ignores single-line, block, and JSDoc comments when selecting render plugins', () => {
    const root = makeTempProject({
      'assets/job.ts': [
        '/** One deferred asset set shares geometry and volumetric clouds notes. */',
        '// ScreenSpaceReflection, AmbientOcclusion, VolumetricFog, bloom: true',
        '/* Skylight, PlanarReflection, DepthOfField, Outline */',
        `export const note = \`template \${1 + 2} literal\`;`,
      ].join('\n'),
    });
    const sel = selectDemandedRenderPlugins(root, { target: 'browser' });
    expect(sel.plugins).toEqual([]);
    expect(stripJsTsComments('const a = "/* keep */"; // drop deferred')).toContain('/* keep */');
    expect(stripJsTsComments('const a = "/* keep */"; // drop deferred')).not.toContain('deferred');
  });

  it('does not falsely select deferred-pipeline for templates/game-3d from convoy-job JSDoc comment', () => {
    const game3dRoot = join(import.meta.dirname, '../../../../../templates/game-3d');
    const sel = selectDemandedRenderPlugins(game3dRoot, { target: 'browser' });
    expect(sel.plugins).not.toContain('deferred-pipeline');
  });
});
