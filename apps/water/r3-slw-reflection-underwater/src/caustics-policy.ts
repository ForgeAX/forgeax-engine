import type { RenderFeature } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';

// Authored demo policy. Runtime Engine modules select no light or receiver.
export const CAUSTICS_SUN_DIRECTION = [-0.45, -0.8, -0.3] as const;
export const CAUSTICS_SUN_INTENSITY = 2.6;
export const CAUSTICS_GRID = 192;
export const CAUSTICS_PLANE_Y = -4.5;

export interface WaterCausticsField {
  readonly name: string;
  readonly resolution: number;
  readonly sourceGrid: number;
  readonly encoding: 'light-scaled-irradiance' | 'relative-irradiance';
}

export type WaterCausticsMode = 'off' | 'gerstner' | 'texture' | 'dynamic';

export const CAUSTICS_FIELD: WaterCausticsField = {
  name: 'water-r3-caustics-field',
  resolution: 512,
  sourceGrid: CAUSTICS_GRID,
  encoding: 'light-scaled-irradiance',
};

export const CAUSTICS_REACTIVITY_OUTPUT = {
  name: 'reactivity' as const,
  format: 'rgba16float' as const,
  writeMask: 0x8,
  blend: {
    color: { operation: 'add' as const, srcFactor: 'zero' as const, dstFactor: 'one' as const },
    alpha: { operation: 'max' as const, srcFactor: 'one' as const, dstFactor: 'one' as const },
  },
} as const;

export const WATER_CAUSTICS_ADDITIVE_BLEND = {
  color: { srcFactor: 'one' as const, dstFactor: 'one' as const, operation: 'add' as const },
  alpha: { srcFactor: 'one' as const, dstFactor: 'one' as const, operation: 'add' as const },
} as const;

export function waterCausticsFieldResource(field: WaterCausticsField) {
  return {
    kind: 'graph-texture' as const,
    name: field.name,
    allocationKey: field.name,
    descriptor: {
      format: 'rgba16float' as const,
      size: {
        width: field.resolution,
        height: field.resolution,
        depthOrArrayLayers: 1,
      },
    },
  };
}

export function waterCausticsFieldPass(options: {
  readonly field: WaterCausticsField;
  readonly name: string;
  readonly program: string;
  readonly bindings: readonly string[];
}) {
  const vertexCount = options.field.sourceGrid * options.field.sourceGrid * 6;
  return {
    kind: 'raster' as const,
    name: options.name,
    colorAttachments: [
      {
        target: options.field.name,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearColor: [0, 0, 0, 0] as const,
      },
    ],
    draws: [
      {
        program: options.program,
        bindings: [...options.bindings],
        vertexLayout: 'none' as const,
        vertexData: [],
        draw: { kind: 'draw' as const, vertexCount, instanceCount: 1 },
      },
    ],
  };
}

export function createWaterGerstnerCausticsFeature(options: {
  readonly identity: string;
  readonly field: WaterCausticsField;
}) {
  let configured: {
    readonly body?: (ctx: { readonly world: import('@forgeax/engine/ecs').World }) => unknown;
    readonly mode?: () => WaterCausticsMode;
    readonly sunActive?: () => boolean;
  } = {};
  const feature: RenderFeature<undefined> = {
    identity: options.identity,
    placement: 'before-medium',
    extract: () => ok(undefined),
    plan: () => ok({ work: [] }),
  };
  return {
    feature,
    configure(next: typeof configured & Record<string, unknown>) {
      configured = next;
    },
    readState: () => ({
      producerIdentity: options.identity,
      field: options.field.name,
      sunActive: configured.sunActive?.() ?? false,
    }),
  };
}

export function createWaterCausticsReceiverFeature(options: {
  readonly producerIdentity: string;
  readonly field: string;
  readonly shaders?: Readonly<Record<string, string>>;
}) {
  let getParams: (() => unknown) | undefined;
  const feature: RenderFeature<undefined> = {
    identity: `${options.producerIdentity}-receiver`,
    placement: 'before-medium',
    extract: () => ok(undefined),
    plan: () => ok({ work: [] }),
  };
  return {
    feature,
    configure(fn: () => unknown) {
      getParams = fn;
    },
    readState: () => ({ active: getParams?.() !== undefined }),
  };
}
