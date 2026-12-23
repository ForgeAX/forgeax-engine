// One verdict for "does this captured frame show a rendered canvas", shared by
// browser capture, `dev capture` and `project play`.
import type { BrowserCaptureRecord } from './browser-capture.js';

/**
 * First renderer error latched for a session/revision so per-frame cascade errors
 * (such as `[Invalid RenderPipeline]` or `queue-submit-failed`) cannot evict the
 * originating WGSL/shader compilation failure.
 */
export interface CaptureFirstRendererError {
  readonly code: string;
  readonly message: string;
  readonly frame: number;
}

/**
 * The latest Engine renderer failure (GPU validation, submit, device loss) seen
 * by the generated development host, from `__forgeaxGameInspection.renderer()`.
 * The game loop and DOM HUD keep running while the canvas stops presenting.
 */
export interface CaptureRendererError {
  readonly code: string;
  readonly message: string;
  /** Completed Engine frame when the latest error was dispatched. */
  readonly frame: number;
  /** Completed frames since then, at capture time. */
  readonly framesAgo: number;
  /** Renderer errors since the App started. */
  readonly count: number;
  /** Originating renderer/shader error latched before subsequent cascade spam. */
  readonly firstError?: CaptureFirstRendererError;
}

export type LatchedShaderErrorSeverity = 'shader-compile' | 'pipeline-validation';

export interface LatchedShaderError {
  readonly severity: LatchedShaderErrorSeverity;
  readonly source: 'console' | 'pageerror' | 'renderer' | 'fatal';
  readonly message: string;
  readonly code?: string;
  readonly frame?: number;
  readonly count: number;
}

const SHADER_COMPILE_ERROR_RE =
  /Error while parsing WGSL|CreateShaderModule|Invalid ShaderModule|ShaderModuleDescriptor|shader compilation|shader-compile|failed to compile shader|invalid shader|WGSL.*(?:error|invalid|parse|expected|unresolved|unknown|type)|(?:tint|naga).*(?:error|invalid|failed)/i;

const PIPELINE_VALIDATION_ERROR_RE =
  /Invalid RenderPipeline|Invalid ComputePipeline|CreateRenderPipeline|CreateComputePipeline|GPUValidationError|WebGPU validation|While validating \[|queue-submit-failed/i;

const MAX_LATCHED_ERROR_CHARS = 4_096;

/** Classify a WebGPU/shader/pipeline error message; `null` for non-shader errors. */
export function classifyWebGpuShaderError(
  message: string,
  code?: string,
): LatchedShaderErrorSeverity | null {
  const normalizedCode = code?.toLowerCase() ?? '';
  if (
    SHADER_COMPILE_ERROR_RE.test(message) ||
    normalizedCode.includes('wgsl') ||
    normalizedCode.includes('shader-compile') ||
    normalizedCode.includes('shader-parse') ||
    normalizedCode.includes('shader-module')
  )
    return 'shader-compile';
  if (
    PIPELINE_VALIDATION_ERROR_RE.test(message) ||
    normalizedCode === 'queue-submit-failed' ||
    normalizedCode.includes('pipeline') ||
    normalizedCode.includes('webgpu-validation')
  )
    return 'pipeline-validation';
  return null;
}

/**
 * Per-revision latch that preserves the first WGSL/shader compilation error so
 * subsequent per-frame `[Invalid RenderPipeline]` / `queue-submit-failed` spam
 * never evicts the root compiler diagnostic.
 */
export class ShaderErrorLatch {
  private latched: LatchedShaderError | null = null;
  private totalErrors = 0;

  record(input: {
    readonly source: LatchedShaderError['source'];
    readonly message: string;
    readonly code?: string;
    readonly frame?: number;
  }): LatchedShaderError | null {
    const trimmed = input.message.trim();
    if (trimmed.length === 0) return null;
    const severity = classifyWebGpuShaderError(trimmed, input.code);
    if (severity === null) return null;
    this.totalErrors += 1;
    const clipped = trimmed.slice(0, MAX_LATCHED_ERROR_CHARS);
    if (
      this.latched === null ||
      (this.latched.severity === 'pipeline-validation' && severity === 'shader-compile')
    ) {
      this.latched = {
        severity,
        source: input.source,
        message: clipped,
        ...(input.code === undefined ? {} : { code: input.code }),
        ...(input.frame === undefined ? {} : { frame: input.frame }),
        count: this.totalErrors,
      };
    } else {
      this.latched = { ...this.latched, count: this.totalErrors };
    }
    return this.latched;
  }

  read(): LatchedShaderError | null {
    return this.latched;
  }

  reset(): void {
    this.latched = null;
    this.totalErrors = 0;
  }
}

/** A renderer error at most this many completed frames old fails the capture. */
export const RENDERER_ERROR_RECENT_FRAMES = 60;

export interface CaptureRenderFailure {
  readonly reason: 'renderer-error' | 'flat-canvas';
  /** One line for the agent: what failed and where to look next. */
  readonly hint: string;
}

/** Why a captured frame does not show a rendered canvas; `undefined` when it does. */
export function captureRenderFailure(
  record: Pick<BrowserCaptureRecord, 'pixels' | 'runtime'>,
): CaptureRenderFailure | undefined {
  const error = record.runtime.rendererError;
  if (error != null && error.framesAgo <= RENDERER_ERROR_RECENT_FRAMES) {
    const what = error.code === 'queue-submit-failed' ? 'GPU submit failed' : 'Renderer error';
    const primaryMessage = (error.firstError?.message ?? error.message).replace(/\s+/g, ' ').trim();
    const detailText =
      primaryMessage.length > 512 ? `${primaryMessage.slice(0, 511)}…` : primaryMessage;
    return {
      reason: 'renderer-error',
      hint: `${what}; the canvas is not presented (${error.code} at frame ${error.frame}, ${error.count} since start): ${detailText} See skills/forgeax-engine-authoring/references/features/tooling-rhi-debug-capture.md.`,
    };
  }
  if (!record.pixels.rendered)
    return {
      reason: 'flat-canvas',
      hint: 'The canvas is one uniform color; check the camera and visible content, or a black render.',
    };
  return undefined;
}
