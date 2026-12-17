import { validateWorldAsset } from '@forgeax/engine-scene';
import {
  err,
  ok,
  type Result,
  type WorldAsset,
  type WorldAssetCell,
  type WorldAssetLayer,
} from '@forgeax/engine-types';
import type {
  Level,
  LevelError,
  LevelService,
  LevelStatus,
  LevelTarget,
} from '../levels/level-service';
import { distanceToBounds, type WorldBounds, WorldIndex } from './world-index';
import type { WorldObjectsStatus } from './world-objects';

/**
 * Places and removes the gameplay objects of cells. A cell's objects exist only while the cell is
 * active, so they always stand on loaded ground and collision.
 */
export interface WorldObjectHost {
  /**
   * The cell is active and its static content takes part. Called for every cell, with objects or
   * not: what an object stands on depends on all of them.
   */
  show(cell: WorldAssetCell): void;
  /** The cell is about to stop being active: remove its objects before this call returns. */
  hide(cell: WorldAssetCell): void;
}

export interface WorldStreamingOptions {
  readonly levels: LevelService;
  /** Places the objects of cells that have an object Scene. Omitted: objects are not placed. */
  readonly objects?: WorldObjectHost;
  /** The cooked world: its cells, their places and what each holds. */
  readonly world: WorldAsset;
  /**
   * Most bytes of cell assets the world keeps loaded, counted by the manifest's weights; an asset
   * several kept cells hold counts once. Cells that are only kept prepared are unloaded farthest
   * first to stay inside it; a cell that must be active is always kept. Omitted: no limit.
   */
  readonly contentByteBudget?: number;
  /** Cells loading or preparing at once. Defaults to 2. */
  readonly maxPreparing?: number;
  /** Prepared cells made active per update outside a group exchange. Defaults to 1. */
  readonly maxActivationsPerUpdate?: number;
  /** Retire a cell's unused cached assets when it unloads. Defaults to false. */
  readonly releaseCache?: boolean;
  /** Clock in milliseconds that times retries. Defaults to `performance.now`. */
  readonly now?: () => number;
}

export type WorldStreamingErrorCode =
  | 'world-streaming-invalid-world'
  | 'world-streaming-invalid-budget'
  | 'world-streaming-invalid-object';

export class WorldStreamingError extends Error {
  readonly expected: string;
  readonly hint: string;

  constructor(
    readonly code: WorldStreamingErrorCode,
    readonly detail: { readonly subject: string },
  ) {
    super(`${code}: ${detail.subject}`);
    this.name = 'WorldStreamingError';
    const object = code === 'world-streaming-invalid-object';
    this.expected = object
      ? 'a root entity with a Transform, or a snapshot that snapshot() returned'
      : 'a world cooked by cookWorld and budgets above zero';
    this.hint = object
      ? 'adopt the root of what was spawned, or restore a snapshot of this world'
      : 'cook the world again, or correct the named budget';
  }
}

export interface WorldCellStatus {
  readonly id: string;
  readonly layer: string;
  /** Distance to the nearest anchor at the last update that considered this cell. */
  readonly distance: number;
  /** State the scheduler is steering this cell toward. */
  readonly goal: LevelTarget;
  /** Last target the cell's Level accepted. */
  readonly requested: LevelTarget;
  readonly busy: boolean;
  /** Weight of the cell's assets in the manifest. An asset other cells hold too counts here. */
  readonly contentBytes: number;
  /** Kept unloaded by the content budget although it is inside the prepared radius. */
  readonly evicted: boolean;
  readonly level?: LevelStatus;
  /** Why the latest attempt failed. The cell is tried again, later each time, while wanted. */
  readonly failure?: LevelError;
  /** Attempts that failed since the cell last held a state it was asked for. */
  readonly attempts: number;
  /**
   * Present while the cell is active and has objects: whether they are placed, and why the
   * latest attempt to load them failed. They are tried again, later each time.
   */
  readonly objects?: { readonly placed: boolean; readonly failure?: string };
}

