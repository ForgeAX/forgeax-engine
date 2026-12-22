# Typed Agent Tool & Terminal Contracts

## Overview

`@forgeax/engine/tool-runtime` is the internal realm-neutral contract layer for discoverable AI agent tools (`list -> describe -> run -> terminal`), owning `TOOL_REALMS` (`host`, `frontend`, `engine`, `build`), `ToolDescriptor`, and `ToolCommandDeclaration` shared across DevKit, plugins, and View.

## Minimal Usage

Internal tool contribution contract consumed by `@forgeax/engine/plugin` and `@forgeax/engine/devkit`:

```ts
import type * as toolRuntime from '@forgeax/engine/tool-runtime';

type ToolRuntimeSurface = typeof toolRuntime;
void (undefined as unknown as ToolRuntimeSurface);
```

## Parameters & Defaults

| Export / Concept | Role | Notes |
|:--|:--|:--|
| `TOOL_REALMS` / `ToolRealm` | Frozen ordered realm vocabulary (`host`, `frontend`, `engine`, `build`) | Shared by Plugin loader, DevKit CLI providers, and capability matrices |
| `ToolDescriptor` / `ToolCommandDeclaration` | Serialized schema & identity contract | Schemas travel as serialized JSON strings; runtime parser objects never cross declaration boundaries |
| `ToolApi` | Realm-neutral invocation interface | Projected onto Cordis `Context.toolApi` by `@forgeax/engine/plugin` |

## Limits & Diagnostics

- Contributions keep descriptor and executor together while DevKit/hosts own physical realm authority and execution isolation.
- See `packages/tool-runtime/README.md` for full descriptor and preview contracts.
