import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type AssetHandle, err, ok, type Result, type WorldAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { AppLevelCandidate } from '../levels/app-level-owner';
import { LevelCandidateError, type LevelCandidateStatus } from '../levels/candidate';
import { AppLevelService, type LevelExchangeMembers } from '../levels/level-service';
import { distanceToBounds, type WorldBounds, WorldIndex } from '../streaming/world-index';
import { createWorldStreaming, type WorldStreaming } from '../streaming/world-streaming';

function sceneGuid(n: number): string {
  return `019ea55c-c729-7e26-819f-${n.toString(16).padStart(12, '0')}`;
}

function box(x: number, z: number, size: number): WorldBounds {
  return { min: [x, 0, z], max: [x + size, 50, z + size] };
}

interface WorldCell {
  readonly id: string;
  readonly scene: string;
  readonly bounds: WorldBounds;
  readonly layer?: string;
  readonly replaces?: string;
  /** GUID of the cell's object Scene. */
  readonly objects?: string;
}

interface WorldPartition {
  readonly layers: readonly {
    readonly name: string;
    readonly activeRadius: number;
    readonly preparedRadius: number;
    readonly hysteresis?: number;
  }[];
  readonly cells: readonly WorldCell[];
}

function assetGuid(n: number): string {
  return `019ea55c-c729-7e26-a000-${n.toString(16).padStart(12, '0')}`;
}

/**
 * The cooked form of a test world. Every cell holds one asset of its own that weighs 100 bytes;
 * with `shared`, every cell also holds one common asset of that weight.
 */
function manifest(partition: WorldPartition, shared?: number): WorldAsset {
  const own = partition.cells.map((_, index) => ({ guid: assetGuid(index + 1), bytes: 100 }));
  return {
    kind: 'world',
    version: 1,
    cellSize: 100,
    layers: partition.layers.map((layer) => ({ hysteresis: 0, ...layer })),
    cells: partition.cells.map((cell, index) => ({
      id: cell.id,
      scene: cell.scene,
      ...(cell.objects === undefined ? {} : { objects: cell.objects }),
      bounds: [...cell.bounds.min, ...cell.bounds.max],
      layer: Math.max(
        0,
        partition.layers.findIndex((layer) => layer.name === cell.layer),
      ),
      ...(cell.replaces === undefined
        ? {}
        : { replaces: partition.cells.findIndex((other) => other.id === cell.replaces) }),
      assets: shared === undefined ? [index] : [index, own.length],
      entities: 1,
    })),
    assets: shared === undefined ? own : [...own, { guid: assetGuid(0xffff), bytes: shared }],
  };
}

interface FakeCandidate {
  readonly scene: string;
  readonly level: AppLevelCandidate;
  status: LevelCandidateStatus;
  report(phase: LevelCandidateStatus['phase']): void;
}