export interface WorldStreamingStatus {
  /**
   * Present while the plugin has no manifest: it is loading, or the latest attempt failed and
   * another follows, later each time.
   */
  readonly manifest?: { readonly attempts: number; readonly failure?: string };
  readonly cells: number;
  /** Cells with a Level that is not fully unloaded. */
  readonly live: number;
  readonly active: number;
  readonly prepared: number;
  readonly preparing: number;
  readonly failed: number;
  /** Group replacements completed at one participation boundary. */
  readonly exchanges: number;
  /** Group replacements the Level service refused. The group keeps its side and tries again. */
  readonly exchangeRefusals: number;
  /** The cause chain of the latest refusal, until a replacement completes. */
  readonly exchangeFailure?: string;
  /** Loaded cells unloaded to stay inside the content budget. */
  readonly evictions: number;
  /** The world's objects; absent until the manifest is loaded. */
  readonly objects?: WorldObjectsStatus;
  /** The content budget as of the last update; absent without one. */
  readonly budget?: {
    readonly limit: number;
    /** Bytes of the assets the kept cells hold, each asset once. */
    readonly contentBytes: number;
    /** The cells that must be active alone exceed the limit. */
    readonly overBudget: boolean;
  };
}

export interface WorldStreaming {
  /**
   * Advances scheduling for the current anchor positions, `[x, y, z]` per anchor. Call once per
   * frame while the App runs. With no anchors every cell is steered to `unloaded`.
   */
  update(anchors: ArrayLike<number>): void;
  inspect(): WorldStreamingStatus;
  cell(id: string): WorldCellStatus | undefined;
  /** Steers every cell to `unloaded` and settles when their Levels have retired. */
  close(): Promise<void>;
}

const UNLOADED = 0;
const PREPARED = 1;
const ACTIVE = 2;
type Want = typeof UNLOADED | typeof PREPARED | typeof ACTIVE;
const TARGETS: readonly LevelTarget[] = ['unloaded', 'prepared', 'active'];

/** Work order: cells that must show, then cells leaving, then cells only kept prepared. */
const RANK_BAND = 2 ** 32;

const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 30_000;

/** Delay before attempt `failures + 1`: doubles from half a second to thirty seconds. */
export function retryDelay(failures: number): number {
  return Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(failures - 1, 16));
}

interface CellState {
  readonly cell: WorldAssetCell;
  readonly bounds: WorldBounds;
  readonly layer: WorldAssetLayer;
  /** Sum of the manifest weights of the cell's assets. */
  readonly contentBytes: number;
  proxy: CellState | undefined;
  readonly children: CellState[];
  level: Level | undefined;
  distance: number;
  /** Order of this cell's work among all cells; lower first. */
  rank: number;
  /** Distance-derived state with hysteresis. */
  want: Want;
  /** State after replacement-group rules. */
  goal: Want;
  requested: LevelTarget;
  busy: boolean;
  /** Held for a group exchange: the budget does not evict it. */
  required: boolean;
  evicted: boolean;
  preparing: boolean;
  epoch: number;
  failure: LevelError | undefined;
  /** Failed attempts since the last success, and the clock time of the next one. */
  attempts: number;
  retryAt: number;
  stamp: number;
  /** Considered every update: it has a Level that is not unloaded, a failure, or an eviction. */
  live: boolean;
  /** Proxy only: refused exchanges of its group in a row, and when to ask again. */
  refusals: number;
  exchangeAt: number;
  /** The object host was told to place this cell's objects and not yet to remove them. */
  objectsShown: boolean;
}

function invalid(code: WorldStreamingErrorCode, subject: string) {
  return err(new WorldStreamingError(code, { subject }));
}

/** An error and its causes as one line, outermost first. */
export function describeFailure(error: unknown): string {
  const parts: string[] = [];
  for (let at: unknown = error, depth = 0; at !== undefined && at !== null && depth < 6; depth++) {
    const detail = (at as { detail?: unknown }).detail;
    parts.push(
      at instanceof Error
        ? `${at.name}: ${at.message}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`
        : String(at),
    );
    at = (at as { cause?: unknown }).cause;
  }
  return parts.join(' <- ');
}

