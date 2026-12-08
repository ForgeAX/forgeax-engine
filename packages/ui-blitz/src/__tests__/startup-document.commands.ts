import { hostStartupDocument, hostStartupScript } from '../../../devkit/src/host/startup-source.js';

/** Emit the same host document and classic script that DevKit supplies to a browser. */
export function originalStartupDocument(_context: unknown, title: string) {
  return {
    html: hostStartupDocument(title),
    script: hostStartupScript(true, 'host'),
  };
}

declare module 'vitest/browser' {
  interface BrowserCommands {
    originalStartupDocument(title: string): Promise<ReturnType<typeof originalStartupDocument>>;
  }
}