/** The real Level service over scripted candidates; `pump` completes queued transitions. */
function world(
  options: {
    /** `false`: the service has no exchange. */
    exchange?: boolean;
    /** Exchanges the boundary refuses before it accepts one. */
    refusals?: number;
    /** Scenes whose load fails while they are listed; a test may empty it. */
    failScenes?: string[];
  } = {},
) {
  const sceneOfHandle = new Map<number, string>();
  const candidates = new Map<string, FakeCandidate>();
  const byLevel = new Map<AppLevelCandidate, FakeCandidate>();
  const queue: (() => void)[] = [];
  const log: string[] = [];
  const priorities = new Map<string, number>();
  let refusals = options.refusals ?? 0;
  let clock = 0;
  let nextHandle = 1;
  let loading = 0;
  let maxLoading = 0;
  const loadOrder: string[] = [];
  const assets = {
    load: (scene: string) => {
      loadOrder.push(scene);
      if (options.failScenes?.includes(scene)) {
        return Promise.resolve(err(new Error(`missing ${scene}`)));
      }
      const handle = nextHandle++;
      sceneOfHandle.set(handle, scene);
      return Promise.resolve(ok(handle as AssetHandle<'scene'>));
    },
    release: () => ok(undefined),
  } as unknown as AssetRegistry;

  const service = new AppLevelService(
    assets,
    (handle, observe) => {
      const scene = sceneOfHandle.get(handle) as string;
      const fake: FakeCandidate = {
        scene,
        status: {
          phase: 'capture-begin',
          current: false,
          reusableSource: false,
          members: 0,
          contentBytes: 0,
          needsStop: false,
          render: undefined,
          failure: undefined,
          cleanupFailure: undefined,
        },
        level: undefined as unknown as AppLevelCandidate,
        report(phase) {
          fake.status = { ...fake.status, phase, current: true };
          log.push(`${scene}:${phase}`);
          observe(ok(fake.status));
        },
      };
      let wanted: string | undefined;
      loading++;
      maxLoading = Math.max(maxLoading, loading);
      let counted = true;
      const level: AppLevelCandidate = {
        members: [],
        get phase() {
          return fake.status.phase;
        },
        target: (target) => {
          if (wanted === target) return ok(undefined);
          wanted = target;
          queue.push(() => {
            if (wanted !== target) return;
            if (counted && target !== 'active') {
              counted = false;
              loading--;
            }
            if (target === 'unloaded') {
              candidates.delete(scene);
              fake.report('retired');
            } else {
              fake.report(target);
            }
          });
          return ok(undefined);
        },
        prioritize: (priority) => {
          priorities.set(scene, priority);
        },
        inspect: () => fake.status,
      };
      (fake as { level: AppLevelCandidate }).level = level;
      candidates.set(scene, fake);
      byLevel.set(level, fake);
      return ok(level);
    },
    options.exchange === false
      ? undefined
      : (members: LevelExchangeMembers) => {
          let settle!: (result: Result<void, LevelCandidateError>) => void;
          const done = new Promise<Result<void, LevelCandidateError>>((resolve) => {
            settle = resolve;
          });
          queue.push(() => {
            if (refusals > 0) {
              refusals--;
              log.push('exchange:refused');
              settle(
                err(new LevelCandidateError({ reason: 'render-unavailable', phase: 'prepared' })),
              );
              return;
            }
            // One boundary: every member changes visibility together.
            for (const { candidate, active } of members) {
              const fake = byLevel.get(candidate) as FakeCandidate;
              fake.status = { ...fake.status, phase: active ? 'active' : 'prepared' };
            }
            log.push(
              `exchange:${members.map((m) => `${m.active ? '+' : '-'}${(byLevel.get(m.candidate) as FakeCandidate).scene.slice(-2)}`).join(',')}`,
            );
            settle(ok(undefined));
          });
          return ok(done);
        },
  );

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    service,
    log,
    loadOrder,
    priorities,
    now: () => clock,
    advance(ms: number): void {
      clock += ms;
    },
    get maxLoading() {
      return maxLoading;
    },
    visible(): string[] {
      return [...candidates.values()]
        .filter((c) => c.status.phase === 'active')
        .map((c) => c.scene)
        .sort();
    },
    /** Completes at most `limit` queued transitions. */
    async pump(limit = Number.POSITIVE_INFINITY): Promise<void> {
      await flush();
      for (let n = 0; n < limit && queue.length > 0; n++) {
        (queue.shift() as () => void)();
        await flush();
      }
    },
  };
}

async function run(
  w: ReturnType<typeof world>,
  streaming: WorldStreaming,
  anchors: readonly number[],
  frames: number,
  each?: () => void,
): Promise<void> {
  for (let frame = 0; frame < frames; frame++) {
    streaming.update(anchors);
    await w.pump(1);
    each?.();
  }
}

function gridPartition(): WorldPartition {
  const cells: WorldCell[] = [];
  for (let x = 0; x < 5; x++) {
    for (let z = 0; z < 5; z++) {
      cells.push({
        id: `c${x}${z}`,
        scene: sceneGuid(x * 5 + z + 1),
        bounds: box(x * 100, z * 100, 100),
      });
    }
  }
  return {
    layers: [{ name: 'near', activeRadius: 60, preparedRadius: 160, hysteresis: 30 }],
    cells,
  };
}