function resolveCells(world: WorldAsset): CellState[] {
  const states = world.cells.map((cell): CellState => {
    const b = cell.bounds;
    let contentBytes = 0;
    for (const asset of cell.assets) contentBytes += world.assets[asset]?.bytes ?? 0;
    return {
      cell,
      bounds: { min: [b[0], b[1], b[2]], max: [b[3], b[4], b[5]] },
      layer: world.layers[cell.layer] as WorldAssetLayer,
      contentBytes,
      proxy: undefined,
      children: [],
      level: undefined,
      distance: Number.POSITIVE_INFINITY,
      rank: 0,
      want: UNLOADED,
      goal: UNLOADED,
      requested: 'unloaded',
      busy: false,
      required: false,
      evicted: false,
      preparing: false,
      epoch: 0,
      failure: undefined,
      attempts: 0,
      retryAt: 0,
      stamp: 0,
      live: false,
      refusals: 0,
      exchangeAt: 0,
      objectsShown: false,
    };
  });
  for (const state of states) {
    if (state.cell.replaces === undefined) continue;
    state.proxy = states[state.cell.replaces] as CellState;
    state.proxy.children.push(state);
  }
  return states;
}

/** Creates the streaming owner of one cooked world. Levels are created on first demand. */
export function createWorldStreaming(
  options: WorldStreamingOptions,
): Result<WorldStreaming, WorldStreamingError> {
  const maxPreparing = options.maxPreparing ?? 2;
  const maxActivations = options.maxActivationsPerUpdate ?? 1;
  const budget = options.contentByteBudget;
  if (!Number.isInteger(maxPreparing) || maxPreparing < 1)
    return invalid('world-streaming-invalid-budget', 'maxPreparing');
  if (!Number.isInteger(maxActivations) || maxActivations < 1)
    return invalid('world-streaming-invalid-budget', 'maxActivationsPerUpdate');
  if (budget !== undefined && !(budget > 0 && Number.isFinite(budget)))
    return invalid('world-streaming-invalid-budget', 'contentByteBudget');
  const valid = validateWorldAsset(options.world);
  if (!valid.ok)
    return invalid('world-streaming-invalid-world', `${valid.error.path}: ${valid.error.expected}`);
  const world = valid.value;
  const states = resolveCells(world);
  let reach = 0;
  for (const layer of world.layers)
    reach = Math.max(reach, layer.preparedRadius + layer.hysteresis);
  return ok(
    new Scheduler(
      options.levels,
      states,
      new Map(states.map((state) => [state.cell.id, state])),
      new WorldIndex(
        states.map((state) => state.bounds),
        world.cellSize,
      ),
      reach,
      maxPreparing,
      maxActivations,
      options.releaseCache ?? false,
      budget,
      Float64Array.from(world.assets, (asset) => asset.bytes),
      options.now ?? (() => performance.now()),
      options.objects,
    ),
  );
}

function byDistance(a: CellState, b: CellState): number {
  return a.distance - b.distance;
}

function byRank(a: CellState, b: CellState): number {
  return a.rank - b.rank;
}

class Scheduler implements WorldStreaming {
  private stamp = 0;
  private preparing = 0;
  private exchanges = 0;
  private exchangeRefusals = 0;
  private evictions = 0;
  private used = 0;
  private overBudget = false;
  /** Per asset: the budget pass that last counted it. */
  private readonly counted: Uint32Array;
  private pass = 0;
  private readonly budgetRows: CellState[] = [];
  private exchangeFailure: string | undefined;
  private closed = false;
  private live: CellState[] = [];
  private readonly touched: CellState[] = [];
  private readonly prepareQueue: CellState[] = [];
  private readonly activateQueue: CellState[] = [];
  private readonly point: [number, number, number] = [0, 0, 0];
  private readonly touch = (item: number): void => {
    const state = this.states[item] as CellState;
    if (state.stamp === this.stamp) return;
    state.stamp = this.stamp;
    state.distance = Number.POSITIVE_INFINITY;
    this.touched.push(state);
  };

