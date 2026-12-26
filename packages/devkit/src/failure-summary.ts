/** A coded failure link: a CommandError, a Pack failure or a nested cause. */
interface CodedFailure {
  readonly code: string;
  readonly expected?: unknown;
  readonly hint?: unknown;
  readonly detail?: unknown;
  readonly message?: unknown;
  readonly cause?: unknown;
}

/** Actionable innermost failure hoisted from nested bootstrap/fiber wrappers. */
export interface ExtractedRootCause {
  readonly code?: string;
  readonly message?: string;
  readonly expected?: string;
  readonly hint?: string;
  readonly stackFrame?: string;
}

const GENERIC_WRAPPER_CODES: ReadonlySet<string> = new Set([
  'live-not-ready',
  'live-startup-failed',
  'app-execution-bootstrap-failed',
  'plugin-fiber-failed',
  'dev-server-failed',
  'catalog-rebuild-failed',
]);

const MAX_ROOT_CAUSE_DEPTH = 8;

const INTERNAL_STACK_FRAME_PATTERN =
  /execution-bootstrap\.[cm]?[jt]s\b|node_modules[\\/]|@forgeax\/|node:internal\//i;

const SERIALIZED_DIAGNOSTIC_DETECT_PATTERN =
  /(?:^|\n)\s*(?:(?:(?:detail|cause|error|failure|errorDetail|subDiagnostics\[\d+\])\.)+(?:cause|detail|error|failure|subDiagnostics\[\d+\]|code|message|expected|hint|reason|stack)|detail\.cause|detail\.error|detail\.subDiagnostics\[\d+\]|rootCause)\s*:/;

const SERIALIZED_DIAGNOSTIC_LINE_PATTERN =
  /^(?<path>(?:(?:detail|cause|error|failure|errorDetail|subDiagnostics\[\d+\])\.)*(?:detail|cause|error|failure|errorDetail|subDiagnostics\[\d+\]))(?:\.(?<field>code|message|expected|hint|reason|stack))?\s*:\s*(?<val>.*)$/;

export function isGenericWrapperCode(code: string | undefined): boolean {
  return code !== undefined && GENERIC_WRAPPER_CODES.has(code);
}