describe('WorldIndex', () => {
  it('returns every cell within the radius across very different cell sizes', () => {
    let seed = 12345;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const bounds: WorldBounds[] = [];
    for (let i = 0; i < 600; i++) {
      const size = i % 50 === 0 ? 4000 : i % 7 === 0 ? 512 : 64;
      const x = rand() * 8000 - 4000;
      const y = rand() * 200;
      const z = rand() * 8000 - 4000;
      bounds.push({ min: [x, y, z], max: [x + size, y + size / 4, z + size] });
    }
    bounds.push({ min: [1e9, 0, 1e9], max: [1e9 + 10, 10, 1e9 + 10] });
    const index = new WorldIndex(bounds);
    for (let q = 0; q < 100; q++) {
      const point = [rand() * 9000 - 4500, rand() * 300, rand() * 9000 - 4500] as const;
      const radius = rand() * 900;
      const visited = new Set<number>();
      let repeats = 0;
      index.query(point, radius, (item) => {
        if (visited.has(item)) repeats++;
        visited.add(item);
      });
      expect(repeats).toBe(0);
      bounds.forEach((b, item) => {
        if (distanceToBounds(point, b) <= radius) expect(visited.has(item)).toBe(true);
      });
    }
    const local = new Set<number>();
    index.query([0, 0, 0], 100, (item) => local.add(item));
    expect(local.size).toBeLessThan(bounds.length / 2);
  });
});

describe('createWorldStreaming validation', () => {
  const levels = world().service;
  const valid = manifest({
    layers: [{ name: 'near', activeRadius: 10, preparedRadius: 20 }],
    cells: [{ id: 'a', scene: sceneGuid(1), bounds: box(0, 0, 10) }],
  });

  it('rejects a world the cook did not write and names the member', () => {
    const cell = valid.cells[0] as WorldAsset['cells'][number];
    const created = createWorldStreaming({
      levels,
      world: { ...valid, cells: [{ ...cell, layer: 3 }] },
    });
    expect(created).toMatchObject({
      ok: false,
      error: {
        code: 'world-streaming-invalid-world',
        detail: { subject: '$.cells[0].layer: an index into layers' },
      },
    });
  });

  it.each([
    ['maxPreparing', { maxPreparing: 0 }],
    ['maxActivationsPerUpdate', { maxActivationsPerUpdate: 0 }],
    ['contentByteBudget', { contentByteBudget: 0 }],
    ['contentByteBudget', { contentByteBudget: -1 }],
    ['contentByteBudget', { contentByteBudget: Number.NaN }],
    ['contentByteBudget', { contentByteBudget: Number.POSITIVE_INFINITY }],
  ] as const)('rejects a %s that is not above zero', (subject, options) => {
    expect(createWorldStreaming({ levels, world: valid, ...options })).toMatchObject({
      ok: false,
      error: { code: 'world-streaming-invalid-budget', detail: { subject } },
    });
  });
});