  constructor(
    private readonly levels: LevelService,
    private readonly states: readonly CellState[],
    private readonly byId: ReadonlyMap<string, CellState>,
    private readonly index: WorldIndex,
    private readonly reach: number,
    private readonly maxPreparing: number,
    private readonly maxActivations: number,
    private readonly releaseCache: boolean,
    private readonly budget: number | undefined,
    private readonly assetBytes: Float64Array,
    private readonly now: () => number,
    private readonly objects: WorldObjectHost | undefined,
  ) {
    this.counted = new Uint32Array(assetBytes.length);
  }

  update(anchors: ArrayLike<number>): void {
    if (this.closed) return;
    this.step(anchors);
  }

  private step(anchors: ArrayLike<number>): void {
    this.stamp++;
    const touched = this.touched;
    touched.length = 0;
    const anchorCount = Math.floor(anchors.length / 3);
    const point = this.point;
    for (let a = 0; a < anchorCount; a++) {
      point[0] = anchors[a * 3] as number;
      point[1] = anchors[a * 3 + 1] as number;
      point[2] = anchors[a * 3 + 2] as number;
      this.index.query(point, this.reach, this.touch);
    }
    for (const state of this.live) this.touchState(state);
    // A group decides together: considering one member considers its proxy and siblings.
    for (let i = 0; i < touched.length; i++) {
      const state = touched[i] as CellState;
      if (state.proxy !== undefined) this.touchState(state.proxy);
      for (const child of state.children) this.touchState(child);
    }

    this.measure(anchors, anchorCount);
    for (const state of touched) if (state.children.length > 0) this.planGroup(state);
    this.applyBudget();

    this.prepareQueue.length = 0;
    this.activateQueue.length = 0;
    for (const state of touched) this.reconcile(state);
    this.prepareQueue.sort(byRank);
    for (const state of this.prepareQueue) {
      if (this.preparing >= this.maxPreparing) break;
      this.send(state, 'prepared');
    }
    this.activateQueue.sort(byRank);
    let activations = 0;
    for (const state of this.activateQueue) {
      if (activations >= this.maxActivations) break;
      if (this.send(state, 'active')) activations++;
    }

    let kept = 0;
    for (const state of this.live) {
      if (
        state.requested === 'unloaded' &&
        !state.busy &&
        state.failure === undefined &&
        !state.evicted
      )
        state.live = false;
      else this.live[kept++] = state;
    }
    this.live.length = kept;
  }

  /**
   * Keeps the world inside its content budget. Cells that must be active or are held for an
   * exchange always stay; of the cells that are only kept prepared, the nearest stay while what
   * they add fits and the rest are steered to `unloaded`. Runs every update: its cost is the
   * asset lists of the wanted cells.
   */
  private applyBudget(): void {
    const budget = this.budget;
    if (budget === undefined) return;
    if (this.pass === 0xffff_ffff) {
      this.counted.fill(0);
      this.pass = 0;
    }
    const pass = ++this.pass;
    const rows = this.budgetRows;
    rows.length = 0;
    let used = 0;
    for (const state of this.touched) {
      if (state.goal === UNLOADED) continue;
      if (state.goal === ACTIVE || state.required) {
        used += this.count(state, pass, true);
        state.evicted = false;
      } else rows.push(state);
    }
    this.overBudget = used > budget;
    rows.sort(byDistance);
    for (const state of rows) {
      if (used + this.count(state, pass, false) <= budget) {
        used += this.count(state, pass, true);
        state.evicted = false;
        continue;
      }
      if (!state.evicted && state.requested !== 'unloaded') this.evictions++;
      state.evicted = true;
      state.goal = UNLOADED;
      // An evicted cell is considered every update, so it returns when room appears.
      if (!state.live) {
        state.live = true;
        this.live.push(state);
      }
    }
    this.used = used;
  }

