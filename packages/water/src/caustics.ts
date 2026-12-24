// Optional Water caustics optical field producer, receiver, and Gerstner surface binding contracts.
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { selectMaterialPassProgram } from '@forgeax/engine-assets-runtime';
import {
  type RenderError,
  type RenderFeature,
  type RenderFeatureExtractContext,
  type RenderFeatureMaterialShaderContract,
  type RenderFeatureResourceDeclaration,
  type RenderFeatureTextureReference,
  type RenderFeatureWork,
  SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA,
  SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA,
} from '@forgeax/engine-render';
import { RenderFeaturePreparationFailedError } from '@forgeax/engine-render/internal';
import { type AssetHandle, err, ok, type Result } from '@forgeax/engine-types';
import { WATER_SYSTEM_RESOURCE, type WaterBodySnapshot, type WaterError } from './contracts.js';
import type { WaterSystem } from './system.js';
import { prepareWaterBodyWaves, waterBodyOwnerKey } from './waves.js';

/** A logical read request, not another wave snapshot or a render/device handle. */
export interface WaterGerstnerSurfaceSource {
  readonly model: 'gerstner-fixed/1';
  readonly bodyKey: string;
  readonly bodyGeneration: number;
  readonly zoneGeneration: number;
  readonly waveSetDigest: string;
}

/** Render must additionally qualify its actual branch, frame and device inputs. */
export function waterGerstnerSurfaceSource(
  worldIdentity: string,
  body: WaterBodySnapshot,
): Result<WaterGerstnerSurfaceSource, WaterError> {
  if (
    !worldIdentity ||
    (body.asset.type !== 'lake' && body.asset.type !== 'ocean') ||
    !body.asset.waveSetGuid
  )
    return err({
      code: 'query-data-unavailable',
      expected: 'a World-owned flat Body with an accepted Gerstner WaveSet',
      hint: 'select a fixed-plane Lake or Ocean; river and custom geometry require their own model',
      detail: { bodyGuid: body.guid, model: 'gerstner-fixed/1' },
    });
  const prepared = prepareWaterBodyWaves(body);
  if (prepared.cooked === undefined)
    return err({
      code: 'query-data-unavailable',
      expected: 'the accepted Body WaveSet dependency',
      hint: 'wait for source admission before requesting a surface read',
      detail: { bodyGuid: body.guid },
    });
  if (!prepared.cooked.ok) return prepared.cooked;
  const zoneGeneration = body.binding.kind === 'bound' ? body.binding.zoneGeneration : 0;
  return ok(
    Object.freeze({
      model: 'gerstner-fixed/1',
      bodyKey: waterBodyOwnerKey(worldIdentity, body.guid, body.sceneGeneration, zoneGeneration),
      bodyGeneration: body.sceneGeneration,
      zoneGeneration,
      waveSetDigest: prepared.cooked.value.inputDigest,
    }),
  );
}

/** Public declarative binding: the receiver supplies current resources and time. */
export function waterGerstnerSurfaceBindings(options: {
  readonly name: string;
  readonly program: string;
  readonly viewIdentity: string;
  readonly source: WaterGerstnerSurfaceSource;
  readonly contract: RenderFeatureMaterialShaderContract;
}): Result<Extract<RenderFeatureResourceDeclaration, { kind: 'graphics-bindings' }>, RenderError> {
  const { source, contract } = options;
  if (
    !options.viewIdentity ||
    contract.systemInputs?.water !== 'water-frame/3' ||
    contract.entryPoints === undefined ||
    contract.entryPoints.some((point) =>
      point.bindings.some((read) => read.group === 2 && read.binding < 16),
    )
  )
    return err(
      new RenderFeaturePreparationFailedError(
        'water-surface-source',
        -1,
        'bind-surface',
        'bindings',
        options.name,
        'a cooked water-frame/3 program with certified resource reads and no scene geometry in group 2',
        'next-frame',
      ),
    );
  return ok({
    kind: 'graphics-bindings',
    name: options.name,
    program: options.program,
    values: {
      group: 2,
      waterMaterial: {
        bodyKey: source.bodyKey,
        bodyGeneration: source.bodyGeneration,
        zoneGeneration: source.zoneGeneration,
        viewIdentity: options.viewIdentity,
        surfaceSource: { model: source.model, waveSetDigest: source.waveSetDigest },
        programInputs: {
          systemInputs: { water: 'water-frame/3' },
          entryPoints: contract.entryPoints.map((point) => ({
            ...point,
            bindings: point.bindings.map((binding) => ({ ...binding })),
          })),
        },
      },
    },
  });
}

