---
name: forgeax-engine-state
description: >-
  ForgeAX typed state transitions and state-scoped ECS lifetimes. Use when defining game
  modes, switching levels, gating systems, or spawning and removing state-owned entities.
---

# forgeax-engine-state

[Simplified Chinese](SKILL.zh-CN.md)

> Single-world typed-state machine: `defineState` + `setNextState` + state-scoped entity lifecycle (`despawnOnExit`/`despawnOnEnter`) + `OnEnter`/`OnExit` user schedule labels. It consumes existing component, resource, Query, and despawn primitives via `@forgeax/engine/state`.

## Mental model

A state machine is a module-level `StateToken` (branded type created by `defineState`) plus per-token Resources in the ECS `World`. You define states at module level with an `as const` variant tuple, request transitions via `setNextState(world, token, variant)`, and read current/previous state via `getState`/`getPreviousState`. Entities can be scoped to state variants with `despawnOnExit`/`despawnOnEnter` -- they are auto-despawned when the state leaves or enters a variant. `OnEnter`/`OnExit` return dispatch labels for registering transition callbacks.

The `transitionStatesSystem` runs every frame (registered by `registerStatesPlugin`, which `createApp` calls automatically). It reads `NextState` Resource, flips `State`, despawns scoped entities, dispatches callbacks, then clears `NextState`.

## Core API quick reference

| Name | Shape | Purpose |
|:--|:--|:--|
| `defineState(name, variants as const)` | `=> StateToken<N, V>` | Define a typed state machine at module level; `as const` enables compile-time variant narrowing |
| `StateToken` | branded interface | Holds `name`, `variants`, `nameToIdx` (Map), `defaultValue` (`variants[0]`) |
| `setNextState(world, token, variant)` | `=> Result<void, StateError>` | Request a state transition for next frame |
| `setNextStateForce(world, token, variant)` | `=> Result<void, StateError>` | Like `setNextState` but with `force=true` (re-fires even same-state) |
| `getState(world, token)` | `=> Result<string, StateError>` | Read the current state variant string |
| `getPreviousState(world, token)` | `=> Result<string, StateError>` | Read the previous-frame state variant string |
| `inState(token, variant)` | `=> (world: World) => boolean` | Factory returning a run-condition predicate; true when the state machine is in the given variant |
| `registerStatesPlugin(world)` | `=> () => void` | Idempotent: inserts per-token Resources + registers `transitionStates` system; called automatically by `createApp` |
| `despawnOnExit(world, entity, token, variant)` | `=> void` (throws on duplicate) | Mark entity to be despawned when `token` leaves `variant` |
| `despawnOnEnter(world, entity, token, variant)` | `=> void` (throws on duplicate) | Mark entity to be despawned when `token` enters `variant` |
| `OnEnter(token, variant)` | `=> string` | Returns a dispatch label string for registering enter callbacks |
| `OnExit(token, variant)` | `=> string` | Returns a dispatch label string for registering exit callbacks |
| `addOnEnter(token, variant, fn)` | `=> UnsubscribeHandle` | Register a callback to fire when entering `variant` |
| `addOnExit(token, variant, fn)` | `=> UnsubscribeHandle` | Register a callback to fire when leaving `variant` |
| `StateError` | structured error | `.code` (4-member closed union) / `.expected` / `.hint` / `.detail` |
| `forgeax dev eval` | Unified live command | query state tokens in the current World |

> [!IMPORTANT]
> `StateErrorCode` is a 4-member closed union: `'state-already-defined'` | `'state-not-registered'` | `'invalid-variant'` | `'state-default-required'`.

## Transition pipeline (per-token, per-frame)

```mermaid
flowchart TD
    NS["Read NextState Resource"] -->|undefined| SKIP["continue (zero-cost skip)"]
    NS -->|defined| SAME{"prev === next && !force?"}
    SAME -->|yes| CLEAR["clear NextState, continue"]
    SAME -->|no| FLIP["Write PreviousState = prev<br/>Write State = next"]
    FLIP --> EXIT["Despawn exit-scoped entities<br/>(mode=0, value=prev)"]
    EXIT --> ONEXIT["Dispatch OnExit callbacks<br/>(errors bubble to schedule)"]
    ONEXIT --> ENTER["Despawn enter-scoped entities<br/>(mode=1, value=next)"]
    ENTER --> ONENTER["Dispatch OnEnter callbacks<br/>(errors bubble to schedule)"]
    ONENTER --> CLEAR2["Clear NextState = undefined"]
```