describe('WorldStreaming scheduling', () => {
  it('prepares nearest cells first within the budget and settles each ring', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(gridPartition()),
      maxPreparing: 2,
    }).unwrap();
    const anchor = [250, 10, 250];
    await run(w, streaming, anchor, 80);

    // Active: the anchor's cell and the four edge neighbours within 60 m. Prepared: within 160 m.
    expect(streaming.cell('c22')?.level?.phase).toBe('active');
    for (const id of ['c12', 'c32', 'c21', 'c23']) {
      expect(streaming.cell(id)?.level?.phase, id).toBe('active');
    }
    for (const id of ['c11', 'c02', 'c20', 'c13']) {
      expect(streaming.cell(id)?.level?.phase, id).toBe('prepared');
    }
    expect(streaming.cell('c00')?.level).toBeUndefined();
    expect(w.maxLoading).toBeLessThanOrEqual(2);
    expect(w.loadOrder[0]).toBe(sceneGuid(2 * 5 + 2 + 1));
    const status = streaming.inspect();
    expect(status).toMatchObject({ cells: 25, active: 5, preparing: 0, failed: 0 });
    expect(status.live).toBe(status.active + status.prepared);
    // No far cell was ever loaded.
    expect(w.loadOrder).toHaveLength(status.live);
  });

  it('does not thrash while an anchor oscillates inside the hysteresis band', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(gridPartition()),
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 80);
    const settled = w.log.length;
    // c12 ends 50 m from x=250; its active radius is 60 and it is held to 90.
    for (let i = 0; i < 40; i++) {
      await run(w, streaming, [i % 2 === 0 ? 275 : 250, 10, 250], 1);
    }
    expect(streaming.cell('c12')?.level?.phase).toBe('active');
    expect(w.log.slice(settled).filter((e) => e.includes(sceneGuid(1 * 5 + 2 + 1)))).toEqual([]);
    // Past the band it hides, and returns once inside the radius again.
    await run(w, streaming, [295, 10, 250], 20);
    expect(streaming.cell('c12')?.level?.phase).toBe('prepared');
    await run(w, streaming, [250, 10, 250], 20);
    expect(streaming.cell('c12')?.level?.phase).toBe('active');
  });

  it('unloads cells an anchor leaves behind and everything when no anchor remains', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(gridPartition()),
    }).unwrap();
    await run(w, streaming, [50, 10, 50], 80);
    expect(streaming.cell('c00')?.level?.phase).toBe('active');
    await run(w, streaming, [450, 10, 450], 120);
    expect(streaming.cell('c00')?.level?.phase).toBe('unloaded');
    expect(streaming.cell('c44')?.level?.phase).toBe('active');
    // Two anchors hold two regions at once.
    await run(w, streaming, [450, 10, 450, 50, 10, 50], 120);
    expect(streaming.cell('c00')?.level?.phase).toBe('active');
    expect(streaming.cell('c44')?.level?.phase).toBe('active');
    await run(w, streaming, [], 120);
    expect(streaming.inspect()).toMatchObject({ live: 0, active: 0, prepared: 0 });
    expect(w.visible()).toEqual([]);
  });

  it('tries a failed cell again, later each time, without blocking its neighbours', async () => {
    const failing = sceneGuid(2 * 5 + 2 + 1);
    const failScenes = [failing];
    const w = world({ failScenes });
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(gridPartition()),
      now: w.now,
    }).unwrap();
    const attempts = () => w.loadOrder.filter((s) => s === failing).length;
    await run(w, streaming, [250, 10, 250], 80);
    expect(streaming.cell('c22')).toMatchObject({
      failure: { code: 'level-load-failed' },
      attempts: 1,
    });
    expect(streaming.cell('c12')?.level?.phase).toBe('active');
    expect(streaming.inspect().failed).toBe(1);
    // No time has passed: however many updates run, the cell is not asked again.
    expect(attempts()).toBe(1);

    // The delays double: 0.5 s, then 1 s, then 2 s.
    for (const [wait, expected] of [
      [499, 1],
      [1, 2],
      [999, 2],
      [1, 3],
      [1999, 3],
      [1, 4],
    ] as const) {
      w.advance(wait);
      await run(w, streaming, [250, 10, 250], 12);
      expect(attempts()).toBe(expected);
    }
    expect(streaming.cell('c22')?.attempts).toBe(4);

    // The content is repaired: the next attempt succeeds and the cell is like any other.
    failScenes.length = 0;
    w.advance(4000);
    await run(w, streaming, [250, 10, 250], 30);
    expect(streaming.cell('c22')).toMatchObject({ attempts: 0, level: { phase: 'active' } });
    expect(streaming.cell('c22')?.failure).toBeUndefined();
    expect(streaming.inspect().failed).toBe(0);
  });

  it('forgets a failure when the cell leaves range', async () => {
    const failing = sceneGuid(2 * 5 + 2 + 1);
    const w = world({ failScenes: [failing] });
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(gridPartition()),
      now: w.now,
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 80);
    expect(streaming.cell('c22')?.attempts).toBe(1);
    await run(w, streaming, [], 60);
    expect(streaming.cell('c22')?.failure).toBeUndefined();
    expect(streaming.cell('c22')?.attempts).toBe(0);
    expect(streaming.inspect()).toMatchObject({ failed: 0, live: 0 });
  });

  it('orders Level work: cells that must show, then cells leaving, then prepared-only cells', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(gridPartition()),
      maxPreparing: 25,
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 80);
    const rank = (x: number, z: number) => w.priorities.get(sceneGuid(x * 5 + z + 1)) as number;
    // c22 holds the anchor; c12 is active too but farther; c02 is only kept prepared.
    expect(rank(2, 2)).toBe(0);
    expect(rank(1, 2)).toBeGreaterThan(rank(2, 2));
    expect(rank(0, 2)).toBeGreaterThan(rank(1, 2) + 2 ** 32);
    // Move far along +x: c22 leaves. Leaving outranks every prepared-only cell.
    streaming.update([10_000, 10, 250]);
    expect(rank(2, 2)).toBeGreaterThanOrEqual(2 ** 32);
    expect(rank(2, 2)).toBeLessThan(2 * 2 ** 32);
  });
});