/** Relative fields use one for a flat interface; light-scaled fields additionally carry sun intensity. */
export interface WaterCausticsField {
  readonly name: string;
  readonly resolution: number;
  readonly sourceGrid: number;
  readonly encoding: 'relative-irradiance' | 'light-scaled-irradiance';
}

export const DEFAULT_WATER_CAUSTICS_FIELD: WaterCausticsField = Object.freeze({
  name: 'water-caustics-field',
  resolution: 512,
  sourceGrid: 192,
  encoding: 'light-scaled-irradiance',
});

/** Declares storage; the Render graph owns allocation, replacement and retirement. */
export function waterCausticsFieldResource(
  field: WaterCausticsField,
): RenderFeatureResourceDeclaration {
  return {
    kind: 'graph-texture',
    name: field.name,
    allocationKey: `${field.name}.${field.resolution}`,
    materialSource: true,
    descriptor: {
      format: 'rgba16float',
      sampleCount: 1,
      size: { width: field.resolution, height: field.resolution, depthOrArrayLayers: 1 },
    },
  };
}

export const WATER_CAUSTICS_ADDITIVE_BLEND = Object.freeze({
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
} as const);

/** Only the response lane is writable; geometry motion/depth keep their existing owner. */
export const WATER_CAUSTICS_REACTIVITY_OUTPUT = Object.freeze({
  name: 'reactivity',
  format: 'rgba16float',
  writeMask: 8,
  blend: {
    color: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
    alpha: { operation: 'max', srcFactor: 'one', dstFactor: 'one' },
  },
} as const);

function proceduralDraw(program: string, bindings: readonly string[], vertexCount: number) {
  return {
    program,
    bindings,
    vertexLayout: 'none' as const,
    vertexData: [],
    draw: { kind: 'draw' as const, vertexCount, instanceCount: 1 },
  };
}

/** A projected triangle grid, or a fullscreen texture producer, sharing the same field. */
export function waterCausticsFieldPass(input: {
  readonly field: WaterCausticsField;
  readonly name: string;
  readonly program: string;
  readonly bindings: readonly string[];
  readonly mode?: 'dynamic' | 'texture' | 'off';
}): RenderFeatureWork['passes'][number] {
  const vertexCount =
    input.mode === 'texture' ? 3 : input.field.sourceGrid * input.field.sourceGrid * 6;
  return {
    kind: 'raster',
    name: input.name,
    colorAttachments: [{ target: input.field.name, loadOp: 'clear', storeOp: 'store' }],
    draws: input.mode === 'off' ? [] : [proceduralDraw(input.program, input.bindings, vertexCount)],
  };
}

/** Receiving controls in metres, independent of the scene's UI and light selection. */
export interface WaterCausticsReceiverSettings {
  readonly mode?: 'dynamic' | 'texture';
  readonly gain?: number;
  readonly scale?: number;
  readonly lineWidth?: number;
  readonly softness?: number;
  readonly visibleDistanceM?: number;
  readonly maximumDepthM?: number;
  readonly maximumConcentration?: number;
  readonly incidentDirection: readonly [number, number, number] | Float32Array;
  readonly lightIntensity: number;
  readonly referencePlaneY: number;
  readonly timeSeconds?: number;
  readonly visibilityDiagnostic?: boolean;
  readonly encoding?: WaterCausticsField['encoding'];
}