  /** Bytes of the cell's assets no kept cell has counted in this pass; `claim` counts them. */
  private count(state: CellState, pass: number, claim: boolean): number {
    const counted = this.counted;
    const bytes = this.assetBytes;
    let sum = 0;
    for (const asset of state.cell.assets) {
      if (counted[asset] === pass) continue;
      if (claim) counted[asset] = pass;
      sum += bytes[asset] as number;
    }
    return sum;
  }

  /** Distance to the nearest anchor and the resulting want of every touched cell. */
  private measure(anchors: ArrayLike<number>, anchorCount: number): void {
    const point = this.point;
    for (const state of this.touched) {
      let distance = Number.POSITIVE_INFINITY;
      for (let a = 0; a < anchorCount; a++) {
        point[0] = anchors[a * 3] as number;
        point[1] = anchors[a * 3 + 1] as number;
        point[2] = anchors[a * 3 + 2] as number;
        const d = distanceToBounds(point, state.bounds);
        if (d < distance) distance = d;
      }
      state.distance = distance;
      state.want = nextWant(state.want, distance, state.layer);
      state.goal = state.want;
      state.required = false;
      if (state.want === UNLOADED) state.evicted = false;
    }
  }

  private touchState(state: CellState): void {
    if (state.stamp === this.stamp) return;
    state.stamp = this.stamp;
    state.distance = Number.POSITIVE_INFINITY;
    this.touched.push(state);
  }

  /** Sets the goals of one proxy and its replacement cells, and exchanges them when ready. */
  private planGroup(proxy: CellState): void {
    const children = proxy.children;
    let detailWanted = false;
    let anyChildActive = false;
    for (const child of children) {
      if (child.want === ACTIVE) detailWanted = true;
      if (child.requested === 'active') anyChildActive = true;
    }

    if (detailWanted) this.planDetail(proxy);
    else if (anyChildActive && proxy.want === ACTIVE) this.planProxyTakeover(proxy);
    // Nothing visible to hand over, or the proxy is out of range too: detail cells simply hide.
    else for (const child of children) child.goal = Math.min(child.want, PREPARED) as Want;
  }

  /** Detail is wanted: show it, exchanging it for the proxy when the proxy is visible. */
  private planDetail(proxy: CellState): void {
    const children = proxy.children;
    if (proxy.requested !== 'active') {
      // Nothing to replace: the proxy is hidden, so detail cells appear as they become ready.
      proxy.goal = Math.min(proxy.want, PREPARED) as Want;
      for (const child of children) child.goal = ACTIVE;
      return;
    }
    proxy.goal = ACTIVE;
    let ready = isSettled(proxy, 'active');
    for (const child of children) {
      // Cells that are already visible stay visible; the rest wait hidden for the exchange.
      child.goal = child.requested === 'active' ? ACTIVE : PREPARED;
      child.required = true;
      if (child.requested !== 'active' && !isSettled(child, 'prepared')) ready = false;
    }
    if (!ready) return;
    const show = children.filter((c) => c.requested === 'prepared');
    // Every detail cell already shows: the proxy has nothing left to stand in for.
    if (show.length === 0) proxy.goal = Math.min(proxy.want, PREPARED) as Want;
    else this.exchange(proxy, show, [proxy]);
  }

  /** Detail is visible and the proxy must take over: hold detail until the proxy is ready. */
  private planProxyTakeover(proxy: CellState): void {
    const children = proxy.children;
    proxy.goal = proxy.requested === 'active' ? ACTIVE : PREPARED;
    // The proxy is about to show: the budget must not keep it out while detail still stands.
    proxy.required = true;
    let ready = isSettled(proxy, 'prepared');
    for (const child of children) {
      if (child.requested === 'active') {
        child.goal = ACTIVE;
        if (!isSettled(child, 'active')) ready = false;
      } else {
        child.goal = Math.min(child.want, PREPARED) as Want;
      }
    }
    if (ready) {
      this.exchange(
        proxy,
        [proxy],
        children.filter((c) => c.requested === 'active'),
      );
    }
  }

