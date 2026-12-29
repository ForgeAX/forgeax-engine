import { UiDomError, UiElement, type UiNode, UiShadowRoot } from './dom.js';

export class UiEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly composed: boolean;
  readonly isTrusted = false;
  readonly timeStamp: number;
  target: UiNode | null = null;
  currentTarget: UiNode | null = null;
  eventPhase = 0;
  defaultPrevented = false;
  cancelBubble = false;
  immediate = false;
  passive = false;
  dispatching = false;
  path: UiNode[] = [];
  readonly submitter?: UiElement;
  relatedTarget?: UiElement | null;
  exposed: Event | UiEvent = this;
  nativePreventDefault?: () => void;
  constructor(
    type: string,
    init:
      | (EventInit & {
          timeStamp?: number;
          submitter?: UiElement;
          relatedTarget?: UiElement | null;
        })
      | undefined = undefined,
  ) {
    this.type = type;
    if (init !== undefined) {
      this.bubbles = init.bubbles ?? false;
      this.cancelable = init.cancelable ?? false;
      this.composed = init.composed ?? false;
      this.timeStamp = init.timeStamp ?? 0;
      if (init.submitter) this.submitter = init.submitter;
      if ('relatedTarget' in init) this.relatedTarget = init.relatedTarget;
    } else {
      this.bubbles = false;
      this.cancelable = false;
      this.composed = false;
      this.timeStamp = 0;
    }
  }
  preventDefault(): void {
    if (this.cancelable && !this.passive) {
      this.defaultPrevented = true;
      this.nativePreventDefault?.();
    }
  }
  stopPropagation(): void {
    this.cancelBubble = true;
  }
  stopImmediatePropagation(): void {
    this.cancelBubble = this.immediate = true;
  }
  composedPath(): UiNode[] {
    return [...this.path];
  }
}

const dispatchStates = new WeakMap<Event, UiEvent>();

export function dispatchState(input: Event | UiEvent): UiEvent {
  if (input instanceof UiEvent) return input;
  const previous = dispatchStates.get(input);
  if (previous) return previous;
  const state = new UiEvent(input.type, input);
  state.exposed = input;
  state.defaultPrevented = input.defaultPrevented;
  state.nativePreventDefault = input.preventDefault.bind(input);
  for (const key of ['target', 'currentTarget', 'eventPhase', 'defaultPrevented'] as const) {
    Object.defineProperty(input, key, { configurable: true, get: () => state[key] });
  }
  Object.defineProperties(input, {
    cancelBubble: {
      configurable: true,
      get: () => state.cancelBubble,
      set: (value: boolean) => {
        if (value) state.cancelBubble = true;
      },
    },
    preventDefault: { configurable: true, value: () => state.preventDefault() },
    stopPropagation: { configurable: true, value: () => state.stopPropagation() },
    stopImmediatePropagation: { configurable: true, value: () => state.stopImmediatePropagation() },
    composedPath: { configurable: true, value: () => state.composedPath() },
  });
  dispatchStates.set(input, state);
  return state;
}

function retargetRelated(
  value: UiElement | null | undefined,
  against: UiNode,
): UiElement | null | undefined {
  let cur = value;
  while (cur) {
    const root = cur.getRootNode();
    if (!(root instanceof UiShadowRoot) || root === against || root.contains(against)) return cur;
    cur = root.host;
  }
  return cur;
}

function findClickActivation(pathNodes: readonly UiNode[]): UiElement | undefined {
  for (let i = 0; i < pathNodes.length; i++) {
    const node = pathNodes[i];
    if (node instanceof UiElement) {
      const tag = node.localName;
      if (
        tag === 'button' ||
        tag === 'input' ||
        tag === 'select' ||
        tag === 'textarea' ||
        tag === 'label' ||
        tag === 'summary'
      ) {
        return node;
      }
    }
  }
  return undefined;
}