/** Pick the first stack frame outside engine bootstrap/package internals. */
export function extractFirstUserStackFrame(stack: string | undefined): string | undefined {
  if (typeof stack !== 'string' || stack.length === 0) return undefined;
  for (const rawLine of stack.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const isFrame = /^at\s+/.test(line) || /^[^\s@]*@(?:https?:|file:|\/)/.test(line);
    if (!isFrame) continue;
    if (INTERNAL_STACK_FRAME_PATTERN.test(line)) continue;
    return line;
  }
  return undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseErrorHeadline(value: string): {
  readonly code?: string;
  readonly message?: string;
} {
  const trimmed = value.trim();
  if (trimmed.length === 0) return {};
  const errorWithCode = /^(?:[A-Za-z_$][\w$]*Error|Error)\s+([a-z][a-z0-9-]+)(?::\s*(.*))?$/.exec(
    trimmed,
  );
  if (errorWithCode !== null) {
    const message = asNonEmptyString(errorWithCode[2]);
    return {
      ...(errorWithCode[1] === undefined ? {} : { code: errorWithCode[1] }),
      ...(message === undefined ? {} : { message }),
    };
  }
  const errorOnly = /^(?:[A-Za-z_$][\w$]*Error|Error):\s*(.+)$/.exec(trimmed);
  if (errorOnly !== null) {
    const message = asNonEmptyString(errorOnly[1]);
    return message === undefined ? {} : { message };
  }
  const coded = /^([a-z][a-z0-9-]{2,}):\s*(.+)$/.exec(trimmed);
  if (coded !== null) {
    const message = asNonEmptyString(coded[2]);
    return {
      ...(coded[1] === undefined ? {} : { code: coded[1] }),
      ...(message === undefined ? {} : { message }),
    };
  }
  return { message: trimmed };
}

interface MutableRootCauseNode {
  readonly depth: number;
  code?: string;
  message?: string;
  expected?: string;
  hint?: string;
  stackFrame?: string;
}

function hasActionableFields(node: {
  readonly code?: string;
  readonly message?: string;
  readonly expected?: string;
  readonly hint?: string;
  readonly stackFrame?: string;
}): boolean {
  return (
    node.code !== undefined ||
    node.message !== undefined ||
    node.expected !== undefined ||
    node.hint !== undefined ||
    node.stackFrame !== undefined
  );
}

function toExtractedRootCause(
  node: {
    readonly code?: string;
    readonly message?: string;
    readonly expected?: string;
    readonly hint?: string;
    readonly stackFrame?: string;
  },
  fallbackStackFrame?: string,
): ExtractedRootCause | undefined {
  const stackFrame = node.stackFrame ?? fallbackStackFrame;
  const out: {
    code?: string;
    message?: string;
    expected?: string;
    hint?: string;
    stackFrame?: string;
  } = {};
  if (node.code !== undefined) out.code = node.code;
  if (node.message !== undefined) out.message = node.message;
  if (node.expected !== undefined) out.expected = node.expected;
  if (node.hint !== undefined) out.hint = node.hint;
  if (stackFrame !== undefined) out.stackFrame = stackFrame;
  return hasActionableFields(out) ? out : undefined;
}

interface SerializedParseState {
  activeStackPath: string | undefined;
  fallbackStackFrame: string | undefined;
  rootCauseHeadline: string | undefined;
}

function ensureDiagnosticNode(
  nodes: Map<string, MutableRootCauseNode>,
  path: string,
): MutableRootCauseNode {
  let node = nodes.get(path);
  if (node === undefined) {
    node = { depth: path.split('.').length };
    nodes.set(path, node);
  }
  return node;
}

function applySerializedField(
  node: MutableRootCauseNode,
  field: string | undefined,
  val: string,
  path: string,
  state: SerializedParseState,
): void {
  if (field === 'code') {
    node.code ??= val;
  } else if (field === 'message') {
    node.message ??= val;
  } else if (field === 'expected') {
    node.expected ??= val;
  } else if (field === 'hint') {
    node.hint ??= val;
  } else if (field === 'reason') {
    if (val !== 'failed') node.message ??= val;
  } else if (field === 'stack') {
    state.activeStackPath = path;
    const inlineFrame = extractFirstUserStackFrame(val);
    if (inlineFrame !== undefined) {
      node.stackFrame ??= inlineFrame;
      state.fallbackStackFrame ??= inlineFrame;
    }
  } else {
    const parsed = parseErrorHeadline(val);
    if (parsed.code !== undefined) node.code ??= parsed.code;
    if (parsed.message !== undefined) node.message ??= parsed.message;
  }
}

function processSerializedLine(
  trimmed: string,
  nodes: Map<string, MutableRootCauseNode>,
  state: SerializedParseState,
): void {
  const frame = extractFirstUserStackFrame(trimmed);
  if (frame !== undefined) {
    state.fallbackStackFrame ??= frame;
    const target =
      state.activeStackPath === undefined ? undefined : nodes.get(state.activeStackPath);
    if (target !== undefined && target.stackFrame === undefined) target.stackFrame = frame;
    return;
  }
  if (/^at\s+/i.test(trimmed)) return;
  state.activeStackPath = undefined;
  if (/^at:\s*/i.test(trimmed)) {
    const explicitFrame = extractFirstUserStackFrame(trimmed.replace(/^at:\s*/i, ''));
    if (explicitFrame !== undefined) state.fallbackStackFrame ??= explicitFrame;
    return;
  }
  if (/^rootCause:\s*/i.test(trimmed)) {
    state.rootCauseHeadline = asNonEmptyString(trimmed.replace(/^rootCause:\s*/i, ''));
    return;
  }
  const match = SERIALIZED_DIAGNOSTIC_LINE_PATTERN.exec(trimmed);
  const path = match?.groups?.path;
  const field = match?.groups?.field;
  const val = match?.groups?.val?.trim() ?? '';
  if (path === undefined || val.length === 0) return;
  // A `.detail.<field>` line (e.g. `detail.cause.detail.cause.detail.reason`) belongs to its
  // owning error node rather than creating a deeper wrapper-less leaf that shadows the parent
  // error's `code`, `expected` (field + operation), and `hint`.
  const ownerPath =
    field !== undefined && path.endsWith('.detail') && path.length > '.detail'.length
      ? path.slice(0, -'.detail'.length)
      : path;
  applySerializedField(ensureDiagnosticNode(nodes, ownerPath), field, val, ownerPath, state);
}

function selectDeepestSerializedCause(
  nodes: Map<string, MutableRootCauseNode>,
  state: SerializedParseState,
): ExtractedRootCause | undefined {
  const ranked = [...nodes.values()].sort((a, b) => b.depth - a.depth);
  for (const candidate of ranked) {
    if (isGenericWrapperCode(candidate.code)) continue;
    const extracted = toExtractedRootCause(candidate, state.fallbackStackFrame);
    if (extracted !== undefined) return extracted;
  }
  if (state.rootCauseHeadline === undefined) return undefined;
  const parsed = parseErrorHeadline(state.rootCauseHeadline);
  return isGenericWrapperCode(parsed.code)
    ? undefined
    : toExtractedRootCause(parsed, state.fallbackStackFrame);
}

function parseSerializedDiagnostics(text: string): ExtractedRootCause | undefined {
  if (!SERIALIZED_DIAGNOSTIC_DETECT_PATTERN.test(text)) return undefined;
  const nodes = new Map<string, MutableRootCauseNode>();
  const state: SerializedParseState = {
    activeStackPath: undefined,
    fallbackStackFrame: undefined,
    rootCauseHeadline: undefined,
  };
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? '';
    const trimmed =
      index === 0 ? rawLine.trim().replace(/^live-startup-failed:\s*/i, '') : rawLine.trim();
    if (trimmed.length > 0) processSerializedLine(trimmed, nodes, state);
  }
  return selectDeepestSerializedCause(nodes, state);
}