function proxyPartition(): WorldPartition {
  return {
    layers: [
      { name: 'detail', activeRadius: 100, preparedRadius: 250, hysteresis: 40 },
      { name: 'proxy', activeRadius: 2000, preparedRadius: 2500, hysteresis: 100 },
    ],
    cells: [
      { id: 'proxy', scene: sceneGuid(100), bounds: box(0, 0, 200), layer: 'proxy' },
      { id: 'd00', scene: sceneGuid(101), bounds: box(0, 0, 100), replaces: 'proxy' },
      { id: 'd01', scene: sceneGuid(102), bounds: box(0, 100, 100), replaces: 'proxy' },
      { id: 'd10', scene: sceneGuid(103), bounds: box(100, 0, 100), replaces: 'proxy' },
      { id: 'd11', scene: sceneGuid(104), bounds: box(100, 100, 100), replaces: 'proxy' },
    ],
  };
}

const PROXY = sceneGuid(100);
const DETAIL = [sceneGuid(101), sceneGuid(102), sceneGuid(103), sceneGuid(104)];

/** Once anything is visible, the region shows exactly the proxy or exactly all detail cells. */
function expectNoGapOrOverlap(visible: readonly string[], seen: { any: boolean }): void {
  if (visible.length === 0) {
    expect(seen.any, 'region went empty after being shown').toBe(false);
    return;
  }
  seen.any = true;
  const proxy = visible.includes(PROXY);
  const detail = DETAIL.filter((s) => visible.includes(s)).length;
  expect(proxy ? detail === 0 : detail === DETAIL.length, `visible: ${visible.join(' ')}`).toBe(
    true,
  );
}

describe('WorldStreaming replacement groups', () => {
  it('replaces a proxy with all detail cells at one boundary, and back', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(proxyPartition()),
      maxPreparing: 1,
    }).unwrap();
    const seen = { any: false };
    const check = () => expectNoGapOrOverlap(w.visible(), seen);

    await run(w, streaming, [1500, 10, 100], 30, check);
    expect(w.visible()).toEqual([PROXY]);
    expect(streaming.cell('d00')?.level).toBeUndefined();

    // Walk in: only one detail cell is inside its own active radius, yet all four are swapped.
    await run(w, streaming, [-50, 10, 50], 80, check);
    expect(w.visible()).toEqual([...DETAIL].sort());
    expect(streaming.cell('proxy')?.level?.phase).toBe('prepared');
    expect(streaming.inspect()).toMatchObject({ exchanges: 1, exchangeRefusals: 0 });
    expect(w.log.filter((e) => e.startsWith('exchange:'))).toEqual([
      'exchange:+65,+66,+67,+68,-64',
    ]);

    // Walk out: the proxy returns in one exchange, then detail unloads.
    await run(w, streaming, [1500, 10, 100], 80, check);
    expect(w.visible()).toEqual([PROXY]);
    expect(streaming.inspect().exchanges).toBe(2);
    expect(streaming.cell('d00')?.level?.phase).toBe('unloaded');
  });

  it('keeps the proxy visible while a detail cell cannot become ready, and swaps once it can', async () => {
    const failScenes = [sceneGuid(103)];
    const w = world({ failScenes });
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(proxyPartition()),
      now: w.now,
    }).unwrap();
    const seen = { any: false };
    const check = () => expectNoGapOrOverlap(w.visible(), seen);
    await run(w, streaming, [1500, 10, 100], 30, check);
    await run(w, streaming, [-50, 10, 50], 80, check);
    expect(w.visible()).toEqual([PROXY]);
    expect(streaming.cell('d10')?.failure?.code).toBe('level-load-failed');
    expect(streaming.inspect().exchanges).toBe(0);
    failScenes.length = 0;
    w.advance(500);
    await run(w, streaming, [-50, 10, 50], 80, check);
    expect(w.visible()).toEqual([...DETAIL].sort());
    expect(streaming.inspect()).toMatchObject({ exchanges: 1, failed: 0 });
  });

  it('keeps the proxy and reports why where the Level service cannot exchange', async () => {
    const w = world({ exchange: false });
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(proxyPartition()),
      now: w.now,
    }).unwrap();
    const seen = { any: false };
    const check = () => expectNoGapOrOverlap(w.visible(), seen);
    await run(w, streaming, [1500, 10, 100], 30, check);
    await run(w, streaming, [-50, 10, 50], 120, check);
    // The picture never shows both sides and never neither: the proxy stays.
    expect(w.visible()).toEqual([PROXY]);
    expect(streaming.inspect()).toMatchObject({ exchanges: 0, exchangeRefusals: 1, failed: 0 });
    expect(streaming.inspect().exchangeFailure).toMatch(/level-participation-failed/);
    // Each further request waits out a longer delay.
    w.advance(500);
    await run(w, streaming, [-50, 10, 50], 20, check);
    expect(streaming.inspect().exchangeRefusals).toBe(2);
    w.advance(999);
    await run(w, streaming, [-50, 10, 50], 20, check);
    expect(streaming.inspect().exchangeRefusals).toBe(2);
  });

  it('asks again after the boundary refuses an exchange, and then completes it', async () => {
    const w = world({ refusals: 2 });
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(proxyPartition()),
      now: w.now,
    }).unwrap();
    const seen = { any: false };
    const check = () => expectNoGapOrOverlap(w.visible(), seen);
    await run(w, streaming, [1500, 10, 100], 30, check);
    expect(w.visible()).toEqual([PROXY]);
    await run(w, streaming, [-50, 10, 50], 160, check);
    expect(w.visible()).toEqual([PROXY]);
    expect(w.log.filter((entry) => entry === 'exchange:refused')).toHaveLength(1);
    expect(streaming.inspect()).toMatchObject({ exchanges: 0, exchangeRefusals: 1, failed: 0 });
    // The cause chain, outermost first.
    expect(streaming.inspect().exchangeFailure).toMatch(
      /level-participation-failed.*<- LevelCandidateError.*render-unavailable/,
    );
    w.advance(500);
    await run(w, streaming, [-50, 10, 50], 20, check);
    expect(w.visible()).toEqual([PROXY]);
    expect(streaming.inspect().exchangeRefusals).toBe(2);
    w.advance(1000);
    await run(w, streaming, [-50, 10, 50], 20, check);
    expect(w.visible()).toEqual([...DETAIL].sort());
    expect(streaming.inspect()).toMatchObject({ exchanges: 1, exchangeRefusals: 2, failed: 0 });
    expect(streaming.inspect().exchangeFailure).toBeUndefined();
    // The way back needs no waiting: the delay belonged to the refused request.
    await run(w, streaming, [1500, 10, 100], 160, check);
    expect(w.visible()).toEqual([PROXY]);
    expect(streaming.inspect()).toMatchObject({ exchanges: 2, exchangeRefusals: 2 });
  });

  it('shows detail directly when the anchor starts inside and no proxy is visible', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(proxyPartition()),
    }).unwrap();
    await run(w, streaming, [50, 10, 50], 80);
    expect(w.visible()).toEqual([...DETAIL].sort());
    expect(streaming.cell('proxy')?.level?.phase).toBe('prepared');
    expect(streaming.inspect().exchanges).toBe(0);
  });

  it('close unloads every live cell', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(proxyPartition()),
    }).unwrap();
    await run(w, streaming, [50, 10, 50], 80);
    const closing = streaming.close();
    await w.pump();
    await closing;
    expect(w.visible()).toEqual([]);
    expect(streaming.inspect().live).toBe(0);
    streaming.update([50, 10, 50]);
    await w.pump();
    expect(streaming.inspect().live).toBe(0);
  });
});