function targetAt(
  pathTargets: UiNode[] | undefined,
  retargetIndex: number,
  retargetNode: UiNode | undefined,
  index: number,
  fallback: UiNode,
): UiNode {
  if (pathTargets !== undefined) return pathTargets[index] as UiNode;
  return retargetIndex !== -1 && index >= retargetIndex ? (retargetNode as UiNode) : fallback;
}

function backfillTwoTargets(
  origin: UiNode,
  firstIndex: number,
  firstTarget: UiNode,
  nextTarget: UiNode,
  idx: number,
): UiNode[] {
  const arr = new Array<UiNode>(idx + 1);
  for (let k = 0; k < firstIndex; k++) arr[k] = origin;
  for (let k = firstIndex; k < idx; k++) arr[k] = firstTarget;
  arr[idx] = nextTarget;
  return arr;
}

function runCaptureAndTarget(
  origin: UiNode,
  event: UiEvent,
  pathNodes: readonly UiNode[],
  pathTargets: UiNode[] | undefined,
  retargetIndex: number,
  retargetNode: UiNode | undefined,
  pathRelated: (UiElement | null | undefined)[] | undefined,
  related: UiElement | null | undefined,
): void {
  for (let i = pathNodes.length - 1; i >= 1; i--) {
    if (event.cancelBubble) return;
    const entryNode = pathNodes[i] as UiNode;
    const entryTarget = targetAt(pathTargets, retargetIndex, retargetNode, i, origin);
    event.target = entryTarget;
    if (related !== undefined) event.relatedTarget = pathRelated?.[i] ?? null;
    event.currentTarget = entryNode;
    event.eventPhase = entryNode === entryTarget ? 2 : 1;
    entryNode.invokeEvent(event, true);
  }
  if (event.cancelBubble) return;
  event.target = origin;
  if (related !== undefined) event.relatedTarget = related;
  event.currentTarget = origin;
  event.eventPhase = 2;
  origin.invokeEvent(event, true);
  origin.invokeEvent(event, false);
}

function runBubblePhase(
  origin: UiNode,
  event: UiEvent,
  pathNodes: readonly UiNode[],
  pathTargets: UiNode[] | undefined,
  retargetIndex: number,
  retargetNode: UiNode | undefined,
  pathRelated: (UiElement | null | undefined)[] | undefined,
  related: UiElement | null | undefined,
): void {
  for (let i = 1; i < pathNodes.length; i++) {
    if (event.cancelBubble) return;
    const entryNode = pathNodes[i] as UiNode;
    const entryTarget = targetAt(pathTargets, retargetIndex, retargetNode, i, origin);
    const atTarget = entryNode === entryTarget;
    if (!event.bubbles && !atTarget) continue;
    event.target = entryTarget;
    if (related !== undefined) event.relatedTarget = pathRelated?.[i] ?? null;
    event.currentTarget = entryNode;
    event.eventPhase = atTarget ? 2 : 3;
    entryNode.invokeEvent(event, false);
  }
}

function finalizeDispatch(
  origin: UiNode,
  event: UiEvent,
  lastNode: UiNode | undefined,
  lastTarget: UiNode,
  lastRelated: UiElement | null | undefined,
  related: UiElement | null | undefined,
  startConnectEpoch: number,
): void {
  const realm = origin.realm;
  event.currentTarget = null;
  event.eventPhase = 0;
  event.path = [];
  event.target = lastTarget;
  if (related !== undefined) event.relatedTarget = lastRelated ?? null;
  if (!realm.isDisposed) {
    if (realm.connectMutationEpoch === startConnectEpoch && lastNode !== undefined) {
      if (lastNode instanceof UiShadowRoot) event.target = null;
    } else if (lastTarget.getRootNode() instanceof UiShadowRoot) {
      event.target = null;
    }
  }
  event.dispatching = event.cancelBubble = event.immediate = false;
}

