/** Minimal Cordis service lifetime without tool-runtime or asset-program dependencies. */
// biome-ignore lint/suspicious/noEmptyInterface: open augmentation target for Cordis Context services
export interface CoreContextServices {}

declare module '@deepseek-ai/cordis' {
  interface Context extends CoreContextServices {}
}

export * from '@deepseek-ai/cordis';
export * from './descriptor.js';