/** The stock receiver uniform ABI. This packing belongs to Water, never scene code. */
export function waterCausticsReceiverValues(
  settings: WaterCausticsReceiverSettings,
): readonly number[] {
  return [
    settings.mode === 'texture' ? 1 : 2,
    settings.gain ?? 0.35,
    settings.scale ?? 1,
    settings.lineWidth ?? 0.25,
    settings.softness ?? 0.25,
    settings.visibleDistanceM ?? 40,
    settings.maximumDepthM ?? 6,
    settings.maximumConcentration ?? 6,
    ...settings.incidentDirection,
    settings.lightIntensity,
    settings.referencePlaneY,
    settings.timeSeconds ?? 0,
    settings.visibilityDiagnostic ? 1 : 0,
    settings.encoding === 'relative-irradiance' ? 1 : 0,
  ];
}

export type WaterCausticsMode = 'off' | 'texture' | 'dynamic';
interface ReadyFrame {
  readonly kind: 'ready';
  readonly mode: WaterCausticsMode;
  readonly sunActive: boolean;
  readonly source: WaterGerstnerSurfaceSource;
  readonly shader: string;
  readonly material: number;
}

/** Current source readiness is explicit; an unavailable source publishes a cleared field. */
type Frame = ReadyFrame | { readonly kind: 'waiting'; readonly mode: WaterCausticsMode };

export interface WaterGerstnerCausticsOptions {
  readonly identity?: string;
  readonly field?: WaterCausticsField;
}

/** Gerstner adapter for the shared Water optical field. The scene selects its Body and sun. */
export function createWaterGerstnerCausticsFeature(options: WaterGerstnerCausticsOptions = {}) {
  const identity = options.identity ?? 'water-caustics';
  const fieldDescription = options.field ?? DEFAULT_WATER_CAUSTICS_FIELD;
  let input:
    | {
        assets: AssetRegistry;
        material: AssetHandle<'material'>;
        body: (context: RenderFeatureExtractContext) => WaterBodySnapshot | undefined;
        mode: () => WaterCausticsMode;
        sunActive: () => boolean;
      }
    | undefined;
  let submissions = 0;
  let lastSubmitted: { submission: number; mode: WaterCausticsMode; bodyKey: string } | undefined;
  const feature: RenderFeature<Frame | undefined> = {
    identity,
    placement: 'environment',
    extract(context) {
      if (input === undefined) return ok(undefined);
      const mode = input.mode();
      const waiting: Result<Frame, RenderError> = ok({ kind: 'waiting', mode });
      const body = context.materialContext === undefined ? undefined : input.body(context);
      if (body === undefined || context.materialContext === undefined) return waiting;
      // Wait for Water geometry receipts before requesting the branch; emit a cleared field meanwhile.
      const water = context.world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE);
      const boundZone = body.binding.kind === 'bound' ? body.binding : undefined;
      const admitted =
        boundZone !== undefined &&
        water.snapshot(body.guid)?.sceneGeneration === body.sceneGeneration &&
        context.views.some((view) => {
          const mv = water.zoneMeshView(boundZone.zoneGuid, view.identity);
          return (
            mv === undefined ||
            (mv.current &&
              mv.zoneGeneration === boundZone.zoneGeneration &&
              mv.sourceGenerations[body.guid] === body.sceneGeneration)
          );
        });
      if (!admitted) return waiting;
      const source = waterGerstnerSurfaceSource(context.world.identity, body);
      const projection = source.ok
        ? input.assets.getMaterialProjection(input.material).unwrap()
        : undefined;
      if (!source.ok || projection === undefined) return waiting;
      const selected = selectMaterialPassProgram(projection, 'Forward', context.materialContext);
      return ok({
        kind: 'ready',
        sunActive: input.sunActive(),
        mode,
        source: source.value,
        shader: selected.specializationKey,
        material: Number(input.material),
      });
    },
    assetDependencies: (frame) => (frame?.kind === 'ready' ? [frame.material] : []),
    plan(frame, context) {
      if (frame === undefined) return ok({ work: [] });
      const contract =
        frame.kind === 'ready' ? context.materialShaderBindingContract?.(frame.shader) : undefined;
      const canProduce =
        frame.kind === 'ready' && frame.mode !== 'off' && frame.sunActive && contract !== undefined;
      const field = waterCausticsFieldResource(fieldDescription);
      const work: RenderFeatureWork[] = [];
      for (const view of context.views) {
        if (!view.render) continue;
        if (!canProduce) {
          work.push({
            scope: { view: view.identity },
            resources: [field],
            passes: [
              waterCausticsFieldPass({
                field: fieldDescription,
                name: `${identity}-neutral-field`,
                program: 'field-program',
                bindings: [],
                mode: 'off',
              }),
            ],
          });
          continue;
        }
        const bindings = waterGerstnerSurfaceBindings({
          name: 'wave-frame',
          program: 'field-program',
          viewIdentity: view.identity,
          source: frame.source,
          contract,
        });
        if (!bindings.ok) return bindings;
        work.push({
          scope: { view: view.identity },
          resources: [
            field,
            {
              kind: 'graphics-program',
              name: 'field-program',
              program: {
                shader: frame.shader,
                vertexLayout: 'none',
                colorFormats: ['rgba16float'],
                preparePipelines: true,
                renderState: {
                  cullMode: 'none',
                  depthWriteEnabled: false,
                  blend: WATER_CAUSTICS_ADDITIVE_BLEND,
                },
              },
            },
            {
              kind: 'graphics-bindings',
              name: 'field-material',
              program: 'field-program',
              values: { group: 1, material: { world: 0, handle: frame.material } },
            },
            bindings.value,
          ],
          passes: [
            waterCausticsFieldPass({
              field: fieldDescription,
              name: `${identity}-forward-field`,
              program: 'field-program',
              bindings: ['field-material', 'wave-frame'],
              mode: frame.mode,
            }),
          ],
        });
      }
      return ok({ work });
    },
    onFrameSubmitted(frame, submission) {
      if (frame?.kind === 'ready' && submission !== undefined)
        lastSubmitted = {
          submission: ++submissions,
          mode: frame.mode,
          bodyKey: frame.source.bodyKey,
        };
    },
  };
  return {
    feature,
    configure(value: NonNullable<typeof input>) {
      input = value;
    },
    readState: () => ({
      lastSubmitted,
      field: fieldDescription.name,
      size: fieldDescription.resolution,
      sourceCells: fieldDescription.sourceGrid * fieldDescription.sourceGrid,
    }),
  };
}

