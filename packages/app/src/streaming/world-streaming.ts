import type { AssetGuid } from '@forgeax/engine-pack/guid';
import { err, ok, type Result } from '@forgeax/engine-types';
import type {
  Level,
  LevelError,
  LevelService,
  LevelStatus,
  LevelTarget,
} from '../levels/level-service';
import { distanceToBounds, type WorldBounds, WorldIndex } from './world-index';

/** One independently streamable Scene and the world-space region it fills. */
export interface WorldCell {
  readonly id: string;
  readonly scene: AssetGuid | string;
  readonly bounds: WorldBounds;
  /** Layer name; omitted cells use the first layer. */
  readonly layer?: string;
  /**
   * Id of the lower-detail proxy cell this cell replaces. All cells naming one proxy form its
   * replacement group: the proxy stays visible until every one of them is ready, then the group
   * is exchanged at a single visual boundary.
   */
  readonly replaces?: string;
}

/** Streaming distances for the cells of one layer, in meters from the nearest anchor. */
export interface WorldLayer {
  readonly name: string;
  /** Cells at or inside this distance are made active. */
  readonly activeRadius: number;
  /** Cells at or inside this distance are kept prepared (loaded, hidden). */
  readonly preparedRadius: number;
  /** Extra distance a cell keeps its state after leaving a radius. Defaults to 0. */
  readonly hysteresis?: number;
  /**
   * Most content, in bytes of `LevelStatus.contentBytes`, the layer's cells may hold. Cells that
   * are only kept prepared are unloaded farthest first to stay inside it; a cell that must be
   * active is always kept. A cell whose weight is not known yet is admitted as if it weighed
   * as much as the heaviest cell the layer has loaded; before any weight is known, one such
   * cell is prepared at a time. Omitted: no limit.
   */
  readonly contentByteBudget?: number;
}

export interface WorldPartition {
  readonly layers: readonly WorldLayer[];
  readonly cells: readonly WorldCell[];
}

export interface WorldStreamingOptions {
  readonly levels: LevelService;
  readonly partition: WorldPartition;
  /** Cells loading or preparing at once. Defaults to 2. */
  readonly maxPreparing?: number;
  /** Prepared cells made active per update outside a group exchange. Defaults to 1. */
  readonly maxActivationsPerUpdate?: number;
  /** Retire a cell's unused cached assets when it unloads. Defaults to false. */
  readonly releaseCache?: boolean;
  /** Smallest bucket edge of the spatial index. Defaults to the shortest cell extent. */
  readonly indexCellSize?: number;
}

export type WorldStreamingErrorCode =
  | 'world-streaming-no-layers'
  | 'world-streaming-invalid-layer'
  | 'world-streaming-duplicate-layer'
  | 'world-streaming-duplicate-cell'
  | 'world-streaming-invalid-bounds'
  | 'world-streaming-unknown-layer'
  | 'world-streaming-unknown-proxy'
  | 'world-streaming-nested-proxy'
  | 'world-streaming-invalid-budget';

export class WorldStreamingError extends Error {
  readonly expected = 'a partition with unique cells, known layers and one level of proxies';
  readonly hint = 'correct the named layer, cell or budget before creating the streaming owner';

