import { Buffer } from 'node:buffer';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Materials } from '@forgeax/engine-render';
import { describe, expect, it, onTestFinished } from 'vitest';
import { checkMaterialProgramSetDigest, validateCookedMaterialRecord } from '../material-cook.js';
import { NativeCookerRegistry } from '../native-cooker-registry.js';

const compilerModule = pathToFileURL(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../../../packages/shader-compiler/dist/index.mjs',
  ),
).href;

const GUID = '11111111-1111-4111-8111-111111111111';
const ROOT_GUID = '22222222-2222-4222-8222-222222222222';
const CHILD_GUID = '33333333-3333-4333-8333-333333333333';
const SURFACE = `#define_import_path game_3d::rusted_iron_surface
#import forgeax_material::surface_v1::{SurfaceData, SurfaceInput}
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  return SurfaceData(vec3<f32>(0.4, 0.45, 0.47), input.vertexNormalWS, 0.0, 0.5, vec3<f32>(0.0), 1.0, 1.0, 0.0, 0.0);
}`;

describe('Surface Pack publication', () => {
  it('publishes one complete cooked record with source closure and artifact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-surface-publication-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const sourcePath = join(root, 'rusted-iron-surface.wgsl');
    await writeFile(sourcePath, SURFACE);
    const material = Materials.standard({
      surfaceModule: 'game_3d::rusted_iron_surface',
      parameters: [],
      values: {},
    });
    const { createMaterialPackCooker } = await import(compilerModule);
    const draft = await createMaterialPackCooker([root]).cook({
      guid: GUID,
      source: material,
      sourcePath,
    });
    const cooked = validateCookedMaterialRecord(draft.payload.cooked).unwrap();
    expect(cooked.receipt.sourceClosure).toContain(sourcePath);
    expect(cooked.programs.length).toBeGreaterThan(0);
    for (const program of cooked.programs) {
      const artifact = draft.artifacts[program.artifact.path];
      expect(artifact?.bytes.byteLength).toBeGreaterThan(0);
      expect(
        Buffer.from(artifact?.bytes ?? []).equals(Buffer.from(program.artifact.bytes)),
        program.artifact.path,
      ).toBe(true);
    }
    expect(
      cooked.resolved.passes?.find((pass) => pass.name === 'shadow-caster')?.program,
    ).toMatchObject({ module: 'forgeax::default-shadow-caster', fragmentEntry: 'fs_shadow' });
    expect(checkMaterialProgramSetDigest(cooked).ok).toBe(true);
    const stale = {
      ...cooked,
      resolved: {
        ...cooked.resolved,
        passes: cooked.resolved.passes.map((pass) => ({
          ...pass,
          program: { ...pass.program, fragmentEntry: 'changed' },
        })),
      },
    };
    expect(checkMaterialProgramSetDigest(stale)).toMatchObject({
      ok: false,
      error: { code: 'material-cook-record-invalid' },
    });
  }, 60_000);

  it('keeps the accepted generation as last known good after cook failure', async () => {
    const registry = new NativeCookerRegistry();
    registry.register({
      key: 'material',
      cook: async (input: { readonly fail?: boolean }) => {
        if (input.fail) throw new Error('surface compose failed');
        return {
          guid: GUID,
          payload: { generation: 1 },
          refs: [],
          artifacts: {},
          inputFingerprint: 'sha256:surface-input',
        };
      },
    });
    const first = await registry.runTransaction({ key: 'material', input: {} });
    expect(first).toMatchObject({ ok: true, value: { generation: 1, status: 'committed' } });
    if (!first.ok) return;
    const failed = await registry.runTransaction({
      key: 'material',
      input: { fail: true },
      previous: { draft: first.value.draft, generation: first.value.generation },
    });
    expect(failed).toMatchObject({
      ok: true,
      value: {
        status: 'recovered',
        draft: { payload: { generation: 1 } },
        generation: 1,
      },
    });
  });

  it('cooks parent-bearing child materials with shared program identity and static-switch overrides', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-surface-root-child-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const rootMaterial = Materials.unlit([1, 1, 1, 1]);
    const valueOnlyChild = Materials.instance({
      parent: ROOT_GUID,
      values: { baseColor: [0.4, 0.45, 0.47, 1] },
    });
    const { createMaterialPackCooker } = await import(compilerModule);
    const cooker = createMaterialPackCooker([root], { profile: 'webgpu-storage' });
    const table = {
      [ROOT_GUID]: rootMaterial,
      [CHILD_GUID]: valueOnlyChild,
    };
    const rootDraft = await cooker.cook({ guid: ROOT_GUID, source: rootMaterial, table });
    const childDraft = await cooker.cook({ guid: CHILD_GUID, source: valueOnlyChild, table });

    const rootCooked = validateCookedMaterialRecord(rootDraft.payload.cooked).unwrap();
    const childCooked = validateCookedMaterialRecord(childDraft.payload.cooked).unwrap();

    expect(childCooked.refs.parent).toEqual([ROOT_GUID]);
    expect(childCooked.resolved.values).toMatchObject({ baseColor: [0.4, 0.45, 0.47, 1] });
    // Value-only child shares identical compiled programs with its master.
    expect(childCooked.artifactDigest).toBe(rootCooked.artifactDigest);

    // Static-switch override compiles against the same master shader family via template publication.
    const coatRoot = Materials.surface({
      shadingModel: 'clear-coat',
      baseColor: [1, 1, 1, 1],
      roughness: 0.4,
      clearcoat: 0.9,
      clearcoatRoughness: 0.08,
    });
    const switchedChild = Materials.instance({
      parent: ROOT_GUID,
      staticSwitches: { clearcoat: false },
      values: { roughness: 0.6 },
    });
    const SWITCHED_GUID = '44444444-4444-4444-8444-444444444444';
    const switchedDraft = await createMaterialPackCooker([root]).cook({
      guid: SWITCHED_GUID,
      source: switchedChild,
      table: { [ROOT_GUID]: coatRoot, [SWITCHED_GUID]: switchedChild },
      publication: 'templates',
    });
    const switchedTemplate = (
      switchedDraft.payload as {
        template: {
          refs: { parent: readonly string[] };
          resolved: {
            staticSwitches?: Record<string, boolean>;
            values: Record<string, unknown>;
          };
        };
      }
    ).template;
    expect(switchedTemplate.refs.parent).toEqual([ROOT_GUID]);
    expect(switchedTemplate.resolved.staticSwitches).toMatchObject({ clearcoat: false });
    expect(switchedTemplate.resolved.values).toMatchObject({ roughness: 0.6 });
  }, 30_000);

  it('does not publish an artifact when a physical material requests Deferred', async () => {
    const { createMaterialPackCooker } = await import(compilerModule);
    const material = {
      kind: 'material' as const,
      staticSwitches: { sheen: true },
      passes: [
        {
          name: 'forward',
          program: {
            module: 'forgeax_material::standard',
            moduleSlots: { surface: 'forgeax_material::default_standard_surface' },
          },
        },
        {
          name: 'deferred',
          program: {
            module: 'forgeax_material::standard',
            moduleSlots: { surface: 'forgeax_material::default_standard_surface' },
          },
        },
      ],
      parameters: [
        { name: 'sheenColor', type: 'vec3' as const },
        { name: 'sheenRoughness', type: 'f32' as const },
      ],
      values: { sheenColor: [0, 0, 0], sheenRoughness: 0.5 },
    };
    await expect(
      createMaterialPackCooker().cook({
        guid: GUID,
        source: material,
      }),
    ).rejects.toMatchObject({ code: 'material-physical-contract-invalid' });
  });
});