function executeDispatch(
  origin: UiNode,
  event: UiEvent,
  pathNodes: UiNode[],
  pathTargets: UiNode[] | undefined,
  retargetIndex: number,
  retargetNode: UiNode | undefined,
  pathRelated: (UiElement | null | undefined)[] | undefined,
  related: UiElement | null | undefined,
  startConnectEpoch: number,
): 'accepted' | 'cancelled' {
  const realm = origin.realm;
  const lastIdx = pathNodes.length - 1;
  const lastNode = lastIdx >= 0 ? pathNodes[lastIdx] : undefined;
  const lastTarget =
    lastIdx >= 0 ? targetAt(pathTargets, retargetIndex, retargetNode, lastIdx, origin) : origin;
  const lastRelated = lastIdx >= 0 ? pathRelated?.[lastIdx] : undefined;
  event.path = pathNodes;
  const activation = event.type === 'click' ? findClickActivation(pathNodes) : undefined;
  try {
    const finishActivation = activation?.prepareActivation();
    runCaptureAndTarget(
      origin,
      event,
      pathNodes,
      pathTargets,
      retargetIndex,
      retargetNode,
      pathRelated,
      related,
    );
    runBubblePhase(
      origin,
      event,
      pathNodes,
      pathTargets,
      retargetIndex,
      retargetNode,
      pathRelated,
      related,
    );
    if (!realm.isDisposed) finishActivation?.(event.defaultPrevented);
    if (!realm.isDisposed && !event.defaultPrevented) activation?.activate(event);
    return event.defaultPrevented ? 'cancelled' : 'accepted';
  } finally {
    finalizeDispatch(origin, event, lastNode, lastTarget, lastRelated, related, startConnectEpoch);
  }
}

function dispatchComposedEvent(
  origin: UiNode,
  event: UiEvent,
  checkInert: boolean,
  modal: UiElement | null,
  startConnectEpoch: number,
): 'inert' | 'accepted' | 'cancelled' {
  const related = event.relatedTarget;
  let sawModal = false;
  // Freeze path and shadow retargeting before invoking JS listeners.
  const pathNodes: UiNode[] = [];
  let pathTargets: UiNode[] | undefined;
  let retargetIndex = -1;
  let retargetNode: UiNode | undefined;
  let pathRelated: (UiElement | null | undefined)[] | undefined;
  let target: UiNode = origin;
  for (let node: UiNode | null = origin; node; ) {
    if (checkInert) {
      if (node instanceof UiElement && node.inert) {
        event.dispatching = false;
        return 'inert';
      }
      if (node === modal) sawModal = true;
    }
    if (related !== undefined) {
      const retargeted = retargetRelated(related, node);
      if (retargeted === target) break;
      pathRelated ??= [];
      pathRelated.push(retargeted);
    }
    const idx = pathNodes.length;
    pathNodes.push(node);
    if (pathTargets !== undefined) {
      pathTargets.push(target);
    } else if (target !== origin) {
      if (retargetIndex === -1) {
        retargetIndex = idx;
        retargetNode = target;
      } else if (target !== retargetNode) {
        pathTargets = backfillTwoTargets(
          origin,
          retargetIndex,
          retargetNode as UiNode,
          target,
          idx,
        );
      }
    }
    if (node instanceof UiShadowRoot) {
      if (!event.composed) break;
      target = node.host;
      node = target;
    } else {
      node = node.parentNode;
    }
  }
  if (checkInert && modal !== null && !sawModal) {
    event.dispatching = false;
    return 'inert';
  }
  return executeDispatch(
    origin,
    event,
    pathNodes,
    pathTargets,
    retargetIndex,
    retargetNode,
    pathRelated,
    related,
    startConnectEpoch,
  );
}

export function dispatchNodeEvent(
  origin: UiNode,
  event: UiEvent,
  checkInert: boolean,
): 'inert' | 'accepted' | 'cancelled' {
  if (event.dispatching || !event.type) throw new UiDomError('dispatchEvent', 'InvalidStateError');
  event.dispatching = true;
  event.target = origin;
  const realm = origin.realm;
  const modal = checkInert ? realm.activeModal() : null;
  return dispatchComposedEvent(origin, event, checkInert, modal, realm.connectMutationEpoch);
}