  constructor(
    readonly code: WorldStreamingErrorCode,
    readonly detail: { readonly subject: string },
  ) {
    super(`${code}: ${detail.subject}`);
    this.name = 'WorldStreamingError';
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
  /** Weight of the cell's content, once its Level has reported it; 0 before. */
  readonly contentBytes: number;
  /** Kept unloaded by its layer's budget although it is inside the prepared radius. */
  readonly evicted: boolean;
  readonly level?: LevelStatus;
  readonly failure?: LevelError;
}

export interface WorldStreamingStatus {
  readonly cells: number;
  /** Cells with a Level that is not fully unloaded. */
  readonly live: number;
  readonly active: number;
  readonly prepared: number;
  readonly preparing: number;
  readonly failed: number;
  /** Group replacements completed at one visual boundary. */
  readonly exchanges: number;
  /** Group replacements completed by showing the new side before hiding the old one. */
  readonly overlapExchanges: number;
  /** Why the most recent group fell back from a single-boundary exchange; the cause chain. */
  readonly exchangeFailure?: string;
  /** Loaded cells unloaded to keep a layer inside its budget. */
  readonly evictions: number;
  /** Layers that have a budget, as of the last update. */
  readonly budgets: readonly {
    readonly layer: string;
    readonly budget: number;
    /** Content of the cells the layer keeps. */
    readonly contentBytes: number;
    /** The cells that must be active alone exceed the budget. */
    readonly overBudget: boolean;
  }[];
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

interface ResolvedLayer {
  readonly name: string;
  readonly activeRadius: number;
  readonly preparedRadius: number;
  readonly hysteresis: number;
  readonly budget: number | undefined;
  /** Budgeted layers: content kept at the last update, and the wanted cells of this update. */
  used: number;
  /** The heaviest content any cell of the layer has reported; 0 before the first report. */
  heaviest: number;
  overBudget: boolean;
  readonly rows: CellState[];
}

interface CellState {
  readonly cell: WorldCell;
  readonly layer: ResolvedLayer;
  proxy: CellState | undefined;
  readonly children: CellState[];
  level: Level | undefined;
  distance: number;
  /** Distance-derived state with hysteresis. */
  want: Want;
  /** State after replacement-group rules. */
  goal: Want;
  requested: LevelTarget;
  busy: boolean;
  /** Held for a group exchange: the budget does not evict it. */
  required: boolean;
  contentBytes: number;
  evicted: boolean;
  preparing: boolean;
  epoch: number;
  failure: LevelError | undefined;
  stamp: number;
  live: boolean;
  /** Proxy only: exchanges are unavailable for this group; show the new side before hiding. */
  overlap: boolean;
}

function invalid(code: WorldStreamingErrorCode, subject: string) {
  return err(new WorldStreamingError(code, { subject }));
}

function isFiniteBounds(b: WorldBounds): boolean {
  for (let axis = 0; axis < 3; axis++) {
    const lo = b.min[axis];
    const hi = b.max[axis];
    if (lo === undefined || hi === undefined) return false;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return false;
  }
  return true;
}

/** Creates the streaming owner for one partition. Levels are created on first demand. */
/** An error and its causes as one line, outermost first. */
function describeFailure(error: unknown): string {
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

function resolveLayers(
  partition: WorldPartition,
): Result<{ layers: Map<string, ResolvedLayer>; reach: number }, WorldStreamingError> {
  const layers = new Map<string, ResolvedLayer>();
  let reach = 0;
  for (const layer of partition.layers) {
    const hysteresis = layer.hysteresis ?? 0;
    if (
      !(layer.activeRadius >= 0) ||
      !(layer.preparedRadius >= layer.activeRadius) ||
      !Number.isFinite(layer.preparedRadius) ||
      !(hysteresis >= 0) ||
      !Number.isFinite(hysteresis)
    )
      return invalid('world-streaming-invalid-layer', layer.name);
    if (layers.has(layer.name)) return invalid('world-streaming-duplicate-layer', layer.name);
    const budget = layer.contentByteBudget;
    if (budget !== undefined && !(budget > 0 && Number.isFinite(budget)))
      return invalid('world-streaming-invalid-budget', `${layer.name}.contentByteBudget`);
    layers.set(layer.name, {
      name: layer.name,
      activeRadius: layer.activeRadius,
      preparedRadius: layer.preparedRadius,
      hysteresis,
      budget,
      used: 0,
      heaviest: 0,
      overBudget: false,
      rows: [],
    });
    reach = Math.max(reach, layer.preparedRadius + hysteresis);
  }
  return ok({ layers, reach });
}

function resolveCells(
  partition: WorldPartition,
  layers: ReadonlyMap<string, ResolvedLayer>,
): Result<{ states: CellState[]; byId: Map<string, CellState> }, WorldStreamingError> {
  const defaultLayer = layers.get((partition.layers[0] as WorldLayer).name) as ResolvedLayer;
  const byId = new Map<string, CellState>();
  const states: CellState[] = [];
  for (const cell of partition.cells) {
    if (byId.has(cell.id)) return invalid('world-streaming-duplicate-cell', cell.id);
    if (!isFiniteBounds(cell.bounds)) return invalid('world-streaming-invalid-bounds', cell.id);
    const layer = cell.layer === undefined ? defaultLayer : layers.get(cell.layer);
    if (layer === undefined) return invalid('world-streaming-unknown-layer', cell.id);
    const state: CellState = {
      cell,
      layer,
      proxy: undefined,
      children: [],
      level: undefined,
      distance: Number.POSITIVE_INFINITY,
      want: UNLOADED,
      goal: UNLOADED,
      requested: 'unloaded',
      busy: false,
      required: false,
      contentBytes: 0,
      evicted: false,
      preparing: false,
      epoch: 0,
      failure: undefined,
      stamp: 0,
      live: false,
      overlap: false,
    };
    byId.set(cell.id, state);
    states.push(state);
  }
  for (const state of states) {
    const proxyId = state.cell.replaces;
    if (proxyId === undefined) continue;
    const proxy = byId.get(proxyId);
    if (proxy === undefined || proxy === state)
      return invalid('world-streaming-unknown-proxy', state.cell.id);
    state.proxy = proxy;
    proxy.children.push(state);
  }
  for (const state of states) {
    if (state.proxy !== undefined && state.children.length > 0)
      return invalid('world-streaming-nested-proxy', state.cell.id);
  }
  return ok({ states, byId });
}

export function createWorldStreaming(
  options: WorldStreamingOptions,
): Result<WorldStreaming, WorldStreamingError> {
  const { partition } = options;
  const maxPreparing = options.maxPreparing ?? 2;
  const maxActivations = options.maxActivationsPerUpdate ?? 1;
  if (!Number.isInteger(maxPreparing) || maxPreparing < 1)
    return invalid('world-streaming-invalid-budget', 'maxPreparing');
  if (!Number.isInteger(maxActivations) || maxActivations < 1)
    return invalid('world-streaming-invalid-budget', 'maxActivationsPerUpdate');
  if (partition.layers.length === 0) return invalid('world-streaming-no-layers', 'layers');

  const layers = resolveLayers(partition);
  if (!layers.ok) return layers;
  const reach = layers.value.reach;

  const cells = resolveCells(partition, layers.value.layers);
  if (!cells.ok) return cells;
  const { states, byId } = cells.value;

  return ok(
    new Scheduler(
      options.levels,
      states,
      byId,
      new WorldIndex(
        states.map((s) => s.cell.bounds),
        options.indexCellSize,
      ),
      reach,
      maxPreparing,
      maxActivations,
      options.releaseCache ?? false,
      [...layers.value.layers.values()].filter((layer) => layer.budget !== undefined),
    ),
  );
}

function byDistance(a: CellState, b: CellState): number {
  return a.distance - b.distance;
}

class Scheduler implements WorldStreaming {
  private stamp = 0;
  private preparing = 0;
  private exchanges = 0;
  private overlapExchanges = 0;
  private evictions = 0;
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
    private readonly budgeted: readonly ResolvedLayer[],
  ) {}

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
    this.applyBudgets();

    this.prepareQueue.length = 0;
    this.activateQueue.length = 0;
    for (const state of touched) this.reconcile(state);
    this.prepareQueue.sort(byDistance);
    for (const state of this.prepareQueue) {
      if (this.preparing >= this.maxPreparing) break;
      this.send(state, 'prepared');
    }
    this.activateQueue.sort(byDistance);
    let activations = 0;
    for (const state of this.activateQueue) {
      if (activations >= this.maxActivations) break;
      if (this.send(state, 'active')) activations++;
    }

    let kept = 0;
    for (const state of this.live) {
      if (state.requested === 'unloaded' && !state.busy) state.live = false;
      else this.live[kept++] = state;
    }
    this.live.length = kept;
  }

