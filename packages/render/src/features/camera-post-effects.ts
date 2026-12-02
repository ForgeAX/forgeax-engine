import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { readRenderArrayView } from '@forgeax/engine-ecs/projection';
import { err, isCurrentOutputPostProcessAbi, type MaterialAsset, ok } from '@forgeax/engine-types';
import { Camera } from '../components/camera';
import { RenderFeatureStageFailedError } from '../errors/render';
import { materialProgramSelectionsForMaterial } from '../material-program-selection';
import {
  captureMaterialSource,
  type MaterialSourceReferences,
  type MaterialSourceSnapshot,
  materialSourceMatchesCurrent,
  materialSourceReferences,
} from '../material-source';
import { worldRenderResources } from '../publication/resource-scope';
import { COPY_PROGRAM, COPY_SOURCE } from './material-scene-copy';
import type {
  RenderFeaturePassDeclaration,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
} from './plan';
import { captureFeatureSourceAssetVersion } from './source';
import { POST_PROCESS_OUTPUT_DEPTH } from './targets';
import type { RenderFeature, RenderFeatureExtractContext } from './types';

export const CAMERA_POST_EFFECTS = 'camera-post-effects';

interface Effect {
  readonly shader: string;
  readonly depth: boolean;
  readonly source: MaterialSourceReferences;
}
type CameraChains = readonly { view: string; effects: readonly Effect[] }[];
const EMPTY: CameraChains = Object.freeze([]);
const PASS_INPUTS = new Float32Array(4);
const fullscreen = (program: string, bindings: string[]) => ({
  program,
  bindings,
  vertexData: [],
  vertexLayout: 'none' as const,
  draw: { kind: 'draw' as const, vertexCount: 3, instanceCount: 1 },
});

type Accepted = { contextKey: string; snapshot: MaterialSourceSnapshot; effect: Effect };
function resolveCameraEffect(
  context: RenderFeatureExtractContext,
  handle: number,
  contextKey: string,
  cache: Map<number, Accepted>,
): Accepted {
  const world = context.world;
  if (world.assets === undefined) throw new Error('Missing asset registry');
  const scope = worldRenderResources(world);
  let previous = cache.get(handle);
  if (
    previous?.contextKey !== contextKey ||
    !materialSourceMatchesCurrent(scope, previous.snapshot)
  ) {
    const result = scope.resolveAsset<MaterialAsset>(handle);
    if (!result.ok) throw result.error;
    const material = result.value;
    if (material.kind !== 'material' || material.domain !== 'post-process')
      throw new Error('Expected post-process material');
    const program = materialProgramSelectionsForMaterial(
      material,
      runtimeAssetRegistry(world.assets),
      context.materialContext,
    )?.find((p) => p.pass === material.passes?.[0]?.name);
    if (!program || !isCurrentOutputPostProcessAbi(program.abi) || program.abi.systemInputs)
      throw new Error('Expected cooked current-output ABI with ordinary material inputs');
    const snapshot = captureMaterialSource(scope, handle);
    if (!snapshot) throw new Error('Material source unavailable');
    previous = {
      contextKey,
      snapshot,
      effect: {
        shader: program.specializationKey,
        depth: program.abi.sceneDepth === 'before-pass',
        source: materialSourceReferences(snapshot),
      },
    };
    cache.set(handle, previous);
  }
  return previous;
}

