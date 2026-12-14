import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  serializeCookedMaterialRecord,
  validateCookedMaterialRecord,
} from '@forgeax/engine-pack/material-cook';
import { createRuntimePackPublication } from '@forgeax/engine-pack/runtime';
import { createMaterialPackCooker } from '@forgeax/engine-shader-compiler';
import { type MaterialAsset, standardSurfaceParameters } from '@forgeax/engine-types';

const WEBGPU_ONLY_GUID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const PORTABLE_GUID = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';

const GRASS_SURFACE_WGSL = `#define_import_path material_repro::grass
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(
    vec3<f32>(0.02, 0.72, 0.08),
    input.vertexNormalWS,
    0.0,
    0.75,
    vec3<f32>(0.02, 0.58, 0.06),
    1.0,
    1.0,
    0.0,
    0.0
  );
}
`;

function buildGrassMaterialSource(): MaterialAsset {
  return {
    kind: 'material',
    domain: 'surface',
    parameters: standardSurfaceParameters([]),
    values: {},
    staticSwitches: {
      alphaClipping: false,
      alphaHash: false,
    },
    passes: [
      {
        name: 'forward',
        program: {
          module: 'forgeax_material::standard',
          fragmentEntry: 'fs_main',
          moduleSlots: { surface: 'material_repro::grass' },
        },
        renderState: {
          tags: {
            LightMode: 'Forward',
            SurfaceModule: 'material_repro::grass',
            SurfaceKind: 'standard',
          },
        },
      },
      {
        name: 'shadow-caster',
        program: {
          module: 'forgeax::default-shadow-caster',
          fragmentEntry: 'fs_shadow',
          moduleSlots: { surface: 'material_repro::grass' },
        },
        renderState: {
          cullMode: 'back',
          tags: {
            LightMode: 'ShadowCaster',
            SurfaceModule: 'material_repro::grass',
            SurfaceKind: 'standard',
          },
        },
      },
    ],
  };
}

export async function startWebgl2MaterialIsolationServer() {
  const root = await mkdtemp(join(tmpdir(), 'webgl2-mat-isolation-pack-'));
  try {
    const sourceFile = join(root, 'grass.wgsl');
    await writeFile(sourceFile, GRASS_SURFACE_WGSL);
    const grassSource = buildGrassMaterialSource();

    const webgpuDraft = await createMaterialPackCooker([root], {
      profile: 'webgpu-storage',
    }).cook({
      guid: WEBGPU_ONLY_GUID,
      source: grassSource,
      sourcePath: sourceFile,
    });
    const portableDraft = await createMaterialPackCooker([root]).cook({
      guid: PORTABLE_GUID,
      source: grassSource,
      sourcePath: sourceFile,
    });

    const serializeDraft = (
      guid: string,
      draft: Awaited<ReturnType<ReturnType<typeof createMaterialPackCooker>['cook']>>,
    ) => ({
      guid,
      kind: 'material' as const,
      payload: {
        ...(draft.payload as Record<string, unknown>),
        cooked: JSON.parse(
          serializeCookedMaterialRecord(
            validateCookedMaterialRecord((draft.payload as { cooked: unknown }).cooked).unwrap(),
          ),
        ),
      },
      refs: draft.refs,
      artifacts: {},
    });

    const sourcePath = 'webgl2-material-isolation.pack';
    const packageUrl = '/material.pack.json';
    const publication = createRuntimePackPublication({
      scopeId: 'asset-runtime',
      sourcePath,
      sourceRevision: 'fixture',
      packageUrl,
      pack: {
        assets: [
          serializeDraft(WEBGPU_ONLY_GUID, webgpuDraft),
          serializeDraft(PORTABLE_GUID, portableDraft),
        ],
      },
    });
    const indexPayload = JSON.stringify([
      {
        guid: WEBGPU_ONLY_GUID,
        kind: 'material',
        packageUrl,
        sourcePath,
        publication: publication.publication,
      },
      {
        guid: PORTABLE_GUID,
        kind: 'material',
        packageUrl,
        sourcePath,
        publication: publication.publication,
      },
    ]);
    const packPayload = JSON.stringify(publication.pack);

    const server = createServer((request, response) => {
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Content-Type', 'application/json');
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      response.end(pathname === '/pack-index.json' ? indexPayload : packPayload);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('missing HTTP port for webgl2 material isolation pack server');
    }
    const origin = `http://127.0.0.1:${address.port}`;
    return {
      packIndexUrl: `${origin}/pack-index.json`,
      webgpuOnlyGuid: WEBGPU_ONLY_GUID,
      portableGuid: PORTABLE_GUID,
      async close() {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