function nextDiagnosticChildren(node: Record<string, unknown>): unknown[] {
  const children: unknown[] = [];
  if (node.cause !== undefined) children.push(node.cause);
  const detail = asRecord(node.detail);
  if (detail !== undefined) {
    if (detail.cause !== undefined) children.push(detail.cause);
    if (detail.error !== undefined) children.push(detail.error);
    if (Array.isArray(detail.subDiagnostics) && detail.subDiagnostics.length > 0)
      children.push(detail.subDiagnostics[0]);
    if (detail.errorDetail !== undefined) children.push(detail.errorDetail);
  }
  if (node.errorDetail !== undefined) children.push(node.errorDetail);
  return children;
}

interface RootCauseAccumulator {
  readonly seen: WeakSet<object>;
  readonly candidates: MutableRootCauseNode[];
  deepestStackFrame: { readonly depth: number; readonly frame: string } | undefined;
}

function recordDeepestFrame(
  acc: RootCauseAccumulator,
  depth: number,
  frame: string | undefined,
): void {
  if (frame === undefined) return;
  if (acc.deepestStackFrame === undefined || depth >= acc.deepestStackFrame.depth)
    acc.deepestStackFrame = { depth, frame };
}

function recordSerializedCandidate(
  acc: RootCauseAccumulator,
  text: string | undefined,
  depth: number,
): void {
  if (text === undefined) return;
  const parsed = parseSerializedDiagnostics(text);
  if (parsed === undefined) return;
  recordDeepestFrame(acc, depth, parsed.stackFrame);
  acc.candidates.push({ depth, ...parsed });
}

