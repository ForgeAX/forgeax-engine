import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { AuthoredRuntimePack } from '@forgeax/engine-app';
import { PackageId } from '@forgeax/engine-pack/guid';
import type { ScanSourceDeclaration } from '@forgeax/engine-pack/scanner';
import { describe, expect, it } from 'vitest';
import { resolveProjectBuildClosure } from '../closure.js';

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-build-closure-'));
  try {
    await mkdir(resolve(root, 'assets'), { recursive: true });
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const emptyFacts = {
  roots: {},
  assetRoots: ['assets'],
  packageJson: { name: 'fixture' },
};

function directPackDeclaration(
  sourcePath: string,
  assets: Record<string, unknown>,
): ScanSourceDeclaration {
  const packageId = PackageId.parse('019fb7ce-1100-7000-8000-000000000000');
  if (!packageId.ok) throw packageId.error;
  return {
    format: 'pack.json',
    sourcePath,
    sourceRevision: 'sha256:test',
    value: {
      format: 'direct',
      schemaVersion: '3.0.0',
      packageId: packageId.value,
      assets,
    },
  } as unknown as ScanSourceDeclaration;
}

describe('resolveProjectBuildClosure', () => {
  it('disables every optional subsystem for an empty scene project', async () => {
    await withProject(async (root) => {
      const sceneOwner = resolve(root, 'assets/scene-owner.pack.ts');
      await writeFile(
        sceneOwner,
        `import type {} from '@forgeax/engine/assets-runtime';
import type { InputSnapshot } from '@forgeax/engine/input';
import type { Plugin } from '@forgeax/engine/plugin';
import { worldDespawnScene } from '@forgeax/engine/scene';
export type Unused = InputSnapshot;
export const sceneOwner: Plugin = { name: 'empty', apply() { void worldDespawnScene; } };
`,
      );
      const declarations = new Map<string, ScanSourceDeclaration>([
        [
          sceneOwner,
          {
            format: 'pack.ts',
            sourcePath: sceneOwner,
            sourceRevision: 'sha256:test',
            sourceClosure: [],
            definition: {
              packageId: '019fb7ce-1100-7000-8000-000000000000',
              plugins: true,
            },
          } as unknown as ScanSourceDeclaration,
        ],
        [
          resolve(root, 'assets/world.scene.pack.json'),
          directPackDeclaration(resolve(root, 'assets/world.scene.pack.json'), {
            'world/empty': {
              kind: 'scene',
              payload: { kind: 'scene', entities: {} },
            },
          }),
        ],
      ]);

      const closure = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'browser',
        serving: false,
        appOptions: {},
        facts: emptyFacts,
        declarations,
      });

      expect(closure).toEqual({
        audio: false,
        skinning: false,
        vfx: false,
        animation: false,
        input: false,
        gamepad: false,
        physics: false,
        terrain: false,
        water: false,
        ui: false,
        videoBridge: false,
        runtimePacks: false,
        rhiDebug: false,
        profiler: false,
      });
    });
  });

  it('registers imported skin components when the scene is loaded by an external driver', async () => {
    await withProject(async (root) => {
      const fromMeta = (sourcePath: string, kinds: string[]) =>
        resolveProjectBuildClosure({
          projectRoot: root,
          target: 'browser',
          serving: false,
          appOptions: {},
          facts: emptyFacts,
          declarations: new Map([
            [
              sourcePath,
              {
                format: 'meta.json',
                sourcePath,
                sourceRevision: 'sha256:test',
                value: { subAssets: kinds.map((kind) => ({ kind })) },
              } as unknown as ScanSourceDeclaration,
            ],
          ]),
        });
      const local = resolve(root, 'assets/actor.glb.meta.json');
      expect(fromMeta(local, ['mesh', 'scene', 'skeleton', 'skin']).skinning).toBe(true);
      expect(fromMeta(local, ['mesh', 'scene']).skinning).toBe(false);
      expect(
        fromMeta(resolve(root, 'node_modules/shared/actor.glb.meta.json'), ['skin']).skinning,
      ).toBe(false);
    });
  });

  it('detects audio, input, physics, animation, skinning, vfx, terrain, water, ui, and video from source AST and Pack declarations', async () => {
    await withProject(async (root) => {
      const gameEntry = resolve(root, 'assets/game.pack.ts');
      const helper = resolve(root, 'assets/helpers.ts');
      await writeFile(
        gameEntry,
        `import { AUDIO_ENGINE_RESOURCE_KEY } from '@forgeax/engine/audio';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { deriveAnimationTargetId } from '@forgeax/engine/animation';
import { helperMarker } from './helpers.ts';
export const used = [AUDIO_ENGINE_RESOURCE_KEY, INPUT_SNAPSHOT_RESOURCE_KEY, deriveAnimationTargetId, helperMarker];
`,
      );
      await writeFile(
        helper,
        `import { ParticleEffectPlayer } from '@forgeax/engine/vfx';
import { Terrain } from '@forgeax/engine/terrain';
import { WaterBodyInstance } from '@forgeax/engine/water';
import { mountUi } from '@forgeax/engine/ui';
export const helperMarker = {
  Skin: {},
  video: { kind: 'video' },
  components: [ParticleEffectPlayer, Terrain, WaterBodyInstance, mountUi],
};
`,
      );
      const declarations = new Map<string, ScanSourceDeclaration>([
        [
          gameEntry,
          {
            format: 'pack.ts',
            sourcePath: gameEntry,
            sourceRevision: 'sha256:test',
            sourceClosure: [],
            definition: {
              packageId: '019fb7ce-2200-7000-8000-000000000000',
              plugins: true,
            },
          } as unknown as ScanSourceDeclaration,
        ],
        [
          resolve(root, 'assets/physics.pack.json'),
          directPackDeclaration(resolve(root, 'assets/physics.pack.json'), {
            'plugin/physics': {
              kind: 'plugin',
              payload: { module: { specifier: '@forgeax/engine/physics-rapier3d' } },
            },
          }),
        ],
      ]);

      const closure = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'browser',
        serving: false,
        appOptions: {},
        facts: emptyFacts,
        declarations,
      });

      expect(closure).toEqual({
        audio: true,
        skinning: true,
        vfx: true,
        animation: true,
        input: true,
        gamepad: false,
        physics: true,
        terrain: true,
        water: true,
        ui: true,
        videoBridge: true,
        runtimePacks: false,
        rhiDebug: false,
        profiler: false,
      });
    });
  });

  it('detects audio/physics/animation/water/vfx from devkitAppOptions and authored runtime packs', async () => {
    await withProject(async (root) => {
      const authoredPacks = [
        {
          source: { packageId: '019fb7ce-3300-7000-8000-000000000000' },
          program: { imports: { '@forgeax/engine/scene': 'sha256:abc' } },
        },
      ] as unknown as readonly AuthoredRuntimePack[];

      const closure = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'browser',
        serving: false,
        appOptions: {
          water: true,
          vfxDependencies: ['custom-feature'],
          configuration: {
            deviceProfiles: [
              {
                id: 'Desktop',
                extends: 'Default',
                settings: {
                  audio: { host: { maxCachedBytes: 1024 } },
                  simulation: {
                    animation: { cadence: 'fixed' },
                    physics: { solverIterations: 8 },
                  },
                },
              },
            ],
          } as never,
        },
        facts: emptyFacts,
        authoredPacks,
      });

      expect(closure).toEqual({
        audio: true,
        skinning: false,
        vfx: true,
        animation: true,
        input: false,
        gamepad: false,
        physics: true,
        terrain: false,
        water: true,
        ui: false,
        videoBridge: false,
        runtimePacks: true,
        rhiDebug: false,
        profiler: false,
      });
    });
  });

  it('does not confuse WaterTerrainProvider with the Terrain package', async () => {
    await withProject(async (root) => {
      const terrainFile = resolve(root, 'assets/terrain-and-rocks.ts');
      const scenePack = resolve(root, 'assets/scene.pack.ts');
      await writeFile(
        scenePack,
        `import { build } from './terrain-and-rocks.ts'; export const run = build;`,
      );
      await writeFile(
        terrainFile,
        `import { WaterTerrainProvider } from '@forgeax/engine/water';
export function build() { return WaterTerrainProvider; }
`,
      );
      const declarations = new Map<string, ScanSourceDeclaration>([
        [
          scenePack,
          {
            format: 'pack.ts',
            sourcePath: scenePack,
            sourceRevision: 'sha256:test',
            sourceClosure: [],
            definition: { packageId: '019fb7ce-4400-7000-8000-000000000000', plugins: true },
          } as unknown as ScanSourceDeclaration,
        ],
      ]);

      const closure = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'browser',
        serving: false,
        appOptions: { water: true },
        facts: emptyFacts,
        declarations,
      });

      expect(closure.water).toBe(true);
      expect(closure.terrain).toBe(false);
    });
  });

  it('ignores unreferenced shared asset libraries outside the project root', async () => {
    await withProject(async (root) => {
      const libraryRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-shared-lib-'));
      try {
        const soundsPack = resolve(libraryRoot, 'sounds.pack.ts');
        await writeFile(
          soundsPack,
          `import { createSoundCuePlayer } from '@forgeax/engine/audio'; export const s = createSoundCuePlayer;`,
        );
        const declarations = new Map<string, ScanSourceDeclaration>([
          [
            soundsPack,
            {
              format: 'pack.ts',
              sourcePath: soundsPack,
              sourceRevision: 'sha256:lib',
              sourceClosure: [],
              definition: { packageId: '019fb7ce-5500-7000-8000-000000000000', plugins: false },
            } as unknown as ScanSourceDeclaration,
          ],
        ]);

        const closure = resolveProjectBuildClosure({
          projectRoot: root,
          target: 'browser',
          serving: false,
          appOptions: {},
          facts: emptyFacts,
          declarations,
        });

        expect(closure.audio).toBe(false);
      } finally {
        await rm(libraryRoot, { recursive: true, force: true });
      }
    });
  });

  it('applies target gating for wechat, native, and player builds', async () => {
    await withProject(async (root) => {
      const declarations = new Map<string, ScanSourceDeclaration>([
        [
          resolve(root, 'assets/video.pack.json'),
          directPackDeclaration(resolve(root, 'assets/video.pack.json'), {
            'video/intro': { kind: 'video', payload: {} },
          }),
        ],
      ]);

      const browser = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'browser',
        serving: false,
        appOptions: {},
        facts: emptyFacts,
        declarations,
      });
      const wechat = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'wechat',
        serving: false,
        appOptions: {},
        facts: emptyFacts,
        declarations,
      });
      const native = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'native',
        serving: false,
        appOptions: {},
        facts: emptyFacts,
        declarations,
      });
      const player = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'player',
        serving: false,
        appOptions: {},
        facts: emptyFacts,
        declarations,
      });

      expect(browser.videoBridge).toBe(true);
      expect(browser.ui).toBe(false);

      expect(wechat.ui).toBe(true);
      expect(wechat.videoBridge).toBe(false);

      expect(native.videoBridge).toBe(false);
      expect(player.videoBridge).toBe(false);
    });
  });

  it('activates water when an authored Runtime Pack declares water-* output kinds without importing water', async () => {
    await withProject(async (root) => {
      const closure = resolveProjectBuildClosure({
        projectRoot: root,
        target: 'browser',
        serving: false,
        appOptions: {},
        facts: emptyFacts,
        authoredPacks: [
          {
            source: {
              schemaVersion: '2.0.0',
              kind: 'scriptable-pack-source',
              packageId: '019fb7ce-8800-7000-8000-000000000001',
              source: 'assets/water-gen.pack.ts',
              program: 'prog-1',
              runtime: {
                export: 'generateWater',
                outputs: { 'water/lake': 'water-zone' },
                dependencies: [],
              },
            },
            program: {
              schemaVersion: 'pack-program/1',
              entry: 'water-gen.pack.ts',
              modules: { 'water-gen.pack.ts': 'export function generateWater() {}' },
              imports: { '@forgeax/engine/types': { identity: 'id', url: 'u' } },
            },
          } as never,
        ],
      });
      expect(closure.runtimePacks).toBe(true);
      expect(closure.water).toBe(true);
    });
  });
});