  /** A refused group keeps the side it shows and asks again, later each time. */
  private refuseExchange(proxy: CellState, error: unknown): void {
    this.exchangeRefusals++;
    this.exchangeFailure = describeFailure(error);
    proxy.exchangeAt = this.now() + retryDelay(++proxy.refusals);
  }

  private exchange(proxy: CellState, show: readonly CellState[], hide: readonly CellState[]): void {
    if (show.length === 0 || hide.length === 0) return;
    if (proxy.refusals > 0 && this.now() < proxy.exchangeAt) return;
    const scheduled = this.levels.exchangeVisual({
      show: show.map((s) => s.level as Level),
      hide: hide.map((s) => s.level as Level),
    });
    if (!scheduled.ok) {
      this.refuseExchange(proxy, scheduled.error);
      return;
    }
    // Scheduled for a later boundary: the objects go now, before their ground does.
    for (const state of hide) this.hideObjects(state);
    const tokens = new Map<CellState, number>();
    for (const state of [...show, ...hide]) {
      state.busy = true;
      tokens.set(state, ++state.epoch);
    }
    void scheduled.value.then((result) => {
      for (const [state, token] of tokens) if (state.epoch === token) state.busy = false;
      if (!result.ok) {
        this.refuseExchange(proxy, result.error);
        return;
      }
      proxy.refusals = 0;
      this.exchangeFailure = undefined;
      this.exchanges++;
      for (const state of show) if (tokens.get(state) === state.epoch) state.requested = 'active';
      for (const state of hide) {
        if (tokens.get(state) === state.epoch) state.requested = 'prepared';
      }
    });
  }

  private reconcile(state: CellState): void {
    const goal = state.goal;
    state.rank =
      (goal === ACTIVE || state.required ? 0 : goal === UNLOADED ? 1 : 2) * RANK_BAND +
      Math.min(state.distance, RANK_BAND - 1);
    state.level?.prioritize(state.rank);
    if (goal === ACTIVE && !state.objectsShown) {
      if (isSettled(state, 'active')) this.showObjects(state);
    }
    if (goal === UNLOADED) {
      state.failure = undefined;
      state.attempts = 0;
      if (state.requested !== 'unloaded') {
        this.hideObjects(state);
        this.send(state, 'unloaded');
      }
      return;
    }
    if (state.busy) return;
    if (state.failure !== undefined) {
      if (this.now() < state.retryAt) return;
      // The Level let go of what it held when it failed: the cell starts over.
      state.failure = undefined;
      state.requested = 'unloaded';
    }
    if (state.requested === 'unloaded') {
      this.prepareQueue.push(state);
    } else if (goal === ACTIVE && state.requested === 'prepared') {
      if (isSettled(state, 'prepared')) this.activateQueue.push(state);
    } else if (goal === PREPARED && state.requested === 'active') {
      this.hideObjects(state);
      this.send(state, 'prepared');
    }
  }

  private showObjects(state: CellState): void {
    if (this.objects === undefined) return;
    state.objectsShown = true;
    this.objects.show(state.cell);
  }

  private hideObjects(state: CellState): void {
    if (!state.objectsShown) return;
    state.objectsShown = false;
    this.objects?.hide(state.cell);
  }