function buildObjectCandidate(
  current: object,
  record: Record<string, unknown>,
  detail: Record<string, unknown> | undefined,
  depth: number,
  acc: RootCauseAccumulator,
): { readonly code?: string; readonly message?: string } {
  const code = asNonEmptyString(record.code);
  const message = asNonEmptyString(current instanceof Error ? current.message : record.message);
  const expected = asNonEmptyString(record.expected);
  const hint = asNonEmptyString(record.hint);
  const ownStack = current instanceof Error ? current.stack : record.stack;
  const ownFrame = typeof ownStack === 'string' ? extractFirstUserStackFrame(ownStack) : undefined;
  const detailFrame =
    ownFrame === undefined && typeof detail?.stack === 'string'
      ? extractFirstUserStackFrame(detail.stack)
      : undefined;
  const stackFrame = ownFrame ?? detailFrame;
  recordDeepestFrame(acc, depth, stackFrame);
  const candidate: MutableRootCauseNode = {
    depth,
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
    ...(expected === undefined ? {} : { expected }),
    ...(hint === undefined ? {} : { hint }),
    ...(stackFrame === undefined ? {} : { stackFrame }),
  };
  if (hasActionableFields(candidate)) acc.candidates.push(candidate);
  return {
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

function visitDiagnosticNode(acc: RootCauseAccumulator, current: unknown, depth: number): void {
  if (depth > MAX_ROOT_CAUSE_DEPTH || current === null || current === undefined) return;
  if (typeof current === 'string') {
    recordSerializedCandidate(acc, current, depth + 1);
    return;
  }
  if (typeof current !== 'object' || acc.seen.has(current)) return;
  acc.seen.add(current);
  const record = current as Record<string, unknown>;
  const detail = asRecord(record.detail);
  const { code, message } = buildObjectCandidate(current, record, detail, depth, acc);
  if (typeof detail?.reason === 'string') recordSerializedCandidate(acc, detail.reason, depth + 1);
  if (message !== undefined && (code === undefined || isGenericWrapperCode(code)))
    recordSerializedCandidate(acc, message, depth + 1);
  for (const child of nextDiagnosticChildren(record)) visitDiagnosticNode(acc, child, depth + 1);
}

/**
 * Cycle-safe extraction of the innermost actionable root cause (max depth 8),
 * traversing `.cause`, `.detail.cause`, `.detail.error`, `.detail.subDiagnostics[0]`,
 * `.errorDetail`, and serialized `detail.cause.*` browser diagnostic strings while
 * skipping generic wrapper codes.
 */
export function extractRootCause(error: unknown): ExtractedRootCause | undefined {
  if (typeof error === 'string') return parseSerializedDiagnostics(error);
  if (error === null || typeof error !== 'object') return undefined;
  const acc: RootCauseAccumulator = {
    seen: new WeakSet<object>(),
    candidates: [],
    deepestStackFrame: undefined,
  };
  visitDiagnosticNode(acc, error, 0);
  acc.candidates.sort((a, b) => b.depth - a.depth);
  for (const candidate of acc.candidates) {
    if (isGenericWrapperCode(candidate.code)) continue;
    const extracted = toExtractedRootCause(candidate, acc.deepestStackFrame?.frame);
    if (extracted !== undefined) return extracted;
  }
  return undefined;
}

/** Format an extracted root cause as a concise one-line summary for hints and logs. */
export function formatRootCauseSummary(rootCause: ExtractedRootCause): string {
  const headline = [rootCause.code, rootCause.message].filter(Boolean).join(': ');
  const extras: string[] = [];
  if (rootCause.expected !== undefined && !headline.includes(rootCause.expected))
    extras.push(`expected ${rootCause.expected}`);
  if (rootCause.hint !== undefined && !headline.includes(rootCause.hint))
    extras.push(`hint: ${rootCause.hint}`);
  const main =
    headline.length > 0
      ? extras.length > 0
        ? `${headline}; ${extras.join('; ')}`
        : headline
      : extras.join('; ');
  const location =
    rootCause.stackFrame === undefined
      ? ''
      : ` (${rootCause.stackFrame.startsWith('at ') ? rootCause.stackFrame : `at ${rootCause.stackFrame}`})`;
  return `${main}${location}`.trim();
}

const COMPACT_REASON_THRESHOLD = 2_048;
const COMPACT_REASON_LIMIT = 1_500;
const COMPACT_HINT_BASE_LIMIT = 240;
const FAILED_OWNER_RECOVERY_HINT =
  'Edit the failing source and run forgeax dev reload or forgeax dev look (no need to dev stop && dev start).';

/**
 * Keeps small structured errors by exact reference while bounding multi-kilobyte serialized
 * browser startup dumps once `rootCause` has already been extracted, pointing callers to dev.log.
 */
export function compactLiveFailureErrorDetail<T>(
  errorDetail: T,
  rootCause: ExtractedRootCause | undefined,
): T {
  if (
    rootCause === undefined ||
    errorDetail === null ||
    typeof errorDetail !== 'object' ||
    Array.isArray(errorDetail)
  ) {
    return errorDetail;
  }
  const record = errorDetail as Record<string, unknown>;
  const detail = asRecord(record.detail);
  const reason = detail?.reason;
  if (typeof reason !== 'string' || reason.length <= COMPACT_REASON_THRESHOLD) {
    return errorDetail;
  }
  return {
    ...record,
    detail: {
      ...detail,
      reason: `${reason.slice(0, COMPACT_REASON_LIMIT)}\n... (truncated ${reason.length - COMPACT_REASON_LIMIT} chars; full diagnostics in .forgeax/dev.log)`,
      reasonTruncated: true,
    },
  } as T;
}

/**
 * Formats a concise, actionable `live-not-ready` hint that hoists the innermost root cause,
 * avoids echoing multi-kilobyte serialized diagnostic dumps, and guides warm recovery when the
 * dev owner is still alive in `failed` phase.
 */
export function formatLiveNotReadyHint(
  rootCause: ExtractedRootCause | undefined,
  baseHint: string,
  phase?: string,
): string {
  const hoistedLead = rootCause === undefined ? undefined : formatRootCauseSummary(rootCause);
  let hint: string;
  if (hoistedLead !== undefined && hoistedLead.length > 0) {
    if (
      baseHint.includes(hoistedLead) &&
      baseHint.length <= COMPACT_HINT_BASE_LIMIT + hoistedLead.length
    ) {
      hint = baseHint;
    } else if (baseHint.length > COMPACT_HINT_BASE_LIMIT || baseHint.includes('\n')) {
      const prefixCode = /^([a-z][a-z0-9-]+):/i.exec(baseHint)?.[1];
      hint = prefixCode ? `${hoistedLead} [${prefixCode}]` : hoistedLead;
    } else {
      hint = `${hoistedLead}; ${baseHint}`;
    }
  } else {
    hint = baseHint;
  }
  const hasStructuredCause =
    rootCause !== undefined &&
    (rootCause.code !== undefined ||
      rootCause.expected !== undefined ||
      rootCause.stackFrame !== undefined);
  if (
    phase === 'failed' &&
    hasStructuredCause &&
    hoistedLead !== undefined &&
    hoistedLead.length > 0 &&
    !hint.includes('dev reload')
  ) {
    const sep = /[.!?]$/.test(hint) ? ' ' : '. ';
    hint = `${hint}${sep}${FAILED_OWNER_RECOVERY_HINT}`;
  }
  return hint;
}

function codedCause(value: unknown): CodedFailure | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as { readonly cause?: unknown; readonly detail?: unknown };
  const direct = record.cause;
  if (direct !== null && typeof direct === 'object') {
    if (typeof (direct as { readonly code?: unknown }).code === 'string')
      return direct as CodedFailure;
  }
  const detail = asRecord(record.detail);
  const nested = detail?.cause;
  if (nested !== null && typeof nested === 'object') {
    if (typeof (nested as { readonly code?: unknown }).code === 'string')
      return nested as CodedFailure;
  }
  return undefined;
}

/** Message of an uncoded tail cause (an Error or `{ message }`), if any. */
function tailMessage(owner: CodedFailure): string | undefined {
  const detail = asRecord(owner.detail);
  for (const cause of [owner.cause, detail?.cause]) {
    if (cause instanceof Error) return cause.message;
    if (cause !== null && typeof cause === 'object') {
      const message = (cause as { readonly message?: unknown }).message;
      if (typeof message === 'string') return message;
    }
  }
  return typeof owner.message === 'string' && owner.message !== '' ? owner.message : undefined;
}

function summarizeUncodedFailure(failure: unknown): string {
  const rootCause = extractRootCause(failure);
  const hasHoistableSource =
    typeof failure === 'string' ||
    (failure instanceof Error &&
      (failure.cause !== undefined || SERIALIZED_DIAGNOSTIC_DETECT_PATTERN.test(failure.message)));
  if (rootCause !== undefined && hasHoistableSource) {
    const lead = formatRootCauseSummary(rootCause);
    if (lead.length > 0) return lead;
  }
  return failure instanceof Error ? failure.message : String(failure);
}

function collectCodedChain(error: CodedFailure): {
  readonly codes: string[];
  readonly owner: CodedFailure;
} {
  const codes = [error.code];
  const seen = new Set<object>([error]);
  let owner = error;
  for (let depth = 0; depth < MAX_ROOT_CAUSE_DEPTH; depth += 1) {
    const cause = codedCause(owner);
    if (cause === undefined || seen.has(cause)) break;
    seen.add(cause);
    owner = cause;
    codes.push(owner.code);
  }
  return { codes, owner };
}

function formatCodedOwnerBody(owner: CodedFailure, message: string | undefined): string {
  const parts: string[] = [];
  if (typeof owner.expected === 'string') parts.push(`expected ${owner.expected}`);
  if (typeof owner.hint === 'string') parts.push(`hint: ${owner.hint}`);
  const detail = owner.detail === undefined ? '' : JSON.stringify(owner.detail);
  if (detail !== '' && detail !== '{}') parts.push(`detail: ${detail.slice(0, 2048)}`);
  if (message !== undefined) parts.push(`message: ${message.slice(0, 2048)}`);
  return parts.join('; ');
}

/**
 * One line for a failure: a coded failure (a plain object or a coded Error),
 * an uncoded Error (its message) or any other value. A coded chain names every code and the innermost link's
 * expectation, hint, detail and message, because a wrapper code alone (or
 * `String(failure)`, which prints `[object Object]`) hides the real diagnostic.
 * Traverses both `.cause` and `.detail.cause`, leading with the extracted root
 * cause when wrapped by a generic bootstrap/live wrapper code.
 */
export function failureSummary(failure: unknown): string {
  if (
    failure === null ||
    typeof failure !== 'object' ||
    typeof (failure as { code?: unknown }).code !== 'string'
  )
    return summarizeUncodedFailure(failure);
  const error = failure as CodedFailure;
  const { codes, owner } = collectCodedChain(error);
  if (isGenericWrapperCode(error.code)) {
    const rootCause = extractRootCause(failure);
    const lead = rootCause === undefined ? '' : formatRootCauseSummary(rootCause);
    if (lead.length > 0) return `${lead} [${codes.join(' <- ')}]`;
  }
  const message = tailMessage(owner);
  if (owner === error && typeof error.hint === 'string' && message === undefined)
    return `${error.code}: ${error.hint}`;
  const body = formatCodedOwnerBody(owner, message);
  return body === '' ? codes.join(' <- ') : `${codes.join(' <- ')}: ${body}`;
}

export type ExecutionHealth = 'healthy' | 'faulted' | 'no-completed-frame';

export function executionHealth(
  execution: import('@forgeax/engine-app').ExecutionReport,
): ExecutionHealth {
  if (
    execution.fault !== null ||
    execution.engine.health !== 'running' ||
    execution.world.health !== 'healthy' ||
    execution.world.partialWrite ||
    (execution.render !== undefined && execution.render.state !== 'alive')
  )
    return 'faulted';
  return execution.frame.completed < 1 ? 'no-completed-frame' : 'healthy';
}
