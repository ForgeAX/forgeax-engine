import {
  projectPackGenerationModules,
  readPackAuthoringDeclaration,
} from '@forgeax/engine-pack/build';
import { describe, expect, it } from 'vitest';
import { extractRootCause, failureSummary, formatRootCauseSummary } from '../failure-summary.js';
import { readyResult } from '../live-dev-client.js';
import { type PlayReport, playFailureError, sessionOpenFailure } from '../play.js';

// H15: a Surface shader referencing a missing field made `project play` report
// `message: [object Object]`; only `project build` showed the composer error.
const shaderStartupFailure = {
  code: 'produce-failed',
  expected: 'the production task completes with a validated product',
  hint: 'inspect the source, repair the producer, rebuild, verify, and retry',
  detail: { stage: 'produce', subject: '/game/assets/planet.pack.ts' },
  cause: {
    code: 'native-cook-failed',
    expected: 'a registered native cooker to produce a complete draft',
    hint: 'register the cooker or repair its draft, then rerun recovery',
    detail: { producer: 'Composer error: invalid field accessor normalWS' },
  },
};

describe('failure summaries', () => {
  it('names the play startup failure from the structured cause, not [object Object]', () => {
    const failure = sessionOpenFailure(shaderStartupFailure);
    expect(failure.message).not.toContain('[object Object]');
    expect(failure.message).toContain('produce-failed <- native-cook-failed');
    expect(failure.message).toContain('Composer error: invalid field accessor normalWS');
    expect(failure).toMatchObject({ code: 'play-not-ready', reason: 'session-failed' });
  });

  it('keeps an uncoded Error message and stringifies other values', () => {
    expect(failureSummary(new Error('browser closed'))).toBe('browser closed');
    expect(failureSummary('plain')).toBe('plain');
    expect(failureSummary(undefined)).toBe('undefined');
  });

  it('appends the message of an uncoded tail cause', () => {
    expect(
      failureSummary({
        code: 'shader-compile-failed',
        hint: 'fix the WGSL module',
        cause: new Error('unknown identifier `normalWS`'),
      }),
    ).toBe(
      'shader-compile-failed: hint: fix the WGSL module; message: unknown identifier `normalWS`',
    );
  });

  it('keeps the code-and-hint form for a failure without a cause', () => {
    expect(
      failureSummary({ code: 'dev-server-failed', expected: 'x', hint: 'retry', detail: {} }),
    ).toBe('dev-server-failed: retry');
  });

  it('keeps the rejected live generation import and the allowed list in the compact play error', () => {
    const path = '/game/project/assets/a-long-feature-folder/scene.pack.ts';
    const source = `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Fog, createRenderer } from '@forgeax/engine/render';
export default definePack({ schemaVersion: '2.0.0', packageId: definePackageId('01900000-0000-7000-8000-000000000078'), build: () => [Fog, createRenderer] });`;
    const declaration = readPackAuthoringDeclaration(path, source);
    if (!declaration.ok) throw new Error('fixture declaration must parse');
    let rejection: unknown;
    try {
      projectPackGenerationModules(path, { [path]: source }, declaration.value);
    } catch (error) {
      rejection = error;
    }
    const failure = sessionOpenFailure({
      code: 'pack-malformed-meta',
      expected: 'a valid Pack meta sidecar',
      hint: 'repair detail.path using detail.ajvErrors',
      detail: { path },
      cause: rejection,
    });
    const report = {
      root: '/game/project',
      report: '/game/project/artifacts/play/scripts/smoke/play.json',
      errors: { console: [], page: [], inputWarnings: 0 },
      log: [],
      failure,
    } as unknown as PlayReport;
    const message = (playFailureError(report)?.detail as { message?: string }).message;
    expect(message).toContain(
      'createRenderer from @forgeax/engine/render: not on the live generation list; allowed: Materials',
    );
    expect(message).not.toContain('Fog from');
  });

  it('hoists a 4-level structured bootstrap/fiber procedural geometry failure with user stack frame', () => {
    const leaf = Object.assign(new Error('Vertex normal count 240 != position count 360'), {
      code: 'procedural-geometry-invalid',
      expected: 'normals.length === positions.length',
      hint: 'Emit 3 normal floats per vertex in buildCrateMesh().',
      stack: [
        'Error: Vertex normal count 240 != position count 360',
        '    at validateGeometry (http://127.0.0.1:5173/node_modules/@forgeax/engine-mesh/dist/index.js:44:11)',
        '    at runBootstrap (http://127.0.0.1:5173/packages/app/src/execution-bootstrap.ts:102:5)',
        '    at buildCrateMesh (http://127.0.0.1:5173/src/meshes/crate.ts:88:13)',
        '    at initScene (http://127.0.0.1:5173/src/scene.ts:19:3)',
      ].join('\n'),
    });
    const nested = {
      code: 'live-startup-failed',
      hint: 'inspect startup diagnostics',
      detail: {
        cause: {
          code: 'app-execution-bootstrap-failed',
          message: 'App execution bootstrap failed',
          detail: {
            cause: {
              code: 'plugin-fiber-failed',
              message: 'Plugin fiber game failed',
              detail: {
                cause: leaf,
              },
            },
          },
        },
      },
    };

    const rootCause = extractRootCause(nested);
    expect(rootCause).toEqual({
      code: 'procedural-geometry-invalid',
      message: 'Vertex normal count 240 != position count 360',
      expected: 'normals.length === positions.length',
      hint: 'Emit 3 normal floats per vertex in buildCrateMesh().',
      stackFrame: 'at buildCrateMesh (http://127.0.0.1:5173/src/meshes/crate.ts:88:13)',
    });

    const summary = failureSummary(nested);
    expect(summary).toMatch(/^procedural-geometry-invalid:/);
    expect(summary).toContain('expected normals.length === positions.length');
    expect(summary).toContain('src/meshes/crate.ts:88:13');
    expect(summary).toContain('app-execution-bootstrap-failed <- plugin-fiber-failed');
  });

  it('hoists serialized browser startup.diagnostics detail.cause.* text and attaches rootCause in readyResult', () => {
    const serializedDiagnostics = [
      'Game 0.1.0 | Engine 0.2.0 | WebGPU',
      'Error app-execution-bootstrap-failed: App bootstrap failed',
      'detail.cause: Error plugin-fiber-failed: Fiber "world" failed',
      'detail.cause.detail.cause: Error procedural-geometry-invalid: Non-positive cylinder radius',
      'detail.cause.detail.cause.expected: radius > 0',
      'detail.cause.detail.cause.hint: Pass radius > 0 to createPillar()',
      'detail.cause.detail.cause.stack: Error: Non-positive cylinder radius',
      '    at assertRadius (http://127.0.0.1:5173/@forgeax/engine/modeling:12:4)',
      '    at createPillar (http://127.0.0.1:5173/src/temple.ts:45:11)',
    ].join('\n');

    const wrapped = {
      code: 'live-startup-failed',
      detail: { reason: serializedDiagnostics },
    };

    expect(extractRootCause(wrapped)).toEqual({
      code: 'procedural-geometry-invalid',
      message: 'Non-positive cylinder radius',
      expected: 'radius > 0',
      hint: 'Pass radius > 0 to createPillar()',
      stackFrame: 'at createPillar (http://127.0.0.1:5173/src/temple.ts:45:11)',
    });

    const summary = failureSummary(wrapped);
    expect(summary).toMatch(/^procedural-geometry-invalid:/);
    expect(summary).toContain('expected radius > 0');
    expect(summary).toContain('Pass radius > 0 to createPillar()');

    const result = readyResult({
      ok: true,
      value: {
        phase: 'failed',
        error: `live-startup-failed: ${serializedDiagnostics}`,
        errorDetail: wrapped,
      },
    }) as {
      ok: boolean;
      error: {
        code: string;
        hint: string;
        detail: {
          rootCause?: unknown;
          errorDetail?: unknown;
          status?: unknown;
        };
      };
    };
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('live-not-ready');
    expect(result.error.hint).toMatch(/^procedural-geometry-invalid:/);
    expect(result.error.hint).toContain('expected radius > 0');
    expect(result.error.detail.rootCause).toEqual({
      code: 'procedural-geometry-invalid',
      message: 'Non-positive cylinder radius',
      expected: 'radius > 0',
      hint: 'Pass radius > 0 to createPillar()',
      stackFrame: 'at createPillar (http://127.0.0.1:5173/src/temple.ts:45:11)',
    });
    expect(result.error.detail.errorDetail).toBe(wrapped);
    expect(result.error.detail.status).toBeDefined();
    expect((result.error.detail.status as Record<string, unknown>).errorDetail).toBeUndefined();
    expect(result.error.hint).toContain('forgeax dev reload');
  });

  it('preserves geometryError field and operation instead of shadowing with .detail.reason and compacts multi-KB dumps', () => {
    const padding =
      'at internalFrame (http://127.0.0.1:62766/node_modules/@forgeax/engine/x.js:1:1)\n'.repeat(
        90,
      );
    const serializedDiagnostics = [
      'App: game unversioned | engine abc123',
      'rootCause: asset-parse-failed: [AssetError asset-parse-failed] expected: valid procedural rootFlare: must be finite and >= 1 (operation=buildBranchSkeletonGeometry)',
      'at: at buildGnarledVineMesh (http://127.0.0.1:62766/@fs/project/assets/geometry-kit.ts:1342:9)',
      'AppError app-execution-bootstrap-failed: App bootstrap failed',
      'detail.cause: Error plugin-startup-failed',
      'detail.cause.detail.cause: AssetError asset-parse-failed: [AssetError asset-parse-failed] expected: valid procedural rootFlare: must be finite and >= 1 (operation=buildBranchSkeletonGeometry); hint: check inputs',
      'detail.cause.detail.cause.expected: valid procedural rootFlare: must be finite and >= 1 (operation=buildBranchSkeletonGeometry)',
      'detail.cause.detail.cause.hint: check inputs',
      'detail.cause.detail.cause.detail.field: rootFlare',
      'detail.cause.detail.cause.detail.reason: must be finite and >= 1',
      'detail.cause.detail.cause.stack: AssetError: must be finite and >= 1',
      '    at buildGnarledVineMesh (http://127.0.0.1:62766/@fs/project/assets/geometry-kit.ts:1342:9)',
      padding,
    ].join('\n');

    const root = extractRootCause({
      code: 'live-startup-failed',
      detail: { reason: serializedDiagnostics },
    });
    expect(root).toMatchObject({
      code: 'asset-parse-failed',
      expected:
        'valid procedural rootFlare: must be finite and >= 1 (operation=buildBranchSkeletonGeometry)',
      stackFrame:
        'at buildGnarledVineMesh (http://127.0.0.1:62766/@fs/project/assets/geometry-kit.ts:1342:9)',
    });

    expect(root).toBeDefined();
    if (root === undefined) throw new Error('expected extracted rootCause');
    const summary = formatRootCauseSummary(root);
    expect(summary).toContain('rootFlare');
    expect(summary).toContain('buildBranchSkeletonGeometry');
    expect(summary.split('valid procedural rootFlare').length - 1).toBe(1);

    const wrapped = {
      code: 'live-startup-failed',
      detail: { reason: serializedDiagnostics },
    };
    const result = readyResult({
      ok: true,
      value: {
        phase: 'failed',
        error: `live-startup-failed: ${serializedDiagnostics}`,
        errorDetail: wrapped,
      },
    }) as {
      ok: false;
      error: {
        hint: string;
        detail: {
          status: Record<string, unknown>;
          errorDetail: { detail: { reason: string; reasonTruncated?: boolean } };
          rootCause: unknown;
        };
      };
    };
    const serializedBytes = JSON.stringify(result).length;
    expect(serializedBytes).toBeLessThan(3_800);
    expect(result.error.detail.status.errorDetail).toBeUndefined();
    expect(result.error.detail.errorDetail.detail.reasonTruncated).toBe(true);
    expect(result.error.detail.errorDetail.detail.reason).toContain('.forgeax/dev.log');
    expect(result.error.hint).toContain('rootFlare');
    expect(result.error.hint).toContain('buildBranchSkeletonGeometry');
    expect(result.error.hint).toContain('dev reload');
  });

  it('handles circular references, max depth bounds, detail.error, and detail.subDiagnostics[0]', () => {
    const cycleA: Record<string, unknown> = { code: 'app-execution-bootstrap-failed' };
    const cycleB: Record<string, unknown> = {
      code: 'plugin-fiber-failed',
      detail: { cause: cycleA },
    };
    cycleA.cause = cycleB;
    expect(extractRootCause(cycleA)).toBeUndefined();

    const subDiag = {
      code: 'app-execution-bootstrap-failed',
      detail: {
        error: {
          code: 'plugin-fiber-failed',
          detail: {
            subDiagnostics: [
              {
                code: 'material-missing-texture',
                expected: 'a valid AssetGuid',
                hint: 'Import the texture pack first.',
              },
            ],
          },
        },
      },
    };
    expect(extractRootCause(subDiag)).toEqual({
      code: 'material-missing-texture',
      expected: 'a valid AssetGuid',
      hint: 'Import the texture pack first.',
    });
  });
});