const RECEIVER_DEFAULTS = new Uint8Array(80);

export interface WaterCausticsReceiverOptions {
  readonly producerIdentity: string;
  readonly field: string;
  /** Composed shader bytes supplied by the ordinary material/shader build pipeline. */
  readonly shaders: { readonly composite: string; readonly copy: string };
  readonly identity?: string;
}

/** Deferred opaque receivers, before water/transparent media, with optional TAA reactivity. */
export function createWaterCausticsReceiverFeature(options: WaterCausticsReceiverOptions) {
  const identity = options.identity ?? `${options.producerIdentity}-receivers`;
  const source = `${options.producerIdentity}-composite`;
  const copy = `${options.producerIdentity}-copy`;
  let parameters: (() => WaterCausticsReceiverSettings | undefined) | undefined;
  let submitted: readonly number[] | undefined;
  const feature: RenderFeature<readonly number[] | undefined> = {
    identity,
    placement: 'before-medium',
    extract() {
      const settings = parameters?.();
      if (settings === undefined) return ok(undefined);
      const values = waterCausticsReceiverValues(settings);
      const changed =
        submitted === undefined ||
        values.some((value, index) => index !== 13 && value !== submitted?.[index]);
      return ok([
        ...values,
        submitted?.[13] ?? values[13] ?? 0,
        Number(submitted === undefined || values[13] !== submitted[13]),
        Number(changed),
        0,
      ]);
    },
    plan(frame, context) {
      if (frame === undefined) return ok({ work: [] });
      const frameParams = new Uint8Array(new Float32Array(frame).buffer);
      const work: RenderFeatureWork[] = [];
      for (const view of context.views) {
        const color = view.render
          ? view.targets.find((target) => target.kind === 'color')
          : undefined;
        if (color === undefined || color.sampleCount !== 1) continue;
        const temporal = view.targets.find((target) => target.name === 'temporal-reactivity');
        const normal = view.sceneData.require(SCENE_DATA_STANDARD_GBUFFER_NORMAL_V2_SCHEMA);
        const depth = view.sceneData.require(SCENE_DATA_STANDARD_SURFACE_DEPTH_V1_SCHEMA);
        const field: RenderFeatureTextureReference = {
          kind: 'feature-texture',
          featureIdentity: options.producerIdentity,
          name: options.field,
          viewIdentity: view.identity,
          format: 'rgba16float',
          sampleCount: 1,
        };
        work.push({
          scope: { view: view.identity },
          placement: 'before-medium',
          resources: [
            {
              kind: 'graph-texture',
              name: 'caustics-lit-opaque',
              allocationKey: 'caustics-lit-opaque',
              descriptor: {
                format: color.format,
                sampleCount: 1,
                size: {
                  width: view.frame.width ?? 1,
                  height: view.frame.height ?? 1,
                  depthOrArrayLayers: 1,
                },
              },
            },
            {
              kind: 'fullscreen-program',
              name: source,
              source: options.shaders.composite,
              fragmentEntryPoint: temporal === undefined ? 'fs_main' : 'fs_temporal',
              usesView: true,
              reads: [
                'input',
                { key: 'depth', sampleType: 'depth' },
                { key: 'normal', sampleType: 'uint' },
                'field',
              ],
              params: { byteSize: 80, defaultValue: RECEIVER_DEFAULTS },
              frameParams,
            },
            {
              kind: 'fullscreen-program',
              name: copy,
              source: options.shaders.copy,
              reads: ['input'],
            },
            ...[source, copy].map((name) => ({
              kind: 'graphics-program' as const,
              name: `${name}.pipeline`,
              program: {
                shader: name,
                vertexLayout: 'none',
                colorFormats:
                  name === source && temporal !== undefined
                    ? [color.format, temporal.format]
                    : [color.format],
                sampleCount: 1 as const,
                ...(name === source && temporal !== undefined
                  ? {
                      renderState: {
                        outputs: [
                          { name: 'color', format: color.format },
                          WATER_CAUSTICS_REACTIVITY_OUTPUT,
                        ],
                      },
                    }
                  : {}),
              },
            })),
            {
              kind: 'graphics-bindings',
              name: 'receiver.view',
              program: `${source}.pipeline`,
              values: { group: 0, view: true },
            },
            {
              kind: 'graphics-bindings',
              name: 'receiver.inputs',
              program: `${source}.pipeline`,
              logicalTargets: { input: color.name },
              values: {
                group: 1,
                fullscreen: true,
                shader: source,
                input: color.name,
                depth,
                additionalTextures: [normal, field],
              },
            },
            {
              kind: 'graphics-bindings',
              name: 'copy.empty',
              program: `${copy}.pipeline`,
              logicalTargets: { input: 'caustics-lit-opaque' },
              values: { group: 0, fullscreen: true, shader: copy },
            },
            {
              kind: 'graphics-bindings',
              name: 'copy.inputs',
              program: `${copy}.pipeline`,
              logicalTargets: { input: 'caustics-lit-opaque' },
              values: { group: 1, fullscreen: true, shader: copy },
            },
          ],
          passes: [
            {
              kind: 'raster',
              name: `${options.producerIdentity}-receive`,
              colorAttachments: [
                { target: 'caustics-lit-opaque', loadOp: 'clear', storeOp: 'store' },
                ...(temporal === undefined
                  ? []
                  : [
                      { target: temporal.name, loadOp: 'load' as const, storeOp: 'store' as const },
                    ]),
              ],
              sampledTargets: [color.name, depth, normal, field],
              draws: [
                proceduralDraw(`${source}.pipeline`, ['receiver.view', 'receiver.inputs'], 3),
              ],
            },
            {
              kind: 'raster',
              name: `${options.producerIdentity}-compose`,
              colorAttachments: [{ target: color.name, loadOp: 'load', storeOp: 'store' }],
              sampledTargets: ['caustics-lit-opaque'],
              draws: [proceduralDraw(`${copy}.pipeline`, ['copy.empty', 'copy.inputs'], 3)],
            },
          ],
        });
      }
      return ok({ work });
    },
    onFrameSubmitted(frame, submission) {
      if (submission !== undefined) submitted = frame;
    },
  };
  return {
    feature,
    readParameters: () => parameters?.(),
    configure(value: NonNullable<typeof parameters>) {
      parameters = value;
    },
  };
}
