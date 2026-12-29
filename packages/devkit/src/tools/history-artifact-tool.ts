import { basename, resolve } from 'node:path';
import {
  defineTool,
  type JsonValue,
  type ToolContribution,
  type ToolJsonSchema,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import { createOperationHistoryStore } from '../operation-history.js';

export const VIEW_HISTORY_ARTIFACT_READ_SCHEMA: ToolJsonSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', minLength: 1 },
    index: {
      type: 'integer',
      minimum: 0,
      maximum: 63,
      description:
        'Zero-based artifact index in the history entry (defaults to the first available artifact when omitted with no artifact selector).',
    },
    artifact: {
      type: 'string',
      minLength: 1,
      description: 'Artifact URI, path, filename, digest, or index string from history get.',
    },
    connectionId: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
};

function artifactMatchesSelector(
  root: string,
  candidate: { readonly uri?: string; readonly digest?: string },
  index: number,
  selector: string,
  normalizedSelector: string,
  selectorBase: string,
  resolvedSelector: string,
): boolean {
  const uri = candidate.uri ?? '';
  const normalizedUri = uri.replaceAll('\\', '/');
  if (
    uri === selector ||
    normalizedUri === normalizedSelector ||
    candidate.digest === selector ||
    `artifacts/${index}.png` === normalizedSelector ||
    `${index}.png` === normalizedSelector
  ) {
    return true;
  }
  if (uri.length === 0 || uri.startsWith('data:')) return false;
  return (
    resolve(root, uri) === resolvedSelector ||
    (selectorBase.length > 0 && basename(normalizedUri) === selectorBase)
  );
}

function findArtifactIndexBySelector(
  root: string,
  artifacts: readonly { readonly uri?: string; readonly digest?: string }[],
  selector: string,
): number {
  const normalizedSelector = selector.replaceAll('\\', '/');
  const selectorBase = basename(normalizedSelector);
  const resolvedSelector = resolve(root, selector);
  for (let i = 0; i < artifacts.length; i++) {
    const candidate = artifacts[i];
    if (
      candidate &&
      artifactMatchesSelector(
        root,
        candidate,
        i,
        selector,
        normalizedSelector,
        selectorBase,
        resolvedSelector,
      )
    ) {
      return i;
    }
  }
  if (/^\d+$/.test(selector)) {
    const numeric = Number(selector);
    if (Number.isSafeInteger(numeric) && numeric >= 0 && numeric < artifacts.length) return numeric;
  }
  throw Object.assign(
    new Error(
      `History artifact "${selector}" was not found. Pass an artifact index (0..${Math.max(0, artifacts.length - 1)}) or an exact artifact URI/digest from history get.`,
    ),
    { code: 'artifact-not-found' },
  );
}

function resolveArtifactIndex(
  root: string,
  artifacts: readonly {
    readonly uri?: string;
    readonly digest?: string;
    readonly available?: boolean;
  }[],
  indexArg: unknown,
  artifactArg: unknown,
): number {
  if (typeof indexArg === 'number') return indexArg;
  if (typeof artifactArg === 'string' && artifactArg.trim().length > 0) {
    return findArtifactIndexBySelector(root, artifacts, artifactArg.trim());
  }
  const firstAvailable = artifacts.findIndex((artifact) => artifact.available);
  if (firstAvailable >= 0) return firstAvailable;
  if (artifacts.length > 0) return 0;
  throw Object.assign(new Error('Operation history entry has no recorded artifacts to read.'), {
    code: 'artifact-not-found',
  });
}

/**
 * Upgrade `engine.history.artifact.read` so callers can select persisted artifacts
 * by numeric `index`, by `artifact` URI/path/basename/digest/index string, or omit
 * both to read the first available artifact.
 */
export function enhanceHistoryArtifactReadTools(
  tools: readonly ToolContribution[],
  defaultRoot?: string,
): readonly ToolContribution[] {
  const schema: ToolJsonSchema = {
    type: 'object',
    properties: {
      root: { type: 'string' },
      id: { type: 'string', minLength: 1 },
      index: {
        type: 'integer',
        minimum: 0,
        maximum: 63,
        description:
          'Zero-based artifact index in the history entry (optional when artifact is provided).',
      },
      artifact: {
        type: 'string',
        minLength: 1,
        description: 'Artifact URI, path, filename, digest, or index string from history get.',
      },
    },
    required: defaultRoot ? ['id'] : ['root', 'id'],
    additionalProperties: false,
  };

  return tools.map((tool) => {
    if (tool.descriptor.id !== 'engine.history.artifact.read') return tool;
    return defineTool(
      {
        ...tool.descriptor,
        argsSchema: toolJsonSchema(schema),
        inputSchema: schema as JsonValue,
      },
      async (value) => {
        const args = value as Record<string, unknown>;
        const root = String(args.root ?? defaultRoot);
        const id = String(args.id);
        const store = await createOperationHistoryStore(root);
        if (typeof args.index === 'number') {
          return store.readArtifact(id, args.index);
        }
        const entry = await store.get(id);
        const resolvedIndex = resolveArtifactIndex(
          root,
          entry.artifacts,
          args.index,
          args.artifact,
        );
        return store.readArtifact(id, resolvedIndex);
      },
    );
  });
}
