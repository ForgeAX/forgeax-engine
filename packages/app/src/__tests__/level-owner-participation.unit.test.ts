import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Disabled, World } from '@forgeax/engine-ecs';
import type { SourceViewPreparation } from '@forgeax/engine-render/internal';
import { type AssetHandle, ok, type SceneAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { AppLevelOwner } from '../levels/app-level-owner';
import type { CandidateRenderHost } from '../levels/candidate-render-source';
import type { Level } from '../levels/level-service';
import { LEVEL_STREAMING_SOURCE_COMPONENTS } from '../levels/source-preflight';

vi.mock('@forgeax/engine-render', () => import('../../../render/src/index'));
vi.mock('@forgeax/engine-render/internal', () => import('../../../render/src/internal'));

function guid(n: number): string {
  return `019ea55c-c729-7e26-819f-${n.toString(16).padStart(12, '0')}`;
}

/**
 * The real Level owner and service over a World, with a scripted Renderer side. Scene `n` has
 * `n` authored entities under its instance root, so a staged group names its Scene by its size.
 */
function fixture(options: { raster?: boolean } = {}) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  for (const component of LEVEL_STREAMING_SOURCE_COMPONENTS)
    world.components.register(component).unwrap();
  const scenes = new Map<string, AssetHandle<'scene'>>();
  const scene = (n: number): string => {
    const entities: Record<string, { components: { Transform: object } }> = {};
    for (let member = 0; member < n; member++)
      entities[`member-${member}`] = { components: { Transform: {} } };
    scenes.set(guid(n), assets.create<SceneAsset>({ kind: 'scene', entities }).unwrap());
    return guid(n);
  };
  vi.spyOn(assets, 'load').mockImplementation((async (id: string) =>
    ok(scenes.get(id) as AssetHandle<'scene'>)) as unknown as AssetRegistry['load']);
  vi.spyOn(assets, 'release').mockImplementation(() => ok(undefined));

  /** Bumped by a test to make every View preparation made so far stale. */
  const views = { version: 0, prepared: 0 };
  const staged: number[] = [];
  const selections: [members: number, active: boolean][] = [];
  const memberSets: (readonly number[])[] = [];
  let stopped = false;
  const render: CandidateRenderHost = {
    current: () => true,
    beginStagedGroup(observation) {
      const members = observation.members.length - 1;
      staged.push(members);
      memberSets.push(observation.members.map(Number));
      let retired = false;
      const status = () => ({
        phase: retired ? ('retired' as const) : ('resident-input' as const),
        members,
        admitted: 0,
        reserved: 0,
      });
      return ok({
        source: {
          hasRasterRows: options.raster === true,
          acceptSource: () => ok(undefined),
          setActive(active: boolean) {
            selections.push([members, active]);
            return ok(undefined);
          },
          isCurrent: () => !retired,
          inspect: status,
          step: () => ok(status()),
          retireStep() {
            retired = true;
            return ok(status());
          },
        },
        prepareViews(current) {
          const version = views.version;
          let done = false;
          const work = (function* () {
            yield undefined;
            done = true;
            views.prepared++;
          })();
          return Object.assign(work, {
            isCurrent: () => done && version === views.version && current(),
            isObsolete: () => false,
            retire: async () => ok(undefined),
          }) as unknown as SourceViewPreparation;
        },
      });
    },
  };
  const owner = new AppLevelOwner({
    world,
    assets,
    now: () => 0,
    physics: () => undefined,
    stopped: () => stopped,
    render: () => render,
  });
  const frame = async (): Promise<void> => {
    owner.step();
    owner.beginFrame();
    world.update(1 / 60).unwrap();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  };
  return {
    owner,
    world,
    scene,
    views,
    staged,
    selections,
    memberSets,
    frame,
    async settle(level: Level, target: 'prepared' | 'active'): Promise<void> {
      const request = level.request(target).unwrap();
      let settled = false;
      void request.done.then(() => {
        settled = true;
      });
      for (let n = 0; n < 64 && !settled; n++) await frame();
      expect(settled).toBe(true);
      expect((await request.done).unwrap()).toMatchObject({ phase: target, current: true });
    },
    async close(): Promise<void> {
      stopped = true;
      await owner.closeStopped();
      assets.dispose();
    },
  };
}

it('runs exchanges that arrive together one boundary after another', async () => {
  const f = fixture();
  try {
    const levels = [1, 2, 3, 4].map((n) =>
      f.owner.service.create({ scene: f.scene(n) }).unwrap(),
    ) as [Level, Level, Level, Level];
    const [nearA, farA, nearB, farB] = levels;
    await f.settle(farA, 'active');
    await f.settle(farB, 'active');
    await f.settle(nearA, 'prepared');
    await f.settle(nearB, 'prepared');

    // Two replacement groups become ready in the same update.
    const first = f.owner.service.exchangeVisual({ show: [nearA], hide: [farA] }).unwrap();
    const second = f.owner.service.exchangeVisual({ show: [nearB], hide: [farB] }).unwrap();
    // A Level in a waiting exchange takes no other target and no second exchange.
    expect(nearB.request('active')).toMatchObject({ ok: false });
    expect(f.owner.service.exchangeVisual({ show: [nearB], hide: [farB] })).toMatchObject({
      ok: false,
    });

    await f.frame();
    expect(levels.map((level) => level.inspect().phase)).toEqual([
      'active',
      'prepared',
      'prepared',
      'active',
    ]);
    await f.frame();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect(levels.map((level) => level.inspect().phase)).toEqual([
      'active',
      'prepared',
      'active',
      'prepared',
    ]);
    expect(levels.every((level) => level.inspect().current)).toBe(true);
  } finally {
    await f.close();
  }
});

it('works on the Level with the lowest priority number first, whatever the creation order', async () => {
  const f = fixture();
  try {
    const levels = [1, 2, 3].map((n) => f.owner.service.create({ scene: f.scene(n) }).unwrap());
    // Created and requested in the order 1, 2, 3; wanted in the order 3, 1, 2.
    levels[0]?.prioritize(5);
    levels[1]?.prioritize(9);
    levels[2]?.prioritize(1);
    const requests = levels.map((level) => level.request('prepared').unwrap());
    for (let n = 0; n < 16; n++) await f.frame();
    for (const request of requests) expect((await request.done).ok).toBe(true);
    expect(f.staged).toEqual([3, 1, 2]);
  } finally {
    await f.close();
  }
});

it('prepares stale Views of an active Level again without changing what participates', async () => {
  const f = fixture({ raster: true });
  try {
    const level = f.owner.service.create({ scene: f.scene(2) }).unwrap();
    await f.settle(level, 'active');
    expect(f.selections).toEqual([[2, true]]);
    expect(f.views.prepared).toBe(1);
    const members = f.memberSets[0] ?? [];
    const enabled = () =>
      members.every((entity) => !f.world.hasComponent(entity as never, Disabled));
    expect(members).toHaveLength(3);
    expect(enabled()).toBe(true);

    // The Renderer's Views change: every preparation made for the old ones is stale.
    f.views.version++;
    for (let n = 0; n < 12; n++) {
      await f.frame();
      // The Level never leaves `active`: its source rows and its selection stay as requested.
      expect(level.inspect()).toMatchObject({
        target: 'active',
        phase: 'active',
        sourceAccepted: true,
        renderAccepted: true,
      });
      expect(enabled()).toBe(true);
    }
    expect(level.inspect().current).toBe(true);
    expect(f.views.prepared).toBe(2);
    expect(f.selections).toEqual([[2, true]]);
  } finally {
    await f.close();
  }
});
