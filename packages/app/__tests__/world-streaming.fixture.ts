import {
  defineSystem,
  type EntityHandle,
  FixedTime,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import type { Plugin } from '@forgeax/engine-plugin';
import { RapierPhysicsWorld3D } from '@forgeax/engine-physics-rapier3d';
import { Camera, CameraView, DirectionalLight, perspective } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import {
  StreamingAnchor,
  type WorldPartition,
  type WorldStreamingStatus,
  worldStreamingPlugin,
} from '../src/index';
import { LEVEL_STREAMING_SOURCE_COMPONENTS } from '../src/levels/source-preflight';

export interface WorldStreamingFixtureInput {
  readonly cellGuids: readonly string[];
  readonly cellOrigins: readonly (readonly number[])[];
  /** Content budget of the detail layer, in bytes. */
  readonly detailContentByteBudget: number;
  /** Retire a cell's unused cached assets when it unloads. */
  readonly releaseCache?: boolean;
}

export const STREAMING_CELL_IDS = ['detail-0', 'detail-1', 'proxy', 'far'] as const;

export interface StreamingProbeStatus {
  readonly tick: number;
  readonly updates: number;
  readonly streaming: WorldStreamingStatus;
  readonly cells: Record<
    string,
    {
      requested: string;
      goal: string;
      phase?: string;
      current?: boolean;
      renderAccepted?: boolean;
      busy: boolean;
      contentBytes: number;
      evicted: boolean;
      failure?: string;
    }
  >;
  /** Whether a downward physics ray finds the cell's static collision. */
  readonly hits: Record<string, boolean>;
  /** Updates since the last `cover` request in which neither representation was fully shown. */
  readonly holes: number;
  /** Updates in which the proxy and a detail cell were both in their active phase. */
  readonly overlaps: number;
  readonly error?: string;
}

/** The partition every execution tier streams: one proxy replaced by two detail cells, one far cell. */
export function streamingFixturePartition(input: WorldStreamingFixtureInput): WorldPartition {
  const bounds = (index: number, min: readonly number[], max: readonly number[]) => {
    const origin = input.cellOrigins[index] as readonly number[];
    return {
      min: [origin[0]! + min[0]!, origin[1]! + min[1]!, origin[2]! + min[2]!] as const,
      max: [origin[0]! + max[0]!, origin[1]! + max[1]!, origin[2]! + max[2]!] as const,
    };
  };
  const box = [[-1, -1, -1], [2, 2, 1]] as const;
  return {
    layers: [
      {
        name: 'detail',
        activeRadius: 20,
        preparedRadius: 40,
        hysteresis: 5,
        contentByteBudget: input.detailContentByteBudget,
      },
      { name: 'proxy', activeRadius: 150, preparedRadius: 220 },
    ],
    cells: [
      { id: 'detail-0', scene: input.cellGuids[0] as string, bounds: bounds(0, ...box), replaces: 'proxy' },
      { id: 'detail-1', scene: input.cellGuids[1] as string, bounds: bounds(1, ...box), replaces: 'proxy' },
      { id: 'proxy', scene: input.cellGuids[2] as string, bounds: bounds(2, [-3, -1, -1], [4, 2, 4]), layer: 'proxy' },
      { id: 'far', scene: input.cellGuids[3] as string, bounds: bounds(3, ...box) },
    ],
  };
}

function describe(cause: unknown): string {
  return cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
}

/**
 * Source-realm probe. It moves one `StreamingAnchor` on request and reports what the streaming
 * owner, the Levels and Physics observe. The same plugin list runs in every execution tier.
 */
export function worldStreamingFixturePlugins(
  input: WorldStreamingFixtureInput,
  port: MessagePort | 'bootstrap',
): Plugin[] {
  const probe: Plugin = {
    name: 'world-streaming-probe',
    inject: [
      'world',
      'physics',
      'worldStreaming',
      ...(port === 'bootstrap' ? (['executionBootstrapHost'] as const) : []),
    ],
    apply(ctx) {
      const world: World = ctx.world;
      const physics = ctx.physics;
      const streaming = ctx.worldStreaming;
      const channel = port === 'bootstrap' ? ctx.executionBootstrapHost.port : port;
      if (channel === undefined) throw Error('Missing world streaming probe port');
      if (!(physics instanceof RapierPhysicsWorld3D))
        throw Error('Missing Rapier3D for the streaming fixture');
      for (const component of LEVEL_STREAMING_SOURCE_COMPONENTS)
        if (world.components.resolve(component.name) === undefined)
          world.components.register(component).unwrap();
      const camera = world.spawn(
        {
          component: Transform,
          data: { pos: [1.5, 2.5, 9], quat: [-Math.sin(0.1), 0, 0, Math.cos(0.1)] },
        },
        {
          component: Camera,
          // A dark clear color: the lit cells must stand out from an empty view.
          data: { ...perspective({ fov: 1, aspect: 1 }), clearColor: [0.02, 0.03, 0.08, 1] },
        },
      ).unwrap();
      world.spawn({
        component: DirectionalLight,
        data: { castShadow: false, intensity: 10000, direction: [-0.4, -1, -0.5] },
      }).unwrap();
      const anchor = world.spawn({ component: Transform, data: { pos: [-1000, 0, 0] } }).unwrap();
      let anchored = false;
      let covered = false;
      let holes = 0;
      let overlaps = 0;
      let updates = 0;
      // A second camera view on request: a Level prepared for one view layout and selected under
      // another is refused by the renderer as obsolete.
      let second: EntityHandle | undefined;
      const setSecondView = (present: boolean) => {
        if (present === (second !== undefined)) return;
        if (second !== undefined) {
          world.despawn(second).unwrap();
          world.removeComponent(camera, CameraView).unwrap();
          second = undefined;
          return;
        }
        world
          .addComponent(camera, { component: CameraView, data: { viewport: [0, 0, 0.5, 1] } })
          .unwrap();
        second = world
          .spawn(
            { component: Transform, data: { pos: [1.5, 2.5, 9] } },
            { component: Camera, data: perspective({ fov: 1, aspect: 1 }) },
            { component: CameraView, data: { viewport: [0.5, 0, 0.5, 1], order: 1 } },
          )
          .unwrap();
      };
      // The participation phase itself: a Level is not `current` while its exchange is pending,
      // yet it keeps participating as before until the boundary commits both sides.
      const phase = (id: string) => streaming.cell(id)?.level?.phase;
      const sample = defineSystem({
        name: 'world-streaming-probe-sample',
        queries: [],
        fn: () => {
          updates++;
          const proxy = phase('proxy') === 'active';
          const detail0 = phase('detail-0') === 'active';
          const detail1 = phase('detail-1') === 'active';
          if (proxy && (detail0 || detail1)) overlaps++;
          if (covered && !proxy && !(detail0 && detail1)) holes++;
        },
      });
      world.addSystem(Update, sample).unwrap();
      const status = (): StreamingProbeStatus => ({
        tick: world.getResource(FixedTime).tick,
        updates,
        streaming: streaming.inspect(),
        cells: Object.fromEntries(
          STREAMING_CELL_IDS.map((id) => {
            const cell = streaming.cell(id);
            return [
              id,
              {
                requested: cell?.requested ?? 'missing',
                goal: cell?.goal ?? 'missing',
                busy: cell?.busy ?? false,
                contentBytes: cell?.contentBytes ?? 0,
                evicted: cell?.evicted ?? false,
                ...(cell?.level === undefined
                  ? {}
                  : {
                      phase: cell.level.phase,
                      current: cell.level.current,
                      renderAccepted: cell.level.renderAccepted,
                    }),
                ...(cell?.failure === undefined ? {} : { failure: describe(cell.failure) }),
              },
            ];
          }),
        ),
        hits: Object.fromEntries(
          STREAMING_CELL_IDS.map((id, index) => {
            const origin = input.cellOrigins[index] as readonly number[];
            const hit = physics.raycast(
              vec3.create(origin[0], 5, origin[2]),
              vec3.create(0, -1, 0),
              10,
            );
            return [id, hit !== undefined && hit !== null];
          }),
        ),
        holes,
        overlaps,
      });
      const receive = ({ data }: MessageEvent<{ id: number; kind: string; x?: number }>) => {
        try {
          if (data.kind === 'anchor') {
            world.set(anchor, Transform, { pos: [data.x ?? 0, 0, 0] }).unwrap();
            if (!anchored) {
              world.addComponent(anchor, { component: StreamingAnchor, data: {} }).unwrap();
              anchored = true;
            }
          } else if (data.kind === 'release-anchor' && anchored) {
            world.removeComponent(anchor, StreamingAnchor).unwrap();
            anchored = false;
          } else if (data.kind === 'second-view') {
            setSecondView(data.x === 1);
          } else if (data.kind === 'cover') {
            covered = true;
            holes = 0;
          } else if (data.kind === 'uncover') {
            covered = false;
          }
          channel.postMessage({ id: data.id, ...status() });
        } catch (cause) {
          channel.postMessage({ id: data.id, error: describe(cause) });
        }
      };
      channel.addEventListener('message', receive);
      channel.start();
      return () => {
        channel.removeEventListener('message', receive);
        world.removeSystem(Update, sample).unwrap();
      };
    },
  };
  return [
    worldStreamingPlugin({
      partition: streamingFixturePartition(input),
      releaseCache: input.releaseCache === true,
    }),
    probe,
  ];
}