export function createCameraPostEffects(): RenderFeature<CameraChains> {
  const byWorld = new WeakMap<World, Map<number, Accepted>>();
  return {
    identity: CAMERA_POST_EFFECTS,
    placement: 'after-tonemap',
    inactiveSourceData: EMPTY,
    requiredFullscreenPostProcesses: [{ identity: COPY_PROGRAM, source: COPY_SOURCE }],
    requiresPreparation: (data) => data.length > 0,
    assetDependencies: (data) =>
      data.flatMap((chain) => chain.effects.map((effect) => effect.source.root)),
    extract(context) {
      const world = context.world;
      let cache = byWorld.get(world);
      let chains: { view: string; effects: Effect[] }[] | undefined;
      let used: Set<number> | undefined;
      for (const view of context.views) {
        const camera = view.selectedCamera;
        if (!view.render || camera?.entityKey === undefined || camera.postProcessing === false)
          continue;
        const handles = readRenderArrayView(
          world,
          camera.entityKey as EntityHandle,
          Camera,
          'postEffects',
        );
        if (!handles?.length) continue;
        const effects: Effect[] = [];
        const contextKey = JSON.stringify(context.materialContext ?? null);
        for (let i = 0; i < handles.length; i++) {
          const handle = handles[i] as number;
          try {
            if (!cache) {
              cache = new Map();
              byWorld.set(world, cache);
            }
            const previous = resolveCameraEffect(context, handle, contextKey, cache);
            context.referenceMaterialProgram?.(previous.effect.shader);
            used ??= new Set();
            if (!used.has(handle))
              for (const asset of previous.snapshot.assets) {
                if (!asset.value) throw new Error('Material dependency unavailable');
                captureFeatureSourceAssetVersion(context, asset.handle, {
                  revision: asset.revision,
                  value: asset.value,
                }).unwrap();
              }
            used.add(handle);
            effects.push(previous.effect);
          } catch (cause) {
            context.reportError?.(
              new RenderFeatureStageFailedError(CAMERA_POST_EFFECTS, -1, 'extract', 'next-frame', {
                view: view.identity,
                field: 'Camera.postEffects',
                handle,
                expected: 'a loaded post-process domain material',
                cause: String(cause),
              }),
            );
            break;
          }
        }
        if (effects.length === handles.length) {
          chains ??= [];
          chains.push({ view: view.identity, effects });
        }
      }
      if (cache) for (const key of cache.keys()) if (!used?.has(key)) cache.delete(key);
      return ok(chains ?? EMPTY);
    },
    plan(chains, context) {
      const work: RenderFeatureWork[] = [];
      for (const chain of chains) {
        const view = context.views.find((view) => view.identity === chain.view);
        const color = view?.targets.find((target) => target.name === 'color');
        const depth = view?.targets.find((target) => target.name === POST_PROCESS_OUTPUT_DEPTH);
        const width = view?.frame.extent?.outputWidth ?? view?.frame.width;
        const height = view?.frame.extent?.outputHeight ?? view?.frame.height;
        if (
          width === undefined ||
          height === undefined ||
          color?.format !== 'rgba16float' ||
          color.sampleCount !== 1 ||
          (chain.effects.some((e) => e.depth) && depth?.sampleCount !== 1)
        )
          return err(
            new RenderFeatureStageFailedError(CAMERA_POST_EFFECTS, -1, 'plan', 'next-frame', {
              view: chain.view,
              expected: 'single-sample current output and declared depth',
            }),
          );
        const resources: RenderFeatureResourceDeclaration[] = [
          {
            kind: 'graph-texture',
            name: 'scratch',
            allocationKey: 'scratch',
            descriptor: {
              format: color.format,
              size: { width, height, depthOrArrayLayers: 1 },
              sampleCount: 1,
            },
          },
          { kind: 'buffer', name: 'pass-inputs', size: 16, usage: ['uniform'], data: PASS_INPUTS },
        ];
        const passes: RenderFeaturePassDeclaration[] = [];
        const pipeline = (name: string, shader: string) =>
          resources.push({
            kind: 'graphics-program',
            name,
            program: {
              shader,
              preparePipelines: true,
              vertexLayout: 'none',
              colorFormats: [color.format],
              sampleCount: 1,
            },
          });
        let input = 'color';
        if (chain.effects.length % 2 === 1) {
          resources.push({
            kind: 'fullscreen-program',
            name: COPY_PROGRAM,
            source: COPY_SOURCE,
            reads: ['input'],
          });
          pipeline('copy-pipeline', COPY_PROGRAM);
          resources.push({
            kind: 'graphics-bindings',
            name: 'copy-input',
            program: 'copy-pipeline',
            values: { group: 1, fullscreen: true, shader: COPY_PROGRAM, input },
            logicalTargets: { input },
          });
          passes.push({
            kind: 'raster',
            name: 'scene-copy',
            colorAttachments: [{ target: 'scratch', loadOp: 'clear', storeOp: 'store' }],
            sampledTargets: [input],
            draws: [fullscreen('copy-pipeline', ['copy-input'])],
          });
          input = 'scratch';
        }
        for (const [i, effect] of chain.effects.entries()) {
          const output = input === 'scratch' ? 'color' : 'scratch';
          const program = `program-${i}`,
            scene = `scene-${i}`,
            parameters = `material-${i}`;
          const sceneTargets = {
            sceneColor: input,
            ...(effect.depth ? { sceneDepth: POST_PROCESS_OUTPUT_DEPTH } : {}),
          };
          pipeline(program, effect.shader);
          resources.push(
            {
              kind: 'graphics-bindings',
              name: scene,
              program,
              values: {
                group: 0,
                postProcess: true,
                ...sceneTargets,
                passInputBuffer: 'pass-inputs',
                uniformBuffers: ['pass-inputs'],
              },
              logicalTargets: sceneTargets,
            },
            {
              kind: 'graphics-bindings',
              name: parameters,
              program,
              values: {
                group: 1,
                material: {
                  world: 0,
                  handle: effect.source.root,
                  revision: effect.source.revision,
                  sourceAssets: effect.source,
                },
              },
            },
          );
          passes.push({
            kind: 'raster',
            name: `filter-${i}`,
            colorAttachments: [{ target: output, loadOp: 'clear', storeOp: 'store' }],
            sampledTargets: effect.depth ? [input, POST_PROCESS_OUTPUT_DEPTH] : [input],
            ...(effect.depth ? { sceneDepth: 'before-pass' as const } : {}),
            draws: [fullscreen(program, [scene, parameters])],
          });
          input = output;
        }
        work.push({ scope: { view: chain.view }, resources, passes });
      }
      return ok({ work });
    },
  };
}