describe('WorldStreaming objects', () => {
  /** Records object placement in the same log as the Level transitions. */
  const host = (log: string[]) => ({
    show: (cell: { id: string }) => log.push(`show:${cell.id}`),
    hide: (cell: { id: string }) => log.push(`hide:${cell.id}`),
  });

  it("places a cell's objects once it is active and removes them before it hides", async () => {
    const w = world();
    const partition = gridPartition();
    const cells = partition.cells.map((cell) =>
      cell.id === 'c22' ? { ...cell, objects: sceneGuid(900) } : cell,
    );
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest({ ...partition, cells }),
      objects: host(w.log),
    }).unwrap();
    const c22 = sceneGuid(13);
    await run(w, streaming, [250, 10, 250], 120);
    const active = w.log.indexOf(`${c22}:active`);
    expect(active).toBeGreaterThanOrEqual(0);
    expect(w.log.indexOf('show:c22')).toBeGreaterThan(active);
    // Every active cell is shown, with objects or not: what an object stands on depends on all.
    expect(w.log.filter((line) => line.startsWith('show:'))).toHaveLength(w.visible().length);
    // Out of active range but still prepared: the objects go before the cell hides.
    await run(w, streaming, [250, 10, 420], 120);
    const hidden = w.log.indexOf(`${c22}:prepared`, active);
    expect(hidden).toBeGreaterThan(active);
    expect(w.log.indexOf('hide:c22')).toBeGreaterThan(w.log.indexOf('show:c22'));
    expect(w.log.indexOf('hide:c22')).toBeLessThan(hidden);
    // Back, then gone with no anchor: shown again, and removed before the cell unloads.
    await run(w, streaming, [250, 10, 250], 120);
    expect(w.log.filter((line) => line === 'show:c22')).toHaveLength(2);
    const before = w.log.length;
    await run(w, streaming, [], 120);
    const tail = w.log.slice(before);
    expect(tail.indexOf('hide:c22')).toBeGreaterThanOrEqual(0);
    expect(tail.indexOf('hide:c22')).toBeLessThan(tail.indexOf(`${c22}:retired`));
  });

  it('removes the objects of detail cells before the proxy takes their place', async () => {
    const w = world();
    const partition = proxyPartition();
    const cells = partition.cells.map((cell, index) =>
      cell.replaces === undefined ? cell : { ...cell, objects: sceneGuid(900 + index) },
    );
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest({ ...partition, cells }),
      objects: host(w.log),
    }).unwrap();
    await run(w, streaming, [1500, 10, 100], 30);
    await run(w, streaming, [-50, 10, 50], 120);
    expect(w.visible()).toEqual([...DETAIL].sort());
    expect(w.log.filter((line) => line.startsWith('show:d')).sort()).toEqual([
      'show:d00',
      'show:d01',
      'show:d10',
      'show:d11',
    ]);
    await run(w, streaming, [1500, 10, 100], 120);
    expect(w.visible()).toEqual([PROXY]);
    const exchange = w.log.lastIndexOf(
      w.log.filter((line) => line.startsWith('exchange:')).at(-1) as string,
    );
    for (const id of ['d00', 'd01', 'd10', 'd11']) {
      const hide = w.log.lastIndexOf(`hide:${id}`);
      expect(hide).toBeGreaterThanOrEqual(0);
      expect(hide).toBeLessThan(exchange);
    }
  });
});

