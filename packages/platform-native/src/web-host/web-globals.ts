// W3C CSSOM `CSS` utilities (`CSS.escape`, `CSS.supports`) and `AbortSignal` static polyfills
// (`AbortSignal.timeout`, `AbortSignal.any`) for Zero-Node Native V8 Hosts.

function isAsciiDigit(codeUnit: number): boolean {
  return codeUnit >= 0x0030 && codeUnit <= 0x0039;
}

function isIdentUnescapedChar(codeUnit: number): boolean {
  return (
    codeUnit >= 0x0080 ||
    codeUnit === 0x002d ||
    codeUnit === 0x005f ||
    isAsciiDigit(codeUnit) ||
    (codeUnit >= 0x0041 && codeUnit <= 0x005a) ||
    (codeUnit >= 0x0061 && codeUnit <= 0x007a)
  );
}

/**
 * W3C CSSOM `CSS.escape(value)` implementation following
 * https://drafts.csswg.org/cssom/#serialize-an-identifier.
 */
export function cssEscape(...args: [value: string] | []): string {
  if (args.length === 0) {
    throw new TypeError(
      "Failed to execute 'escape' on 'CSS': 1 argument required, but only 0 present.",
    );
  }
  const str = String(args[0]);
  const len = str.length;
  const firstCodeUnit = len > 0 ? str.charCodeAt(0) : 0;
  let result = '';

  for (let i = 0; i < len; i++) {
    const codeUnit = str.charCodeAt(i);
    if (codeUnit === 0x0000) {
      result += '\uFFFD';
      continue;
    }
    const needsHexEscape =
      (codeUnit >= 0x0001 && codeUnit <= 0x001f) ||
      codeUnit === 0x007f ||
      (i === 0 && isAsciiDigit(codeUnit)) ||
      (i === 1 && isAsciiDigit(codeUnit) && firstCodeUnit === 0x002d);
    if (needsHexEscape) {
      result += `\\${codeUnit.toString(16)} `;
      continue;
    }
    if (i === 0 && len === 1 && codeUnit === 0x002d) {
      result += `\\${str.charAt(i)}`;
      continue;
    }
    if (isIdentUnescapedChar(codeUnit)) {
      result += str.charAt(i);
      continue;
    }
    result += `\\${str.charAt(i)}`;
  }
  return result;
}

const CSS_PROPERTY_NAME_RE = /^(?:--[\w-]+|[a-zA-Z][a-zA-Z0-9-]*)$/;

/**
 * W3C CSS Conditional Rules `CSS.supports(property, value)` / `CSS.supports(conditionText)`.
 */
export function cssSupports(
  ...args: [conditionText: string] | [property: string, value: string]
): boolean {
  if (args.length >= 2) {
    const prop = String(args[0]).trim();
    const val = String(args[1] ?? '').trim();
    return prop.length > 0 && val.length > 0 && CSS_PROPERTY_NAME_RE.test(prop);
  }
  const cond = String(args[0] ?? '').trim();
  if (!cond) return false;
  if (/^selector\(.+\)$/i.test(cond)) return true;
  const colonIdx = cond.indexOf(':');
  if (colonIdx <= 0) return false;
  const left = cond
    .slice(0, colonIdx)
    .replace(/^[(\s]+/, '')
    .trim();
  const right = cond
    .slice(colonIdx + 1)
    .replace(/[)\s]+$/, '')
    .trim();
  return left.length > 0 && right.length > 0 && CSS_PROPERTY_NAME_RE.test(left);
}

export interface NativeCssNamespace {
  readonly escape: typeof cssEscape;
  readonly supports: typeof cssSupports;
}

export const NativeCSS: NativeCssNamespace = Object.freeze({
  escape: cssEscape,
  supports: cssSupports,
});

interface AbortSignalCtorLike {
  new (...args: unknown[]): AbortSignal;
  abort?: (reason?: unknown) => AbortSignal;
  timeout?: (milliseconds: number) => AbortSignal;
  any?: (signals: Iterable<AbortSignal>) => AbortSignal;
}

/**
 * Polyfills `AbortSignal.timeout(ms)` and `AbortSignal.any(signals)` on `target.AbortSignal`
 * when the underlying V8 Host provides `AbortController` / `AbortSignal` without newer static helpers.
 */
export function patchAbortSignalStatics(target: Record<string, unknown>): void {
  const signalCtor = target.AbortSignal as AbortSignalCtorLike | undefined;
  const controllerCtor = target.AbortController as (new () => AbortController) | undefined;
  if (typeof signalCtor !== 'function' || typeof controllerCtor !== 'function') return;

  if (typeof signalCtor.timeout !== 'function') {
    signalCtor.timeout = (milliseconds: number): AbortSignal => {
      const ms = Math.max(0, Number(milliseconds) || 0);
      const controller = new controllerCtor();
      const timerFn = (target.setTimeout as typeof setTimeout | undefined) ?? setTimeout;
      timerFn(() => {
        const err = new Error('The operation timed out.');
        err.name = 'TimeoutError';
        controller.abort(err);
      }, ms);
      return controller.signal;
    };
  }

  if (typeof signalCtor.any !== 'function') {
    signalCtor.any = (signals: Iterable<AbortSignal>): AbortSignal => {
      const controller = new controllerCtor();
      const list = Array.from(signals);
      for (const sig of list) {
        if (sig.aborted) {
          controller.abort(sig.reason);
          return controller.signal;
        }
      }
      const onAbort = (source: AbortSignal) => {
        if (controller.signal.aborted) return;
        for (const sig of list) {
          sig.removeEventListener('abort', listeners.get(sig) as EventListener);
        }
        controller.abort(source.reason);
      };
      const listeners = new Map<AbortSignal, () => void>();
      for (const sig of list) {
        const fn = () => onAbort(sig);
        listeners.set(sig, fn);
        sig.addEventListener('abort', fn, { once: true });
      }
      return controller.signal;
    };
  }
}
