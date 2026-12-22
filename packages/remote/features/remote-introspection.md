# Live Eval & Introspection Transport

## Overview

`@forgeax/engine/remote` is the internal JSON-RPC/WebSocket transport bridging DevKit CLI (`dev eval`, `dev find`, `dev status`, `dev look`) and ForgeAX View with live ECS World, Renderer, AssetRegistry, and profiler introspection projections.

## Minimal Usage

Internal transport wired automatically by DevKit dev hosts (`@forgeax/engine/devkit`):

```ts
import type * as remote from '@forgeax/engine/remote';

type RemoteSurface = typeof remote;
void (undefined as unknown as RemoteSurface);
```

## Parameters & Defaults

| Subpath | Role | Notes |
|:--|:--|:--|
| `@forgeax/engine/remote` | Shared protocol messages, revision tokens, and error envelopes | Enforces explicit `revision` matching to prevent stale mutations across reloads |
| `@forgeax/engine/remote/server` | Host WebSocket bridge server | Single-owner bridge token prevents non-owner browser tabs from taking over (`4403`) |
| `@forgeax/engine/remote/execute` | Sandboxed `dev eval` execution with `_import('@forgeax/engine/<facade>')` | Restricts dynamic imports to public umbrella facades |
| `@forgeax/engine/remote/introspect` | Structural World/entity/renderer/simulation-summary queries | Exposes read-only summaries; never leaks raw GPU/Rapier/WebAudio handles over transport |

## Limits & Diagnostics

- Canceling a `dev eval` wait does not abort already-running JS; issue `dev reload` or `dev stop` to reset the runtime cleanly.
- See `packages/remote/README.md` for protocol schemas and owner-token rules.