## Idiom code skeleton

Define state tokens at module scope (`defineState('LevelId', ['main-menu', 'tutorial', 'street-a'] as const)`), scope entities with `despawnOnExit(world, entity, token, variant)`, register callbacks via `addOnEnter`/`addOnExit`, trigger transitions via `setNextState` or `setNextStateForce`, read state via `getState`, and gate systems with `runIf: inState(token, variant)`. See the complete compiled example in [`state-machine.ts`](../../packages/engine/examples/state-machine.ts).

## inState condition factory (system gating by game state)

`inState(token, variant)` returns a `(world: World) => boolean` predicate suitable for `SystemDescriptor.runIf` (see [`state-machine.ts`](../../packages/engine/examples/state-machine.ts)). The predicate reads the state token's current value from the World resource store each frame and returns `true` when the state matches the given variant.

**Behavior**:
- State matches variant: predicate returns `true`, system runs normally.
- State does not match: predicate returns `false`, system is silently skipped (no query execution, no fn call).
- State not activated (resource not yet inserted): predicate returns `false` -- safe to use before `registerStatesPlugin`.

**Implementation**: `inState` derives the per-token Resource key via `stateResourceKey(token)`, reads the current state index via `world.getResource(key)`, and compares against `token.nameToIdx.get(variant)` using standard ECS Resource CRUD.

> [!IMPORTANT]
> `inState` is the condition factory. Compose additional predicates in the calling system; the state package does not provide boolean combinators.

## Pitfalls

- **Plugin disposal with scoped entities** -- the disposer removes scheduling and resources, then releases component leases. A live entity or system can reject release with `component-in-use`. Remove the reported users and retry the same disposer before reinstalling; the rejected lease remains owned.

- **`setNextState` before `registerStatesPlugin`** -- returns `StateError { code: 'state-not-registered' }`. `createApp` auto-registers; manual `createRenderer` users must call `registerStatesPlugin(world)` before any state operation.
- **Duplicate `despawnOnExit` on same entity + token** -- throws `ComponentAlreadyPresentError` (ECS default exclusive=false fail-fast). One entity can only carry one `__scopedTo__<tokenName>` component.
- **`force` flag** -- `setNextStateForce` skips the "same-state no-op" guard. Use for restart semantics (re-fire `OnExit` + `OnEnter` + scoped despawn for the same variant).
- **Transition is next-frame** -- `setNextState` writes `NextState` Resource; transition happens when `transitionStatesSystem` runs (after `input-frame-start-scan`, before `propagateTransforms`). `getState` won't see the new value until the next frame.
- **Callback ordering** -- `OnEnter`/`OnExit` callbacks fire inside `transitionStatesSystem`, after scoped entity despawn for the old state but before despawn for the new state. Callbacks receive the `World` and can spawn/query freely.
- **Callback errors bubble** -- callbacks are *not* wrapped in try-catch. A throwing callback aborts the transition system and propagates to the ECS schedule; the `State` flip has already committed (no rollback) and later tokens skip that frame. Validate inside callbacks and return rather than throw.
- **`inState` before `registerStatesPlugin`** -- safe: the predicate returns `false` (state not activated). The system is skipped silently until the state resource is inserted. No throw, no error.

## Deeper

- Full state package contract and error details: [`packages/state/README.md`](../../packages/state/README.md)
- Live state inspection: `forgeax dev eval`; the command executes in the current World realm.
- Zero-intrusion design (consumes ECS primitives only): see [`forgeax-engine-ecs`](../forgeax-engine-ecs/SKILL.md)
- App bootstrap + `createApp` auto-register: see [`forgeax-engine-app`](../forgeax-engine-app/SKILL.md)
