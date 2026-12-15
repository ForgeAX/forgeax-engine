import type { RhiError } from '@forgeax/engine-types/internal/rhi';

export { EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES } from '@forgeax/engine-render-kernel';

export interface EngineEnvironmentErrorDetail {
  readonly webgpuError?: RhiError | Error | undefined;
  readonly wgpuError?: RhiError | Error | undefined;
}

function describeEnvironmentCause(cause: RhiError | Error | undefined): string | undefined {
  if (cause === undefined) return undefined;
  const candidate = cause as unknown as {
    readonly code?: unknown;
    readonly expected?: unknown;
    readonly hint?: unknown;
    readonly detail?: unknown;
  };
  const code = typeof candidate.code === 'string' ? candidate.code : undefined;
  const expected = typeof candidate.expected === 'string' ? candidate.expected : undefined;
  const hint = typeof candidate.hint === 'string' ? candidate.hint : undefined;
  const detail = candidate.detail;
  if (typeof detail === 'object' && detail !== null && 'compilerMessages' in detail) {
    const messages = (detail as { readonly compilerMessages?: unknown }).compilerMessages;
    if (Array.isArray(messages)) {
      const text = messages
        .map((message) => {
          const value = message as { readonly message?: unknown };
          return typeof value.message === 'string' ? value.message : undefined;
        })
        .filter((message): message is string => message !== undefined)
        .join(' | ');
      if (text.length > 0) {
        return `${code ?? cause.name}: ${expected ?? cause.message}; ${hint ?? ''} compilerMessages=${text}`;
      }
    }
  }
  if (code === undefined) return cause.message;
  return `${code}: ${expected ?? cause.message}; ${hint ?? ''}`.trimEnd();
}

export class EngineEnvironmentError extends Error {
  readonly reason: string;
  readonly webgpuError?: RhiError | Error | undefined;
  readonly wgpuError?: RhiError | Error | undefined;
  readonly detail: EngineEnvironmentErrorDetail;

  constructor(reason: string, detail: EngineEnvironmentErrorDetail = {}) {
    const native = describeEnvironmentCause(detail.webgpuError);
    const fallback = describeEnvironmentCause(detail.wgpuError);
    const cause =
      native !== undefined && fallback !== undefined
        ? `webgpu: ${native}; wgpu-webgl2: ${fallback}`
        : (native ?? fallback);
    super(
      `forgeax-engine: no usable backend (${reason}${cause === undefined ? '' : `; cause=${cause}`})`,
    );
    this.name = 'EngineEnvironmentError';
    this.reason = reason;
    this.webgpuError = detail.webgpuError;
    this.wgpuError = detail.wgpuError;
    this.detail = detail;
  }
}