  /**
   * Keeps each budgeted layer inside its budget. Cells that must be active or are held for an
   * exchange always stay; of the cells that are only kept prepared, the nearest stay while they
   * fit and the rest are steered to `unloaded`.
   */
  private applyBudgets(): void {
    if (this.budgeted.length === 0) return;
    for (const layer of this.budgeted) {
      layer.rows.length = 0;
      layer.used = 0;
    }
    for (const state of this.touched) {
      const layer = state.layer;
      if (layer.budget === undefined) continue;
      if (state.contentBytes > layer.heaviest) layer.heaviest = state.contentBytes;
      if (state.goal === UNLOADED) continue;
      if (state.goal === ACTIVE || state.required) {
        layer.used += state.contentBytes;
        state.evicted = false;
      } else layer.rows.push(state);
    }
    for (const layer of this.budgeted) {
      const budget = layer.budget as number;
      layer.overBudget = layer.used > budget;
      layer.rows.sort(byDistance);
      // Room held for admitted cells that have not reported a weight yet.
      let reserved = 0;
      let probing = false;
      for (const state of layer.rows) {
        let fits: boolean;
        if (state.contentBytes > 0) {
          fits = layer.used + reserved + state.contentBytes <= budget;
        } else if (layer.heaviest > 0) {
          // Not weighed yet: assume the heaviest cell seen, so a first visit stays inside.
          fits = layer.used + reserved + layer.heaviest <= budget;
          if (fits) reserved += layer.heaviest;
        } else {
          // Nothing weighed yet: the nearest cell alone is prepared, to learn a weight.
          fits = !probing && layer.used < budget;
          probing = probing || fits;
        }
        if (fits) {
          layer.used += state.contentBytes;
          state.evicted = false;
          continue;
        }
        if (!state.evicted && state.requested !== 'unloaded') this.evictions++;
        state.evicted = true;
        state.goal = UNLOADED;
      }
    }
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
        const d = distanceToBounds(point, state.cell.bounds);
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
    if (proxy.overlap) {
      let allShown = true;
      for (const child of children) {
        child.goal = ACTIVE;
        if (!isSettled(child, 'active')) allShown = false;
      }
      if (allShown) {
        proxy.goal = Math.min(proxy.want, PREPARED) as Want;
        this.overlapExchanges++;
      }
      return;
    }
    let ready = isSettled(proxy, 'active');
    for (const child of children) {
      // Cells that are already visible stay visible; the rest wait hidden for the exchange.
      child.goal = child.requested === 'active' ? ACTIVE : PREPARED;
      child.required = true;
      if (child.requested !== 'active' && !isSettled(child, 'prepared')) ready = false;
    }
    if (ready) {
      this.exchange(
        proxy,
        children.filter((c) => c.requested === 'prepared'),
        [proxy],
      );
    }
  }