  private send(state: CellState, target: LevelTarget): boolean {
    if (state.level === undefined) {
      const created = this.levels.create({
        scene: state.cell.scene,
        releaseCache: this.releaseCache,
      });
      if (!created.ok) {
        this.fail(state, created.error);
        return false;
      }
      state.level = created.value;
      state.level.prioritize(state.rank);
    }
    const request = state.level.request(target);
    if (!request.ok) {
      // An exchange in flight refuses new targets; the next update retries.
      if (request.error.code !== 'level-participation-failed') this.fail(state, request.error);
      return false;
    }
    if (state.preparing) this.preparing--;
    state.preparing = target === 'prepared' && state.requested === 'unloaded';
    if (state.preparing) this.preparing++;
    state.requested = target;
    state.busy = true;
    if (!state.live) {
      state.live = true;
      this.live.push(state);
    }
    const token = ++state.epoch;
    void request.value.done.then((result) => {
      if (state.epoch !== token) return;
      state.busy = false;
      if (state.preparing) {
        state.preparing = false;
        this.preparing--;
      }
      if (!result.ok) {
        if (result.error.code !== 'level-request-superseded') this.fail(state, result.error);
        return;
      }
      state.attempts = 0;
    });
    return true;
  }

  private fail(state: CellState, error: LevelError): void {
    // A failed Level holds nothing to stand on.
    this.hideObjects(state);
    state.failure = error;
    state.retryAt = this.now() + retryDelay(++state.attempts);
    if (!state.live) {
      state.live = true;
      this.live.push(state);
    }
  }

  inspect(): WorldStreamingStatus {
    let active = 0;
    let prepared = 0;
    let failed = 0;
    let live = 0;
    for (const state of this.live) {
      // A cell the budget keeps out has no Level content; it is only watched for room.
      if (state.requested !== 'unloaded' || state.busy || state.failure !== undefined) live++;
      if (state.failure !== undefined) failed++;
      else if (isSettled(state, 'active')) active++;
      else if (isSettled(state, 'prepared')) prepared++;
    }
    return {
      cells: this.states.length,
      live,
      active,
      prepared,
      preparing: this.preparing,
      failed,
      exchanges: this.exchanges,
      exchangeRefusals: this.exchangeRefusals,
      ...(this.exchangeFailure === undefined ? {} : { exchangeFailure: this.exchangeFailure }),
      evictions: this.evictions,
      ...(this.budget === undefined
        ? {}
        : {
            budget: {
              limit: this.budget,
              contentBytes: this.used,
              overBudget: this.overBudget,
            },
          }),
    };
  }

  cell(id: string): WorldCellStatus | undefined {
    const state = this.byId.get(id);
    if (state === undefined) return undefined;
    return {
      id,
      layer: state.layer.name,
      distance: state.distance,
      goal: TARGETS[state.goal] as LevelTarget,
      requested: state.requested,
      busy: state.busy,
      contentBytes: state.contentBytes,
      evicted: state.evicted,
      ...(state.level === undefined ? {} : { level: state.level.inspect() }),
      ...(state.failure === undefined ? {} : { failure: state.failure }),
      attempts: state.attempts,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending: Promise<unknown>[] = [];
    for (const state of this.live) {
      state.goal = UNLOADED;
      this.hideObjects(state);
      if (state.level === undefined || state.requested === 'unloaded') continue;
      const request = state.level.request('unloaded');
      state.epoch++;
      state.requested = 'unloaded';
      state.busy = false;
      if (request.ok) pending.push(request.value.done);
    }
    if (this.preparing > 0) this.preparing = 0;
    await Promise.all(pending);
    for (const state of this.live) state.live = false;
    this.live = [];
  }
}

function nextWant(previous: Want, distance: number, layer: WorldAssetLayer): Want {
  if (distance <= layer.activeRadius) return ACTIVE;
  if (previous === ACTIVE && distance <= layer.activeRadius + layer.hysteresis) return ACTIVE;
  if (distance <= layer.preparedRadius) return PREPARED;
  if (previous !== UNLOADED && distance <= layer.preparedRadius + layer.hysteresis) {
    return PREPARED;
  }
  return UNLOADED;
}

/** The cell's Level currently holds `target` with nothing in flight. */
function isSettled(state: CellState, target: 'prepared' | 'active'): boolean {
  if (state.busy || state.failure !== undefined || state.requested !== target) return false;
  const status = state.level?.inspect();
  return status?.current === true && status.phase === target;
}
