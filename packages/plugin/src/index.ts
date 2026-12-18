/** Open service vocabulary projected onto Cordis Context by capability packages. */
import type { ToolApi } from '@forgeax/engine-tool-runtime';
import type { CoreContextServices } from './core.js';

export interface EngineContextServices extends CoreContextServices {
  toolApi?: ToolApi;
}

declare module '@deepseek-ai/cordis' {
  interface Context extends EngineContextServices {}
}

export * from '@deepseek-ai/cordis';
export * from './asset-entry.js';
export type { CoreContextServices } from './core.js';
export * from './tools.js';