describe('WorldStreaming content budget', () => {
  const budgeted = (contentByteBudget: number, shared?: number) => ({
    world: manifest(gridPartition(), shared),
    contentByteBudget,
  });
  const ids = gridPartition().cells.map((cell) => cell.id);
  const rows = (streaming: WorldStreaming) =>
    ids.map((id) => streaming.cell(id) as NonNullable<ReturnType<WorldStreaming['cell']>>);

  it('keeps the nearest prepared cells inside the budget and never re-prepares the rest', async () => {
    const w = world();
    // Five cells are active around the middle of c22; sixteen more are inside the prepared radius.
    const streaming = createWorldStreaming({
      levels: w.service,
      ...budgeted(1100),
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 200);
    const status = streaming.inspect();
    expect(status).toMatchObject({ active: 5, prepared: 6, failed: 0 });
    expect(status.budget).toEqual({ limit: 1100, contentBytes: 1100, overBudget: false });
    const kept = rows(streaming).filter((row) => row.requested === 'prepared');
    const out = rows(streaming).filter((row) => row.evicted);
    expect(kept).toHaveLength(6);
    expect(out).toHaveLength(10);
    // Farthest first: no evicted cell is nearer than a kept one.
    expect(Math.max(...kept.map((row) => row.distance))).toBeLessThanOrEqual(
      Math.min(...out.map((row) => row.distance)),
    );
    for (const row of out) {
      expect(row).toMatchObject({ goal: 'unloaded', requested: 'unloaded' });
      expect(row.failure).toBeUndefined();
    }
    // A cell that does not fit is not loaded again.
    const loads = w.loadOrder.length;
    await run(w, streaming, [250, 10, 250], 60);
    expect(w.loadOrder.length).toBe(loads);
    expect(streaming.inspect().evictions).toBe(status.evictions);
  });

  it('stays inside the budget on a first visit: the manifest knows every weight', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      ...budgeted(1100),
    }).unwrap();
    // Twenty-one cells are wanted; the budget holds eleven. Step by step, so the most ever
    // requested at once is seen and not only the settled state.
    let most = 0;
    for (let step = 0; step < 200; step++) {
      streaming.update([250, 10, 250]);
      await w.pump();
      const requested = rows(streaming).filter((row) => row.requested !== 'unloaded').length;
      most = Math.max(most, requested);
    }
    expect(most).toBe(11);
    // The ten that do not fit were never loaded, so nothing was evicted to make room.
    expect(w.loadOrder).toHaveLength(11);
    expect(streaming.inspect()).toMatchObject({ active: 5, prepared: 6, failed: 0, evictions: 0 });
    expect(streaming.inspect().budget).toEqual({
      limit: 1100,
      contentBytes: 1100,
      overBudget: false,
    });
  });

  it('counts an asset several kept cells hold once', async () => {
    const w = world();
    // Every cell holds 100 bytes of its own and one common asset of 1000 bytes. Counted per
    // cell, two cells would fill the budget; counted once, the same eleven cells fit as before.
    const streaming = createWorldStreaming({
      levels: w.service,
      ...budgeted(2100, 1000),
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 200);
    expect(streaming.cell('c22')?.contentBytes).toBe(1100);
    expect(streaming.inspect()).toMatchObject({
      active: 5,
      prepared: 6,
      failed: 0,
      evictions: 0,
      budget: { limit: 2100, contentBytes: 2100, overBudget: false },
    });
  });

  it('forgets an eviction when the anchor jumps out of range', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      ...budgeted(1100),
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 200);
    expect(rows(streaming).filter((row) => row.evicted)).toHaveLength(10);
    await run(w, streaming, [90_000, 10, 90_000], 200);
    expect(rows(streaming).filter((row) => row.evicted)).toHaveLength(0);
    expect(streaming.inspect()).toMatchObject({
      live: 0,
      budget: { contentBytes: 0, overBudget: false },
    });
  });

  it('evicts loaded cells when nearer cells need the room, and takes them back', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      ...budgeted(1100),
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 200);
    const before = streaming.inspect().evictions;
    const loaded = (row: ReturnType<typeof rows>[number]) => row.requested !== 'unloaded';
    const wasLoaded = rows(streaming)
      .filter(loaded)
      .map((row) => row.id);
    // One cell over: the cells behind are now the farthest of those still in range.
    await run(w, streaming, [350, 10, 250], 200);
    const after = streaming.inspect();
    expect(after.evictions).toBeGreaterThan(before);
    expect(after.failed).toBe(0);
    // Five cells are active by distance and two more by hysteresis; all of them are shown.
    expect(after.active).toBe(7);
    expect(w.visible()).toHaveLength(7);
    expect(after.budget).toMatchObject({ contentBytes: 1100, overBudget: false });
    const nowLoaded = rows(streaming)
      .filter(loaded)
      .map((row) => row.id);
    expect(nowLoaded).not.toEqual(wasLoaded);
    // Back again: cells evicted on the way are loaded again where they fit.
    await run(w, streaming, [250, 10, 250], 200);
    const back = streaming.inspect();
    expect(back.failed).toBe(0);
    expect(back.budget).toMatchObject({ contentBytes: 1100, overBudget: false });
    expect(rows(streaming).every((row) => row.failure === undefined)).toBe(true);
    expect(streaming.cell('c22')).toMatchObject({ requested: 'active', evicted: false });
  });

  it('keeps every cell that must be active and reports the world over budget', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      ...budgeted(300),
    }).unwrap();
    await run(w, streaming, [250, 10, 250], 200);
    expect(streaming.inspect()).toMatchObject({ active: 5, prepared: 0, failed: 0 });
    expect(streaming.inspect().budget).toEqual({
      limit: 300,
      contentBytes: 500,
      overBudget: true,
    });
    expect(w.visible()).toHaveLength(5);
  });

  it('still exchanges a replacement group that the budget cannot hold prepared', async () => {
    const w = world();
    const streaming = createWorldStreaming({
      levels: w.service,
      world: manifest(proxyPartition()),
      contentByteBudget: 150,
      maxPreparing: 1,
    }).unwrap();
    const seen = { any: false };
    const check = () => expectNoGapOrOverlap(w.visible(), seen);
    await run(w, streaming, [1500, 10, 100], 30, check);
    expect(w.visible()).toEqual([PROXY]);
    await run(w, streaming, [-50, 10, 50], 120, check);
    expect(w.visible()).toEqual([...DETAIL].sort());
    expect(streaming.inspect()).toMatchObject({ exchanges: 1, exchangeRefusals: 0, failed: 0 });
    await run(w, streaming, [1500, 10, 100], 120, check);
    expect(w.visible()).toEqual([PROXY]);
    expect(streaming.inspect().exchanges).toBe(2);
  });
});