  /** Detail is visible and the proxy must take over: hold detail until the proxy is ready. */
  private planProxyTakeover(proxy: CellState): void {
    const children = proxy.children;
    if (proxy.overlap) {
      proxy.goal = ACTIVE;
      const shown = isSettled(proxy, 'active');
      for (const child of children) {
        if (child.requested !== 'active') child.goal = Math.min(child.want, PREPARED) as Want;
        else child.goal = shown ? (Math.min(child.want, PREPARED) as Want) : ACTIVE;
      }
      if (shown) this.overlapExchanges++;
      return;
    }
    proxy.goal = proxy.requested === 'active' ? ACTIVE : PREPARED;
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

  private exchange(proxy: CellState, show: readonly CellState[], hide: readonly CellState[]): void {
    if (show.length === 0 || hide.length === 0) return;
    const scheduled = this.levels.exchangeVisual({
      show: show.map((s) => s.level as Level),
      hide: hide.map((s) => s.level as Level),
    });
    if (!scheduled.ok) {
      // Every member was settled, so the route itself cannot exchange at one boundary.
      proxy.overlap = true;
      this.exchangeFailure = describeFailure(scheduled.error);
      return;
    }
    const tokens = new Map<CellState, number>();
    for (const state of [...show, ...hide]) {
      state.busy = true;
      tokens.set(state, ++state.epoch);
    }
    void scheduled.value.then((result) => {
      for (const [state, token] of tokens) if (state.epoch === token) state.busy = false;
      if (!result.ok) {
        proxy.overlap = true;
        this.exchangeFailure = describeFailure(result.error);
        return;
      }
      this.exchanges++;
      for (const state of show) if (tokens.get(state) === state.epoch) state.requested = 'active';
      for (const state of hide) {
        if (tokens.get(state) === state.epoch) state.requested = 'prepared';
      }
    });
  }

  private reconcile(state: CellState): void {
    const goal = state.goal;
    if (goal === UNLOADED) {
      state.failure = undefined;
      if (state.requested !== 'unloaded') this.send(state, 'unloaded');
      return;
    }
    if (state.busy || state.failure !== undefined) return;
    if (state.requested === 'unloaded') {
      this.prepareQueue.push(state);
    } else if (goal === ACTIVE && state.requested === 'prepared') {
      if (isSettled(state, 'prepared')) this.activateQueue.push(state);
    } else if (goal === PREPARED && state.requested === 'active') {
      this.send(state, 'prepared');
    }
  }

  private send(state: CellState, target: LevelTarget): boolean {
    if (state.level === undefined) {
      const created = this.levels.create({
        scene: state.cell.scene,
        releaseCache: this.releaseCache,
      });
      if (!created.ok) {
        state.failure = created.error;
        return false;
      }
      state.level = created.value;
    }
    const request = state.level.request(target);
    if (!request.ok) {
      // An exchange in flight refuses new targets; the next update retries.
      if (request.error.code !== 'level-participation-failed') state.failure = request.error;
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
      if (!result.ok && result.error.code !== 'level-request-superseded') {
        state.failure = result.error;
      }
      if (result.ok && result.value.contentBytes !== undefined)
        state.contentBytes = result.value.contentBytes;
    });
    return true;
  }

  inspect(): WorldStreamingStatus {
    let active = 0;
    let prepared = 0;
    let failed = 0;
    for (const state of this.live) {
      if (state.failure !== undefined) failed++;
      else if (isSettled(state, 'active')) active++;
      else if (isSettled(state, 'prepared')) prepared++;
    }
    return {
      cells: this.states.length,
      live: this.live.length,
      active,
      prepared,
      preparing: this.preparing,
      failed,
      exchanges: this.exchanges,
      overlapExchanges: this.overlapExchanges,
      ...(this.exchangeFailure === undefined ? {} : { exchangeFailure: this.exchangeFailure }),
      evictions: this.evictions,
      budgets: this.budgeted.map((layer) => ({
        layer: layer.name,
        budget: layer.budget as number,
        contentBytes: layer.used,
        overBudget: layer.overBudget,
      })),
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
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending: Promise<unknown>[] = [];
    for (const state of this.live) {
      state.goal = UNLOADED;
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

function nextWant(previous: Want, distance: number, layer: ResolvedLayer): Want {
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
